import re
from pathlib import Path
from uuid import uuid4

import pytest

from nekogravity.memory.store import MemoryStore
from nekogravity.redactor import check_path, redact


@pytest.mark.parametrize("prefix", ["Bearer ", "api_key=", "X-Codeium-Csrf-Token: ",
                                    "Authorization: Bearer ", "sk-", "AIza", "ghp_", "password = "])
def test_redact(prefix):
    unique = uuid4().hex
    assert unique not in redact(prefix + unique)


def test_private_paths_and_keys():
    secret = uuid4().hex
    assert redact("C:\\Users\\" + secret + "\\file") == "C:\\Users\\<USER>\\file"
    for value in ["eyJ" + secret + ".data.signature", "D:\\private\\" + secret,
                  "-----BEGIN RSA PRIVATE KEY-----\n" + secret + "\n-----END RSA PRIVATE KEY-----"]:
        assert secret not in redact(value)
    s = MemoryStore()
    for p in ("work", "chat"):
        s.append_memory(p, "fact", "csrf_token=" + secret, tags=["Bearer " + secret])
        assert secret not in s.export_json(p)
        assert "redacted" in s.list_memories(p)[0]["tags"]


@pytest.mark.parametrize("name", [".ssh/key", ".env.local", "id_rsa", "secret.pem", "credentials.json",
                                   "Cookies", "Windows/a", "Program Files/a", "profile.key", "id_ed25519"])
def test_protected(tmp_path, name):
    p = tmp_path / name
    p.parent.mkdir(exist_ok=True)
    p.write_text("sample")
    with pytest.raises(ValueError):
        check_path(p)


def test_repository_public_text():
    root = Path(__file__).resolve().parents[1]
    forbidden = re.compile(r"(?i)(?:[a-z]:[\\/]+users[\\/]+[\w.-]{2,}|"
                           r"(?<!\w)(?:sk-|ghp_|AIza)[\w-]{18,}|"
                           r"-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[a-z0-9+/]{48,})")
    for path in root.rglob("*"):
        rel = path.relative_to(root)
        if any(part in (".git", "out", "data", ".codex_prompts", "art_raw", "__pycache__")
               for part in rel.parts):
            continue
        if path.is_file() and (path.suffix in (".py", ".json", ".toml", ".md", ".txt") or path.name == ".gitignore"):
            assert not forbidden.search(path.read_text(encoding="utf-8")), rel



def test_cookie_and_whitespace_key():
    first, second = uuid4().hex, uuid4().hex[:6]
    for value in (f"Cookie: first={first}; second={second}", f"api key: {second}", f"csrf_token={second}"):
        assert second not in redact(value) and first not in redact(value)

