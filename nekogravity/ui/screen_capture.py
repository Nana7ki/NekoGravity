"""User-triggered, foreground window measurements. No pixel data leaves this call."""
import os

from PySide6.QtCore import Qt
from PySide6.QtGui import QGuiApplication


def capture_metadata(*, enabled=False, requested=False, hwnd=0):
    if enabled is not True or requested is not True:
        raise PermissionError("未授权屏幕感知")
    if os.name != "nt" or QGuiApplication.platformName() != "windows":
        raise RuntimeError("需要可见的 Windows 窗口")
    import ctypes
    from ctypes import wintypes as w
    u = ctypes.WinDLL("user32", use_last_error=True)
    u.GetForegroundWindow.restype = w.HWND
    u.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.POINTER(w.DWORD)]
    u.IsIconic.argtypes = u.IsWindowVisible.argtypes = [w.HWND]
    active = u.GetForegroundWindow()
    owner = w.DWORD()
    u.GetWindowThreadProcessId(active, ctypes.byref(owner))
    if owner.value != os.getpid():
        hwnd = active
    if not hwnd or not u.IsWindowVisible(hwnd) or u.IsIconic(hwnd):
        raise RuntimeError("请先选择要查看的窗口")
    u.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
    if owner.value in (0, os.getpid()):
        raise RuntimeError("请先选择要查看的窗口")
    shot = QGuiApplication.primaryScreen().grabWindow(int(hwnd))
    if shot.isNull():
        raise RuntimeError("该窗口不允许截取")
    sample = shot.toImage().scaled(1, 1, Qt.IgnoreAspectRatio, Qt.SmoothTransformation).pixelColor(0, 0)
    return dict(width=shot.width(), height=shot.height(),
                brightness=round(.2126*sample.red()+.7152*sample.green()+.0722*sample.blue()))


def foreground():
    if QGuiApplication.platformName() != "windows":
        return 0
    import ctypes
    user = ctypes.WinDLL("user32")
    user.GetForegroundWindow.restype = ctypes.c_void_p
    return user.GetForegroundWindow() or 0
