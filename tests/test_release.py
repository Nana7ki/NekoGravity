"""Public surface, release integrity, and clean unpacking."""
import hashlib
import json
import re
from pathlib import Path
import tomllib
from uuid import uuid4
from zipfile import ZipFile

from PIL import Image, PngImagePlugin
import pytest

from nekogravity import __version__
from nekogravity.config import ROOT
from nekogravity.memory.mcp_server import Server
from tools.audit_public import scan
from tools.release import CHECKSUMS, GALLERY, release, verify


def test_single_version_on_wire_and_disk():
    assert __version__ == "1.0.0"
    assert tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf8"))["project"]["version"] == __version__
    assert json.loads((ROOT / "agy_plugin/plugin.json").read_bytes())["version"] == __version__
    init = Server(None).handle(dict(jsonrpc="2.0", id=1, method="initialize"))
    assert init["result"]["serverInfo"]["version"] == __version__


def test_gallery_and_links():
    readme = (ROOT / "README.md").read_text(encoding="utf8")
    for name in GALLERY:
        location = f"docs/screenshots/{name}.png"
        assert location in readme
        with Image.open(ROOT / location) as im:
            assert im.format == "PNG"
            if name.startswith("pet_"):
                assert im.size == (920, 560)
            elif name.startswith("console_"):
                width = int(name.rsplit("_", 1)[1])
                assert im.size == (width, 844 if width == 390 else 800)
            im.verify()
    for doc in (ROOT / "README.md", ROOT / "ANCHOR.md", *sorted((ROOT / "docs").glob("*.md"))):
        body = doc.read_text(encoding="utf8")
        for target in re.findall(r'(?:\]\(|(?:src|href)=")([^"\s)]+)', body):
            if "://" in target:
                continue
            name, _, fragment = target.partition("#")
            linked = (doc.parent / name).resolve() if name else doc
            assert linked.is_relative_to(ROOT) and linked.is_file(), target
            if fragment:
                assert f'id="{fragment}"' in linked.read_text(encoding="utf8")


def test_audit_detects_sensitive_text_and_metadata(tmp_path, monkeypatch):
    value = uuid4().hex
    monkeypatch.setenv("USERNAME", value)
    (tmp_path / "start.vbs").write_text(value, encoding="utf-16")
    (tmp_path / "web.js").write_text("const token = '" + uuid4().hex + "'", encoding="utf8")
    (tmp_path / "test.json").write_text(json.dumps({"csrf_token": uuid4().hex}), encoding="utf8")
    (tmp_path / "local.txt").write_text("C:/Users/" + uuid4().hex, encoding="utf8")
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "sample.md").write_text("Bearer " + uuid4().hex, encoding="utf8")
    meta = PngImagePlugin.PngInfo()
    meta.add_itxt("Author", value, zip=True)
    meta.add_text("Source", "api_key=" + uuid4().hex, zip=True)
    Image.new("RGBA", (8, 8)).save(tmp_path / "sample.png", pnginfo=meta)
    count, issues = scan(tmp_path)
    assert count == 6
    assert {(Path(name).name, rule) for name, _, rule in issues} >= {
        ("start.vbs", "local account"), ("web.js", "credential"), ("test.json", "credential"),
        ("local.txt", "profile"), ("sample.md", "authorization"),
        ("sample.png", "local account"), ("sample.png", "credential")}
    assert value not in repr(issues)


def test_release_rebuild_and_reject_tampering(tmp_path):
    hashes = release(tmp_path, runtime=True)
    assert set(hashes) == {"nekogravity-1.0.0-py3-none-any.whl", "NekoGravity-1.0.0-windows.zip"}
    assert release(tmp_path) == hashes
    assert json.loads((tmp_path / CHECKSUMS).read_bytes()) == hashes
    for name, digest in hashes.items():
        assert hashlib.sha256((tmp_path / name).read_bytes()).hexdigest() == digest
    bundle = tmp_path / "NekoGravity-1.0.0-windows.zip"
    with ZipFile(bundle) as archive:
        names = set(archive.namelist())
        assert all("NekoGravity/docs/screenshots/" + name + ".png" in names for name in GALLERY)
        assert "NekoGravity/ANCHOR.md" in names and "NekoGravity/docs/SKIN_SPEC.md" in names
        assert not any({".git", "out", "data", "art_raw", ".codex_prompts", "__pycache__"}
                       .intersection(Path(name).parts) for name in names)
    with ZipFile(bundle, "a") as archive:
        archive.writestr("NekoGravity/extra.txt", b"unexpected")
    with pytest.raises(ValueError, match="checksum"):
        verify(tmp_path)
    hashes[bundle.name] = hashlib.sha256(bundle.read_bytes()).hexdigest()
    (tmp_path / CHECKSUMS).write_text(json.dumps(hashes), encoding="utf8")
    with pytest.raises(ValueError, match="inventory"):
        verify(tmp_path)
