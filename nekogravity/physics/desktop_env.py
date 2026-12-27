"""Desktop geometry in physical pixels. Logical coordinates retain each monitor origin."""
import ctypes
import math
import os
from dataclasses import dataclass
from typing import Callable


@dataclass(frozen=True)
class Rect:
    left: int
    top: int
    right: int
    bottom: int

    def __post_init__(self) -> None:
        if self.right <= self.left or self.bottom <= self.top:
            raise ValueError("empty rectangle")

    def clamp(self, x: float, y: float, width: int = 1, height: int = 1) -> tuple[float, float]:
        """Constrain the top-left corner of a box to this rectangle."""
        return max(self.left, min(x, self.right-width)), max(self.top, min(y, self.bottom-height))


@dataclass(frozen=True)
class Monitor:
    name: str
    bounds: Rect
    work: Rect
    dpi: int = 96

    def __post_init__(self) -> None:
        b, w = self.bounds, self.work
        if (self.dpi <= 0 or w.left < b.left or w.top < b.top
                or w.right > b.right or w.bottom > b.bottom):
            raise ValueError("invalid monitor geometry")

    def physical_to_logical(self, x: float, y: float) -> tuple[float, float]:
        """Convert physical pixels to monitor-relative 96 DPI units without rounding."""
        b = self.bounds
        return b.left + (x-b.left)*96/self.dpi, b.top + (y-b.top)*96/self.dpi

    def logical_to_physical(self, x: float, y: float) -> tuple[float, float]:
        """Invert this monitor's logical mapping, retaining subpixel precision."""
        b = self.bounds
        return b.left + (x-b.left)*self.dpi/96, b.top + (y-b.top)*self.dpi/96


@dataclass(frozen=True)
class Ledge:
    left: int
    right: int
    y: int
    hwnd: int = 0


class DesktopEnv:
    def __init__(self, probe: Callable[[], tuple[list[Monitor], list[Ledge]]] | None = None) -> None:
        self.probe = probe or probe_windows
        self.refresh()

    def refresh(self) -> None:
        """Replace both geometry snapshots only after the probe returns usable monitors."""
        monitors, ledges = self.probe()
        if not monitors:
            raise RuntimeError("no usable monitor")
        self.monitors, self.ledges = tuple(monitors), tuple(ledges)

    def clamp(self, x: float, y: float, width: int, height: int) -> tuple[float, float]:
        """Nearest feasible top-left position, including negative desktop coordinates."""
        if min(width, height) <= 0 or not all(map(math.isfinite, (x, y))):
            raise ValueError("invalid pet geometry")
        fitting = [m for m in self.monitors if m.work.right-m.work.left >= width
                   and m.work.bottom-m.work.top >= height]
        positions = [m.work.clamp(x, y, width, height) for m in fitting or self.monitors]
        return min(positions, key=lambda pos: math.dist(pos, (x, y)))

    def hotplug(self, x: float, y: float, width: int, height: int) -> tuple[float, float]:
        """Re-enumerate displays and move an off-screen box to the closest work area."""
        self.refresh()
        return self.clamp(x, y, width, height)


def probe_windows() -> tuple[list[Monitor], list[Ledge]]:
    """Take a per-monitor-aware snapshot without changing process DPI policy or reading titles."""
    if os.name != "nt":
        raise OSError("Win32 desktop required")
    from ctypes import wintypes as w

    user = ctypes.WinDLL("user32", use_last_error=True)
    shcore = ctypes.WinDLL("shcore")
    dwm = ctypes.WinDLL("dwmapi")
    byref = ctypes.byref
    handle = ctypes.c_void_p
    rectptr = ctypes.POINTER(w.RECT)
    monitor_fn = ctypes.WINFUNCTYPE(w.BOOL, handle, handle, rectptr, w.LPARAM)
    window_fn = ctypes.WINFUNCTYPE(w.BOOL, handle, w.LPARAM)

    class Info(ctypes.Structure):
        _fields_ = [("cbSize", w.DWORD), ("rcMonitor", w.RECT), ("rcWork", w.RECT),
                    ("dwFlags", w.DWORD), ("device", w.WCHAR * 32)]

    user.SetThreadDpiAwarenessContext.argtypes = [handle]
    user.SetThreadDpiAwarenessContext.restype = handle
    user.EnumDisplayMonitors.argtypes = [handle, rectptr, monitor_fn, w.LPARAM]
    user.GetMonitorInfoW.argtypes = [handle, ctypes.POINTER(Info)]
    user.EnumWindows.argtypes = [window_fn, w.LPARAM]
    user.IsWindowVisible.argtypes = user.IsIconic.argtypes = [handle]
    user.GetWindowRect.argtypes = [handle, rectptr]
    user.GetWindowThreadProcessId.argtypes = [handle, ctypes.POINTER(w.DWORD)]
    shcore.GetDpiForMonitor.argtypes = [handle, ctypes.c_int, ctypes.POINTER(w.UINT), ctypes.POINTER(w.UINT)]
    dwm.DwmGetWindowAttribute.argtypes = [handle, w.DWORD, handle, w.DWORD]
    monitors, ledges, errors, covered = [], [], [], []
    primary = w.RECT()

    def rect(r: w.RECT) -> Rect:
        return Rect(r.left, r.top, r.right, r.bottom)

    @monitor_fn
    def monitor(h: int, dc: int, region: object, param: int) -> bool:
        info, dx, dy = Info(), w.UINT(), w.UINT()
        info.cbSize = ctypes.sizeof(info)
        try:
            if not user.GetMonitorInfoW(h, byref(info)):
                raise OSError("GetMonitorInfoW failed")
            if shcore.GetDpiForMonitor(h, 0, byref(dx), byref(dy)) != 0:
                raise OSError("GetDpiForMonitor failed")
            work = primary if info.dwFlags & 1 and primary.right > primary.left else info.rcWork
            monitors.append(Monitor(info.device, rect(info.rcMonitor), rect(work), dx.value))
        except (ValueError, OSError) as exc:
            errors.append(exc)
            return False
        return True

    @window_fn
    def window(hwnd: int, param: int) -> bool:
        if not user.IsWindowVisible(hwnd) or user.IsIconic(hwnd):
            return True
        pid = w.DWORD()
        user.GetWindowThreadProcessId(hwnd, byref(pid))
        if pid.value == os.getpid():
            return True
        cloaked = w.DWORD()
        if not dwm.DwmGetWindowAttribute(hwnd, 14, byref(cloaked), 4) and cloaked.value:
            return True
        r = w.RECT()
        if dwm.DwmGetWindowAttribute(hwnd, 9, byref(r), ctypes.sizeof(r)) and not user.GetWindowRect(hwnd, byref(r)):
            return True
        if r.bottom <= r.top or r.right <= r.left:
            return True
        for m in monitors:
            work = m.work
            if not work.top < r.top < work.bottom:
                continue
            spans = [(max(r.left, work.left), min(r.right, work.right))]
            for front in covered:
                if front.top <= r.top < front.bottom:
                    spans = [piece for a, b in spans for piece in
                             ((a, min(b, front.left)), (max(a, front.right), b)) if piece[1] > piece[0]]
            ledges.extend(Ledge(a, b, r.top, hwnd) for a, b in spans if b-a >= 48)
        covered.append(rect(r))
        return True

    old = user.SetThreadDpiAwarenessContext(handle(-4))
    if not old:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        user.SystemParametersInfoW(0x30, 0, byref(primary), 0)
        if not user.EnumDisplayMonitors(None, None, monitor, 0):
            if errors:
                raise errors[0]
            raise ctypes.WinError(ctypes.get_last_error())
        if not user.EnumWindows(window, 0):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        user.SetThreadDpiAwarenessContext(old)
    return monitors, ledges

