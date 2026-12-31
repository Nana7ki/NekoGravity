# NekoGravity v2.0.0 架构

[安装与使用](../README.md#install) · [皮肤规范](SKIN_SPEC.md) · [许可与署名](../NOTICE.md)

星米有两个 AGY 界面入口。**原生 Sidecar** 在辅助侧栏展示互动舞台，**MCP App** 让支持该协议的宿主从工具调用打开界面。两者通过同一套 Sidecar 服务访问记忆、背包和桌宠。全桌面悬浮由一个可选的 Electron 进程承载。

## 五个组成部分

| 部分 | 入口 | 职责 |
| --- | --- | --- |
| 插件清单 | [plugin.json](../plugin.json) | 声明插件标识、版本、Logo、三条建议提示词，以及 Hooks、MCP 和 Sidecar 配置入口。安装器只部署插件文件，不编辑 AGY 的 `config.json`。 |
| 事件钩子 | [hooks.json](../hooks.json) 与 [hooks/](../hooks/) | 读取宿主传入的 JSON，报告任务活动、提供工作记忆摘要、提交待处理的记事票据。 |
| MCP 服务与 App | [mcp_config.json](../mcp_config.json)、[mcp/server.mjs](../mcp/server.mjs)、[mcp/app.html](../mcp/app.html) | 通过标准输入输出收发 JSON-RPC，向宿主提供工具和 `ui://nekogravity/app.html` 资源。App 源码位于 `mcp/app_src/`，用 esbuild 构建。 |
| 侧栏与桌面 | [sidecars/nekogravity/sidecar.json](../sidecars/nekogravity/sidecar.json)、[server.mjs](../sidecars/nekogravity/server.mjs)、[desktop/](../sidecars/nekogravity/desktop/) | 在辅助侧栏挂载 `/`，统一处理状态、请求与事件流。`panel/` 和 `desktop/` 共享 `renderer/`。桌面模式由 `lib/live_runtime.mjs` 管理。 |
| 共享逻辑 | [lib/](../lib/) | AGY 通信与只读历史、对话上下文、SQLite、事实提炼、脱敏、文件账本、桌面文件监听和工具定义。 |

```mermaid
flowchart LR
    H["AGY Hooks"] -->|活动信号| S["Sidecar 服务"]
    H -->|Stop| T["记事票据"]
    T --> S
    P["侧栏面板"] <-->|宿主 SDK 与 SSE| S
    A["MCP App"] <-->|宿主工具调用| M["MCP Server"]
    M <-->|回环 HTTP| S
    D["桌宠渲染进程"] <-->|受限 IPC| E["Electron 主进程"]
    E <-->|回环 HTTP| S
    S --> R["AGY 对话 RPC"]
    S --> N["AGY 历史与规则 · 只读"]
    S --> B["memory.sqlite3"]
    S --> V["Vault 账本与副本"]
```

## 从 AGY 开工到星米收工

1. [hooks/input.mjs](../hooks/input.mjs) 解析输入，过滤可识别的私密、无痕、非工作和内部会话。异常或超时返回空对象，避免阻塞宿主。`SessionStart` 以只读方式提取最多 12 条有效工作记忆，序列化后的注入内容小于 1,500 字节。
2. `PreInvocation` 和 `PreToolUse` 发出 `work`，`PostToolUse` 和 `PostInvocation` 续期。[activity.mjs](../hooks/activity.mjs) 从 `runtime.json` 读端口，向 `/api/pet/activity` 发送阶段、会话标识和工具名。单次活动信号有效 15 秒，`Stop` 发出 `idle` 清除它。
3. 服务同时参考 AGY 本地索引的活跃会话和 RPC 返回的运行状态。三种信号有任意一种仍有效，就维持忙碌。原生面板通过 SSE 接收状态更新，并定时刷新。MCP App 在可见时每 8 秒轮询状态。
4. [stop.mjs](../hooks/stop.mjs) 另写记事票据。常驻服务每秒尝试消费票据，将符合条件的事实增量写入 `work`。此步骤与任务状态更新独立。

## 端口与回环安全契约

| 通道 | 地址与访问限制 |
| --- | --- |
| AGY 原生页面 | 宿主通过 `ANTIGRAVITY_SIDECAR_WEB_PORT` 提供环境。服务使用宿主的 `sidecar_sdk` 挂载页面与 JSON API，面板通过 `window.sidecar.fetch` 调用。SDK 缺失时会报告并进入本机预览模式。 |
| 插件自建 HTTP 服务 | 只绑定 `127.0.0.1`，默认请求端口 `0` 让系统分配。数据目录中的 `runtime.json` 仅保存 PID 与实际端口。`writer.lock` 上的 SQLite 独占事务限制同一数据目录的活动服务实例。 |
| MCP | MCP 本身走 stdio，不占固定 TCP 端口。优先发现存活的 Sidecar，缺失时可按请求启动临时实例，开启桌宠时可启动常驻实例。原生模式下，MCP App 代理调用须匹配本地桥接令牌和路由白名单。 |
| 状态推送 | 原生模式先请求 `/api/events-ticket`，再用一次性票据订阅 `/api/events`。票据有效 10 秒，绑定分区及桌面实例信息。独立预览允许按分区订阅。 |
| AGY 对话 | [agy_rpc.mjs](../lib/agy_rpc.mjs) 仅接受带端口的 HTTP(S) 回环地址，允许 `127.0.0.1`、`localhost` 和 `[::1]`。端口范围 1–65535。`localhost` 归一化为 IPv4 回环。 |
| 桌宠 | [desktop_launcher.mjs](../sidecars/nekogravity/lib/desktop_launcher.mjs) 启动本机 Electron，传入回环地址、独立的临时令牌和宿主 PID。主进程校验 IPC 来源、限定路由并代发请求。桌宠窗口启用沙箱和上下文隔离，关闭 Node 集成。 |

**请求校验。** 自建服务检查 `Host` 及端口，若提供 `Origin` 或 `Sec-Fetch-Site` 则校验来源。JSON 请求限制大小并拒绝重复键。原生 SDK 已挂载时，额外的回环服务只开放桥接所需接口与资源。没有浏览器来源头的本地请求可使用 `/api/tool` 和活动接口，不能把回环地址当作本机进程之间的身份隔离。请勿对外转发端口。

**凭据与数据。** AGY 地址和 CSRF 令牌由宿主环境提供，对话客户端在内存中使用令牌，不将它持久化。独立的 `mcp_bridge.token` 文件含本地桥接令牌、PID 与端口，服务正常关闭时与 `runtime.json` 一起清除。桌宠启动使用筛选过的环境变量。请勿分享运行目录或完整进程参数。

**素材服务。** [media_serve.mjs](../sidecars/nekogravity/lib/media_serve.mjs) 校验原始 URL、同源信息、文件名与文件身份，只为匹配的清单和 WebM 提供 `GET`、`HEAD` 与单段字节范围请求。测试素材目录须另外配置。

## 对话与记忆如何分流

### 对话上下文

[soul_chat.mjs](../lib/soul_chat.mjs) 先对用户输入做规则脱敏，并取当前分区最多 6 条相关记忆。两个模式都可以加入当前任务、最近几轮对话、产物名称及规则摘要。仅 `work` 模式额外按消息检索最多 3 条 AGY 原生历史片段。对话提示要求沿用当前 AGY 身份、规则和称呼，旧风格设置只作参考。

在线时，客户端通过本机 AGY 创建带内部标记的临时会话，等待完成并读取最终回复，随后尝试删除该临时会话。清理失败可能留下会话。模型调用使用 AGY 的订阅和额度，回环通信不代表模型离线运行。未连上 AGY 时，界面会提示离线，互动、记忆和背包仍可用。

### 本地 SQLite WAL

[common.mjs](../lib/common.mjs) 依次检查 `NEKOGRAVITY_DATA_DIR`、`PLUGIN_DATA` 和 `ANTIGRAVITY_PLUGIN_DATA`，未指定时使用平台用户数据目录。[memory_db.mjs](../lib/memory_db.mjs) 通过 `node:sqlite` 打开 `memory.sqlite3`，启用 WAL、外键和 `synchronous=FULL`。同一数据库内有两套物理表。

| 工作区 | 陪伴区 | 用途 |
| --- | --- | --- |
| `work_memories` | `chat_memories` | 正文、标签、检索词、状态和修订关系 |
| `work_fts` | `chat_fts` | 可用时启用的 FTS5 外部内容索引 |
| `work_personas` | `chat_personas` | 各区风格偏好 |
| `work_moods` | `chat_moods` | 动作和时间 |
| `work_watermarks` | `chat_watermarks` | 按会话记录处理进度，原生增量同步使用工作区水位 |

- **隔离与检索。** 表上的 `CHECK` 约束固定分区。记忆和标签脱敏后分词，FTS5 筛选候选项，再按匹配程度排序。缺少 FTS5 时扫描当前分区的有效条目。动作可跨界面显示，其他分区的气泡文字会被清空。
- **修订与备份。** 更正在同一事务中将原条目标为 `superseded`，再插入通过 `supersedes_id` 关联的新条目。升级前备份，手动备份也会保存两个分区的完整快照和 SHA-256 清单。库损坏或版本不兼容时拒绝写入。
- **原生记忆。** [agy_native.mjs](../lib/agy_native.mjs) 只读打开 `conversation_summaries.db`，按需读取会话记录、Markdown 产物与全局规则。历史查询优先用原生全文索引，再用标题和摘要补充。它不会改写历史库。
- **增量同步。** [consolidator.mjs](../lib/consolidator.mjs) 根据会话水位提炼、去重，将事实写入插件自己的 `work`。常驻模式启用原生轮询和自动记事时，启动约 6 秒后首次扫描，此后约每 5 分钟扫描一次。关闭自动记事会跳过自动提炼，仍可手动同步。

`Stop` 票据可含记录路径和末次输入的前 1,024 个字符。票据在提炼、脱敏之前写入，成功处理后删除，处理异常可能保留。关闭自动记事不会阻止钩子生成票据。不要向会话提供密钥，也不要公开票据或数据库快照。

### MCP 工具的统计口径

[lib/tools.mjs](../lib/tools.mjs) 定义 **11 个核心工具**，都要求显式传入 `partition`。原生历史来自 AGY，同步目标固定为本地 `work`。

| 用途 | 工具 |
| --- | --- |
| 本地记忆 | `memory_search`、`memory_append`、`memory_correct`、`memory_timeline`、`memory_status` |
| 偏好与动作 | `persona_get`、`pet_express` |
| AGY 原生历史 | `agy_memory_status`、`agy_memory_search`、`agy_memory_artifacts`、`agy_memory_sync` |

`tools/list` 还列出打开界面的 `open_xingmi` 和 15 个仅供 App 调用的 `app_*` 工具，合计 27 项。`open_xingmi` 支持 `chat`、`vault`、`prefs` 三种初始视图。

## 星米的背包（肚兜）

[vault.mjs](../lib/vault.mjs) 将副本保存在 `vault/files/`，在 `vault/ledger.json` 记录项目、操作回执和待完成的取回请求。两个记忆分区共用背包。常驻服务可监听桌面新增文件并提示收纳，提示本身不会移动文件。

| `ledgerState()` | 含义 | 处理方式 |
| --- | --- | --- |
| `fresh_empty` | 新目录，没有账本和遗留数据 | 首次收纳前先提交空账本 |
| `ok` | 账本结构与校验和有效 | 可继续操作，文件内容在存取时核验 |
| `missing_with_blobs` | 账本缺失，但仍有副本或其他遗留文件 | 停止写入，保留现场，先恢复匹配的账本 |
| `corrupt` | 账本校验、解析或安全检查失败 | 停止写入，核对原账本和备份 |

**收纳。** 侧栏与 MCP App 提交文件名和字节，来源路径记为 `null`。桌宠拖入本机文件时可以获得路径，默认复制。按住 Shift 或启用「拖入移动」会请求移动，程序在提交副本后复核源文件指纹及两端 SHA-256，确认一致才尝试删除原件。删除结果见 `original_removed`。

**取回。** 先核验副本摘要，再选择有效原目录或桌面。重名时生成新文件名并使用排他复制，避免覆盖。写入目标前先记录 `pending`，复制后再次校验目标与副本。成功时将条目从 `stored` 改为 `returned`，清除 `pending`。条目从列表消失不意味着底层副本已擦除。

**重试。** 账本通过锁串行更新，使用临时文件原子替换并保留上版 `ledger.json.bak`。同一 `operation_id` 与相同请求可复用回执，参数冲突会被拒绝。账本记录的文件名和路径、实际文件内容都属于私有数据。

## 动画、命中与桌面窗口

1. **动作选择。** [behavior.js](../sidecars/nekogravity/renderer/behavior.js) 处理任务、触摸、拖动、投喂和睡眠状态。[rig.js](../sidecars/nekogravity/renderer/rig.js) 加载 WebP 与几何信息，再尝试加载视频清单。原生侧栏和桌宠共用这条路径。MCP App 独立使用单个视频元素，通过 `app_get_clip` 和 `app_get_poster` 取材。
2. **双视频切换。** [VideoRig](../sidecars/nekogravity/renderer/video_rig.js) 使用两个静音 `<video>` 槽，当前槽继续显示，待播槽完成播放启动、尺寸和 Alpha 检查后才接替。请求序号阻止过期回调覆盖新动作。优先用视频帧回调，缺失时用动画帧按时间采样。循环回跳可用缓存首帧填补空隙，单次动作保留尾帧。解码失败、超时或透明度异常时回退到静态立绘。
3. **合成。** `RigidSurface` 优先使用 WebGL2，无法取得上下文时使用 Canvas2D。普通切换默认交叉淡化 180 ms，工作和坐姿进出片段用 60 ms，涉及睡眠时至少 360 ms。镜像翻转时跳过混合。锚点和画布规格见 [SKIN_SPEC.md](SKIN_SPEC.md)。
4. **命中。** `alphaMap` 缓存原分辨率 Alpha 和 8×8 像素块占用表。`opaqueAt` 反算平移、镜像及横纵缩放，先排除空块，再检查当前帧对应像素是否满足 `Alpha > 20`。桌宠同时考虑菜单、输入框和拖拽捕获，主进程用 `setIgnoreMouseEvents` 让其余区域穿透。
5. **落脚。** Windows 上的 [win32_ledges.mjs](../sidecars/nekogravity/lib/win32_ledges.mjs) 在 Node 26+ 下优先通过 `node:ffi` 枚举窗口并读取 DWM 边界；在无 `node:ffi` 的 Node 22.16+ / 24 LTS 下自动回退至常驻隐藏 Win32 探针，同样排除自身、最小化、隐藏及工具窗口，再扣除被前景窗口遮挡的区段。其他平台不提供原生窗沿。桌宠可用 `Ctrl+Alt+N` 显隐，返回侧栏时撤销桌宠权限并停止进程。

## 验证入口

在源码仓根目录运行 [开发与验证命令](../README.md#开发与验证)。`tools/release.py --runtime` 对隔离安装副本验证 MCP 与离线 Sidecar。真机验收还需在 AGY 中打开侧栏，观察任务切换，实际拖入和取回测试文件，并检查桌宠的穿透、落脚和召回。
