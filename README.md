<p align="center">
  <img src="assets/logo.svg" width="112" height="112" alt="NekoGravity 星米标志">
</p>
<h1 align="center">NekoGravity</h1>
<p align="center">
  <strong>星米 · 专为 Google Antigravity（AGY）打造的原生侧边栏与一键全桌面悬浮伙伴</strong><br>
  AGY 开工时，她跟着忙起来。把文件拖进侧栏，她会收好副本。想让她到桌面上陪你，点一下顶栏就行。
</p>
<p align="center">
  模型对话 100% 复用本机 AGY 会话服务与订阅 · 零外部 API Key · 核心插件零外部 npm 运行时依赖
</p>
<p align="center">
  <img alt="v2.1.0" src="https://img.shields.io/badge/v2.1.0-58499e">
  <img alt="Antigravity Plugin" src="https://img.shields.io/badge/Antigravity-Plugin-4263a8">
  <img alt="Node.js 22.16+ (推荐 24 LTS)" src="https://img.shields.io/badge/Node.js-22.16%2B%20(%E6%8E%A8%E8%8D%90%2024%20LTS)-287858">
  <a href="NOTICE.md"><img alt="MIT Code / CC BY-NC-SA 4.0 Art" src="https://img.shields.io/badge/MIT%20Code-CC%20BY--NC--SA%204.0%20Art-884a79"></a>
  <a href="https://www.bilibili.com/video/BV1pu26zHEJm"><img alt="Bilibili 演示视频" src="https://img.shields.io/badge/Bilibili-%E6%BC%94%E7%A4%BA%E8%A7%86%E9%A2%91-fb7299"></a>
</p>
<p align="center">
  <a href="https://www.bilibili.com/video/BV1pu26zHEJm">B站演示视频</a> · <a href="#install">三步安装</a> · <a href="#screenshots">更多截图</a> · <a href="#privacy">数据与隐私</a> · <a href="docs/ARCHITECTURE.md">架构</a> · <a href="docs/SKIN_SPEC.md">皮肤规范</a> · <a href="CHANGELOG.md">更新日志</a> · <a href="#english">English</a>
</p>

| ✨ 透明动作动态预览（待机 · 摸头 · 开心） | 🖥️ AGY 原生侧边栏与互动舞台 |
| :---: | :---: |
| <img src="docs/screenshots/v2_hero_demo.gif" width="320" alt="星米待机、摸头与开心动态预览"> | <img src="docs/screenshots/v2_panel_chat.png" width="300" alt="星米侧边栏、互动舞台和对话输入框"> |

<a id="install"></a>

## 三步安装

准备好 Google Antigravity 和 **Node.js 22.16 或更高版本（推荐 Node.js 24 LTS）**。在终端运行 `node -v` 检查版本；安装器会核对版本号及内置 `node:sqlite` 可用性。

1. **下载并完整解压。** 在本仓库的 [Releases](../../releases/latest) 中选择 `NekoGravity-2.1.0-agy-plugin.zip`，进入含 `install.mjs` 的目录，保留旁边的 `nekogravity/` 文件夹。
2. **安装插件。** Windows 双击 `安装NekoGravity插件.cmd`，或在任意平台运行 `node install.mjs install`。从源码仓安装则在仓库根目录运行 `node tools/install_plugin.mjs install`。安装器不修改 AGY 的 `config.json`。
3. **打开星米。** 在 Antigravity 的 **Plugins** 中启用 **NekoGravity · 星米**，打开「星米」侧边栏。试试摸摸头，或在 AGY 对话里说「帮我打开星米侧边栏」。

**可选 · 一键全桌面悬浮**

首次点侧栏顶栏的「让星米到桌面上陪你」时，若尚未安装 Electron 桌面运行时，侧栏会直接弹出**「一键安装桌面运行时」**按钮（支持自动检测网络并回退国内镜像，零终端操作）。也可以在 Windows 安装时按提示选 `Y`，或手动运行一条命令预装：

| 当前目录 | 准备桌宠运行时 |
| --- | --- |
| 解压后，能看到 `install.mjs` | `node nekogravity/tools/ensure_desktop_runtime.mjs` |
| 源码仓根目录或解压包内的 `nekogravity/` | `node tools/ensure_desktop_runtime.mjs` |

点侧栏顶栏的「让星米到桌面上陪你」即可脱框。想让她回来时，点「叫回侧栏」。

<a id="screenshots"></a>

## 看星米

下图展示背包与「偏好与记事」视图，以及 20 段透明 WebM 高清动作预览台。图中的对话、额度和文件仅作界面示例。

| 背包与偏好记事 | 20 段透明 WebM 高清动作预览台 |
| :---: | :---: |
| <img src="docs/screenshots/v2_panel_vault_prefs.png" width="280" alt="星米的背包与偏好记事视图"> | <img src="docs/screenshots/v2_stage_gallery.png" width="540" alt="动作预览台，可切换背景查看透明边缘"> |

<details>
<summary>展开高清动画代表帧总览</summary>

![星米的高清动画代表帧接触表](docs/screenshots/v2_clips_contact_sheet.png)

</details>

## 星米会做什么

- **陪你开工。** 原生 Sidecar 常驻侧栏。[hooks.json](hooks.json) 通过 `PreInvocation`、`PreToolUse` 感知开工，单进程 `Stop` 清除信号并提交脱敏后的记事票据。无论在侧栏还是桌面上，星米都会按活跃度（安静/适中/元气）陪你开关工冒泡。
- **摸头、戳脸、拎起来。** 默认皮肤有 20 段 **640×960 透明 VP9+Alpha WebM**，还会坐窗沿、吃进和吐回文件、打瞌睡。侧栏和桌宠用双 `<video>` 预解码、WebGL2 直连上传与按需降采样命中，缓存首帧衔接循环避免闪烁。舞台支持昼夜自动流转与星夜/晨曦/晴昼/晚霞四套配色，气泡自动 2 行折行不压字。视频不可用时按需懒加载静态 WebP 回退。
- **一键脱框。** Electron 透明置顶窗口使用局部跟随画布与像素穿透，配备**系统托盘图标**（左键显隐，右键切换显隐/回侧栏/静音/全屏免打扰/藏半小时/退出）和**全屏应用免打扰**（全屏游戏/视频/演示自动暂隐，退出恢复）。Windows 支持原生窗口上沿探测与可选「自主爬窗沿」开关，按 `Ctrl+Alt+N` 随时显隐，右键星米可选择动作或展开最近 5 个背包文件点选吐回。
- **把文件交给背包。** 在侧栏拖入或选择文件，星米会收好副本，兼容 Windows 11 OneDrive 桌面云同步目录。Vault 用四态账本和双端 SHA-256 校验保护存取，背包页显示空间占用并支持一键清理已取回缓存（启动时自动清理 7 天前残留副本）。桌宠能获取文件原路径，取回时优先放回有效原目录，重名自动加 `_星米取回_` 后缀。**桌宠默认复制，按住 Shift 拖入或选中「拖入移动」会在校验成功后尝试删除原件。**
- **多轮对话与分区记忆。** 在输入框上方切换「工作」与「陪伴」，每个分区在 SQLite WAL（Schema v3）中独立持久保存最近 60 条对话滑窗（支持刷新恢复与一键清空），并可在偏好中切换 `Flash Lite`（轻快省额）或 `Flash`（细腻回复）档位。「偏好与记事」支持搜索、补记、更正、**置顶与删除**，并内置**「AGY 原生历史」**检索、产物预览与一键同步/导入面板。

## 两种入口，一套本地服务

```mermaid
flowchart TD
    AGY["Google Antigravity"] --> P["原生 Sidecar 侧边栏"]
    AGY --> M["MCP App · open_xingmi"]
    AGY --> H["Hooks · 任务状态与记事票据"]
    P --> S["Node.js Sidecar 服务"]
    M --> B["MCP Server · stdio"]
    B --> S
    H --> S
    S <-->|动作与交互| D["可选 Electron 桌宠"]
    S --> R["本机 AGY 服务与只读历史"]
    S --> DB["SQLite · work / chat"]
    S --> V["Vault · 文件副本与账本"]
```

[架构与接口](docs/ARCHITECTURE.md) 说明端口、工具和数据流。[皮肤规范](docs/SKIN_SPEC.md) 列出 20 个动作、锚点及透明通道检查方法。

<a id="privacy"></a>

## 数据与隐私边界

| 范围 | 实际行为 |
| --- | --- |
| 对话与网络 | 插件自建服务只监听 `127.0.0.1`。模型对话经回环交给本机 AGY，使用其订阅和额度。AGY 可能访问在线服务。星米会创建临时会话，读取答复后尝试删除，清理失败时可能留在 AGY 中。 |
| 记忆与上下文 | 记忆正文和标签写入前做规则脱敏。两个分区独立检索，工作对话可额外检索 AGY 历史。两个模式都可能引用当前任务、近期对话和规则摘要。备份包含两个分区。 |
| 自动记事 | 默认开启，可在「偏好与记事」中关闭。关闭会停止自动提炼，手动记事和显式同步仍可用。`Stop` 仍可能暂存含会话路径和末次输入片段的票据，成功处理后删除。 |
| 凭据与配置 | 插件不保存 AGY 登录凭据，宿主提供的 CSRF 令牌只在内存中使用。独立的本地 MCP 桥接令牌会暂存到数据目录，正常退出时删除。安装器不读写全局 `config.json`。 |
| 桌面与背包 | 常驻服务会留意桌面新增文件，提示收纳时不会自动移动文件。背包保存文件原始字节，账本可能包含文件路径。取回后副本仍可能保留在数据目录。 |

请勿在对话或记事中粘贴密钥。脱敏规则无法识别所有敏感内容。请将插件数据目录、记忆快照和背包视为私有数据，提交问题时只提供脱敏后的复现步骤。

## 常见问题

**没有星米入口怎么办？** 确认安装时使用 Node.js 22.16+（推荐 Node.js 24 LTS），在解压目录运行 `node install.mjs status` 检查 `installed` 和 `matches`。再到 Plugins 确认已启用。也可在支持 MCP App 的 AGY 中通过 `open_xingmi` 打开。

**能摸头却不能聊天？** 摸头、记事和背包可以在本地工作。模型对话需要 AGY 已登录、对话服务可用且有可用额度，无需填写其他 API Key。

**为什么星米没有坐上窗口？** 先确认已切到「全桌面悬浮」。Windows 上支持优先通过 `node:ffi`（Node 26+）或内置 Win32 探针（Node 22.16+/24 LTS）探测可见窗口上沿；最小化、隐藏或被遮挡的窗口可能没有足够的落脚空间。

**一次能放多少文件？** 原生侧栏每批最多 32 个、合计 16 MiB，MCP App 每批最多 32 个、合计 8 MiB。背包是共享的，切换工作与陪伴分区不会切换背包。

## 开发与验证

在源码仓根目录使用 Node.js 22.16+（推荐 24 LTS / 26）和 Python 3.12 运行下列命令。Python 用于仓库测试和发布工具，安装插件无需 Python。

```sh
node --test tests/v2/*.test.mjs
python -B -X utf8 tools/audit_public.py
python -B -X utf8 tools/release.py --runtime
```

封包脚本在隔离目录验证安装、卸载、回滚、MCP 握手与离线 Sidecar，再将插件包、源码包、`SHA256SUMS.txt` 和 `release-checksums.json` 写入 `out/dist/v2.1.0/`。这条命令不会上传发布物。

## 开源许可与画师署名

**源码**按 [MIT License](LICENSE) 授权。**默认皮肤 `skins/gemini-chibi` 的美术及衍生适配**采用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)，须署名、仅限非商业使用、相同方式共享。改编内容与第三方组件见 [NOTICE.md](NOTICE.md)。

- **ZipZipPipe** · [Pixiv](https://www.pixiv.net/users/18604994) · [哔哩哔哩](https://space.bilibili.com/4168597)
- [lmy414/ai-chan-sheets](https://github.com/lmy414/ai-chan-sheets)
- [shuaizenge/ai-girls](https://github.com/shuaizenge/ai-girls)

<a id="english"></a>

## English Summary

**NekoGravity** brings Xingmi to Google Antigravity as a native sidebar companion and an optional floating desktop pet ([Demo video on Bilibili](https://www.bilibili.com/video/BV1pu26zHEJm)). She reacts to task activity, keeps work and companion notes in separate tables, and stores file copies locally. Model replies use your existing AGY session service and subscription. No separate API key is needed.

1. Install **Node.js 22.16+** (Node.js 24 LTS recommended) and extract `NekoGravity-2.1.0-agy-plugin.zip`.
2. Run `node install.mjs install` in the extracted folder.
3. Enable **NekoGravity · 星米** in Antigravity’s **Plugins** and open the sidebar. For desktop mode, run `node nekogravity/tools/ensure_desktop_runtime.mjs` once, then use the top bar button. Window ledges are supported on Windows. Desktop drops copy by default. Shift-drop or Move mode can remove the original after verification.

[MIT](LICENSE) covers the code. The default artwork and adaptations are [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). See [NOTICE.md](NOTICE.md) for credits and changes.
