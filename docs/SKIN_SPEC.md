# 制作 NekoGravity 皮肤包

**适用版本**　NekoGravity 1.0.0 · `skin.json` schema 1

皮肤包是一个包含清单和透明 PNG 的目录。无需修改 Python、注册插件或附带可执行文件。先参考[完整可运行的星米清单](../skins/starlight-mochi/skin.json)和[深浅底对照表](screenshots/sprite_contact_sheet.png)，再给自己的作品取一个独立 ID。

## 1 · 目录和清单

将 `skin.json` 放在包根，使用 UTF-8 JSON。建议按 `frames/动作名/f0.png`、`f1.png` 等组织。目录名宜与 `id` 一致，导入后按 ID 建目录。不同版本不能覆盖同名包，需要并存时用新 ID。请填写真实作者与实际授权条款，不要在元数据中加入联系方式、本机路径或密钥。

| 字段 | 类型与限制 | 星米示例 |
| --- | --- | --- |
| `schema_version` | 固定为整数 1 | `1` |
| `id` | 小写字母开头，余下为小写字母、数字、下划线或连字符，总长 1–64 | `starlight-mochi` |
| `name` | 展示名称，去首尾空白后 1–128 字符 | `Starlight Mochi (星米)` |
| `author` | 作者，1–128 字符 | `NekoGravity Contributors` |
| `version` | 三段数字，以点分隔 | `1.0.0` |
| `license` | 授权声明，1–128 字符 | `CC-BY-NC-SA-4.0` |
| `canvas_size` | 整数数组 `[W,H]`，两边各 32–2048 | `[320,320]` |
| `anchor_feet` | 整数数组 `[x,y]`，原点在左上，`0 ≤ x < W`、`0 ≤ y < H` | `[160,286]` |
| `default_scale` | 数值，`0 < scale ≤ 8`。再乘桌宠大小 0.5–2.0，并受工作区限制 | `0.42` |
| `animations` | 动作名到动画对象的映射，含全部九个必需动作，最多 40 组，键名规则同 `id` | 见下表 |

顶层字段全部必需。清单与动画对象均拒绝未知字段，数值不接受非有限值。机器可读规范可在源码目录输出。

```powershell
python -B -X utf8 -c "from nekogravity.skins.schema import Skin; import json; print(json.dumps(Skin.model_json_schema(), indent=2))"
```

### 每个动画对象

| 字段 | 约束 |
| --- | --- |
| `frames` | 1–240 个相对路径字符串，按播放顺序给出。允许重复路径来延长停顿 |
| `fps` | 每秒播放位置数，`0 < fps ≤ 60`，允许小数 |
| `loop` | 可选布尔值，默认为 `true`。猫窝遵守此项。桌面由物理状态机控制，`eat` 在末帧停留，其他动作在状态结束前循环 |

例如，星米的 `drag` 通过重复两个中间姿势表现摆动。

```json
{
  "frames": [
    "frames/drag/f0.png",
    "frames/drag/f1.png",
    "frames/drag/f2.png",
    "frames/drag/f1.png",
    "frames/drag/f2.png",
    "frames/drag/f3.png"
  ],
  "fps": 5.5,
  "loop": true
}
```

## 2 · 画布和九组动作

建议在 **320 × 320** 的透明画布中建立一条头部中线和一条脚底基线。以站姿的两耳根间距、双眼间距和脸颊宽度定标。先锁定各组头部的视觉尺寸，再调整身体、尾巴和四肢。跳起或趴下时保留姿势本身的高度变化。逐帧把整只猫放大到同一外框，会让尾巴伸展时的头部突然变小。

沿用星米比例时，把站姿中线放在 `x=160`，脚底锚点放在 `y=286`，缩放 0.42 得到约 134 × 134 逻辑像素。尽量使用向右行走的原画，桌宠向左时自动镜像 `walk`。不要把投影、粒子或背景画进 PNG，它们会干扰脚底测量和点击范围。

| 必需动作 | 含义 | 制作重点 |
| --- | --- | --- |
| `idle` | 待机 | 呼吸、眨眼，保持脚底稳定 |
| `walk` | 行走 | 着地、蹬离、腾空、落地，保留向前动作的节奏 |
| `happy` | 开心 | 允许跳起，至少一个姿势接近地面 |
| `curious` | 好奇 | 歪头或抬耳，脚底稳定 |
| `sleep` | 休息 | 趴下，注意耳尖与尾尖边缘 |
| `work` | 守望 | 低幅度循环，手持物不要越过基线 |
| `eat` | 进食 | 最后一帧需适合停留，建议 `loop=false` |
| `drag` | 拎起 | 固定上方悬挂点，身体和四肢可摆动 |
| `peek` | 探头 | 让爪尖略低于落脚线，保留下缘透明余量 |

`thrown`、`dizzy`、`run_target` 是可选的物理状态动画，缺省分别复用 `drag`、`curious`、`walk`。额外动画可在画廊中查看。模型动作仍限定为上表九项。

### 校验器实际测量什么

[校验器](../nekogravity/skins/loader.py) 以 alpha ≥ 96 的像素求包围盒，右边和下边不计入盒内。`feet_y = bbox.bottom − 1`，`lift = anchor_feet[1] − feet_y`，正值表示离地。`drag` 的 `top_y` 单独取首个 alpha 大于零的像素行。桌面点击阈值为 alpha ≥ 12，细毛可能可点击但不改变脚底。

| 组别 | 必须满足 | 星米实测 |
| --- | --- | --- |
| 站姿、普通动作 | `abs(lift) ≤ max(2, 0.015 × H)`，三个可选物理状态豁免 | 常规帧 `feet_y=284`，离地 2px |
| `walk`、`happy` | 每帧 `−3 ≤ lift ≤ 0.40 × H`，每组至少一帧 `lift ≤ max(3, 0.015 × H)` | 行走离地 2–42px，开心 2–17px |
| `drag` | `top_y ≤ 0.25 × H`，组内最高与最低顶边差 ≤ `max(3, 0.025 × H)` | 顶边 20–21px |
| `peek` | `feet_y ≥ max(anchor_y − 2, H − 1 − round(0.08 × H))` | 320px 画布的下限为 293，爪尖在 296–297 |

星米有 36 张独立 PNG，清单共 41 个播放位置。同名动作目录中未列入序列的 `f0.png` 至 `f999.png` 一类备用姿势也会接受检查。`frame_count` 统计不同路径，`sequence_count` 统计清单中的播放位置。

## 3 · 文件限制与质量检查

- 清单最多 1 MiB，单张图片最多 20 MiB。仅支持与画布同尺寸的单帧 RGBA PNG，必须有全透明像素和足够可见的主体。调色板图、纯 RGB 和多帧 APNG 不符合要求。
- 路径以 `/` 分隔，最长 240 字符，拒绝绝对路径、反斜杠、冒号、空段、点段、尾随点或空格、保留设备名。只使用普通文件，避免软链接、硬链接和目录联接。
- `W × H × 不同帧数` 不得超过 67,108,864。播放位置加检查到的备用姿势合计最多 2000。每组少于两个不同播放路径，或主体贴住顶、左、右边缘时会有警告。
- 放大检查透明轮廓，再在 100% 和默认桌面尺寸检查纯白、深色和棋盘背景。观察发梢的白边、绿边，眼距漂移，脚底滑动以及切换姿势时的大小跳变。自动体检无法覆盖这些主观指标。

## 4 · 从素材制包到启用

**已有 RGBA 成品**可直接写清单并跳到校验。**绿幕精灵表**可按九个动作名各准备一张 2 × 2 图，四格顺序为左上、右上、左下、右下。支持 PNG、JPG、JPEG、WebP。每边至少 64px，总面积至多 2000 万像素，四边要留出可采样的绿色背景。大面积绿色前景适合手工抠图。

```powershell
python -B -X utf8 -m tools.process_sprites art_raw/sheets out/assets --size 320 --skin-id moon_cat --name MoonCat --author Artist
```

[制包工具](../tools/process_sprites.py) 要求目标尚不存在。生成 `out/assets/skins/moon_cat`，内有清单、帧、`contact_sheet.png` 与 `metrics.json`。请按实际情况指定 `--author`、`--license`，默认授权为保留所有权利。省略 `--skin-id` 可处理部分动作，但不会生成完整包。

工具默认画布为 256，`--size 320` 时自动脚底为 `round(320 × 0.87) = 278`，默认缩放为 `112 / 320 = 0.35`。若要采用星米的 286 基线，需要同时重新对齐对应帧。查看 `halo_pixels`、`semi_ratio`、`frame_difference` 和 `static_pairs` 后再导入。

```powershell
python -B -X utf8 -m nekogravity.cli skin-check skins/starlight-mochi
python -B -X utf8 -m nekogravity.cli skin-check out/assets/skins/moon_cat
python -B -X utf8 -m nekogravity.cli skin-import out/assets/skins/moon_cat
```

1. `skin-check` 只读，旧名 `validate-skin` 仍可用。检查 JSON 中的 `errors`、`warnings` 与 `metrics`。有错误则退出码非零，警告需要人工检查。
2. `skin-import` 经本机服务校验，仅复制清单和通过检查的帧，在暂存目录复检并比对清单，再重命名到数据目录下的 `skins/`。成功返回 `imported=true`，不会自动切换。同名 ID 会被拒绝。
3. 图形入口是「猫窝 → 外观 → 皮肤体检」，填入本地包目录后可选「校验」或「校验并导入」。在「动作画廊」点「启用」后确认桌宠同步更新。要恢复外观，重新启用星米即可。
