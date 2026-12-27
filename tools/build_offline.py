"""Build this project's pure Python wheel from an offline checkout using only stdlib.

The release backend in pyproject.toml remains setuptools. This command is restricted
to the explicit packages, Python sources and bundled resources listed there.
"""
import base64
import csv
import hashlib
import io
import os
import tempfile
import tomllib
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def build(destination: Path) -> Path:
    """Emit a reproducible, hash-inventoried wheel without reading packaging caches."""
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    meta, config = project["project"], project["tool"]["setuptools"]
    stem = f"{meta['name']}-{meta['version']}"
    info = stem + ".dist-info"
    headers = [
        "Metadata-Version: 2.4", "Name: " + meta["name"], "Version: " + meta["version"],
        "Summary: " + meta["description"], "Requires-Python: " + meta["requires-python"],
        "Author: " + ", ".join(a["name"] for a in meta["authors"]),
        "License-Expression: " + meta["license"]["text"], "License-File: LICENSE",
        "Description-Content-Type: text/markdown",
        *("Classifier: " + item for item in meta["classifiers"]),
        *("Requires-Dist: " + item for item in meta["dependencies"]),
    ]
    for extra, requires in meta["optional-dependencies"].items():
        headers.append("Provides-Extra: " + extra)
        headers.extend(f'Requires-Dist: {name}; extra == "{extra}"' for name in requires)
    files = {
        f"{info}/METADATA": ("\n".join(headers) + "\n\n" +
                             (ROOT / meta["readme"]).read_text(encoding="utf-8")).encode(),
        f"{info}/WHEEL": b"Wheel-Version: 1.0\nGenerator: NekoGravity\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        f"{info}/entry_points.txt": ("[console_scripts]\n" + "".join(
            f"{key} = {value}\n" for key, value in meta["scripts"].items())).encode(),
        f"{info}/licenses/LICENSE": (ROOT / "LICENSE").read_bytes(),
    }
    for package in config["packages"]:
        target = package.replace(".", "/")
        folder = ROOT / config["package-dir"].get(package, target)
        if not (folder / "__init__.py").is_file():
            raise ValueError("incomplete source package")
        for pattern in ["*.py", *config["package-data"].get(package, [])]:
            for path in folder.glob(pattern):
                if path.resolve() != path or not path.resolve().is_relative_to(ROOT):
                    raise ValueError("unexpected build input")
                files[f"{target}/{path.relative_to(folder).as_posix()}"] = path.read_bytes()
    inventory = io.StringIO(newline="")
    writer = csv.writer(inventory, lineterminator="\n")
    for name, content in sorted(files.items()):
        sha = base64.urlsafe_b64encode(hashlib.sha256(content).digest()).rstrip(b"=").decode()
        writer.writerow([name, "sha256=" + sha, len(content)])
    writer.writerow([info + "/RECORD", "", ""])
    files[info + "/RECORD"] = inventory.getvalue().encode()
    destination.mkdir(exist_ok=True, parents=True)
    wheel = destination / (stem + "-py3-none-any.whl")
    with tempfile.TemporaryDirectory(dir=destination) as tmp:
        path = Path(tmp) / wheel.name
        with zipfile.ZipFile(path, "x") as archive:
            for name, content in sorted(files.items()):
                member = zipfile.ZipInfo(name)
                member.create_system = 3
                member.external_attr = 0o100644 << 16
                archive.writestr(member, content, compress_type=zipfile.ZIP_DEFLATED)
        os.replace(path, wheel)
    return wheel


if __name__ == "__main__":
    print(build(ROOT / "out" / "dist").name)

