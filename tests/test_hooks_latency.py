import asyncio
import json
import subprocess
import sys
import time

import pytest

from nekogravity.agy_bridge import AgyError, SoulTrace, transcript_path
from nekogravity.config import ROOT, data_dir
from nekogravity.hooks.consolidator import Consolidator
from nekogravity.memory.store import MemoryStore


def run_hook(kind, **fields):
    event = json.dumps(dict(hook_event_name=kind, conversation_id="session", **fields)).encode()
    start = time.perf_counter()
    proc = subprocess.run([sys.executable, "-S", str(ROOT / "nekogravity/hooks/hook_entry.py")],
                          input=event, capture_output=True, check=True, timeout=3)
    return (time.perf_counter() - start) * 1000, proc.stdout


@pytest.mark.parametrize("kind", ["Stop", "SessionStart"])
def test_latency_budget(kind):
    s = MemoryStore()
    s.append_memory("chat", "fact", "隔离标识")
    for i in range(15):
        s.append_memory("work", "event", str(i) + "中文🌙" * 98)
    elapsed, raw = run_hook(kind)
    print(f"{kind} {elapsed:.1f} ms, {len(raw)} bytes")
    assert elapsed < 150
    if kind == "Stop":
        assert len(list((data_dir() / "pending").glob("*.stop"))) == 1
        assert not raw
    else:
        assert 1000 < len(raw) < 1500 and "隔离标识" not in raw.decode()
        assert "中文" in raw.decode()


@pytest.mark.parametrize("fields", [{"annotations": {"tags": ["nekogravity-soul"]}},
                                     {"title": "__nekogravity_internal"}, {"private": True},
                                     {"partition": "chat"}, {"metadata": {"isPrivate": True}}])
def test_private(fields):
    MemoryStore().append_memory("work", "fact", "禁止输出")
    assert run_hook("Stop", **fields)[1] == run_hook("SessionStart", **fields)[1] == b""
    assert not (data_dir() / "pending").exists()


def test_async_cursor_and_retry(tmp_path):
    class Bridge:
        brain = tmp_path
        calls = 0
        fail = False

        def get_conversation(self, cid):
            if self.fail:
                raise AgyError
            return {"id": cid}

        def run_json_prompt(self, prompt, **kwargs):
            self.calls += 1
            assert "工作决定" in prompt
            return {"memory_delta": [dict(partition="work", kind="decision", confidence=.9,
                                          content="工作决定", tags=[])]}, SoulTrace("env_rpc", "work")
    bridge = Bridge()
    path = transcript_path(tmp_path, "session")
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"type": "USER_INPUT", "content": "工作决定"}) + "\n")
    store = MemoryStore()
    worker = Consolidator(bridge, store)
    for expected in ("advanced", "unchanged"):
        run_hook("Stop")
        assert asyncio.run(worker.run_once()) == [expected]
    assert bridge.calls == 1 and store.stats("work")["active"] == 1
    bridge.fail = True
    run_hook("Stop")
    assert asyncio.run(worker.run_once()) == ["retry"]
    assert asyncio.run(worker.run_once()) == ["backoff"]



def test_private_transcript_stops_before_inference(tmp_path):
    class Bridge:
        brain = tmp_path

        def get_conversation(self, cid):
            return {"id": cid, "metadata": {"visibility": "private"}}

        def run_json_prompt(self, *args, **kwargs):
            raise AssertionError("private transcript reached inference")

    store = MemoryStore()
    run_hook("Stop")
    assert asyncio.run(Consolidator(Bridge(), store).run_once()) == ["excluded"]
    assert store.stats("work")["active"] == 0

