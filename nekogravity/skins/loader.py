"""Read-only skin intake and alpha geometry diagnostics."""
from pathlib import Path
import re

from PIL import Image, UnidentifiedImageError
from pydantic import ValidationError

from ..common import strict_json
from .schema import Skin


def pose_paths(root, skin):
    """Include numbered alternates beside their declared animation, never arbitrary files."""
    listed = {f for a in skin.animations.values() for f in a.frames}
    for action, anim in skin.animations.items():
        extras = set()
        for parent in {Path(f).parent for f in anim.frames}:
            directory = root / parent
            if directory.name == action and directory.resolve() == directory and directory.is_dir():
                extras.update(f.relative_to(root).as_posix() for f in directory.glob("f*.png")
                              if re.fullmatch(r"f[0-9]{1,3}\.png",f.name))
        yield action, anim.frames + sorted(extras-listed)


def validate_skin_dir(path: Path | str) -> dict:
    """Inspect a manifest and all frames, returning errors, warnings and alpha geometry."""
    root = Path(path).resolve()
    errors, warnings, metrics = [], [], {}
    result = dict(errors=errors, warnings=warnings, metrics=metrics)
    try:
        manifest = root / "skin.json"
        if manifest.resolve() != manifest or manifest.stat().st_nlink != 1 or manifest.stat().st_size > 1_048_576:
            raise ValueError
        skin = Skin.model_validate(strict_json(manifest.read_bytes()))
    except ValidationError as exc:
        errors.extend(f"{'.'.join(map(str, e['loc']))}: {e['msg']}" for e in exc.errors(include_input=False))
        return result
    except (OSError, ValueError, RecursionError):
        errors.append("invalid or missing skin.json")
        return result
    w, h = skin.canvas_size
    poses = dict(pose_paths(root, skin))
    unique = {f for frames in poses.values() for f in frames}
    result["frame_count"] = len(unique)
    result["sequence_count"] = sum(len(a.frames) for a in skin.animations.values())
    if w*h*len(unique) > 64*1024*1024 or sum(map(len,poses.values())) > 2000:
        errors.append("skin exceeds pixel or frame budget")
        return result
    for action, frames in poses.items():
        if len(set(skin.animations[action].frames)) < 2:
            warnings.append(f"{action}: no distinct frame paths")
        tops, lifts = [], []
        for i, name in enumerate(frames):
            label = f"{action}[{i}]"
            try:
                target = root / name
                if (target.resolve(strict=True) != target or not target.is_file()
                        or target.stat().st_nlink != 1 or target.stat().st_size > 20*1024*1024):
                    raise ValueError
                with Image.open(target, formats=["PNG"]) as frame:
                    if frame.mode != "RGBA" or frame.size != (w, h) or getattr(frame, "n_frames", 1) != 1:
                        errors.append(label + ": requires a single RGBA frame at canvas size")
                        continue
                    alpha = frame.getchannel("A")
                    bbox = alpha.point(lambda a: 255 if a >= 96 else 0).getbbox()
                    if not bbox or alpha.getextrema()[0] != 0:
                        errors.append(label + ": empty or opaque canvas")
                        continue
                    floor = bbox[3]-1
                    lift = skin.anchor_feet[1]-floor
                    top = alpha.getbbox()[1] if action == "drag" else bbox[1]
                    metrics[label] = dict(path=name, bbox=list(bbox), feet_y=floor, top_y=top, lift=lift)
                    if action == "peek":
                        # Paws may hang over the anchor with padding below them.
                        if floor < max(skin.anchor_feet[1]-2, h-1-round(h*.08)):
                            errors.append(label + ": peek paws above lower ledge")
                    elif action == "drag":
                        tops.append(top)
                        if top > h*.25:
                            errors.append(label + ": suspension anchor too low")
                    elif action in ("walk", "happy"):
                        lifts.append(lift)
                        if not -3 <= lift <= h*.40:
                            errors.append(label + ": bounce outside safe range")
                    elif action not in ("thrown", "dizzy", "run_target") and abs(lift) > max(2, h*.015):
                        errors.append(label + ": inconsistent foot baseline")
                    if bbox[0] == 0 or bbox[2] == w or bbox[1] == 0:
                        warnings.append(label + ": possible cropping")
            except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError, SyntaxError):
                errors.append(label + ": unsafe, missing or unreadable PNG")
        if lifts and min(lifts) > max(3, h*.015):
            errors.append(action + ": no grounded frame")
        if tops and max(tops)-min(tops) > max(3, h*.025):
            errors.append("drag: inconsistent suspension height")
    return result

