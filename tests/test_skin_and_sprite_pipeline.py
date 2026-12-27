import json
import subprocess
import sys

import numpy as np
import pytest
from PIL import Image, ImageDraw

from nekogravity.config import ROOT
from nekogravity.skins.loader import validate_skin_dir
from nekogravity.skins.schema import REQUIRED
from tools.process_sprites import key_green, valley


def synthetic(path, action):
    image = Image.new("RGB", (1600, 1600), (17, 250, 8))
    draw = ImageDraw.Draw(image)
    for i in range(4):
        x = 395 + i%2*800
        jump = [0, 46, 104, 38][i] if action in ("walk", "happy") else 0
        bottom = 710 + i//2*800 - jump
        draw.ellipse((x-195, bottom-440, x+195, bottom), fill="#FDF5E6")
        draw.ellipse((x-175, bottom-540, x+175, bottom-200), fill="#C0C7E5")
        for side in (-1, 1):
            dx = x+side*80
            draw.ellipse((dx-14, bottom-365, dx+14, bottom-325-i*5), fill="#323244")
        draw.ellipse((x+120+i*12, bottom-140, x+220+i*12, bottom-50), fill="#FDF5E6")
        draw.rectangle((x-298, bottom-560, x-296, bottom-558), fill="black")
    image.resize((400, 400), Image.Resampling.LANCZOS).save(path, quality=94)


@pytest.fixture(scope="module")
def pack(tmp_path_factory):
    temp = tmp_path_factory.mktemp("sprites")
    src = temp / "source"
    src.mkdir()
    for action in REQUIRED:
        synthetic(src / (action + ".jpg"), action)
    subprocess.run([sys.executable, str(ROOT / "tools/process_sprites.py"), str(src), str(temp / "output"),
                    "--skin-id", "synthetic"], check=True, timeout=40)
    return temp / "output/skins/synthetic"


def test_pack(pack):
    diag = validate_skin_dir(pack)
    assert not diag["errors"] and not diag["warnings"] and len(diag["metrics"]) == 36
    report = json.loads((pack / "metrics.json").read_bytes())
    for action in REQUIRED:
        assert max(abs(a-b) for a, b in zip(report[action]["background"], [17, 250, 8])) < 5
        for i, frame in enumerate(report[action]["frames"]):
            assert frame["halo_pixels"] < 20
            assert .002 < frame["semi_ratio"] < .20
            assert frame["frame_difference"] > .0005
            box = frame["bbox"]
            if action == "peek":
                assert box[3] == 256
            elif action == "drag":
                assert box[1] == 14
            elif action not in ("walk", "happy"):
                assert box[3] == 224
        assert not report[action]["static_pairs"]
    assert diag["metrics"]["happy[2]"]["lift"] > 25
    assert diag["metrics"]["walk[0]"]["lift"] == 0
    with Image.open(pack / "contact_sheet.png") as im:
        assert im.size == (3072, 3600)
    with Image.open(pack / "idle/00.png") as im:
        assert im.mode == "RGBA" and im.getpixel((0, 0))[3] == 0
        colors = np.array(im).astype(int)
        for target in ((253, 245, 230), (192, 199, 229)):
            assert ((np.abs(colors[:, :, :3]-target).max(axis=2) <= 4) & (colors[:, :, 3] == 255)).sum() > 1000


def test_skin_import_cli(pack, tmp_path):
    target = tmp_path / "data" / "skins" / "synthetic"

    def run(folder):
        return subprocess.run([sys.executable, "-B", "-X", "utf8", "-m", "nekogravity.cli",
                               "skin-import", str(folder)], capture_output=True, timeout=15)

    invalid = run(pack / "idle")
    assert invalid.returncode != 0 and json.loads(invalid.stdout)["errors"] and not target.exists()
    result = run(pack)
    assert result.returncode == 0 and json.loads(result.stdout)["imported"]
    assert not (target / "metrics.json").exists() and not (target / "contact_sheet.png").exists()
    assert validate_skin_dir(target) == validate_skin_dir(pack)
    assert run(pack).returncode != 0
    assert (target / "skin.json").read_bytes() == (pack / "skin.json").read_bytes()


def test_valley_and_spill():
    projection = np.ones(256)
    projection[143:153] = 0
    assert 143 <= valley(projection) <= 152
    bg = np.array([17, 250, 8], float)
    original = np.array([253, 245, 230])
    pixels = np.array([[bg, .5*original+.5*bg, original, [192, 199, 229]]])
    result = key_green(pixels, bg)[0]
    assert result[0, 3] == 0 and 95 <= result[1, 3] <= 160
    assert tuple(result[2]) == (253, 245, 230, 255)
    assert tuple(result[3]) == (192, 199, 229, 255)


@pytest.mark.parametrize("fault", ["../a.png", "/root.png", "C:/a.png", "missing", "opaque", "baseline"])
def test_bad_skin(pack, tmp_path, fault):
    card = json.loads((pack / "skin.json").read_bytes())
    target = tmp_path / "idle"
    target.mkdir()
    if fault == "missing":
        del card["animations"]["walk"]
    elif fault in ("opaque", "baseline"):
        im = Image.new("RGBA", (256, 256), "white" if fault == "opaque" else (0, 0, 0, 0))
        ImageDraw.Draw(im).ellipse((80, 80, 150, 150), fill="white")
        im.save(target / "00.png")
    else:
        card["animations"]["idle"]["frames"][0] = fault
    (tmp_path / "skin.json").write_text(json.dumps(card))
    errors = validate_skin_dir(tmp_path)["errors"]
    assert any(("idle[0]" in e and ("opaque" in e or "baseline" in e)) if fault in ("opaque", "baseline")
               else ("missing required" in e if fault == "missing" else "unsafe frame" in e) for e in errors)

