# NekoGravity 1.0.0 架构与运维

[项目基线](../ANCHOR.md) · [使用指南](../README.md) · [皮肤规范](SKIN_SPEC.md)

每个数据目录只有一个写入宿主。`writer.lock` 保护守护进程，`pet.lock` 保护托盘和桌宠。CLI、MCP 和桌宠经本机 HTTP 调用服务。单独运行 CLI 或 MCP 时，客户端可用 `daemon --owned --port 0` 创建临时宿主，标准输入关闭且未被桌宠或猫窝保留时退出。

```mermaid
sequenceDiagram
    participant UI as 猫窝或桌宠
    participant D as 本机服务
    participant M as 当前分区
    participant B as AGY 桥接
    UI->>D: chat 或 interact
    D->>B: ListConversations 探活
    alt 宿主可用
        D->>M: 取人格、心情与有界召回
        D->>B: CreateConversation
        B->>B: 轮询状态，读取完成的 JSON
        B->>B: 请求清理内部会话
        B-->>D: 结构化结果和通道记录
        D->>M: 过滤引用与增量，批量提交
        D-->>UI: 回复、动作、溯源摘要
    else 探活失败
        D-->>UI: 演示提示，记忆增量为空
    end
```

## 1 · 原生桥接和角色协议

[桥接实现](../nekogravity/agy_bridge.py) 对应 AGY v2.43.1 已观测协议。[回环契约测试](../tests/test_agy_bridge_and_soul.py) 检查路径、字段与失败处理。宿主升级后应重新核对协议和日志格式。

优先使用已注册且进程存活的 Sidecar，失效后尝试进程继承的 `ANTIGRAVITY_LS_ADDRESS` 和 `ANTIGRAVITY_CSRF_TOKEN`。仅允许带合法端口的 `127.0.0.1`、`localhost`、`[::1]`，可带 HTTP 或 HTTPS 方案。直连回环套接字，不跟随重定向，不走系统代理。请求使用 JSON POST、`Connect-Protocol-Version` 值 1 与 `X-Codeium-Csrf-Token` 请求头。仅接受 HTTP 200、至多 8 MiB 的对象响应，拒绝重复键、非有限数、错误对象及令牌回显。

| 方法 | 请求与约束 |
| --- | --- |
| `ListConversations` | `{"pageSize":50,"includeArchived":false}`。探活只判定结构，活动推断过滤内部和私有会话 |
| `CreateConversation` | 顶层 `title` 以 `__nekogravity_` 开头，`tags` 含 `nekogravity-soul`，另有 `model` 与单个文本段组成的 `prompt` 数组。读取 `conversation.id` 或顶层 `id` |
| `GetConversation` | 发送 `conversationId`，回包 ID 必须匹配。轮询 `state.runState`，接受 `RUN_STATE_RUNNING`、`RUN_STATE_CANCELLING`，等到 `RUN_STATE_IDLE` |
| `DeleteConversation` | 默认在每次取得 ID 的尝试结束时向原端点提交 `conversationId`。未确认清理时附 `cleanup_failed` |
| `UpdateConversation` | 仅在显式保留归档时发送 `conversationId` 和含 `archived`、`tags` 的 `annotations` |
| `RetrieveUserQuotaSummary` | 发送空对象，读取 `response.groups[].buckets[]`，不可用时返回告警 |

前五个方法的前缀为 `/product.v1.ConversationService/`，额度方法的前缀为 `/exa.language_server_pb.LanguageServerService/`。

桥接在同一进程中串行推理，默认总预算 45 秒，轮询间隔 200 毫秒，允许一次模型回退。清理有单独的短超时。空闲后从宿主 brain 根目录下该会话的 `.system_generated/logs/transcript.jsonl` 尾部读取最近一条无工具调用的 `PLANNER_RESPONSE`。仅接受可解析为 JSON 对象的正文或 JSON 代码块。末行未写完会等待刷新，不能靠上一条答案蒙混通过。

[角色引擎](../nekogravity/soul_engine.py) 校验 `reply_text`、`mood`、`action`、引用 ID 和可选记忆增量。未知动作字符串按心情归一并记录 `action_normalized`，错误类型和缺字段会失败。仅保留本次召回中的真实引用。新增项必须同分区、置信度至少 0.65，并通过内容与标签检查。`inner_thought` 是可选的角色小剧场。`verification_hash` 是去掉该字段后，对排序、紧凑、UTF-8 JSON 计算的 SHA-256，可复核字段一致性，不能证明远端身份。

### 插件与工作钩子

- [Sidecar](../agy_plugin/sidecars/nekogravity_bridge/sidecar.py) 检查 Windows 宿主祖先进程链，向 `/api/sidecar/register` 注册，每 25 秒续租。租约 90 秒，超时或注册进程退出即失效。
- `SessionStart` 只从 `work` 回传近期有效记录，最多 1499 个 UTF-8 字节。`Stop` 只递交会话标识，后台按字节水位读取符合条件的新增记录，脱敏后交给 AGY 提取。私有、临时、陪伴及内部会话跳过。记录与水位一起提交，失败按指数退避，最长一小时。
- `tools/install_plugin.py` 仅管理插件根下的 `nekogravity` 和 `.nekogravity-history`。安装或撤回前记录摘要清单，同卷重命名，保留中断标记。插件自带独立 hooks 清单，不改全局挂载。以下演练只针对仓内临时目录。

```powershell
python -B -X utf8 tools/install_plugin.py install --dry-run --target-dir out/plugin-lab
python -B -X utf8 tools/install_plugin.py install --target-dir out/plugin-lab
python -B -X utf8 tools/install_plugin.py status --target-dir out/plugin-lab
python -B -X utf8 tools/install_plugin.py uninstall --target-dir out/plugin-lab
python -B -X utf8 tools/install_plugin.py rollback --target-dir out/plugin-lab
```

`rollback` 撤回最近一次变更，上例最后一步会恢复卸载前的插件。可用 `--snapshot` 指定历史记录。不要在排查中删除历史目录。

## 2 · 双分区 SQLite WAL 与 MCP

[存储层](../nekogravity/memory/db.py) 将 `work` 和 `chat` 放在同一个 `memory.sqlite3` 的两套表中。分区名先经白名单，表内再用 `CHECK` 约束。每个分区有独立的记忆、人格、心情、水位和可选 FTS5 索引。每区最多一个激活角色。纠偏生成新行并链接旧版本，软删除和旧版本退出召回。管理员可在猫窝查看两区并导出含历史的 JSON，分区隔离不构成不同系统账户之间的访问控制。

[召回](../nekogravity/memory/recall.py) 优先对有效记录做词项检索，FTS5 不可用时使用词法路径。排序考虑命中、标签、稀有度、时间和置信度。仅 `chat` 在还有空位时补入最近写入或纠偏、置信度 ≥ 0.7 的偏好、心情、事件和事实，标记 `recency_fallback`。两路去重，共享默认 6 条、3000 字节预算，按完整 UTF-8 JSON 行裁切。

```powershell
python -B -X utf8 -m nekogravity.cli mcp --partition work
```

[MCP](../nekogravity/memory/mcp_server.py) 使用 stdio 逐行 JSON-RPC 2.0。按 `initialize`、`notifications/initialized`、`tools/list`、`tools/call` 顺序握手和调用。单进程固定分区，每次调用必须传与启动参数一致的 `partition`，拒绝多余字段。工具统一加 `nekogravity_` 前缀，后缀为 `memory_search`、`memory_timeline`、`memory_status`、`memory_append`、`memory_correct`、`persona_get`。

## 3 · 36 帧精灵、DPI 与像素穿透

[几何探测](../nekogravity/physics/desktop_env.py) 读取显示器工作区与可见窗口边缘，不采集窗口标题。按显示器保留原点，逻辑坐标为 `origin + (physical − origin) × 96 / dpi`，支持负坐标。碰撞预留尾巴和窗口圆角的空间。物理以 60 Hz 固定步长推进，单次最多补算 120 毫秒。

[PetWindow](../nekogravity/ui/pet_window.py) 全动作共用画布和脚底锚点。星米默认宽度 `round(320 × 0.42) = 134` 逻辑像素。按设备像素比缩放图像并设置 DPR，镜像后使用同一幅图判定点击。指针映射到实际像素后 alpha ≥ 12 才命中精灵，阴影和粒子不参与。常态用 `WM_NCHITTEST` 返回 `HTTRANSPARENT`，配合 `WS_EX_TRANSPARENT` 切换。按下、拖拽接近或投喂悬停时保留交互，避免丢失释放事件。

气泡跟随可见包围盒并限制在工作区。星芒与粉心使用 1.2 逻辑像素圆角描边，初段保持清晰，随后渐隐。PNG 画布没有烘入这些叠加效果。详见[动作锚点与制包](SKIN_SPEC.md)。

## 4 · 肚兜文件仓

[路径检查](../nekogravity/redactor.py) 按路径组件拦截系统、密钥、浏览器配置及凭据位置。允许普通临时目录，对重解析点、链接、别名、重复来源和受保护的应用路径执行检查。单次收纳 1 至 256 个文件。

| 阶段 | [账本与实体](../nekogravity/vault/manager.py)的提交顺序 |
| --- | --- |
| 收纳 | 复制到暂存文件，复核源和副本 SHA-256、大小与源文件状态，发布实体后提交账本。移动模式再验证并尝试移除源文件，记录 `original_removed` |
| 吐回 | 先验仓内实体，将意图写入 `pending`，独占创建目标，重名递增编号。复核目标和仓内 SHA-256 后标记 `returned`，保留历史及实体 |
| 重试 | 每项业务操作使用唯一 `operation_id`。同一请求复用原 ID，完成后返回已有回执。未完成的吐回必须用原 ID、原条目和原目标继续 |
| 体检 | 校验账本摘要与文件，报告缺失、不匹配、孤立实体和待完成操作。`ledger.json.bak` 保存前一版账本 |

<a id="recovery"></a>
### 迁移、备份与故障恢复

1. `memory.sqlite3` 使用 WAL、`synchronous=FULL`、外键和文件锁。`schema_migrations` 必须连续。v1 建立核心表，v2 加索引、水位和可用的 FTS5。每步先做一致性快照，再用 `BEGIN IMMEDIATE` 迁移，拒绝向下迁移。
2. `backup` 用 SQLite 备份 API 创建独立快照，做完整性与外键检查，保存带 SHA-256 的清单。默认保留十份。恢复前校验 ID、哈希、结构与版本，先备份当前库，再恢复并补齐迁移，返回 `undo_snapshot_id`。两个分区一同恢复，游戏与最近溯源清空。
3. 数据库损坏或缺失时保留数据库、WAL、SHM 和快照目录。停止写入，在隔离副本检查可用备份。应用不会用空库自动覆盖异常现场。记忆快照不包含肚兜、设置或自定义皮肤，完整迁移需停服后另行保全整个数据目录。
4. 文件仓异常时先运行 `vault status`、`vault verify` 和 `vault history`。保留 `ledger.json`、`ledger.json.bak` 与文件实体。遇到部分写入且哈希不同的目标文件应先人工核对。不能通过删除账本或重复生成操作 ID 来恢复。

```powershell
python -B -X utf8 -m nekogravity.cli backup --label before_upgrade
python -B -X utf8 -m nekogravity.cli vault status
python -B -X utf8 -m nekogravity.cli vault verify
```

确认要恢复的快照后，将 `backup` 返回的 `snapshot_id` 作为 `python -m nekogravity.cli restore` 的位置参数。运行中的数据、快照及 JSON 导出均应视为私有文件。

## 5 · 猫窝控制中心与安全模型

[守护进程](../nekogravity/server/daemon.py) 只绑定 `127.0.0.1`，默认从 18796 起最多尝试 128 个端口。`runtime_state.json` 只含 PID 与端口。请求检查来源、Host、Origin、Sec-Fetch-Site、路径和内容类型，请求体上限 1 MiB。静态界面与登记的皮肤图像可从本机读取，业务数据需要鉴权。

- **浏览器**　入口片段中的一次性票据由前端立即从地址栏移除，45 秒内经 `POST /api/session` 换取 HttpOnly、SameSite=Strict、路径限于 `/api/` 的会话 Cookie，服务端有效期 12 小时。写请求要求同源 Origin。浏览器不能使用 `tickets`、`admin`、`mcp`、`retain`。
- **原生与插件**　Windows 会话内存映射分发独立的原生、Hook 和 Sidecar 凭据。插件使用时间戳、随机数、请求路径和原始正文做 HMAC-SHA-256，接受时钟偏差不超过 10 秒，已用签名保留 25 秒防重放。信任边界包含同一账户下的本地进程。浏览器会话存储、操作系统分页和 AGY 自身记录由各自管理。
- **屏幕感知**　默认关闭，开启必须二次确认。仅用户在气泡主动触发后复查授权，再读取可见窗口，局部计算尺寸和平均亮度。接口只接受 `width`、`height`、`brightness`，拒绝额外字段。撤销授权独立于推理写锁。

| 路由 | 契约 |
| --- | --- |
| `GET /api/status` | `active_skin`、`active_persona` 为 ID，后者指陪伴分区。保留 `skin`、`persona`、`channel`。UI 使用 `channel_label`、`model_label` 和 `labels` |
| `POST /api/chat`、`/api/interact` | 选定分区、文本或互动事件。返回演示标识、动作和溯源。离线猫窝发送按钮只提示接入并保留草稿，重连不会自动发送 |
| `POST /api/game/riddle/start` | 从最多 8 条近期有效陪伴记忆出三选一题，返回等值 `id` 和 `riddle_id`，答案留在服务端 |
| `POST /api/game/riddle/answer` | `id` 加 `answer`，接受整数 0–2 或完整选项文字。兼容 `riddle_id`、`choice`，重复字段必须一致。有效期 900 秒，最多保留 16 题。成功即作废，点评失败可在有效期内重试 |
| `POST /api/skins/validate`、`/api/skins/activate` | 校验、显式导入和启用分开，重复 ID 返回冲突 |

参数错误返回 400，授权失败 403，过期题目或资源缺失 404，冲突或仓库异常 409，AGY 回复失败 502，本地服务异常 503。猫窝在 930px 及以下用动态视口固定顶栏和底栏，仅 `main` 滚动。浏览器检查覆盖切页回顶、双侧留白、末项可见性、断线提示与恢复连接。
