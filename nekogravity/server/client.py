"""Native client. Discovery is local to the signed-in Windows session."""
import os
import subprocess
import sys
import time
import webbrowser
from contextlib import contextmanager

from ..common import strict_json
from ..config import data_dir
from .link import lookup, send


def endpoint():
    pid, port, key = lookup("native")
    if strict_json((data_dir() / "runtime_state.json").read_bytes()) != {"pid": pid, "port": port}:
        raise ConnectionError("daemon identity mismatch")
    return port, key


def call(path, data=None, *, method=None, timeout=65):
    port, key = endpoint()
    return send(port, "/api/" + path, data, key=key, method=method, timeout=timeout)


def launch(command, *, owned=False):
    env = dict(os.environ)
    if command != "daemon":
        for k in ("ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN"):
            env.pop(k, None)
    argv = [sys.executable, "-B", "-X", "utf8", "-m", "nekogravity", command]
    if owned:
        argv.extend(["--owned", "--port", "0"])
    return subprocess.Popen(argv, stdin=subprocess.PIPE if owned else subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW, env=env)


def wait_for_owner(child):
    for _ in range(150):
        time.sleep(.08)
        try:
            return endpoint()
        except (OSError, ValueError):
            if child.poll() is not None and _ >= 24:
                break
    raise RuntimeError("daemon startup failed")


def ensure():
    try:
        result = endpoint()
    except (ValueError, OSError):
        result = wait_for_owner(launch("daemon"))
    call("retain", {})
    return result


@contextmanager
def control_session():
    """Serve a standalone CLI or stdio session via a daemon with a finite lifetime."""
    child = None
    try:
        try:
            endpoint()
        except (ValueError, OSError):
            child = launch("daemon", owned=True)
            wait_for_owner(child)
        yield
    finally:
        if child:
            child.stdin.close()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass  # A desktop or browser may have retained the daemon.


def dashboard():
    port, _ = ensure()
    ticket = call("tickets", {})["ticket"]
    if not webbrowser.open(f"http://127.0.0.1:{port}/#{ticket}"):
        raise RuntimeError("无法打开默认浏览器")
