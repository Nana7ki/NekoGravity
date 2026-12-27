"""Public skin.json v1 contract. Frame paths are POSIX relative to the manifest."""
from pathlib import PurePosixPath, PureWindowsPath
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

REQUIRED = ("idle", "walk", "happy", "curious", "sleep", "work", "eat", "drag", "peek")
Name = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_-]{0,63}$")]
Text = Annotated[str, Field(min_length=1, max_length=128)]


class Model(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False, str_strip_whitespace=True)


class Animation(Model):
    frames: list[str] = Field(min_length=1, max_length=240)
    fps: float = Field(gt=0, le=60)
    loop: bool = True

    @field_validator("frames")
    @classmethod
    def paths(cls, value: list[str]) -> list[str]:
        """Accept canonical, relative PNG names on both supported filesystem families."""
        for path in value:
            parts = path.split("/")
            if (len(path) > 240 or "\\" in path or ":" in path or "\0" in path
                    or any(p in ("", ".", "..") or p != p.rstrip(" .") or PureWindowsPath(p).is_reserved()
                           for p in parts)
                    or PurePosixPath(path).suffix.lower() != ".png"):
                raise ValueError("unsafe frame path")
        return value


class Skin(Model):
    schema_version: Literal[1]
    id: Name
    name: Text
    author: Text
    version: Annotated[str, Field(pattern=r"^[0-9]+\.[0-9]+\.[0-9]+$")]
    license: Text
    canvas_size: list[int] = Field(min_length=2, max_length=2)
    anchor_feet: list[int] = Field(min_length=2, max_length=2)
    default_scale: float = Field(gt=0, le=8)
    animations: dict[Name, Animation] = Field(max_length=40)

    @model_validator(mode="after")
    def geometry(self) -> "Skin":
        """Require the complete animation set and an in-canvas foot anchor."""
        if not set(REQUIRED).issubset(self.animations):
            raise ValueError("missing required animation")
        if any(not 32 <= n <= 2048 or not 0 <= a < n
               for n, a in zip(self.canvas_size, self.anchor_feet, strict=True)):
            raise ValueError("invalid canvas or anchor")
        return self

