"""Calibrate source PNGs and render the Flow first/last-frame production pack."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as nd

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "art_raw/gemini_v2"
PACK = ROOT / "out/flow_pack"
LANDMARKS = Path(__file__).with_name("flow_landmarks.json")
SIZE = (1080, 1920)
GREEN = (0, 255, 0)
REF_HEIGHT = 512


def weighted_median(values, weights):
    pairs = sorted((v, w) for v, w in zip(values, weights, strict=True) if w > 0)
    half = sum(w for _, w in pairs) / 2
    total = 0
    for value, weight in pairs:
        total += weight
        if total >= half:
            return value
    raise ValueError("No reliable bone measurements")


def lengths(points, bones):
    return {k: math.dist(points[a], points[b]) for k, (a, b, _) in bones.items()}


def calibrate(data):
    """Choose one skeleton in asset pixels. Only the standing reference sets height."""
    poses, bones = data["poses"], data["bones"]
    samples = {k: lengths(v["points"], bones) for k, v in poses.items()}
    p = poses["idle"]["points"]
    unit = REF_HEIGHT / (max(p["soleL"][1], p["soleR"][1]) - p["skullTop"][1])
    target = {k: v * unit for k, v in samples["idle"].items()}
    scales = {}
    for name, d in samples.items():
        weights = {k: bones[k][2] * poses[name]["confidence"][k] for k in d}
        ratios = {k: target[k] / d[k] for k in d}
        scale = weighted_median(ratios.values(), weights.values())
        residual = {k: round(scale / r - 1, 6) for k, r in ratios.items()}
        if any(abs(residual[k]) > (.075 if weights[k] >= 1.5 else .16)
               for k in weights if weights[k]):
            raise ValueError(f"{name}: conflicting bone lengths {residual}")
        scales[name] = dict(assetScale=scale, candidates=ratios, weights=weights,
                            residual=residual, lengthsPx=d)
    for key in ("head", "torso"):
        values = [s["assetScale"] * s["lengthsPx"][key] for s in scales.values()]
        if max(values) / min(values) > 1.015:
            raise ValueError(f"{key}: inconsistent scale {values}")
    return target, scales


def cutout(source, points):
    """Border flood plus enclosed paper tests. Return the full original coordinate grid."""
    a = np.asarray(source.convert("RGBA"), np.float32)
    rgb, native = a[..., :3], a[..., 3] / 255
    h, w = native.shape
    edge = np.zeros((h, w), bool)
    edge[[0, -1]] = edge[:, [0, -1]] = True
    paper = np.median(rgb[edge & (native > .95)], axis=0) if (native[edge] > .95).any() else np.full(3, 255)
    ink = np.maximum(0, (paper - rgb).max(2))
    if np.any(edge & (native > .1) & (ink > 40)):
        raise ValueError("Source foreground touches border")
    background = (ink < 17) | (native < .04)
    outside = nd.binary_propagation(edge & background, mask=background)
    labels, n = nd.label(~outside, np.ones((3, 3)))
    if not n:
        raise ValueError("No foreground")
    # Keep detached charms and wisps. Very light isolated paper texture is noise.
    counts = np.bincount(labels.ravel())
    keep = (counts >= 10) & (nd.maximum(ink, labels, np.arange(n + 1)) > 38)
    keep[0] = False
    fg = keep[labels]
    if not fg.any() or (fg & edge).any():
        raise ValueError("Empty or clipped source")
    # White highlights inside eyes, ankle ruffles, warm gold ornaments and skin.
    y, x = np.ogrid[:h, :w]
    protect = np.zeros_like(fg)
    # The central crown and face form a solid shape. White facets on the
    # forehead star are as bright as paper, including on the tilted poses.
    cx, cy = points["skullTop"]
    head = math.dist(points["skullTop"], points["chin"])
    protect |= ((x-cx-.09*head)/(.55*head))**2 + ((y-cy-.46*head)/(.48*head))**2 < 1
    for side in "LR":
        ex, ey = points["eye" + side]
        protect |= ((x - ex) / 35)**2 + ((y - ey) / 29)**2 < 1
        sx, sy = points["sole" + side]
        protect |= ((x - sx) / 46)**2 + ((y - sy + .119*h) / (.05*h))**2 < 1
    r, g, b = rgb.transpose(2, 0, 1)
    warm = (r > 200) & (g > 130) & (r - b > 17)
    protect |= nd.maximum_filter(warm, 5)
    white = fg & (native > .95) & (ink <= 7) & (np.ptp(rgb, axis=2) < 10)
    lab, _ = nd.label(white)
    holes = np.zeros_like(fg)
    for i, (yy, xx) in enumerate(nd.find_objects(lab), 1):
        if (yy.stop-yy.start)*(xx.stop-xx.start) < 30:
            continue
        box = (slice(max(0, yy.start-4), yy.stop+4), slice(max(0, xx.start-4), xx.stop+4))
        part = lab[box] == i
        if part.sum() < 30 or ink[box][part].mean() > 3.7:
            continue
        ring = nd.maximum_filter(part, 7) & ~part & fg[box]
        if not ring.any():
            continue
        # A narrow line of dark outline surrounds a paper hole. White satin has a
        # low-contrast gradient instead. Protect small glints even in dark ink.
        contrast = (ink[box][ring] > 57).mean()
        protected = protect[box][part].mean()
        if contrast > .36 and protected < .35 and (part.sum() > 100 or contrast > .58):
            holes[box] |= nd.maximum_filter(part, 3) & background[box]
    fg &= ~holes
    band = nd.maximum_filter(fg, 3) & ~nd.minimum_filter(fg, 5) & (native > .99)
    opacity = np.where(fg, native, 0)
    opacity[band] = (ink / np.maximum(nd.maximum_filter(ink, 5), 1))[band]
    opacity[opacity < .065] = 0
    rgb[band] = paper + (rgb[band]-paper) / np.maximum(opacity[band, None], .01)
    result = Image.fromarray(np.dstack((rgb, opacity*255)).clip(0, 255).astype("uint8"))
    bb = result.getbbox()
    if not bb or min(bb[0], bb[1], w-bb[2], h-bb[3]) < 1:
        raise ValueError("Clipped cutout")
    return result, dict(paper=paper.tolist(), crop=bb, holePixels=int(holes.sum()),
                        protectedWhitePixels=int((white & protect & fg).sum()))


def margins(bb, size):
    return [bb[0], bb[1], size[0]-bb[2], size[1]-bb[3]]


def place(sprite, p, scale, anchor):
    # The Flow canvas has extra vertical breathing room. The same linear transform
    # also maps the production plate into the 512 x 768 video coordinate system.
    ratio = 2
    k = scale * ratio
    ground = max(p["soleL"][1], p["soleR"][1])
    if anchor == "grip":
        x, y = p["grip"]
        dst = (540, 492)
    elif anchor == "seat":
        x, y = p["seat"]
        dst = (540, 1200)
    else:
        x, y = (p["pelvis"][0], ground)
        dst = (540, 1500)
    tx, ty = dst[0] - k*x, dst[1] - k*y
    def project(xy):
        return [round(xy[0]*k+tx, 3), round(xy[1]*k+ty, 3)]
    left, top, right, bottom = sprite.getbbox()
    bounds = project((left, top)) + project((right, bottom))
    if min(margins(bounds, SIZE)) < 48:
        raise ValueError("Insufficient motion margin. Never shrink just this pose.")
    plate = sprite.convert("RGBa").transform(
        SIZE, Image.Transform.AFFINE, (1/k, 0, -tx/k, 0, 1/k, -ty/k),
        Image.Resampling.BICUBIC).convert("RGBA")
    return plate, dict(scale=k, translation=[tx, ty], anchor=anchor, assetToFlow=ratio,
                       margins=margins(plate.getbbox(), SIZE),
                       points={key: project(pt) for key, pt in p.items()})


def composite(plate, color):
    background = Image.new("RGB", plate.size, color)
    background.paste(plate, mask=plate.getchannel("A"))
    return background


def check_points(source, name, pts):
    im = source.convert("RGB")
    draw = ImageDraw.Draw(im)
    draw.text((16, 12), name, fill="#192744", font_size=32)
    for key, (x, y) in pts.items():
        left = key.endswith("L") or key in {"skullTop", "chin", "neck", "pelvis", "seat"}
        end = (min(x-32, 160) if left else max(x+32, im.width-155))
        dy = {"chin": -14, "neck": 15, "shoulderL": 24, "grip": 21, "skullTop": -40}.get(key, 0)
        color = "#007487" if left else "#b40e4e"
        draw.line((x, y, end, y+dy), "white", 4)
        draw.line((x, y, end, y+dy), color, 2)
        draw.text((end, y+dy), key, anchor="rm" if left else "lm", fill=color,
                  stroke_width=2, stroke_fill="white", font_size=24)
        draw.ellipse((x-6, y-6, x+6, y+6), color, "white", 2)
    return im.resize((540, 960), Image.Resampling.LANCZOS)


def compare_column(name, original, plate, points):
    out = Image.new("RGB", (280, 5*400+45), "#192338")
    draw = ImageDraw.Draw(out)
    draw.text((16, 10), name, fill="white", font_size=22)
    alpha = plate.getchannel("A")
    images = [original, alpha, composite(plate, GREEN), composite(plate, "black"), composite(plate, "white")]
    for i, im in enumerate(images):
        offset = 45+400*i
        if not i:
            tile = im.convert("RGB")
            tile.thumbnail((276, 396))
            out.paste(tile, ((280-tile.width)//2, offset))
            continue
        # Identical crop and guides in every column, including drag.
        tile = im.crop((0, 190, 1080, 1730)).resize((276, 394), Image.Resampling.LANCZOS).convert("RGB")
        out.paste(tile, (2, offset))
        for y, color in [(476, "#ed4975"), (755, "#17b7e6"), (1500, "#ff962a")]:
            v = offset+round((y-190)*394/1540)
            for xx in range(0, 280, 12):
                draw.line((xx, v, xx+5, v), color, 1)
        for key in ("skullTop", "shoulderL", "shoulderR", "soleL", "soleR"):
            x, y = points[key]
            v = offset+round((y-190)*394/1540)
            u = 2+round(x*276/1080)
            draw.line((u-6, v, u+6, v), "#ed4975", 2)
    return out


def prompts(pose_names=None):
    all_actions = {
        "idle": "Breathe gently through the shoulders, blink once, and swing the tail in a smooth slow arc. Keep the supporting shoe planted and preserve the raised foot and hand poses.",
        "walk": "Walk in place facing screen right. Alternate both legs through contact, passing, lift and heel strike. Each planted shoe travels back at a steady speed. Counter-swing the arms and tail. Keep the pelvis centered with natural vertical bounce. No horizontal travel or sliding across the frame.",
        "drag": "Hang suspended by the fixed hair whorl between the ears. Keep that exact point stationary. Let both shoes dangle freely and kick alternately, with a small pendulum swing of the skirt and tail. No visible hand, rope, or ground contact.",
        "feed_open": "Lean slightly forward with bright eager eyes, open the mouth wider in cheerful anticipation, and perk both cat ears up while the tail swishes excitedly. Keep the supporting shoe planted. No food, hands, or extra props.",
        "eating": "Keep the eyes gently closed and hands on the cheeks. Chew twice with a small cheek puff, swallow and settle back into the same pose. Keep the supporting shoe planted. No food or props.",
        "spit_proud": "Puff out the chest proudly with a bright confident smile, flick the hands outward slightly, and swing the tail triumphantly while keeping both shoes planted on the same baseline. No extra props or particles.",
        "petting": "Keep both eyes happily closed and hands resting softly near the cheeks. Tilt the head gently side to side as if enjoying a headpat, twitch the cat ears softly, and sway the tail in a cozy slow arc. Keep the supporting shoe planted. No external hand.",
        "happy": "Bounce lightly in place with joyful energy, wiggle both peace-sign hands gently, blink cheerfully, and wag the tail briskly. Keep the supporting left shoe planted on the ground baseline and keep the right foot lifted behind.",
        "sit_ledge": "Remain seated upright on an invisible horizontal ledge at hip level without shifting the hips. Swing both dangling legs alternately back and forth, blink naturally, and gently sway the tail. No visible bench, floor, or chair.",
        "sleeping": "Remain seated hugging the knees with eyes gently closed. Breathe slowly with a soft rise and fall of the shoulders and chest, a tiny sleepy head nod, and a very slow lazy twitch of the tail tip. No pillow, blanket, or Zzz text.",
        "working": "Focus intently on the floating translucent hologram panel held in front of the hands. Tap fingers lightly along the panel, glance smoothly across it, blink once, and gently sway the tail. Keep the supporting shoe planted and keep the hologram consistent.",
        "annoyed": "Keep hands firmly on the hips with puffed cheeks and a slight grumpy pout. Tap one foot subtly or bob the shoulders lightly in irritation, twitch one cat ear, and lash the tail firmly side to side. Keep both shoes on the same baseline.",
        "curious_peek": "Lean the head slightly with wide curious eyes and a small surprised mouth, perk both cat ears attentively, and gently curl and wave the raised tail. Keep both shoes planted on the same baseline.",
        "dizzy": "Keep the spiral dizzy eyes and one hand near the forehead. Sway the upper body gently in a small unsteady figure-eight wobble while keeping the supporting left shoe planted and the right foot slightly lifted. No extra floating stars or rings.",
    }
    if pose_names is None or set(pose_names) <= {"idle", "walk", "drag", "feed_open", "eating", "spit_proud"}:
        lines = [
            "# NekoGravity · Google Flow 试片单", "",
            "先验 3 条，按 idle → walk → drag 的顺序。eating 留作备选。每个代码框都可单独复制。",
            "用 9:16 竖版。先检查模型、分辨率、时长与额度，记录实际选择，切换模型后重新验收。", "",
            "## A · Frames to Video", "",
            "同一动作的绿幕图同时放入首帧和尾帧，先试 4 秒。选择支持首尾帧的模型。"
            "保留原始下载文件，交给导入器找循环，不要另补一张重复帧。", "",
            "## B · Ingredients to Video", "",
            "若 A 换脸或服装漂移，另开一次生成，把同一张图作为角色参考，使用对应代码框。"
            "参考图不保证起止姿势。两种模式独立试验，不假定能同时开启。"
            "例如 Veo 3.1 Lite 的参考模式选 8 秒。"
            "[核对 Google 官方支持表](https://support.google.com/flow/answer/16352836?hl=en)。", "",
            "逐条检查异瞳、发饰、鞋底、尾尖和衣袖。画幅裁切、机位变焦、阴影、走路平移、提点漂移或接缝停顿均退回。"
            "左右按画面判断，行走统一朝右，不镜像调换异瞳。", "",
        ]
        selected = ["idle", "walk", "drag", "eating"]
    else:
        lines = [
            "# NekoGravity · M3 全动画扩张投喂单（零静态纸片方案）", "",
            "目标：补齐 10 条核心动画（+可选 `dizzy`），配合已验收的 `idle` / `walk` / `drag` 与 `manifest.aliases` 归并表，实现全部 24 动作 100% 真动画、彻底消灭静态定格。", "",
            "建议生产顺序（每批先挑最满意的 1 条导入验收）：",
            "1. **批次 1 · 吃吐文件闭环**：`feed_open`、`eating`、`spit_proud`（单次动作，入库不强制无缝循环，但首尾稳定、脚底不漂移）。",
            "2. **批次 2 · 高频陪伴交互**：`petting`（兼 `coaxed`/`shy`）、`happy`、`sit_ledge`（窗沿坐姿 `anchor=seat`）、`sleeping`（兼 `sleepy_yawn`）。",
            "3. **批次 3 · 干活与情绪兜底**：`working`（兼 `thinking`）、`annoyed`（兼 `error_sweat`/`quota_sad`）、`curious_peek`（兼 `surprised`/`edge_left_peek`）、可选 `dizzy`。", "",
            "全部使用 **9:16 竖版**；优先 **A · Frames to Video**（同图首尾帧）保证零换脸零漂移，若 A 动幅太小再改试 **B · Ingredients to Video**（8 秒）。", "",
        ]
        selected = [k for k in ("feed_open", "eating", "spit_proud", "petting", "happy",
                                "sit_ledge", "sleeping", "working", "annoyed", "curious_peek", "dizzy")
                    if k in pose_names]
    common = ("Preserve the exact anime character, violet hair, ears, gold star ornaments, pink eye on screen left, amber eye on screen right, white ankle ruffles and purple shoes. "
              "Locked portrait camera, identical body proportions and scale, full body with clear space around every tip. Flat solid chroma green #00FF00 everywhere behind the character. No floor, shadow, reflection, gradient, extra particles, text, camera motion, cut or zoom. ")
    once = {"feed_open", "eating", "spit_proud", "dizzy"}
    for key in selected:
        motion = all_actions[key]
        ending = ("Keep the action crisp and clean with a natural finish inside 3-4 seconds. No fade."
                  if key in once else
                  "Repeat the motion twice with continuous velocity through the seam. No freeze or fade.")
        lines.extend([f"## {key} · frames/{key}_gs.png", ""])
        for mode, intro in [("A", "Match both supplied keyframes exactly. "),
                            ("B", "Use the supplied character reference for identity, framing and pose. ")]:
            lines.extend([mode, "", "```text", intro + motion + " " + common + ending, "```", ""])
    if pose_names is None or set(pose_names) <= {"idle", "walk", "drag", "feed_open", "eating", "spit_proud"}:
        lines += ["## 备选单次动作", "", "feed_open_gs.png 可作张嘴起点，eating_gs.png 作咀嚼终点。"
                  "spit_proud_gs.png 可作吐回结束姿势。单次动作不要求同图首尾。文件卡片由播放器叠加。", ""]
    return "\n".join(lines)


def prepare(out=PACK, landmarks=LANDMARKS):
    out = Path(out)
    data = json.loads(Path(landmarks).read_text(encoding="utf-8"))
    target, records = calibrate(data)
    frames, qa = out / "frames", out / "qa"
    frames.mkdir(parents=True, exist_ok=True)
    qa.mkdir(parents=True, exist_ok=True)
    n = len(data["poses"])
    comparison = Image.new("RGB", (280 * n, 2090), "#192338")
    ImageDraw.Draw(comparison).text((14, 2051),
        "Rows   source / alpha / chroma / black / white      Guides   crown (pink)   shoulders (blue)   support (orange)     Solid ticks   measured landmarks",
        fill="#d2e1ed", font_size=20)
    cols = 3 if n <= 6 else 4
    rows = math.ceil(n / cols)
    check = Image.new("RGB", (540 * cols, 960 * rows), "white")
    for i, (name, spec) in enumerate(data["poses"].items()):
        path = RAW / spec["source"]
        pts = spec["points"]
        original = Image.open(path)
        if list(original.size) != spec["size"]:
            raise ValueError(f"{path.name}: changed resolution")
        sprite, stats = cutout(original, pts)
        anchor = spec.get("anchor") or ("grip" if name == "drag" else "feet")
        record = records[name]
        plate, transform = place(sprite, pts, record["assetScale"], anchor)
        file = frames / f"{name}_gs.png"
        composite(plate, GREEN).save(file)
        record.update(stats, **transform, source=path.name, sourceSize=original.size, sourcePoints=pts,
                      sha256=hashlib.sha256(path.read_bytes()).hexdigest(), facing="right",
                      frameSha256=hashlib.sha256(file.read_bytes()).hexdigest())
        check.paste(check_points(original, name, pts), (i % cols * 540, i // cols * 960))
        comparison.paste(compare_column(name, original, plate, record["points"]), (i * 280, 0))
        print(name, "scale", round(record["assetScale"], 6), "margins", record["margins"])
    check.save(out / "landmarks_check.png")
    comparison.save(qa / "prep_compare.png")
    report = dict(canvas=SIZE, refHeight=REF_HEIGHT, targetBones=target, poses=records)
    (out / "prep_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    (out / "FLOW_PROMPTS.md").write_text(prompts(list(data["poses"].keys())), encoding="utf-8")
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--landmarks", type=Path, default=LANDMARKS)
    parser.add_argument("--out", type=Path, default=PACK)
    args = parser.parse_args()
    prepare(args.out, args.landmarks)


if __name__ == "__main__":
    main()
