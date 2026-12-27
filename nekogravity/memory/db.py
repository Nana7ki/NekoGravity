"""Versioned, partitioned SQLite storage. No implicit repair or destructive reset."""
import hashlib
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Iterator

from ..common import atomic_write, checked_id, dumps, file_lock, stamp, strict_json, uid
from ..config import BACKUPS, data_dir

LATEST = 2


class MemoryCorruptError(RuntimeError):
    """The on-disk database or snapshot cannot be trusted."""


def digest(path: Path) -> str:
    """Stream the snapshot SHA-256 without loading the entire database."""
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _migrate(conn: sqlite3.Connection, version: int) -> None:
    for p in ("work", "chat"):
        scope = f"partition TEXT NOT NULL CHECK(partition='{p}')"
        if version == 1:
            conn.execute(f"""CREATE TABLE {p}_memories(
                id TEXT PRIMARY KEY NOT NULL, {scope},
                kind TEXT NOT NULL CHECK(kind IN ('preference','fact','event','mood','decision','pitfall','file_note')),
                content TEXT NOT NULL CHECK(length(content)>0),
                source_origin TEXT NOT NULL CHECK(source_origin IN
                    ('agy_main','desktop_pet','file_vault','user_manual','hook_consolidator')),
                source_conversation_id TEXT, evidence_excerpt TEXT,
                occurred_at TEXT NOT NULL, created_at TEXT NOT NULL,
                confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
                supersedes_id TEXT REFERENCES {p}_memories(id),
                status TEXT NOT NULL CHECK(status IN ('active','superseded','deleted')),
                tags_json TEXT NOT NULL, content_hash TEXT NOT NULL UNIQUE)""")
            conn.execute(f"""CREATE TABLE {p}_personas(
                id TEXT PRIMARY KEY NOT NULL, {scope}, card TEXT NOT NULL,
                active INTEGER NOT NULL CHECK(active IN (0,1)), affinity REAL NOT NULL DEFAULT 0)""")
            conn.execute(f"CREATE UNIQUE INDEX {p}_active ON {p}_personas(active) WHERE active=1")
            conn.execute(f"""CREATE TABLE {p}_moods(
                id TEXT PRIMARY KEY NOT NULL, {scope}, mood TEXT NOT NULL, strength REAL NOT NULL
                CHECK(strength BETWEEN 0 AND 1), occurred_at TEXT NOT NULL)""")
        elif version == 2:
            conn.execute(f"CREATE INDEX {p}_events ON {p}_memories(partition,status,occurred_at DESC)")
            conn.execute(f"CREATE INDEX {p}_recent ON {p}_moods(partition,occurred_at DESC)")
            conn.execute(f"""CREATE TABLE {p}_watermarks(
                id TEXT PRIMARY KEY NOT NULL, {scope}, cursor INTEGER NOT NULL CHECK(cursor>=0),
                attempts INTEGER NOT NULL DEFAULT 0, retry_at REAL NOT NULL DEFAULT 0)""")
            try:
                conn.execute(f"CREATE VIRTUAL TABLE {p}_fts USING fts5(partition UNINDEXED,id UNINDEXED,terms)")
            except sqlite3.OperationalError as exc:
                if "no such module: fts5" not in str(exc).lower():
                    raise
            else:
                from .recall import terms
                for row in conn.execute(f"SELECT * FROM {p}_memories WHERE partition=? AND status='active'", (p,)):
                    conn.execute(f"INSERT INTO {p}_fts VALUES(?,?,?)", (
                        p, row["id"], " ".join(terms(row["content"] + " " + row["tags_json"]))))


class MemoryDB:
    """Short-lived connections allow a consistent backup and serialized restore."""
    def __init__(self, path: Path | str | None = None, *, target: int = LATEST,
                 retention: int = BACKUPS) -> None:
        if target not in range(1, LATEST + 1) or retention < 2:
            raise ValueError("unsupported schema or retention")
        self.path = Path(path or data_dir() / "memory.sqlite3").absolute()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = self.path.with_suffix(self.path.suffix + ".lock")
        self.backups = self.path.parent / (self.path.name + ".snapshots")
        self.retention = retention
        self.target = target
        with self.connection(new=True) as conn:
            self._upgrade(conn)

    @contextmanager
    def connection(self, *, new: bool = False, timeout: float = 5) -> Iterator[sqlite3.Connection]:
        """Serialize with migration and restore, commit on success, roll back on error."""
        with file_lock(self.lock, timeout):
            existing = self.path.exists()
            if existing and (self.path.is_symlink() or self.path.stat().st_size < 100):
                raise MemoryCorruptError("invalid database file")
            if not existing and (not new or self.backups.exists() or any(
                Path(str(self.path) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")
            )):
                raise MemoryCorruptError("database missing")
            try:
                with closing(sqlite3.connect(self.path, timeout=timeout)) as c:
                    c.row_factory = sqlite3.Row
                    c.execute("PRAGMA busy_timeout=5000")
                    c.execute("PRAGMA foreign_keys=ON")
                    if new and existing:
                        self._check(c)
                    if c.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
                        raise RuntimeError("WAL unavailable")
                    c.execute("PRAGMA synchronous=FULL")
                    with c:
                        yield c
            except sqlite3.DatabaseError as exc:
                code = getattr(exc, "sqlite_errorcode", 0) & 255
                if code in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB, sqlite3.SQLITE_FORMAT):
                    raise MemoryCorruptError("database corrupt") from None
                raise

    @staticmethod
    def _check(c: sqlite3.Connection) -> None:
        if (c.execute("PRAGMA integrity_check").fetchone()[0] != "ok"
                or c.execute("PRAGMA foreign_key_check").fetchone()):
            raise MemoryCorruptError("database integrity failed")
        names = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "schema_migrations" not in names:
            raise MemoryCorruptError("unknown database")
        versions = [r[0] for r in c.execute("SELECT version FROM schema_migrations ORDER BY version")]
        if versions != list(range(1, len(versions) + 1)):
            raise MemoryCorruptError("invalid migration history")
        if versions:
            expected = ["memories", "moods", "personas"] + (["watermarks"] if 2 in versions else [])
            if any(f"{p}_{t}" not in names for p in ("work", "chat") for t in expected):
                raise MemoryCorruptError("incomplete schema")

    def _upgrade(self, c: sqlite3.Connection, protect: str = "") -> None:
        c.execute("""CREATE TABLE IF NOT EXISTS schema_migrations(
            version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)""")
        c.commit()
        current = c.execute("SELECT COALESCE(MAX(version),0) FROM schema_migrations").fetchone()[0]
        if current > self.target:
            raise RuntimeError("schema downgrade refused")
        for v in range(current + 1, self.target + 1):
            self._snapshot(c, f"before-v{v}", protect)
            with c:
                c.execute("BEGIN IMMEDIATE")
                _migrate(c, v)
                c.execute("INSERT INTO schema_migrations VALUES(?,?)", (v, stamp()))

    def _snapshot(self, c: sqlite3.Connection, label: str, protect: str = "") -> str:
        from ..redactor import redact
        if redact(checked_id(label)) != label:
            raise ValueError("unsafe snapshot label")
        self.backups.mkdir(exist_ok=True)
        sid = uid()
        path = self.backups / f"{sid}.sqlite3"
        with closing(sqlite3.connect(path)) as dest:
            c.backup(dest)
            dest.execute("PRAGMA journal_mode=DELETE")
            self._check(dest)
        info = dict(id=sid, label=label, at=stamp(), sha256=digest(path))
        atomic_write(path.with_suffix(".json"), dumps(info).encode())
        snapshots = sorted(self.backups.glob("*.json"), key=lambda f: f.stat().st_mtime_ns, reverse=True)
        keep = {sid, protect} - {""}
        for old in snapshots:
            if not old.stem.isalnum() or len(old.stem) != 32 or old.stem in keep:
                continue
            if len(keep) < self.retention:
                keep.add(old.stem)
                continue
            old.with_suffix(".sqlite3").unlink(missing_ok=True)
            old.unlink()
        return sid

    def create_backup(self, label: str = "manual") -> str:
        """Publish a verified snapshot and return its opaque restore identifier."""
        with self.connection() as c:
            return self._snapshot(c, label)

    def restore_backup(self, snapshot_id: str) -> str:
        """Validate first, back up current DB, restore and reapply newer migrations."""
        path = self.backups / (checked_id(snapshot_id) + ".sqlite3")
        with self.connection() as current:
            try:
                info = strict_json(path.with_suffix(".json").read_bytes())
                if info["id"] != snapshot_id or digest(path) != info["sha256"]:
                    raise MemoryCorruptError("snapshot checksum mismatch")
            except (KeyError, ValueError, TypeError, OSError):
                raise MemoryCorruptError("unreadable snapshot") from None
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as src:
                self._check(src)
                if src.execute("SELECT COALESCE(max(version),0) FROM schema_migrations").fetchone()[0] > self.target:
                    raise ValueError("snapshot too new")
                previous = self._snapshot(current, "before-restore", snapshot_id)
                src.backup(current)
            self._upgrade(current, previous)
            return previous

