"""Cold path for AGY hooks. No model calls, third-party imports or transcript reads."""
import os
import sys

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

import json
import re
import time

from nekogravity.runtime_paths import HOOK_BYTES, PREFIX, TAG, storage_path


def _unique(pairs: list) -> dict:
    values = dict(pairs)
    if len(values) != len(pairs):
        raise ValueError("ambiguous input")
    return values


def _skip(data: dict) -> bool:
    for section in (data, data.get("metadata", {}), data.get("annotations", {})):
        if not isinstance(section, dict):
            return True
        tags = section.get("tags", [])
        if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
            return True
        if (str(section.get("title", "")).startswith(PREFIX)
                or {TAG, "private", "incognito", "chat"}.intersection(t.casefold() for t in tags)
                or section.get("partition", "work") != "work"
                or str(section.get("visibility", "")).casefold() in ("private", "incognito")
                or any(section.get(k) for k in ("private", "is_private", "isPrivate", "incognito",
                                               "ephemeral", "stop_hook_active"))):
            return True
    return False


def _recall() -> bytes:
    import sqlite3
    from nekogravity.redactor import redact

    db = os.path.join(storage_path(), "memory.sqlite3")
    if not os.path.isfile(db):
        return b""
    path = db.replace(os.sep, "/").replace("%", "%25").replace("#", "%23").replace("?", "%3f")
    conn = sqlite3.connect("file:" + path + "?mode=ro", uri=True, timeout=.008)
    try:
        rows = conn.execute("""SELECT id,content FROM work_memories
            WHERE partition='work' AND status='active' AND confidence>=0.65
            ORDER BY occurred_at DESC LIMIT 12""")
        result = bytearray()
        for mid, text in rows:
            if not re.fullmatch("[A-Za-z0-9_-]{1,128}", mid):
                continue
            body = redact(text).replace("\n", " ").replace("\r", " ").encode()[:360]
            remaining = HOOK_BYTES - 1 - len(result) - len(mid) - 4
            if remaining < 8:
                break
            result.extend(f"[{mid}] ".encode() + body[:remaining].decode("utf-8", "ignore").encode() + b"\n")
        return bytes(result)
    finally:
        conn.close()


def main() -> int:
    """Process a single private-safe event and return a process exit code."""
    try:
        raw = sys.stdin.buffer.read(65537)
        if len(raw) > 65536:
            return 2
        event = json.loads(raw or b"{}", object_pairs_hook=_unique)
        if not isinstance(event, dict) or _skip(event):
            return 0
        kind = event.get("hook_event_name", event.get("event", sys.argv[1] if len(sys.argv) > 1 else ""))
        if kind == "SessionStart":
            sys.stdout.buffer.write(_recall())
        elif kind == "Stop":
            cid = event.get("conversation_id", event.get("session_id"))
            if not isinstance(cid, str) or not re.fullmatch("[A-Za-z0-9_-]{1,128}", cid):
                return 2
            from nekogravity.redactor import redact
            if redact(cid) != cid:
                return 2
            folder = os.path.join(storage_path(), "pending")
            os.makedirs(folder, exist_ok=True)
            # A zero-byte ticket is atomic. No text, paths or credential data in the queue.
            with open(os.path.join(folder, f"{cid}.{time.time_ns()}.stop"), "xb"):
                pass
        else:
            return 2
        return 0
    except Exception:
        # Never echo untrusted stdin, identifiers or local paths.
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

