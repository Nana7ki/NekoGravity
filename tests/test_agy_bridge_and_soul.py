import http.client
import json
import os
import secrets
import threading
import time
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from nekogravity.agy_bridge import (AgyBridge, AgyError, MODELS, PREFIX, TAG, planner_json,
                                    transcript_path)
from nekogravity.memory.store import MemoryStore
from nekogravity.sidecar import receive_once
from nekogravity.soul_engine import OFFLINE, SoulEngine, load_persona


@pytest.fixture
def rpc(tmp_path, monkeypatch):
    secret = secrets.token_urlsafe(32)
    state = SimpleNamespace(calls=[], status=200, rows=[], polls=0, stuck=False, model_failure=False,
                            answer={"ok": True}, authenticated=True, cid="local-test", brain=tmp_path)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            state.authenticated &= self.headers.get("X-Codeium-Csrf-Token") == secret
            kind = self.path.split("/")[-1]
            state.calls.append((kind, body))
            status, reply = state.status, {}
            conversation = kind.endswith("Conversation") or kind == "ListConversations"
            expected = "/product.v1.ConversationService/" if conversation else "/exa.language_server_pb.LanguageServerService/"
            valid = {
                "GetStatus": body == {}, "RetrieveUserQuotaSummary": body == {},
                "ListConversations": body == {"pageSize": 50, "includeArchived": False},
                "GetConversation": body == {"conversationId": state.cid},
                "DeleteConversation": body == {"conversationId": state.cid},
                "UpdateConversation": body == {"conversationId": state.cid,
                    "annotations": {"archived": True, "tags": [TAG]}},
                "CreateConversation": (set(body) == {"title", "model", "tags", "prompt"}
                    and body["title"].startswith(PREFIX) and body["model"] in MODELS and body["tags"] == [TAG]
                    and isinstance(body["prompt"], list) and len(body["prompt"]) == 1
                    and isinstance(body["prompt"][0], dict) and set(body["prompt"][0]) == {"text"}
                    and isinstance(body["prompt"][0]["text"], str)),
            }
            if not valid.get(kind) or self.path != expected + kind:
                status = 400
            elif kind == "ListConversations":
                reply = {"conversations": state.rows}
            elif kind == "RetrieveUserQuotaSummary":
                reply = {"response": {"description": "quota", "groups": [
                    {"displayName": "test", "description": "group", "buckets": [{
                        "bucketId": "daily", "displayName": "daily", "remainingFraction": .84,
                        "window": "DAY", "resetTime": "2030-01-01T00:00:00Z"}]}]}}
            elif kind == "CreateConversation":
                if state.model_failure and body["model"] == MODELS[0]:
                    status = 503
                else:
                    reply = {"conversation": {"id": state.cid, "metadata": {"tags": body["tags"],
                        "createTime": datetime.now(UTC).isoformat(), "rootConversationId": state.cid, "projectId": "project"},
                        "annotations": {"title": body["title"]}, "state": {"runState": "RUN_STATE_RUNNING"}}}
                    path = transcript_path(tmp_path, state.cid)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(json.dumps(dict(type="PLANNER_RESPONSE", content=json.dumps(state.answer))).encode())
            elif kind == "GetConversation":
                state.polls += 1
                run = "RUN_STATE_RUNNING" if state.stuck or state.polls == 1 else "RUN_STATE_IDLE"
                reply = {"id": body["conversationId"], "metadata": {"tags": [TAG]}, "annotations": {},
                         "state": {"runState": run, "summary": "", "updateTime": datetime.now(UTC).isoformat()}}
            elif kind not in ("GetStatus", "DeleteConversation", "UpdateConversation"):
                status = 404
            self.send_response(status)
            if status == 302:
                self.send_header("Location", "/must-never-follow")
            self.end_headers()
            try:
                self.wfile.write(json.dumps(reply if status == 200 else {"error": secret}).encode())
            except OSError:
                return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, args=(.015,), daemon=True)
    thread.start()
    state.address = f"127.0.0.1:{server.server_port}"
    state.secret = secret
    monkeypatch.setenv("ANTIGRAVITY_LS_ADDRESS", state.address)
    monkeypatch.setenv("ANTIGRAVITY_CSRF_TOKEN", secret)
    state.bridge = AgyBridge(brain=tmp_path, poll=.005)
    try:
        yield state
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.mark.parametrize("raw", ['{"a":1,"a":2}', '{"n":NaN}', '{"n":Infinity}', '{"n":1e9000}',
                                 '{"n":-Infinity}', '{"x":', '[]', 'null'])
def test_invalid_transcript(tmp_path, raw):
    path = tmp_path / "transcript.jsonl"
    path.write_bytes(json.dumps({"type": "PLANNER_RESPONSE", "content": raw}).encode())
    with pytest.raises(ValueError):
        planner_json(path)


def test_fence_and_partial(tmp_path):
    path = tmp_path / "transcript.jsonl"
    marker = chr(96)*3
    record = {"type": "PLANNER_RESPONSE", "content": marker + 'json\n{"ok":true}\n' + marker}
    rows = [dict(record, content='{"older":1}'), record, dict(record, content="bad", tool_calls=["call"])]
    path.write_bytes("\n".join(map(json.dumps, rows)).encode())
    assert planner_json(path) == {"ok": True}
    path.write_bytes(path.read_bytes()+b'\n{"type":')
    with pytest.raises(ValueError):
        planner_json(path)


@pytest.mark.parametrize("addr", ["https://example.invalid:8080", "127.0.0.2:80", "localhost:0",
    "http://user@127.0.0.1:22", "http://localhost:1/", "localhost:7?x", "localhost:7#x", "[::]:7",
    "localhost:65536", "localhost:80\n", "127.0.0.1:2/x"])
def test_address(addr):
    with pytest.raises(AgyError):
        AgyBridge().register_runtime_bridge(addr, secrets.token_hex(), 10, "sidecar")


@pytest.mark.parametrize("authority", ["127.0.0.1:20", "localhost:80", "[::1]:80"])
def test_reject_loopback_as_userinfo(authority):
    with pytest.raises(AgyError):
        AgyBridge().register_runtime_bridge(f"http://{authority}@host:123", secrets.token_hex(), 10, "sidecar")


def test_runtime_secret_and_ttl(rpc, monkeypatch):
    monkeypatch.delenv("ANTIGRAVITY_CSRF_TOKEN")
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    bridge = rpc.bridge
    bridge.register_runtime_bridge(rpc.address, rpc.secret, 1, "sidecar")
    assert bridge.is_connected() and rpc.authenticated
    assert rpc.secret not in repr(bridge) + repr(bridge._runtime)
    rpc.status = 302
    with pytest.raises(AgyError) as exc:
        bridge.probe_status()
    assert rpc.secret not in str(exc.value) and exc.value.__context__ is None
    assert len(rpc.calls) == 2
    rpc.status = 200
    bridge.register_runtime_bridge(rpc.address, rpc.secret, .01, "sidecar")
    time.sleep(.025)
    assert not bridge.is_connected()
    with pytest.raises(AgyError):
        bridge.register_runtime_bridge(rpc.address, rpc.secret, 10, "sidecar", pid=-1)
    bridge.register_runtime_bridge("[::1]:9000", rpc.secret, 1, "sidecar")
    assert bridge._runtime.host == "::1"


def test_controlled_handoff(rpc, monkeypatch):
    monkeypatch.delenv("ANTIGRAVITY_LS_ADDRESS")
    results = []
    workers = []

    def authorize(port, capability):
        def send():
            for auth in ("invalid", capability):
                client = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                client.request("POST", "/register", json.dumps(dict(address=rpc.address, token=rpc.secret,
                    ttl_seconds=30)), {"Authorization": "Bearer " + auth})
                results.append(client.getresponse().status)
                client.close()
        workers.append(threading.Thread(target=send))
        workers[-1].start()
    assert receive_once(rpc.bridge, plugin_pid=os.getpid(), authorize=authorize, timeout=3)
    workers[0].join()
    assert results == [403, 204]
    assert rpc.bridge.run_json_prompt("test")[1].source_channel == "sidecar_rpc"


def test_quota_and_activity(rpc):
    bucket = rpc.bridge.retrieve_quota_summary()["groups"][0]["buckets"][0]
    assert bucket["remainingFraction"] == .84 and "description" not in bucket
    assert rpc.bridge.get_conversation(rpc.cid)["id"] == rpc.cid
    now = datetime.now(UTC)
    for run, age, expected in [("RUNNING", 1, "working"), ("RUNNING", 30, "thinking"),
                               ("IDLE", 100, "idle"), ("IDLE", 5000, "sleeping")]:
        row = {"id": "example", "state": {"runState": "RUN_STATE_"+run,
               "updateTime": (now-timedelta(seconds=age)).isoformat()}}
        rpc.rows = [row, dict(row, annotations={"tags": [TAG]})]
        assert len(rpc.bridge.list_conversations()) == 1
        assert rpc.bridge.infer_active_activity(now=now) == expected


def test_timeout_cleanup(rpc):
    rpc.stuck = True
    with pytest.raises(AgyError):
        rpc.bridge.run_json_prompt("test", timeout=.18, retries=0)
    assert rpc.calls[-1] == ("DeleteConversation", {"conversationId": rpc.cid})


def test_archived_and_fallback(rpc):
    rpc.model_failure = True
    result, trace = rpc.bridge.run_json_prompt("test", keep_archived=True)
    assert result["ok"] and trace.model_used == MODELS[1]
    assert rpc.calls[-1][0] == "UpdateConversation" and rpc.calls[-1][1]["annotations"]["archived"]
    assert trace.warnings == ["inference_attempt_failed"]


def test_demo(tmp_path):
    store = MemoryStore()
    engine = SoulEngine(AgyBridge(brain=tmp_path), store)
    reply = engine.respond("hello")
    assert reply.demo_mode and reply.reply_text == OFFLINE and reply.memory_delta == []
    assert reply.trace.source_channel == "demo_offline" and reply.trace.demo_mode
    assert store.stats("chat")["active"] == 0 and store.get_recent_mood("chat") is None
    with pytest.raises(PermissionError):
        engine.respond(event="screen", screen_summary="withheld")
    for card in ("starlight_mochi", "cozy_cocoa", "sage_matcha"):
        assert load_persona(card)["id"] == card


def test_engine_isolation(rpc):
    store = MemoryStore()
    mid = store.append_memory("work", "decision", "确认切片基线")
    fake = store.append_memory("chat", "fact", "私密切片")
    delta = dict(partition="work", content="使用统一基线", confidence=.96, tags=["切片"], kind="fact")
    rpc.answer = dict(reply_text="基线", action="peek", mood="curious", cited_memory_ids=[mid, fake],
                      memory_delta=[delta, dict(delta, confidence=.1), dict(delta, partition="chat")])
    engine = SoulEngine(rpc.bridge, store)
    reply = engine.respond("切片", partition="work")
    assert not reply.demo_mode and reply.cited_memory_ids == [mid]
    assert reply.trace.source_channel == "env_rpc" and "unverified_citation" in reply.trace.warnings
    assert reply.trace.memory_ids_used == [mid] and len(reply.trace.memory_ids_added) == 1
    assert len(reply.trace.verification_hash) == 64
    assert store.stats("work")["active"] == 2 and store.stats("chat")["active"] == 1
    assert store.get_recent_mood("work")["mood"] == "curious"
    create = next(b for method, b in rpc.calls if method == "CreateConversation")
    assert create["title"].startswith(PREFIX) and TAG in create["tags"]
    assert mid in create["prompt"][0]["text"] and fake not in create["prompt"][0]["text"] and "私密" not in create["prompt"][0]["text"]
    assert rpc.calls[-1][0] == "DeleteConversation" and rpc.authenticated
    rpc.answer["mood"] = "unrecognized"
    with pytest.raises(AgyError):
        engine.respond("切片", partition="work")
    assert store.stats("work")["active"] == 2



def test_serial_inference(rpc):
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=3) as pool:
        outcomes = list(pool.map(rpc.bridge.run_json_prompt, ["one", "two", "three"]))
    assert all(result == {"ok": True} for result, _ in outcomes)
    transitions = [kind for kind, body in rpc.calls if kind != "GetConversation"]
    assert transitions == ["CreateConversation", "DeleteConversation"] * 3


def test_sidecar_process_revocation(rpc, monkeypatch):
    monkeypatch.delenv("ANTIGRAVITY_LS_ADDRESS")
    alive = [True]
    bridge = AgyBridge(brain=rpc.brain, alive=lambda pid: alive[0])
    bridge.register_runtime_bridge(rpc.address, rpc.secret, 60, "sidecar")
    assert bridge.is_connected()
    alive[0] = False
    assert not bridge.is_connected() and bridge._runtime is None
    with pytest.raises(AgyError):
        bridge.register_runtime_bridge(rpc.address, rpc.secret, 60, "sidecar")


def test_no_auth_echo_in_answer(rpc, monkeypatch):
    monkeypatch.setattr("nekogravity.agy_bridge.planner_json", lambda path: {"leak": rpc.secret})
    with pytest.raises(AgyError) as exc:
        rpc.bridge.run_json_prompt("test", retries=0, timeout=.5)
    assert rpc.secret not in str(exc.value) + repr(rpc.bridge.last_trace)
    assert rpc.calls[-1][0] == "DeleteConversation"


def test_guarded_input_and_duplicate_write(rpc):
    store = MemoryStore()
    engine = SoulEngine(rpc.bridge, store)
    delta = dict(partition="work", content="新决定", confidence=.9, tags=[], kind="decision")
    rpc.answer = dict(reply_text="收到", mood="happy", action="happy", memory_delta=[delta], cited_memory_ids=[])
    value = secrets.token_hex(20)
    first = engine.respond("api_key=" + value, event="screen", partition="work",
                           screen_authorized=True, screen_summary="审核中")
    second = engine.respond("新决定", partition="work")
    assert len(first.trace.memory_ids_added) == 1 and not second.trace.memory_ids_added
    first_prompt = next(data["prompt"][0]["text"] for kind, data in rpc.calls if kind == "CreateConversation")
    assert value not in first_prompt and "审核中" in first_prompt


@pytest.mark.parametrize("kind,body", [
    ("CreateConversation", {"metadata": {"title": PREFIX}, "annotations": {"tags": [TAG]}, "prompt": "x"}),
    ("CreateConversation", {"title": PREFIX, "tags": [TAG], "model": MODELS[0], "prompt": "x"}),
    ("GetConversation", {"id": "local-test"}), ("DeleteConversation", {"id": "local-test"}),
    ("UpdateConversation", {"id": "local-test"}), ("ListConversations", {}),
])
def test_wire_rejects_legacy(rpc, kind, body):
    conn = http.client.HTTPConnection(rpc.address, timeout=2)
    conn.request("POST", "/product.v1.ConversationService/"+kind, json.dumps(body),
                 {"X-Codeium-Csrf-Token": rpc.secret})
    assert conn.getresponse().status == 400
    conn.close()


def test_legacy_guard_blocks_before_post(rpc):
    rpc.bridge.builder = lambda *_: {"metadata": {"title": PREFIX}, "annotations": {"tags": [TAG]}}
    with pytest.raises(AgyError):
        rpc.bridge.run_json_prompt("test")
    assert not rpc.calls
