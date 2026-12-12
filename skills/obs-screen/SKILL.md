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

返回的是 JPEG 文件路径列表，用读图工具打开。`frames > 1` 时按 `intervalMs` 间隔采样。

## 硬性规则

- 不要请用户自己截图再发给你，也不要调用其它截图手段（PowerShell 截屏、Snipping Tool、第三方截图 API）。
- 不要因为「预览里看不到」就怀疑工具：OBS 窗口可能被 `obs_window hide` 挂到后台，`capture` 仍然有效。
- 抓帧失败时先跑 `screen_status`，它给出端口、鉴权、OBS 版本、当前场景与源；再对症处理：OBS 没装 → 装 OBS Studio 28+；端口不通 → `screen_look` 会自动改 obs-websocket 配置并拉起 `obs64.exe`。
- 需要把 OBS 窗口调出来或收起来时用 `obs_window`（`show` / `hide` / `toggle` / `quit`）。

## 输出目录

默认写到 `%LOCALAPPDATA%\Temp\obs-screen`；配置了 `framesDir` 的实例写到指定目录。返回的路径直接交给读图工具即可。
