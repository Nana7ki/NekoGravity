"""Constants and paths shared with latency-sensitive stdlib hooks."""
import os

ROOT_PATH = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOOK_BYTES = 1500
TAG = "nekogravity-soul"
PREFIX = "__nekogravity_"


def storage_path():
    override = os.getenv("NEKOGRAVITY_DATA_DIR")
    if override:
        # Keep junctions visible to the directory guard before creating anything.
        return os.path.abspath(os.path.expanduser(override))
    if os.path.isfile(os.path.join(ROOT_PATH, "pyproject.toml")):
        return os.path.join(ROOT_PATH, "data")
    return os.path.expanduser("~/.nekogravity")
