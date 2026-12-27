"""Slice 2×2 green-screen sheets, align motion and build auditable RGBA skin packs."""
import argparse
import os
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps
from scipy import ndimage as ndi

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from nekogravity.common import checked_id, dumps
from nekogravity.skins.loader import validate_skin_dir
from nekogravity.skins.schema import REQUIRED, Skin


@dataclass
class Cut:
    image: Image.Image
    bottom: int
    center: float


def _smooth(x: np.ndarray, low: float, high: float) -> np.ndarray:
    t = np.clip((x-low)/(high-low), 0, 1)
    return t*t*(3-2*t)


def sample_background(rgb: np.ndarray) -> np.ndarray:
    """Robust chroma estimate from all four borders, including non-pure JPEG greens."""
    n = max(2, min(rgb.shape[:2])//48)
    pixels = np.concatenate([edge.reshape(-1, 3) for edge in
                             (rgb[:n], rgb[-n:], rgb[:, :n], rgb[:, -n:])])
    green = pixels[:, 1] - np.maximum(pixels[:, 0], pixels[:, 2])
    candidates = pixels[green > 60]
    if len(candidates) < len(pixels)*.20:
        raise ValueError("no reliable green border")
    return np.median(candidates, axis=0)


def key_green(rgb: np.ndarray, bg: np.ndarray) -> np.ndarray:
    """Continuous matte, foreground unmixing and edge-local spill suppression."""
    rgb = rgb.astype(np.float32, copy=False)
    r, g, b = np.moveaxis(rgb, 2, 0)
    excess = g-np.maximum(r, b)
    bg_excess = bg[1]-max(bg[0], bg[2])
    distance = np.linalg.norm(rgb-bg, axis=2)
    chroma = np.clip((excess+5)/(bg_excess+5), 0, 1)
    near = 1-_smooth(distance, 5, 56)
    alpha = (1-np.maximum(chroma, near*.94)) * _smooth(distance, 6, 22)
    alpha *= _smooth(alpha, .015, .16)
    alpha = np.where(excess < 0, 1, alpha)
    # Remove the measured backdrop contribution before resizing premultiplied pixels.
    a = alpha[..., None]
    fg = np.clip((rgb-(1-a)*bg) / np.maximum(.075, a), 0, 255)
    edge = ndi.maximum_filter(1-alpha, size=9)
    spill = np.maximum(0, fg[..., 1]-np.maximum(fg[..., 0], fg[..., 2]))
    fg[..., 1] -= spill*np.maximum(_smooth(edge, .015, .38), _smooth(excess, 8, 50))
    fg[alpha < .004] = 0
    return np.rint(np.dstack((fg, alpha*255))).astype(np.uint8)


def valley(projection: np.ndarray) -> int:
    """Choose a low-occupancy split near the nominal center of a projection."""
    length = len(projection)
    axis = np.arange(length)
    score = ndi.gaussian_filter1d(projection.astype(float), max(1., length/300))
    score += (abs(axis-length/2)/length)**2 * max(1, score.max()) * .12
    score[abs(axis-length/2) > length*.19] = np.inf
    return int(score.argmin())


def _cut(data: np.ndarray, origin_y: int) -> Cut:
    data = data.copy()
    alpha = data[:, :, 3]
    labels, count = ndi.label(alpha > 80, structure=np.ones((3, 3)))
    if not count:
        raise ValueError("empty quadrant")
    masses = np.bincount(labels.ravel())
    masses[0] = 0
    main = labels == masses.argmax()
    near = ndi.distance_transform_edt(~main) <= max(4, min(alpha.shape)*.055)
    chosen = (masses >= max(9, masses.max()*.04))
    close = np.unique(labels[near])
    chosen[close] |= masses[close] >= max(3, masses.max()*.0005)
    chosen[0] = False
    keep = ndi.binary_dilation(chosen[labels], iterations=3)
    data[~keep] = 0
    visible = alpha >= 96
    y, x = np.where(visible)
    if len(x) < 32:
        raise ValueError("insufficient subject area")
    top, bottom = y.min(), y.max()
    left, right = max(0, x.min()-2), min(data.shape[1], x.max()+3)
    band = x[y <= top+(bottom-top)*.30]
    center = (np.quantile(band, .05)+np.quantile(band, .95))/2-left
    cropped = Image.fromarray(data[max(0, top-2):bottom+3, left:right])
    return Cut(cropped, int(bottom+origin_y), float(center))


def slice_sheet(path: Path) -> tuple[list[Cut], dict]:
    """Key one sheet and split its four quadrants in reading order."""
    with Image.open(path) as file:
        if file.width*file.height > 20_000_000 or min(file.size) < 64:
            raise ValueError("sheet size outside safe range")
        rgb = np.asarray(ImageOps.exif_transpose(file).convert("RGB"), dtype=np.float32)
    bg = sample_background(rgb)
    data = key_green(rgb, bg)
    h, w = data.shape[:2]
    mask = data[..., 3] / 255
    x, y = valley(mask.sum(axis=0)), valley(mask.sum(axis=1))
    cuts = [_cut(data[top:end, left:right], top-row*(h//2))
            for row, (top, end) in enumerate(((0, y), (y, h)))
            for left, right in ((0, x), (x, w))]
    return cuts, dict(background=bg.tolist(), split=[x, y])


def align(cuts: list[Cut], action: str, size: int, feet: int) -> list[Image.Image]:
    """Use a single scale per motion cycle, preserving vertical take-off distances."""
    padding = max(4, round(.055*size))
    ground = max(c.bottom for c in cuts)
    lifts = [ground-c.bottom if action in ("happy", "walk") else 0 for c in cuts]
    if action == "drag":
        widths = [2*max(c.center, c.image.width-c.center) for c in cuts]
    else:
        widths = [c.image.width for c in cuts]
    available = size-2*padding if action in ("peek", "drag") else feet-padding
    scale = min((size-2*padding)/max(widths),
                available/max(c.image.height+lift for c, lift in zip(cuts, lifts)))
    frames = []
    for cut, lift in zip(cuts, lifts):
        im = cut.image.resize(tuple(max(1, round(n*scale)) for n in cut.image.size), Image.Resampling.LANCZOS)
        bbox = im.getchannel("A").point(lambda a: 255 if a >= 96 else 0).getbbox()
        if bbox is None:
            raise ValueError("lost subject")
        x = (size-im.width)//2
        y = feet-round(lift*scale)-(bbox[3]-1)
        if action == "drag":
            x, y = round(size/2-cut.center*scale), padding-bbox[1]
        elif action == "peek":
            y = size-bbox[3]
        if x < 0 or y < 0 or x+im.width > size:
            raise ValueError("subject would be clipped")
        frame = Image.new("RGBA", (size, size))
        frame.alpha_composite(im, (x, y))
        frames.append(frame)
    return frames


def measure(frame: Image.Image, previous: Image.Image) -> dict:
    """Measure visible bounds, green excess, soft edges and premultiplied frame change."""
    rgba = np.asarray(frame).astype(np.float32)
    alpha = rgba[..., 3]
    edge = (alpha > 4) & (alpha < 250)
    halo = (rgba[..., 1]-np.maximum(rgba[..., 0], rgba[..., 2]) > 16) & (alpha > 18)
    diff = np.abs(np.asarray(frame.convert("RGBa"), float)-np.asarray(previous.convert("RGBa"), float))
    bbox = frame.getchannel("A").point(lambda a: 255 if a >= 96 else 0).getbbox()
    return dict(bbox=bbox, halo_pixels=int(halo.sum()), semi_ratio=float(edge.sum()/max(1, (alpha > 4).sum())),
                frame_difference=float(diff.mean()/255))


def contact_sheet(groups: dict[str, list[Image.Image]], size: int) -> Image.Image:
    """Three background columns, each with native-size and 112px previews."""
    cell = max(size, 112)
    block = cell*4
    height = size+112+32
    out = Image.new("RGB", (block*3, height*len(groups)), "#36364A")
    draw = ImageDraw.Draw(out)
    for row, (action, frames) in enumerate(groups.items()):
        for col, color in enumerate(("#1E1E2E", "#F4F5F7", "checker")):
            x, y = col*block, row*height
            draw.text((x+8, y+8), f"{action}   {color}   100% / 112 px", fill="white")
            if col == 2:
                for a in range(0, block, 12):
                    for b in range(0, height-32, 12):
                        fill = "#B6B8C1" if (a//12 + b//12) % 2 else "#E2E3EA"
                        draw.rectangle((x+a, y+32+b, x+min(block-1, a+11), y+min(height-1, 43+b)), fill)
            else:
                draw.rectangle((x, y+32, x+block-1, y+height-1), color)
            for i, frame in enumerate(frames):
                for n, top in ((size, y+32), (112, y+32+size)):
                    tile = frame if n == size else frame.resize((n, n), Image.Resampling.LANCZOS)
                    out.paste(tile, (x+i*cell+(cell-n)//2, top), tile)
    return out


def process(source: Path, output: Path, *, skin_id: str | None = None, size: int = 256,
            author: str = "NekoGravity contributors", license_name: str = "All rights reserved",
            name: str | None = None) -> Path:
    """Publish a new directory only after all requested frames pass validation."""
    if not 64 <= size <= 1024:
        raise ValueError("canvas must be between 64 and 1024")
    dest = output / "skins" / checked_id(skin_id) if skin_id else output
    if dest.exists():
        raise FileExistsError("output exists; select a new destination")
    sheets = {}
    for file in sorted(source.iterdir()):
        if file.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp") and file.is_file():
            if file.stem in sheets or file.stem not in REQUIRED or file.is_symlink():
                raise ValueError("unknown or duplicate sheet")
            sheets[file.stem] = file
    if not sheets or (skin_id and set(sheets) != set(REQUIRED)):
        raise ValueError("provide one sheet for each requested action")
    if len(sheets)*12*size**2 > 125_000_000:
        raise ValueError("preview exceeds memory budget")
    dest.parent.mkdir(parents=True, exist_ok=True)
    feet = round(size*.87)
    with tempfile.TemporaryDirectory(dir=dest.parent) as staging:
        root = Path(staging) / "pack"
        root.mkdir()
        groups, report, animations = {}, {}, {}
        for action in REQUIRED:
            if action not in sheets:
                continue
            cuts, quality = slice_sheet(sheets[action])
            frames = align(cuts, action, size, feet)
            groups[action] = frames
            quality["frames"] = [measure(frame, frames[i-1]) for i, frame in enumerate(frames)]
            quality["static_pairs"] = [i for i, m in enumerate(quality["frames"])
                                       if m["frame_difference"] < .0005]
            report[action] = quality
            (root / action).mkdir()
            paths = []
            for i, frame in enumerate(frames):
                paths.append(f"{action}/{i:02}.png")
                frame.save(root / paths[-1])
            animations[action] = dict(frames=paths, fps={"walk": 10, "sleep": 2.5, "idle": 4}.get(action, 7.5))
        contact_sheet(groups, size).save(root / "contact_sheet.png")
        (root / "metrics.json").write_text(dumps(report), encoding="utf-8")
        if skin_id:
            card = Skin(schema_version=1, id=skin_id, name=name or skin_id, version="1.0.0", author=author,
                        license=license_name, canvas_size=[size, size], anchor_feet=[size//2, feet],
                        default_scale=112/size, animations=animations)
            (root / "skin.json").write_text(card.model_dump_json(indent=2), encoding="utf-8")
            diagnostics = validate_skin_dir(root)
            if diagnostics["errors"]:
                raise ValueError(diagnostics["errors"])
        os.rename(root, dest)
    return dest


def main() -> None:
    """Process a directory of named sheets into a new output directory."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--skin-id")
    parser.add_argument("--size", type=int, default=256)
    parser.add_argument("--name")
    parser.add_argument("--author", default="NekoGravity contributors")
    parser.add_argument("--license", dest="license_name", default="All rights reserved")
    process(**vars(parser.parse_args()))


if __name__ == "__main__":
    main()

