"""Exercise a new, isolated loopback daemon without inheriting live credentials."""
import os
import tempfile
import threading
from pathlib import Path
from contextlib import contextmanager

import PySide6

from ..config import DEFAULT_SKIN, data_dir
from .client import call
from .daemon import Daemon, WEB


@contextmanager
def isolated(tmp):
    saved = {name: os.environ.pop(name, None) for name in
             ("NEKOGRAVITY_DATA_DIR", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN")}
    try:
        os.environ["NEKOGRAVITY_DATA_DIR"] = tmp
        yield
    finally:
        os.environ.pop("NEKOGRAVITY_DATA_DIR", None)
        for name, value in saved.items():
            if value is not None:
                os.environ[name] = value


def diagnose():
    directory = data_dir()
    directory.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory) as tmp, isolated(tmp):
        with Daemon(0) as server:
            worker = threading.Thread(target=server.serve_forever,daemon=True)
            worker.start()
            try:
                diag = call("skins/validate",{})
                demo = call("interact",{"event":"greet"})
                snapshot = call("memories/backups",{})["id"]
                health = dict(offline=demo["demo_mode"] and demo["trace"]["source_channel"]=="demo_offline",
                              loopback=server.server_address[0]=="127.0.0.1",
                              vault=call("vault/verify",{})["ok"],
                              memory=bool(call("memories/backups/"+snapshot+"/restore",{})["undo_snapshot_id"]),
                              web=all((WEB/f).stat().st_size>0 for f in ("index.html","app.js","style.css")),
                              sprites=not diag["errors"] and not diag["warnings"],
                              qt_version=PySide6.__version__=="6.12.1")
            finally:
                server.shutdown()
                worker.join()
        health["shutdown"] = not (Path(tmp)/"runtime_state.json").exists()
        return dict(ok=all(health.values()), checks=health, skin=DEFAULT_SKIN, qt=PySide6.__version__,
                    frames=diag.get("frame_count",0), sequence_count=diag.get("sequence_count",0))
