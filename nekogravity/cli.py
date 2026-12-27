"""NekoGravity local administration. JSON output never includes connection material."""
import argparse
import sqlite3
import sys
import time
import os
from pathlib import Path

from . import __version__
from .common import checked_id, dumps, file_lock
from .config import DEFAULT_PERSONA, data_dir, DEFAULT_SKIN


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="nekogravity")
    parser.add_argument("--version", action="version", version=__version__)
    commands = parser.add_subparsers(dest="command", required=True)
    daemon = commands.add_parser("daemon")
    daemon.add_argument("--port",type=int,default=18796)
    daemon.add_argument("--owned",action="store_true",help=argparse.SUPPRESS)
    for command in ("pet","start","stop","dashboard","selftest"):
        commands.add_parser(command)
    for command in ("install-plugin","uninstall-plugin"):
        installer = commands.add_parser(command)
        installer.add_argument("--dry-run",action="store_true")
        installer.add_argument("--target-dir",type=Path)
    for command in ("skin-check","skin-import","capture-preview"):
        commands.add_parser(command).add_argument("directory",type=Path)
    commands.add_parser("status", help="probe the local AGY endpoint")
    for name in ("memory-status", "mcp", "ask"):
        cmd = commands.add_parser(name)
        cmd.add_argument("--partition", choices=["work", "chat"], default="chat" if name == "ask" else "work")
        if name == "ask":
            cmd.add_argument("--persona", default=DEFAULT_PERSONA)
    commands.add_parser("backup").add_argument("--label", default="manual")
    commands.add_parser("restore").add_argument("snapshot_id")
    commands.add_parser("validate-skin").add_argument("directory", type=Path)
    commands.add_parser("consolidate").add_argument("--watch", action="store_true")
    vault = commands.add_parser("vault")
    sub = vault.add_subparsers(dest="action", required=True)
    for action in ("status", "list", "verify", "history"):
        sub.add_parser(action)
    put = sub.add_parser("swallow")
    put.add_argument("--mode", choices=["copy", "move"], default="copy")
    put.add_argument("--operation-id", required=True)
    put.add_argument("paths", nargs="+", type=Path)
    get = sub.add_parser("spit")
    get.add_argument("--operation-id", required=True)
    get.add_argument("--target-dir", type=Path)
    get.add_argument("--item-id")
    return parser


def _admin(args):
    from .server.client import call
    cmd = args.command
    if cmd == "status":
        status = call("status")
        return {k: status[k] for k in ("connected","demo_mode")}, 0
    if cmd == "skin-import":
        result = call("skins/validate", {"directory": str(args.directory.absolute()), "import": True})
        result.pop("previews", None)
        return result, int(not result["imported"])
    if cmd == "memory-status":
        return call("status")["memories"][args.partition], 0
    if cmd == "ask":
        data = sys.stdin.buffer.read(16385)
        if len(data)>16384:
            raise ValueError("input too long")
        return call("admin",dict(action="ask",persona=args.persona,text=data.decode(),
                                 partition=args.partition)), 0
    if cmd == "backup":
        return call("admin",dict(action="backup",label=args.label)), 0
    if cmd == "restore":
        return call("memories/backups/"+checked_id(args.snapshot_id)+"/restore",{}), 0
    if cmd == "consolidate":
        if args.watch:
            # The daemon drains pending tickets itself for the lifetime of this session.
            while True:
                time.sleep(5)
                call("settings")
        return call("admin",dict(action="consolidate")), 0
    if cmd == "vault":
        if args.action == "swallow":
            return call("vault/swallow",dict(paths=[str(p.absolute()) for p in args.paths],
                        operation_id=args.operation_id,mode=args.mode))["items"], 0
        if args.action == "spit":
            return call("admin",dict(action="spit",item_id=args.item_id,operation_id=args.operation_id,
                target_dir=str(args.target_dir.absolute()) if args.target_dir else None)), 0
        if args.action == "list":
            return call("vault")["items"], 0
        if args.action == "verify":
            value = call("vault/verify",{})
            return value, int(not value["ok"])
        if args.action == "history":
            return call("admin",dict(action="history")), 0
        value = call("admin",dict(action="vault-status"))
        return value, int(value["state"] not in ("fresh_empty","ok"))
    raise ValueError("unknown command")


def dispatch(args):
    cmd=args.command
    if cmd in ("install-plugin","uninstall-plugin"):
        from importlib.util import find_spec
        if find_spec("nekogravity.tools"):
            from .tools.install_plugin import operate
        else:
            from tools.install_plugin import operate
        return operate(cmd.split("-")[0],args.target_dir,dry_run=args.dry_run),0
    if cmd=="capture-preview":
        os.environ["QT_QPA_PLATFORM"]="offscreen"
        from .ui.preview import capture
        return {"images":capture(args.directory)},0
    if cmd in ("validate-skin","skin-check"):
        args.command="validate-skin"
        from .skins.loader import validate_skin_dir
        result = validate_skin_dir(args.directory)
        return result, int(bool(result["errors"]))
    if cmd=="daemon":
        from .server.daemon import run
        run(args.port, args.owned)
        return {"stopped":True},0
    if cmd in ("pet","start"):
        from .ui.tray import run
        return {"stopped": True},run()
    from .server.client import dashboard, call
    if cmd=="dashboard":
        dashboard()
        return {"opened":True},0
    if cmd=="stop":
        path=data_dir()/"runtime_state.json"
        if not path.exists():
            return {"stopped":True},0
        try:
            call("shutdown",{})
        except (OSError,ValueError):
            # No process owns the directory. Never terminate an unrelated recycled PID.
            with file_lock(path.parent/"writer.lock",1):
                path.unlink(missing_ok=True)
            return {"stopped":True,"stale_state":True},0
        for _ in range(700):
            if not path.exists():
                return {"stopped":True},0
            time.sleep(.1)
        raise TimeoutError
    if cmd=="selftest":
        from .server.selftest import diagnose
        checks = diagnose()
        return checks, int(not checks["ok"])
    from .server.client import control_session
    with control_session():
        return _admin(args)


def main() -> int:
    """Dispatch a local command and output only structured, sanitized errors."""
    if sys.argv[1:2]==["--capture-preview"]:
        sys.argv[1]="capture-preview"
    args = _parser().parse_args()
    if args.command == "mcp":
        from .memory.mcp_server import main as serve
        serve(["--partition", args.partition])
        return 0
    try:
        result, code = dispatch(args)
        if sys.stdout is None:
            return code
        sys.stdout.buffer.write((dumps(result) + "\n").encode())
        return code
    except (RuntimeError, ValueError, KeyError, OSError, sqlite3.Error) as exc:
        if sys.stderr is None:
            return 1
        sys.stderr.write(dumps(dict(error=type(exc).__name__, message="Local operation failed")) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

