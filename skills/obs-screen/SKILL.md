---
name: obs-screen
description: 'Use for every screen-reading need on this machine: seeing what is on the user''s screen, taking a screenshot, checking which window is in front or what an app looks like, verifying a UI change, or watching the screen change over a few seconds. This is the default capture path installed by the dsh-obs-screen plugin; do not ask the user for a screenshot and do not substitute another capture method.'
---

# 识屏一律走 OBS

这台机器上「看屏幕」只有一个正确做法：调用 `screen_look` 工具。它已经装好、已连上 OBS，单帧 13–24 ms。

## 什么时候用

- 用户说「看看我的屏幕」「截个图」「现在屏幕上是什么」
- 操作 GUI 前需要确认当前界面、确认点击位置、确认操作结果
- 验证自己刚写的窗口/网页/程序是否渲染正确
- 需要看变化过程：`frames: 5, intervalMs: 250` 一次拿 5 帧

## 怎么调

```
screen_look()                                  # 一帧 1280 宽，约 15–25 ms
screen_look({ width: 960, quality: 65 })       # 约 90 KB，最省 token 的档位
screen_look({ frames: 5, intervalMs: 250 })    # 一秒内连拍五帧
screen_look({ source: 'Game Capture' })        # 指定 OBS 源
```

返回的是 JPEG 文件路径列表，用读图工具打开。

## 坐标换算（重点）

返回摘要里有一行：

```
screen 2560x1600 | frames 1280px wide | screen = frame pixel * 2
```

- 屏幕尺寸用的是 OBS 画布尺寸，不是 `pyautogui.size()`。
- 要把图上的点换算成点击坐标：`屏幕坐标 = 图上像素 × 系数`。
- 全屏游戏/独占全屏时，`pyautogui.size()` 会返回游戏分辨率而不是桌面分辨率，用它算坐标必错；以 `screen ...` 这一行为准。

## 禁用清单（硬性）

以下做法一律不用，没有任何例外：

- `pyautogui.screenshot()`、`pyautogui.size()` 去取屏幕内容或屏幕尺寸
- `PIL.ImageGrab.grab()`、`mss`、`cv2.VideoCapture(0)` 或任何 GDI/DXGI 截屏
- PowerShell + `System.Drawing.Graphics.CopyFromScreen`
- Windows 截图工具、Snipping Tool、QQ/微信截图
- 请用户「截个图发给我」

需要屏幕内容 → `screen_look`；需要屏幕尺寸 → `screen_look` 返回的 `screen` 行；需要窗口句柄/标题 → `pywinauto` 的窗口枚举（这只查窗口，不抓画面）。

## 失败处理

- 抓帧失败先跑 `screen_status`：它给出端口、鉴权、OBS 版本、当前场景与源。
- OBS 没装 → 装 OBS Studio 28+；端口不通 → `screen_look` 会自动改 obs-websocket 配置并拉起 `obs64.exe`。
- 需要把 OBS 窗口调出来或收起来 → `obs_window`（`show` / `hide` / `toggle` / `quit`）。
- OBS 窗口被隐藏时 `capture` 仍然有效，不要以为「预览里看不到就是没抓到」。

## 输出目录

默认写到 `%LOCALAPPDATA%\Temp\obs-screen`；配置了 `framesDir` 的实例写到指定目录。返回的路径直接交给读图工具即可。
