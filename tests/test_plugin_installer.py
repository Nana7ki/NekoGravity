import hashlib
import json
import os
import secrets
import subprocess
import sys

import pytest

from tools.install_plugin import FILES, SOURCE, operate


def invoke(target,*args):
    proc=subprocess.run([sys.executable,"-B","-X","utf8","tools/install_plugin.py",*args,
                         "--target-dir",str(target)],capture_output=True,check=True,timeout=6)
    return json.loads(proc.stdout)


def test_install_rehearsal(tmp_path,monkeypatch):
    base=tmp_path/"plugins"
    token=secrets.token_urlsafe(32)
    monkeypatch.setenv("ANTIGRAVITY_CSRF_TOKEN",token)
    assert invoke(base,"install","--dry-run")["dry_run"]
    assert not base.exists()
    other=base/"other"/"config.json"
    other.parent.mkdir(parents=True)
    other.write_bytes(b"other plugin")
    plugin=base/"nekogravity"
    plugin.mkdir()
    (plugin/"prior.txt").write_bytes(b"prior")
    receipt=invoke(base,"install")
    assert receipt["installed"]
    assert invoke(base,"status")["matches"]
    for f in FILES:
        assert (plugin/f).read_bytes()==(SOURCE/f).read_bytes()
    info=json.loads((base/".nekogravity-history"/receipt["backup_id"]/"manifest.json").read_bytes())
    assert info["files"]=={"prior.txt":hashlib.sha256(b"prior").hexdigest()}
    assert invoke(base,"rollback","--dry-run")["installed"]
    assert invoke(base,"rollback")["installed"]
    assert (plugin/"prior.txt").read_bytes()==b"prior"
    assert not (plugin/"hook_runner.py").exists()
    invoke(base,"install")
    assert not invoke(base,"uninstall")["installed"]
    assert not plugin.exists()
    assert invoke(base,"rollback")["installed"] and invoke(base,"status")["matches"]
    assert other.read_bytes()==b"other plugin"
    for file in base.rglob("*"):
        if file.is_file():
            assert token.encode() not in file.read_bytes()


def test_no_prior_and_corrupt_snapshot(tmp_path):
    base=tmp_path/"plugins"
    operate("install",base)
    assert not operate("rollback",base)["installed"]
    operate("install",base)
    backup=operate("uninstall",base)["backup_id"]
    (base/".nekogravity-history"/backup/"original"/"plugin.json").write_bytes(b"damaged")
    with pytest.raises(ValueError):
        operate("rollback",base)
    assert not (base/"nekogravity").exists()


def test_restore_on_publish_failure(tmp_path,monkeypatch):
    target=tmp_path/"plugins"
    plugin=target/"nekogravity"
    plugin.mkdir(parents=True)
    old=plugin/"old"
    old.write_bytes(b"unchanged")
    rename=os.rename
    def fail(src,dest):
        if src.name=="staged":
            raise PermissionError
        rename(src,dest)
    monkeypatch.setattr(os,"rename",fail)
    with pytest.raises(PermissionError):
        operate("install",target)
    assert old.read_bytes()==b"unchanged"


def test_sidecar_missing_host_is_silent(tmp_path):
    path=SOURCE/"sidecars"/"nekogravity_bridge"/"sidecar.py"
    env=os.environ|{"ANTIGRAVITY_LS_ADDRESS":"127.0.0.1:1","ANTIGRAVITY_CSRF_TOKEN":secrets.token_hex(32)}
    result=subprocess.run([sys.executable,"-S","-B","-X","utf8",str(path)],env=env,cwd=tmp_path,
                          timeout=5,check=True,capture_output=True)
    assert result.stdout==result.stderr==b""
    assert not list(tmp_path.iterdir())
    hooks=json.loads((SOURCE/"hooks.json").read_bytes())["hooks"]
    assert set(hooks)=={"Stop","SessionStart"}
    assert all("python -S -B -X utf8" in h[0]["hooks"][0]["command"] for h in hooks.values())
