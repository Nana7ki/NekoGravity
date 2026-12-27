import hashlib
import json
import sqlite3
import subprocess
import sys
from datetime import UTC, datetime, timedelta

import pytest

from nekogravity.memory.db import MemoryCorruptError, MemoryDB
from nekogravity.memory.recall import MemoryRecall
from nekogravity.memory.store import MemoryStore

CARD = dict(id="sample", name="布偶", identity="猫", style="认真", boundaries="尊重隐私")


def test_upgrade_restore_and_checksum(tmp_path):
    path = tmp_path / "memory.sqlite"
    s = MemoryStore(MemoryDB(path, target=1))
    for p in ("work", "chat"):
        s.save_persona(p, CARD, affinity=42)
        s.append_memory(p, "fact", "迁移前" + p)
        s.record_mood_state(p, "happy")
    db = MemoryDB(path)
    upgraded = MemoryStore(db)
    with db.connection() as c:
        for key, expected in [("journal_mode", "wal"), ("foreign_keys", 1), ("busy_timeout", 5000)]:
            assert c.execute("PRAGMA " + key).fetchone()[0] == expected
        assert [r[0] for r in c.execute("SELECT version FROM schema_migrations")] == [1, 2]
    meta = next(m for f in db.backups.glob("*.json")
                if (m := json.loads(f.read_bytes()))["label"] == "before-v2")
    snap = db.backups / (meta["id"] + ".sqlite3")
    assert hashlib.sha256(snap.read_bytes()).hexdigest() == meta["sha256"]
    for p in ("work", "chat"):
        assert upgraded.get_active_persona(p) == dict(card=CARD, active=True, affinity=42)
        assert upgraded.get_recent_mood(p)["mood"] == "happy"
        assert upgraded.list_memories(p)[0]["content"] == "迁移前" + p
        assert MemoryRecall(upgraded).recall("迁移", p).ids
    upgraded.append_memory("work", "fact", "迁移后")
    undo = db.restore_backup(meta["id"])
    assert upgraded.stats("work")["active"] == 1
    db.restore_backup(undo)
    assert upgraded.stats("work")["active"] == 2
    snap.write_bytes(b"broken")
    with pytest.raises(MemoryCorruptError):
        db.restore_backup(meta["id"])
    assert upgraded.stats("work")["active"] == 2


@pytest.mark.parametrize("bad", [b"", b"x" * 1024])
def test_corrupt(tmp_path, bad):
    path = tmp_path / "mem.sqlite"
    path.write_bytes(bad)
    with pytest.raises(MemoryCorruptError):
        MemoryDB(path)
    assert path.read_bytes() == bad


def test_isolation_and_correction(tmp_path):
    store = MemoryStore()
    old = store.append_memory("work", "fact", "用甲", occurred_at="2001-01-01T00:00:00Z")
    assert old == store.append_memory("work", "fact", "用甲")
    assert store.list_memories("work")[0]["created_at"] != store.list_memories("work")[0]["occurred_at"]
    with pytest.raises(KeyError):
        store.correct_memory("chat", old, "换乙")
    with pytest.raises(sqlite3.IntegrityError), store.db.connection() as c:
        c.execute("UPDATE work_memories SET partition='chat'")
    with pytest.raises(ValueError):
        store.correct_memory("work", old, "")
    new = store.correct_memory("work", old, "换乙")
    assert store.get_timeline("work")[0]["supersedes_id"] == old
    assert store.get_timeline("work")[1]["status"] == "superseded"
    assert store.list_memories("chat") == []
    payload = store.export_json("work")
    with pytest.raises(ValueError):
        store.import_json("chat", payload)
    other = MemoryStore(tmp_path / "other.sqlite")
    other.append_memory("work", "event", "不清空")
    assert other.import_json("work", payload) == 2
    assert other.import_json("work", payload) == 0
    assert other.stats("work")["active"] == 2
    store.soft_delete("work", new)
    assert not store.list_memories("work")
    store.record_mood_state("work", "curious", occurred_at=(datetime.now(UTC)-timedelta(hours=1)).isoformat())
    assert store.get_recent_mood("work")["strength"] == pytest.approx(.5, abs=.001)


@pytest.mark.parametrize("fts", [True, False])
def test_recall_budget(fts):
    s = MemoryStore()
    s.append_memory("chat", "decision", "夜间深色模式私密")
    s.append_memory("work", "fact", "白天模式")
    mid = s.append_memory("work", "preference", "夜间启用深色模式" + "🌙" * 100, tags=["深色模式"])
    recall = MemoryRecall(s, use_fts=fts)
    result = recall.recall("深色模式", "work", max_bytes=123, max_items=1)
    assert result.ids == [mid] and len(result.text.encode()) <= 123
    assert result.backend == ("fts5" if fts else "lexical")
    assert json.loads(result.text)["id"] == mid and "私密" not in result.text
    assert not recall.recall("夜间", "work", max_bytes=10).ids


def test_stdio():
    def call(name, **params):
        return {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": "nekogravity_" + name, "arguments": params}}
    requests = [{"jsonrpc": "2.0", "id": 0, "method": "initialize"},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "method": "ping", "id": 1},
                {"jsonrpc": "2.0", "method": "tools/list", "id": 2},
                call("memory_append", partition="work", kind="decision", content="代码评审"),
                call("memory_search", partition="work", query="评审"),
                call("memory_status", partition="chat"),
                call("memory_timeline", partition="work", limit=True)]
    output = subprocess.run([sys.executable, "-S", "-m", "nekogravity.memory.mcp_server"],
        input="\n".join(map(json.dumps, requests)).encode(), capture_output=True, check=True, timeout=8)
    rows = list(map(json.loads, output.stdout.splitlines()))
    assert len(rows) == 7 and len(rows[2]["result"]["tools"]) == 6
    assert json.loads(rows[3]["result"]["content"][0]["text"]) in rows[4]["result"]["content"][0]["text"]
    assert rows[-1]["error"]["code"] == rows[-2]["error"]["code"] == -32602



def test_retention_and_bootstrap_restore(tmp_path):
    db = MemoryDB(tmp_path / "state.sqlite", retention=2)
    zero = next(json.loads(f.read_bytes())["id"] for f in db.backups.glob("*.json")
                if json.loads(f.read_bytes())["label"] == "before-v1")
    store = MemoryStore(db)
    store.append_memory("chat", "event", "保护当前库")
    undo = db.restore_backup(zero)
    assert not store.list_memories("chat")
    assert (db.backups / (undo + ".json")).is_file()
    db.restore_backup(undo)
    assert store.list_memories("chat")[0]["content"] == "保护当前库"
    for _ in range(6):
        db.create_backup()
    assert len(list(db.backups.glob("*.json"))) == len(list(db.backups.glob("*.sqlite3"))) == 2


def test_import_maps_existing_parent(tmp_path):
    a, b = MemoryStore(), MemoryStore(tmp_path / "merged.sqlite")
    first = a.append_memory("work", "fact", "旧结论")
    local = b.append_memory("work", "fact", "旧结论")
    a.correct_memory("work", first, "新结论")
    assert b.import_json("work", a.export_json("work")) == 1
    assert b.list_memories("work")[0]["supersedes_id"] == local
    assert b.stats("work") == {"active": 1, "superseded": 1, "deleted": 0}


def test_atomic_batch_and_validation():
    store = MemoryStore()
    with pytest.raises(ValueError):
        store.apply_batch("work", [dict(kind="event", content="先写"),
                                   dict(kind="fact", content="后失败", confidence=float("nan"))])
    assert not store.list_memories("work")
    with pytest.raises(ValueError):
        store.append_memory("work", "fact", "越权元数据", _status="deleted")
    with pytest.raises(ValueError):
        store.list_memories("chat UNION SELECT")
    with pytest.raises(ValueError):
        store.append_memory("work", "fact", "无时区", occurred_at="2026-01-01")



def test_database_without_fts_module(monkeypatch):
    original = sqlite3.connect

    class NoFTS(sqlite3.Connection):
        def execute(self, statement, *args, **kwargs):
            if "CREATE VIRTUAL TABLE" in statement:
                raise sqlite3.OperationalError("no such module: fts5")
            return super().execute(statement, *args, **kwargs)

    def connect(*args, **kwargs):
        return original(*args, **kwargs, factory=NoFTS)

    monkeypatch.setattr(sqlite3, "connect", connect)
    s = MemoryStore()
    mid = s.append_memory("work", "decision", "混合缩放处理负坐标")
    result = MemoryRecall(s).recall("负坐标", "work")
    assert result.backend == "lexical" and result.ids == [mid]


def test_mcp_remaining_tools():
    store = MemoryStore()
    store.save_persona("work", CARD, affinity=8)
    mid = store.append_memory("work", "decision", "旧策略")
    calls = [("memory_correct", dict(memory_id=mid, content="新策略")),
             ("memory_timeline", {"limit": 2}), ("memory_status", {}), ("persona_get", {})]
    requests = [dict(id=0, method="initialize", jsonrpc="2.0"),
                dict(method="notifications/initialized", jsonrpc="2.0")]
    for i, (name, args) in enumerate(calls, 1):
        requests.append(dict(jsonrpc="2.0", id=i, method="tools/call",
            params=dict(name="nekogravity_" + name, arguments=dict(partition="work", **args))))
    out = subprocess.run([sys.executable, "-S", "-m", "nekogravity", "mcp"],
                         input="\n".join(map(json.dumps, requests)).encode(), check=True,
                         capture_output=True, timeout=6)
    answers = [json.loads(json.loads(raw)["result"]["content"][0]["text"])
               for raw in out.stdout.splitlines()[1:]]
    assert answers[1][0]["id"] == answers[0] and answers[1][0]["supersedes_id"] == mid
    assert answers[2] == dict(active=1, superseded=1, deleted=0)
    assert answers[3]["card"] == CARD and answers[3]["affinity"] == 8

