"""Privacy boundary shared by persistence, inference and file ingestion."""
from __future__ import annotations

import os
import re
from pathlib import Path, PureWindowsPath

_BLOCK = "[REDACTED]"
_PRIVATE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\Z)", re.S)
_SECRETS = re.compile(
    r"(?i)(?:\b(?:set-cookie|cookie)\s*:\s*[^\r\n]*|\b(?:bearer|basic)\s+[^\s,;\x22']+|"
    r"(?<![\w-])(?:[\w-]{0,96}(?:api[-_ ]?key|csrf(?:[-_]?token)?|access[-_]?token|refresh[-_]?token|"
    r"auth(?:orization)?|password|passwd|cookie|secret|token))[\x22']?\s*[:=]\s*"
    r"(?:\x22[^\x22\r\n]*\x22|'[^'\r\n]*'|(?:bearer\s+|basic\s+)?[^\s,;}\]]+)|"
    r"\b(?:sk[-_](?:proj-)?|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-|glpat-)[\w-]{8,}|"
    r"\b(?:eyJ|eyA)[\w-]*\.[\w-]+\.[\w-]+|https?://[^/\s@]+:[^/\s@]+@)")
_USER = re.compile(r"(?i)((?:[a-z]:)?[/\\]+(?:users|home|documents and settings)[/\\]+)[^/\\\r\n\x22<>]+")
_PATH = re.compile(r"(?i)(?:[a-z]:[/\\](?![/\\]*users[/\\])|\\\\[^\\\s]+\\|"
                   r"(?:^|(?<=\s))/(?:root|etc|var|mnt|opt|private)/)[^\r\n\x22<>]*")
_SENSITIVE = re.compile(r"(?i)(?:^|[/\\])(?:\.ssh|\.aws|\.gnupg|\.gemini|\.env[^/\\\s]*|"
                        r"credentials?|id_rsa|cookies)(?:[/\\][^\r\n\x22]*)?")
_FORBIDDEN = frozenset((
    "windows", "system32", "syswow64", "program files", "program files (x86)", "programdata",
    "system volume information", "$recycle.bin", "boot", "recovery", ".ssh", ".aws",
    ".azure", ".gnupg", ".kube", ".config", ".git", ".codex", ".gemini", "credentials",
    "secrets", "cookies", "cookies-journal", "login data", "local state", "keychains",
    "browser", "user data", "profiles", "key4.db", "logins.json", "web data", "history",
    "local storage", "session storage", ".mozilla", ".pki", ".password-store", ".netrc", ".npmrc",
    ".docker", "private keys", "ntuser.dat", "sam", "shadow", "passwd", "known_hosts",
    "bravesoftware", "chromium", "opera software", "vivaldi", "webcache", "indexeddb",
    "extension state", "local extension settings", "passwords", "cert9.db", "wallet.dat",
    "keyrings", "token cache", "auth tokens", "autofill",
))
_BROWSER_ROOTS = {"google": ("chrome",), "microsoft": ("edge", "protect", "vault"), "mozilla": ("firefox",)}
_DATABASES = re.compile(r"(?:cookies|login data|web data|history|key4\.db|logins\.json)(?:$|[-. ])")
_EXT = {".pem", ".key", ".ppk", ".pfx", ".p12", ".jks", ".kdbx", ".keystore", ".der", ".crt", ".jwk", ".pkcs12", ".gpg"}


def redact(value: str) -> str:
    """Replace credential material and sensitive local paths before further processing."""
    if not isinstance(value, str):
        raise TypeError("text required")
    value = _PRIVATE.sub(_BLOCK, value)
    value = _SECRETS.sub(_BLOCK, value)
    value = _USER.sub(r"\1<USER>", value)
    return _SENSITIVE.sub("[PRIVATE]", _PATH.sub("[PATH]", value))


def _safe_location(path: Path | str) -> Path:
    """Validate every component before creating a data root or opening an input."""
    raw = os.fspath(path)
    win = PureWindowsPath(raw)
    if (raw.startswith(("\\\\", "//")) or ".." in win.parts or ":" in raw[len(win.drive):]
            or (win.drive and not win.root) or win.is_reserved() or "\0" in raw):
        raise ValueError("unsafe path")
    p = Path(raw).absolute()
    if p.parent == p or any(part.endswith((" ", ".")) for part in win.parts):
        raise ValueError("unsafe root or alias")
    if os.name != "nt" and (win.drive or p.parts[1:2] in {
        ("etc",), ("proc",), ("sys",), ("dev",), ("boot",), ("usr",), ("root",), ("var",),
        ("bin",), ("sbin",), ("lib",), ("opt",), ("System",), ("Library",),
    }):
        raise ValueError("protected path")
    parent = ""
    for part in PureWindowsPath(p).parts[1:]:
        key = part.casefold()
        if (key in _FORBIDDEN or key.rstrip(". ") != key or "~" in key
                or key.startswith(_BROWSER_ROOTS.get(parent, ()))
                or _DATABASES.match(key)
                or key.startswith((".env", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
                                   "credential", "secret.", "service-account"))
                or any(s in _EXT for s in PureWindowsPath(key).suffixes) or key in _EXT):
            raise ValueError("protected path")
        parent = key
    for node in (p, *p.parents):
        if node.is_symlink() or node.is_junction() or (
            os.name == "nt" and node.exists() and node.lstat().st_file_attributes & 1024
        ):
            raise ValueError("unsafe reparse point")
    return p


def prepare_directory(path: Path | str) -> Path:
    """Never create files in a protected or redirected parent, even on first boot."""
    p = _safe_location(path)
    p.mkdir(parents=True, exist_ok=True)
    return check_path(p, directory=True)


def check_path(path: Path | str, *, directory: bool = False) -> Path:
    """Inputs must also exist, resolve in place and be single-link regular files."""
    p = _safe_location(path)
    real = p.resolve(strict=True)
    if real != p or (not real.is_dir() if directory else not real.is_file()):
        raise ValueError("unexpected file type or alias")
    if not directory and real.stat().st_nlink != 1:
        raise ValueError("hard links are not accepted")
    return real

