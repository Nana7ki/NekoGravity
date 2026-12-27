"""Curated skin catalog, explicit import and validated device settings."""
import base64
import io
import os
import shutil
import tempfile
from pathlib import Path
from typing import Literal

from PIL import Image
from pydantic import Field, field_validator

from ..common import atomic_write, checked_id, dumps, strict_json
from ..config import DEFAULT_SKIN, MODELS, ROOT
from ..redactor import check_path, redact
from ..skins.loader import validate_skin_dir
from ..skins.schema import Skin
from ..soul_engine import Strict

BUNDLED = ROOT / "skins" if (ROOT / "pyproject.toml").is_file() else Path(__file__).parents[1] / "assets"


class Settings(Strict):
    model: str = MODELS[0]
    skin: str = DEFAULT_SKIN
    scale: float = Field(default=1., ge=.5, le=2)
    opacity: float = Field(default=1., ge=.4, le=1)
    dnd: bool = False
    locked: bool = False
    roam: bool = True
    peek: bool = True
    startup_peek: bool = True
    screen_enabled: bool = False
    theme: Literal["cream", "night"] = "cream"

    @field_validator("model")
    @classmethod
    def model_allowed(cls, value):
        if value not in MODELS:
            raise ValueError("unsupported model")
        return value


def folder(root, sid):
    sid = checked_id(sid)
    for base in (BUNDLED, root / "skins"):
        candidate = base / sid
        if candidate.is_dir() and candidate.resolve() == candidate.absolute():
            return candidate
    raise KeyError("unknown skin")


def manifest(path):
    return Skin.model_validate(strict_json((path / "skin.json").read_bytes()))


def filenames(skin):
    return {f for a in skin.animations.values() for f in a.frames}


class Catalog:
    def __init__(self, root):
        self.root = root
        self.path = root / "settings.json"
        self.settings = Settings.model_validate(strict_json(self.path.read_bytes())) if self.path.exists() else Settings()
        self.skins = {}
        self.assets = {}
        self.refresh()

    def refresh(self):
        for base in (BUNDLED, self.root / "skins"):
            if not base.exists():
                continue
            for path in sorted(base.iterdir()):
                if not path.is_dir() or path.resolve() != path or not (path / "skin.json").is_file():
                    continue
                diag = validate_skin_dir(path)
                if not diag["errors"]:
                    skin = manifest(path)
                    if skin.id == path.name:
                        self.skins.setdefault(skin.id, skin)
                        self.assets.setdefault(skin.id,{v["path"] for v in diag["metrics"].values()})
        if self.settings.skin not in self.skins:
            raise RuntimeError("active skin unavailable")

    def update(self, data, *, skin=False):
        if not skin and "skin" in data:
            raise ValueError("use skin activation")
        new = Settings.model_validate(self.settings.model_dump() | data)
        if new.skin not in self.skins:
            raise KeyError("unknown skin")
        atomic_write(self.path, dumps(new.model_dump()).encode())
        self.settings = new
        return new.model_dump()

    def validate(self, body):
        path = (check_path(body["directory"], directory=True) if "directory" in body else
                folder(self.root, body.get("id", self.settings.skin)))
        diag = validate_skin_dir(path)
        diag["imported"] = False
        paths = {v["path"] for v in diag["metrics"].values()}
        if "directory" in body and (diag["errors"] or not body.get("import")):
            samples = {}
            for rel in sorted(paths)[:100]:
                with Image.open(check_path(path / rel), formats=["PNG"]) as img:
                    img.thumbnail((72,72))
                    buf = io.BytesIO()
                    img.save(buf, format="PNG")
                    samples[rel] = base64.b64encode(buf.getvalue()).decode("ascii")
            diag["previews"] = samples
        if diag["errors"]:
            return diag
        skin = manifest(path)
        diag["skin"] = skin.model_dump()
        if body.get("import") is True:
            base = self.root / "skins"
            base.mkdir(exist_ok=True)
            dest = base / skin.id
            if skin.id in self.skins or dest.exists():
                raise FileExistsError("duplicate skin")
            with tempfile.TemporaryDirectory(dir=base) as tmp:
                stage = Path(tmp) / skin.id
                stage.mkdir()
                for rel in paths | {"skin.json"}:
                    target = stage / rel
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(check_path(path / rel), target)
                if validate_skin_dir(stage)["errors"] or manifest(stage) != skin:
                    raise ValueError("import source changed")
                os.rename(stage, dest)
            self.skins[skin.id] = skin
            self.assets[skin.id] = paths
            diag["imported"] = True
        return diag

    def asset(self, parts):
        sid, *rest = parts
        name = "/".join(rest)
        if sid not in self.skins or name not in self.assets[sid]:
            raise KeyError("unknown frame")
        path = folder(self.root, sid) / name
        if path.resolve() != path or path.stat().st_nlink != 1:
            raise PermissionError
        return path.read_bytes()
