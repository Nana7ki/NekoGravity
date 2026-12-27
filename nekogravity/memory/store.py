"""Partition-scoped memory operations. Every mutation uses a single transaction."""
import hashlib
import math
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Iterable

from ..common import checked_id, dumps, stamp, strict_json, uid
from ..config import MOODS, MOOD_HALF_LIFE, partition_name
from ..redactor import redact
from .db import MemoryDB
from .recall import has_fts, terms

KINDS = ("preference", "fact", "event", "mood", "decision", "pitfall", "file_note")
ORIGINS = ("agy_main", "desktop_pet", "file_vault", "user_manual", "hook_consolidator")


def clean(value: str, limit: int = 8192) -> str:
    """Enforce a UTF-8 byte limit and sanitize before persistence."""
    if not isinstance(value, str) or not value.strip() or len(value.encode()) > limit:
        raise ValueError("text missing or too long")
    return redact(value.strip())


def validate_persona(card: dict) -> dict:
    """Reject extra fields and untrusted identifiers and normalize card text."""
    fields = {"id", "name", "identity", "style", "boundaries"}
    if not isinstance(card, dict) or not fields <= card.keys() <= fields | {"catchphrase", "default_partition"}:
        raise ValueError("invalid persona fields")
    partition_name(card.get("default_partition", "chat"))
    if redact(checked_id(card["id"])) != card["id"]:
        raise ValueError("unsafe persona identifier")
    return {k: clean(v, 2048) for k, v in card.items()}


def _unit(value: float) -> float:
    if type(value) not in (int, float) or not 0 <= value <= 1:
        raise ValueError("value outside unit interval")
    return float(value)


def _public(r: sqlite3.Row) -> dict:
    data = dict(r)
    data["tags"] = strict_json(data.pop("tags_json"))
    return data


class MemoryStore:
    def __init__(self, db: MemoryDB | Path | str | None = None) -> None:
        self.db = db if isinstance(db, MemoryDB) else MemoryDB(db)

    @staticmethod
    def _check_fields(fields: dict) -> None:
        if set(fields) - {"source_origin", "source_conversation_id", "evidence_excerpt",
                          "occurred_at", "confidence", "tags"}:
            raise ValueError("unexpected memory fields")

    def append_memory(self, partition: str, kind: str, content: str, **fields: Any) -> str:
        """Append an active memory or return its previously committed ID on replay."""
        self._check_fields(fields)
        with self.db.connection() as c:
            return self._insert(c, partition, kind, content, **fields)[0]

    def _insert(self, c: sqlite3.Connection, partition: str, kind: str, content: str, *,
                source_origin: str = "user_manual", source_conversation_id: str | None = None,
                evidence_excerpt: str | None = None, occurred_at: str | None = None,
                confidence: float = 1, tags: list[str] | None = None, supersedes_id: str | None = None,
                _id: str | None = None, _status: str = "active",
                _created: str | None = None) -> tuple[str, bool]:
        p = partition_name(partition)
        if kind not in KINDS or source_origin not in ORIGINS:
            raise ValueError("invalid memory type")
        if tags is not None and (not isinstance(tags, list) or len(tags) > 32):
            raise ValueError("invalid tags")
        normalized = clean(content)
        safe_tags = [clean(t, 128) for t in tags or []]
        excerpt = clean(evidence_excerpt, 2048) if evidence_excerpt else None
        if (normalized != content.strip() or safe_tags != (tags or [])
                or excerpt != (evidence_excerpt or None)):
            safe_tags.append("redacted")
        cid = checked_id(source_conversation_id) if source_conversation_id is not None else None
        if cid and redact(cid) != cid:
            raise ValueError("unsafe source")
        if supersedes_id is not None:
            checked_id(supersedes_id)
        if _id is not None and redact(_id) != _id:
            raise ValueError("unsafe memory identifier")
        key = hashlib.sha256(dumps([p, kind, normalized, supersedes_id]).encode()).hexdigest()
        prior = c.execute(f"SELECT id FROM {p}_memories WHERE partition=? AND content_hash=?", (p, key)).fetchone()
        if prior:
            return prior[0], False
        mid = checked_id(_id) if _id is not None else uid()
        c.execute(f"""INSERT INTO {p}_memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                  (mid, p, kind, normalized, source_origin, cid, excerpt, stamp(occurred_at),
                   stamp(_created), _unit(confidence), supersedes_id, _status,
                   dumps(list(dict.fromkeys(safe_tags))), key))
        if _status == "active" and has_fts(c, p):
            c.execute(f"INSERT INTO {p}_fts VALUES(?,?,?)",
                      (p, mid, " ".join(terms(normalized + " " + " ".join(safe_tags)))))
        return mid, True

    def apply_batch(self, partition: str, records: Iterable[dict], *, mood: str | None = None,
                    watermark: tuple[str, int] | None = None) -> list[str]:
        """Return only actually inserted IDs. Advance the cursor atomically."""
        p = partition_name(partition)
        with self.db.connection() as c:
            new = []
            for record in records:
                self._check_fields({k: v for k, v in record.items() if k not in ("kind", "content")})
                mid, added = self._insert(c, p, **record)
                if added:
                    new.append(mid)
            if mood:
                self._mood(c, p, mood, 1, None)
            if watermark:
                cid, cursor = watermark
                c.execute(f"""INSERT INTO {p}_watermarks VALUES(?,?,?,0,0)
                    ON CONFLICT(id) DO UPDATE SET cursor=max(cursor,excluded.cursor),attempts=0,retry_at=0
                    WHERE partition=?""", (checked_id(cid), p, cursor, p))
            return new

    @staticmethod
    def _retire(c: sqlite3.Connection, p: str, mid: str, status: str) -> None:
        result = c.execute(f"""UPDATE {p}_memories SET status=?
            WHERE partition=? AND id=? AND status='active'""", (status, p, checked_id(mid)))
        if result.rowcount != 1:
            raise KeyError("active memory not found")
        if has_fts(c, p):
            c.execute(f"DELETE FROM {p}_fts WHERE partition=? AND id=?", (p, mid))

    def correct_memory(self, partition: str, memory_id: str, content: str, **fields: Any) -> str:
        """Retire the current version and atomically link the new version to it."""
        self._check_fields(fields)
        p = partition_name(partition)
        with self.db.connection() as c:
            self._retire(c, p, memory_id, "superseded")
            row = c.execute(f"SELECT kind,tags_json FROM {p}_memories WHERE partition=? AND id=?",
                            (p, memory_id)).fetchone()
            fields.setdefault("tags", strict_json(row["tags_json"]))
            return self._insert(c, p, row["kind"], content, supersedes_id=memory_id, **fields)[0]

    def soft_delete(self, partition: str, memory_id: str) -> None:
        """Hide an active record from recall while keeping its audit history."""
        with self.db.connection() as c:
            self._retire(c, partition_name(partition), memory_id, "deleted")

    def list_memories(self, partition: str, *, status: str | None = "active",
                      limit: int | None = None) -> list[dict]:
        """Return partition records by event time. Pass status=None for all versions."""
        p = partition_name(partition)
        if limit is not None and (type(limit) is not int or limit < 0):
            raise ValueError("invalid limit")
        with self.db.connection() as c:
            return [_public(r) for r in c.execute(f"""SELECT * FROM {p}_memories
                WHERE partition=? AND (? IS NULL OR status=?) ORDER BY occurred_at DESC,id LIMIT ?""",
                (p, status, status, limit if limit is not None else -1))]

    def get_timeline(self, partition: str, limit: int = 50) -> list[dict]:
        """Return recent events, including deleted and superseded records."""
        return self.list_memories(partition, status=None, limit=limit)

    def export_json(self, partition: str) -> str:
        """Serialize one complete memory partition, including correction links."""
        return dumps({"version": 1, "partition": partition, "records": self.list_memories(partition, status=None)})

    def import_json(self, partition: str, payload: str) -> int:
        """Merge without replacing local rows. Remap parents on hash collisions."""
        p = partition_name(partition)
        data = strict_json(payload)
        if data["version"] != 1 or data["partition"] != p:
            raise ValueError("incompatible export")
        pending = list(data["records"])
        count, mapping = 0, {}
        with self.db.connection() as c:
            while pending:
                deferred = []
                for r in pending:
                    if r["partition"] != p or r["id"] in mapping:
                        raise ValueError("foreign or duplicate row")
                    parent = r["supersedes_id"]
                    if parent and parent not in mapping:
                        deferred.append(r)
                        continue
                    mid, added = self._insert(c, p, r["kind"], r["content"], _id=r["id"],
                        _created=r["created_at"], _status=r["status"], supersedes_id=mapping.get(parent),
                        **{k: r[k] for k in ("tags", "confidence", "occurred_at", "source_origin",
                                             "source_conversation_id", "evidence_excerpt")})
                    if added and parent:
                        old_id = mapping[parent]
                        existing = c.execute(f"SELECT status FROM {p}_memories WHERE partition=? AND id=?",
                                             (p, old_id)).fetchone()
                        if existing[0] == "active":
                            self._retire(c, p, old_id, "superseded")
                        elif existing[0] != "superseded":
                            raise ValueError("cannot supersede deleted memory")
                    mapping[r["id"]] = mid
                    count += added
                if len(deferred) == len(pending):
                    raise ValueError("broken correction chain")
                pending = deferred
        return count

    def stats(self, partition: str) -> dict:
        """Count active, deleted and superseded memories in one partition."""
        p = partition_name(partition)
        with self.db.connection() as c:
            counts = dict(c.execute(f"SELECT status,count(*) FROM {p}_memories WHERE partition=? GROUP BY status", (p,)))
        return {k: counts.get(k, 0) for k in ("active", "superseded", "deleted")}

    @staticmethod
    def _mood(c: sqlite3.Connection, p: str, mood: str, strength: float, at: str | None) -> None:
        if mood not in MOODS:
            raise ValueError("unknown mood")
        c.execute(f"INSERT INTO {p}_moods VALUES(?,?,?,?,?)", (uid(), p, mood, _unit(strength), stamp(at)))

    def record_mood_state(self, partition: str, mood: str, strength: float = 1,
                          occurred_at: str | None = None) -> None:
        """Persist an observed mood with bounded strength and an event timestamp."""
        with self.db.connection() as c:
            self._mood(c, partition_name(partition), mood, strength, occurred_at)

    def get_recent_mood(self, partition: str, half_life: float = MOOD_HALF_LIFE) -> dict | None:
        """Return the most recent mood with exponential decay, half-life in seconds."""
        p = partition_name(partition)
        if not math.isfinite(half_life) or half_life <= 0:
            raise ValueError("invalid half-life")
        with self.db.connection() as c:
            row = c.execute(f"""SELECT * FROM {p}_moods WHERE partition=?
                ORDER BY occurred_at DESC,rowid DESC LIMIT 1""", (p,)).fetchone()
        if row:
            age = max(0, (datetime.now(UTC) - datetime.fromisoformat(row["occurred_at"])).total_seconds())
            return dict(mood=row["mood"], strength=row["strength"] * 2 ** (-age / half_life),
                        occurred_at=row["occurred_at"])
        return None

    def save_persona(self, partition: str, card: dict, *, active: bool = True,
                     affinity: float | None = None) -> None:
        """Upsert a scoped card, preserving existing affinity when not supplied."""
        p, card = partition_name(partition), validate_persona(card)
        if affinity is not None and not math.isfinite(affinity):
            raise ValueError("invalid affinity")
        with self.db.connection() as c:
            if active:
                c.execute(f"UPDATE {p}_personas SET active=0 WHERE partition=?", (p,))
            c.execute(f"""INSERT INTO {p}_personas VALUES(?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET card=excluded.card,active=excluded.active,
                affinity=COALESCE(?,affinity) WHERE partition=?""",
                (card["id"], p, dumps(card), int(active), affinity or 0, affinity, p))

    def list_personas(self, partition: str) -> list[dict]:
        """List sanitized cards with their active flag and stored affinity."""
        p = partition_name(partition)
        with self.db.connection() as c:
            return [dict(card=strict_json(r["card"]), active=bool(r["active"]), affinity=r["affinity"])
                    for r in c.execute(f"SELECT * FROM {p}_personas WHERE partition=?", (p,))]

    def get_active_persona(self, partition: str) -> dict | None:
        """Return the selected card and affinity or None when no card is active."""
        return next((r for r in self.list_personas(partition) if r["active"]), None)

