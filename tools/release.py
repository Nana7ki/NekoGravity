"""Offline Windows source bundle and wheel. Verify the staged files before publication."""
import argparse
import base64
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib
import zipfile

if __package__:
    from .audit_public import scan
    from .build_offline import ROOT, build
else:
    from audit_public import scan
    from build_offline import ROOT, build

GALLERY = (
    "console_cream_1280", "console_night_480", "console_night_390",
    "pet_on_dark_ide", "pet_on_light_desktop", "pet_bubble_live_trace",
    "pet_bubble_demo_mode", "pet_drag_and_peek", "pet_drag_and_peek_dark",
    "pet_sparkles_white", "sprite_contact_sheet",
)
CHECKSUMS = "release-checksums.json"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def source_files(project):
    config = project["tool"]["setuptools"]
    files = {"README.md", "LICENSE", "pyproject.toml", ".gitignore", "ANCHOR.md",
             "docs/ARCHITECTURE.md", "docs/SKIN_SPEC.md", "启动NekoGravity.vbs", "启动NekoGravity.cmd",
             "停止NekoGravity.cmd", "打开猫窝控制台.cmd", "安装AGY插件.cmd"}
    files.update(f"docs/screenshots/{name}.png" for name in GALLERY)
    for package in config["packages"]:
        base = ROOT / config["package-dir"].get(package, package.replace(".", "/"))
        for pattern in ["*.py", *config["package-data"].get(package, [])]:
            files.update(f.relative_to(ROOT).as_posix() for f in base.glob(pattern))
    files.update(f.relative_to(ROOT).as_posix() for f in (ROOT/"tests").glob("*.py"))
    return sorted(files)


def bundle(target, project):
    with zipfile.ZipFile(target, "x") as archive:
        for name in source_files(project):
            path = ROOT / name
            if path.resolve() != path or not path.is_file() or not path.is_relative_to(ROOT):
                raise ValueError("invalid release input")
            info = zipfile.ZipInfo("NekoGravity/" + name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, path.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)


def verify_record(archive, version):
    record = f"nekogravity-{version}.dist-info/RECORD"
    rows = list(csv.reader(io.StringIO(archive.read(record).decode("utf-8"))))
    if sorted(r[0] for r in rows) != sorted(archive.namelist()) or rows[-1] != [record, "", ""]:
        raise ValueError("incomplete wheel inventory")
    for name, expected, size in rows[:-1]:
        raw = archive.read(name)
        actual = base64.urlsafe_b64encode(hashlib.sha256(raw).digest()).decode().rstrip("=")
        if expected != "sha256=" + actual or size != str(len(raw)):
            raise ValueError("wheel inventory mismatch")


def probe(root, version, *, runtime):
    """Resolve the unpacked package explicitly, with no checkout or host credentials inherited."""
    env = {k: v for k, v in os.environ.items() if k not in
           ("PYTHONPATH", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN")}
    env["NEKOGRAVITY_DATA_DIR"] = str(root.parent / "probe-data")
    code = """import sys, pathlib
sys.path.insert(0, str(pathlib.Path.cwd()))
import nekogravity, nekogravity.cli
if pathlib.Path(nekogravity.__file__).resolve() != pathlib.Path.cwd() / 'nekogravity' / '__init__.py':
    raise RuntimeError('wrong import root')
if nekogravity.__version__ != sys.argv[1]:
    raise RuntimeError('package version mismatch')
sys.argv = ['nekogravity', '--version']
nekogravity.cli.main()
"""
    result = subprocess.run([sys.executable, "-I", "-B", "-S", "-c", code, version],
                            cwd=root, env=env, check=True, capture_output=True, timeout=10)
    if result.stdout.strip().decode() != version:
        raise ValueError("CLI version mismatch")
    if runtime:
        result = subprocess.run([sys.executable, "-B", "-X", "utf8", "-m", "nekogravity.cli", "selftest"],
                                cwd=root, env=env, check=True, capture_output=True, timeout=40)
        report = json.loads(result.stdout)
        if not report["ok"] or report["frames"] != 36 or not all(report["checks"].values()):
            raise ValueError("unpacked runtime checks failed")


def verify(dest, *, runtime=False):
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf8"))
    version = project["project"]["version"]
    wheel = dest / f"nekogravity-{version}-py3-none-any.whl"
    target = dest / f"NekoGravity-{version}-windows.zip"
    hashes = {f.name: digest(f) for f in (wheel, target)}
    if json.loads((dest / CHECKSUMS).read_bytes()) != hashes:
        raise ValueError("release checksum mismatch")
    with tempfile.TemporaryDirectory(dir=dest) as temp:
        scratch = Path(temp)
        # Only extract files matching the current checkout and the deterministic backend.
        if digest(build(scratch)) != hashes[wheel.name]:
            raise ValueError("wheel does not reproduce from source")
        for artifact in (wheel, target):
            base = scratch / artifact.suffix[1:]
            with zipfile.ZipFile(artifact) as archive:
                names = archive.namelist()
                if archive.testzip() or len(set(names)) != len(names):
                    raise ValueError("invalid archive")
                if artifact == wheel:
                    verify_record(archive, version)
                else:
                    files = source_files(project)
                    if names != ["NekoGravity/" + name for name in files]:
                        raise ValueError("invalid Windows inventory")
                    for name in files:
                        if archive.read("NekoGravity/" + name) != (ROOT / name).read_bytes():
                            raise ValueError("source mismatch")
                archive.extractall(base)
            root = base if artifact == wheel else base / "NekoGravity"
            assets = root / "nekogravity/assets" if artifact == wheel else root / "skins"
            plugin = root / "nekogravity/agy_plugin" if artifact == wheel else root / "agy_plugin"
            frames = sorted((assets / "starlight-mochi/frames").rglob("*.png"))
            if len(frames) != 36 or json.loads((plugin / "plugin.json").read_bytes())["version"] != version:
                raise ValueError("release assets or plugin version mismatch")
            for frame in frames:
                if digest(frame) != digest(ROOT / "skins" / frame.relative_to(assets)):
                    raise ValueError("sprite mismatch")
            if scan(root)[1]:
                raise ValueError("private content in unpacked release")
            probe(root, version, runtime=runtime)
    return hashes


def release(dest=None, *, runtime=False):
    dest = dest or ROOT / "out" / "dist"
    dest.mkdir(parents=True, exist_ok=True)
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf8"))
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        stage = Path(tmp)
        wheel = build(stage)
        target = stage / ("NekoGravity-" + project["project"]["version"] + "-windows.zip")
        bundle(target, project)
        results = {file.name: digest(file) for file in (wheel, target)}
        (stage / CHECKSUMS).write_bytes((json.dumps(results, indent=2)+"\n").encode())
        verify(stage, runtime=runtime)
        for name in (*results, CHECKSUMS):
            os.replace(stage / name, dest / name)
    if any(digest(dest / name) != value for name, value in results.items()):
        raise ValueError("published artifact changed")
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true", help="check existing release against the checkout")
    parser.add_argument("--runtime", action="store_true", help="also run offline selftest in each unpacked tree")
    args = parser.parse_args()
    action = verify if args.verify else release
    print(json.dumps(action(ROOT / "out" / "dist", runtime=args.runtime), indent=2))
