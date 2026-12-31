"""Install NekoGravity AGY plugin by atomic directory swap. Global config.json is never touched."""
import argparse
import contextlib
import datetime
import hashlib
import json
import math
import os
import re
import shutil
import sys
import time
import uuid
from pathlib import Path

SOURCE = Path(__file__).resolve().parent.parent
NAME = "nekogravity"
ROOT_FILES = ("plugin.json", "hooks.json", "mcp_config.json", "LICENSE", "NOTICE.md",
              "tools/ensure_desktop_runtime.mjs")
BUNDLE_DIRS = ("assets", "hooks", "lib", "mcp", "rules", "skills", "sidecars/nekogravity", "skins/gemini-chibi")
SKIP_DIRS = {"node_modules", ".preview", "__pycache__", "data", "out", ".git"}
SKIP_EXTS = {".pyc", ".pyo", ".log"}


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def strict_json(raw):
    text = raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else str(raw)
    def unique(pairs):
        out = dict(pairs)
        if len(out) != len(pairs):
            raise ValueError("duplicate key")
        return out
    def finite(value):
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("non-finite JSON number")
        return number
    return json.loads(text, object_pairs_hook=unique, parse_constant=finite, parse_float=finite)


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def uid():
    return uuid.uuid4().hex


def checked_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", value):
        raise ValueError("invalid snapshot id")
    return value


def atomic_write(dest: Path, data: bytes):
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f"{dest.name}.{uuid.uuid4().hex}.part")
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, dest)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


@contextlib.contextmanager
def file_lock(lock_path: Path, timeout: float = 5.0):
    deadline = time.monotonic() + timeout
    fd = None
    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_RDWR)
            break
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise TimeoutError("lock busy")
            time.sleep(0.05)
    try:
        yield
    finally:
        if fd is not None:
            os.close(fd)
        lock_path.unlink(missing_ok=True)


def safe(path: Path) -> Path:
    if (path.absolute() != path.resolve() or path.is_symlink() or path.is_junction()
            or (path.is_file() and path.stat().st_nlink != 1)):
        raise ValueError("alias rejected")
    return path


def collect_files(source: Path = SOURCE):
    def fail(error):
        raise error

    files = []
    for rel in ROOT_FILES:
        p = safe(source / rel)
        if p.is_file():
            files.append(rel)
        elif p.exists() or rel not in {"LICENSE", "NOTICE.md"}:
            raise ValueError(f"missing or invalid plugin file: {rel}")
    for rel_dir in BUNDLE_DIRS:
        base = safe(source / rel_dir)
        if rel_dir == "assets" and not base.exists():
            continue
        if not base.is_dir():
            raise ValueError(f"missing plugin directory: {rel_dir}")
        for dp, dns, fns in os.walk(base, onerror=fail):
            for d in dns:
                safe(Path(dp) / d)
            dns[:] = sorted(d for d in dns if d not in SKIP_DIRS and not d.startswith("."))
            for fn in sorted(fns):
                full = safe(Path(dp) / fn)
                if Path(fn).suffix.lower() in SKIP_EXTS:
                    continue
                if not full.is_file():
                    raise ValueError("invalid plugin file")
                files.append(full.relative_to(source).as_posix())
    return tuple(sorted(set(files)))


def inventory(root: Path):
    if not root.exists():
        return {}
    if not safe(root).is_dir():
        raise ValueError("directory required")
    result = {}
    for path in root.rglob("*"):
        safe(path)
        if path.is_file():
            if path.stat().st_size > 32 * 1024 * 1024:
                raise ValueError("oversized plugin file")
            content = path.read_bytes()
            if re.search(rb'(?i)(?:csrf[_-]?token|api[_-]?key)["\x27]?\s*[:=]\s*["\x27]?[\w-]{8,}', content):
                raise ValueError("credential-like data in plugin")
            result[path.relative_to(root).as_posix()] = hashlib.sha256(content).hexdigest()
    return result


def read_info(history: Path, key: str):
    item = safe(history / checked_id(key))
    info = strict_json(safe(item / "manifest.json").read_bytes())
    if info["id"] != key or inventory(safe(item / "original")) != info["files"]:
        raise ValueError("snapshot verification failed")
    return info


def restore_interrupted(history: Path, target: Path):
    marker = safe(history / "pending.json")
    if not marker.exists():
        return
    key = checked_id(strict_json(marker.read_bytes())["id"])
    snapshot = safe(history / key)
    info = strict_json(safe(snapshot / "manifest.json").read_bytes())
    original = safe(snapshot / "original")
    if original.exists() and inventory(original) != info["files"]:
        raise ValueError("damaged backup")
    if (target.exists() and inventory(target) == info["after"]) or (
            not target.exists() and not info["after"] and original.exists()):
        atomic_write(history / "latest.json", dumps({"id": key}).encode())
    elif original.exists() and not target.exists():
        os.rename(original, target)
    elif inventory(target) != info["files"]:
        raise ValueError("unknown interrupted installation")
    marker.unlink()


def operate(action, target_dir=None, *, dry_run=False, snapshot=None):
    if action not in ("status", "install", "uninstall", "rollback"):
        raise ValueError("unknown command")
    base = safe(Path(target_dir if target_dir else Path.home() / ".gemini" / "config" / "plugins").absolute())
    target = safe(base / NAME)
    history = safe(base / ".nekogravity-history")
    if base == base.parent or base.is_relative_to(SOURCE) or SOURCE.is_relative_to(target):
        raise ValueError("unsafe target")
    files_list = collect_files(SOURCE)
    plan = dict(action=action, dry_run=dry_run, plugin=NAME, installed=target.is_dir(),
                interrupted=(history / "pending.json").exists(), target=str(target))
    if action == "status":
        files = inventory(target)
        expected = {f: hashlib.sha256((SOURCE / f).read_bytes()).hexdigest() for f in files_list}
        return plan | dict(matches=all(files.get(f) == v for f, v in expected.items()),
                           file_count=len(files_list),
                           backups=len(list(history.glob("*/manifest.json"))))
    if dry_run:
        if action == "rollback":
            key = snapshot or strict_json(safe(history / "latest.json").read_bytes())["id"]
            read_info(history, key)
        return plan | dict(files=list(files_list) if action == "install" else sorted(inventory(target)))
    history.mkdir(parents=True, exist_ok=True)
    with file_lock(safe(history / "writer.lock"), 5):
        restore_interrupted(history, target)
        before = inventory(target)
        if action == "uninstall" and not target.exists():
            return plan | dict(changed=False)
        key = uid()
        archive = history / key
        stage = archive / "staged"
        archive.mkdir()
        if action == "install":
            for name in files_list:
                src, dst = safe(SOURCE / name), stage / name
                dst.parent.mkdir(exist_ok=True, parents=True)
                atomic_write(dst, src.read_bytes())
            if strict_json((stage / "plugin.json").read_bytes())["name"] != NAME:
                raise ValueError("invalid manifest")
        if action == "rollback":
            previous = checked_id(snapshot or strict_json(safe(history / "latest.json").read_bytes())["id"])
            info = read_info(history, previous)
            if info["existed"]:
                shutil.copytree(history / previous / "original", stage)
                if inventory(stage) != info["files"]:
                    raise ValueError("rollback checksum mismatch")
        after = inventory(stage)
        metadata = dict(id=key, action=action, at=stamp(), existed=target.exists(), files=before, after=after)
        atomic_write(archive / "manifest.json", dumps(metadata).encode())
        marker = history / "pending.json"
        atomic_write(marker, dumps(dict(id=key)).encode())
        try:
            if target.exists():
                try:
                    os.rename(target, archive / "original")
                    read_info(history, key)
                    if stage.exists():
                        os.rename(stage, target)
                except PermissionError:
                    # On Windows, an active AGY sidecar/MCP child holds a directory handle
                    # on target. Snapshot original via copy and atomically update files in place.
                    if not (archive / "original").exists():
                        shutil.copytree(target, archive / "original")
                    read_info(history, key)
                    if stage.exists():
                        staged_files = set(after.keys())
                        for rel in sorted(staged_files):
                            dst = target / rel
                            if before.get(rel) == after.get(rel) and dst.is_file():
                                continue
                            dst.parent.mkdir(parents=True, exist_ok=True)
                            atomic_write(dst, (stage / rel).read_bytes())
                        for rel in sorted(set(before.keys()) - staged_files):
                            try:
                                (target / rel).unlink(missing_ok=True)
                            except OSError:
                                pass
                        shutil.rmtree(stage, ignore_errors=True)
                    else:
                        shutil.rmtree(target, ignore_errors=True)
            elif stage.exists():
                os.rename(stage, target)
            atomic_write(history / "latest.json", dumps(dict(id=key)).encode())
            marker.unlink()
            prune_history(history, key)
        except OSError:
            restore_interrupted(history, target)
            raise
        return plan | dict(changed=True, installed=target.is_dir(), backup_id=key, file_count=len(after))


HISTORY_PHYSICAL_KEEP = 3


def prune_history(history: Path, latest_id: str):
    try:
        physical = []
        for entry in history.iterdir():
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", entry.name):
                continue
            if not entry.is_dir() or entry.is_symlink() or entry.is_junction():
                continue
            mf = entry / "manifest.json"
            orig = entry / "original"
            if not mf.is_file() or not orig.is_dir():
                continue
            ts = entry.stat().st_mtime
            try:
                info = strict_json(mf.read_bytes())
                parsed = datetime.datetime.fromisoformat(str(info.get("at", "")).replace("Z", "+00:00"))
                ts = parsed.timestamp()
            except Exception:
                pass
            physical.append((ts, entry.name, entry))
        physical.sort(key=lambda item: (item[0], item[1]), reverse=True)
        keep = {latest_id}
        for _, name, _ in physical:
            if len(keep) < HISTORY_PHYSICAL_KEEP:
                keep.add(name)
        for _, name, entry in physical:
            if name not in keep:
                shutil.rmtree(entry, ignore_errors=True)
    except Exception:
        pass


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("status", "install", "uninstall", "rollback"))
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--target-dir", type=Path)
    parser.add_argument("--snapshot")
    args = parser.parse_args(argv)
    try:
        print(dumps(operate(**vars(args))))
        return 0
    except (ValueError, KeyError, TypeError, OSError, RuntimeError) as exc:
        print(dumps(dict(error="操作未完成，请检查插件目录、备份清单和权限", detail=str(exc))), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
