/**
 * Integration test for dsh-obs-screen: connects to a live OBS, exercises the same code
 * paths the tools use, and validates the JPEG output. Run with the harness node:
 *
 *   ELECTRON_RUN_AS_NODE=1 "C:/.../DeepSeek Harness.exe" test-integration.mjs
 */
import { readFile } from 'node:fs/promises'

const mod = await import('file:///D:/dsh-home/plugins/obs-screen-plugin/index.js')
const { __internals: I } = mod

const results = []
const check = (label, ok, detail = '') => {
  results.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
}

// 1. version metadata
check('PLUGIN_VERSION', /^\d+\.\d+\.\d+$/.test(I.PLUGIN_VERSION), I.PLUGIN_VERSION)

// 2. password discovery
const pw = await I.resolvePassword('')
check('resolvePassword finds OBS password', pw.password.length > 0, `source=${pw.source}, len=${pw.password.length}`)

// 3. connect (OBS already running)
const notes = []
let obs
try {
  obs = await I.connectOrStart({ password: pw.password, port: 4455, notes })
  check('connectOrStart', true, notes.join(' | '))
} catch (error) {
  check('connectOrStart', false, error.message)
}

if (obs) {
  // 4. version request
  const version = await obs.request('GetVersion')
  check('GetVersion', Boolean(version.obsVersion), `OBS ${version.obsVersion} / ws ${version.obsWebSocketVersion}`)

  // 5. scene enumeration
  const { currentProgramSceneName } = await obs.request('GetCurrentProgramScene')
  check('GetCurrentProgramScene', Boolean(currentProgramSceneName), currentProgramSceneName)

  // 6. source resolution (existing monitor_capture)
  const picked = await I.ensureSource(obs, undefined)
  check('ensureSource reuses existing capture source', picked.created === false && Boolean(picked.source), `${picked.source} (${picked.kind})`)

  // 7. single frame + JPEG validation
  const dir = 'D:/dsh-home/work/samples/plugin-test'
  const [frame] = await I.capture(obs, { source: picked.source, width: 1280, quality: 70, frames: 1, outDir: dir })
  const bytes = await readFile(frame.path)
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
  check('capture 1 frame is valid JPEG', isJpeg, `${frame.path} ${frame.bytes}B ${frame.elapsedMs}ms`)

  // 8. burst capture timing
  const started = Date.now()
  const burst = await I.capture(obs, { source: picked.source, width: 960, quality: 60, frames: 3, intervalMs: 150, outDir: dir })
  const total = Date.now() - started
  check('burst capture 3 frames', burst.length === 3, `wall ${total}ms, per-frame ${burst.map((f) => f.elapsedMs + 'ms').join(' ')}`)

  // 9. bad source must fail cleanly
  let badError = null
  try {
    await I.capture(obs, { source: 'definitely-not-a-source', width: 320, quality: 50, frames: 1, outDir: dir })
  } catch (error) {
    badError = error.message
  }
  check('unknown source raises a clear error', Boolean(badError), badError ?? 'no error raised')

  // 10. window control: hide, capture while hidden, show again
  const hidden = I.obsWindow('hide')
  check('obs_window hide', hidden.ok && hidden.output === 'HIDDEN', hidden.output)
  const statusHidden = I.obsWindow('status')
  check('window reports hidden', statusHidden.output.includes('VISIBLE False'), statusHidden.output)

  const [hiddenFrame] = await I.capture(obs, { source: picked.source, width: 1280, quality: 70, frames: 1, outDir: dir })
  const hiddenBytes = await readFile(hiddenFrame.path)
  const hiddenIsJpeg = hiddenBytes[0] === 0xff && hiddenBytes[1] === 0xd8 && hiddenBytes.length > 20000
  check('capture works while window is hidden', hiddenIsJpeg, `${hiddenFrame.bytes}B ${hiddenFrame.elapsedMs}ms`)

  const shown = I.obsWindow('show')
  check('obs_window show', shown.ok && shown.output === 'SHOWN', shown.output)
  const statusShown = I.obsWindow('status')
  check('window reports visible', statusShown.output.includes('VISIBLE True'), statusShown.output)

  await obs.close()
  check('close() is idempotent', await obs.close().then(() => true))
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
