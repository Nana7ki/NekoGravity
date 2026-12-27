"""Deterministic fixed-step animation and motion. One tick is 1/60 s."""
import math
from dataclasses import dataclass
from typing import Literal

from ..config import IDLE_COOLDOWN
from .desktop_env import Ledge, Rect

STATES = ("idle", "walk", "curious", "happy", "sleep", "work", "eat", "drag",
          "thrown", "dizzy", "peek", "run_target")
ACTIVITY = {"working": "work", "thinking": "curious", "waiting": "idle", "sleeping": "sleep",
            "idle": "idle"}
HZ = 60
IMPACT_SPEED = 680


@dataclass(frozen=True)
class Frame:
    state: str
    animation: str
    index: int
    flip: bool
    scale_x: float
    scale_y: float
    shadow_alpha: float
    footstep: bool
    x: float
    y: float
    facing: Literal["left", "right"]


class PetPhysics:
    """Coordinates use the foot center. Bounds already account for the pet's insets."""
    def __init__(self, bounds: Rect, *, locked: bool = False, frames: dict[str, int] | None = None) -> None:
        self.bounds, self.locked = bounds, locked
        self.x, self.y = (bounds.left + bounds.right)/2, float(bounds.bottom)
        self.vx = self.vy = 0.0
        self.state, self.facing = "idle", "right"
        self.age, self.clock = 0, 0
        self.target: float | None = None
        self.activity = "idle"
        self._external, self._explicit = False, False
        self.frames = dict(frames or {})
        self.rates = {}
        self.allow_peek = True
        self.bounce = False
        self._impact = self._bounced = False
        if any(type(v) is not int or v < 1 for v in self.frames.values()):
            raise ValueError("invalid animation lengths")

    def _enter(self, state: str, explicit: bool = False) -> None:
        if state != self.state:
            self.age = 0
        self.state, self._explicit = state, explicit

    def command(self, state: str, *, facing: str | None = None) -> None:
        """Request a visible action without fabricating a throw or collision."""
        if state not in STATES or state in ("dizzy", "thrown", "run_target"):
            raise ValueError("state needs a physical transition")
        if facing is not None:
            if facing not in ("left", "right"):
                raise ValueError("invalid facing")
            self.facing = facing
        self._enter(state, True)

    def run_to(self, x: float) -> None:
        """Set an explicit horizontal target, including when autonomous walking is locked."""
        if not math.isfinite(x):
            raise ValueError("invalid target")
        self.target = min(self.bounds.right, max(self.bounds.left, x))
        self.facing = "left" if self.target < self.x else "right"
        self._enter("run_target", True)

    def drag_to(self, x: float, y: float) -> None:
        """Clamp the pointer-controlled foot center and suspend activity changes."""
        if not math.isfinite(x) or not math.isfinite(y):
            raise ValueError("invalid position")
        self.x, self.y = self.bounds.clamp(x, y, 0, 0)
        self._enter("drag", True)

    def release(self, vx: float = 0, vy: float = 0) -> None:
        """Begin a ballistic fall using the measured release velocity in pixels per second."""
        if self.state != "drag" or not all(map(math.isfinite, (vx, vy))):
            raise ValueError("release requires a drag and finite velocity")
        self.vx, self.vy = vx, vy
        self._external = math.hypot(vx, vy) > 0
        self._impact = self._bounced = False
        self._enter("thrown")

    def _fall(self, ledges: tuple[Ledge, ...]) -> None:
        b = self.bounds
        self.vy += 1800 / HZ
        self.x += self.vx / HZ
        if self.x < b.left or self.x > b.right:
            self.x, self.vx = max(b.left, min(self.x, b.right)), -self.vx * .32
        floor = min((l.y for l in ledges if l.left <= self.x <= l.right and self.y <= l.y <= b.bottom),
                    default=b.bottom)
        self.y += self.vy / HZ
        if self.y < b.top:
            self.y, self.vy = b.top, 0
        if self.y >= floor and self.vy >= 0:
            impact = math.hypot(self.vx, self.vy)
            self._impact |= self._external and impact > IMPACT_SPEED
            if self.bounce and not self._bounced and self.vy > 320:
                self._bounced = True
                self.y, self.vx, self.vy = floor, self.vx*.42, -min(330, self.vy*.28)
                return
            self.y, self.vx, self.vy = floor, 0, 0
            self._enter("dizzy" if self._impact else "idle")
            self._impact = False
            self._external = False

    def tick(self, activity: str | None = None, ledges: tuple[Ledge, ...] = ()) -> Frame:
        """Take one physics step. The displayed gait phase determines the displacement."""
        if activity is not None:
            if activity not in ACTIVITY:
                raise ValueError("unknown AGY activity")
            if activity != self.activity:
                self.activity = activity
                if self.state in ("idle", "work", "sleep", "curious", "walk") and not self._explicit:
                    self._enter(ACTIVITY[activity])
        if self.state not in ("drag", "thrown") and self.y < self.bounds.bottom and not any(
                l.left <= self.x <= l.right and self.y == l.y for l in ledges):
            self._external = False
            self.vx = self.vy = 0
            self._enter("thrown")
        if self.state == "thrown":
            self._fall(ledges)
        elif self.state in ("happy", "eat", "dizzy", "peek") and self.age >= {
                "happy": 72, "eat": 108, "dizzy": 90, "peek": 120}[self.state]:
            if self.state == "peek":
                self.facing = "left" if self.facing == "right" else "right"
            self._enter(ACTIVITY[self.activity])
        elif self.state == "walk" and self.locked and not self._explicit:
            self._enter("idle")
        elif self.state == "idle" and not self._explicit:
            if self.activity not in ("waiting", "idle"):
                self._enter(ACTIVITY[self.activity])
            elif not self.locked and self.age >= IDLE_COOLDOWN:
                self._enter("walk")
        if self.state == "run_target" and self.target == self.x:
            self._enter(ACTIVITY[self.activity])
        if self.state in ("walk", "run_target", "idle") and (
                (self.x <= self.bounds.left and self.facing == "left")
                or (self.x >= self.bounds.right and self.facing == "right")):
            if self.allow_peek and not self.locked:
                self._enter("peek")
            else:
                self.facing = "right" if self.facing == "left" else "left"
        animation = {"run_target": "walk", "thrown": "drag", "dizzy": "curious"}.get(self.state, self.state)
        if self.state in self.frames:
            animation = self.state
        speed = {"walk": 6, "run_target": 3, "sleep": 24, "idle": 14}.get(self.state, 8)
        count = self.frames.get(animation, 4)
        rate = self.rates.get(animation, HZ/speed)
        elapsed = int(self.age*rate/HZ)
        index = min(count-1, elapsed) if animation == "eat" else elapsed % count
        step = False
        if self.state in ("walk", "run_target"):
            phase = (index * 4) // count if count >= 4 else index % 2
            if phase in (1, 3):
                amount = 4.0 if self.state == "run_target" else 2.0
                if self.state == "run_target":
                    amount = min(amount, abs(self.target-self.x))
                before = self.x
                self.x = min(self.bounds.right, max(self.bounds.left, self.x + (
                    amount if self.facing == "right" else -amount)))
                step = int((self.age-1)*rate/HZ) != elapsed and self.x != before
        breath = .008 * math.sin(math.tau * self.clock / (200 if self.state == "sleep" else 126))
        stretch = .012 if self.state in ("drag", "thrown") else breath
        result = Frame(self.state, animation, index, self.facing == "left", 1 - stretch/2,
                       1 + stretch, .12 if self.state in ("drag", "thrown") else .28,
                       step, self.x, self.y, self.facing)
        self.age += 1
        self.clock += 1
        return result

