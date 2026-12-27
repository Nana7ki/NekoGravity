import hashlib
import http.client
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from nekogravity.common import dumps, uid
from nekogravity.config import DEFAULT_SKIN, MODELS, ROOT, data_dir
from nekogravity.server.client import call, endpoint
from nekogravity.server.daemon import Daemon
from nekogravity.server.link import sign, lookup
from test_agy_bridge_and_soul import rpc


@pytest.fixture
def server(tmp_path):
    with Daemon(0) as instance:
        thread=threading.Thread(target=instance.serve_forever,daemon=True)
        thread.start()
        try:
            yield instance
        finally:
            instance.shutdown()
            thread.join(5)
            assert not thread.is_alive()
    assert not instance.state.exists()


def wire(s,path,body=None,method=None,auth=True,headers=None,raw=None):
    conn=http.client.HTTPConnection("127.0.0.1",s.server_port,timeout=10)
    h={"Content-Type":"application/json"}
    if auth:
        h["X-Neko-Token"]=s.api_token
    h.update(headers or {})
    if raw is None:
        raw=dumps(body).encode() if body is not None else b""
    conn.request(method or ("POST" if body is not None else "GET"),path,raw,h)
    response=conn.getresponse()
    payload=response.read()
    conn.close()
    return response.status,payload,dict(response.getheaders())


def test_binding_shutdown_and_exclusivity(tmp_path):
    with socket.socket() as busy:
        busy.bind(("127.0.0.1",0))
        busy.listen()
        with Daemon(busy.getsockname()[1]) as d:
            assert d.server_address[0]=="127.0.0.1" and d.server_port>busy.getsockname()[1]
            with pytest.raises(TimeoutError):
                Daemon(0)
            assert json.loads(d.state.read_bytes())==dict(port=d.server_port,pid=os.getpid())
            assert endpoint()==(d.server_port,d.api_token)
            t=threading.Thread(target=d.serve_forever,daemon=True)
            t.start()
            assert call("shutdown",{})=={"shutdown":True}
            t.join(4)
            assert not t.is_alive()
        assert not d.state.exists()


def test_auth_browser_and_csrf(server):
    s=server
    for h in ({"Host":"attacker.invalid"},{"Host":"127.0.0.1:1"},{"Origin":"null"},
              {"Origin":"http://attacker.invalid"},{"Sec-Fetch-Site":"cross-site"}):
        assert wire(s,"/api/status",headers=h)[0]==403
    assert wire(s,"/api/status",auth=False)[0]==403
    assert wire(s,"/api/status",headers={"X-Neko-Token":secrets.token_urlsafe(32)})[0]==403
    assert wire(s,"/api/settings",{},raw=b'{"scale":1,"scale":2}')[0]==400
    assert wire(s,"/api/settings",{},headers={"Content-Type":"text/plain"})[0]==415
    origin={"Origin":"http://127.0.0.1:"+str(s.server_port)}
    ticket=call("tickets",{})
    code,raw,h=wire(s,"/api/session",ticket,auth=False,headers=origin)
    assert code==200 and s.api_token.encode() not in raw
    assert "HttpOnly" in h["Set-Cookie"] and "SameSite=Strict" in h["Set-Cookie"]
    cookie={"Cookie":h["Set-Cookie"].split(";")[0]}
    assert wire(s,"/api/session",ticket,auth=False,headers=origin)[0]==403
    assert wire(s,"/api/status",auth=False,headers=cookie)[0]==200
    assert wire(s,"/api/chat",{"text":"x"},auth=False,headers=cookie)[0]==403
    assert wire(s,"/api/chat",{"text":"x"},auth=False,headers=cookie|origin)[0]==200
    for name in ("/","/app.js","/style.css"):
        code,raw,h=wire(s,name,auth=False)
        assert code==200 and "frame-ancestors 'none'" in h["Content-Security-Policy"]
        assert b"innerHTML" not in raw and s.api_token.encode() not in raw


def test_offline_and_permissions(server):
    assert call("status")["channel"]=="demo_offline"
    for route,b in (("chat",{"text":"hi"}),("interact",{"event":"pet"}),("interact",{"event":"greet"})):
        r=call(route,b)
        assert r["demo_mode"] and r["trace"]["source_channel"]=="demo_offline"
        t=r["trace"]
        digest=t.pop("verification_hash")
        assert hashlib.sha256(dumps(t).encode()).hexdigest()==digest
    for route in ("start","answer"):
        r=call("game/riddle/"+route,{})
        assert r["demo_mode"] and "AGY" in r["message"] and "options" not in r
    denied={"text":"check","include_screen":True,"screen":dict(width=200,height=300,brightness=128)}
    assert wire(server,"/api/chat",denied)[0]==403
    assert wire(server,"/api/settings",{"screen_enabled":True})[0]==403
    assert call("settings",{"screen_enabled":True,"confirm_screen":True})["screen_enabled"]
    assert wire(server,"/api/chat",dict(denied,screen={"image":"invalid"}))[0]==400
    assert call("chat",denied)["demo_mode"]
    assert not call("settings",{"screen_enabled":False})["screen_enabled"]
    for key,value in (("scale",.49),("scale",2.01),("opacity",.39),("roam","true"),("model","external")):
        assert wire(server,"/api/settings",{key:value})[0]==400
    for model in MODELS:
        assert call("settings",dict(model=model))["model"]==model==server.api.bridge.models[0]


def test_versions_restore_and_export(server):
    one=call("memories",dict(partition="chat",kind="fact",content="喜欢雨声"))["id"]
    call("memories",dict(partition="work",kind="decision",content="离线评审"))
    assert not call("memories?partition=work&kind=fact")["items"]
    assert call("memories?partition=all&q=%E9%9B%A8")["items"][0]["id"]==one
    two=call("memories/"+one+"/correct",dict(partition="chat",content="喜欢小雨声"))["id"]
    data=call("memories/export")
    assert len(data["chat"]["records"])==2 and data["work"]["records"][0]["content"]=="离线评审"
    assert data["chat"]["records"][0]["supersedes_id"]==one
    sid=call("memories/backups",{})["id"]
    assert sid in [b["id"] for b in call("memories/backups")["items"]]
    assert wire(server,"/api/memories/"+two,dict(partition="work"),"DELETE")[0]==404
    call("memories/"+two,dict(partition="chat"),method="DELETE")
    assert not call("memories?partition=chat")["items"]
    undo=call("memories/backups/"+sid+"/restore",{})["undo_snapshot_id"]
    assert call("memories?partition=chat")["items"][0]["id"]==two
    call("memories/backups/"+undo+"/restore",{})
    assert not call("memories?partition=chat")["items"]


def test_personas(server):
    result=call("personas")
    assert len(result["presets"])==3
    source=result["items"][0]
    assert wire(server,"/api/personas",{"card":source})[0]==400
    new=source|dict(id="new",name="小星",catchphrase="喵",default_partition="work")
    for bad in (new|dict(name="小星",style="password="+uid()),new|dict(style=""),new|dict(extra="x")):
        assert wire(server,"/api/personas",dict(card=bad))[0]==400
    assert call("personas",dict(card=new))==new
    assert call("personas/activate",dict(id="new"))==new
    assert call("chat",dict(text="hello"))["trace"]["partition"]=="work"
    call("personas",dict(card=new|dict(style="安静")))
    assert call("status")["persona"]["style"]=="安静"
    assert call("personas?partition=work")["active"]!="new"
    assert wire(server,"/api/personas/new",method="DELETE")[0]==403
    call("personas/activate",dict(id=result["presets"][0]))
    assert call("personas/new",{},method="DELETE")["deleted"]=="new"
    assert len(call("personas")["items"])==3


def test_vault_replay_and_recovery(server,tmp_path):
    file=tmp_path/"bundle.txt"
    file.write_bytes(b"example")
    put=dict(paths=[str(file)],mode="move",operation_id=uid())
    with ThreadPoolExecutor(4) as pool:
        rows=list(pool.map(lambda _:call("vault/swallow",put),range(6)))
    assert all(r==rows[0] for r in rows) and not file.exists()
    assert wire(server,"/api/vault/swallow",put|{"mode":"copy"})[0]==400
    assert call("vault/verify",{})["ok"]
    item=call("vault")["items"][0]
    assert "original_dir" not in item and item["original_path"].endswith(file.name)
    args=dict(item_id=item["id"],target="original",operation_id=uid())
    assert call("vault/spit",args)==call("vault/spit",args)
    assert file.read_bytes()==b"example" and not call("vault")["items"]
    (server.api.vault.files/item["id"]).write_bytes(b"changed")
    assert call("vault/verify",{})["failed"]==[item["id"]]


def test_skin_import_preview_and_containment(server,tmp_path):
    s=call("skins")["items"][0]
    assert s["id"]==DEFAULT_SKIN
    r=call("skins/validate",{})
    assert r["warnings"]==r["errors"]==[]
    assert (r["frame_count"],r["sequence_count"])==(36,41)
    # Locked Round 3 assets, including the repeated suspension frames in playback order.
    assert [r["metrics"][f"drag[{i}]"]["top_y"] for i in range(6)] == [21,20,20,20,20,21]
    assert r["metrics"]["walk[2]"]["feet_y"]==244 and r["metrics"]["happy[2]"]["feet_y"]==269
    assert all(296<=v["feet_y"]<=297 for k,v in r["metrics"].items() if k.startswith("peek"))
    for suffix in ("../settings.json","%2e%2e/secret","frames%5cidle%5cf0.png","skin.json","f0.png:stream"):
        assert wire(server,"/skins/"+DEFAULT_SKIN+"/"+suffix)[0] in (403,404)
    source=tmp_path/"new"
    shutil.copytree(ROOT/"skins"/DEFAULT_SKIN,source)
    s["id"]="new"
    (source/"skin.json").write_bytes(dumps(s).encode())
    b={"directory":str(source),"import":True}
    assert call("skins/validate",b)["imported"]
    assert wire(server,"/api/skins/validate",b)[0]==409
    assert call("skins/activate",dict(id="new"))["skin"]=="new"
    code,raw,h=wire(server,"/skins/new/frames/idle/f0.png",auth=False)
    assert code==200 and raw==(source/"frames/idle/f0.png").read_bytes()
    assert h["Content-Type"]=="image/png"


def test_sidecar_only_signed_one_use_and_expiry(server,rpc,monkeypatch):
    monkeypatch.delenv("ANTIGRAVITY_LS_ADDRESS")
    s=server
    _,port,key=lookup("sidecar")
    assert port==s.server_port
    b=dict(address=rpc.address,token=rpc.secret,pid=os.getpid())
    for route in ("register","heartbeat"):
        path="/api/sidecar/"+route
        assert wire(s,path,b)[0]==403
        for age,code in ((50,403),(0,200)):
            ts=str(int(time.time())-age)+"."+uid()
            h={"X-Neko-Handshake":ts+"."+sign(key,path,dumps(b).encode(),ts)}
            status,raw,_=wire(s,path,b,auth=False,headers=h)
            assert status==code and rpc.secret.encode() not in raw and rpc.address.encode() not in raw
            assert wire(s,path,b,auth=False,headers=h)[0]==403
    assert call("status")["channel"]=="sidecar_rpc"
    lease=s.api.bridge._runtime
    assert 85<lease._expiry-time.monotonic()<=90
    lease._expiry=time.monotonic()-.01
    assert call("status")["channel"]=="demo_offline"
    server.shutdown()
    server.server_close()
    for f in data_dir().rglob("*"):
        if f.is_file():
            assert rpc.secret.encode() not in f.read_bytes() and key.encode() not in f.read_bytes()


def test_live_wire_trace_and_riddle(server,rpc):
    server.api.bridge.brain=rpc.brain
    server.api.bridge.poll=.01
    mid=call("memories",dict(partition="chat",kind="preference",content="喜欢松饼"))["id"]
    call("memories",dict(partition="work",kind="fact",content="工程隔离"))
    rpc.answer=dict(reply_text="松饼",action="happy",mood="happy",cited_memory_ids=[mid],
                    inner_thought="小剧场",memory_delta=[])
    r=call("chat",{"text":"松饼"})
    assert r["trace"]["memory_summaries"]==[dict(id=mid,summary="喜欢松饼",cited=True)]
    assert call("status")["quota"]["groups"][0]["buckets"][0]["remainingFraction"]==.84
    rpc.answer=dict(question="偏爱哪一种点心？",options=["布丁","松饼","软糖"],answer=1,memory_id=mid)
    r=call("game/riddle/start",{})
    assert not r["demo_mode"] and "answer" not in r and r["question"]==rpc.answer["question"]
    rpc.answer={"comment":"猜对了"}
    body=dict(id=r["id"],choice=1)
    assert call("game/riddle/answer",body)["correct"]
    assert wire(server,"/api/game/riddle/answer",body)[0]==404
    prompts=[b["prompt"][0]["text"] for k,b in rpc.calls if k=="CreateConversation"]
    assert len(prompts)==3 and all("喜欢松饼" in p and "工程隔离" not in p for p in prompts)


def test_mcp_and_hook_use_daemon(server):
    call("memories",dict(partition="work",kind="fact",content="本地测试"))
    call("memories",dict(partition="chat",kind="fact",content="陪伴隔离"))
    def hook(event,**kw):
        return subprocess.run([sys.executable,"-S","-B","-X","utf8","agy_plugin/hook_runner.py",event],
            input=dumps(kw).encode(),check=True,capture_output=True,timeout=4).stdout.decode()
    context=hook("SessionStart")
    assert "本地测试" in context and "陪伴隔离" not in context
    hook("Stop",conversation_id="one",tags=["nekogravity-soul"])
    hook("Stop",conversation_id="two",title="__nekogravity_test")
    hook("Stop",conversation_id="three")
    assert [p.name.split(".")[0] for p in (data_dir()/"pending").glob("*.stop")]==["three"]
    request=[dict(jsonrpc="2.0",method="initialize",id=1),dict(jsonrpc="2.0",method="notifications/initialized"),
        dict(jsonrpc="2.0",method="tools/call",id=2,params=dict(name="nekogravity_memory_append",
            arguments=dict(partition="work",kind="fact",content="客户端提交")))]
    proc=subprocess.run([sys.executable,"-S","-B","-m","nekogravity","mcp"],check=True,timeout=5,
                        input="\n".join(map(dumps,request)).encode(),capture_output=True)
    assert not json.loads(proc.stdout.splitlines()[-1])["result"]["isError"]
    assert call("status")["memories"]["work"]["active"]==2


def test_start_and_stop_subprocess_offscreen():
    env=os.environ|{"QT_QPA_PLATFORM":"offscreen"}
    command=[sys.executable,"-B","-X","utf8","-m","nekogravity.cli"]
    process=subprocess.Popen(command+["start"],stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env)
    state=data_dir()/"runtime_state.json"
    try:
        deadline=time.monotonic()+12
        while not (data_dir()/"pet.lock").exists() and time.monotonic()<deadline and process.poll() is None:
            time.sleep(.05)
        assert process.poll() is None and (data_dir()/"pet.lock").exists()
        assert call("status")["demo_mode"]
        second=subprocess.run(command+["start"],env=env,capture_output=True,timeout=8)
        assert second.returncode==0 and process.poll() is None
        stop=subprocess.run(command+["stop"],env=env,capture_output=True,timeout=10)
        assert stop.returncode==0 and json.loads(stop.stdout)["stopped"]
    finally:
        if state.exists():
            call("shutdown",{})
        out,err=process.communicate(timeout=12)
    assert process.returncode==0 and json.loads(out)["stopped"]
    assert not state.exists() and b"Traceback" not in err

def test_plugin_sidecar_heartbeat_on_loopback(server,rpc,monkeypatch):
    import importlib.util
    import types
    plugin=ROOT/"agy_plugin"
    monkeypatch.syspath_prepend(str(plugin))
    spec=importlib.util.spec_from_file_location("neko_test_sidecar",plugin/"sidecars/nekogravity_bridge/sidecar.py")
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    delays=[]
    hosted=iter([True,True,True,False])
    module.host_process=lambda:next(hosted)
    module.time=types.SimpleNamespace(sleep=delays.append)
    module.main()
    assert delays==[25,25]
    assert len(server.used)==2
    assert call("status")["channel"]=="sidecar_rpc"
    assert server.api.bridge.is_connected()
    assert not os.environ.get("ANTIGRAVITY_CSRF_TOKEN")
