"""One writer per data directory. Bind literal IPv4 loopback, never proxy."""
import errno
import hmac
import os
import re
import secrets
import socket
import sqlite3
import threading
import time
from contextlib import ExitStack
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

from ..agy_bridge import AgyError
from ..common import atomic_write, dumps, file_lock, strict_json
from ..config import data_dir
from ..redactor import prepare_directory
from ..vault.manager import IntegrityError, LedgerCorruptError, LedgerRecoveryNeededError
from .api import API
from .riddle import GameGone, InvalidAnswer
from .link import publish, sign

WEB = Path(__file__).with_name("web")
STATIC = {"": ("index.html", "text/html"), "app.js": ("app.js", "text/javascript"),
          "style.css": ("style.css", "text/css")}
MAX_BODY = 1024 * 1024


class Handler(BaseHTTPRequestHandler):
    server_version = "NekoGravity"
    sys_version = ""

    def log_message(self, *args):
        pass

    def send_error(self, code, *args):
        self.fail(code, "无效 HTTP 请求")

    def send(self, raw, content="application/json", status=200, cookie=None):
        self.send_response(status)
        self.send_header("Content-Type", content + ("; charset=utf-8" if content != "image/png" else ""))
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "private, max-age=600" if content == "image/png" else "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; "
                         "base-uri 'none'; form-action 'self'; connect-src 'self'; img-src 'self' data:")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Connection", "close")
        if cookie:
            self.send_header("Set-Cookie", f"ng_{self.server.server_port}={cookie}; HttpOnly; SameSite=Strict; Path=/api/")
        self.end_headers()
        self.wfile.write(raw)

    def fail(self, code, message):
        self.send(dumps(dict(error=dict(code=code, message=message))).encode(), status=code)

    def handle_api(self):
        server, headers = self.server, self.headers
        method = self.command
        host = headers.get("Host", "")
        if (self.client_address[0] != "127.0.0.1" or len(headers.get_all("Host", [])) != 1
                or host not in (f"127.0.0.1:{server.server_port}", f"localhost:{server.server_port}")
                or any(origin != "http://" + host for origin in headers.get_all("Origin", []))
                or headers.get("Sec-Fetch-Site", "none") not in ("none", "same-origin")
                or "Transfer-Encoding" in headers or len(headers.get_all("Content-Length", [])) > 1):
            raise PermissionError
        parts = urlsplit(self.path)
        path = unquote(parts.path, errors="strict").removeprefix("/")
        if (parts.netloc or parts.scheme or "\\" in path or "\0" in path or ":" in path
                or any(s in (".", "..") for s in path.split("/"))):
            raise PermissionError
        if method == "GET":
            if path in STATIC:
                file, content = STATIC[path]
                return self.send((WEB / file).read_bytes(), content)
            if path.startswith("skins/"):
                return self.send(server.api.catalog.asset(path.split("/")[1:]), "image/png")
        if not path.startswith("api/"):
            raise KeyError
        name = path[4:]
        length = int(headers.get("Content-Length", 0))
        if length < 0 or length > MAX_BODY:
            return self.fail(413, "请求过大")
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise ValueError
        if method != "GET" and (length or method == "POST") and headers.get_content_type() != "application/json":
            return self.fail(415, "仅接受 JSON")
        b = strict_json(raw or b"{}")
        if not isinstance(b, dict):
            raise ValueError
        for k, v in parse_qsl(parts.query, keep_blank_values=True, max_num_fields=12):
            if k in b or method == "POST":
                raise ValueError
            b[k] = v
        origin = headers.get("Origin")
        native = hmac.compare_digest(headers.get("X-Neko-Token", "").encode(), server.api_token.encode())
        if name == "session" and method == "POST" and origin:
            cookie = server.exchange(b.get("ticket", ""))
            return self.send(b'{"ok":true}', cookie=cookie)
        if name.startswith("sidecar/") or name == "hooks/event":
            role = "hook" if name == "hooks/event" else "sidecar"
            if method != "POST" or origin or not server.verify(role, headers.get("X-Neko-Handshake", ""), self.path, raw):
                raise PermissionError
        elif not native:
            cookies = SimpleCookie(headers.get("Cookie", ""))
            item = cookies.get(f"ng_{server.server_port}")
            if (not item or not server.valid_cookie(item.value) or (method != "GET" and not origin)
                    or name in ("tickets", "mcp", "admin", "retain")):
                raise PermissionError
        if name == "tickets" and method == "POST":
            result = {"ticket": server.ticket()}
        elif name == "retain" and method == "POST":
            server.retained.set()
            result = {"retained": True}
        elif name == "shutdown" and method == "POST":
            result = {"shutdown": True}
            threading.Thread(target=server.shutdown, daemon=True).start()
        else:
            result = server.api.dispatch(method, name, b)
        self.send(dumps(result).encode())

    def do_GET(self):
        try:
            self.handle_api()
        except PermissionError:
            self.fail(403, "访问被拒绝，请从托盘重新打开猫窝或检查授权")
        except InvalidAnswer as exc:
            self.fail(400, str(exc))
        except GameGone:
            self.fail(404, "这题已过期、已答过或记忆已变更，请重新出题。")
        except (FileNotFoundError, KeyError):
            self.fail(404, "未找到该记录或资源，可能已过期")
        except FileExistsError:
            self.fail(409, "同名资源已存在，原内容保持不变")
        except (ValueError, TypeError, AttributeError, OverflowError, RecursionError):
            self.fail(400, "请检查字段、字符长度、隐私信息和文件路径")
        except (LedgerRecoveryNeededError, IntegrityError, LedgerCorruptError):
            self.fail(409, "文件仓校验失败，请保留现场并核对账本及未完成操作")
        except AgyError:
            self.fail(502, "AGY 连接或回复校验失败，请检查宿主后重试")
        except (OSError, sqlite3.Error, RuntimeError):
            self.fail(503, "本地服务暂不可用，请检查文件权限、磁盘空间和备份完整性")
        except Exception:
            self.fail(500, "本地操作异常，未输出私有信息")

    do_POST = do_DELETE = do_GET


class Daemon(ThreadingHTTPServer):
    daemon_threads = False
    block_on_close = True
    allow_reuse_address = False
    request_queue_size = 64

    def __init__(self, port=18796, *, root=None, bridge=None):
        self.root = prepare_directory(root or data_dir())
        self.state = self.root / "runtime_state.json"
        self.stack = ExitStack()
        self.guard = threading.Lock()
        self.slots = threading.BoundedSemaphore(32)
        self.tickets, self.cookies, self.used = {}, {}, {}
        self.done = threading.Event()
        self.retained = threading.Event()
        self.worker = None
        self.api_token = secrets.token_urlsafe(32)
        self.keys = {r: secrets.token_urlsafe(32) for r in ("sidecar", "hook")}
        try:
            self.stack.enter_context(file_lock(self.root / "writer.lock", 0))
            self.api = API(self.root, bridge)
            for candidate in range(port, min(port+128, 65536)):
                try:
                    super().__init__(("127.0.0.1", candidate), Handler)
                    break
                except OSError as exc:
                    if exc.errno not in (errno.EADDRINUSE, errno.EACCES, 10048, 10013):
                        raise
            else:
                raise OSError("no available local port")
            for role, key in (self.keys | {"native": self.api_token}).items():
                self.stack.enter_context(publish(role, self.server_port, key))
            atomic_write(self.state, dumps(dict(pid=os.getpid(), port=self.server_port)).encode())
            self.stack.callback(self.state.unlink, missing_ok=True)
            self._published = True
        except BaseException:
            if hasattr(self, "socket"):
                super().server_close()
            self.stack.close()
            raise

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        # HTTPServer.server_bind also performs reverse DNS; this service needs none.
        self.socket.bind(self.server_address)
        self.server_address = self.socket.getsockname()
        self.server_name, self.server_port = self.server_address

    def server_close(self):
        # TCPServer also calls this after a failed bind, before trying the next port.
        super().server_close()
        if getattr(self, "_published", False):
            self.done.set()
            if self.worker:
                self.worker.join()
            self.stack.close()
            self._published = False

    def process_request(self, request, client_address):
        request.settimeout(8)
        if not self.slots.acquire(False):
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, *args):
        try:
            super().process_request_thread(*args)
        finally:
            self.slots.release()

    def handle_error(self, *args):
        # Disconnects must never print headers, local paths or request content.
        pass

    def ticket(self):
        with self.guard:
            token = secrets.token_urlsafe(32)
            if len(self.tickets) >= 64:
                self.tickets.pop(next(iter(self.tickets)))
            self.tickets[token] = time.monotonic()+45
            return token

    def exchange(self, value):
        with self.guard:
            if self.tickets.pop(value, 0) <= time.monotonic():
                raise PermissionError
            key = secrets.token_urlsafe(32)
            if len(self.cookies) >= 32:
                self.cookies.pop(next(iter(self.cookies)))
            self.cookies[key] = time.monotonic()+43200
            return key

    def valid_cookie(self, key):
        with self.guard:
            return self.cookies.get(key, 0) > time.monotonic()

    def verify(self, role, header, path, raw):
        if not re.fullmatch(r"[0-9]{10}\.[a-f0-9]{32}\.[a-f0-9]{64}", header):
            return False
        stamp, proof = header.rsplit(".", 1)
        if abs(time.time()-int(stamp.split(".")[0])) > 10 or not hmac.compare_digest(
                proof, sign(self.keys[role], path, raw, stamp)):
            return False
        with self.guard:
            now = time.monotonic()
            self.used = {k: t for k, t in self.used.items() if t > now}
            if proof in self.used:
                return False
            self.used[proof] = now+25
            return True

    def maintain(self):
        while not self.done.wait(5):
            if self.api.bridge.channel() != "demo_offline" and self.api.consolidator.queue.exists():
                try:
                    with self.api.write:
                        self.api.consolidator._drain()
                except (OSError, ValueError, RuntimeError, sqlite3.Error):
                    self.api.health = None

    def serve_forever(self, poll_interval=.1):
        self.worker = threading.Thread(target=self.maintain, daemon=True)
        self.worker.start()
        super().serve_forever(poll_interval)


def run(port=18796, owned=False):
    with Daemon(port) as server:
        if owned:
            def monitor():
                os.read(0,1)
                if not server.retained.is_set():
                    server.shutdown()
            threading.Thread(target=monitor, daemon=True).start()
        server.serve_forever()
