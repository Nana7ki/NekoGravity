"""Domain routes. No HTTP primitives and no UI-side persistence."""
import os
import re
import threading
import time
from pathlib import Path

from ..agy_bridge import AgyBridge, AgyError
from ..common import checked_id, dumps, strict_json, uid
from ..config import DEFAULT_PERSONA, MODELS, PERSONAS, ROOT, partition_name
from ..config import channel_display_name, display_labels, model_display_name
from ..hooks.consolidator import Consolidator
from ..memory.db import MemoryDB
from ..memory.mcp_server import Server as MCP
from ..memory.store import KINDS, MemoryStore, validate_persona
from ..redactor import prepare_directory, redact
from ..soul_engine import SoulEngine, load_persona
from ..vault.manager import VaultManager
from .library import Catalog
from .riddle import Riddle

PARTITIONS = ("chat", "work")


def public_item(row):
    data = row.copy()
    relative = data.pop("original_relative", None)
    location = data.pop("original_dir", None)
    if relative:
        location = ROOT / relative
    if location:
        path = Path(location) / data["name"]
        data["original_path"] = ("./" + path.relative_to(ROOT).as_posix() if path.is_relative_to(ROOT)
                                 else _display_path(path))
    return data


def _display_path(path):
    home = Path.home()
    if path.is_relative_to(home):
        return "~/" + path.relative_to(home).as_posix()
    return "…/" + redact(path.parent.name) + "/" + path.name


def desktop():
    if os.name == "nt":
        import ctypes
        buffer = ctypes.create_unicode_buffer(32768)
        if ctypes.windll.shell32.SHGetFolderPathW(None, 0x10, None, 0, buffer):
            raise OSError("desktop unavailable")
        return Path(buffer.value)
    return Path.home() / "Desktop"


def required_text(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 4096:
        raise ValueError("invalid text")
    return value


class API:
    def __init__(self, root, bridge=None):
        self.root = root = prepare_directory(root)
        self.catalog = Catalog(root)
        self.store = MemoryStore(MemoryDB(root / "memory.sqlite3"))
        self.vault = VaultManager(root / "vault")
        self.bridge = bridge or AgyBridge()
        self.models()
        self.engine = SoulEngine(self.bridge, self.store)
        self.consolidator = Consolidator(self.bridge, self.store, root / "pending")
        self.game = Riddle(self.store, self.bridge)
        self.presets = {p.stem: load_persona(p.stem) for p in sorted(PERSONAS.glob("*.json"))}
        self.started = time.monotonic()
        self.write = threading.RLock()
        self.probe = threading.Lock()
        self.preferences = threading.Lock()
        self.trace = None
        self.health = None
        self.busy = False

    @property
    def settings(self):
        return self.catalog.settings

    def models(self):
        first = self.settings.model
        self.bridge.models = (first, *(m for m in MODELS if m != first))

    def heartbeat(self):
        channel = self.bridge.channel()
        with self.probe:
            now = time.monotonic()
            if self.health and self.health[0] == channel and now - self.health[1] < 4:
                return self.health[2]
            connected = channel != "demo_offline" and self.bridge.is_connected()
            result = dict(connected=connected, demo_mode=not connected, activity="idle",
                          channel=channel if connected else "demo_offline", quota=None, warnings=[])
            if connected:
                try:
                    result["activity"] = self.bridge.infer_active_activity()
                except AgyError:
                    result["warnings"].append("activity_unavailable")
                try:
                    groups = self.bridge.retrieve_quota_summary()["groups"]
                    result["quota"] = {"groups": [dict(displayName=redact(g.get("displayName", "")),
                        buckets=[{k: redact(v) if isinstance(v, str) else v for k, v in b.items()
                            if k in ("bucketId", "displayName", "description", "window", "remainingFraction", "resetTime")
                            and type(v) in (str, float, int)} for b in g["buckets"] if isinstance(b, dict)])
                        for g in groups]}
                except (AgyError, TypeError):
                    result["warnings"].append("quota_unavailable")
            self.health = channel, now, result
            return result

    def active(self, p):
        row = self.store.get_active_persona(p)
        return row["card"] if row else self.presets[DEFAULT_PERSONA]

    def status(self):
        health = self.heartbeat()
        latest = self.trace
        mood = self.store.get_recent_mood(latest["partition"] if latest else "chat")
        settings, persona = self.settings, self.active("chat")
        return dict(**health, uptime=int(time.monotonic()-self.started), settings=settings.model_dump(),
                    model=settings.model, skin=settings.skin, persona=persona,
                    source_channel=health["channel"], channel_label=channel_display_name(health["channel"]),
                    model_label=model_display_name(settings.model), labels=display_labels(),
                    active_skin=settings.skin, active_persona=persona["id"],
                    mood=(mood or {}).get("mood", "idle"), thinking=self.busy, trace=latest,
                    memories={p: self.store.stats(p) for p in PARTITIONS}, vault=self.vault.stats())

    def personas(self, method, name, body):
        p = partition_name(body.get("partition", "chat"))
        active = self.active(p)["id"]
        cards = self.presets | {x["card"]["id"]: x["card"] for x in self.store.list_personas(p)}
        if method == "GET" and name == "personas":
            return dict(active=active, presets=list(self.presets), items=list(cards.values()))
        if method == "DELETE" and name.startswith("personas/"):
            key = checked_id(name.split("/")[1])
            if key in self.presets or key == active:
                raise PermissionError
            with self.store.db.connection() as db:
                if not db.execute(f"DELETE FROM {p}_personas WHERE id=? AND partition=?", (key, p)).rowcount:
                    raise KeyError
            return {"deleted": key}
        if method == "POST" and name == "personas/activate":
            card = cards[checked_id(body["id"])]
            self.store.save_persona(p, card)
            return card
        if method == "POST" and name == "personas":
            raw = body["card"].copy()
            raw.setdefault("id", uid())
            card = validate_persona(raw)
            if (card != raw or card["id"] in self.presets or len(card["name"]) > 32 or
                    re.search(r"(?:[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)|[\x00-\x08])",
                              " ".join(card.values()))):
                raise ValueError("private or invalid card")
            self.store.save_persona(p, card, active=card["id"] == active)
            return card
        raise KeyError

    def memories(self, method, name, b):
        store, db = self.store, self.store.db
        if name == "memories/backups":
            if method == "POST":
                return {"id": db.create_backup()}
            if method == "GET":
                with db.connection():
                    rows = [strict_json(f.read_bytes()) for f in db.backups.glob("*.json")]
                return {"items": sorted(rows, key=lambda r: r["at"], reverse=True)}
        restore = re.fullmatch(r"memories/backups/([a-f0-9]{32})/restore", name)
        if method == "POST" and restore:
            undo = db.restore_backup(restore[1])
            self.trace = None
            self.game.games.clear()
            return {"undo_snapshot_id": undo}
        if method == "GET" and name in ("memories", "memories/export"):
            part = b.get("partition", "all")
            partitions = PARTITIONS if part == "all" else (partition_name(part),)
            if name.endswith("export"):
                return {p: strict_json(store.export_json(p)) for p in partitions}
            q, kind = b.get("q", "").strip().casefold(), b.get("kind")
            if kind and kind not in KINDS:
                raise ValueError
            status = None if b.get("history") == "1" else "active"
            rows = [r for p in partitions for r in store.list_memories(p, status=status)
                    if (not kind or kind == r["kind"]) and q in (r["content"]+" "+" ".join(r["tags"])).casefold()]
            return {"items": sorted(rows, key=lambda r: r["occurred_at"], reverse=True)}
        p = partition_name(b["partition"])
        if name == "memories" and method == "POST":
            return {"id": store.append_memory(p, b["kind"], b["content"], tags=b.get("tags"),
                        confidence=b.get("confidence", 1), occurred_at=b.get("occurred_at"))}
        item = re.fullmatch(r"memories/([\w-]+)(/correct)?", name)
        if item:
            if method == "DELETE" and not item[2]:
                store.soft_delete(p, item[1])
                result = item[1]
            elif method == "POST" and item[2]:
                result = store.correct_memory(p, item[1], b["content"])
            else:
                raise KeyError
            self.trace = None
            self.game.games.clear()
            return {"id": result}
        raise KeyError

    def think(self, name, b):
        if name.startswith("game/"):
            result = self.game.play(name.rsplit("/", 1)[-1], b)
        else:
            include = b.get("include_screen", False)
            if type(include) is not bool or (not include and "screen" in b):
                raise ValueError
            summary = None
            if include:
                if not self.settings.screen_enabled:
                    raise PermissionError
                screen = b.get("screen", {})
                if (not isinstance(screen, dict) or set(screen) != {"width", "height", "brightness"}
                        or not all(type(v) is int and 0 <= v <= 65535 for v in screen.values())
                        or screen["brightness"] > 255 or not screen["width"] or not screen["height"]):
                    raise ValueError("capture required")
                summary = "当前窗口尺寸及缩略图平均亮度，未提供图像或内容 " + dumps(screen)
            event = "chat" if name == "chat" else b["event"]
            text = b.get("text", "")
            if event == "chat" or text:
                required_text(text)
            p = partition_name(b.get("partition", self.active("chat").get("default_partition", "chat")))
            result = self.engine.respond(text, event=event, partition=p, screen_authorized=include,
                                         screen_summary=summary).model_dump()
        self.trace = result.get("trace")
        return result

    def admin(self, b):
        """Additional native-only operations for CLI compatibility."""
        action = b["action"]
        if action == "history":
            return self.vault.history()
        if action == "vault-status":
            return {"state": self.vault.ledger_state()}
        if action == "spit":
            return self.vault.spit_out(b.get("item_id"), b.get("target_dir"),
                                       operation_id=checked_id(b["operation_id"]))
        if action == "backup":
            return dict(snapshot_id=self.store.db.create_backup(b["label"]))
        if action == "consolidate":
            return self.consolidator._drain()
        if action == "ask":
            engine = SoulEngine(self.bridge, self.store, b["persona"])
            result = engine.respond(b["text"], partition=b["partition"]).model_dump()
            self.trace = result["trace"]
            return result
        raise ValueError("unsupported administrative operation")

    def dispatch(self, method, name, b):
        if method == "GET":
            if name == "status":
                return self.status()
            if name == "settings":
                return self.settings.model_dump() | {"models": list(MODELS)}
            if name == "skins":
                return dict(active=self.settings.skin, items=[s.model_dump() for s in self.catalog.skins.values()])
            if name == "vault":
                return {"items": [public_item(r) for r in self.vault.search(b.get("q", ""))]}
        if method == "POST" and name in ("sidecar/register", "sidecar/heartbeat"):
            self.bridge.register_runtime_bridge(b["address"], b["token"], 90, "sidecar", pid=b["pid"])
            self.health = None
            return {"registered": True, "ttl_seconds": 90}
        if method == "POST" and name == "settings" and "screen_enabled" in b:
            # A concurrent inference never delays revocation.
            if b["screen_enabled"] is True and b.get("confirm_screen") is not True:
                raise PermissionError
        if method == "POST" and name == "hooks/event":
            from ..hooks.hook_entry import _skip, _recall
            if _skip(b):
                return {}
            if b["event"] == "SessionStart":
                return {"context": _recall().decode()}
            if b["event"] == "Stop":
                cid = checked_id(b["id"])
                if redact(cid) != cid:
                    raise ValueError
                queue = self.root / "pending"
                queue.mkdir(exist_ok=True)
                (queue / f"{cid}.{uid()}.stop").touch(exist_ok=False)
                return {}
            raise ValueError
        if name == "settings" and method == "POST":
            with self.preferences:
                new = self.catalog.update({k: v for k, v in b.items() if k != "confirm_screen"})
                self.models()
                return new
        if name == "skins/activate" and method == "POST":
            with self.preferences:
                return self.catalog.update({"skin": checked_id(b["id"])}, skin=True)
        if name.startswith("vault/") and method == "POST":
            if name == "vault/verify":
                return self.vault.verify_integrity()
            op = checked_id(b["operation_id"])
            if name == "vault/swallow":
                rows = self.vault.swallow_files(b["paths"], b.get("mode", "copy"), operation_id=op)
                return {"items": [public_item(r) for r in rows]}
            if name == "vault/spit":
                target = b.get("target", "original")
                if target not in ("desktop", "original", "returned"):
                    raise ValueError
                dest = desktop() if target == "desktop" else ":original:" if target == "original" else None
                return self.vault.spit_out(b.get("item_id"), dest, operation_id=op)
        with self.write:
            if name.startswith("personas"):
                return self.personas(method, name, b)
            if name.startswith("memories"):
                return self.memories(method, name, b)
            if method == "POST":
                if name == "admin":
                    return self.admin(b)
                if name == "skins/validate":
                    return self.catalog.validate(b)
                if name == "mcp":
                    return {"result": MCP(self.store, b["partition"]).invoke(b["name"], b["args"])}
                if name in ("chat", "interact", "game/riddle/start", "game/riddle/answer"):
                    self.busy = True
                    try:
                        return self.think(name, b)
                    finally:
                        self.busy = False
        raise KeyError
