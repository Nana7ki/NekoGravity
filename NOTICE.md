# NekoGravity 许可与署名

NekoGravity 的源码与默认皮肤分别授权。分发带有星米美术的插件包时，请同时保留两部分的许可与署名。

## 源码 · MIT License

Copyright (c) 2026 NekoGravity contributors

NekoGravity 源码按 [MIT License](LICENSE) 授权。复制或分发软件的全部或实质部分时，请随附原版权声明和许可声明。此授权不涵盖下述皮肤美术。

## 默认皮肤 · CC BY-NC-SA 4.0

`skins/gemini-chibi` 的美术素材及其衍生适配，包括透明立绘、分层素材与 WebM 动画，按 [Creative Commons 署名－非商业性使用－相同方式共享 4.0 国际许可协议（CC BY-NC-SA 4.0）](https://creativecommons.org/licenses/by-nc-sa/4.0/) 授权。

### 原作与上游来源

- **ZipZipPipe** · [Pixiv](https://www.pixiv.net/users/18604994) · [哔哩哔哩](https://space.bilibili.com/4168597)
- [lmy414/ai-chan-sheets](https://github.com/lmy414/ai-chan-sheets)
- [shuaizenge/ai-girls](https://github.com/shuaizenge/ai-girls)

### 本项目的改编

NekoGravity 对素材做了去背景、裁切、重采样和眼睑补绘，拆分了尾巴图层，并标注了形变与动作锚点。动画适配包括透明边缘处理、落脚点对齐、进出动作衔接和 VP9+Alpha WebM 编码。署名与改编信息也随皮肤记录在 `skins/gemini-chibi/skin.json` 的 `artLicense` 中。

分享原素材或改编作品时，请保留上述署名、来源及许可链接，注明已有改编和你所作的修改。素材仅限非商业性使用，分享衍生作品时须按相同许可发布。若需商业使用，请另行取得相关权利人的授权。

## 第三方组件

| 组件 | 在 NekoGravity 中的用途 | 分发方式 |
| --- | --- | --- |
| Node.js 与 AGY Sidecar SDK | 运行安装器、Hooks、MCP 与侧边栏服务 | Node.js 由用户提供，原生侧边栏 SDK 由 AGY 宿主提供 |
| Electron | 可选的全桌面悬浮窗口 | 插件包包含桌宠代码和版本声明，不含 Electron 运行时。用户可在本机按需安装并复用共享运行时 |
| esbuild | 将 MCP App 入口及依赖打包为单文件 `mcp/app.html` | 仅在重新构建时需要，使用插件无需安装 esbuild |
| `@modelcontextprotocol/ext-apps` | MCP App 与宿主通信及主题适配 | 客户端代码随构建结果内联，使用插件无需另装 npm 包 |

第三方组件各自保留其原有版权和许可。重新构建或分发时，请保留相关许可声明和构建产物中的版权注释。
