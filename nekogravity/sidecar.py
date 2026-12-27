"""One-shot, capability-gated loopback handoff for an explicitly mounted AGY plugin."""
import hmac
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Callable

from .agy_bridge import AgyBridge, AgyError
from .common import strict_json


def receive_once(bridge: AgyBridge, *, plugin_pid: int,
                 authorize: Callable[[int, str], None], timeout: float = 15) -> bool:
    """Pass port and ephemeral capability to a trusted in-memory plugin callback only."""
    if not 0 < timeout <= 60:
        raise ValueError("invalid handoff deadline")
    capability = secrets.token_urlsafe(32)
    accepted = threading.Event()
    deadline = time.monotonic() + timeout

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: object) -> None:
            return

        def setup(self) -> None:
            self.request.settimeout(max(.01, min(1, deadline-time.monotonic())))
            super().setup()

        def do_POST(self) -> None:
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if (self.path != "/register" or self.headers.get("Origin") or not 0 < length <= 8192
                        or self.headers.get("Transfer-Encoding")
                        or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + capability)):
                    self.send_error(403)
                    return
                data = strict_json(self.rfile.read(length))
                if deadline <= time.monotonic() or set(data) != {"address", "token", "ttl_seconds"}:
                    raise ValueError
                bridge.register_runtime_bridge(**data, source="sidecar", pid=plugin_pid)
                accepted.set()
                self.send_response(204)
                self.end_headers()
            except (KeyError, ValueError, TypeError, AgyError, RecursionError):
                self.send_error(400)

    class Server(HTTPServer):
        allow_reuse_address = False

        def handle_error(self, request: object, client_address: object) -> None:
            return

    with Server(("127.0.0.1", 0), Handler) as server:
        # The callback must schedule the plugin POST asynchronously.
        authorize(server.server_port, capability)
        while not accepted.is_set() and time.monotonic() < deadline:
            server.timeout = max(.01, deadline - time.monotonic())
            server.handle_request()
    return accepted.is_set()

