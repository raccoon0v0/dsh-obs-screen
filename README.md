# dsh-obs-screen

**中文** · [English](#english) · [Français](#français)

给 DeepSeek Harness 装一只随时能睁开的眼睛：一次 `screen_look` 调用，自动拉起 OBS、连上 obs-websocket、把屏幕抓成 JPEG 落到磁盘，十几毫秒一帧。

---

## 中文

### 这是什么

DSH（DeepSeek Harness）插件。它把 OBS Studio 变成一个低延迟的截屏后端，向模型暴露三个工具：

| 工具 | 作用 |
|---|---|
| `screen_look` | 抓 1–10 帧屏幕，返回每帧的绝对路径、字节数与耗时 |
| `screen_status` | 只读体检：websocket 端口、鉴权、OBS 版本、当前场景与源 |
| `obs_window` | 隐藏 / 唤出 / 切换 / 结束 OBS 窗口；隐藏时抓帧照常 |

### 为什么用 OBS

抓屏有三条路，实测（1920×1080 桌面，1280×800 JPEG q70）：

| 路径 | 单帧耗时 | 说明 |
|---|---|---|
| **obs-websocket `GetSourceScreenshot`** | **13–24 ms** | 取 OBS 已渲染的纹理，只编码一次 |
| OBS 虚拟摄像头 + ffmpeg 抽帧 | ~400 ms | 每次打开 dshow 设备，冷启动成本高 |
| OBS 录制 + ffmpeg 回读末帧 | ~454 ms | 编码缓冲 + seek 双重开销 |

快 15–20 倍，而且整条链路不需要 ffmpeg、不依赖任何第三方 npm 包——obs-websocket 的 SHA256 握手用纯 JS 实现。

### 与传统 DSH 识屏的区别

DSH 自带的识屏只有一条路：走浏览器。`snapshot`/`a11y` 读 DOM 与可访问性树，`screenshot` 经 CDP 截当前页面。结构化文本上它无可替代，但覆盖面止步于浏览器。

| 维度 | DSH 自带（浏览器 DOM / 截图） | 本插件（OBS） |
|---|---|---|
| 能看什么 | 仅可控的浏览器页面 | 整个桌面、原生窗口、游戏、独占全屏应用 |
| 单帧延迟 | 截图要过渲染进程编码 + 协议往返，百毫秒级 | **13–24 ms**（1280×800 q70）、45 ms（1080p） |
| 连续采样 | 一张一张来，节奏被工具往返卡住 | 一次调用连拍 1–10 帧，间隔自定 |
| 分辨率控制 | 受视口与 devicePixelRatio 限制 | 服务端缩放到 160–3840，token 可精确控制 |
| 前置依赖 | 必须有可控浏览器；Web iframe 截图直接不可用 | 不依赖浏览器，宿主进程直连本地 OBS |
| 结构化语义 | 强项：DOM 文本，无需视觉模型 | 弱项：只有像素，语义交给视觉模型 |
| 可用成本 | 零配置 | 需要 OBS；但拉起、配置、鉴权、建源全自动 |

一句话分工：**DOM 能读清楚的地方不要截图；截图要用在 DOM 够不到的地方**——桌面、原生应用、游戏，以及需要 20 ms 级连续观察的动态画面。两者互补，不是替代关系。

### 依赖的工具

**运行期必需**

| 组件 | 用途 | 版本 / 来源 |
|---|---|---|
| OBS Studio | 采集与渲染 | ≥ 28，实测 33.0.3 |
| obs-websocket | 控制与取帧通道 | 5.x 内置，实测 5.7.6，`127.0.0.1:4455` |
| `monitor_capture` 源 | 抓整个桌面 | OBS 内置；缺失时插件自动创建并适配画布 |
| DSH `tools` 服务 | 注册 `screen_look` / `screen_status` / `obs_window` | 宿主提供，`inject: ['tools']` |
| `read_image` | 让模型真正“看见”返回的 JPEG | 宿主工具 |
| Node 内置：全局 `WebSocket`、`node:child_process`、`node:fs`、`node:fs/promises`、`node:os`、`node:path` | 连接、进程管理、落盘；SHA256 自实现，连 `node:crypto` 都不用 | Node ≥ 22（宿主自带） |
| PowerShell | 仅 `obs_window` 用：`EnumWindows` / `ShowWindow` 隐藏或唤出 OBS 窗口 | Windows 自带 |

**用到的 obs-websocket 协议面**

- 控制帧：op0 Hello、op1 Identify、op2 Identified、op6 Request、op7 RequestResponse、op9 IdentifyFailure
- 请求：`GetVersion`、`GetCurrentProgramScene`、`GetSceneList`、`GetSceneItemList`、`CreateInput`、`GetVideoSettings`、`SetSceneItemTransform`、`GetSourceScreenshot`

**明确不需要**

| 不需要 | 原因 |
|---|---|
| ffmpeg | 只有对比方案②③才需要，本插件链路完全不碰 |
| 浏览器 / CDP | 与浏览器无关，桌面级抓取不经过页面 |
| 第三方 npm 包 | SHA256 用纯 JS 实现，零依赖 |
| Python / OpenCV | 不参与任何环节 |
| 管理员权限 | 普通用户权限即可（OBS 自身要求除外） |

**读写的位置**

- 读：`%APPDATA%\obs-studio\plugin_config\obs-websocket\config.json`（改动前自动备份 `.bak`）
- 写：输出目录 `framesDir`，留空则落到系统临时目录下的 `obs-screen`

### 能力

- **自动拉起**：OBS 没运行就 `obs64.exe --multi` 启动，等端口就绪后连接；连不上会改配置、重启、重试三次
- **后台运行**：拉起后把 OBS 主窗口隐藏（`config.hideWindow: false` 可关），抓帧照常工作，`obs_window` 随时调出来
- **自动找源**：当前场景里已有 `monitor_capture` 源就直接用；没有就新建一个并按画布尺寸缩放
- **连拍**：`frames` + `intervalMs`，一次调用采样一段变化过程
- **密码自适应**：优先级为插件配置 → `DSH_OBS_PASSWORD` → 直接读 obs-websocket 的 `config.json`
- **零依赖**：只用 Node 内置的 `node:child_process` / `node:fs` / WebSocket
- **自带技能**：插件注册 `obs-screen` 技能进模型技能目录，新会话开局就知道「识屏一律用 `screen_look`」，不用每次提醒，也不会退回内置截图

### 要求

- Windows（拉起 OBS 用 `taskkill` 与 `obs64.exe`）
- OBS Studio 28+（内置 obs-websocket 5.x）
- Node 22+（宿主自带）

### 安装

```bash
# 从本地目录安装到 DSH
dsh plugin install /path/to/dsh-obs-screen
```

或在 DSH 的插件面板里选「安装本地插件」，指向本目录。

配置项（写在 `cordis.patch.yml` 的 `config` 下）：

```yaml
- insert:
    - id: obs-screen
      name: dsh-obs-screen
      config:
        port: 4455              # obs-websocket 端口
        password: ''            # 留空则自动读取 OBS 配置里的密码
        framesDir: ''           # 截图默认目录，留空则用系统临时目录/obs-screen
        hideWindow: true        # 拉起 OBS 后隐藏主窗口，抓帧不受影响
```

### 用法

```js
screen_look()                                  // 一帧 1280 宽，约 15ms
screen_look({ width: 960, quality: 60 })       // 更省：约 90KB/帧
screen_look({ frames: 5, intervalMs: 250 })    // 一秒连拍五帧，看变化过程
screen_status()                                // 体检，不产生副作用
obs_window({ action: 'hide' })                 // 把 OBS 窗口收起来
obs_window({ action: 'show' })                 // 调出来
obs_window({ action: 'quit' })                 // 直接结束 OBS
```

### 参数

`screen_look`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `width` | int 160–3840 | 1280 | 输出宽度 |
| `quality` | int 10–100 | 70 | JPEG 质量 |
| `frames` | int 1–10 | 1 | 帧数 |
| `intervalMs` | int 0–5000 | 0 | 帧间隔 |
| `source` | string | 自动 | 指定 OBS 源名 |
| `outDir` | string | 系统临时目录/obs-screen | 输出目录 |

`screen_status`

| 参数 | 说明 |
|---|---|
| `source` | 检查该源是否存在于场景中 |

`obs_window`

| 参数 | 说明 |
|---|---|
| `action` | `status`（默认）/ `show` / `hide` / `toggle` / `quit` |

隐藏窗口不影响抓帧：`GetSourceScreenshot` 取的是已经渲染好的纹理，不依赖窗口是否可见，实测隐藏前后同为 13–20ms、亮度分布一致。

### 限制

- 抓的是**当前活动桌面**；锁屏、UAC 提权提示、独占全屏切换期间可能拿到黑帧
- 只支持 Windows
- 首次拉起 OBS 约 3–8 秒（OBS 启动本身慢），之后每次调用 15ms 起步
- 修改 obs-websocket 配置会备份为 `config.json.bak`；如果你在 OBS 里设了别的密码，插件会以配置优先

### 许可

MIT

---

## English

### What it is

A DeepSeek Harness (DSH) plugin that turns OBS Studio into a low-latency screen-capture backend. It exposes three tools to the model:

| Tool | Purpose |
|---|---|
| `screen_look` | Grab 1–10 frames, return each frame's absolute path, byte size and elapsed time |
| `screen_status` | Read-only health check: websocket port, auth, OBS version, current scene and sources |
| `obs_window` | Hide / show / toggle / quit the OBS window; capture keeps working while hidden |

### Why OBS

Three capture paths, measured on a 1920×1080 desktop at 1280×800 JPEG q70:

| Path | Per frame | Note |
|---|---|---|
| **obs-websocket `GetSourceScreenshot`** | **13–24 ms** | Reuses OBS's rendered texture, encoded once |
| OBS virtual camera + ffmpeg pull | ~400 ms | Opens a dshow device every time |
| OBS recording + ffmpeg seek-to-last | ~454 ms | Encoder buffer plus seek cost |

15–20× faster, and the whole path needs neither ffmpeg nor any third-party npm package — the obs-websocket SHA256 handshake is plain JavaScript.

### Versus DSH's built-in screen reading

DSH's built-in path is browser-only: `snapshot`/`a11y` read the DOM and accessibility tree, `screenshot` captures the current page over CDP. Nothing beats it for structured text, but it stops at the browser boundary.

| Dimension | Built-in (DOM / browser screenshot) | This plugin (OBS) |
|---|---|---|
| What it can see | Controllable browser pages only | The whole desktop, native windows, games, exclusive-fullscreen apps |
| Per-frame latency | Renderer-side encode plus protocol round-trip, hundreds of ms | **13–24 ms** at 1280×800 q70, 45 ms at 1080p |
| Continuous sampling | One frame per call, paced by the tool round-trip | 1–10 frames per call with your own interval |
| Resolution control | Bounded by the viewport and devicePixelRatio | Server-side scale to 160–3840, token cost is predictable |
| Prerequisite | A controllable browser; Web iframe screenshots are unavailable | No browser involved, the host talks to local OBS directly |
| Structural semantics | Strength: DOM text, no vision model needed | Weakness: pixels only, semantics go to the vision model |
| Cost to first frame | Zero setup | Needs OBS, but launch, config, auth and source creation are automatic |

Division of labour: **do not screenshot what the DOM can read; screenshot what the DOM cannot reach** — the desktop, native apps, games, and anything that changes on a 20 ms scale. The two complement each other rather than compete.

### Tools and dependencies

**Required at runtime**

| Component | Role | Version / source |
|---|---|---|
| OBS Studio | Capture and rendering | ≥ 28, tested on 33.0.3 |
| obs-websocket | Control and frame channel | 5.x built in, tested 5.7.6, `127.0.0.1:4455` |
| `monitor_capture` source | Captures the whole desktop | Built into OBS; created and fitted automatically when missing |
| DSH `tools` service | Registers `screen_look` / `screen_status` / `obs_window` | Host service, `inject: ['tools']` |
| `read_image` | Lets the model actually see the returned JPEG | Host tool |
| Node built-ins: global `WebSocket`, `node:child_process`, `node:fs`, `node:fs/promises`, `node:os`, `node:path` | Connection, process control, writing frames; SHA256 is hand-written, not even `node:crypto` | Node ≥ 22 (provided by the host) |
| PowerShell | Only for `obs_window`: `EnumWindows` / `ShowWindow` to hide or reveal OBS | Built into Windows |

**obs-websocket protocol used**

- Frames: op0 Hello, op1 Identify, op2 Identified, op6 Request, op7 RequestResponse, op9 IdentifyFailure
- Requests: `GetVersion`, `GetCurrentProgramScene`, `GetSceneList`, `GetSceneItemList`, `CreateInput`, `GetVideoSettings`, `SetSceneItemTransform`, `GetSourceScreenshot`

**Explicitly not required**

| Not needed | Why |
|---|---|
| ffmpeg | Only the comparison paths need it; this plugin never touches it |
| Browser / CDP | Desktop capture never goes through a page |
| Third-party npm packages | SHA256 is plain JavaScript, zero dependencies |
| Python / OpenCV | Not part of any step |
| Administrator rights | A normal user account is enough (whatever OBS itself asks for aside) |

**Paths read and written**

- Read: `%APPDATA%\obs-studio\plugin_config\obs-websocket\config.json`, backed up to `.bak` before any change
- Write: the `framesDir` output directory, defaulting to `obs-screen` under the system temp directory

### What it does

- Bundles an `obs-screen` skill: the plugin registers it into the agent's skill catalog, so a brand-new conversation already knows to call `screen_look` for any screen read instead of falling back to another capture path

- **Auto-start**: if OBS is not running, launches `obs64.exe --multi`, waits for the port, then connects; on failure it rewrites the websocket config, restarts OBS and retries three times
- **Background mode**: the OBS window is hidden after launch (`config.hideWindow: false` to keep it), capture keeps working, and `obs_window` brings it back on demand
- **Auto-source**: reuses the existing `monitor_capture` source in the program scene, or creates one and scales it to the canvas
- **Burst capture**: `frames` plus `intervalMs` samples how the screen changes over time
- **Password discovery**: plugin config → `DSH_OBS_PASSWORD` → the password stored in obs-websocket's `config.json`
- **Zero dependencies**: only Node built-ins plus the global WebSocket

### Requirements

- Windows (uses `taskkill` and `obs64.exe` to manage OBS)
- OBS Studio 28+ (ships obs-websocket 5.x)
- Node 22+ (provided by the host)

### Install

```bash
# install from a local checkout into DSH
dsh plugin install /path/to/dsh-obs-screen
```

Or use the DSH plugin panel's "install local plugin" action and point it at this directory.

Config (under `config` in `cordis.patch.yml`):

```yaml
- insert:
    - id: obs-screen
      name: dsh-obs-screen
      config:
        port: 4455              # obs-websocket port
        password: ''            # empty = read the password from OBS itself
        framesDir: ''           # default output directory; empty = temp dir/obs-screen
        hideWindow: true        # hide the OBS window after launch; capture is unaffected
```

### Usage

```js
screen_look()                                  // one 1280-wide frame, ~15ms
screen_look({ width: 960, quality: 60 })       // leaner: ~90KB per frame
screen_look({ frames: 5, intervalMs: 250 })    // five frames over one second
screen_status()                                // health check, no side effects
obs_window({ action: 'hide' })                 // tuck the OBS window away
obs_window({ action: 'show' })                 // bring it back
obs_window({ action: 'quit' })                 // stop OBS entirely
```

### Parameters

`screen_look`

| Parameter | Type | Default | Meaning |
|---|---|---|---|
| `width` | int 160–3840 | 1280 | output width |
| `quality` | int 10–100 | 70 | JPEG quality |
| `frames` | int 1–10 | 1 | frame count |
| `intervalMs` | int 0–5000 | 0 | delay between frames |
| `source` | string | auto | OBS source name |
| `outDir` | string | temp dir/obs-screen | output directory |

`screen_status`

| Parameter | Meaning |
|---|---|
| `source` | report whether this source exists in the scene |

`obs_window`

| Parameter | Meaning |
|---|---|
| `action` | `status` (default) / `show` / `hide` / `toggle` / `quit` |

Hiding the window does not affect capture: `GetSourceScreenshot` reads the already-rendered texture rather than the visible window — measured 13–20ms and identical brightness distribution before and after hiding.

### Limitations

- Captures the **active desktop**; lock screen, UAC prompts and exclusive-fullscreen transitions can yield black frames
- Windows only
- The first launch costs 3–8 seconds (OBS itself is slow to boot); afterwards a call starts at ~15ms
- Rewriting the obs-websocket config leaves a `config.json.bak`; an explicit plugin password wins over the one stored in OBS

### License

MIT

---

## Français

### C'est quoi

Un plugin pour DeepSeek Harness (DSH) qui transforme OBS Studio en moteur de capture d'écran à faible latence. Il expose trois outils au modèle :

| Outil | Rôle |
|---|---|
| `screen_look` | Capture 1 à 10 images, renvoie le chemin absolu, la taille et la durée de chacune |
| `screen_status` | Diagnostic en lecture seule : port websocket, authentification, version d'OBS, scène et sources |
| `obs_window` | Masque / affiche / bascule / ferme la fenêtre OBS ; la capture continue même masquée |

### Compétence embarquée

Le plugin enregistre une compétence `obs-screen` dans le catalogue du modèle : une nouvelle conversation sait déjà que toute lecture d'écran passe par `screen_look`, sans consigne supplémentaire et sans retomber sur une autre méthode de capture.

### Pourquoi OBS

Trois façons de capturer l'écran, mesurées sur un bureau 1920×1080 en JPEG 1280×800 q70 :

| Méthode | Par image | Remarque |
|---|---|---|
| **obs-websocket `GetSourceScreenshot`** | **13–24 ms** | Réutilise la texture déjà rendue par OBS, encodée une seule fois |
| Caméra virtuelle OBS + extraction ffmpeg | ~400 ms | Ouvrir un périphérique dshow à chaque appel |
| Enregistrement OBS + ffmpeg sur la dernière image | ~454 ms | Tampon d'encodage et coût de la recherche |

15 à 20 fois plus rapide, et la chaîne complète n'exige ni ffmpeg ni aucun paquet npm tiers : la poignée de main SHA256 d'obs-websocket est écrite en JavaScript pur.

### Face à la capture intégrée de DSH

La capture intégrée de DSH passe uniquement par le navigateur : `snapshot`/`a11y` lisent le DOM et l'arbre d'accessibilité, `screenshot` capture la page via CDP. Imbattable sur le texte structuré, mais elle s'arrête à la frontière du navigateur.

| Axe | Intégré (DOM / capture navigateur) | Ce plugin (OBS) |
|---|---|---|
| Ce qu'on voit | Uniquement les pages navigateur contrôlables | Tout le bureau, les fenêtres natives, les jeux, le plein écran exclusif |
| Latence par image | Encodage côté moteur de rendu + aller-retour protocole, centaines de ms | **13–24 ms** en 1280×800 q70, 45 ms en 1080p |
| Échantillonnage continu | Une image par appel, rythmée par l'aller-retour outil | 1 à 10 images par appel, intervalle libre |
| Contrôle de résolution | Limité par la fenêtre d'affichage et devicePixelRatio | Redimensionnement côté serveur de 160 à 3840, coût en tokens maîtrisé |
| Prérequis | Un navigateur contrôlable ; la capture d'iframe Web est indisponible | Aucun navigateur, l'hôte dialogue directement avec OBS local |
| Sémantique structurelle | Point fort : texte DOM, sans modèle de vision | Point faible : uniquement des pixels |
| Coût d'accès | Aucune configuration | Nécessite OBS ; mais lancement, configuration, authentification et création de source sont automatiques |

Répartition : **ne pas capturer ce que le DOM lit déjà ; capturer ce que le DOM ne peut pas atteindre** — bureau, applications natives, jeux, et tout ce qui évolue à l'échelle de 20 ms. Les deux voies sont complémentaires.

### Outils et dépendances

**Indispensables à l'exécution**

| Composant | Rôle | Version / source |
|---|---|---|
| OBS Studio | Capture et rendu | ≥ 28, testé en 33.0.3 |
| obs-websocket | Canal de contrôle et d'images | 5.x intégré, testé 5.7.6, `127.0.0.1:4455` |
| Source `monitor_capture` | Capture tout le bureau | Intégrée à OBS ; créée et ajustée automatiquement si absente |
| Service `tools` de DSH | Enregistre `screen_look` / `screen_status` / `obs_window` | Fourni par l'hôte, `inject: ['tools']` |
| `read_image` | Permet au modèle de voir réellement le JPEG renvoyé | Outil de l'hôte |
| Modules Node intégrés : `WebSocket` global, `node:child_process`, `node:fs`, `node:fs/promises`, `node:os`, `node:path` | Connexion, pilotage de processus, écriture des images ; SHA256 écrit à la main, même pas `node:crypto` | Node ≥ 22 (fourni par l'hôte) |
| PowerShell | Uniquement pour `obs_window` : `EnumWindows` / `ShowWindow` | Intégré à Windows |

**Protocole obs-websocket utilisé**

- Trames : op0 Hello, op1 Identify, op2 Identified, op6 Request, op7 RequestResponse, op9 IdentifyFailure
- Requêtes : `GetVersion`, `GetCurrentProgramScene`, `GetSceneList`, `GetSceneItemList`, `CreateInput`, `GetVideoSettings`, `SetSceneItemTransform`, `GetSourceScreenshot`

**Volontairement absent**

| Inutile | Raison |
|---|---|
| ffmpeg | Réservé aux méthodes de comparaison ; ce plugin n'y touche jamais |
| Navigateur / CDP | La capture bureau ne passe par aucune page |
| Paquets npm tiers | SHA256 en JavaScript pur, zéro dépendance |
| Python / OpenCV | Absents de toutes les étapes |
| Droits administrateur | Un compte utilisateur standard suffit (hors exigences propres à OBS) |

**Chemins lus et écrits**

- Lecture : `%APPDATA%\obs-studio\plugin_config\obs-websocket\config.json`, sauvegardé en `.bak` avant modification
- Écriture : le répertoire `framesDir`, par défaut `obs-screen` dans le dossier temporaire système

### Fonctions

- **Démarrage automatique** : si OBS ne tourne pas, lance `obs64.exe --multi`, attend le port puis se connecte ; en cas d'échec, réécrit la configuration, redémarre OBS et réessaie trois fois
- **Mode arrière-plan** : la fenêtre d'OBS est masquée après le lancement (`config.hideWindow: false` pour la garder), la capture continue et `obs_window` la rappelle à la demande
- **Source automatique** : réutilise la source `monitor_capture` de la scène programme, ou en crée une et l'adapte au canevas
- **Rafale** : `frames` et `intervalMs` échantillonnent l'évolution de l'écran
- **Mot de passe** : configuration du plugin → `DSH_OBS_PASSWORD` → le mot de passe stocké dans `config.json` d'obs-websocket
- **Zéro dépendance** : uniquement les modules intégrés de Node et le WebSocket global

### Prérequis

- Windows (utilise `taskkill` et `obs64.exe` pour piloter OBS)
- OBS Studio 28+ (obs-websocket 5.x intégré)
- Node 22+ (fourni par l'hôte)

### Installation

```bash
# installer depuis un dossier local dans DSH
dsh plugin install /chemin/vers/dsh-obs-screen
```

Ou via le panneau des plugins DSH, action « installer un plugin local », en pointant sur ce dossier.

Configuration (sous `config` dans `cordis.patch.yml`) :

```yaml
- insert:
    - id: obs-screen
      name: dsh-obs-screen
      config:
        port: 4455              # port obs-websocket
        password: ''            # vide = lire le mot de passe depuis OBS
        framesDir: ''           # dossier de sortie par défaut ; vide = temp/obs-screen
        hideWindow: true        # masquer la fenêtre d'OBS après le lancement ; la capture n'est pas affectée
```

### Utilisation

```js
screen_look()                                  // une image de 1280 px, ~15 ms
screen_look({ width: 960, quality: 60 })       // plus léger : ~90 Ko par image
screen_look({ frames: 5, intervalMs: 250 })    // cinq images en une seconde
screen_status()                                // diagnostic, sans effet de bord
obs_window({ action: 'hide' })                 // ranger la fenêtre d'OBS
obs_window({ action: 'show' })                 // la faire revenir
obs_window({ action: 'quit' })                 // arrêter OBS
```

### Paramètres

`screen_look`

| Paramètre | Type | Défaut | Rôle |
|---|---|---|---|
| `width` | entier 160–3840 | 1280 | largeur de sortie |
| `quality` | entier 10–100 | 70 | qualité JPEG |
| `frames` | entier 1–10 | 1 | nombre d'images |
| `intervalMs` | entier 0–5000 | 0 | délai entre les images |
| `source` | chaîne | auto | nom de la source OBS |
| `outDir` | chaîne | dossier temp/obs-screen | dossier de sortie |

`screen_status`

| Paramètre | Rôle |
|---|---|
| `source` | indique si cette source existe dans la scène |

`obs_window`

| Paramètre | Rôle |
|---|---|
| `action` | `status` (défaut) / `show` / `hide` / `toggle` / `quit` |

Masquer la fenêtre n'affecte pas la capture : `GetSourceScreenshot` lit la texture déjà rendue, pas la fenêtre visible — 13 à 20 ms et une répartition de luminosité identique avant et après le masquage.

### Limites

- Capture le **bureau actif** ; l'écran verrouillé, les invites UAC et les passages en plein écran exclusif peuvent produire des images noires
- Windows uniquement
- Le premier lancement coûte 3 à 8 secondes (OBS démarre lentement) ; ensuite un appel démarre vers 15 ms
- La réécriture de la configuration laisse un `config.json.bak` ; un mot de passe explicite dans le plugin prime sur celui stocké dans OBS

### Licence

MIT

---

## License / 许可 / Licence

MIT — see [LICENSE](LICENSE).
