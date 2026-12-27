import multiprocessing
import os
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import pytest

from nekogravity.vault.manager import (IntegrityError, LedgerCorruptError,
                                       LedgerRecoveryNeededError, VaultManager)


def _swallow(args):
    root, file = args
    return VaultManager(root).swallow_files([file], operation_id=file.stem)[0]


def _spit(root):
    return VaultManager(root).spit_out(operation_id="repeat")


def test_process_race(tmp_path):
    root = tmp_path / "vault"
    inputs = [tmp_path / f"note{i}.txt" for i in range(8)]
    for i, file in enumerate(inputs):
        file.write_bytes(bytes([i]) * 10001)
    with ProcessPoolExecutor(4, mp_context=multiprocessing.get_context("spawn")) as pool:
        receipts = list(pool.map(_swallow, [(root, file) for file in inputs * 2]))
        assert receipts[:8] == receipts[8:]
        results = list(pool.map(_spit, [root] * 10))
    assert all(result == results[0] for result in results)
    vault = VaultManager(root)
    assert vault.stats() == {"count": 7, "bytes": 70007}
    assert len(list((root / "returned").iterdir())) == 1
    assert vault.verify_integrity()["ok"] and len(vault.history()) == 9


@pytest.fixture
def loaded(tmp_path):
    v = VaultManager(tmp_path / "vault")
    assert v.ledger_state() == "fresh_empty"
    p = tmp_path / "input.txt"
    p.write_bytes(b"original")
    receipt = v.swallow_files([p], operation_id="copy")
    assert receipt == v.swallow_files([p], operation_id="copy")
    assert v.ledger_state() == "ok"
    return v, p, receipt[0]["id"]


def test_ledger_states(loaded):
    v, p, _ = loaded
    v.ledger.write_bytes(b'{"version": 1}')
    with pytest.raises(LedgerCorruptError):
        v.swallow_files([p], "move")
    assert p.exists() and v.ledger.read_bytes() == b'{"version": 1}'
    assert v.ledger_state() == "corrupt"
    v.ledger.unlink()
    assert v.ledger_state() == "missing_with_blobs"
    with pytest.raises(LedgerRecoveryNeededError):
        v.swallow_files([p])
    assert not v.ledger.exists()


def test_tamper(loaded):
    v, _, mid = loaded
    (v.files / mid).write_bytes(b"tampered")
    assert v.verify_integrity()["failed"] == [mid]
    with pytest.raises(IntegrityError):
        v.spit_out(mid)


def test_same_name_and_crash_replay(loaded, monkeypatch):
    v, p, mid = loaded
    commit = v._commit

    def fail_final(data):
        if "restore" in data["operations"]:
            raise OSError("simulated interruption")
        commit(data)
    monkeypatch.setattr(v, "_commit", fail_final)
    with pytest.raises(OSError):
        v.spit_out(mid, p.parent, operation_id="restore")
    v = VaultManager(v.root)
    result = v.spit_out(mid, p.parent, operation_id="restore")
    assert result["name"] == "input (1).txt"
    assert v.spit_out(operation_id="restore") == result
    assert (p.parent / result["name"]).read_bytes() == p.read_bytes() == b"original"
    assert len(list(p.parent.glob("input*"))) == 2
    assert (v.root / "ledger.json.bak").exists()
    assert v.verify_integrity()["ok"]


def test_post_commit_tampering(loaded, monkeypatch):
    v, p, _ = loaded
    commit = v._commit
    before = p.stat()

    def tamper(data):
        commit(data)
        p.write_bytes(b"modified")
        os.utime(p, ns=(before.st_atime_ns, before.st_mtime_ns))
    monkeypatch.setattr(v, "_commit", tamper)
    receipt = v.swallow_files([p], "move", operation_id="move")
    assert not receipt[0]["original_removed"]
    assert p.read_bytes() == b"modified" and v.verify_integrity()["ok"]


def test_commit_failure_and_move(loaded, monkeypatch):
    v, p, _ = loaded
    with monkeypatch.context() as patch:
        def fail(data):
            raise OSError
        patch.setattr(v, "_commit", fail)
        with pytest.raises(OSError):
            v.swallow_files([p], "move")
    assert p.read_bytes() == b"original"
    assert v.verify_integrity()["orphans"]
    receipt = v.swallow_files([p], "move", operation_id="safety")
    assert not p.exists() and receipt[0]["original_removed"]
    assert v.swallow_files([p], "move", operation_id="safety") == receipt


def test_link_and_traversal(loaded):
    v, p, _ = loaded
    with pytest.raises(ValueError):
        v.swallow_files([v.root / ".." / p.name])
    with pytest.raises(ValueError):
        v.spit_out("../outside")
    outside = p.parent / "other"
    outside.mkdir()
    (outside / "note").write_bytes(b"x")
    link = p.parent / "alias"
    try:
        link.symlink_to(outside, target_is_directory=True)
    except OSError:
        import _winapi
        _winapi.CreateJunction(str(outside), str(link))
    with pytest.raises(ValueError):
        v.swallow_files([link / "note"])
    with pytest.raises(ValueError):
        v.spit_out(target_dir=link)
    assert (outside / "note").read_bytes() == b"x"



def test_permission_failure_recoverable(loaded, monkeypatch):
    v, p, mid = loaded
    dest = p.parent / "dest"
    dest.mkdir()
    original_open = Path.open

    def deny(path, mode="r", *args, **kwargs):
        if path.parent == dest and mode == "xb":
            raise PermissionError("denied")
        return original_open(path, mode, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "open", deny)
        with pytest.raises(PermissionError):
            v.spit_out(mid, dest, operation_id="denied")
    assert v.verify_integrity()["ok"]
    v.spit_out(mid, dest, operation_id="retry")
    assert (dest / p.name).read_bytes() == b"original"


def test_ledger_mutation_is_not_repaired(loaded):
    import json
    v, p, mid = loaded
    data = json.loads(v.ledger.read_bytes())
    data["items"][mid]["name"] = "foreign.txt"
    corrupt = json.dumps(data).encode()
    v.ledger.write_bytes(corrupt)
    with pytest.raises(LedgerCorruptError):
        v.spit_out(mid)
    assert v.ledger.read_bytes() == corrupt


def test_hardlink(loaded):
    v, p, mid = loaded
    alias = p.parent / "link"
    alias.hardlink_to(p)
    with pytest.raises(ValueError):
        v.swallow_files([alias], mode="move")
    assert p.exists() and alias.exists()

