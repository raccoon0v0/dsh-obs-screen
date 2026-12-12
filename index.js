/**
 * dsh-obs-screen — turn OBS Studio into a pair of eyes for DeepSeek Harness.
 *
 * Registers two tools:
 *   screen_look   — ensure OBS is up, ensure the scene has a monitor-capture source,
 *                   grab 1..10 frames through obs-websocket, write them as JPEG.
 *   screen_status — read-only health check: process, websocket auth, scene, sources.
 *
 * Why OBS: GetSourceScreenshot hands back an already rendered texture, encoded once.
 * Measured on a 1920x1080 desktop: 13-24 ms per 1280x800 JPEG, versus ~400 ms for a
 * virtual-camera frame pull and ~450 ms for record-and-seek. No ffmpeg, no npm deps:
 * the obs-websocket handshake only needs SHA256 + base64, implemented below.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'obs-screen'
export const inject = ['tools', 'skills']

export const PLUGIN_VERSION = '1.3.2'
export const SKILL_NAME = 'obs-screen'
export const SKILL_PROVIDER = 'dsh-obs-screen'
/** Same precedence as the skills DSH ships itself; any finite number is accepted. */
export const BUNDLED_SKILL_RANK = 600

const DEFAULT_PORT = 4455
const DEFAULT_SOURCE = 'DSH Screen Capture'
const CONNECT_TIMEOUT = 15000
const START_TIMEOUT = 25000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const obsConfigFile = () =>
  join(
    process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
    'obs-studio',
    'plugin_config',
    'obs-websocket',
    'config.json',
  )

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** Password resolution: explicit config > env > the password OBS itself has stored. */
async function resolvePassword(explicit) {
  if (explicit) return { password: String(explicit), source: 'plugin config' }
  if (process.env.DSH_OBS_PASSWORD) return { password: process.env.DSH_OBS_PASSWORD, source: 'DSH_OBS_PASSWORD' }
  const config = await readJson(obsConfigFile(), null)
  if (config?.server_password) return { password: String(config.server_password), source: 'obs-websocket config' }
  return { password: '', source: 'none' }
}

/** Windows-only: locate obs64.exe via env, registry, then the usual install spots. */
function findObsExe() {
  const fromEnv = process.env.DSH_OBS_EXE
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  if (process.platform === 'win32') {
    for (const hive of ['HKLM\\SOFTWARE\\OBS Studio', 'HKLM\\SOFTWARE\\WOW6432Node\\OBS Studio']) {
      const out = spawnSync('reg', ['query', hive, '/v', 'InstallLocation'], { windowsHide: true, encoding: 'utf8' })
      const match = /REG_\w+\s+(.+)/.exec(out.stdout ?? '')
      const dir = match?.[1]?.trim()
      const exe = dir && join(dir, 'bin', '64bit', 'obs64.exe')
      if (exe && existsSync(exe)) return exe
    }
  }

  const candidates = ['C', 'D', 'E', 'F'].flatMap((drive) => [
    `${drive}:/Program Files/obs-studio/bin/64bit/obs64.exe`,
    `${drive}:/Program Files (x86)/obs-studio/bin/64bit/obs64.exe`,
    `${drive}:/SteamLibrary/steamapps/common/OBS Studio/bin/64bit/obs64.exe`,
    `${drive}:/Program Files (x86)/Steam/steamapps/common/OBS Studio/bin/64bit/obs64.exe`,
  ])
  return candidates.find((path) => existsSync(path)) ?? null
}

async function portOpen(port, timeoutMs = 800) {
  return await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`)
    const done = (value) => {
      clearTimeout(timer)
      try { socket.close() } catch {}
      resolve(value)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    socket.onopen = () => done(true)
    socket.onerror = () => done(false)
    socket.onclose = () => done(false)
  })
}

class Obs {
  constructor({ host = '127.0.0.1', port = DEFAULT_PORT, password = '' } = {}) {
    this.host = host
    this.port = port
    this.password = password
    this.id = 0
    this.ws = null
    this.pending = new Map()
  }

  async connect(timeoutMs = CONNECT_TIMEOUT) {
    await this.close()
    const ws = new WebSocket(`ws://${this.host}:${this.port}`)
    this.ws = ws
    this.pending = new Map()

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`connect timeout ${this.host}:${this.port}`)), timeoutMs)
      ws.onopen = () => { clearTimeout(timer); resolve() }
      ws.onerror = () => { clearTimeout(timer); reject(new Error(`cannot connect ${this.host}:${this.port}`)) }
      ws.onclose = () => { clearTimeout(timer); reject(new Error('socket closed during handshake')) }
    })

    const identified = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('identify timeout')), timeoutMs)
      const settle = (fn) => (value) => { clearTimeout(timer); fn(value) }
      this.onIdentified = settle(resolve)
      this.onIdentifyFailed = settle(reject)
    })

    ws.onmessage = (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }

      if (msg.op === 0) {
        this.hello = msg.d
        const auth = msg.d?.authentication
        const payload = { eventSubscriptions: 0 }
        if (auth) {
          if (!this.password) {
            this.onIdentifyFailed?.(new Error('OBS requires a password; set DSH_OBS_PASSWORD or plugin config password'))
            return
          }
          payload.authentication = authString(this.password, auth.salt, auth.challenge)
        }
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...payload } }))
        return
      }
      if (msg.op === 2) { this.onIdentified?.({ negotiatedRpcVersion: msg.d?.negotiatedRpcVersion }); return }
      if (msg.op === 9) {
        this.onIdentifyFailed?.(
          new Error(msg.d?.authentication ? 'OBS authentication failed (wrong password)' : `identify failed: ${msg.d?.error ?? 'unknown'}`),
        )
        return
      }
      if (msg.op === 7) {
        const entry = this.pending.get(msg.d.requestId)
        if (!entry) return
        this.pending.delete(msg.d.requestId)
        if (msg.d.requestStatus?.result) entry.resolve(msg.d.responseData ?? {})
        else entry.reject(new Error(`${entry.type}: ${msg.d.requestStatus?.comment ?? 'request failed'}`))
      }
    }

    await identified
    return this
  }

  request(type, data = {}, timeoutMs = 15000) {
    const ws = this.ws
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('OBS websocket is not connected'))
    const requestId = `r${++this.id}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(`${type}: timeout`)) }, timeoutMs)
      this.pending.set(requestId, {
        type,
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId, requestData: data } }))
    })
  }

  async close() {
    const ws = this.ws
    this.ws = null
    this.pending?.clear()
    if (!ws) return
    try { ws.onclose = null; ws.close() } catch {}
  }
}

function authString(password, salt, challenge) {
  const secret = sha256Base64(password + salt)
  return sha256Base64(secret + challenge)
}

function sha256Base64(text) {
  return bytesToBase64(sha256Bytes(new TextEncoder().encode(text)))
}

// Plain-JS SHA-256: avoids pulling a dependency just for the websocket handshake.
function sha256Bytes(bytes) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]
  const len = bytes.length
  const totalLen = ((len + 9 + 63) >> 6) << 6
  const buf = new Uint8Array(totalLen)
  buf.set(bytes)
  buf[len] = 0x80
  const view = new DataView(buf.buffer)
  const bitLen = len * 8
  view.setUint32(totalLen - 4, bitLen >>> 0, false)
  view.setUint32(totalLen - 8, Math.floor(bitLen / 4294967296), false)

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
  const w = new Uint32Array(64)
  const rotr = (x, n) => (x >>> n) | (x << (32 - n))

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + t1) >>> 0
      d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0
  }

  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  ;[h0, h1, h2, h3, h4, h5, h6, h7].forEach((value, index) => outView.setUint32(index * 4, value, false))
  return out
}

function bytesToBase64(bytes) {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2]
    out += table[b0 >> 2]
    out += table[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)]
    out += b1 === undefined ? '=' : table[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)]
    out += b2 === undefined ? '=' : table[b2 & 63]
  }
  return out
}

function decodeBase64Image(imageData) {
  return new Uint8Array(Buffer.from(String(imageData).replace(/^data:image\/\w+;base64,/, ''), 'base64'))
}

async function killObs() {
  if (process.platform !== 'win32') return
  await new Promise((resolve) => {
    const child = spawn('taskkill', ['/IM', 'obs64.exe', '/F'], { windowsHide: true })
    child.on('exit', () => resolve())
    child.on('error', () => resolve())
  })
}

/**
 * Show/hide the OBS main window. OBS keeps rendering while the window is hidden —
 * verified 20ms per frame with mean/std unchanged — so this only gets the window out
 * of the way. Implemented through a one-shot PowerShell P/Invoke because Node has no
 * Win32 bindings of its own and the plugin ships without native dependencies.
 */
const OBS_WINDOW_SCRIPT = (action) => `
$ProgressPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class ObsWin {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static IntPtr Find(string prefix) {
    IntPtr result = IntPtr.Zero;
    EnumWindows((h, p) => {
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      if (sb.ToString().StartsWith(prefix)) { result = h; return false; }
      return true;
    }, IntPtr.Zero);
    return result;
  }
}
'@
$h = [ObsWin]::Find('OBS')
if ($h -eq [IntPtr]::Zero) { Write-Output 'NO_WINDOW'; exit 0 }
$visible = [ObsWin]::IsWindowVisible($h)
switch ('${action}') {
  'status' { Write-Output ("HANDLE {0} VISIBLE {1}" -f $h, $visible) }
  'show'   {
    for ($i = 0; $i -lt 5; $i++) {
      [void][ObsWin]::ShowWindow($h, 5)
      Start-Sleep -Milliseconds 120
      if ([ObsWin]::IsWindowVisible($h)) { break }
    }
    [void][ObsWin]::SetForegroundWindow($h)
    if ([ObsWin]::IsWindowVisible($h)) { Write-Output 'SHOWN' } else { Write-Output 'SHOW_FAILED' }
  }
  'hide'   {
    for ($i = 0; $i -lt 5; $i++) {
      [void][ObsWin]::ShowWindow($h, 0)
      Start-Sleep -Milliseconds 120
      if (-not [ObsWin]::IsWindowVisible($h)) { break }
    }
    if (-not [ObsWin]::IsWindowVisible($h)) { Write-Output 'HIDDEN' } else { Write-Output 'HIDE_FAILED' }
  }
  'toggle' {
    if ($visible) {
      for ($i = 0; $i -lt 5; $i++) { [void][ObsWin]::ShowWindow($h, 0); Start-Sleep -Milliseconds 120; if (-not [ObsWin]::IsWindowVisible($h)) { break } }
      if (-not [ObsWin]::IsWindowVisible($h)) { Write-Output 'HIDDEN' } else { Write-Output 'HIDE_FAILED' }
    } else {
      for ($i = 0; $i -lt 5; $i++) { [void][ObsWin]::ShowWindow($h, 5); Start-Sleep -Milliseconds 120; if ([ObsWin]::IsWindowVisible($h)) { break } }
      [void][ObsWin]::SetForegroundWindow($h)
      if ([ObsWin]::IsWindowVisible($h)) { Write-Output 'SHOWN' } else { Write-Output 'SHOW_FAILED' }
    }
  }
  default  { Write-Output 'NO_WINDOW' }
}
`

function obsWindow(action = 'status') {
  if (process.platform !== 'win32') return { ok: false, output: 'window control is Windows-only' }
  const script = OBS_WINDOW_SCRIPT(action)
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { windowsHide: true, encoding: 'utf8', timeout: 20000 },
  )
  const output = (result.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
  return { ok: output !== 'NO_WINDOW' && result.status === 0, output }
}

/** Make sure the obs-websocket server is enabled and speaks the password we hold. */
async function ensureWebsocketConfig(password) {
  const file = obsConfigFile()
  const config = await readJson(file, null)
  if (!config) return { changed: false, reason: `no obs-websocket config at ${file}` }

  const next = { ...config }
  next.server_enabled = true
  next.auth_required = true
  next.server_port = next.server_port ?? DEFAULT_PORT
  if (password) next.server_password = password

  if (JSON.stringify(next) === JSON.stringify(config)) return { changed: false, file }
  await writeFile(`${file}.bak`, JSON.stringify(config, null, 2), 'utf8')
  await writeFile(file, JSON.stringify(next, null, 2), 'utf8')
  return { changed: true, file }
}

async function startObs() {
  const exe = findObsExe()
  if (!exe) {
    throw new Error(
      'obs64.exe not found. Install OBS Studio 28+ or point DSH_OBS_EXE at the binary.',
    )
  }
  const child = spawn(exe, ['--multi'], {
    cwd: join(exe, '..'),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  child.unref()

  const deadline = Date.now() + START_TIMEOUT
  while (Date.now() < deadline) {
    if (await portOpen(DEFAULT_PORT)) return { exe, pid: child.pid }
    await sleep(700)
  }
  throw new Error(`OBS started but the websocket port did not open within ${START_TIMEOUT / 1000}s`)
}

async function connectOrStart({ password, port, notes, hideWindow }) {
  let obs = new Obs({ password, port })

  if (await portOpen(port)) {
    try {
      await obs.connect()
      notes.push('OBS already running; connected over obs-websocket')
      return obs
    } catch (error) {
      notes.push(`websocket handshake failed: ${error.message}`)
      await obs.close()
    }
  } else {
    notes.push('OBS is not running; starting it')
  }

  const config = await ensureWebsocketConfig(password)
  if (config.changed) notes.push(`obs-websocket config aligned with plugin password: ${config.file}`)

  if (await portOpen(port)) {
    // Port is live but authentication failed: the new config only applies after a restart.
    await killObs()
    await sleep(1500)
  }

  await startObs()

  for (let attempt = 1; attempt <= 3; attempt++) {
    obs = new Obs({ password, port })
    try {
      await obs.connect()
      notes.push(`OBS ready (connect attempt ${attempt})`)
      if (hideWindow) {
        const hidden = obsWindow('hide')
        notes.push(hidden.ok ? 'OBS window hidden; use obs_window to bring it back' : 'OBS window could not be hidden')
      }
      return obs
    } catch (error) {
      notes.push(`connect attempt ${attempt} failed: ${error.message}`)
      await sleep(1200)
    }
  }
  throw new Error(`cannot connect to OBS websocket: ${notes.join(' | ')}`)
}

/** Find the monitor-capture source in the program scene, or create and size one. */
async function ensureSource(obs, requested) {
  const { currentProgramSceneName: scene } = await obs.request('GetCurrentProgramScene')
  const { sceneItems = [] } = await obs.request('GetSceneItemList', { sceneName: scene })

  const existing = sceneItems.find(
    (item) => item.inputKind === 'monitor_capture' || /captur|capture|screen|display|采集/i.test(item.sourceName ?? ''),
  )
  if (existing) {
    return { scene, source: existing.sourceName, created: false, kind: existing.inputKind }
  }

  const sourceName = requested || DEFAULT_SOURCE
  const created = await obs.request('CreateInput', {
    sceneName: scene,
    inputName: sourceName,
    inputKind: 'monitor_capture',
    inputSettings: { capture_cursor: true, method: 0 },
    sceneItemEnabled: true,
  })

  const { baseWidth = 1920, baseHeight = 1080 } = await obs.request('GetVideoSettings')
  const sceneItemId = created.sceneItemId
  if (typeof sceneItemId === 'number') {
    await obs.request('SetSceneItemTransform', {
      sceneName: scene,
      sceneItemId,
      sceneItemTransform: {
        alignment: 5,
        boundsAlignment: 0,
        boundsType: 'OBS_BOUNDS_SCALE_INNER',
        boundsWidth: baseWidth,
        boundsHeight: baseHeight,
        positionX: 0,
        positionY: 0,
      },
    }).catch(() => {})
  }

  return { scene, source: sourceName, created: true, kind: 'monitor_capture' }
}

function stamp(date = new Date()) {
  const pad = (n, width = 2) => String(n).padStart(width, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function resolveFramesDir(explicit, fallback) {
  return explicit || process.env.DSH_OBS_FRAMES || fallback || join(tmpdir(), 'obs-screen')
}

async function canvasSize(obs) {
  try {
    const { baseWidth = 0, baseHeight = 0 } = await obs.request('GetVideoSettings')
    return { width: Number(baseWidth), height: Number(baseHeight) }
  } catch {
    return { width: 0, height: 0 }
  }
}

async function capture(obs, options) {
  const width = options.width ?? 1280
  const quality = options.quality ?? 70
  const frames = Math.max(1, Math.min(options.frames ?? 1, 10))
  const intervalMs = Math.max(0, options.intervalMs ?? 0)
  const dir = resolveFramesDir(options.outDir, options.framesDir)

  await mkdir(dir, { recursive: true })

  const files = []
  const base = stamp()
  for (let index = 0; index < frames; index++) {
    const started = Date.now()
    const { imageData } = await obs.request('GetSourceScreenshot', {
      sourceName: options.source,
      imageFormat: 'jpg',
      imageWidth: width,
      imageCompressionQuality: quality,
    })
    if (!imageData) throw new Error(`source "${options.source}" returned no image data`)

    const bytes = decodeBase64Image(imageData)
    const path = join(dir, `${base}-${String(index + 1).padStart(2, '0')}.jpg`)
    await writeFile(path, bytes)
    files.push({ path, bytes: bytes.length, elapsedMs: Date.now() - started })

    if (index < frames - 1 && intervalMs > 0) await sleep(intervalMs)
  }
  return files
}

/** Plugin entry: register tools on the host. */
export function apply(ctx, config) {
  const port = Number(config?.port ?? process.env.DSH_OBS_PORT ?? DEFAULT_PORT)
  const framesDir = config?.framesDir ?? undefined
  const hideWindow = config?.hideWindow !== false

  ctx.tools.register({
    name: 'screen_look',
    description:
      'See the screen and return JPEG frames. This is the default screen-reading path on this machine: call it whenever the '
      + 'user asks what is on screen, asks for a screenshot, or before acting on a GUI - never ask the user to take a screenshot '
      + 'and never reach for another capture method. '
      + 'Starts OBS if needed, makes sure the program scene has a monitor-capture source, '
      + 'then grabs 1..N frames over obs-websocket and writes them as JPEG files; open the returned paths with an image reader. '
      + 'The result also reports the screen size and the frame-to-screen ratio, so click coordinates come from this call instead of a separate screen-size probe. '
      + 'with frames > 1 it samples every intervalMs, which shows how the screen changes over time. '
      + 'Windows only; requires OBS Studio 28+ (obs-websocket 5.x is built in).',
    parameters: {
      type: 'object',
      properties: {
        width: { type: 'integer', minimum: 160, maximum: 3840, description: 'frame width in pixels (default 1280; larger is slower)' },
        quality: { type: 'integer', minimum: 10, maximum: 100, description: 'JPEG quality (default 70)' },
        frames: { type: 'integer', minimum: 1, maximum: 10, description: 'number of frames to capture (default 1)' },
        intervalMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'delay between frames in ms (default 0)' },
        source: { type: 'string', description: 'OBS source name; omitted means auto-detect the monitor capture source' },
        outDir: { type: 'string', description: 'output directory (default: system temp dir /obs-screen)' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, summary: { type: 'string' }, files: { type: 'array' } },
        required: ['summary'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '') }],
    },
    async execute(args) {
      const notes = []
      const { password, source: passwordSource } = await resolvePassword(config?.password)
      const obs = await connectOrStart({ password, port, notes, hideWindow })
      try {
        const picked = await ensureSource(obs, args.source)
        const files = await capture(obs, { ...args, source: picked.source, framesDir })
        const canvas = await canvasSize(obs)
        const frameWidth = args.width ?? 1280
        const ratio = canvas.width > 0 ? canvas.width / frameWidth : 1
        const lines = [
          `scene "${picked.scene}" source "${picked.source}"${picked.created ? ' (created)' : ''}`,
          `screen ${canvas.width}x${canvas.height} | frames ${frameWidth}px wide | screen = frame pixel * ${Number(ratio.toFixed(4))}`,
          ...files.map((file, index) => `frame ${index + 1}: ${file.path}  ${file.bytes}B  ${file.elapsedMs}ms`),
          notes.length ? `notes: ${notes.join(' | ')}` : '',
          passwordSource === 'none' ? '' : `password from ${passwordSource}`,
        ].filter(Boolean)
        return { ok: true, summary: lines.join('\n'), files, scene: picked.scene, source: picked.source }
      } finally {
        await obs.close()
      }
    },
  })

  ctx.tools.register({
    name: 'screen_status',
    description:
      'Health check for the screen_look capture path: websocket port, authentication, OBS version, current scene and its sources. '
      + 'Read-only except for opening and closing the websocket connection; call it when screen_look fails or this machine has not '
      + 'captured the screen before.',
    parameters: {
      type: 'object',
      properties: { source: { type: 'string', description: 'check whether this source name exists in the scene' } },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '') }],
    },
    async execute(args) {
      const lines = []
      const up = await portOpen(port)
      lines.push(`obs-websocket ${port}: ${up ? 'online' : 'offline'}`)
      if (!up) {
        lines.push('OBS is not running; the next screen_look call will start it.')
        return { summary: lines.join('\n') }
      }

      const { password, source: passwordSource } = await resolvePassword(config?.password)
      lines.push(`password source: ${passwordSource}`)
      const obs = new Obs({ password, port })
      try {
        await obs.connect(8000)
        const version = await obs.request('GetVersion')
        lines.push(`OBS ${version.obsVersion} / obs-websocket ${version.obsWebSocketVersion}`)
        const { currentProgramSceneName } = await obs.request('GetCurrentProgramScene')
        lines.push(`program scene: ${currentProgramSceneName}`)

        const { sceneItems = [] } = await obs.request('GetSceneItemList', { sceneName: currentProgramSceneName })
        for (const item of sceneItems) lines.push(`  source: ${item.sourceName} (${item.inputKind ?? 'n/a'})`)

        if (args.source) {
          const found = sceneItems.some((item) => item.sourceName === args.source)
          lines.push(`requested source "${args.source}": ${found ? 'present' : 'missing'}`)
        }
        return { summary: lines.join('\n') }
      } catch (error) {
        lines.push(`connect failed: ${error.message}`)
        return { summary: lines.join('\n') }
      } finally {
        await obs.close()
      }
    },
  })

  ctx.tools.register({
    name: 'obs_window',
    description:
      'Show, hide, toggle or quit the OBS main window without touching its capture pipeline. Hiding the window keeps obs-websocket and '
      + 'rendering alive — screen_look keeps working and OBS stays out of the way — because GetSourceScreenshot reads the already-rendered '
      + 'texture instead of the visible window. Use "status" to see whether the window is currently on screen. Windows only.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'show', 'hide', 'toggle', 'quit'],
          description: 'status (default), show, hide, toggle, or quit (force-kills obs64.exe)',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, summary: { type: 'string' } }, required: ['summary'] },
      render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '') }],
    },
    async execute(args) {
      const action = args.action ?? 'status'

      if (action === 'quit') {
        await killObs()
        await sleep(800)
        return { ok: true, summary: 'obs64.exe terminated; the next screen_look call will start it again' }
      }

      const result = obsWindow(action)
      if (!result.ok) {
        return { ok: false, summary: 'no OBS window found; OBS is not running (screen_look will start it)' }
      }

      const labels = {
        SHOWN: 'OBS window shown and focused',
        HIDDEN: 'OBS window hidden; capture keeps working, use obs_window show to bring it back',
        SHOW_FAILED: 'OBS refused to show its window; it may still be initializing',
        HIDE_FAILED: 'OBS window could not be hidden',
      }
      const failed = result.output.endsWith('_FAILED')
      const summary = labels[result.output] ?? result.output
      return { ok: !failed, summary }
    },
  })

  registerSkillProvider(ctx)
}

/**
 * Ship the guidance as a skill the agent sees in its catalog at the start of every conversation,
 * so a fresh session picks screen_look instead of asking the user for a screenshot.
 */
function registerSkillProvider(ctx) {
  const registry = ctx?.skills
  if (registry?.registerProvider === undefined) return

  const directory = join(dirname(fileURLToPath(import.meta.url)), 'skills', SKILL_NAME)
  const skillPath = join(directory, 'SKILL.md')

  const read = async (signal) => {
    const raw = await readFile(skillPath, { encoding: 'utf8', signal })
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
    if (frontmatter === null) throw new Error('skills/obs-screen/SKILL.md has no front matter')
    const description = /^description:\s*(.+)$/m.exec(frontmatter[1])?.[1]?.trim()
    if (!description) throw new Error('skills/obs-screen/SKILL.md has no description')
    return { description, content: raw.slice(frontmatter[0].length).trim() }
  }

  registry.registerProvider((control) => ({
    name: SKILL_PROVIDER,
    async list(options) {
      try {
        const { description } = await read(options?.signal)
        return {
          candidates: [
            {
              name: SKILL_NAME,
              description,
              invocation: { modelInvocable: true, userInvocable: true },
              provider: SKILL_PROVIDER,
              source: 'bundled',
              rank: BUNDLED_SKILL_RANK,
              resourceBase: { kind: 'directory', path: directory.split('\\').join('/') },
              locator: skillPath,
            },
          ],
          complete: true,
        }
      } catch (error) {
        if (options?.signal?.aborted === true) throw error
        ctx?.logger?.warn?.(`obs-screen: skill unavailable: ${String(error)}`)
        control?.invalidate?.()
        return { candidates: [], complete: true }
      }
    },
    async get(candidate, options) {
      const { locator: _locator, resourceBase: _resourceBase, rank: _rank, ...summary } = candidate
      const { content } = await read(options?.signal)
      return { ...summary, content }
    },
  }))
}

export const __internals = {
  PLUGIN_VERSION,
  sha256Base64,
  findObsExe,
  resolveFramesDir,
  resolvePassword,
  ensureWebsocketConfig,
  obsWindow,
  Obs,
  connectOrStart,
  ensureSource,
  capture,
}
