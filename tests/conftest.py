"""Keep every test and child process inside the checkout."""
from pathlib import Path
from uuid import uuid4

import pytest


def pytest_configure(config):
    """Keep pytest work files in a fresh private subdirectory of this repository."""
    root = Path(__file__).resolve().parents[1] / "out" / "tests"
    root.mkdir(parents=True, exist_ok=True)
    config.option.basetemp = str(root / uuid4().hex)


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("NEKOGRAVITY_DATA_DIR", str(tmp_path / "data"))
    for name in ("ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN"):
        monkeypatch.delenv(name, raising=False)

