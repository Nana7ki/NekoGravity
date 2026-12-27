"""AGY child only. No diagnostics, credential arguments, storage or redirects."""
import ctypes
import os
import re
import sys
import time
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[2]))
from local_link import lookup, send


def host_process():
    """Require a live AGY ancestor, allowing a short shell/launcher chain."""
    if os.name != "nt":
        return False
    from ctypes import wintypes as w
    class Entry(ctypes.Structure):
        _fields_ = [("size",w.DWORD),("usage",w.DWORD),("pid",w.DWORD),("heap",ctypes.c_size_t),
                    ("module",w.DWORD),("threads",w.DWORD),("parent",w.DWORD),("priority",w.LONG),
                    ("flags",w.DWORD),("exe",w.WCHAR*260)]
    k = ctypes.WinDLL("kernel32")
    k.CreateToolhelp32Snapshot.restype = w.HANDLE
    k.Process32FirstW.argtypes = k.Process32NextW.argtypes = [w.HANDLE,ctypes.POINTER(Entry)]
    k.CloseHandle.argtypes = [w.HANDLE]
    handle = k.CreateToolhelp32Snapshot(2,0)
    if handle == w.HANDLE(-1).value:
        return False
    try:
        entry = Entry()
        entry.size = ctypes.sizeof(entry)
        parents = {}
        ok = k.Process32FirstW(handle,ctypes.byref(entry))
        while ok:
            parents[entry.pid] = (entry.parent,entry.exe.lower())
            ok = k.Process32NextW(handle,ctypes.byref(entry))
        pid = os.getppid()
        for _ in range(5):
            pid,exe = parents.get(pid,(0,""))
            if exe in ("antigravity.exe","agy.exe","language_server.exe","language_server_windows_x64.exe"):
                return True
            if exe not in ("cmd.exe","powershell.exe","pwsh.exe","node.exe","python.exe","py.exe"):
                break
        return False
    finally:
        k.CloseHandle(handle)


def main():
    if not host_process():
        return
    address = os.environ.pop("ANTIGRAVITY_LS_ADDRESS","")
    token = os.environ.pop("ANTIGRAVITY_CSRF_TOKEN","")
    if not (re.fullmatch(r"(?:https?://)?(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}",address)
            and re.fullmatch(r"[!-~]{1,4096}",token)):
        return
    last = None
    while host_process():
        try:
            pid,port,key = lookup("sidecar")
            route = "register" if last != (pid,port,key) else "heartbeat"
            send(port,"/api/sidecar/"+route,dict(address=address,token=token,pid=os.getpid()),
                 key=key,role="sidecar",timeout=2)
            last = pid,port,key
        except Exception:
            last = None
        time.sleep(25)


if __name__=="__main__":
    try:
        main()
    except Exception:
        pass
