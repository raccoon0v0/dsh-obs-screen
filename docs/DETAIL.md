# 介绍与实现细节

## 与 DSH 自带识屏的区别

DSH 自带的识屏只有浏览器这一条路：`snapshot` / `a11y` 读 DOM 与可访问性树，`screenshot` 经 CDP 截当前页面。读结构化信息它无可替代，但覆盖面止步于浏览器边界——桌面、原生窗口、游戏、独占全屏都看不到。

| 维度 | DSH 自带（DOM / 浏览器截图） | 本插件（OBS） |
|---|---|---|
| 能看什么 | 仅可控的浏览器页面 | 整个桌面、原生窗口、游戏、独占全屏应用 |
| 单帧延迟 | 渲染进程编码 + 协议往返，百毫秒级 | **13–24 ms**（1280×800 q70）、45 ms（1080p） |
| 连续采样 | 一张一张来，节奏被工具往返卡住 | 一次调用连拍 1–10 帧，间隔自定 |
| 分辨率控制 | 受视口与 devicePixelRatio 限制 | 服务端缩放到 160–3840，token 可精确控制 |
| 前置依赖 | 必须有可控浏览器；Web iframe 截图不可用 | 不依赖浏览器，宿主进程直连本地 OBS |
| 结构化语义 | 强项：DOM 文本，不需要视觉模型 | 弱项：只有像素，语义交给视觉模型 |
| 可用成本 | 零配置 | 需要 OBS；但拉起、配置、鉴权、建源全自动 |

分工原则：**DOM 能读清楚的地方不要截图，截图要用在 DOM 够不到的地方**。两者互补，不是替代。

本插件额外提供 `obs_window`：OBS 被插件拉起后默认隐藏主窗口（`config.hideWindow`），抓帧不受影响——`GetSourceScreenshot` 取的是已渲染纹理，与窗口可见性无关。

## 依赖的工具

**运行期必需**

| 组件 | 用途 | 版本 / 来源 |
|---|---|---|
| OBS Studio | 采集与渲染 | ≥ 28，实测 33.0.3 |
| obs-websocket | 控制与取帧通道 | 5.x 内置，实测 5.7.6，`127.0.0.1:4455` |
| `monitor_capture` 源 | 抓整个桌面 | OBS 内置；缺失时自动创建并适配画布 |
| DSH `tools` 服务 | 注册 `screen_look` / `screen_status` / `obs_window` | 宿主提供，`inject: ['tools']` |
| `read_image` | 模型真正“看见”返回的 JPEG | 宿主工具 |
| Node 内置：全局 `WebSocket`、`node:child_process`、`node:fs`、`node:fs/promises`、`node:os`、`node:path` | 连接、进程管理、落盘；SHA256 自实现 | Node ≥ 22（宿主自带） |
| PowerShell | 仅 `obs_window`：`EnumWindows` / `ShowWindow` 隐藏或唤出窗口 | Windows 自带 |

**协议面**：op0 Hello、op1 Identify、op2 Identified、op6 Request、op7 RequestResponse、op9 IdentifyFailure；请求 `GetVersion`、`GetCurrentProgramScene`、`GetSceneList`、`GetSceneItemList`、`CreateInput`、`GetVideoSettings`、`SetSceneItemTransform`、`GetSourceScreenshot`。

**明确不需要**：ffmpeg（只剩对比方案才用）、浏览器 / CDP、第三方 npm 包（SHA256 纯 JS）、Python / OpenCV、管理员权限。

**读写位置**：读 `%APPDATA%\obs-studio\plugin_config\obs-websocket\config.json`（改动前备份 `.bak`）；写 `framesDir` 输出目录。

## Shape

```
DSH tool call
   └─ screen_look / screen_status        (registered in apply())
        ├─ resolvePassword()             plugin config → DSH_OBS_PASSWORD → OBS config.json
        ├─ findObsExe()                  DSH_OBS_EXE → registry → common install paths
        ├─ connectOrStart()              probe port → connect or launch obs64.exe --multi
        ├─ ensureSource()                reuse monitor_capture, else CreateInput + fit to canvas
        └─ capture()                     GetSourceScreenshot loop → JPEG on disk
```

`Obs` is a minimal obs-websocket 5.x client over the global `WebSocket`:

| op | direction | meaning |
|---|---|---|
| 0 | server → client | Hello (includes `authentication.salt/challenge`) |
| 1 | client → server | Identify (`rpcVersion: 1`, `authentication`) |
| 2 | server → client | Identified |
| 6 | client → server | Request (`requestType`, `requestId`, `requestData`) |
| 7 | server → client | RequestResponse (`requestStatus`, `responseData`) |
| 9 | server → client | IdentifyFailure |

Auth string is `base64(sha256(base64(sha256(password + salt)) + challenge))`, implemented in
plain JS so the plugin ships with zero dependencies.

## Start-up state machine

```
portOpen(port)?
 ├─ yes → connect()
 │         ├─ ok ──────────────────────────────→ return (fast path, ~20ms)
 │         └─ auth failed → align config → if port still live: taskkill + 1.5s
 └─ no  → align config → startObs() → wait ≤25s for port
                                    → connect ×3 with 1.2s backoff
```

`ensureWebsocketConfig` writes `server_enabled/auth_required/server_port/server_password`
back into OBS's `config.json`, keeping a `.bak` copy. It only touches the file when
something actually differs.

## Source selection

`GetSceneItemList` on the program scene; the first item whose `inputKind` is
`monitor_capture` (or whose name matches `/captur|capture|screen|display|采集/i`) wins.
If nothing matches, `CreateInput` with `inputKind: 'monitor_capture'`, then
`SetSceneItemTransform` with `boundsType: OBS_BOUNDS_SCALE_INNER` and the canvas size from
`GetVideoSettings`, so a freshly created source is not cropped.

## Measurements

Desktop 1920×1080, OBS 33.0.3, obs-websocket 5.7.6, Windows 11. Each method captured the
same 10 frames back to back; numbers are the median of per-frame wall time including the
encode and the disk write.

| Method | Median | Output |
|---|---|---|
| `GetSourceScreenshot` 960 wide q65 | 13–15 ms | ~90 KB |
| `GetSourceScreenshot` 1280 wide q70 | 13–24 ms | ~110–220 KB |
| `GetSourceScreenshot` 1920 wide q70 | 45 ms | ~450 KB |
| Virtual camera (dshow) + `ffmpeg -frames:v 1` | 400 ms | 401 KB |
| Record to mkv + `ffmpeg -sseof -0.2 -frames:v 1` | 454 ms | 402 KB |

The two ffmpeg paths pay for device/encoder start-up on every call; the websocket path
reuses OBS's already-rendered texture.

## Background mode

`config.hideWindow` (default `true`) hides the OBS main window right after a
plugin-initiated launch, so OBS leaves the desktop and the taskbar alone. Hiding is
sound because `GetSourceScreenshot` reads the already-rendered texture, not the
visible window: with the window hidden the same 1280×800 q70 frame came back in
13–20 ms with an unchanged brightness distribution (mean 40.3, std 47.9).

Node has no Win32 bindings, so the window handle is found and toggled through a
one-shot PowerShell process: `EnumWindows` matching a title prefix `OBS` (the Qt
window class is `Qt6111QWindowIcon` and is not stable across Qt versions), then
`ShowWindow(hwnd, SW_SHOW | SW_HIDE)`. The script is passed with `-EncodedCommand`
(base64 UTF-16LE) to stay clear of quoting. One call costs ~1.2 s, which only
matters at launch or when the human toggles it by hand.

`obs_window` verifies the outcome with `IsWindowVisible` and retries up to five
times with 120 ms spacing, because a freshly started OBS occasionally re-applies
its own hidden state a few frames after the first `ShowWindow`.

## Edge cases

- **Black frames**: the monitor capture source mirrors the active desktop; lock screen,
  UAC secure desktop and exclusive-fullscreen switches can hand back black.
- **OBS not installed**: `findObsExe()` returns null and the error names `DSH_OBS_EXE`.
- **Wrong password with a live port**: the config is rewritten, OBS is killed and
  relaunched — a user's own password in OBS is therefore replaced by the plugin's.
  Set the plugin password to the OBS one to avoid the restart.
- **Port busy by something that is not OBS**: handshake fails, then OBS is started and
  the connect retries; the error message carries every attempt.
- **Long capture**: `frames × intervalMs` is bounded at 10 × 5000 ms; the whole call has
  no global timeout beyond the host's.
