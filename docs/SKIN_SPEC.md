# NekoGravity v2.0.0 皮肤规范

[返回首页](../README.md) · [渲染与桌面交互](ARCHITECTURE.md) · [许可与署名](../NOTICE.md)

本规范描述默认皮肤 [gemini-chibi](../skins/gemini-chibi/skin.json)。原生侧栏与桌宠先加载静态立绘和定位数据，再按动作播放透明视频。**皮肤清单版本为 2，视频清单版本为 1**，两者分别解析。

当前 Sidecar、MCP 和封包器均指定 `gemini-chibi`。可以在源码副本中按下述约定适配素材。仅新增一个目录不会让插件自动发现或切换新皮肤。

## 目录与清单

```text
skins/gemini-chibi/
├── skin.json
├── art/
│   ├── rig.json
│   ├── idle.webp
│   ├── <pose>.webp
│   ├── blink/
│   ├── cut/
│   ├── tail/
│   └── under/
└── art_webm/
    ├── manifest.json
    ├── idle.webm
    └── <clip>.webm
```

### `skin.json`

| 字段 | 默认包中的值与含义 |
| --- | --- |
| `schemaVersion`、`id` | 整数 `2` 与字符串 `gemini-chibi`。目录名、皮肤 ID 和视频清单的 `skin` 一致。 |
| `name`、`displayName`、`version` | `Gemini Chibi`、`双子星喵`、`2.0.0-stage.1`。封包器比较去掉预发布后缀的版本号，插件本身为 `2.0.0`。 |
| `renderer`、`fallback` | `webgl2` 和 `canvas2d` 指绘制方式。两者都能显示视频帧或静态立绘。 |
| `art`、`rig`、`defaultPose` | `art/`、`art/rig.json`、`idle`。姿态名与同名 WebP 对应。 |
| `height`、`fps`、`poses` | 静态参考高度 `640`，标称刷新率 `60`，共 24 个姿态。视频帧率单独声明。 |
| `video` | `directory` 为 `art_webm/`，`extension` 为 `.webm`，基准 `fps` 为 `24`，`alpha` 为 `true`。 |
| `license`、`codeLicense`、`artLicense`、`licenseNote` | 分开记录美术与代码许可，附上游来源和改编说明。 |

运行时的 [Rig.load](../sidecars/nekogravity/renderer/rig.js) 按约定路径读取文件。改动清单中的路径字符串不会自动重新配置加载器。

## 静态立绘与 `art/rig.json`

`rig.json` 的顶层是以姿态名为键的对象。每项需要一张同名的透明 `art/*.webp`。加载器遍历这些键，优先选用 `idle` 作为比例参考。缺少某个视频时可以显示对应静态姿态，缺少基础立绘会影响初始化。

坐标使用各自 WebP 的像素空间，左上角为原点，向右、向下为正方向。以默认包的 `idle` 为例，下面摘录用于定位的部分字段。

```json
{
  "idle": {
    "size": [402, 640],
    "eyes": [[173.5, 128], [216.5, 115]],
    "ahoge": [178, 0],
    "earL": [102, 37],
    "earR": [246, 0],
    "neckY": 164,
    "skirtRange": [281, 355]
  }
}
```

- `size` 是实际宽高。`eyes` 给出双眼中心，计算脸部中心与眼距。静态拖拽点取 `ahoge`，坐姿支点取双眼中心的横坐标和 `skirtRange[1]`。
- `earL`、`earR` 和 `neckY` 用于校准坐姿或裁切姿态相对站姿的比例。贴边姿态还使用 `edge` 与 `edgeInset`。
- 原包还带有 `waistY`、`legRange`、`tail`、`blink`、`tailRect` 等制作数据和分层 WebP。静态回退直接绘制完整的同名立绘，不能只提供局部图层。

## 透明视频与 `art_webm/manifest.json`

### 画布与动作映射

视频清单顶层包含 `version`、`skin`、`canvas`、`clips` 和 `aliases`。以下是默认高清包的 **`canvas` 对象**，数值来自 [高清包构建脚本](../tools/rebuild_m4_hd_pack.py)。

```json
{
  "width": 640,
  "height": 960,
  "cx": 320,
  "feetY": 916,
  "refHeight": 710
}
```

视频坐标相对整张 640×960 画布。`cx` 是中轴，`feetY` 是站立基线，`refHeight` 是缩放参考高度。请勿用静态图高度替代视频参考高度，也不要逐帧按人物外框裁切。

`clips` 用动作名索引片段。[VideoRig](../sidecars/nekogravity/renderer/video_rig.js) 优先匹配同名视频，再按 `aliases` 中的候选顺序找可用片段。别名可以是字符串或有序数组。行走姿态 `walk_a`、`walk_b` 共用 `walk` 视频。渲染器找不到片段时使用静态回退。

| 每个片段的字段 | 约定 |
| --- | --- |
| `file` | 与动作键同名的 `.webm` 文件。发布包使用小写字母开头的动作键，后续可含小写字母、数字与下划线，不含目录。 |
| `fps`、`frames`、`duration` | 实际帧率、正整数帧数和秒数。时长为 `frames / fps`，单次动作最后一帧的时间为 `(frames - 1) / fps`。 |
| `loop`、`cycleFrames`、`stridePx` | 是否循环、周期帧数和每周期位移。默认包的周期帧数等于片段帧数，行走时按步幅和周期推算移动速度。 |
| `anchor`、`facing` | 支点类型和朝向。默认包按 `right` 制作，渲染器按需镜像。 |
| `mouth`、`grip`、`seat` | 画布坐标 `[x, y]`，分别表示嘴部、拖拽点和坐姿支点。按动作使用。 |
| `bodyBox` | 全片主体包围框的并集，格式为 `[x, y, width, height]`，用于空间布局。鼠标命中依据当前帧的真实 Alpha。 |
| `alphaVerified` | 完成透明通道验证后设为 `true`。若提供 `sha256`，发布脚本也会核对文件摘要。 |

### 20 段动作

| 播放方式 | 帧率 | 动作键 | 锚点 |
| --- | ---: | --- | --- |
| 循环 · 待机、行走与互动 | 24 | `idle`、`walk`、`happy`、`petting`、`annoyed`、`curious_peek` | `feet` |
| 循环 · 工作与熟睡 | 24 | `working`、`sleeping` | `feet` |
| 循环 · 拎起 | 24 | `drag` | `grip` |
| 循环 · 坐窗沿 | 24 | `sit_ledge` | `seat` |
| 单次 · 投喂、取回与眩晕 | 24 | `feed_open`、`eating`、`spit_proud`、`dizzy` | `feet` |
| 单次 · 入睡和醒来 | 24 | `sleep_enter`、`sleep_wake` | `feet` |
| 单次 · 开工和收工 | 30 | `work_enter`、`work_exit` | `feet` |
| 单次 · 坐下和起身 | 30 | `sit_enter`、`sit_exit` | `seat` |

### 三种支点如何对齐

- **`feet`** 将画布点 `[cx, feetY]` 对齐舞台落脚点。换动作时保持基线稳定，走路保留抬脚动作。
- **`grip`** 使用片段的 `grip` 坐标对齐实际抓取点。检查左右镜像和拖动时手指与角色的相对位置。
- **`seat`** 让坐姿支点落在窗口上沿。`sit_enter`、`sit_ledge`、`sit_exit` 需要共用相同的 `seat`。进出时按实际解码帧的进度在脚底和坐姿支点之间平滑插值。

工作进出各 20 帧，坐姿进出各 22 帧，均按 30 fps 播放。制作过渡时先对齐出发和目标姿态的首帧，再检查衔接处的头部比例与支点。片段时长与渲染器的交叉淡化时间分别控制。

## 编码与检查

1. **导出真透明视频。** WebM 只含一条 VP9 视频流，无音轨。用 `libvpx-vp9` 编码，像素格式为 `yuva420p`，容器声明 `AlphaMode=1`。每个有效视频包都要带 Alpha 的 `BlockAdditional` 数据。
2. **逐帧解码。** [import_flow_webm.py](../tools/import_flow_webm.py) 的 `verify_vp9_alpha` 用 `libvpx-vp9` 检查解码格式、画布、时间戳、帧数和透明度。每帧 Alpha ≤ 4 的像素占比须大于 1%，Alpha ≥ 246 的像素占比须大于 0.2%。高清包以 Alpha > 16 定位主体，四周至少保留 20 像素空隙。
3. **查看实际效果。** 在源码仓根目录运行下方命令，打开终端显示的回环地址。切换棋盘格、纯白和纯黑背景，观察发梢、耳尖与尾巴，检查 `activeMode`、`activeClip`、`alphaVerified` 和 `loopGapMs`。可在预览地址后添加 `?canvas2d=1` 检查 Canvas2D 绘制。
4. **复核发布包。** 发布脚本核对清单、20 段同名文件、WebM 文件头与署名。视频的逐帧检查应在制作时另行完成。最后在 AGY 侧栏和桌宠实测拖拽、透明处穿透与窗口落脚。

```sh
node sidecars/nekogravity/renderer/preview_server.mjs
```

## 许可与署名

默认皮肤美术及衍生适配采用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)。保留 `license` 的值 `CC-BY-NC-SA-4.0`，以及 `artLicense` 的 `name`、`url`、`attribution` 和 `changes`。请在改编说明里补充自己的修改，并保留以下上游署名和来源。

- **ZipZipPipe** · [Pixiv](https://www.pixiv.net/users/18604994) · [哔哩哔哩](https://space.bilibili.com/4168597)
- [lmy414/ai-chan-sheets](https://github.com/lmy414/ai-chan-sheets)
- [shuaizenge/ai-girls](https://github.com/shuaizenge/ai-girls)

仅限非商业使用，分享改编作品时须采用相同许可。`codeLicense` 的值 `MIT` 只适用于 NekoGravity 代码。完整声明见 [NOTICE.md](../NOTICE.md) 和 [LICENSE](../LICENSE)。
