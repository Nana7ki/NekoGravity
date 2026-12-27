"""MCP stdio. Start one process per authorized partition, defaulting to work."""
import argparse
import sqlite3
import sys
from dataclasses import asdict
from typing import Any

from .. import __version__
from ..common import dumps, strict_json
from ..config import partition_name
from .recall import MemoryRecall
from .store import KINDS, MemoryStore

PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
TEXT = dict(type="string", minLength=1, maxLength=8192)
LIMIT = dict(type="integer", minimum=1, maximum=100)
SPEC = {
    "memory_search": ("Recall active memories", {"query": TEXT, "max_items": LIMIT,
        "max_bytes": dict(type="integer", minimum=1, maximum=32768)}, ["query"]),
    "memory_append": ("Record a memory", {"kind": dict(type="string", enum=list(KINDS)),
        "content": TEXT, "tags": dict(type="array", items=TEXT, maxItems=32),
        "confidence": dict(type="number", minimum=0, maximum=1), "occurred_at": TEXT}, ["kind", "content"]),
    "memory_correct": ("Supersede an active memory", {"memory_id": TEXT, "content": TEXT},
                       ["memory_id", "content"]),
    "memory_timeline": ("Read timeline including correction history", {"limit": LIMIT}, []),
    "memory_status": ("Count by status", {}, []),
    "persona_get": ("Read the active persona", {}, []),
}


def validate(value: Any, rule: dict) -> None:
    """Validate the subset of JSON Schema advertised by this service."""
    kind = rule["type"]
    accepted = {"string": (str,), "number": (int, float), "integer": (int,),
                "array": (list,), "object": (dict,)}
    if type(value) not in accepted[kind] or ("enum" in rule and value not in rule["enum"]):
        raise ValueError
    if kind == "object":
        props = rule["properties"]
        if value.keys() - props.keys() or not set(rule["required"]) <= value.keys():
            raise ValueError
        for k, v in value.items():
            validate(v, props[k])
    elif kind == "array":
        if len(value) > rule["maxItems"]:
            raise ValueError
        for item in value:
            validate(item, rule["items"])
    elif kind == "string":
        if not rule.get("minLength", 0) <= len(value) <= rule.get("maxLength", 8192):
            raise ValueError
    elif not rule["minimum"] <= value <= rule["maximum"]:
        raise ValueError


class Server:
    def __init__(self, store: MemoryStore | None, partition: str = "work") -> None:
        self.store, self.ready = store, False
        self.initialized = False
        self.tools = {"nekogravity_" + name: dict(name="nekogravity_" + name, description=desc,
            inputSchema=dict(type="object", additionalProperties=False, properties={
                "partition": dict(type="string", enum=[partition_name(partition)]), **props},
                required=["partition", *required])) for name, (desc, props, required) in SPEC.items()}

    def invoke(self, name: str, args: dict) -> Any:
        """Check partition and shape before dispatching a tool call."""
        validate(args, self.tools[name]["inputSchema"])
        if self.store is None:
            from ..server.client import call
            return call("mcp",dict(name=name,args=args,partition=args["partition"]))["result"]
        actions = {
            "nekogravity_memory_search": lambda: asdict(MemoryRecall(self.store).recall(**args)),
            "nekogravity_memory_append": lambda: self.store.append_memory(**args, source_origin="agy_main"),
            "nekogravity_memory_correct": lambda: self.store.correct_memory(**args, source_origin="agy_main"),
            "nekogravity_memory_timeline": lambda: self.store.get_timeline(**args),
            "nekogravity_memory_status": lambda: self.store.stats(**args),
            "nekogravity_persona_get": lambda: self.store.get_active_persona(**args),
        }
        return actions[name]()

    def handle(self, msg: Any) -> dict | None:
        """Return a JSON-RPC response, or None for a notification."""
        base = {"jsonrpc": "2.0", "id": None}

        def error(code: int, message: str) -> dict:
            return dict(base, error=dict(code=code, message=message))

        if (not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0"
                or not isinstance(msg.get("method"), str)
                or ("id" in msg and type(msg["id"]) not in (int, str))):
            return error(-32600, "Invalid Request")
        method = msg["method"]
        if "id" not in msg:
            if method == "notifications/initialized" and self.initialized:
                self.ready = True
            return None
        base["id"] = msg["id"]
        params = msg.get("params", {})
        if not isinstance(params, dict):
            return error(-32602, "Invalid params")
        if method == "initialize":
            version = params.get("protocolVersion")
            self.initialized = True
            return dict(base, result=dict(protocolVersion=version if version in PROTOCOLS else PROTOCOLS[0],
                        capabilities={"tools": {}}, serverInfo=dict(name="nekogravity", version=__version__)))
        if method == "ping":
            return dict(base, result={})
        if not self.ready:
            return error(-32002, "Not initialized")
        if method == "tools/list":
            return dict(base, result=dict(tools=list(self.tools.values())))
        if method == "tools/call":
            try:
                result = self.invoke(params["name"], params.get("arguments", {}))
                return dict(base, result=dict(content=[dict(type="text", text=dumps(result))], isError=False))
            except (ValueError, KeyError, TypeError, UnicodeError, OverflowError):
                return error(-32602, "Invalid tool or arguments")
            except (RuntimeError, OSError, sqlite3.Error):
                return dict(base, result=dict(content=[dict(type="text", text="storage unavailable")], isError=True))
        return error(-32601, "Method not found")


def main(argv: list[str] | None = None) -> None:
    """Serve one explicitly scoped stdio session until end of input."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--partition", choices=("work", "chat"), default="work")
    from ..server.client import control_session
    p = parser.parse_args(argv).partition
    with control_session():
        _serve(Server(None, p))


def _serve(server):
    while raw := sys.stdin.buffer.readline(1_048_577):
        try:
            if len(raw) > 1_048_576:
                while raw and not raw.endswith(b"\n"):
                    raw = sys.stdin.buffer.readline(1_048_577)
                raise ValueError
            reply = server.handle(strict_json(raw))
            if reply is None:
                continue
            encoded = dumps(reply).encode()
        except (ValueError, RecursionError):
            encoded = b'{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}'
        sys.stdout.buffer.write(encoded + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()

