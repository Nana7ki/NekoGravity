"""Live HTTP and isolated transcript regressions for the desktop and console contracts."""
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from nekogravity.agy_bridge import AgyError
from nekogravity.common import dumps
from nekogravity.config import (DEFAULT_SKIN, MODELS, ROOT, channel_display_name,
                                model_display_name)
from nekogravity.memory.recall import MemoryRecall
from nekogravity.memory.store import MemoryStore
from nekogravity.redactor import check_path
from nekogravity.server.client import call
from nekogravity.server.daemon import Daemon
from nekogravity.skins.schema import REQUIRED
from nekogravity.soul_engine import Reply, SoulEngine, load_persona
from nekogravity.vault.manager import VaultManager
from test_agy_bridge_and_soul import rpc
from test_daemon_and_web_api import server, wire


@pytest.mark.parametrize("suffix", ["Local/NekoGravity", "Roaming/NekoGravity", "Local/Temp"])
def test_safe_appdata_daemon_and_ingestion(tmp_path, suffix):
    root = tmp_path / "AppData" / suffix
    with Daemon(0, root=root) as d:
        assert check_path(root, directory=True) == root
        assert d.api.status()["source_channel"] == "demo_offline"
        file = root / "便签.txt"
        file.write_bytes(b"hello")
        assert check_path(file) == file
        assert d.api.vault.swallow_files([file], operation_id="safe")
        assert d.api.vault.verify_integrity()["ok"]


@pytest.mark.parametrize("name", [
    "Google/Chrome/Default/Preferences", "Google/Chrome Beta/Preferences",
    "mICROSoft/EdGe/x", "Mozilla/Firefox/x", "BraveSoftware/x", "Cookies",
    "Login Data-journal", "Web Data-wal", "Local Storage/x", "Session Storage/x",
    "Credentials/token", ".ssh/config", ".env.local", "System32/x", "Windows/x",
    "backup.PFX", "private.key.bak", "cookies.sqlite", "Microsoft/Protect/keys",
])
def test_sensitive_even_below_temp(tmp_path, name):
    path = tmp_path / "AppData/Local/Temp" / name
    with pytest.raises(ValueError):
        VaultManager(path / "data")
    assert not path.exists()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"untouched")
    with pytest.raises(ValueError):
        check_path(path)
    with pytest.raises(ValueError):
        VaultManager(tmp_path / "vault").swallow_files([path], mode="move", operation_id="reject")
    assert path.read_bytes() == b"untouched"


@pytest.mark.parametrize("fts", [True, False])
def test_chinese_short_query_and_recent_budget(fts):
    store = MemoryStore()
    recall = MemoryRecall(store, use_fts=fts)
    foreign = store.append_memory("work", "preference", "推荐喝什么")
    key = store.append_memory("chat", "preference", "最爱喝手冲耶加雪菲咖啡", confidence=.7)
    store.append_memory("chat", "mood", "很久以前", confidence=.69)
    store.append_memory("chat", "decision", "重要节点")
    old = store.append_memory("chat", "event", "图书角开幕")
    corrected = store.correct_memory("chat", old, "花园开放", occurred_at="2000-01-01T00:00:00Z")
    gone = store.append_memory("chat", "fact", "已经删除")
    store.soft_delete("chat", gone)
    result = recall.recall("刚调试完并发锁，推荐点喝的？", "chat")
    assert set(result.ids) == {corrected, key}
    assert foreign not in result.text
    assert "recency_fallback" in result.text
    assert recall.recall("随便聊聊", "chat").ids == [corrected, key]
    assert recall.recall("咖啡", "chat", max_items=1).ids == [key]
    assert recall.recall("喝", "chat", max_items=1).ids == [key]
    assert not recall.recall("随便聊聊", "work").ids
    assert recall.recall("喝", "work").ids == [foreign]
    store.append_memory("chat", "fact", '星🌟"\\' * 130)
    for budget in (0, 30, 85, 93, 128, 303, 3350):
        match = recall.recall("随便聊聊", "chat", max_bytes=budget, max_items=2)
        assert len(match.text.encode()) <= budget and len(match.ids) <= 2
        for line in match.text.splitlines():
            assert json.loads(line)["reason"] == "recency_fallback"


@pytest.mark.parametrize("mood,expected", [("happy", "happy"), ("shy", "peek"), ("proud", "happy"),
                                            ("work", "work"), ("sleep", "sleep")])
def test_persona_normalized_on_wire(rpc, mood, expected):
    store = MemoryStore()
    card = load_persona("sage_matcha")
    store.save_persona("chat", card)
    mid = store.append_memory("chat", "preference", "最爱喝手冲耶加雪菲咖啡")
    hidden = store.append_memory("work", "fact", "并发锁")
    sentence = "递上一杯温热的冰镇苏打水或抹茶拿铁，尾巴轻轻卷过手腕" * 5
    rpc.answer = dict(reply_text="来杯手冲吧", mood=mood, action=sentence, cited_memory_ids=[mid])
    r = SoulEngine(rpc.bridge, store).respond("刚调试完并发锁，推荐点喝的？")
    assert r.action == expected and r.action in REQUIRED and "action_normalized" in r.trace.warnings
    assert sentence not in r.model_dump_json()
    assert r.trace.memory_ids_used == [mid] and r.trace.memory_summaries[0]["reason"] == "recency_fallback"
    prompt = next(body["prompt"][0]["text"] for kind, body in rpc.calls if kind == "CreateConversation")
    assert prompt.startswith("本轮唯一角色覆盖契约") and "|".join(REQUIRED) in prompt
    assert hidden not in prompt and json.loads(prompt.splitlines()[-1])["persona"] == card
    assert Reply.model_json_schema()["properties"]["action"]["enum"] == list(REQUIRED)
    rpc.answer["action"] = {"unknown": "idle"}
    with pytest.raises(AgyError):
        SoulEngine(rpc.bridge, store).respond("测试")


def test_status_public_labels(server):
    assert list(map(model_display_name, MODELS)) == ["轻量闪思", "星辰 Hydrogen", "疾风 Flash", "明月 Helium"]
    assert [channel_display_name(c) for c in ("demo_offline", "env_rpc", "sidecar_rpc")] == [
        "未连接 · 演示态", "AGY 直连", "插件桥接"]
    call("personas/activate", {"id": "sage_matcha"})
    for model in MODELS:
        call("settings", {"model": model})
        s = call("status")
        assert s["active_skin"] == s["skin"] == DEFAULT_SKIN
        assert s["active_persona"] == s["persona"]["id"] == "sage_matcha"
        assert s["source_channel"] == s["channel"] and not s["connected"] and s["activity"] == "idle"
        assert s["channel_label"] == s["labels"]["channels"][s["channel"]]
        assert s["model"] == model and s["model_label"] == s["labels"]["models"][model]


@pytest.fixture
def puzzle(server, rpc):
    server.api.bridge.brain = rpc.brain
    server.api.bridge.poll = .005
    mid = call("memories", dict(partition="chat", kind="event", content="晚餐吃了饺子"))["id"]
    rpc.answer = dict(question="晚餐吃了什么？", options=["饺子", "馄饨", "汤圆"], answer=0, memory_id=mid)
    r = call("game/riddle/start", {})
    assert r["id"] == r["riddle_id"] and r["options"] == rpc.answer["options"] and "answer" not in r
    rpc.answer = dict(comment="还记得那盘饺子呀！")
    return r


@pytest.mark.parametrize("field,alias,answer,correct", [
    ("id", "answer", 0, True), ("riddle_id", "answer", "饺子", True),
    ("id", "choice", "汤圆", False), ("riddle_id", "choice", 2, False)])
def test_riddle_roundtrip(server, rpc, puzzle, field, alias, answer, correct):
    for n in range(9):
        call("memories", dict(partition="chat", kind="fact", content=f"新的记录 {n}"))
    r = call("game/riddle/answer", {field: puzzle["id"], alias: answer})
    assert r["correct"] is correct and r["answer"] == 0 and r["comment"] == rpc.answer["comment"]
    trace = r["trace"]
    assert trace["memory_ids_used"] == puzzle["trace"]["memory_ids_used"]
    assert trace.pop("verification_hash") == hashlib.sha256(dumps(trace).encode()).hexdigest()
    prompts = [b["prompt"][0]["text"] for kind, b in rpc.calls if kind == "CreateConversation"]
    assert len(prompts) == 2 and json.loads(prompts[-1].splitlines()[-1])["correct"] is correct
    assert rpc.calls[-1][0] == "DeleteConversation"


ANSWER = "/api/game/riddle/answer"


def test_riddle_bad_fields_retry_and_duplicate(server, rpc, puzzle):
    body = {"id": puzzle["id"], "answer": 1}
    for bad in [{}, {"id": puzzle["id"]}, {"answer": 1}, body | {"id": []}, body | {"choice": 0},
                body | {"riddle_id": "f"*32}, *(body | {"answer": a} for a in
                [True, None, -1, 3, 1.0, [], {}, "0", "", "无关"])]:
        status, raw, _ = wire(server, ANSWER, bad)
        assert status == 400 and any(k in json.loads(raw)["error"]["message"] for k in ("题目", "答案"))
    rpc.answer = {"comment": ""}
    assert wire(server, ANSWER, body)[0] == 502
    rpc.answer = {"comment": "再猜一次吧。"}
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(lambda _: wire(server, ANSWER, body)[0], range(2))) == [200, 404]


def test_expired_game(server, puzzle):
    key = puzzle["id"]
    _, question, memory = server.api.game.games[key]
    server.api.game.games[key] = time.monotonic()-1, question, memory
    status, raw, _ = wire(server, ANSWER, {"id": key, "answer": 1})
    assert status == 404 and "过期" in json.loads(raw)["error"]["message"]


def test_published_frames_preserved():
    frames = sorted((ROOT / "skins" / DEFAULT_SKIN / "frames").rglob("*.png"))
    assert len(frames) == 36
    digest = hashlib.sha256(b"".join(hashlib.sha256(path.read_bytes()).digest() for path in frames))
    assert digest.hexdigest() == "ae92cb8d2cf9161f5faad8fda7a0ee78fe3446c14d53a2324256a3412b478cf9"


def test_console_transitions_and_game_on_wire(server, rpc, monkeypatch):
    from tools.capture_console import SIZES, console_browser
    server.api.bridge.brain = rpc.brain
    server.api.bridge.poll = .005
    with console_browser(server) as (_, load, js, wait, pause, audit):
        with monkeypatch.context() as env:
            env.delenv("ANTIGRAVITY_LS_ADDRESS")
            env.delenv("ANTIGRAVITY_CSRF_TOKEN")
            for width, height, theme in SIZES:
                load(width, height, theme)
                assert js("document.querySelector('#channel').innerText") == "未连接 · 演示态"
                assert js("document.querySelector('#model').innerText") == "轻量闪思"
                if width < 930:
                    assert js("document.querySelector('#runtime').getBoundingClientRect().bottom < "
                              "document.querySelector('aside').getBoundingClientRect().top")
                    assert js("innerWidth-document.documentElement.clientWidth") == 0
                    assert js("document.querySelector('.insight').getBoundingClientRect().top >= "
                              "document.querySelector('aside').getBoundingClientRect().top")
                    assert js("getComputedStyle(document.querySelector('main'),'::-webkit-scrollbar').width") == '4px'
                    assert js("document.querySelector('#quota').getBoundingClientRect().left - "
                              "document.querySelector('.pulse').getBoundingClientRect().right") >= 16
                audit(width)
        mid = call("memories", dict(partition="chat", kind="preference", content="喜欢蓝莓派"))["id"]
        rpc.answer = dict(question="喜欢哪一种？", options=["柠檬派", "苹果派", "蓝莓派"], answer=2, memory_id=mid)
        js("document.querySelector('nav button:last-child').click()")
        wait("!document.querySelector('#start').disabled")
        assert js("document.querySelector('#channel').innerText") == "AGY 直连"
        assert js("!document.querySelector('#chat').classList.contains('offline') && "
                  "!document.querySelector('#chat button').formNoValidate")
        assert js("document.querySelector('#chat input').value") == "明天散步"
        js("document.querySelector('#start').click()")
        wait("document.querySelectorAll('#puzzle button').length===3")
        assert js("document.querySelector('#puzzle').innerText.includes('蓝莓派')")
        rpc.answer = {"comment": "还记得蓝莓派呀！"}
        js("document.querySelectorAll('#puzzle button')[2].click()")
        wait("document.querySelector('#puzzle').innerText.includes('答对啦')")
        result = js("document.querySelector('#puzzle').innerText")
        assert all(text in result for text in ("蓝莓派呀", "AGY 直连", "轻量闪思"))
        assert "env_rpc" not in result and "flash_lite" not in result
        js("document.querySelector('nav button').click()")
        wait("!document.querySelector('#overview').hidden && !document.querySelector('nav button').disabled")
        rpc.answer = dict(reply_text="一起去吧。", action="轻轻转身", mood="happy", cited_memory_ids=[mid])
        js("document.querySelector('[data-pet=greet]').click()")
        wait("document.querySelector('#trace').innerText.includes('已按心情调整动作')")
        wait("document.querySelector('#mood').innerText.includes('开心')")
        assert "近期补入" in js("document.querySelector('#trace').innerText")
        assert not js("/env_rpc|flash_lite|action_normalized|recency_fallback/.test(document.body.innerText)")
        assert sum(kind == "DeleteConversation" for kind,_ in rpc.calls) == 3
        # A draft survives demo mode, tab changes and reconnection until explicitly sent.
        assert js("document.querySelector('#chat input').value") == "明天散步"
        rpc.answer = dict(reply_text="记得带水。", action="happy", mood="happy", cited_memory_ids=[])
        js("document.querySelector('#chat button').click()")
        wait("document.querySelector('#reply').innerText==='记得带水。' && !document.querySelector('#chat button').disabled")
        assert js("document.querySelector('#chat input').value") == ""
        prompts = [json.loads(b["prompt"][0]["text"].splitlines()[-1])
                   for k, b in rpc.calls if k == "CreateConversation"]
        assert sum(p.get("text") == "明天散步" for p in prompts) == 1
        assert sum(kind == "DeleteConversation" for kind,_ in rpc.calls) == 4


@pytest.mark.parametrize("fts", [True, False])
def test_rare_cjk_beats_unrelated_recent_rows(fts):
    store = MemoryStore()
    key = store.append_memory("chat", "preference", "最爱喝手冲耶加雪菲咖啡")
    for i in range(15):
        store.append_memory("chat", "event", f"窗边花开第{i}天")
    recall = MemoryRecall(store, use_fts=fts)
    r = recall.recall("刚调试完并发锁，推荐点喝的？", "chat", max_items=3)
    assert r.ids[0] == key and len(set(r.ids)) == 3
    assert [json.loads(line).get("reason") for line in r.text.splitlines()] == [
        None, "recency_fallback", "recency_fallback"]


def test_unchanged_option_and_safe_expiration(server, rpc, puzzle):
    body = dict(id=puzzle["id"], riddle_id=puzzle["id"], answer=" 饺子 ", choice=0)
    server.api.store.soft_delete("chat", puzzle["trace"]["memory_ids_used"][0])
    assert wire(server, ANSWER, body)[0] == 404
    assert sum(k == "CreateConversation" for k, _ in rpc.calls) == 1
