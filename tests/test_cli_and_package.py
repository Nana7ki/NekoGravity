import base64
import csv
import hashlib
import io
import json
import subprocess
import sys
import zipfile

from tools.build_offline import build


def test_cli(tmp_path):
    def run(*args):
        output = subprocess.run([sys.executable, "-m", "nekogravity", *args], input=b"",
                                check=True, capture_output=True, timeout=6)
        return json.loads(output.stdout)
    assert run("status") == dict(connected=False, demo_mode=True)
    assert run("ask")["trace"]["source_channel"] == "demo_offline"
    assert run("memory-status")["active"] == 0
    assert run("restore", run("backup")["snapshot_id"])["undo_snapshot_id"]
    assert run("vault", "status")["state"] == "fresh_empty"


def test_offline_wheel(tmp_path):
    wheel = build(tmp_path)
    first = wheel.read_bytes()
    assert build(tmp_path).read_bytes() == first
    dest = tmp_path / "install"
    with zipfile.ZipFile(wheel) as archive:
        assert archive.testzip() is None
        names = archive.namelist()
        assert all(name.startswith(("nekogravity/", "nekogravity-1.0.0.dist-info/")) for name in names)
        assert len([n for n in names if n.startswith("nekogravity/personas/") and n.endswith(".json")]) == 3
        assert len([n for n in names if n.endswith(".json")]) == 7
        assert len([n for n in names if n.endswith(".png")]) == 36
        assert "nekogravity/server/web/app.js" in names
        assert "nekogravity/agy_plugin/sidecars/nekogravity_bridge/sidecar.py" in names
        inventory = archive.read("nekogravity-1.0.0.dist-info/RECORD").decode()
        rows = list(csv.reader(io.StringIO(inventory)))
        assert sorted(row[0] for row in rows) == sorted(names)
        for name, digest, size in rows[:-1]:
            data = archive.read(name)
            assert len(data) == int(size)
            assert digest == "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
        archive.extractall(dest)
    script = """import importlib.metadata as m, sys
sys.path.insert(0, '.')
d = m.distribution('nekogravity')
assert d.version == '1.0.0'
assert d.entry_points['nekogravity'].value == 'nekogravity.cli:main'
from nekogravity.config import PERSONAS
assert len(list(PERSONAS.glob('*.json'))) == 3
sys.argv = ['nekogravity', '--version']
d.entry_points['nekogravity'].load()()
"""
    result = subprocess.run([sys.executable, "-I", "-B", "-S", "-c", script],
                            cwd=dest, capture_output=True, check=True, timeout=5)
    assert result.stdout.strip() == b"1.0.0"



def test_installed_offline_selftest(tmp_path):
    import os
    dest=tmp_path/"unpacked"
    with zipfile.ZipFile(build(tmp_path)) as archive:
        archive.extractall(dest)
    env=os.environ | {"NEKOGRAVITY_DATA_DIR": str(tmp_path/"runtime")}
    def run(*args):
        command=[sys.executable,"-B","-X","utf8","-m","nekogravity.cli",*args]
        output=subprocess.run(command,cwd=dest,env=env,capture_output=True,check=True,timeout=15)
        return json.loads(output.stdout)
    result=run("selftest")
    assert result["ok"] and result["frames"]==36 and all(result["checks"].values())
    assert run("install-plugin","--target-dir",str(tmp_path/"plugins"))["installed"]
    assert run("uninstall-plugin","--target-dir",str(tmp_path/"plugins"))["changed"]
