"""Build or verify deterministic NekoGravity plugin and public source archives."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

if __package__:
    from . import audit_public, install_plugin
else:
    import audit_public
    import install_plugin

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "out" / "dist"
PLUGIN = "NekoGravity-agy-plugin"
SOURCE = "NekoGravity"
CHECKSUMS = "release-checksums.json"
SUMS = "SHA256SUMS.txt"
SKIN = "skins/gemini-chibi"
MEDIA = SKIN + "/art_webm"
VIDEO_COUNT = 20
CMD = r"""@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
where.exe node >nul 2>nul
if errorlevel 1 goto need_node
node -e "const [a,b]=process.versions.node.split('.').map(Number);const s=process.getBuiltinModule?.('node:sqlite');process.exit((a>22||(a===22&&b>=16))&&typeof s?.DatabaseSync==='function'&&typeof s?.backup==='function'?0:1)"
if errorlevel 1 goto need_node
node "%~dp0install.mjs" install
if errorlevel 1 goto failed
echo 安装成功。请在 AGY 插件管理中启用 NekoGravity 星米。
choice /C YN /N /M "是否同时预装可选的全桌面悬浮 Electron 运行时？需要联网下载 [Y/N] "
if errorlevel 2 goto done
if not errorlevel 1 goto done
node "%~dp0nekogravity\tools\ensure_desktop_runtime.mjs"
if errorlevel 1 goto optional_failed
:done
pause
exit /b 0
:need_node
echo 请先安装 Node.js 22.16 或更高版本（推荐 Node.js 24 LTS），再重新运行此文件。
pause
exit /b 1
:failed
echo 安装失败。请完整解压安装包，关闭占用插件的 AGY 进程，并检查目录权限后重试。
pause
exit /b 1
:optional_failed
echo 星米插件已安装。可选运行时预装失败，请检查网络和 npm 后重试。
pause
exit /b 1
""".replace("\n", "\r\n").encode("utf-8")
SH = b"""#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
exec node ./install.mjs install
"""


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(file):
    with install_plugin.safe(file).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_json(file):
    return install_plugin.strict_json(install_plugin.safe(file).read_bytes())


def version():
    plugin = read_json(ROOT / "plugin.json")
    value = plugin["version"]
    require(plugin["name"] == "nekogravity" and isinstance(value, str) and
            re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", value), "invalid plugin name/version")
    return value


def public_files(directory):
    """Only descend into public trees. Refuse aliases before entering any directory."""
    for file in sorted(install_plugin.safe(directory).iterdir()):
        name = file.name
        if (name in audit_public.EXCLUDED or name in {".preview", ".venv", "package-lock.json"}
                or re.fullmatch(r"(?:HANDOFF|PLAN)_.*\.md", name) or file.suffix.lower() in install_plugin.SKIP_EXTS):
            continue
        install_plugin.safe(file)
        if file.is_dir():
            yield from public_files(file)
        else:
            require(file.is_file(), "unexpected public file type")
            yield file.relative_to(ROOT).as_posix()


def inventories(v):
    payload = install_plugin.collect_files(ROOT)
    extras = {name: ROOT / name for name in ("README.md", "LICENSE", "NOTICE.md")
              if install_plugin.safe(ROOT / name).is_file()}
    plugin = {"nekogravity/" + name: ROOT / name for name in payload}
    plugin.update(extras)
    plugin.update({"install.mjs": ROOT / "tools/install_plugin.mjs",
                   "安装NekoGravity插件.cmd": CMD, "install.sh": SH})
    source = {name: ROOT / name for name in payload}
    source.update(extras)
    for name in (".gitignore", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md"):
        if install_plugin.safe(ROOT / name).is_file():
            source[name] = ROOT / name
    for directory in ("tools", "tests/v2", "docs"):
        for name in public_files(ROOT / directory):
            source[name] = ROOT / name
    for name in source:
        for part in name.split("/"):
            require(part not in audit_public.EXCLUDED and
                    not re.fullmatch(r"(?:HANDOFF|PLAN)_.*\.md", part) and
                    not re.search(r"(?i)^\.env|^\.npmrc$|\.(?:key|pem|pfx|sqlite3?|db)$", part),
                    "private file in public inventory")
            require(part not in {"", ".", ".."} and not re.search(r'[\x00-\x1f\\:*?"<>|]|[. ]$', part),
                    "unsafe release path")
    return {
        f"NekoGravity-{v}-agy-plugin.zip": (PLUGIN, plugin),
        f"NekoGravity-{v}-source.zip": (SOURCE, source),
    }


def content(item):
    return item if isinstance(item, bytes) else install_plugin.safe(item).read_bytes()


def mode(name):
    return 0o100755 if name == "install.sh" else 0o100644


def bundle(target, prefix, entries):
    with zipfile.ZipFile(target, "x") as archive:
        for name, item in sorted(entries.items()):
            info = zipfile.ZipInfo(prefix + "/" + name)
            info.create_system = 3
            info.external_attr = mode(name) << 16
            archive.writestr(info, content(item), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


def unpack(archive_path, scratch, prefix, entries):
    root = scratch / prefix
    with zipfile.ZipFile(archive_path) as archive:
        require(not archive.comment, "unexpected archive comment")
        require(archive.namelist() == [prefix + "/" + name for name in sorted(entries)],
                "unexpected, duplicate or missing archive member")
        for name, item in sorted(entries.items()):
            info = archive.getinfo(prefix + "/" + name)
            expected = content(item)
            require(info.create_system == 3 and info.external_attr >> 16 == mode(name)
                    and info.date_time == (1980, 1, 1, 0, 0, 0) and info.file_size == len(expected)
                    and not info.comment and not info.extra, "unexpected ZIP metadata: " + name)
            data = archive.read(info)
            require(data == expected, "archive differs from checkout: " + name)
            file = root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)
            file.chmod(mode(name) & 0o777)
    count, problems = audit_public.scan(root, strict=prefix == PLUGIN)
    require(count == len(entries), f"{prefix}: not all files were audited ({count}/{len(entries)})")
    require(not problems, f"{prefix}: public audit failed: {problems[:10]}")
    print(f"{prefix}: {count} files, 0 findings", file=sys.stderr, flush=True)
    return root


def validate_plugin(root, v):
    plugin = read_json(root / "plugin.json")
    require(plugin["name"] == "nekogravity" and plugin["version"] == v and
            plugin["hooks"] == "./hooks.json" and plugin["mcpServers"] == "./mcp_config.json" and
            "./sidecars/nekogravity/sidecar.json" in plugin["sidecars"], "plugin manifest mismatch")
    hooks = read_json(root / "hooks.json")
    mcp = read_json(root / "mcp_config.json")["mcpServers"]["nekogravity"]
    sidecar = read_json(root / "sidecars/nekogravity/sidecar.json")
    require(isinstance(hooks, dict) and hooks and mcp["command"] == "node" and
            mcp["args"] == ["${PLUGIN_ROOT}/mcp/server.mjs"] and sidecar["name"] == "nekogravity" and
            sidecar["command"] == "node" and sidecar["args"] == ["server.mjs"], "invalid AGY entrypoints")
    for name in ("mcp/server.mjs", "mcp/app.html", "sidecars/nekogravity/server.mjs",
                 "hooks/session_start.mjs", "hooks/stop.mjs", "hooks/activity.mjs"):
        require((root / name).stat().st_size > 0, "missing entrypoint: " + name)
    skin = read_json(root / SKIN / "skin.json")
    artists = {credit["name"] for credit in skin["artLicense"]["attribution"]}
    require(skin["id"] == "gemini-chibi" and skin["schemaVersion"] == 2 and
            skin["version"].split("-")[0] == v.split("-")[0], "wrong skin identity or version")
    require(skin["license"] == "CC-BY-NC-SA-4.0" and skin["codeLicense"] == "MIT" and
            {"ZipZipPipe", "lmy414/ai-chan-sheets", "shuaizenge/ai-girls"} <= artists,
            "missing code or artwork attribution")
    if (root / "LICENSE").exists():
        require(b"MIT License" in (root / "LICENSE").read_bytes(), "unexpected code license")
    media = root / MEDIA
    index = read_json(media / "manifest.json")
    require(index["version"] == 1 and index["skin"] == skin["id"], "invalid video manifest")
    clips = index["clips"]
    require(isinstance(clips, dict) and len(clips) == VIDEO_COUNT,
            f"expected {VIDEO_COUNT} WebM clips, got {len(clips)}")
    require({p.name for p in media.glob("*.webm")} == {key + ".webm" for key in clips},
            "missing or extra WebM files")
    for key, clip in clips.items():
        require(re.fullmatch("[a-z][a-z0-9_]*", key) and clip["file"] == key + ".webm"
                and clip["frames"] > 0 and clip["fps"] > 0 and clip["alphaVerified"] is True,
                "invalid clip metadata: " + key)
        path = media / clip["file"]
        with path.open("rb") as stream:
            header = stream.read(256)
        require(header.startswith(b"\x1a\x45\xdf\xa3") and b"webm" in header, "invalid WebM: " + key)
        if "sha256" in clip:
            require(clip["sha256"] == digest(path), "clip hash mismatch: " + key)
    print(f"AGY {v}: 6 manifests, {len(clips)} WebM clips, MIT and CC BY-NC-SA credits", file=sys.stderr)


def isolated_env(scratch):
    # Allowlist avoids inheriting AGY credentials, Node preload paths or proxy settings.
    env = {k: val for k, val in os.environ.items()
           if k.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC", "LANG"}}
    home = scratch / "home"
    data = scratch / "plugin-data"
    for folder in (home, data, home / "Desktop", home / "tmp"):
        folder.mkdir()
    env.update({key: str(home) for key in ("HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA")})
    env.update({key: str(home / "tmp") for key in ("TMP", "TEMP", "TMPDIR")})
    env.update(PLUGIN_DATA=str(data), NEKOGRAVITY_DATA_DIR=str(data))
    return env


def node(cwd, env, *args, stdin=""):
    exe = shutil.which("node")
    require(exe, "Node.js 22.16+ required")
    proc = subprocess.run([exe, *args], cwd=cwd, env=env, input=stdin, capture_output=True,
                          timeout=45, encoding="utf-8", errors="replace")
    if proc.returncode:
        raise ValueError(f"node {args[0]} failed ({proc.returncode}): {proc.stderr[:600]}")
    return proc.stdout


def probe_mcp(root, env, v):
    messages = [
        dict(jsonrpc="2.0", id=1, method="initialize", params=dict(protocolVersion="2025-06-18",
             capabilities={}, clientInfo=dict(name="release-check", version=v))),
        dict(jsonrpc="2.0", method="notifications/initialized"),
        dict(jsonrpc="2.0", id=2, method="tools/list", params={}),
    ]
    raw = node(root, env, "mcp/server.mjs", stdin="".join(json.dumps(m) + "\n" for m in messages))
    replies = [install_plugin.strict_json(line) for line in raw.splitlines()]
    require([r["id"] for r in replies] == [1, 2] and all(r["jsonrpc"] == "2.0" for r in replies),
            "invalid MCP responses")
    require(replies[0]["result"]["serverInfo"] == {"name": "nekogravity", "version": v},
            "unexpected MCP server")
    names = {t["name"] for t in replies[1]["result"]["tools"]}
    require({"open_xingmi", "memory_search", "pet_express"} <= names, "missing core MCP tools")
    print(f"MCP initialize + tools/list: {len(names)} tools, clean EOF", file=sys.stderr)


# IPC lets the installed CLI close its watchers and SQLite handles on Windows too.
SIDECAR_PROBE = r"""
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const proc = fork('sidecars/nekogravity/server.mjs',
  ['--offline','--port','0','--desktop',process.env.HOME+'/Desktop'],
  {execArgv:[],silent:true,windowsHide:true});
const done = once(proc,'close');
const timer = setTimeout(()=>proc.kill(),20000);
proc.stderr.pipe(process.stderr);
try {
  const lines = createInterface({input:proc.stdout});
  const [line] = await Promise.race([once(lines,'line'),done.then(()=>{throw Error('sidecar exited early')})]);
  const {port,native} = JSON.parse(line);
  assert.ok(Number.isInteger(port) && port>0 && !native);
  const get = async route=>{
    const res = await fetch('http://127.0.0.1:'+port+route,{signal:AbortSignal.timeout(5000)});
    assert.equal(res.status,200,route);
    return res.json();
  };
  const status = await get('/api/status');
  assert.equal(status.version,process.argv[1]);
  assert.ok(status.ok!==false && status.heartbeat>0 && !status.error && status.online===false);
  const route='/skins/gemini-chibi/art_webm/manifest.json';
  assert.deepEqual(await get(route),JSON.parse(readFileSync('.'+route,'utf8')));
} finally {
  if (proc.connected) proc.send('close');
  const [code] = await done;
  clearTimeout(timer);
  assert.equal(code,0);
}
"""


def probe_install(wrapper, scratch, env, v, runtime):
    plugins = scratch / "plugins"
    target = plugins / "nekogravity"

    def run(action):
        result = install_plugin.strict_json(node(wrapper, env, "install.mjs", action, "--target-dir", str(plugins)))
        require(result["action"] == action and result["plugin"] == target.name and Path(result["target"]) == target,
                "wrong installer target")
        return result

    def check_install():
        status = run("status")
        require(status["matches"] and status["installed"] and status["file_count"] == len(expected),
                "installed inventory mismatch")
        actual = {p.relative_to(target).as_posix(): digest(p) for p in target.rglob("*") if p.is_file()}
        require(actual == expected, "installed files differ from release")

    expected = {p.relative_to(wrapper / "nekogravity").as_posix(): digest(p)
                for p in (wrapper / "nekogravity").rglob("*") if p.is_file()}
    require(run("install")["changed"], "install failed")
    check_install()
    removed = run("uninstall")
    require(removed["changed"] and not removed["installed"] and not target.exists(), "uninstall failed")
    require(run("rollback")["changed"], "rollback failed")
    check_install()
    print(f"install / status / uninstall / rollback / status: {len(expected)} files match", file=sys.stderr)
    if runtime:
        env = dict(env, PLUGIN_ROOT=str(target))
        probe_mcp(target, env, v)
        node(target, env, "--input-type=module", "--eval", SIDECAR_PROBE, v)
        print("Sidecar: GET /api/status 200, GET video manifest 200, clean IPC shutdown", file=sys.stderr)


def sums(hashes):
    return "".join(f"{value}  {name}\n" for name, value in sorted(hashes.items())).encode("ascii")


def validate_hashes(dest, names):
    hashes = {name: digest(dest / name) for name in names}
    require(read_json(dest / CHECKSUMS) == hashes, "release-checksums.json mismatch")
    require(install_plugin.safe(dest / SUMS).read_bytes() == sums(hashes), "SHA256SUMS.txt mismatch")
    return hashes


def release_dir(v=None):
    return DIST / f"v{v or version()}"


def verify(dest=None, *, runtime=False):
    v = version()
    dest = dest or release_dir(v)
    archives = inventories(v)
    hashes = validate_hashes(dest, archives)
    with tempfile.TemporaryDirectory(prefix="ng-verify-") as tmp:
        scratch = Path(tmp).resolve()
        env = isolated_env(scratch)
        for name, (prefix, entries) in archives.items():
            root = unpack(dest / name, scratch, prefix, entries)
            if prefix == PLUGIN:
                validate_plugin(root / "nekogravity", v)
                probe_install(root, scratch, env, v, runtime)
            elif runtime:
                node(root, env, "--test", "tests/v2/redactor.test.mjs")
                print("Source archive: redactor tests passed", file=sys.stderr)
    return hashes


def release(dest=None, *, runtime=False):
    v = version()
    dest = dest or release_dir(v)
    archives = inventories(v)
    install_plugin.safe(dest).mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        stage = Path(tmp)
        for name, (prefix, entries) in archives.items():
            bundle(stage / name, prefix, entries)
        hashes = {name: digest(stage / name) for name in archives}
        (stage / CHECKSUMS).write_bytes((json.dumps(hashes, indent=2, sort_keys=True) + "\n").encode())
        (stage / SUMS).write_bytes(sums(hashes))
        require(verify(stage, runtime=runtime) == hashes, "release changed during verification")
        for name in (*archives, CHECKSUMS, SUMS):
            os.replace(stage / name, install_plugin.safe(dest / name))
    require(validate_hashes(dest, archives) == hashes, "published hashes changed")
    return hashes


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true", help="check existing archives against this checkout")
    parser.add_argument("--runtime", action="store_true", help="also exercise MCP, sidecar and source tests offline")
    parser.add_argument("--dest", type=Path, help="override release output directory (default: out/dist/v<version>)")
    args = parser.parse_args()
    try:
        print(json.dumps((verify if args.verify else release)(dest=args.dest, runtime=args.runtime), indent=2))
    except (OSError, ValueError, TypeError, KeyError, zipfile.BadZipFile, subprocess.TimeoutExpired) as exc:
        if isinstance(exc, OSError):
            file = Path(exc.filename) if exc.filename else None
            name = file.relative_to(ROOT).as_posix() if file and file.is_relative_to(ROOT) else "release file"
            print(f"GATE RED: {name}: {exc.strerror}", file=sys.stderr)
        else:
            print(f"GATE RED: {exc}", file=sys.stderr)
        sys.exit(1)
