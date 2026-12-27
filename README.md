<p align="center">
  <img src="skins/starlight-mochi/frames/idle/f0.png" width="152" alt="星米 Mochi，一只戴着星星发夹和蓝色蝴蝶结的小猫">
</p>
<h1 align="center">NekoGravity</h1>
<p align="center">
  <strong>让桌面上的星米，记住你和它说过的小事。</strong><br>
  一套把人格、记忆与动作连在一起的 Windows 桌面养猫套件。模型对话 100% 由 Antigravity 原生订阅驱动，零外部付费 API Key。
</p>
<p align="center">
  <strong>1.0.0</strong>　·　Windows　·　Python 3.12+　·　PySide6 6.12.1　·　MIT code
</p>
<p align="center">
  <a href="#start">三步上手</a>　·　<a href="#gallery">画廊</a>　·　<a href="docs/ARCHITECTURE.md">架构</a>　·　<a href="docs/SKIN_SPEC.md">制作皮肤</a>　·　<a href="#english">English</a>
</p>

![奶油色猫窝。左侧是星米与聊天输入框，右侧是连接状态、记忆统计和溯源面板](docs/screenshots/console_cream_1280.png)

双击小猫，问一句「今天想喝点什么？」。如果你在陪伴分区记过自己偏爱手冲，星米可以把这条偏好带进对话。点开回复下的徽章，就能区分哪些记忆进入了上下文、哪些被回复引用。要是口味变了，去「记忆」纠偏，下次召回就会使用新版本。

## 为什么把猫窝和桌宠放在一起

| 关心的事 | 传统挂件桌宠 | 另接模型 API Key 的常见方案 | **NekoGravity** |
| --- | --- | --- | --- |
| 第一次对话 | 预置台词 | 选择服务、配置密钥与计费 | 复用本机 AGY 会话和已有额度 |
| 聊天和工作怎么分开 | 通常没有长期记忆 | 取决于上下文和存储配置 | `chat` / `work` 分区召回，各自启用角色卡 |
| 回答从哪来 | 由动作触发 | 取决于日志与引用设计 | 查看通道、实际请求的模型、耗时、记忆与告警 |
| 宿主没开时 | 动画可用 | 依赖服务与离线策略 | 陪伴动画、换装、记忆管理与文件仓可用，发送提示接入，猜词锁定 |
| 桌面交互 | 点击、拖动 | 依实现而定 | 透明区穿透、窗口上沿落脚、拖拽投喂、校验后吐回 |

<a id="start"></a>
## 三步上手

**准备环境**　解压 `NekoGravity-1.0.0-windows.zip`，进入含启动脚本的 `NekoGravity` 目录。它是可运行的源码包，需本机有 Python 3.12+、`pythonw.exe` 和 [运行依赖](pyproject.toml)。以下命令在该目录的 PowerShell 中执行。首次配置可运行 `python -m pip install .`，离线机器请提前备齐依赖。启动器不会自动下载软件。

1. **双击 `启动NekoGravity.vbs`。** 看到猫咪后，轻点摸头，双击输入，Enter 发送，Esc 收起。右键猫咪或托盘图标，选「打开猫窝控制台」。启动失败可双击 `启动NekoGravity.cmd` 查看诊断。
2. **接入 Antigravity（AGY）。** 先运行下方预览，核对文件清单。双击 `安装AGY插件.cmd`，确认后安装，再让宿主重新加载插件。猫窝右上角出现「插件桥接」或「AGY 直连」表示已连通。只体验桌宠可以跳过这一步。

   ```powershell
   python -B -X utf8 -m nekogravity.cli install-plugin --dry-run
   ```

3. **选外观和人格。** 在「外观 → 动作画廊」预览九组动作，导入其他皮肤后点「启用」。在「灵魂」先选陪伴或工程，再启用好奇的星米、沉稳的抹茶或温柔的可可。换装保留记忆，切换分区时请留意输入框左侧的分区名。

> **第一次喂文件请先按住 Shift。** 将文件直接拖到猫身上默认请求移入肚兜。按住 Shift 松手会保留原件，托盘选文件和猫窝表单默认也会保留原件。移动前会校验并提交账本，请按回执 `original_removed` 确认原件是否已移除。吐回遇到重名会另取文件名，历史与仓内副本仍保留。

<a id="gallery"></a>
## 从窗口边缘到猫窝

**拖一下，松开手。** 拎起时猫咪会悬在指针下方，探头时两只爪子搭在边缘。小猫能在任务栏和可落脚的窗口上沿停留。

![深色编辑器里的拎起与探头，展示悬空、窗口边沿和任务栏三种位置](docs/screenshots/pet_drag_and_peek_dark.png)

| 工作时，安静守望 | 休息时，跳起来接一颗星星 |
| --- | --- |
| ![深色 IDE 中的守望姿势](docs/screenshots/pet_on_dark_ide.png) | ![浅色桌面的开心动画与粒子](docs/screenshots/pet_on_light_desktop.png) |
| **毛玻璃气泡 · 展开徽章可查溯源** | **未连接 · 继续陪伴** |
| ![深色气泡上的模型、耗时和记忆数为示例](docs/screenshots/pet_bubble_live_trace.png) | ![奶油色演示气泡与接入提示](docs/screenshots/pet_bubble_demo_mode.png) |
| **浅色窗口 · 拎起与探头** | **纯白壁纸 · 星芒与粉心** |
| ![小猫从便签窗口和任务栏探头](docs/screenshots/pet_drag_and_peek.png) | ![同一动作的四个姿势，带琥珀色和玫瑰色轮廓](docs/screenshots/pet_sparkles_white.png) |

**夜色猫窝**　窄屏保留顶部连接状态和底部六个入口。只滚动中间内容，向下就能读到完整的思考溯源。

<p align="center">
  <img src="docs/screenshots/console_night_480.png" width="51%" alt="480 × 800 夜色猫窝">
  <img src="docs/screenshots/console_night_390.png" width="39%" alt="390 × 844 窄屏夜色猫窝">
</p>

<details>
<summary><strong>看星米的 36 帧原画对照表 · 9 组动作 × 4 个姿势</strong></summary>

![深浅底色对照，按待机、走路、开心、好奇、睡眠、守望、吃东西、拎起、探头排列](docs/screenshots/sprite_contact_sheet.png)

同一姿势可重复进入播放序列。想让自己的猫也住进来，请看 [皮肤包规范](docs/SKIN_SPEC.md)。
</details>

*预览来源*　桌宠与气泡由真实 Qt 控件在模拟桌面上离屏渲染，溯源图使用示例文案和耗时。猫窝截图来自 Qt WebEngine 和隔离的本机服务。窄屏图展示浏览器布局，不代表可从手机远程连接。

## 五个部分如何协作

```mermaid
flowchart LR
    Pet["桌宠 · 36 帧与像素穿透"] <--> Core["本机守护进程"]
    Home["猫窝 · 六页控制中心"] <--> Core
    Core <--> Bridge["AGY 原生桥接"] <--> AGY["Antigravity"]
    Core <--> Memory["双分区记忆 · SQLite WAL"]
    MCP["MCP · 单分区 stdio"] <--> Core
    Core <--> Vault["肚兜 · 双端 SHA-256"]
```

[协议、数据流与恢复策略](docs/ARCHITECTURE.md) · [皮肤规范](docs/SKIN_SPEC.md) · [1.0.0 基线和验证边界](ANCHOR.md)

### 你交给猫咪的数据

- **连接与额度**　程序只向本机回环地址发起模型请求，不接第三方模型 API。AGY 可能联网并使用订阅额度，其提示处理与保留策略由宿主决定。启用插件后，工作钩子可巩固符合条件的工程会话。
- **凭据**　NekoGravity 仅在进程环境和内存中使用 AGY 令牌，不把它写进配置、数据库或日志。猫窝入口票据 45 秒内可用一次。请从托盘重新打开过期的页面，勿分享入口链接。
- **屏幕**　默认关闭。确认开启后，还需在气泡主动点击「看一眼当前窗口」。程序只传窗口尺寸与平均亮度，截图不保存、不外发，不做 OCR。
- **存储**　源码包使用 `data/`，wheel 安装默认使用 `~/.nekogravity`。可用 `NEKOGRAVITY_DATA_DIR` 指定独立目录，各进程使用同一设置。记忆、导出、原路径映射、备份与文件副本含私人数据。脱敏和 SHA-256 完整性检查均不提供磁盘加密。

### 出现问题时

| 现象 | 先做什么 |
| --- | --- |
| 猫窝显示演示态 | 确认宿主正在运行且插件已加载。点击淡色发送键会保留草稿，连通后由你再发送 |
| 页面提示访问被拒绝 | 双击 `打开猫窝控制台.cmd` 换取新票据 |
| 想撤销记忆变更 | 在「记忆 → 冷备份与导出」选择一致性快照。恢复会影响两个分区，恢复前会自动备份 |
| 吞吐中断或校验异常 | 在「肚兜」运行完整性体检，保留账本和实体。用同一操作 ID 与原目标重试，详见[恢复流程](docs/ARCHITECTURE.md#recovery) |
| 需要停止服务 | 使用托盘「退出 NekoGravity」或双击 `停止NekoGravity.cmd` |

<details>
<summary><strong>开发与离线验收</strong></summary>

在已备好依赖、pytest 和 Node.js 的 Windows 环境中执行。打包脚本只使用本机文件。`--runtime` 会对两个解包目录分别启动临时回环服务自检。

```powershell
python -B -X utf8 -m nekogravity.cli selftest
python -B -X utf8 -m nekogravity.cli skin-check skins/starlight-mochi
python -B -X utf8 -m nekogravity.cli capture-preview out/previews
python -B -X utf8 -m tools.capture_console out/previews
node --check nekogravity/server/web/app.js
python -B -X utf8 -m pytest -v
python -B -X utf8 -m tools.audit_public
python -B -X utf8 -m tools.release --runtime
python -B -X utf8 -m tools.release --verify --runtime
```

发布文件位于 `out/dist/`。将 `Get-FileHash -Algorithm SHA256` 的结果与可信来源提供的 `release-checksums.json` 比较。校验清单没有数字签名。
</details>

## 许可

代码与文档文字按 [MIT](LICENSE) 分发。星米原画由 **NekoGravity Contributors** 制作，按[皮肤清单](skins/starlight-mochi/skin.json)中的 **CC BY-NC-SA 4.0** 单独授权。展示图中的角色素材沿用该许可。再分发时请保留署名、注明修改，遵守非商业和相同方式共享条款。第三方皮肤使用各自声明的许可。

<a id="english"></a>
## English

### Overview

**NekoGravity 1.0.0** brings Mochi, a small animated cat, to the Windows desktop. Double-click to talk, drag to pick Mochi up, or watch the cat settle on a window edge. A transparent part of the sprite lets clicks reach the app underneath. The companion and the local dashboard share one daemon.

All model-backed features use your existing **Antigravity (AGY) subscription** through its local service. No separate paid API key is required. AGY can contact its own services and consume your quota. With AGY disconnected, the dashboard shows demo mode, keeps your draft and leaves the memory game locked. Sprites, local memory management, skins and the file vault remain available.

- **A visible record of each reply.** Expand the bubble badge to inspect the model, timing, citations and warnings. The dashboard distinguishes memories supplied as context from those actually cited.
- **Separate conversations.** Personal and work memories have separate tables, active personas and retrieval scopes. The optional MCP process serves one partition per connection. Plugin hooks can summarize eligible work sessions.
- **A local file vault.** NekoGravity checks SHA-256 at intake and return, avoids overwriting names, and retains a receipt and a copy after return.
- **A skin you can replace.** The included Mochi pack contains 36 PNGs across nine motions. The [skin guide](docs/SKIN_SPEC.md) covers timing, anchors and validation.

### Quick Start

Use Windows with Python 3.12+, `pythonw.exe` and the dependencies in [pyproject.toml](pyproject.toml), including PySide6 6.12.1. The Windows ZIP contains source and launchers. Python and its dependencies are separate. From the extracted `NekoGravity` folder, run `python -m pip install .` if needed, or provision the dependencies offline.

1. **Start the companion.** Double-click `启动NekoGravity.vbs`. Use `启动NekoGravity.cmd` for console diagnostics. Right-click the cat or tray icon to open the dashboard, or run `python -m nekogravity.cli dashboard`. The interface is in Chinese.
2. **Connect AGY.** Preview the installation, review the file list, then install and reload the plugin in Antigravity. The installer manages its own plugin folder and history, leaving the global hooks file untouched.

   ```powershell
   python -B -X utf8 -m nekogravity.cli install-plugin --dry-run
   python -B -X utf8 -m nekogravity.cli install-plugin
   ```

3. **Make it yours.** Open **外观** (Appearance) to inspect animations and activate an imported skin. In **灵魂** (Personas), select a partition and choose Mochi, Matcha or Cocoa. Double-click the cat, type a message and press Enter. Esc closes the bubble. Use `python -m nekogravity.cli stop` to shut down.

**Hold Shift when dropping a file to keep the original.** A plain drop requests a move. The tray picker and web form default to copying. Check `original_removed` before acting on a receipt. After an interruption, retry with the same operation ID and destination.

### Privacy and licensing

AGY credentials stay in memory within NekoGravity. The dashboard uses a single-use ticket and a local session cookie. Screen awareness starts off and requires a separate click after opt-in. Only dimensions and mean brightness enter the prompt. The app neither stores nor sends screenshots. Keep the data directory and exports private, including corrected and deleted history. Local storage is unencrypted.

The [gallery](#gallery) shows real widgets on synthetic desktops and a loopback dashboard. The trace example uses illustrative text and timing. See [architecture](docs/ARCHITECTURE.md) and the [release baseline](ANCHOR.md) for verification scope.

[MIT](LICENSE) covers code and documentation text. The [Starlight Mochi artwork](skins/starlight-mochi/skin.json) by NekoGravity Contributors, including its use in the gallery, is separately licensed under **CC BY-NC-SA 4.0**. Other skins carry their own licenses.
