# NekoGravity · 1.0.0 发布基线

本文件是 1.0.0 的版本、模块入口与验收边界索引。使用方式见 [README](README.md)，协议见 [架构与恢复](docs/ARCHITECTURE.md)，美术交付见 [皮肤规范](docs/SKIN_SPEC.md)。更新版本时同步维护本文件、包和插件的版本字段、测试及预览。

## 发布标识

| 项目 | 1.0.0 基线 |
| --- | --- |
| 平台 | Windows 桌面，Python ≥ 3.12，PySide6 6.12.1，依赖以 [pyproject.toml](pyproject.toml) 为准 |
| 协议 | AGY v2.43.1 已观测 RPC 契约，SQLite 迁移版本 2，皮肤清单版本 1 |
| 内置内容 | 星米、抹茶、可可三张人格卡。Starlight Mochi 皮肤 1.0.0，九动作，36 个 PNG，41 个播放位置 |
| 画布 | 320 × 320，脚底 `[160,286]`，默认比例 0.42，桌面逻辑尺寸 134 × 134 |
| 发布物 | `nekogravity-1.0.0-py3-none-any.whl`、`NekoGravity-1.0.0-windows.zip` 和 `release-checksums.json`，生成在 `out/dist/` |
| 许可 | [MIT](LICENSE) 覆盖代码和文档文字。星米素材由 NekoGravity Contributors 按 [CC-BY-NC-SA-4.0](skins/starlight-mochi/skin.json) 单独授权 |

**精灵完整性基线**　按相对路径排序，逐个计算 PNG 的 SHA-256，依次拼接 36 个原始摘要再计算 SHA-256。预期结果为 `ae92cb8d2cf9161f5faad8fda7a0ee78fe3446c14d53a2324256a3412b478cf9`。由 [test_published_frames_preserved](tests/test_round3.py) 固定。发布包的摘要存放在包外清单，避免把自身哈希写进归档。

## 模块导航

| 责任 | 源码入口 | 回归与证据 |
| --- | --- | --- |
| 启动、单实例、会话授权 | [CLI](nekogravity/cli.py) · [客户端](nekogravity/server/client.py) · [守护进程](nekogravity/server/daemon.py) | [启动和打包](tests/test_cli_and_package.py) · [Web API](tests/test_daemon_and_web_api.py) |
| 宿主连接、角色与溯源 | [AGY](nekogravity/agy_bridge.py) · [角色引擎](nekogravity/soul_engine.py) · [插件](agy_plugin/plugin.json) | [RPC](tests/test_agy_bridge_and_soul.py) · [安装回滚](tests/test_plugin_installer.py) |
| 分区记忆与工作钩子 | [数据库](nekogravity/memory/db.py) · [写入](nekogravity/memory/store.py) · [召回](nekogravity/memory/recall.py) · [MCP](nekogravity/memory/mcp_server.py) · [巩固](nekogravity/hooks/consolidator.py) | [迁移和隔离](tests/test_memory_store_and_migration.py) · [钩子时延](tests/test_hooks_latency.py) |
| 桌面与碰撞 | [桌宠](nekogravity/ui/pet_window.py) · [气泡](nekogravity/ui/bubble_overlay.py) · [状态机](nekogravity/physics/state_machine.py) · [屏幕](nekogravity/ui/screen_capture.py) | [DPI](tests/test_physics_and_dpi.py) · [Qt 渲染](tests/test_ui_offscreen.py) |
| 文件与隐私 | [肚兜](nekogravity/vault/manager.py) · [脱敏和路径](nekogravity/redactor.py) | [中断与校验](tests/test_vault_redteam.py) · [隐私](tests/test_redactor_and_privacy.py) |
| 猫窝、猜词与皮肤 | [网页](nekogravity/server/web/index.html) · [路由](nekogravity/server/api.py) · [猜词](nekogravity/server/riddle.py) · [导入](nekogravity/server/library.py) · [校验](nekogravity/skins/loader.py) | [真实回环交互](tests/test_round3.py) · [制包与导入](tests/test_skin_and_sprite_pipeline.py) |
| 交付 | [桌宠预览](nekogravity/ui/preview.py) · [猫窝截图](tools/capture_console.py) · [隐私检查](tools/audit_public.py) · [发布](tools/release.py) | [版本、文档链接与异常包](tests/test_release.py) |

## 验收边界

### Round 4 · 本机隔离验收

- 自动化验收共 192 项，覆盖宿主协议夹具、分区召回、事务与中断恢复、桌面物理、网页交互、插件演练、制包导入、发布物重建和完整性检查。入口为 `pytest -v` 和 `node --check nekogravity/server/web/app.js`。
- Windows、Python 3.12.10、PySide6 6.12.1、Node.js 26.15.0。`selftest` 覆盖回环、演示态、记忆备份恢复、文件仓、网页、精灵、Qt 版本和关闭清理。`skin-check` 报告 36 帧，0 错误，0 警告。
- [猫窝截图](docs/screenshots/console_cream_1280.png) 使用隔离服务和 Qt WebEngine 离屏渲染。1280 × 800 双栏底部对齐。480 × 800、390 × 844 的左右留白分别为 18 / 18 和 14.625 / 14.625 CSS 像素。主区独立滚动，滚动条 4px，底部遮罩 28px。初始位置溯源卡位于底栏起点以下。切页回顶、底部可达、演示态提示和草稿保留均纳入交互测试。
- [桌宠预览](docs/screenshots/pet_sparkles_white.png) 使用 Qt 实际绘制结果。纯白背景下，实色描边相对亮度对比度为星芒 3.57∶1、粉心 3.80∶1。抗锯齿边缘、渐隐帧及浅色填充的对比度会更低。深色 IDE 背景另测 50%、100%、200% 缩放时两类粒子的亮度与渐隐。气泡中的示例时长不代表模型性能。
- 公开画廊包括 7 张桌宠预览、3 张猫窝截图及 1 张保留的精灵对照表。Windows ZIP 含启动器、源码、测试与画廊。wheel 含程序、插件、网页、角色卡、皮肤和工具模块。两者均需另备 Python 与运行依赖。

### Round 3 · 由总控提供的历史真机结果

已报告 AGY 活体探活、友好名、抹茶人格独立、动作枚举、陪伴短句召回隔离、猜词出题与作答 200，以及 Windows 125% DPI 下 134 × 134 窗口、角像素 alpha 为 0、任务栏落位和正常退出。Round 4 使用本地协议夹具，未重新访问真实宿主或改动用户插件配置。

### 不能由离屏测试推断的结论

宿主新版本的插件发现与变量展开、跨物理显示器拖拽、真实遮挡、资源管理器投喂、系统托盘和显式屏幕授权仍需在目标环境验收。视觉评分由独立评审给出。构建不发布到远程仓库，也不生成签名或自带 Python 的可执行安装器。

## 可复现的发布检查

使用独立数据目录，避免带入宿主凭据。按 [README](README.md) 运行开发与离线验收命令。重新截图后同步 `docs/screenshots/`，保持精灵表独立。发布工具在暂存区复核 wheel RECORD、ZIP 文件清单与源文件、36 帧摘要、解包导入和版本。`--runtime` 额外运行两个解包目录的离线自检。`--verify` 按当前源码重新比对已生成的发布物。

`tools.audit_public` 遍历公开树，排除 `.git`、`.codex_prompts`、`art_raw`、`out`，检查文件名、源码、文档、启动脚本及 PNG 文本元数据。规则命中时只报告位置和类别。正则检查不能识别所有私人内容，发布前还需人工查看展示图。
