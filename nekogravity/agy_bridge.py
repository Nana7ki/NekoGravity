"""Local-only Antigravity RPC. Never log request headers, payloads or server errors."""
import hashlib
import http.client
import math
import os
import re
import socket
import threading
import time
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Callable, Literal

from .common import checked_id, dumps, stamp, strict_json, uid
from .config import MODELS, POLL_INTERVAL, PORT_RANGE, PREFIX, PROMPT_TIMEOUT, TAG, partition_name
from .redactor import redact

CONVERSATION = "/product.v1.ConversationService/"
LANGUAGE = "/exa.language_server_pb.LanguageServerService/"
ADDRESS = re.compile(r"(?:(https?)://)?(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})", re.I)
MAX_RESPONSE = 8 * 1024 * 1024
_PROMPT_LOCK = threading.Lock()


class AgyError(RuntimeError):
    """Safe for display. Original exceptions and response bodies stay private."""


def _alive(pid: int) -> bool:
    if pid == os.getpid():
        return True
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        api = ctypes.WinDLL("kernel32", use_last_error=True)
        api.OpenProcess.restype = wintypes.HANDLE
        api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        api.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = api.OpenProcess(0x100000, False, pid)
        if not handle:
            return False
        try:
            return api.WaitForSingleObject(handle, 0) == 258
        finally:
            api.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class _Endpoint:
    __slots__ = ("host", "port", "tls", "channel", "_token", "_expiry", "_pid")

    def __init__(self, address: str, token: str, ttl: float, channel: str, pid: int) -> None:
        match = ADDRESS.fullmatch(address) if isinstance(address, str) else None
        if (not match or not PORT_RANGE[0] <= int(match[3]) <= PORT_RANGE[1]
                or not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,4096}", token)):
            raise AgyError("invalid local connection")
        self.host = "::1" if match[2] == "[::1]" else "127.0.0.1"
        self.port, self.tls = int(match[3]), (match[1] or "").lower() == "https"
        self.channel, self._token = channel, token
        self._expiry, self._pid = time.monotonic() + ttl, pid

    def valid(self) -> bool:
        """Require both the monotonic lease and the owning process to be live."""
        return time.monotonic() < self._expiry and _alive(self._pid)

    def __repr__(self) -> str:
        return "<private local endpoint>"

    def __reduce__(self) -> None:
        raise TypeError("credentials cannot be serialized")

    def post(self, path: str, body: dict, timeout: float) -> dict:
        """Perform one bounded local JSON POST. Never redirect or include raw failures."""
        if timeout <= 0 or not self.valid():
            raise AgyError("local session expired")
        cls = http.client.HTTPSConnection if self.tls else http.client.HTTPConnection
        conn = cls(self.host, self.port, timeout=timeout)
        conn.set_debuglevel(0)
        # Direct socket, no system proxy discovery and no redirect handling.
        failed = False
        deadline = min(time.monotonic() + timeout, self._expiry)
        timer = None
        try:
            conn.connect()
            sock = conn.sock

            def interrupt() -> None:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    return

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            sock.settimeout(remaining)
            timer = threading.Timer(remaining, interrupt)
            timer.daemon = True
            timer.start()
            conn.request("POST", path, dumps(body).encode(), {
                "Content-Type": "application/json", "Connect-Protocol-Version": "1",
                "X-Codeium-Csrf-Token": self._token, "Connection": "close"})
            response = conn.getresponse()
            if response.status != 200:
                failed = True
            else:
                raw = response.read(MAX_RESPONSE + 1)
                if (time.monotonic() <= deadline and len(raw) <= MAX_RESPONSE
                        and self._token.encode() not in raw):
                    result = strict_json(raw or b"{}")
                    if (isinstance(result, dict) and "error" not in result
                            and self._token not in dumps(result)):
                        return result
        except (OSError, ValueError, http.client.HTTPException, RecursionError):
            failed = True
        finally:
            if timer:
                timer.cancel()
            conn.close()
        raise AgyError("local RPC failed" if failed else "invalid RPC response")


@dataclass
class SoulTrace:
    source_channel: Literal["env_rpc", "sidecar_rpc", "demo_offline"]
    partition: str
    conversation_id: str | None = None
    model_used: str | None = None
    latency_ms: int = 0
    memory_ids_used: list[str] = field(default_factory=list)
    memory_summaries: list[dict] = field(default_factory=list)
    memory_ids_added: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    timestamp: str = field(default_factory=stamp)
    demo_mode: bool = False
    verification_hash: str = ""

    def seal(self) -> "SoulTrace":
        """Hash the trace fields, excluding the previous digest and any prompt content."""
        data = asdict(self)
        data.pop("verification_hash")
        self.verification_hash = hashlib.sha256(dumps(data).encode()).hexdigest()
        return self


def internal(row: dict) -> bool:
    """Recognize generated sessions from either the reserved tag or title prefix."""
    for section in (row, row.get("metadata"), row.get("annotations")):
        if isinstance(section, dict) and (TAG in (section.get("tags") or [])
                or str(section.get("title", "")).startswith(PREFIX)):
            return True
    return False


def private(row: dict) -> bool:
    """Exclude private, ephemeral and non-work sessions from consolidation."""
    for section in (row, row.get("metadata"), row.get("annotations")):
        if isinstance(section, dict) and (any(section.get(k) for k in
                ("private", "isPrivate", "is_private", "incognito", "ephemeral"))
                or section.get("partition", "work") != "work"
                or str(section.get("visibility", "")).casefold() in ("private", "incognito")
                or any(t in (section.get("tags") or []) for t in ("private", "chat", "incognito"))):
            return True
    return False


def transcript_path(root: Path, cid: str) -> Path:
    """Resolve a single local transcript below the authorized brain root."""
    base = root.resolve()
    path = base / checked_id(cid) / ".system_generated" / "logs" / "transcript.jsonl"
    if path.is_reserved() or path.resolve() != path or not path.resolve().is_relative_to(base):
        raise AgyError("unsafe transcript path")
    return path


def planner_json(path: Path) -> dict:
    """Read only the tail. A partial last record must not expose an older response."""
    with path.open("rb") as stream:
        start = max(0, stream.seek(0, 2) - MAX_RESPONSE)
        stream.seek(start)
        if start:
            stream.readline(MAX_RESPONSE)
        lines = stream.read(MAX_RESPONSE).splitlines()
    for line in reversed(lines):
        if not line.strip():
            continue
        row = strict_json(line)
        if not isinstance(row, dict):
            raise ValueError("invalid transcript entry")
        if row.get("type") != "PLANNER_RESPONSE" or row.get("tool_calls") or row.get("toolCalls"):
            continue
        text = row.get("content")
        if not isinstance(text, str):
            break
        text = text.strip()
        if text.startswith(chr(96) * 3):
            fence = re.fullmatch(r"\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}", text, re.I)
            if not fence:
                break
            text = fence[1]
        data = strict_json(text)
        if isinstance(data, dict):
            return data
        break
    raise ValueError("no complete planner result")


def create_request(prompt: str, model: str) -> dict:
    """Isolated wire adapter for the installed ConversationService version."""
    return {"title": PREFIX + uid(), "model": model, "tags": [TAG], "prompt": [{"text": prompt}]}


class AgyBridge:
    def __init__(self, *, brain: Path | None = None, models: tuple[str, ...] = MODELS,
                 poll: float = POLL_INTERVAL, builder: Callable[[str, str], dict] = create_request,
                 alive: Callable[[int], bool] = _alive) -> None:
        if not models or any(m not in MODELS for m in models) or not 0 < poll <= 10:
            raise ValueError("invalid inference settings")
        self.brain = brain or Path.home() / ".gemini" / "antigravity" / "brain"
        self.models, self.poll, self.builder = models, poll, builder
        self._guard, self._runtime, self._alive = threading.Lock(), None, alive
        self.last_trace: SoulTrace | None = None

    def __repr__(self) -> str:
        return "<AgyBridge local-only>"

    def register_runtime_bridge(self, address: str, token: str, ttl_seconds: float,
                                source: str, *, pid: int | None = None) -> None:
        """Trusted plugin callback. Bind to plugin PID, or host PID for embedded plugins."""
        pid = os.getpid() if pid is None else pid
        if (source not in ("sidecar", "sidecar_rpc", "agy_plugin") or type(pid) is not int
                or not 0 < pid < 2**31 or type(ttl_seconds) not in (float, int)
                or not 0 < ttl_seconds <= 3600 or not self._alive(pid)):
            raise AgyError("invalid sidecar registration")
        session = _Endpoint(address, token, ttl_seconds, "sidecar_rpc", pid)
        with self._guard:
            self._runtime = session

    def _session(self) -> _Endpoint:
        with self._guard:
            if self._runtime:
                if self._runtime.valid() and self._alive(self._runtime._pid):
                    return self._runtime
                self._runtime = None
        return _Endpoint(os.getenv("ANTIGRAVITY_LS_ADDRESS", ""),
                         os.getenv("ANTIGRAVITY_CSRF_TOKEN", ""), math.inf, "env_rpc", os.getpid())

    def probe_status(self, timeout: float = 2) -> dict:
        """Probe using the captured v2.43.1 read-only service, without exposing its rows."""
        rows = self._session().post(CONVERSATION + "ListConversations",
                                    {"pageSize": 50, "includeArchived": False}, timeout).get("conversations", [])
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            raise AgyError("unexpected conversation list")
        return {"connected": True}

    def is_connected(self) -> bool:
        """Probe the service rather than inferring connectivity from credentials."""
        try:
            self.probe_status()
            return True
        except AgyError:
            return False

    def list_conversations(self) -> list[dict]:
        """Return the current conversation list excluding internal sessions."""
        rows = self._session().post(CONVERSATION + "ListConversations", {"pageSize": 50, "includeArchived": False}, 5).get("conversations", [])
        if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
            raise AgyError("unexpected conversation list")
        return [row for row in rows if not internal(row) and not private(row)]

    def get_conversation(self, conversation_id: str) -> dict:
        """Request one validated conversation identifier."""
        return self._get(self._session(), checked_id(conversation_id), 5)

    @staticmethod
    def _get(session: _Endpoint, cid: str, timeout: float) -> dict:
        data = session.post(CONVERSATION + "GetConversation", {"conversationId": cid}, timeout)
        row = data.get("conversation", data)
        if not isinstance(row, dict) or row.get("id") != cid:
            raise AgyError("unexpected conversation")
        return row

    def channel(self) -> str:
        try:
            return self._session().channel
        except AgyError:
            return "demo_offline"

    def retrieve_quota_summary(self) -> dict:
        """Return the native response object including groups and buckets."""
        summary = self._session().post(LANGUAGE + "RetrieveUserQuotaSummary", {}, 5).get("response")
        if (not isinstance(summary, dict) or not isinstance(summary.get("groups"), list)
                or not all(isinstance(g, dict) and isinstance(g.get("buckets"), list)
                           for g in summary["groups"])):
            raise AgyError("invalid quota structure")
        return summary

    def infer_active_activity(self, *, now: datetime | None = None) -> str:
        """Fresh running update => working. A quiet running stream => thinking."""
        current = now or datetime.now(UTC)
        ages, running = [], []
        for row in self.list_conversations():
            state = row.get("state") or {}
            if not isinstance(state, dict):
                continue
            try:
                age = max(0, (current - datetime.fromisoformat(state["updateTime"])).total_seconds())
            except (TypeError, KeyError, ValueError):
                continue
            if state.get("runState") == "RUN_STATE_RUNNING":
                running.append(age)
            ages.append(age)
        if running:
            return "working" if min(running) <= 15 else "thinking"
        return "sleeping" if ages and min(ages) >= 1800 else "idle"

    def _wait(self, session: _Endpoint, cid: str, end: float) -> dict:
        while time.monotonic() < end:
            data = self._get(session, cid, end - time.monotonic())
            state = data.get("state", {}).get("runState")
            if state == "RUN_STATE_IDLE":
                try:
                    answer = planner_json(transcript_path(self.brain, cid))
                    if session._token in dumps(answer):
                        raise AgyError("unsafe planner output")
                    return answer
                except (OSError, ValueError, RecursionError):
                    pass  # A final file flush may lag the idle transition.
            elif state not in ("RUN_STATE_RUNNING", "RUN_STATE_CANCELLING"):
                raise AgyError("unexpected conversation state")
            time.sleep(max(0, min(self.poll, end - time.monotonic())))
        raise AgyError("planner deadline exceeded")

    def run_json_prompt(self, prompt: str, *, partition: str = "work", timeout: float = PROMPT_TIMEOUT,
                        keep_archived: bool = False, retries: int = 1,
                        memory_ids: list[str] | None = None) -> tuple[dict, SoulTrace]:
        """Serial RPC. Cleanup stays pinned to the endpoint that created the conversation."""
        partition_name(partition)
        if not 0 < timeout <= 600 or not 0 <= retries <= 5:
            raise ValueError("invalid inference budget")
        start = time.monotonic()
        deadline = start + timeout
        if not _PROMPT_LOCK.acquire(timeout=timeout):
            raise AgyError("inference busy")
        try:
            session = self._session()
            trace = SoulTrace(session.channel, partition, memory_ids_used=list(memory_ids or []))
            self.last_trace = trace
            candidates = self.models
            for attempt in range(retries + 1):
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                end = time.monotonic() + left / (retries + 1 - attempt)
                model = candidates[min(attempt, len(candidates) - 1)]
                cid, answer = None, None
                try:
                    request = self.builder(prompt, model)
                    if (not request.get("title", "").startswith(PREFIX)
                            or not isinstance(request.get("tags"), list)
                            or TAG not in request.get("tags", [])):
                        raise AgyError("missing recursion guard")
                    result = session.post(CONVERSATION + "CreateConversation", request, end - time.monotonic())
                    cid = checked_id(result.get("conversation", result)["id"])
                    if redact(cid) != cid:
                        raise AgyError("invalid conversation identifier")
                    trace.conversation_id, trace.model_used = cid, model
                    answer = self._wait(session, cid, end)
                except (AgyError, KeyError, ValueError, TypeError, AttributeError):
                    trace.warnings.append("inference_attempt_failed")
                finally:
                    if cid:
                        try:
                            op = "UpdateConversation" if keep_archived else "DeleteConversation"
                            payload = {"conversationId": cid}
                            if keep_archived:
                                payload["annotations"] = {"archived": True, "tags": [TAG]}
                            session.post(CONVERSATION + op, payload, min(2, timeout))
                        except AgyError:
                            trace.warnings.append("cleanup_failed")
                    trace.latency_ms = round((time.monotonic() - start) * 1000)
                    trace.seal()
                if answer is not None:
                    return answer, trace
            raise AgyError("AGY inference unavailable or invalid")
        finally:
            _PROMPT_LOCK.release()

