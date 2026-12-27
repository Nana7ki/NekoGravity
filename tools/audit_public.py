"""Scan public files without printing matches or following links. Standard library only."""
import os
import re
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXCLUDED = {".git", ".codex_prompts", "art_raw", "out"}
RULES = {
    "profile": r"(?i)(?:[a-z]:)?[\\/]+(?:users|documents and settings|home)[\\/]+[\w.-]{2,}",
    "drive path": r"(?i)(?<![\w:])[a-z]:[\\/]+[\u3400-\u9fff]+",
    "local directory": r"(?i)(?<![\w:])[a-z]:[\\/]+[\w .-]+[\\/]+[\w .-]+",
    "credential": r"""(?ix)\b(?:[\w-]*csrf[_-]?token|api[_ -]?key|access[_-]?token|refresh[_-]?token|
                       password|secret|token|x-neko-token)["']?\s*[:=]\s*
                       (?:["'](?!\s*[+,.)}\]])[^"'\r\n]{8,}["']|[a-z0-9_-]{20,}(?![\w.(]))""",
    "authorization": r"(?i)\b(?:bearer|basic)\s+[a-z0-9_+/=.-]{12,}|https?://[^\s/:@]+:[^\s/@]+@",
    "known key": r"(?<![\w-])(?:sk[-_]|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-|glpat-)[\w-]{12,}",
    "signed token": r"\bey[JA][A-Za-z0-9_-]{6,}\.[\w-]+\.[\w-]+",
    "private key": r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{32,}",
}


def checks():
    rules = RULES.copy()
    account = os.environ.get("USERNAME")
    if account:
        rules["local account"] = r"(?i)(?<![\w-])" + re.escape(account) + r"(?![\w-])"
    return {name: re.compile(value) for name, value in rules.items()}


def png_text(raw):
    """Check uncompressed and compressed PNG metadata, excluding pixel payloads."""
    start = 8
    while start < len(raw):
        size = int.from_bytes(raw[start:start+4], "big")
        kind = raw[start+4:start+8]
        end = start+8+size
        chunk = raw[start+8:end]
        start = end+4
        if len(chunk) != size or start > len(raw):
            raise ValueError("truncated PNG")
        if kind == b"zTXt":
            key, data = chunk.split(b"\0", 1)
            yield key + b" " + zlib.decompress(data[1:])
        elif kind == b"iTXt":
            key, data = chunk.split(b"\0", 1)
            lang, label, value = data[2:].split(b"\0", 2)
            yield b" ".join((key, lang, label, zlib.decompress(value) if data[0] else value))
        elif kind != b"IDAT":
            yield chunk
        if kind == b"IEND":
            yield raw[start:]
            return
    raise ValueError("missing PNG terminator")


def scan(root=ROOT):
    patterns = checks()
    count, issues = 0, []
    pending = [root]
    while pending:
        for path in sorted(pending.pop().iterdir()):
            if path.name in EXCLUDED:
                continue
            if path.is_symlink() or path.is_junction():
                raise ValueError("unexpected link in public tree")
            if path.is_dir():
                pending.append(path)
                continue
            count += 1
            raw = path.read_bytes()
            if raw.startswith(b"\x89PNG\r\n\x1a\n"):
                raw = b"\n".join(png_text(raw))
            if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
                body = raw.decode("utf-16")
            else:
                body = raw.decode("utf-8", "replace")
            name = path.relative_to(root).as_posix()
            unsafe = [rule for rule, pattern in patterns.items() if pattern.search(name)]
            if unsafe:
                name = "<private filename>"
                issues.extend((name, 0, rule) for rule in unsafe)
            for rule, pattern in patterns.items():
                match = pattern.search(body)
                if match:
                    issues.append((name, 1 + body.count("\n", 0, match.start()), rule))
    return count, issues


if __name__ == "__main__":
    count, issues = scan()
    for name, line, rule in issues:
        print(f"{name}:{line} [{rule}]")
    print(f"Scanned {count} files, {len(issues)} findings")
    raise SystemExit(int(bool(issues)))
