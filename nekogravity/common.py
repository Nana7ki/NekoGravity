"""Shared stdlib primitives for untrusted JSON and durable local commits."""
import json
import math
import os
import re
import tempfile
import time
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Iterator
from uuid import uuid4


def stamp(value: str | None = None) -> str:
    """Canonicalize an offset-aware timestamp to UTC, or sample the current instant."""
    dt = datetime.now(UTC) if value is None else datetime.fromisoformat(value)
    if dt.tzinfo is None:
        raise ValueError("UTC offset required")
    return dt.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def uid() -> str:
    """Return a random identifier suitable for a local path component."""
    return uuid4().hex


def checked_id(value: str) -> str:
    """Reject separators, dots, whitespace and ambiguous non-ASCII identifiers."""
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value):
        raise ValueError("invalid identifier")
    return value


def dumps(obj: Any) -> str:
    """Encode compact deterministic JSON, rejecting non-finite numeric values."""
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True)


def _unique(pairs: list) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON field")
        result[key] = value
    return result


def _finite(value: str) -> float:
    n = float(value)
    if not math.isfinite(n):
        raise ValueError("non-finite JSON number")
    return n


def strict_json(raw: str | bytes) -> Any:
    """Decode UTF-8 JSON and reject duplicate members or non-finite values."""
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8")
    result = json.loads(raw, object_pairs_hook=_unique, parse_constant=_finite, parse_float=_finite)
    if "\\u" in raw:
        # JSON decoders may accept isolated UTF-16 surrogates, which cannot enter a UTF-8 store.
        dumps(result).encode("utf-8")
    return result


def sync_dir(directory: Path) -> None:
    """Flush directory metadata on POSIX after publishing a file."""
    if os.name != "nt":
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def atomic_write(path: Path, data: bytes) -> None:
    """Publish fsynced bytes through a same-directory temporary file."""
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        sync_dir(path.parent)
    finally:
        Path(tmp).unlink(missing_ok=True)


@contextmanager
def file_lock(path: Path, timeout: float = 30) -> Iterator[None]:
    """Serialize processes, including the read/validate phase of a transaction."""
    with path.open("a+b") as file:
        if os.name == "nt":
            import msvcrt

            def lock() -> None:
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)

            def unlock() -> None:
                msvcrt.locking(file.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            def lock() -> None:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)

            def unlock() -> None:
                fcntl.flock(file, fcntl.LOCK_UN)
        end = time.monotonic() + timeout
        file.seek(0)
        while True:
            try:
                lock()
                break
            except (BlockingIOError, PermissionError, OSError):
                if time.monotonic() >= end:
                    raise TimeoutError("file lock busy") from None
                time.sleep(0.015)
        try:
            yield
        finally:
            unlock()

