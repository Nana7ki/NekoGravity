"""M1 local production tests. No formal skin, network or host app required."""
from fractions import Fraction
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory

import av
import numpy as np
from PIL import Image, ImageDraw
import pytest
from scipy import ndimage as nd

from tools import import_flow_webm as video
from tools import make_synthetic_webm_fixtures as synth
from tools import prepare_flow_frames as prep


@pytest.fixture
def work():
    prep.PACK.mkdir(exist_ok=True, parents=True)
    with TemporaryDirectory(dir=prep.PACK) as directory:
        yield Path(directory)


def test_six_originals_scale_contour_and_highlights(work):
    report = prep.prepare(work)
    assert set(report["poses"]) == {"idle", "walk", "drag", "feed_open", "eating", "spit_proud"}
    assert report["poses"]["eating"]["weights"]["eyes"] == 0
    assert report["poses"]["walk"]["source"] == "walk_1.png"
    heads, torsos = [], []
    for name, pose in report["poses"].items():
        im = Image.open(work / "frames" / f"{name}_gs.png")
        assert im.size == (1080, 1920)
        a = np.asarray(im)
        assert np.all(a[:64] == prep.GREEN) and np.all(a[-64:] == prep.GREEN)
        assert np.all(a[:, :64] == prep.GREEN) and np.all(a[:, -64:] == prep.GREEN)
        assert min(pose["margins"]) > 120
        mask = np.any(a != prep.GREEN, axis=2)
        pts = pose["points"]
        heads.append(math.dist(pts["skullTop"], pts["chin"])/2)
        torsos.append(math.dist(pts["neck"], pts["pelvis"])/2)
        if pose["anchor"] == "feet":
            assert abs(video.bounds(mask)[-1]-1500) <= 3
        else:
            assert pts["grip"] == [540, 492]
        if name == "idle":
            assert (pts["soleL"][1]-pts["skullTop"][1])/2 == pytest.approx(512)
        for eye in ("eyeL", "eyeR"):
            x, y = map(round, pts[eye])
            assert mask[y, x]
        # A star's white facets must not become transparent holes.
        x, y = (int(i) for i in pts["skullTop"])
        assert mask[y+54:y+70, x+68:x+96].all()
        assert pose["holePixels"] > 0 and pose["protectedWhitePixels"] > 0
    assert max(heads)/min(heads) <= 1.015
    assert max(torsos)/min(torsos) <= 1.015
    for image in ("landmarks_check.png", "qa/prep_compare.png"):
        Image.open(work/image).verify()
    prompts = (work/"FLOW_PROMPTS.md").read_text(encoding="utf-8")
    for text in ("Frames to Video", "Ingredients to Video", "idle", "walk", "drag", "eating"):
        assert text in prompts


def test_bad_paper_edge_rejected():
    src = Image.new("RGB", (128, 192), "white")
    ImageDraw.Draw(src).rectangle((0, 30, 90, 80), fill="purple")
    with pytest.raises(ValueError, match="border"):
        prep.cutout(src, {})


def test_green_gradient_local_spill_and_detached_detail():
    a = np.zeros((200, 180, 3), np.uint8)
    a[..., 1] = np.linspace(198, 252, 180)
    a[30:165, 40:128] = [126, 63, 201]
    a[42:56, 76:97] = [245, 252, 249]
    a[104:116, 63:87] = [70, 125, 185]
    a[60:140, 39] = [63, 137, 101]
    a[55:140, 151] = [130, 63, 212]
    a[22:29, 150:157] = [250, 205, 76]
    result = video.key_green(a)
    assert np.all(result[:, :20, 3] == 0)
    assert result[48, 80].tolist() == [245, 252, 249, 255]
    assert result[109, 78].tolist() == [70, 125, 185, 255]
    assert result[80, 151, 3] == result[25, 153, 3] == 255
    assert 85 < result[106, 39, 3] < 170
    assert result[106, 39, 1] < 90
    a[4:20, 40:150] = [0, 90, 0]
    with pytest.raises(ValueError, match="shadow"):
        video.key_green(a)


def test_true_vp9_alpha_and_manifest(work):
    synth.make_all(work)
    data = json.loads((work/"manifest.json").read_text())
    assert data["version"] == 1 and data["skin"] == "gemini-chibi"
    assert data["canvas"] == dict(width=512, height=768, feetY=716, cx=256, refHeight=512)
    for name, period in synth.PERIOD.items():
        clip = data["clips"][name]
        assert clip["anchor"] == ("grip" if name == "drag" else "feet")
        assert clip["cycleFrames"] == clip["frames"] == period
        assert clip["fps"] == 24 and clip["duration"] == period/24
        assert clip["facing"] == "right" and clip["loop"] and clip["alphaVerified"]
        if name == "walk":
            assert clip["stridePx"] == pytest.approx(152*512/384, rel=.06)
        else:
            assert clip["stridePx"] == 0
        if name == "drag":
            assert clip["grip"] == [256, 162]
        decoded = []
        def collect(i, x):
            if i in (0, period//4):
                decoded.append(x)
            if name != "drag":
                assert abs(video.bounds(x[..., 3] > 128)[3]-1-716) <= 2
        result = video.verify_vp9_alpha(work/clip["file"], on_frame=collect)
        assert result["blockAdditional"] == result["frames"] == period
        assert result["alphaMode"] == 1 and result["pixFmt"] == "yuva420p"
        assert result["bodyBox"] == clip["bodyBox"] and result["margin"] >= 24
        assert result["maxGreenRate"] <= .002 and result["maxPtsErrorMs"] < .51
        assert decoded[0][0, 0, 3] < 5 and decoded[0][300, 255, 3] > 245
        assert np.abs(decoded[0][..., 3].astype(int)-decoded[1][..., 3]).sum() > 100000
        assert (decoded[0][:, 425:465, 3] > 180).sum() > 80
        Image.open(work/"qa"/f"{name}_qa.png").verify()


def test_alpha_mode_only_is_not_alpha(work):
    fake = work/"fake.webm"
    with av.open(str(fake), "w", format="webm") as mux:
        stream = mux.add_stream("libvpx-vp9", rate=24)
        stream.metadata["alpha_mode"] = "1"
        cc = stream.codec_context
        cc.width, cc.height, cc.pix_fmt = 512, 768, "yuv420p"
        frame = av.VideoFrame.from_ndarray(np.full((768, 512, 3), 120, np.uint8), format="rgb24")
        frame.pts, frame.time_base = 0, Fraction(1, 24)
        mux.mux(stream.encode(frame))
        mux.mux(stream.encode(None))
    # The muxer also exports the explicit tag in uppercase. Verify the EBML
    # AlphaMode element independently of the metadata dictionary spelling.
    assert bytes.fromhex("53 c0 81 01") in fake.read_bytes()
    with av.open(str(fake)) as src:
        tags = {k.lower(): v for k, v in src.streams.video[0].metadata.items()}
        assert tags["alpha_mode"] == "1"
        packet = next(p for p in src.demux(video=0) if p.size)
        assert not any(s.data_type == "matroska_block_additional" for s in packet.iter_sidedata())
        decoder = av.CodecContext.create("libvpx-vp9", "r")
        assert decoder.decode(packet)[0].format.name == "yuv420p"
    with pytest.raises(ValueError, match="BlockAdditional"):
        video.verify_vp9_alpha(fake)


def test_dilation_beats_black_after_real_codec(work):
    original = Image.new("RGBA", (1024, 1536))
    d = ImageDraw.Draw(original)
    d.ellipse((149, 245, 891, 1279), fill=(174, 52, 245, 255))
    original = np.asarray(original.resize((512, 768), Image.Resampling.BOX))
    expanded = video.edge_dilate(original, 4)
    mask = original[..., 3] > 0
    assert np.array_equal(original[..., 3], expanded[..., 3])
    assert np.all(original[mask] == expanded[mask])
    assert not expanded[0, 0].any()
    assert expanded[~mask, :3].max() > 200
    edge = mask & ~nd.binary_erosion(mask, iterations=2)
    def white(x):
        return 255+(x[edge, :3].astype(float)-255)*x[edge, 3:]/255
    def error(x):
        decoded = []
        video.encode_vp9(work/"test.webm", [x])
        video.verify_vp9_alpha(work/"test.webm", on_frame=lambda i, v: decoded.append(v))
        return np.abs(white(original)-white(decoded[0])).mean()
    assert error(expanded) <= error(original)


@pytest.mark.parametrize("fault", ["touch", "zoom"])
def test_reject_bad_motion_before_publication(work, fault):
    def transform(i, im):
        if fault == "touch":
            if i == 5:
                ImageDraw.Draw(im).rectangle((0, 191, 93, 238), fill="#8820cc")
            return im
        k = 1/(1+.08*i/23)
        return im.transform(im.size, Image.Transform.AFFINE, (k, 0, 192*(1-k), 0, k, 288*(1-k)),
                            Image.Resampling.BICUBIC, fillcolor="#00ff00")
    synth.make_mp4(work/"bad.mp4", "idle", count=24, transform=transform)
    with pytest.raises(ValueError, match="border" if fault == "touch" else "zoom"):
        video.import_clip(work/"bad.mp4", "idle", work, guide=synth.GUIDE)
    assert not (work/"idle.webm").exists() and not (work/"manifest.json").exists()


def test_loop_rejects_static_and_reversed_phase():
    sequence = np.zeros((41, 48, 48, 4), np.uint8)
    for i, frame in enumerate(sequence):
        x = round(17+12*math.sin(math.tau*i/32))
        frame[20:38, x:x+12] = [160, 110, 203, 255]
    start, end = video.find_loop(sequence)
    assert end-start == 32
    assert video.find_loop(sequence[:33]) == (0, 32)
    with pytest.raises(ValueError, match="static"):
        video.find_loop([sequence[0]]*40)
    # Same pose, opposite velocities over two four-frame neighbourhoods.
    with pytest.raises(ValueError, match="seam"):
        video.find_loop(sequence[:21], min_frames=16)
    # Opposite velocities must remain rejected even when max_velocity is relaxed.
    with pytest.raises(ValueError, match="seam"):
        video.find_loop(sequence[:21], min_frames=16, max_velocity=.72)


def test_time_grid_uses_presentation_timestamps(work):
    path = work/"irregular.mp4"
    with av.open(str(path), "w", format="mp4") as output:
        stream = output.add_stream("libx264", rate=24)
        cc = stream.codec_context
        cc.width = cc.height = 64
        cc.pix_fmt = "yuv420p"
        cc.time_base = Fraction(1, 120)
        cc.max_b_frames = 0
        for pts, color in [(0, 30), (5, 90), (20, 200), (25, 240)]:
            frame = av.VideoFrame.from_ndarray(np.full((64, 64, 3), color, np.uint8), format="rgb24")
            frame.pts, frame.time_base = pts, cc.time_base
            output.mux(stream.encode(frame))
        output.mux(stream.encode(None))
    values = [f.mean() for f in video.resample(path)]
    np.testing.assert_allclose(values, [30, 90, 90, 200, 200, 240], atol=4)


def test_real_plate_calibration_and_single_shot(work, monkeypatch):
    # Independent of a previously built pack. Exercise the default production
    # path using the actual eating image compressed by a 4:2:0 video encoder.
    prep.prepare(work)
    monkeypatch.setattr(video, "PACK", work)
    source = work/"eating.mp4"
    im = Image.open(work/"frames"/"eating_gs.png").resize((540, 960), Image.Resampling.LANCZOS)
    with av.open(str(source), "w", format="mp4") as out:
        stream = out.add_stream("libx264", rate=24)
        cc = stream.codec_context
        cc.width, cc.height, cc.pix_fmt = 540, 960, "yuv420p"
        cc.time_base = Fraction(1, 24)
        for i in range(9):
            frame = av.VideoFrame.from_ndarray(np.asarray(im), format="rgb24")
            frame.pts, frame.time_base = i, cc.time_base
            out.mux(stream.encode(frame))
        out.mux(stream.encode(None))
    clip = video.import_clip(source, "eating", work/"output", ref_height=504)
    assert not clip["loop"] and clip["frames"] == 9
    assert clip["anchor"] == "feet" and clip["alphaVerified"]
    assert abs(sum(clip["bodyBox"][1::2])-717) <= 2
    with pytest.raises(ValueError, match="mix reference"):
        video.import_clip(source, "eating", work/"output", ref_height=512)


def test_seat_anchor_and_output_margin(work):
    src = work/"seat.mp4"
    synth.make_mp4(src, "idle", count=10)
    _, _, tracks, meta = video.analyse(src, synth.GUIDE, "sit_ledge", "seat", 500)
    assert meta["supportY"] is None
    np.testing.assert_allclose(np.median([p["seat"] for p in tracks], axis=0), [256, 566], atol=.1)
    with pytest.raises(ValueError, match="unsafe output margin"):
        video.analyse(src, synth.GUIDE, "sit_ledge", "seat", 640)


def test_walk_arm_occlusion_pelvis_tolerance(work):
    px, py = synth.GUIDE["points"]["pelvis"]
    nx, ny = synth.GUIDE["points"]["neck"]

    def occlude(frames_to_hide, *, hide_neck=False, drift_x=False):
        def transform(i, im):
            draw = ImageDraw.Draw(im)
            if i in frames_to_hide:
                # High-contrast alternating sleeve patch over pelvis to drop correlation.
                for y in range(int(py) - 24, int(py) + 25, 4):
                    fill = "#221033" if (y // 4) % 2 == 0 else "#f2d5ff"
                    draw.rectangle((int(px) - 26, y, int(px) + 26, y + 2), fill=fill)
            if hide_neck and i in frames_to_hide:
                for y in range(int(ny) - 22, int(ny) + 23, 4):
                    fill = "#180a28" if (y // 4) % 2 == 0 else "#ffe6ff"
                    draw.rectangle((int(nx) - 24, y, int(nx) + 24, y + 2), fill=fill)
            if drift_x and i not in frames_to_hide and i > 0:
                shift = round(36 * ((i - 1) / 16 - .5))
                im = im.transform(im.size, Image.Transform.AFFINE, (1, 0, -shift, 0, 1, 0),
                                  Image.Resampling.BICUBIC, fillcolor="#00ff00")
            return im
        return transform

    # 40 frames: 18 unoccluded (45% >= 35% and >= 16), 22 pelvis-occluded (i >= 18).
    occluded_55 = set(range(18, 40))
    walk_ok = work / "walk_occluded.mp4"
    synth.make_mp4(walk_ok, "walk", count=40, transform=occlude(occluded_55))
    _, _, _, meta = video.analyse(walk_ok, synth.GUIDE, "walk", "feet", 512)
    assert meta["supportY"] == video.FEET

    # Non-walk action with the same pelvis occlusion must still be rejected.
    idle_bad = work / "idle_occluded.mp4"
    synth.make_mp4(idle_bad, "idle", count=40, transform=occlude(occluded_55))
    with pytest.raises(ValueError, match="lost torso landmarks"):
        video.analyse(idle_bad, synth.GUIDE, "idle", "feet", 512)

    # Walk with too few unoccluded frames (<35% and <55%) must be rejected.
    occluded_80 = set(range(8, 40))
    walk_too_few = work / "walk_too_few.mp4"
    synth.make_mp4(walk_too_few, "walk", count=40, transform=occlude(occluded_80))
    with pytest.raises(ValueError, match="lost torso landmarks"):
        video.analyse(walk_too_few, synth.GUIDE, "walk", "feet", 512)

    # Walk with unstable neck must be rejected.
    walk_bad_neck = work / "walk_bad_neck.mp4"
    synth.make_mp4(walk_bad_neck, "walk", count=40, transform=occlude(occluded_55, hide_neck=True))
    with pytest.raises(ValueError, match="lost torso landmarks"):
        video.analyse(walk_bad_neck, synth.GUIDE, "walk", "feet", 512)

    # Walk with horizontal travel on unoccluded frames must still be rejected.
    walk_travel = work / "walk_travel.mp4"
    synth.make_mp4(walk_travel, "walk", count=40, transform=occlude(occluded_55, drift_x=True))
    with pytest.raises(ValueError, match="horizontal travel"):
        video.analyse(walk_travel, synth.GUIDE, "walk", "feet", 512)


def test_strip_top_border_prop_isolated_only(work):
    # Synth drag canvas is 384x576; character head top sits below y=65,
    # and a detached star prop is placed beside the body at (320, 175).
    def add_top_donut_and_star(i, im):
        draw = ImageDraw.Draw(im)
        draw.ellipse((150, -10, 230, 26), fill="#9b4dca", outline="#6c2396", width=3)
        draw.ellipse((174, 2, 206, 16), fill="#00ff00")
        draw.rectangle((318, 172, 330, 184), fill="#ffd84d")
        return im

    src = work / "drag_donut.mp4"
    synth.make_mp4(src, "drag", count=40, transform=add_top_donut_and_star)

    # Default behaviour must reject top border contact.
    with pytest.raises(ValueError, match="border"):
        video.import_clip(src, "drag", work / "default_out", guide=synth.GUIDE)

    # Explicit opt-in strips only the isolated top prop and preserves detached star.
    out_dir = work / "clean_out"
    clip = video.import_clip(src, "drag", out_dir, guide=synth.GUIDE, strip_top_border_prop=True)
    assert clip["alphaVerified"]
    decoded = []
    video.verify_vp9_alpha(out_dir / clip["file"], on_frame=lambda i, x: decoded.append(x))
    assert decoded[0][:40, :, 3].max() == 0
    # Star around source (324, 178) maps inside output right flank and remains opaque.
    assert (decoded[0][160:320, 380:480, 3] > 200).sum() > 40

    # Non-isolated top artifact bridging down to the head must still be rejected.
    def touching_head(i, im):
        ImageDraw.Draw(im).rectangle((180, 0, 204, 120), fill="#9b4dca")
        return im

    connected = work / "connected_top.mp4"
    synth.make_mp4(connected, "drag", count=16, transform=touching_head)
    with pytest.raises(ValueError, match="border"):
        video.analyse(connected, synth.GUIDE, "drag", "grip", 512, strip_top_border_prop=True)

    # Side-border touch must still be rejected even with strip_top_border_prop=True.
    def side_touch(i, im):
        if i == 5:
            ImageDraw.Draw(im).rectangle((0, 191, 93, 238), fill="#8820cc")
        return im

    side = work / "side_touch.mp4"
    synth.make_mp4(side, "drag", count=16, transform=side_touch)
    with pytest.raises(ValueError, match="border"):
        video.analyse(side, synth.GUIDE, "drag", "grip", 512, strip_top_border_prop=True)


def test_stabilize_grip_rigid_translation_and_limits(work):
    # Vertical float of +/-14 source px (~18.7 output px, >3px and <=35px), constant scale.
    def gentle_float(i, im):
        dy = round(14 * math.sin(math.tau * i / 32))
        return im.transform(im.size, Image.Transform.AFFINE, (1, 0, 0, 0, 1, -dy),
                            Image.Resampling.BICUBIC, fillcolor="#00ff00")

    src = work / "drag_float.mp4"
    synth.make_mp4(src, "drag", count=48, transform=gentle_float)

    # Default mode rejects >3px grip drift.
    with pytest.raises(ValueError, match="grip drift"):
        video.analyse(src, synth.GUIDE, "drag", "grip", 512)

    # Stabilized mode locks constant scale and aligns every frame's grip to (256, 162).
    _, _, tracks, meta = video.analyse(src, synth.GUIDE, "drag", "grip", 512, stabilize_grip=True)
    assert meta["stabilizeGrip"] is True
    assert 10 < meta["gripDriftMaxPx"] <= 35
    for pt in tracks:
        np.testing.assert_allclose(pt["grip"], [video.CX, 162], atol=1e-6)

    # Full import with trim produces verified WebM anchored at [256, 162].
    out_dir = work / "stab_out"
    clip = video.import_clip(src, "drag", out_dir, guide=synth.GUIDE,
                             stabilize_grip=True, trim_start=8, trim_end=48)
    assert clip["grip"] == [video.CX, 162] and clip["alphaVerified"]
    qa_meta = json.loads((out_dir / "qa" / "drag_qa.json").read_text(encoding="utf-8"))
    assert qa_meta["sourceTrim"] == [8, 48] and qa_meta["start"] >= 8

    # Must reject stabilize_grip on non-grip anchor.
    with pytest.raises(ValueError, match="grip anchor"):
        video.analyse(src, synth.GUIDE, "idle", "feet", 512, stabilize_grip=True)

    # Excess drift (>35 output px) must be rejected even with stabilize_grip=True.
    def huge_float(i, im):
        dy = round(36 * math.sin(math.tau * i / 24))
        return im.transform(im.size, Image.Transform.AFFINE, (1, 0, 0, 0, 1, -dy),
                            Image.Resampling.BICUBIC, fillcolor="#00ff00")

    too_far = work / "drag_huge_float.mp4"
    synth.make_mp4(too_far, "drag", count=24, transform=huge_float)
    with pytest.raises(ValueError, match="grip drift"):
        video.analyse(too_far, synth.GUIDE, "drag", "grip", 512, stabilize_grip=True)

    # True zoom must still be rejected even with stabilize_grip=True.
    def zoom(i, im):
        k = 1 / (1 + .08 * i / 23)
        return im.transform(im.size, Image.Transform.AFFINE, (k, 0, 192 * (1 - k), 0, k, 288 * (1 - k)),
                            Image.Resampling.BICUBIC, fillcolor="#00ff00")

    zoomed = work / "drag_zoom.mp4"
    synth.make_mp4(zoomed, "drag", count=24, transform=zoom)
    with pytest.raises(ValueError, match="zoom"):
        video.analyse(zoomed, synth.GUIDE, "drag", "grip", 512, stabilize_grip=True)


def test_pose_tolerance_handles_chin_and_head_occlusion_but_rejects_zoom(work):
    cx, cy = synth.GUIDE["points"]["chin"]
    sx, sy = synth.GUIDE["points"]["skullTop"]

    # 1. Local chin/mouth shift (~2.5% head length) while torso and silhouette stay rigid.
    def chew_chin(i, im):
        dy = round(3 * math.sin(math.tau * i / 12))
        if dy != 0:
            crop = im.crop((int(cx) - 24, int(cy) - 24, int(cx) + 24, int(cy) + 24))
            im.paste(crop, (int(cx) - 24, int(cy) - 24 + dy))
        return im

    chew = work / "chew.mp4"
    synth.make_mp4(chew, "idle", count=24, transform=chew_chin)
    with pytest.raises(ValueError, match="zoom"):
        video.analyse(chew, synth.GUIDE, "eating", "feet", 512)
    _, _, _, meta = video.analyse(chew, synth.GUIDE, "eating", "feet", 512, pose_tolerance=True)
    assert meta["poseTolerance"] is True
    assert meta["scaleBone"] in ("torso", "skullNeck")
    assert meta["headDriftP95"] > .01 and meta["rigidDriftP95"] <= .025
    assert meta["areaSlope"] <= .04

    # 2. Intermittent chin occlusion (~25% frames, e.g. hand/knees over chin) with rigid torso & silhouette.
    def nod_occlude(i, im):
        if i in range(6, 12):
            draw = ImageDraw.Draw(im)
            for y in range(int(cy) - 42, int(cy) + 43, 4):
                fill = "#180a28" if (y // 4) % 2 == 0 else "#ffe6ff"
                draw.rectangle((int(cx) - 48, y, int(cx) + 48, y + 2), fill=fill)
        return im

    nod = work / "nod.mp4"
    synth.make_mp4(nod, "idle", count=24, transform=nod_occlude)
    with pytest.raises(ValueError, match="lost head landmarks"):
        video.analyse(nod, synth.GUIDE, "sleeping", "feet", 512)
    _, _, _, nod_meta = video.analyse(nod, synth.GUIDE, "sleeping", "feet", 512, pose_tolerance=True)
    assert nod_meta["poseTolerance"] is True and nod_meta["rigidDriftP95"] <= .025

    # 3. True zoom (+8%) MUST still be rejected even with pose_tolerance=True.
    def zoom(i, im):
        k = 1 / (1 + .08 * i / 23)
        return im.transform(im.size, Image.Transform.AFFINE, (k, 0, 192 * (1 - k), 0, k, 288 * (1 - k)),
                            Image.Resampling.BICUBIC, fillcolor="#00ff00")

    zoomed = work / "zoom_tol.mp4"
    synth.make_mp4(zoomed, "idle", count=24, transform=zoom)
    with pytest.raises(ValueError, match="zoom"):
        video.analyse(zoomed, synth.GUIDE, "eating", "feet", 512, pose_tolerance=True)

    # 4. Forward walk-in / excessive vertical foot drift MUST be rejected with pose_tolerance=True.
    def walk_in(i, im):
        dy = round(42 * (i / 23))
        return im.transform(im.size, Image.Transform.AFFINE, (1, 0, 0, 0, 1, -dy),
                            Image.Resampling.BICUBIC, fillcolor="#00ff00")

    walked = work / "walk_in.mp4"
    synth.make_mp4(walked, "idle", count=24, transform=walk_in)
    with pytest.raises(ValueError, match="excessive vertical foot travel|unstable support"):
        video.analyse(walked, synth.GUIDE, "feed_open", "feet", 512, pose_tolerance=True)


def test_seat_y_override_and_center_x_fit(work):
    src = work / "seat_custom.mp4"
    synth.make_mp4(src, "idle", count=10)
    _, _, tracks, meta = video.analyse(src, synth.GUIDE, "sit_ledge", "seat", 500, seat_y=450)
    assert meta["seatYTarget"] == 450
    np.testing.assert_allclose(np.median([p["seat"] for p in tracks], axis=0), [256, 450], atol=.1)

    # Asymmetric wide prop on the left pushes min_x below MIN_MARGIN under pelvis centering,
    # while total width still fits inside W - 2*MIN_MARGIN.
    def add_left_wing(i, im):
        ImageDraw.Draw(im).rectangle((10, 220, 48, 250), fill="#8820cc")
        return im

    wide_ok = work / "wide_ok.mp4"
    synth.make_mp4(wide_ok, "idle", count=12, transform=add_left_wing)
    with pytest.raises(ValueError, match="unsafe output margin"):
        video.analyse(wide_ok, synth.GUIDE, "happy", "feet", 512)
    _, _, _, fit_meta = video.analyse(wide_ok, synth.GUIDE, "happy", "feet", 512, center_x_fit=True)
    assert fit_meta["centerXShiftPx"] > 0

    # Truly oversized silhouette (> W - 2*MIN_MARGIN) must still be rejected even with center_x_fit=True.
    def add_both_wings(i, im):
        draw = ImageDraw.Draw(im)
        draw.rectangle((10, 220, 48, 250), fill="#8820cc")
        draw.rectangle((340, 220, 376, 250), fill="#8820cc")
        return im

    too_wide = work / "too_wide.mp4"
    synth.make_mp4(too_wide, "idle", count=12, transform=add_both_wings)
    with pytest.raises(ValueError, match="unsafe output margin"):
        video.analyse(too_wide, synth.GUIDE, "happy", "feet", 512, center_x_fit=True)


def test_pose_tolerance_neck_mid_confidence_fallback(work, monkeypatch):
    src = work / "neck_mid.mp4"
    synth.make_mp4(src, "idle", count=16)

    real_track = video.track

    # Collar shading lowers neck NCC to 0.60 across 75% of frames while pelvis/skullTop stay high.
    idx_box = [0]
    def neck_shaded(ref, rgba, guide, *, allow_head_occlusion=False):
        gray, pts, conf = real_track(ref, rgba, guide, allow_head_occlusion=allow_head_occlusion)
        if ref is not None:
            if idx_box[0] >= 4:
                conf["neck"] = 0.60
            idx_box[0] += 1
        return gray, pts, conf

    monkeypatch.setattr(video, "track", neck_shaded)
    with pytest.raises(ValueError, match="lost torso landmarks"):
        video.analyse(src, synth.GUIDE, "feed_open", "feet", 512)
    idx_box[0] = 0
    _, _, _, meta = video.analyse(src, synth.GUIDE, "feed_open", "feet", 512, pose_tolerance=True)
    assert meta["poseTolerance"] is True and meta["rigidDriftP95"] <= .025

    # True neck loss (<0.55 in >20% frames) must still be rejected even with pose_tolerance=True.
    idx_box[0] = 0
    def neck_lost(ref, rgba, guide, *, allow_head_occlusion=False):
        gray, pts, conf = real_track(ref, rgba, guide, allow_head_occlusion=allow_head_occlusion)
        if ref is not None:
            if idx_box[0] >= 4:
                conf["neck"] = 0.45
            idx_box[0] += 1
        return gray, pts, conf

    monkeypatch.setattr(video, "track", neck_lost)
    with pytest.raises(ValueError, match="lost torso landmarks"):
        video.analyse(src, synth.GUIDE, "feed_open", "feet", 512, pose_tolerance=True)


@pytest.mark.parametrize("smooth", [False, True])
def test_full_bleed_uses_opaque_donors_and_preserves_coverage(smooth):
    a = np.zeros((80, 96, 4), np.uint8)
    a[20:48, 30:57] = [177, 71, 228, 255]
    a[37:48, 30:57] = [225, 208, 195, 220]
    a[24:35, 29] = [38, 30, 45, 78]
    before = a.copy()
    b = video.bleed_edges(a, smooth_far=smooth)
    np.testing.assert_array_equal(a, before)
    np.testing.assert_array_equal(b[..., 3], a[..., 3])
    mask = a[..., 3] > 0
    np.testing.assert_array_equal(b[mask], a[mask])
    assert b[~mask, :3].any(axis=1).all()
    assert b[29, 27].tolist() == [177, 71, 228, 0]
    assert b[49, 46].tolist() == [225, 208, 195, 0]
    translucent = np.zeros_like(a)
    translucent[20, 30] = [146, 88, 190, 91]
    assert video.bleed_edges(translucent)[0, 0].tolist() == [146, 88, 190, 0]


def test_hd_key_cyan_outline_ahoge_and_highlights():
    rgb = np.zeros((180, 176, 3), np.uint8)
    rgb[..., 1] = 247
    rgb[46:148, 39:132] = [118, 67, 193]
    rgb[22:50, 78:84] = [92, 64, 185]
    rgb[22:46, 78] = [53, 153, 166]  # cyan, below the old excess threshold
    rgb[64:94, 39:41] = [48, 155, 98]
    rgb[64:94, 41] = [65, 91, 112]
    rgb[60:72, 128:132] = [240, 248, 252]
    rgb[79:90, 69:84] = [246, 249, 255]
    cut = video.key_green_hd(rgb)
    assert not cut[:14, :, 3].any()
    assert cut[37, 80, 3] > 240
    assert cut[70, 40, 3] > 32
    for y,x in [(32, 78), (74, 40), (75, 41)]:
        r,g,b = map(int,cut[y,x,:3])
        assert g <= .35*r+.65*b+2
        assert b > r and b > 110
    for y,x in [(66,130),(83,73)]:
        np.testing.assert_array_equal(cut[y,x,:3],rgb[y,x])
        assert cut[y,x,3] >= 245
    assert cut[103, 90].tolist() == [118, 67, 193, 255]


def test_trim_tail_foreground_motion_and_invisible_noise():
    frames = np.zeros((50, 36, 48, 4), np.uint8)
    for i, a in enumerate(frames):
        a[..., :3] = i * 4  # invisible encoder padding does not count
        x = min(26, i)
        a[5:30, x:x+14] = [126, 70, 219, 230]
    np.testing.assert_array_equal(video.trim_tail(frames), frames[:31])
    assert len(video.trim_tail(frames[:24])) == 24
    assert len(video.trim_tail(frames[26:])) == 20
    assert len(video.trim_tail(frames[:3])) == 3
    frames[-1, 8:19, 29:36, 3] = 0
    assert len(video.trim_tail(frames)) == 50


def test_full_bleed_hd_30fps_real_alpha_and_white_error(work):
    hi = Image.new("RGBA", (1280, 1920))
    ImageDraw.Draw(hi).ellipse((192, 216, 1087, 1811), fill=(181, 59, 227, 255))
    a = np.asarray(hi.resize((640, 960), Image.Resampling.BOX))
    edge = (a[..., 3] > 0) & ~nd.binary_erosion(a[..., 3] > 0, iterations=2)
    def white(f):
        return 255+(f[edge, :3].astype(float)-255)*f[edge, 3:]/255

    def error(frame):
        path = work/'hd.webm'
        video.encode_vp9(path, [frame]*6, fps=30, **video.HD640)
        samples = []
        m = video.verify_vp9_alpha(path, fps=30, expected=6, **video.HD640,
                                   on_frame=lambda i, f: samples.append(f))
        assert m["alphaVerified"] and m["blockAdditional"] == 6 and m["margin"] >= 20
        assert m["maxGreenRate"] <= .001 and m["maxPtsErrorMs"] < .51
        assert samples[0].shape == (960, 640, 4)
        with pytest.raises(ValueError, match="PTS|frame rate"):
            video.verify_vp9_alpha(path, fps=24, **video.HD640)
        return np.mean(abs(white(samples[0])-white(a)))

    assert error(video.bleed_edges(a)) < error(a)
    assert {"work_enter", "work_exit", "sit_enter", "sit_exit"} <= video.ONCE

