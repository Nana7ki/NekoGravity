"""Use the Windows font service when the offscreen QPA has no font database."""
import ctypes
import os

from PySide6.QtGui import QFont, QFontDatabase, QFontMetrics
from PySide6.QtWidgets import QApplication


def system_face(face):
    from ctypes import wintypes as w
    g = ctypes.WinDLL("gdi32")
    g.CreateCompatibleDC.argtypes = [w.HDC]
    g.CreateCompatibleDC.restype = w.HDC
    g.CreateFontW.argtypes = [ctypes.c_int]*5+[w.DWORD]*8+[w.LPCWSTR]
    g.CreateFontW.restype = w.HANDLE
    g.SelectObject.argtypes = [w.HDC, w.HANDLE]
    g.SelectObject.restype = w.HANDLE
    g.GetFontData.argtypes = [w.HDC, w.DWORD, w.DWORD, w.LPVOID, w.DWORD]
    g.GetFontData.restype = w.DWORD
    g.DeleteObject.argtypes = [w.HANDLE]
    g.DeleteDC.argtypes = [w.HDC]
    dc = g.CreateCompatibleDC(None)
    font = g.CreateFontW(-16,0,0,0,400,0,0,0,1,0,0,5,0,face)
    original = g.SelectObject(dc,font)
    try:
        for table in (int.from_bytes(b"ttcf","little"),0):
            n = g.GetFontData(dc,table,0,None,0)
            if 0 < n < 64*1024*1024:
                buf = ctypes.create_string_buffer(n)
                if g.GetFontData(dc,table,0,buf,n)==n:
                    return buf.raw
        return b""
    finally:
        g.SelectObject(dc,original)
        g.DeleteObject(font)
        g.DeleteDC(dc)


def ensure_fonts():
    if os.name=="nt" and QApplication.platformName()=="offscreen" and not QFontDatabase.families():
        for face in ("Microsoft YaHei UI","Segoe UI","Consolas","Segoe UI Symbol"):
            QFontDatabase.addApplicationFontFromData(system_face(face))
        QApplication.setFont(QFont("Microsoft YaHei UI",10))
    if not QFontMetrics(QFont("Microsoft YaHei UI")).inFont("星"):
        raise RuntimeError("CJK font unavailable")
