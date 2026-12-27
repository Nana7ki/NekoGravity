"""Install a single plugin by directory rename. Global hook configuration is never opened."""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from pathlib import Path

if __name__=="__main__" and not __package__:
    sys.path.insert(0,str(Path(__file__).resolve().parent.parent))
from nekogravity.common import atomic_write, checked_id, dumps, file_lock, stamp, strict_json, uid
from nekogravity.config import ROOT

SOURCE = (ROOT if (ROOT/"pyproject.toml").is_file() else Path(__file__).parents[1])/"agy_plugin"
FILES = ("plugin.json","hooks.json","hook_runner.py","local_link.py",
         "sidecars/nekogravity_bridge/sidecar.json","sidecars/nekogravity_bridge/sidecar.py")
NAME = "nekogravity"


def safe(path):
    if (path.absolute()!=path.resolve() or path.is_symlink() or path.is_junction()
            or path.is_file() and path.stat().st_nlink!=1):
        raise ValueError("alias rejected")
    return path


def inventory(root):
    if not root.exists():
        return {}
    if not safe(root).is_dir():
        raise ValueError("directory required")
    result = {}
    for path in root.rglob("*"):
        safe(path)
        if path.is_file():
            if path.stat().st_size > 32*1024*1024:
                raise ValueError("oversized plugin file")
            content = path.read_bytes()
            if re.search(rb'(?i)(?:csrf[_-]?token|api[_-]?key)["\x27]?\s*[:=]\s*["\x27]?[\w-]{8,}',content):
                raise ValueError("credential-like data in plugin")
            result[path.relative_to(root).as_posix()] = hashlib.sha256(content).hexdigest()
    return result


def read_info(history,key):
    item = safe(history/checked_id(key))
    info = strict_json(safe(item/"manifest.json").read_bytes())
    if info["id"]!=key or inventory(safe(item/"original"))!=info["files"]:
        raise ValueError("snapshot verification failed")
    return info


def restore_interrupted(history,target):
    marker = safe(history/"pending.json")
    if not marker.exists():
        return
    key = checked_id(strict_json(marker.read_bytes())["id"])
    snapshot = safe(history/key)
    info = strict_json(safe(snapshot/"manifest.json").read_bytes())
    original = safe(snapshot/"original")
    if original.exists() and inventory(original)!=info["files"]:
        raise ValueError("damaged backup")
    if target.exists() and inventory(target)==info["after"] or (
            not target.exists() and not info["after"] and original.exists()):
        atomic_write(history/"latest.json",dumps({"id":key}).encode())
    elif original.exists() and not target.exists():
        os.rename(original,target)
    elif inventory(target)!=info["files"]:
        raise ValueError("unknown interrupted installation")
    marker.unlink()


def operate(action, target_dir=None, *, dry_run=False, snapshot=None):
    if action not in ("status","install","uninstall","rollback"):
        raise ValueError("unknown command")
    base = safe(Path(target_dir if target_dir else Path.home()/".gemini"/"antigravity"/"plugins").absolute())
    target = safe(base/NAME)
    history = safe(base/".nekogravity-history")
    if base==base.parent or base.is_relative_to(SOURCE) or SOURCE.is_relative_to(target):
        raise ValueError("unsafe target")
    plan = dict(action=action,dry_run=dry_run,plugin=NAME,installed=target.is_dir(),
                interrupted=(history/"pending.json").exists())
    if action=="status":
        files = inventory(target)
        expected = {f:hashlib.sha256((SOURCE/f).read_bytes()).hexdigest() for f in FILES}
        return plan | dict(matches=all(files.get(f)==v for f,v in expected.items()),
                           backups=len(list(history.glob("*/manifest.json"))))
    if dry_run:
        if action=="rollback":
            key = snapshot or strict_json(safe(history/"latest.json").read_bytes())["id"]
            read_info(history,key)
        return plan | dict(files=list(FILES) if action=="install" else sorted(inventory(target)))
    history.mkdir(parents=True,exist_ok=True)
    with file_lock(safe(history/"writer.lock"),5):
        restore_interrupted(history,target)
        before = inventory(target)
        if action=="uninstall" and not target.exists():
            return plan | dict(changed=False)
        key = uid()
        archive = history/key
        stage = archive/"staged"
        archive.mkdir()
        if action=="install":
            for name in FILES:
                src,dst = safe(SOURCE/name),stage/name
                dst.parent.mkdir(exist_ok=True,parents=True)
                atomic_write(dst,src.read_bytes())
            if strict_json((stage/"plugin.json").read_bytes())["name"]!=NAME:
                raise ValueError("invalid manifest")
        if action=="rollback":
            previous = checked_id(snapshot or strict_json(safe(history/"latest.json").read_bytes())["id"])
            info = read_info(history,previous)
            if info["existed"]:
                shutil.copytree(history/previous/"original",stage)
                if inventory(stage)!=info["files"]:
                    raise ValueError("rollback checksum mismatch")
        after = inventory(stage)
        metadata = dict(id=key,action=action,at=stamp(),existed=target.exists(),files=before,after=after)
        atomic_write(archive/"manifest.json",dumps(metadata).encode())
        marker = history/"pending.json"
        atomic_write(marker,dumps(dict(id=key)).encode())
        try:
            if target.exists():
                os.rename(target,archive/"original")
                read_info(history,key)
            if stage.exists():
                os.rename(stage,target)
            atomic_write(history/"latest.json",dumps(dict(id=key)).encode())
            marker.unlink()
        except OSError:
            restore_interrupted(history,target)
            raise
        return plan | dict(changed=True,installed=target.is_dir(),backup_id=key)


def main(argv=None):
    parser=argparse.ArgumentParser()
    parser.add_argument("action",choices=("status","install","uninstall","rollback"))
    parser.add_argument("--dry-run",action="store_true")
    parser.add_argument("--target-dir",type=Path)
    parser.add_argument("--snapshot")
    args=parser.parse_args(argv)
    try:
        print(dumps(operate(**vars(args))))
        return 0
    except (ValueError,KeyError,TypeError,OSError,RuntimeError):
        print(dumps(dict(error="操作未完成，请检查插件目录、备份清单和权限")),file=sys.stderr)
        return 1


if __name__=="__main__":
    raise SystemExit(main())
