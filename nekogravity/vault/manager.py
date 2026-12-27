"""Exclusive, crash-conscious local file vault. History is append-only."""
import hashlib
import hmac
import os
import re
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO, Iterator

from ..common import atomic_write, checked_id, dumps, file_lock, stamp, strict_json, sync_dir, uid
from ..config import ROOT, data_dir
from ..redactor import check_path, prepare_directory, redact


class LedgerCorruptError(RuntimeError):
    """An existing ledger failed structural validation."""


class LedgerRecoveryNeededError(RuntimeError):
    """Unaccounted blobs or an interrupted operation need inspection."""


class IntegrityError(RuntimeError):
    """A file changed or failed verification."""


def _digest(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _signature(stat: os.stat_result) -> tuple[int, ...]:
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def _copy(src: Path, dest: BinaryIO) -> str:
    """Verify that the opened object is the one validated by the caller."""
    h = hashlib.sha256()
    expected = _signature(src.stat(follow_symlinks=False))
    with src.open("rb") as source:
        if _signature(os.fstat(source.fileno())) != expected:
            raise IntegrityError("source changed during open")
        while block := source.read(1024 * 1024):
            h.update(block)
            dest.write(block)
        dest.flush()
        os.fsync(dest.fileno())
        if _signature(os.fstat(source.fileno())) != expected:
            raise IntegrityError("source changed during copy")
    return h.hexdigest()


def _valid_name(name: str) -> bool:
    return (isinstance(name, str) and name not in ("", ".", "..") and name == name.rstrip(" .")
            and not re.search(r'[\\/:*?"<>|\x00-\x1f]', name) and redact(name) == name)


def _validate(data: dict) -> None:
    if (set(data) != {"version", "items", "operations", "history", "pending"}
            or data["version"] != 1 or not isinstance(data["history"], list)):
        raise ValueError
    for key, item in data["items"].items():
        if (not re.fullmatch("[0-9a-f]{32}", key) or item["id"] != key
                or not _valid_name(item["name"]) or item["mode"] not in ("copy", "move")
                or item["status"] not in ("stored", "returned")
                or type(item["size"]) is not int or item["size"] < 0
                or type(item["mtime_ns"]) is not int
                or not re.fullmatch("[0-9a-f]{64}", item["sha256"])):
            raise ValueError
        stamp(item["created_at"])
    for operation, op in data["operations"].items():
        checked_id(operation)
        if op["type"] not in ("swallow", "spit") or not isinstance(op["result"], list):
            raise ValueError
        for row in op["result"]:
            if row["id"] not in data["items"] or not _valid_name(row["name"]):
                raise ValueError
    if any(h["operation_id"] not in data["operations"] for h in data["history"]):
        raise ValueError
    pending = data["pending"]
    if pending is not None:
        checked_id(pending["op"])
        if (pending["id"] not in data["items"] or not _valid_name(pending["name"])
                or not re.fullmatch("[0-9a-f]{64}", pending["directory"])):
            raise ValueError


def _delete_verified_windows(src: Path, expected: tuple[int, ...], sha: str) -> bool:
    """Hold a deny-write, deny-delete handle through validation and deletion."""
    import ctypes
    import msvcrt
    from ctypes import wintypes as w

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
    kernel.CreateFileW.restype = w.HANDLE
    kernel.SetFileInformationByHandle.argtypes = [w.HANDLE, ctypes.c_int, w.LPVOID, w.DWORD]
    kernel.CloseHandle.argtypes = [w.HANDLE]
    handle = kernel.CreateFileW(str(src), 0x80000000 | 0x10000, 1, None, 3, 0x00200000, None)
    if handle == w.HANDLE(-1).value:
        return False
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except OSError:
        kernel.CloseHandle(handle)
        raise
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if (info.st_nlink != 1 or _signature(info) != expected
                or hashlib.file_digest(stream, "sha256").hexdigest() != sha
                or _signature(os.fstat(fd)) != expected):
            return False
        disposition = w.BOOL(1)
        return bool(kernel.SetFileInformationByHandle(handle, 4, ctypes.byref(disposition),
                                                       ctypes.sizeof(disposition)))


class VaultManager:
    """Return files into an explicitly selected folder or the vault's returned folder."""
    def __init__(self, root: str | Path | None = None) -> None:
        self.root = prepare_directory(root or data_dir() / "vault")
        self.files = self.root / "files"
        self.ledger = self.root / "ledger.json"
        self.lock = self.root / ".lock"
        prepare_directory(self.files)

    def _load(self) -> tuple[str, dict]:
        if self.ledger.is_symlink() or self.ledger.is_junction():
            raise LedgerCorruptError("unsafe ledger")
        if not self.ledger.exists():
            if any(self.files.iterdir()) or self.ledger.with_suffix(".json.bak").exists():
                raise LedgerRecoveryNeededError("missing_with_blobs")
            return "fresh_empty", dict(version=1, items={}, operations={}, history=[], pending=None)
        try:
            data = strict_json(self.ledger.read_bytes())
            checksum = data.pop("checksum")
            if not hmac.compare_digest(checksum, hashlib.sha256(dumps(data).encode()).hexdigest()):
                raise ValueError
            _validate(data)
        except (ValueError, AttributeError, KeyError, TypeError, RecursionError, OSError):
            raise LedgerCorruptError("corrupt") from None
        return "ok", data

    @contextmanager
    def _locked(self) -> Iterator[tuple[str, dict]]:
        check_path(self.files, directory=True)
        if self.lock.is_symlink() or self.lock.is_junction():
            raise LedgerCorruptError("unsafe lock")
        with file_lock(self.lock, timeout=120):
            yield self._load()

    def ledger_state(self) -> str:
        """Report one of the four recovery states without replacing any ledger."""
        try:
            with self._locked() as (state, _):
                return state
        except LedgerCorruptError:
            return "corrupt"
        except LedgerRecoveryNeededError:
            return "missing_with_blobs"

    def _commit(self, data: dict) -> None:
        _validate(data)
        if self.ledger.exists():
            atomic_write(self.ledger.with_suffix(".json.bak"), self.ledger.read_bytes())
        checksum = hashlib.sha256(dumps(data).encode()).hexdigest()
        atomic_write(self.ledger, dumps(dict(data, checksum=checksum)).encode())

    @staticmethod
    def _operation(operation_id: str | None) -> str:
        key = uid() if operation_id is None else checked_id(operation_id)
        if redact(key) != key:
            raise ValueError("unsafe operation ID")
        return key

    @staticmethod
    def _prior(data: dict, op: str, kind: str) -> list | None:
        prior = data["operations"].get(op)
        if prior:
            if prior["type"] != kind:
                raise ValueError("operation ID already used for another method")
            return prior["result"]
        return None

    def _finish(self, data: dict, op: str, kind: str, result: list, reason: str = "",
                request_hash: str | None = None) -> None:
        data["operations"][op] = dict(type=kind, result=result)
        if request_hash:
            data["operations"][op]["request_hash"] = request_hash
        data["history"].append(dict(operation_id=op, event=kind, at=stamp(),
                                    ids=[r["id"] for r in result], reason=redact(reason)[:512]))
        data["pending"] = None
        self._commit(data)

    def _stage(self, src: Path, mode: str) -> tuple[dict, tuple[int, ...]]:
        check_path(src)
        before = _signature(src.stat())
        key = uid()
        tmp = self.root / (key + ".part")
        final = self.files / key
        try:
            with tmp.open("xb") as out:
                sha = _copy(src, out)
            os.utime(tmp, ns=(before[3], before[3]))
            if (_signature(tmp.stat())[2:] != before[2:] or _digest(tmp) != sha
                    or _digest(src) != sha or _signature(src.stat()) != before):
                raise IntegrityError("source or staged copy changed")
            if final.exists():
                raise IntegrityError("unexpected item collision")
            os.replace(tmp, final)
            sync_dir(self.files)
        finally:
            tmp.unlink(missing_ok=True)
        location = (dict(original_relative=src.parent.relative_to(ROOT).as_posix())
                    if src.is_relative_to(ROOT) else dict(original_dir=str(src.parent)))
        return (dict(id=key, name=src.name, **location, mode=mode, size=before[2], mtime_ns=before[3],
                     sha256=sha, created_at=stamp(), status="stored"), before)

    def _remove_original(self, src: Path, row: dict, signature: tuple[int, ...]) -> bool:
        try:
            check_path(src)
            self._verified(row)
            if os.name == "nt":
                return _delete_verified_windows(src, signature, row["sha256"])
            with src.open("rb") as original:
                if (_signature(os.fstat(original.fileno())) == signature
                        and hashlib.file_digest(original, "sha256").hexdigest() == row["sha256"]
                        and _signature(src.lstat()) == signature):
                    src.unlink()
                    return True
        except (OSError, ValueError, IntegrityError):
            return False
        return False

    def swallow_files(self, paths: list[str | Path], mode: str = "copy", *,
                      operation_id: str | None = None, reason: str = "") -> list[dict]:
        """Stage and verify the batch, commit receipts, then conditionally remove originals."""
        op = self._operation(operation_id)
        with self._locked() as (_, data):
            if not isinstance(paths, (tuple, list)) or not 1 <= len(paths) <= 256:
                raise ValueError("invalid batch")
            identity = [mode, [os.path.normcase(os.path.abspath(p)) for p in paths]]
            request_hash = hashlib.sha256(dumps(identity).encode()).hexdigest()
            prior = self._prior(data, op, "swallow")
            if prior is not None:
                if data["operations"][op].get("request_hash", request_hash) != request_hash:
                    raise ValueError("operation ID used with a different batch")
                return prior
            if data["pending"]:
                raise LedgerRecoveryNeededError("resume interrupted return first")
            if not isinstance(reason, str) or not isinstance(paths, (tuple, list)):
                raise ValueError("invalid batch metadata")
            if mode not in ("move", "copy") or not paths:
                raise ValueError("missing files or invalid mode")
            sources = [check_path(path) for path in paths]
            if len(set(sources)) != len(sources) or any(
                path.is_relative_to(self.root) or path.is_relative_to(data_dir())
                or path.is_relative_to(ROOT / "skins") or path.is_relative_to(ROOT / "nekogravity")
                or not _valid_name(path.name) for path in sources
            ):
                raise ValueError("duplicate or protected source")
            staged = []
            try:
                for src in sources:
                    staged.append(self._stage(src, mode))
            except Exception:
                for row, _ in staged:
                    (self.files / row["id"]).unlink(missing_ok=True)
                raise
            result = [dict(row, operation_id=op, original_removed=False) for row, _ in staged]
            data["items"].update({row["id"]: row for row, _ in staged})
            # A failed commit leaves the verified blobs for recovery and all originals intact.
            self._finish(data, op, "swallow", result, reason, request_hash)
            if mode == "move":
                for src, (row, sig), receipt in zip(sources, staged, result, strict=True):
                    receipt["original_removed"] = self._remove_original(src, row, sig)
                self._commit(data)
            return result

    def _verified(self, row: dict) -> Path:
        src = check_path(self.files / row["id"])
        if src.stat().st_size != row["size"] or _digest(src) != row["sha256"]:
            raise IntegrityError("blob checksum mismatch")
        return src

    def spit_out(self, item_id: str | None = None, target_dir: str | Path | None = None,
                 *, operation_id: str | None = None) -> dict:
        """Persist intent before exclusive creation. Retry an interrupted commit in place."""
        op = self._operation(operation_id)
        with self._locked() as (_, data):
            prior = self._prior(data, op, "spit")
            if prior is not None:
                if item_id is not None and item_id != prior[0]["id"]:
                    raise ValueError("operation ID used with a different item")
                return prior[0]
            pending = data["pending"]
            if pending:
                if pending["op"] != op or item_id not in (None, pending["id"]):
                    raise LedgerRecoveryNeededError("resume interrupted return first")
                item_id = pending["id"]
            candidates = [r for r in data["items"].values() if r["status"] == "stored"
                          and (item_id is None or r["id"] == checked_id(item_id))]
            if not candidates:
                raise KeyError("no stored item")
            row = min(candidates, key=lambda r: (r["created_at"], r["id"]))
            src = self._verified(row)
            if target_dir == ":original:":
                if row.get("original_relative"):
                    target_dir = ROOT / row["original_relative"]
                    if not target_dir.is_relative_to(ROOT):
                        raise ValueError("invalid source")
                elif row.get("original_dir"):
                    target_dir = row["original_dir"]
                else:
                    raise ValueError("original directory unavailable")
            target = Path(target_dir) if target_dir is not None else self.root / "returned"
            if target_dir is None:
                target.mkdir(exist_ok=True)
            target = check_path(target, directory=True)
            if target.is_relative_to(self.root) and target != self.root / "returned":
                raise ValueError("invalid destination")
            directory = hashlib.sha256(os.fsencode(target)).hexdigest()
            if pending and directory != pending["directory"]:
                raise LedgerRecoveryNeededError("resume in original directory")
            original = Path(row["name"])
            for index in range(10000):
                name = original.name if not index else f"{original.stem} ({index}){original.suffix}"
                if pending:
                    name = pending["name"]
                dest = target / name
                if pending and dest.exists():
                    if _digest(check_path(dest)) != row["sha256"]:
                        raise LedgerRecoveryNeededError("partial return requires inspection")
                    break
                if not pending and (dest.exists() or dest.is_symlink()):
                    continue
                data["pending"] = dict(op=op, id=row["id"], name=name, directory=directory)
                self._commit(data)
                try:
                    out = dest.open("xb")
                except FileExistsError:
                    pending = None
                    continue
                except OSError:
                    if pending is None:
                        data["pending"] = None
                        self._commit(data)
                    raise
                signature = None
                try:
                    with out:
                        signature = _signature(os.fstat(out.fileno()))
                        sha = _copy(src, out)
                    if (sha != row["sha256"] or _digest(check_path(dest)) != sha
                            or _digest(src) != sha or dest.stat().st_size != row["size"]):
                        raise IntegrityError("return verification failed")
                    sync_dir(target)
                except Exception:
                    if signature and dest.exists() and _signature(dest.lstat())[:2] == signature[:2]:
                        dest.unlink()
                        data["pending"] = None
                        self._commit(data)
                    raise
                break
            else:
                raise FileExistsError("destination name exhausted")
            row["status"] = "returned"
            result = dict(id=row["id"], name=dest.name, operation_id=op, sha256=row["sha256"])
            self._finish(data, op, "spit", [result])
            return result

    def list_items(self, *, include_returned: bool = False) -> list[dict]:
        """List stored items, optionally including the retained history of returned blobs."""
        with self._locked() as (_, data):
            return [row for row in data["items"].values() if include_returned or row["status"] == "stored"]

    def history(self) -> list[dict]:
        """Return committed operations in chronological order."""
        with self._locked() as (_, data):
            return data["history"]

    def search(self, query: str) -> list[dict]:
        """Find stored files by case-insensitive filename substring."""
        return [r for r in self.list_items() if query.casefold() in r["name"].casefold()]

    def stats(self) -> dict:
        """Report the count and bytes of items still awaiting return."""
        rows = self.list_items()
        return dict(count=len(rows), bytes=sum(r["size"] for r in rows))

    def verify_integrity(self) -> dict:
        """Check all retained blobs and flag orphaned files or incomplete returns."""
        with self._locked() as (_, data):
            bad = []
            for row in data["items"].values():
                try:
                    self._verified(row)
                except (OSError, ValueError, IntegrityError):
                    bad.append(row["id"])
            orphans = sorted(p.name for p in self.files.iterdir() if p.name not in data["items"])
            return dict(ok=not (bad or orphans or data["pending"]), failed=bad,
                        orphans=orphans, pending=data["pending"], checked=len(data["items"]))

