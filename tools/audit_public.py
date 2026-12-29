"""Scan public files without printing matches or following links. Standard library only."""
import argparse
import os
import re
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXCLUDED = {
    ".git", ".codex_prompts", "art_raw", "out", "node_modules", "data", "__pycache__",
    ".pytest_cache", "DELIVERY_RECEIPT.md", "HANDOFF_V2.md", "HANDOFF_V3.md", "PLAN_V4_WEBM.md",
}
RULES = {
    "profile": r"(?i)(?:[a-z]:)?[\\/]+(?:users|documents and settings|home)[\\/]+[\w.-]{2,}",
    "drive path": r"(?i)(?<![a-z0-9_:])[a-z]:[\\/]+[\u3400-\u9fff]+",
    "local directory": r"(?i)(?<![a-z0-9_:])[a-z]:[\\/]+[\w .-]+[\\/]+[\w .-]+",
    "credential": r"""(?ix)\b(?:[\w-]*csrf[_-]?token|api[_ -]?key|access[_-]?token|refresh[_-]?token|
                       password|secret|token|x-neko-token)["']?\s*[:=]\s*
                       (?:["'](?!\s*[+,.)}\]])[^"'\r\n]{8,}["']|[a-z0-9_-]{20,}(?![\w.(]))""",
    "assigned key": r"""(?i)(?:csrf[_-]?token|api[_ -]?key)["']?\s*[:=]\s*["']?[\w-]{8,}(?![\w.(])""",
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


# Only these literal fixtures, in the tests which exercise them. Do not mask
# adjacent content, account names, drive-path matches or any part of a filename.
FIXTURES = {
    "hooks_and_mcp": (r"C:[/]Users/SyntheticName/Sketch", r"api_key=(?:FAKE_VALUE|SHOULD_NOT_LEAK)"),
    "m4_transitions_and_copy": (r"C:[/]Users/example/private",),
    "r3_polish": (r"(?:api_key=)?sk[-]proj-ABC1234567890abcdef", r"ghp[_]abcdefghijklmnopqrstuvwxyz0123456789"),
    "r4_native_memory_and_menu": (
        r"F:[/]demo/(?:NekoGravity|Old|Bg|UI)", r"(?:token=)?sk[-]1234567890abcdefghijklmnop"),
    "redactor": (r"C[:]\\\\a\\\\\.\.\\\\b", r'secret"[:] "\$\{secret\}"', r"https[:]//name:\$\{secret\}@localhost"),
    "video_stage": (r"C[:]\\\\hidden\\\\a-long-very-private-report\.pdf",),
}
TEST_EXAMPLES = {
    f"tests/v2/{test}.test.mjs": re.compile(r"(?<![a-zA-Z0-9_-])(?:" + "|".join(values) + r""")(?=["'，。\x60\s.,\]]|$)""")
    for test, values in FIXTURES.items()
}
HTTP_URL = re.compile(r"""(?i)\bhttps?://[^\s\\'"<>?#)]+""")


def blank(match):
    return " " * len(match[0])


def scan(root=ROOT, *, strict=False, include_tests=False):
    """Always inspect tests. --include-tests also reports their synthetic examples."""
    root = Path(root).absolute()
    patterns = checks()
    count, issues = 0, []
    pending = [root]
    while pending:
        path = pending.pop()
        name = path.relative_to(root).as_posix()
        unsafe = [rule for rule, pattern in patterns.items() if pattern.search(name)]
        label = "<private filename>" if unsafe else name
        issues.extend((label, 0, rule) for rule in unsafe)
        try:
            if path.is_symlink() or path.is_junction():
                raise ValueError("unexpected link in public tree")
            if path.is_dir():
                pending.extend(child for child in sorted(path.iterdir(), reverse=True)
                               if strict or child.name not in EXCLUDED)
                continue
            if not path.is_file() or path.stat().st_nlink != 1:
                raise ValueError("unexpected file type or hard link in public tree")
            raw = path.read_bytes()
            if raw.startswith(b"\x89PNG\r\n\x1a\n"):
                raw = b"\n".join(png_text(raw))
            if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
                body = raw.decode("utf-16")
            else:
                body = raw.decode("utf-8", "replace")
        except OSError:
            issues.append((label, 0, "unreadable"))
            continue
        count += 1
        fixture = None if strict or include_tests else TEST_EXAMPLES.get(name)
        masked = fixture.sub(blank, body) if fixture else body
        for rule, pattern in patterns.items():
            text = body if rule in ("local account", "drive path") else masked
            if rule == "profile":
                text = HTTP_URL.sub(blank, text)
            match = pattern.search(text)
            if match:
                issues.append((label, 1 + body.count("\n", 0, match.start()), rule))
    return count, issues


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", nargs="?", type=Path, default=ROOT)
    parser.add_argument("--include-tests", action="store_true",
                        help="report synthetic test examples too (tests are always scanned)")
    parser.add_argument("--strict", action="store_true", help="no excluded paths or test exemptions")
    try:
        count, issues = scan(**vars(parser.parse_args()))
    except (ValueError, zlib.error) as error:
        raise SystemExit(f"Audit failed: {error}") from None
    for name, line, rule in issues:
        print(f"{name}:{line} [{rule}]")
    print(f"Scanned {count} files, {len(issues)} findings")
    raise SystemExit(int(bool(issues)))
