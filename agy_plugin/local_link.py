"""Windows session-local, pagefile-backed rendezvous. No credential files."""
import hashlib
import hmac
import json
import mmap
import os
import struct
import time


def name(role):
    namespace = os.getenv("NEKOGRAVITY_DATA_DIR")
    scope = os.path.realpath(namespace).casefold() if namespace else "default"
    account = os.getenv("USERDOMAIN", "") + "\\" + os.getenv("USERNAME", "")
    key = hashlib.sha256((account + "|" + scope).encode()).hexdigest()
    return "Local\\NekoGravity-" + role + "-" + key


def publish(role, port, key):
    if os.name != "nt":
        raise OSError("Windows session required")
    mapping = mmap.mmap(-1, 64, tagname=name(role))
    mapping[:] = struct.pack("<II56s", os.getpid(), port, key.encode())
    return mapping


def lookup(role):
    import ctypes
    from ctypes import wintypes as w
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenFileMappingW.argtypes = [w.DWORD, w.BOOL, w.LPCWSTR]
    kernel.OpenFileMappingW.restype = w.HANDLE
    kernel.CloseHandle.argtypes = [w.HANDLE]
    handle = kernel.OpenFileMappingW(4, False, name(role))
    if not handle:
        raise ConnectionError("daemon unavailable")
    try:
        with mmap.mmap(-1, 64, tagname=name(role), access=mmap.ACCESS_READ) as mapping:
            pid, port, key = struct.unpack("<II56s", mapping[:])
    finally:
        kernel.CloseHandle(handle)
    if not pid or not 0 < port < 65536 or not key[0]:
        raise ConnectionError("daemon unavailable")
    return pid, port, key.rstrip(b"\0").decode("ascii")


def sign(key, path, raw, stamp):
    return hmac.new(key.encode(), stamp.encode() + b"\n" + path.encode() + b"\n" + raw,
                    hashlib.sha256).hexdigest()


def send(port, path, body=None, *, key, role="native", method=None, timeout=65):
    raw = json.dumps(body, ensure_ascii=False, allow_nan=False).encode() if body is not None else b""
    headers = {"Content-Type": "application/json", "Connection": "close"}
    if role == "native":
        headers["X-Neko-Token"] = key
    else:
        stamp = str(int(time.time())) + "." + os.urandom(16).hex()
        headers["X-Neko-Handshake"] = stamp + "." + sign(key, path, raw, stamp)
    if role == "hook":
        return _hook_request(port, path, raw, headers["X-Neko-Handshake"], timeout)
    import http.client
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request(method or ("POST" if body is not None else "GET"), path, raw, headers)
        reply = conn.getresponse()
        data = json.loads(reply.read())
        if reply.status != 200:
            raise RuntimeError(data.get("error", {}).get("message", "本地服务暂不可用"))
        return data
    finally:
        conn.close()

def _hook_request(port, path, raw, proof, timeout):
    """Bounded HTTP/1.0 for the one fixed hook endpoint. Never follow redirects."""
    import socket
    if path != "/api/hooks/event" or not 0 < port < 65536:
        raise ValueError
    head = (f"POST /api/hooks/event HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n"
            f"X-Neko-Handshake: {proof}\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(raw)}\r\nConnection: close\r\n\r\n")
    deadline = time.monotonic() + timeout
    with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        sock.connect(("127.0.0.1",port))
        sock.sendall(head.encode("ascii")+raw)
        buf = bytearray()
        while len(buf)<16384:
            left = deadline-time.monotonic()
            if left<=0:
                raise TimeoutError
            sock.settimeout(left)
            chunk=sock.recv(4096)
            if not chunk:
                break
            buf.extend(chunk)
        header,sep,data=bytes(buf).partition(b"\r\n\r\n")
        if not sep or not header.startswith(b"HTTP/1.0 200 "):
            raise ConnectionError
        return json.loads(data)
