"""Local Flow import (24 Hz by default, --hd640 for M4). Files are staged, verified by libvpx, then published.

Use --guide for an independently composed plate. Its JSON contains points in
first-frame pixels (skullTop, chin, neck, pelvis, grip, mouth, optional seat)
and refHeight, the pixel length of the calibrated standing reference, not the
current bounding box. Otherwise use the action in the Flow prep report.
"""
from __future__ import annotations

import argparse
from fractions import Fraction
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil

import av
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy import ndimage as nd
from scipy.signal import fftconvolve

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "out/flow_pack"
FIXTURES = ROOT / "out/m1_fixtures/art_webm"
FPS, W, H, CX, FEET = 24, 512, 768, 256, 716
TB = Fraction(1, FPS)
MIN_MARGIN = 24
ONCE = {"feed_open", "eating", "spit_proud", "dizzy", "sleep_enter", "sleep_wake",
        "work_enter", "work_exit", "sit_enter", "sit_exit"}
HD640 = dict(width=640, height=960, cx=320, feet_y=916)
HD_MARGIN = 20


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def bounds(mask):
    rows, cols = np.flatnonzero(mask.any(1)), np.flatnonzero(mask.any(0))
    require(len(cols), "empty foreground")
    return tuple(map(int, (cols[0], rows[0], cols[-1]+1, rows[-1]+1)))


def safe_box(alpha, margin):
    h, w = alpha.shape
    x0, y0, x1, y1 = bounds(alpha > 16)
    require(min(x0, y0, w-x1, h-y1) >= margin, f"border or unsafe margin: {x0,y0,x1,y1}")
    return x0, y0, x1, y1


def resample(path, *, fps=FPS):
    """Nearest presentation time on a zero-based grid, one frame lookahead."""
    tb = Fraction(1, fps)
    with av.open(str(path)) as src:
        previous, origin, tick = None, None, 0
        for f in src.decode(video=0):
            require(f.pts is not None and f.time_base, "missing source PTS")
            t = f.pts * Fraction(f.time_base)
            if origin is None:
                origin = t
            t -= origin
            if previous is not None:
                require(0 < t-last <= .25, "invalid source PTS or gap")
                while tick*tb < (last+t)/2:
                    yield previous
                    tick += 1
            previous = f.to_ndarray(format="rgb24")
            last = t
            duration = f.duration * Fraction(f.time_base) if f.duration else tb
        require(previous is not None, "no video frames")
        require(0 < duration <= .25, "invalid final sample duration")
        while tick*tb < last+duration-tb/2:
            yield previous
            tick += 1


def estimate_green(rgb, previous=None):
    """Robust linear screen model from medians of strips along all four edges."""
    h, w = rgb.shape[:2]
    k = max(2, min(h, w)//100)
    rows, samples = [], []
    for side, strip in enumerate((rgb[:k], rgb[-k:], rgb[:, :k], rgb[:, -k:])):
        for i, patch in enumerate(np.array_split(strip, 12, axis=1 if side < 2 else 0)):
            t, end = (i+.5)/12-.5, -.5 if side%2 == 0 else .5
            rows.append([1, t, end] if side < 2 else [1, end, t])
            samples.append(np.median(patch.reshape(-1, 3), axis=0))
    X, y = np.array(rows), np.array(samples)
    valid = y[:, 1] - np.maximum(y[:, 0], y[:, 2]) > 75
    for _ in range(2):
        require(valid.sum() >= 36, "unstable green screen")
        fit = np.linalg.lstsq(X[valid], y[valid], rcond=None)[0]
        valid &= np.abs(X @ fit - y).max(1) < 24
    require(valid.sum() >= 36, "green background is not uniform")
    if previous is not None:
        require(np.max(abs(previous[0]-fit[0])) < 30, "green screen drift")
        fit = .65*previous + .35*fit
    return fit.astype(np.float32)


def key_green(rgb, fit=None):
    if fit is None:
        fit = estimate_green(rgb)
    h, w = rgb.shape[:2]
    y, x = np.ogrid[:h, :w]
    screen = (fit[0] + (x.astype('f')/w-.5)[..., None]*fit[1] +
              (y.astype('f')/h-.5)[..., None]*fit[2])
    r, g, b = rgb.astype('f').transpose(2, 0, 1)
    excess = g - np.maximum(r, b)
    strength = screen[..., 1] - np.maximum(screen[..., 0], screen[..., 2])
    light = (np.minimum(r, b) > 184) & (abs(excess) < 30)
    chroma = excess / np.maximum(strength, 60)
    # Dark, saturated green can be a ground shadow. A widespread shadow fails QC.
    shadow = (g > 48) & (g < screen[..., 1]*.75) & (np.maximum(r, b) < g*.22)
    require(shadow.mean() < .012, "severe green ground shadow")
    background = (chroma >= .90) | shadow
    core = ((chroma <= .018) & ~background) | light
    require(core.any(), "no solid foreground")
    unknown = ~(core | background)
    alpha = np.where(core, 1, np.clip((.90-chroma)/.882, 0, 1))
    alpha[background] = 0
    color = rgb.copy()
    if unknown.any():
        # Work solely on transition samples. Project the sample onto the line
        # between local screen and a nearby definite foreground colour.
        yy, xx = np.nonzero(unknown)
        nearest = nd.distance_transform_edt(~core, return_distances=False, return_indices=True)
        ny, nx = nearest[:, yy, xx]
        local = (ny-yy)**2+(nx-xx)**2 <= 6**2
        sy, sx = yy[local], xx[local]
        prior = rgb[ny[local], nx[local]].astype('f')
        bg = screen[sy, sx]
        vec, diff = prior-bg, rgb[sy, sx]-bg
        fraction = np.clip((diff*vec).sum(1) / np.maximum((vec*vec).sum(1), 1), 0, 1)
        # A 4:2:0 ringing lobe can produce a second, weak green contour
        # outside a near-clear row. Suppress only this separated echo, never
        # the first soft transition or an isolated saturated strand.
        alpha[sy, sx] = fraction
        dy, dx = ny[local]-sy, nx[local]-sx
        toward = alpha[sy+np.sign(dy), sx+np.sign(dx)]
        echo = ((dy*dy+dx*dx >= 9) & (chroma[sy, sx] > .72)
                & (fraction < .24) & ((toward < fraction*.65) |
                                      ((fraction < .10) & (chroma[sy, sx] > .85))))
        alpha[sy[echo], sx[echo]] = 0
        recovered = bg + diff / np.maximum(.15, fraction[:, None])
        spill = np.clip((excess[sy, sx]-4)/50, 0, 1)[:, None]
        blend = np.maximum(spill, 1-fraction[:, None])
        color[sy, sx] = np.clip((1-blend)*recovered + blend*prior, 0, 255)
        # Subpixel detached coloured strands may have no opaque centre.
        fy, fx = yy[~local], xx[~local]
        bg = screen[fy, fx]
        color[fy, fx] = np.clip(bg+(rgb[fy, fx]-bg)/np.maximum(.12, alpha[fy, fx,None]), 0, 255)
    alpha[alpha < .055] = 0
    return np.dstack((color, np.rint(alpha*255).astype('uint8')))


def clear_top_border_prop(rgba, min_gap=4):
    """Remove only an isolated top-border (y==0) artifact (plus tiny <=6px halo
    specks around it) separated from the body by a full-width transparent
    horizontal band. Detached props near the body and any non-isolated or
    non-top border contact are left untouched."""
    mask = rgba[..., 3] > 0
    if not mask[0].any():
        return rgba
    h = rgba.shape[0]
    row_occ = mask.any(1)
    # Find the earliest full-width transparent horizontal band of >= min_gap rows
    # within the upper 28% of the frame.
    limit = int(h * .28)
    gap_y0 = None
    run = 0
    for y in range(1, min(h, limit + min_gap)):
        if not row_occ[y]:
            run += 1
            if run >= min_gap:
                gap_y0 = y - min_gap + 1
                break
        else:
            run = 0
    if gap_y0 is None or gap_y0 > limit:
        return rgba
    above = mask.copy()
    above[gap_y0:] = False
    below = mask.copy()
    below[:gap_y0] = False
    if not below.any() or int(above.sum()) >= int(below.sum()) * .25:
        return rgba
    labels, n = nd.label(above, structure=np.ones((3, 3), dtype=int))
    top_labels = np.unique(labels[0])
    top_labels = top_labels[top_labels > 0]
    if not len(top_labels):
        return rgba
    remove = np.isin(labels, top_labels)
    if n > len(top_labels):
        dist = nd.distance_transform_edt(~remove)
        for lbl in range(1, n + 1):
            if lbl in top_labels:
                continue
            comp = labels == lbl
            if int(comp.sum()) < 100 and float(dist[comp].min()) <= 6.0:
                remove |= comp
    cleaned = rgba.copy()
    cleaned[remove] = 0
    return cleaned


def edge_dilate(rgba, radius=4):
    """Straight RGB under the transparent fringe matters to the 4:2:0 filter."""
    require(2 <= radius <= 4, "dilation radius must be 2..4")
    result = rgba.copy()
    clear = rgba[..., 3] == 0
    dist, nearest = nd.distance_transform_edt(clear, return_indices=True)
    near = clear & (dist <= radius)
    result[near, :3] = rgba[tuple(nearest[:, near])][:, :3]
    result[dist > radius, :3] = 0
    return result


def key_green_hd(rgb, fit=None):
    """Refine a 4:2:0 key on a 2x grid. Do not blur the original RGB detail."""
    if fit is None:
        fit = estimate_green(rgb)
    # Limit the expensive refinement to the occupied rectangle, with a screen
    # guard band. Adjust the coefficients of the linear screen in crop space.
    h, w = rgb.shape[:2]
    r, g, b = rgb.transpose(2, 0, 1)
    fg = g.astype(np.int16)-np.maximum(r, b) < .92*(fit[0, 1]-max(fit[0, 0], fit[0, 2]))
    l, t, right, bottom = bounds(fg)
    x, y, u, v = max(0,l-8), max(0,t-8), min(w,right+8), min(h,bottom+8)
    local = fit.copy()
    local[0] += ((x+u)/(2*w)-.5)*fit[1] + ((y+v)/(2*h)-.5)*fit[2]
    local[1] *= (u-x)/w
    local[2] *= (v-y)/h
    tile = rgb[y:v, x:u]
    cut = key_green(tile, local)
    # A range-limited chroma filter reduces block noise while excluding
    # high-contrast detail. Only the matte sees the filtered proxy.
    a = cut[..., 3]
    # Luma is full resolution even on 4:2:0 video. A dark ink outline
    # against the bright plate can thus be recovered between chroma samples.
    luma = np.asarray(Image.fromarray(tile).convert('L'), 'f')
    bg_luma = local[0] @ np.array([.299,.587,.114], 'f')
    ink = np.clip((bg_luma-luma)/max(50,bg_luma-69), 0, 1)
    chroma = tile[..., 1].astype('f') - np.maximum(tile[..., 0], tile[..., 2])
    strength = local[0, 1]-max(local[0, 0], local[0, 2])
    chroma_mask = np.clip((.94*strength-chroma)/(strength*1.03), 0, 1)
    # Discard the 2x2 block pattern in the unknown band, staying anchored
    # to the 1:1 luma samples. A soft trim removes low-coverage echoes.
    matte = Image.fromarray(np.rint(255*chroma_mask).astype('uint8'))
    proxy = np.asarray(matte.filter(ImageFilter.GaussianBlur(.86)), 'f')
    clean = np.maximum(255*ink, np.minimum(proxy*1.12, .75*proxy+.25*a))
    clean = np.where((a == 255) & (proxy > 224), 255, clean)
    clean = np.where((a == 0) & (proxy < 40), 0, clean)
    matte = Image.fromarray(clean.astype('f'))
    hi = matte.resize((2*matte.width, 2*matte.height), Image.Resampling.LANCZOS)
    hi = np.clip((np.asarray(hi)-25)*(255/207), 0, 255)
    hi = Image.fromarray(np.rint(hi).astype('uint8')).filter(ImageFilter.GaussianBlur(.80))
    refined = np.asarray(hi.resize(matte.size, Image.Resampling.LANCZOS))
    a[:] = np.where(refined < 6, 0, np.where(refined > 249, 255, refined))
    mask = a > 0
    edge = mask & ~nd.binary_erosion(a >= 240, iterations=3)
    # Resample weak fringes from the nearest solid strand. Keep the original
    # values of whites including specular pixels at the silhouette.
    white = np.minimum(tile[..., 0], tile[..., 2]) > 184
    cut[white, :3] = tile[white]
    edge &= ~white
    yy, xx = np.nonzero(edge)
    color = cut[yy, xx, :3].astype('f')
    r, g, b = color.T
    excess = g-np.maximum(r,b)
    cast = g-(.35*r+.65*b)
    cool = (b >= r) | (np.maximum(r,b) < 115)
    reduction = np.maximum(0, np.maximum(excess, np.where(cool, cast+3, 0)))
    # Preserve perceived brightness and a violet bias instead of neutralising
    # fine blue outlines to grey.
    color[:, 1] -= reduction
    color[:, 0] += .74*reduction
    color[:, 2] += 1.15*reduction
    cut[yy, xx, :3] = np.clip(color,0,255)
    # Normalised convolution excludes the screen entirely. Use opaque neighbours
    # to stabilise colour along fine 4:2:0 edges without softening the face.
    opacity = np.clip((a.astype('f')-112)/130,0,1)
    weight = np.rint(255*opacity).astype('uint8')
    weighted = np.dstack([(cut[..., :3]*opacity[..., None]).astype('uint8'), weight])
    blurred = np.asarray(Image.fromarray(weighted).filter(ImageFilter.GaussianBlur(1.45)))
    nearby = blurred[yy,xx].astype('f')
    prior = nearby[:,:3]*255/np.maximum(nearby[:,3:],1)
    # Where the outline is narrower than chroma samples, keep some of
    # the original luma contrast while borrowing the hue of its neighbours.
    prior[:,1] = np.minimum(prior[:,1], .35*prior[:,0]+.65*prior[:,2])
    coverage = a[yy,xx,None].astype('f')/255
    trust = np.clip((coverage-.65)*1.25,0,.44)
    trust[nearby[:,3]<6] = 1
    corrected = (1-trust)*prior + trust*color
    cut[yy, xx, :3] = np.clip(corrected,0,255)
    result = np.zeros((h,w,4), np.uint8)
    result[y:v,x:u] = cut
    return result


def bleed_edges(rgba, *, smooth_far=True):
    """Extend straight foreground RGB across the entire invisible VP9 plane."""
    result = rgba.copy()
    a = rgba[..., 3]
    donors = a >= 180
    if not donors.any():
        donors = a > 0
    require(donors.any(), "no foreground donor")
    clear = a == 0
    dist, closest = nd.distance_transform_edt(~donors, return_distances=True, return_indices=True)
    rgb = result[..., :3]
    rgb[clear] = rgb[tuple(closest[:, clear])]
    if smooth_far:
        far = clear & (dist > 4)
        blur = Image.fromarray(rgb).filter(ImageFilter.GaussianBlur(3.0))
        rgb[far] = np.asarray(blur)[far]
        # Progressively remove detail deep in transparent blocks. The first
        # four pixels keep the exact nearest donor, including at narrow gaps.
        distant = Image.fromarray(rgb).resize((max(1,a.shape[1]//12),max(1,a.shape[0]//12)),
                                               Image.Resampling.BOX)
        smooth = distant.filter(ImageFilter.GaussianBlur(1.6)).resize(blur.size, Image.Resampling.BILINEAR)
        blend = Image.fromarray(np.clip((dist-5)*19,0,255).astype('uint8'))
        rgb[far] = np.asarray(Image.composite(smooth,blur,blend))[far]
    # A pure black donor is legitimate artwork. Avoid a zero RGB sentinel
    # under transparent pixels even in that case.
    rgb[clear & ~rgb.any(axis=2)] = 1
    return result


def trim_tail(frames, *, min_frames=20, threshold=.0022):
    """Retain the last motion sample plus four frames of settling."""
    def premult(frame):
        f = np.asarray(frame, dtype='f') / 255
        f[..., :3] *= f[..., 3:]
        return f
    require(min_frames > 0 and threshold >= 0, "invalid trim settings")
    for i in range(len(frames)-1, min_frames-5, -1):
        if i <= 0:
            break
        if np.abs(premult(frames[i])-premult(frames[i-1])).mean() >= threshold:
            return frames[:max(min_frames, i+5)]
    return frames[:min_frames]


def encode_vp9(path, frames, *, width=W, height=H, cx=CX, feet_y=FEET, fps=FPS,
               crf=None, cpu_used=None):
    hd = (width, height) == (640, 960)
    crf = (28 if hd else 24) if crf is None else crf
    cpu_used = (2 if hd else 4) if cpu_used is None else cpu_used
    require(0 <= crf <= 63 and 0 <= cpu_used <= 8 and fps > 0, "invalid VP9 settings")
    tb = Fraction(1, fps)
    with av.open(str(path), "w", format="webm") as mux:
        if hd:
            mux.flags |= av.container.Flags.bitexact.value
        stream = mux.add_stream("libvpx-vp9", rate=fps)
        cc = stream.codec_context
        cc.width, cc.height, cc.pix_fmt = width, height, "yuva420p"
        cc.time_base, cc.bit_rate, cc.gop_size = tb, 0, fps*8 if hd else fps
        cc.options = {"crf": str(crf), "auto-alt-ref": "0", "cpu-used": str(cpu_used),
                      "row-mt": "1"}
        if hd:
            cc.thread_count = 3
            cc.flags |= av.codec.context.Flags.bitexact.value
        for number, rgba in enumerate(frames):
            require(rgba.shape == (height, width, 4), "unexpected input canvas")
            frame = av.VideoFrame.from_ndarray(rgba, format="rgba")
            frame.pts, frame.time_base = number, tb
            mux.mux(stream.encode(frame))
        mux.mux(stream.encode(None))


def verify_vp9_alpha(path, *, expected=None, on_frame=None, width=W, height=H,
                     cx=CX, feet_y=FEET, fps=FPS, min_margin=None):
    """Check every raw packet and every decoded frame, including the flush."""
    tb = Fraction(1, fps)
    hd = (width, height) == (640, 960)
    if min_margin is None:
        min_margin = HD_MARGIN if hd else MIN_MARGIN
    count = packets = 0
    worst_green = worst_pts = 0.
    margin = height
    union = [width, height, 0, 0]
    with av.open(str(path)) as container:
        require(len(container.streams) == len(container.streams.video) == 1, "video only")
        stream = container.streams.video[0]
        require(stream.codec_context.name == "vp9", "expected VP9")
        metadata = {k.lower(): v for k, v in stream.metadata.items()}
        require(metadata.get("alpha_mode") == "1", "missing AlphaMode=1")
        decoder = av.CodecContext.create("libvpx-vp9", "r")

        def inspect(frame):
            nonlocal count, worst_pts, worst_green, margin
            require(frame.format.name == "yuva420p", "decoded pixel format lacks Alpha")
            require((frame.width, frame.height) == (width, height), "wrong video canvas")
            require(frame.pts is not None, "missing decoded PTS")
            timebase = Fraction(frame.time_base or stream.time_base)
            error = abs(frame.pts*timebase-count*tb)
            require(error <= min(timebase/2, Fraction(1, 1000)), f"invalid {fps}fps PTS")
            worst_pts = max(worst_pts, float(error))
            rgba = frame.to_ndarray(format="rgba")
            a = rgba[..., 3]
            require((a <= 4).mean() > .01 and (a >= 246).mean() > .002, "no transparent or solid pixels")
            x0, y0, x1, y1 = safe_box(a, min_margin)
            margin = min(margin, x0, y0, width-x1, height-y1)
            union[:] = [min(union[0], x0), min(union[1], y0), max(union[2], x1), max(union[3], y1)]
            excess = rgba[..., 1].astype(np.int16) - np.maximum(rgba[..., 0], rgba[..., 2])
            green = float(((a > 32) & (excess > 42)).sum() / (a > 32).sum())
            require(green <= (.001 if hd else .002), f"residual green {green:.3%}")
            worst_green = max(worst_green, green)
            if on_frame:
                on_frame(count, rgba)
            count += 1

        for packet in container.demux(stream):
            if not packet.size:
                continue
            require(any(side.data_type == "matroska_block_additional" and side.data_size > 8
                        and int.from_bytes(bytes(side)[:8], "big") == 1
                        for side in packet.iter_sidedata()), f"missing Alpha BlockAdditional #{packets}")
            require(packet.pts is not None and
                    abs(packet.pts*Fraction(packet.time_base)-packets*tb) <= Fraction(1, 1000),
                    "bad packet PTS")
            packets += 1
            for frame in decoder.decode(packet):
                inspect(frame)
        for frame in decoder.decode(None):
            inspect(frame)
        require(stream.average_rate == fps, "wrong frame rate")
    require(packets == count > 0 and (expected is None or expected == count), "wrong frame count")
    return dict(alphaVerified=True, alphaMode=1, blockAdditional=packets, frames=count,
                pixFmt="yuva420p", maxPtsErrorMs=worst_pts*1000, maxGreenRate=worst_green,
                margin=margin, bodyBox=[union[0], union[1], union[2]-union[0], union[3]-union[1]])


def load_guide(action, shape):
    report = pack_dir = None
    for candidate in (PACK, ROOT / "out/flow_pack_m3"):
        report_path = candidate / "prep_report.json"
        if not report_path.exists():
            continue
        data = json.loads(report_path.read_text(encoding="utf-8"))
        if action in data.get("poses", {}):
            report, pack_dir = data, candidate
            break
    require(report is not None, "supply --guide for uncalibrated action")
    pose = report["poses"][action]
    h, w = shape[:2]
    factor = w / report["canvas"][0]
    require(abs(h/report["canvas"][1]-factor) < .005, "changed aspect ratio, supply --guide")
    plate = Image.open(pack_dir/"frames"/f"{action}_gs.png").resize((w, h), Image.Resampling.LANCZOS)
    return dict(reference=key_green(np.asarray(plate)),
                refHeight=report["refHeight"]*pose["assetToFlow"]*factor,
                anchor=pose.get("anchor"),
                points={key: np.array(pt)*factor for key, pt in pose["points"].items()})


def match_patch(ref, frame, center, radius, search):
    """Normalised correlation with subpixel peak interpolation; no cumulative tracking."""
    x, y = np.rint(center).astype(int)
    r, s = radius, search
    patch = ref[y-r:y+r+1, x-r:x+r+1]
    h, w = frame.shape
    x0, y0 = max(0, x-r-s), max(0, y-r-s)
    roi = frame[y0:y+r+s+1, x0:x+r+s+1]
    require(patch.shape == (2*r+1, 2*r+1) and x+r < w and y+r < h, "guide outside frame")
    patch = patch-patch.mean()
    power = np.sum(patch*patch)
    if power < patch.size*9:
        return np.array(center), 0.
    # Local variance via summed-area tables.
    def sums(a):
        v = np.pad(a, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
        k = 2*r+1
        return v[k:, k:] + v[:-k, :-k] - v[k:, :-k] - v[:-k, k:]
    v = sums(roi**2)-sums(roi)**2/patch.size
    cost = fftconvolve(roi, patch[::-1, ::-1], mode="valid") / np.sqrt(power*np.maximum(v, 1))
    iy, ix = np.unravel_index(cost.argmax(), cost.shape)

    def offset(row, i):
        if not 0 < i < len(row)-1:
            return 0
        a, b, c = row[i-1:i+2]
        return float(np.clip(.5*(c-a)/max(2*b-a-c, .0001), -.5, .5))
    pos = [x0+ix+r-x+offset(cost[iy], ix), y0+iy+r-y+offset(cost[:, ix], iy)]
    return center+np.array(pos), float(cost[iy, ix])


def track(ref, rgba, guide, *, allow_head_occlusion=False):
    gray = np.asarray(Image.fromarray(rgba).convert("L"), dtype=np.float64)
    gray *= rgba[..., 3] / 255
    height = guide["refHeight"]
    # Correlate the crown and chin separately from the shoulder girdle and hips.
    points, confidence = {}, {}
    for key in ("skullTop", "chin", "grip", "neck", "pelvis", "seat", "mouth", "eyeL", "eyeR"):
        if key not in guide["points"]:
            continue
        center = np.asarray(guide["points"][key], float)
        if ref is None:
            points[key], confidence[key] = center, 1.
        else:
            points[key], confidence[key] = match_patch(ref, gray, center, max(6, round(.045*height)),
                                                        round(.085*height))
    if not allow_head_occlusion:
        require(min(confidence[k] for k in ("skullTop", "chin")) >= .55, "lost head landmarks")
    return gray, points, confidence


def drift_check(measurements, label):
    values = np.array(measurements)
    median = float(np.median(values))
    require(median > 0, "zero bone length")
    dev = np.abs(values/median-1)
    p95 = float(np.percentile(dev, 95))
    require(p95 <= .01 and dev.max() <= .035, f"zoom or {label} drift: P95={p95:.3%}")
    return median, p95


def analyse(path, guide, action, anchor, ref_height, *,
            strip_top_border_prop=False, stabilize_grip=False,
            trim_start=0, trim_end=None,
            pose_tolerance=False, seat_y=566, center_x_fit=False,
            scale_factor=1.0, width=W, height=H, cx=CX, feet_y=FEET, fps=FPS,
            min_margin=None, hd=None, grip_y=None):
    if hd is None:
        hd = (width,height) == (640,960)
    if min_margin is None:
        min_margin = HD_MARGIN if hd else MIN_MARGIN
    if grip_y is None:
        grip_y = 145 if hd else 162
    require(trim_start >= 0, "invalid trim_start")
    require(0 < scale_factor <= 2.0, "invalid scale_factor")
    if trim_end is not None:
        require(trim_end > trim_start, "invalid trim range")
    if stabilize_grip:
        require(anchor == "grip", "stabilize_grip requires grip anchor")
    require(min_margin < seat_y < height - min_margin, "invalid seat_y")
    frames, boxes, tracks, confidence, areas = [], [], [], [], []
    ref = previous = None
    for src_idx, rgb in enumerate(resample(path, fps=fps)):
        require(src_idx < fps*16, "more than 16 seconds of input")
        if src_idx < trim_start:
            continue
        if trim_end is not None and src_idx >= trim_end:
            break
        if guide is None:
            guide = load_guide(action, rgb.shape)
            if anchor == "seat":
                require(guide.get("anchor") == "seat", "seated footage requires an actual seat --guide")
            # Register against the original calibrated plate, never assume the
            # generated first frame kept its exact magnification.
            ref, _, _ = track(None, guide.pop("reference"), guide)
        if not frames:
            keys = {"skullTop", "chin", "neck", "pelvis", "mouth", "grip"}
            if anchor == "seat":
                keys.add("seat")
            require(keys <= guide["points"].keys() and guide["refHeight"] > 0, "incomplete guide")
        previous = estimate_green(rgb, previous)
        rgba = (key_green_hd if hd else key_green)(rgb, previous)
        if strip_top_border_prop:
            rgba = clear_top_border_prop(rgba)
        bb = safe_box(rgba[..., 3], 2)
        gray, points, conf = track(ref, rgba, guide, allow_head_occlusion=pose_tolerance)
        if ref is None:
            ref = gray
        # Only hold occupied image rectangles. Cropping does not change placement.
        frames.append(Image.fromarray(rgba).crop(bb))
        boxes.append(bb)
        tracks.append(points)
        confidence.append(conf)
        areas.append(math.sqrt(float((rgba[..., 3] > 128).sum())))
    require(len(frames) >= 8, "too few frames")
    def bone(a, b):
        return [math.dist(t[a], t[b]) for t in tracks]
    base = guide["points"]
    head_ref = math.dist(base["skullTop"], base["chin"])
    torso_ref = math.dist(base["neck"], base["pelvis"])
    heads = bone("skullTop", "chin")
    torso_all = bone("neck", "pelvis")
    walk_occluded = False
    pose_diag = {}
    rigid_scale_ratio = None
    if pose_tolerance:
        # Anti-zoom silhouette guard: a true camera zoom scales foreground sqrt(area)
        # monotonically even when mouth/chin/arms deform or occlude local landmarks.
        area_arr = np.asarray(areas, dtype=float)
        area_med = float(np.median(area_arr))
        require(area_med > 0, "empty silhouette area")
        area_p95 = float(np.percentile(np.abs(area_arr / area_med - 1), 95))
        t_grid = np.linspace(0.0, 1.0, len(area_arr))
        area_slope = abs(float(np.polyfit(t_grid, area_arr / area_med, 1)[0]))
        require(area_p95 <= .045 and area_slope <= .04,
                f"zoom or silhouette drift: P95={area_p95:.3%}, slope={area_slope:.3%}")
        min_head_frames = max(8, int(len(frames) * .5))
        head_hi = [i for i, c in enumerate(confidence) if min(c["skullTop"], c["chin"]) >= .65]
        require(len(head_hi) >= min_head_frames, "lost head landmarks")
        head_vals = np.asarray([heads[i] for i in head_hi], dtype=float)
        head = float(np.median(head_vals))
        require(head > 0, "zero bone length")
        head_p95 = float(np.percentile(np.abs(head_vals / head - 1), 95))
        require(head_p95 <= .045, f"zoom or head drift: P95={head_p95:.3%}")
        min_rigid_frames = max(8, int(len(frames) * .4))
        torso_hi = [i for i, c in enumerate(confidence) if min(c["neck"], c["pelvis"]) >= .65]
        if len(torso_hi) >= min_rigid_frames:
            reliable_idx = torso_hi
        else:
            # Wide mouth/collar shading shifts can keep neck NCC in 0.55..0.64 without losing
            # tracking; accept only when pelvis stays high-confidence and >=80% frames stay >=0.55.
            torso_mid = [i for i, c in enumerate(confidence) if min(c["neck"], c["pelvis"]) >= .55]
            pelvis_hi = sum(c["pelvis"] >= .65 for c in confidence)
            require(
                len(torso_mid) >= max(8, int(len(frames) * .8))
                and pelvis_hi >= max(8, int(len(frames) * .6)),
                "lost torso landmarks",
            )
            reliable_idx = torso_mid
        torso = np.asarray([torso_all[i] for i in reliable_idx], dtype=float)
        torso_p95 = float(np.percentile(np.abs(torso / np.median(torso) - 1), 95))
        require(torso_p95 <= .06, "torso proportion drift")
        rigid_candidates = [(torso_p95, torso_ref / float(np.median(torso)), "torso")]
        sk_nk_all = bone("skullTop", "neck")
        sk_nk_hi = [i for i, c in enumerate(confidence) if min(c["skullTop"], c["neck"]) >= .65]
        if len(sk_nk_hi) < min_rigid_frames:
            sk_nk_mid = [i for i, c in enumerate(confidence) if min(c["skullTop"], c["neck"]) >= .55]
            if (
                len(sk_nk_mid) >= max(8, int(len(frames) * .8))
                and sum(c["skullTop"] >= .65 for c in confidence) >= max(8, int(len(frames) * .6))
            ):
                sk_nk_hi = sk_nk_mid
        sk_nk_p95 = None
        if len(sk_nk_hi) >= min_rigid_frames:
            sk_nk_vals = np.asarray([sk_nk_all[i] for i in sk_nk_hi], dtype=float)
            sk_nk_med = float(np.median(sk_nk_vals))
            require(sk_nk_med > 0, "zero bone length")
            sk_nk_p95 = float(np.percentile(np.abs(sk_nk_vals / sk_nk_med - 1), 95))
            sk_nk_ref = math.dist(base["skullTop"], base["neck"])
            rigid_candidates.append((sk_nk_p95, sk_nk_ref / sk_nk_med, "skullNeck"))
        rigid_p95, rigid_scale_ratio, rigid_bone_name = min(rigid_candidates, key=lambda x: x[0])
        require(rigid_p95 <= .025, f"zoom or rigid bone drift: P95={rigid_p95:.3%}")
        drift = rigid_p95
        pose_diag = dict(
            poseTolerance=True,
            scaleBone=rigid_bone_name,
            headDriftP95=head_p95,
            rigidDriftP95=rigid_p95,
            torsoDriftP95=torso_p95,
            skullNeckDriftP95=sk_nk_p95,
            areaDriftP95=area_p95,
            areaSlope=area_slope,
        )
    else:
        head, drift = drift_check(heads, "head")
        hi_idx = [i for i, c in enumerate(confidence) if min(c["neck"], c["pelvis"]) > .65]
        if len(hi_idx) >= len(frames)*.6:
            reliable_idx = hi_idx
        elif action == "walk" and sum(c["neck"] > .65 for c in confidence) >= len(frames)*.8:
            mid_idx = [i for i, c in enumerate(confidence) if c["neck"] > .65 and c["pelvis"] > .55]
            if len(hi_idx) >= 16 and len(hi_idx) >= len(frames)*.35:
                reliable_idx = hi_idx
                walk_occluded = True
            elif len(mid_idx) >= 16 and len(mid_idx) >= len(frames)*.55:
                reliable_idx = mid_idx
                walk_occluded = True
            else:
                require(False, "lost torso landmarks")
        else:
            require(False, "lost torso landmarks")
        torso = np.asarray([torso_all[i] for i in reliable_idx])
        require(np.percentile(abs(torso/np.median(torso)-1), 95) <= .06, "torso proportion drift")
    require(abs(np.median(torso)/torso_ref*head_ref/head-1) < .06, "inconsistent head/torso proportions")
    scale_ratio = rigid_scale_ratio if pose_tolerance else (head_ref / head)
    scale = ref_height / guide["refHeight"] * scale_ratio * scale_factor
    support = None
    frame_translations = None
    if anchor == "feet":
        # Use the 50% coverage contour, not the 6% safety envelope. Estimate
        # the subpixel crossing in source edge coordinates for a single global
        # ground translation. The last solid output pixel should be row feet_y.
        def sole(im, box):
            profile = np.asarray(im.getchannel("A")).max(1).astype(float)
            rows = np.flatnonzero(profile >= 128)
            require(rows.size, "missing solid shoe contact")
            row = rows[-1]
            next_alpha = profile[row+1] if row+1 < len(profile) else 0.
            return box[1]+row+.5+(profile[row]-127.5)/(profile[row]-next_alpha)
        y_bottom = np.array([sole(im, b) for im, b in zip(frames, boxes, strict=True)])
        support = float(np.percentile(y_bottom, 90))
        require(max(y_bottom)-support <= 2/scale, "unstable support baseline")
        if pose_tolerance:
            # Reject forward walk-in / depth drift where the character floats well above support.
            require((support - float(np.percentile(y_bottom, 5))) * scale <= 35,
                    "excessive vertical foot travel")
        if walk_occluded or pose_tolerance:
            pelvis_x = [tracks[i]["pelvis"][0] for i in reliable_idx]
        else:
            pelvis_x = [t["pelvis"][0] for t, c in zip(tracks, confidence) if c["pelvis"] > .65]
        x = np.median(pelvis_x)
        if action == "walk":
            require(np.ptp(pelvis_x)*scale < .08*ref_height, "walk has horizontal travel")
        dx, dy = cx-x*scale, feet_y+1-support*scale
    else:
        locations = np.array([p[anchor] for p in tracks])
        if pose_tolerance and anchor == "seat":
            seat_confs = [c[anchor] for c in confidence]
            seat_hi = [i for i, val in enumerate(seat_confs) if val >= .55]
            seat_mid = [i for i, val in enumerate(seat_confs) if val >= .50]
            require(min(seat_confs) >= .45 and len(seat_mid) >= len(frames) * .9
                    and len(seat_hi) >= len(frames) * .6, f"lost {anchor} contact")
            center = np.median(locations[seat_hi], axis=0)
            anchor_drifts = np.linalg.norm(locations - center, axis=1) * scale
            max_drift = 8
        else:
            require(min(c[anchor] for c in confidence) >= .55, f"lost {anchor} contact")
            center = np.median(locations, axis=0)
            anchor_drifts = np.linalg.norm(locations-center, axis=1)*scale
            max_drift = 35 if stabilize_grip else 3
        require(float(anchor_drifts.max()) <= max_drift, f"{anchor} drift")
        target = np.array([cx, grip_y if anchor == "grip" else seat_y], dtype=float)
        dx, dy = target - center*scale
        if stabilize_grip:
            frame_translations = target - locations*scale
    # All frames, including trimmed handles, must fit before any crop or clipping.
    center_x_shift = 0.0
    if frame_translations is not None:
        projected = np.asarray(boxes)*scale + np.hstack([frame_translations, frame_translations])
    else:
        projected = np.asarray(boxes)*scale + [dx, dy, dx, dy]
        if center_x_fit:
            min_x = float(projected[:, 0].min())
            max_x = float(projected[:, 2].max())
            span_x = max_x - min_x
            if span_x <= width - 2 * min_margin and (min_x < min_margin or max_x > width - min_margin):
                pad = min(2.0, (width - 2 * min_margin - span_x) / 2.0)
                lo_lim = min_margin + pad
                hi_lim = width - min_margin - pad
                if min_x < lo_lim:
                    center_x_shift = lo_lim - min_x
                elif max_x > hi_lim:
                    center_x_shift = hi_lim - max_x
                dx += center_x_shift
                projected = np.asarray(boxes)*scale + [dx, dy, dx, dy]
    require(np.all(projected[:, :2] >= min_margin) and
            np.all(projected[:, 2:] <= [width-min_margin, height-min_margin]), "unsafe output margin")
    meta = dict(scale=float(scale), translation=[float(dx), float(dy)], driftP95=drift,
                supportY=feet_y if anchor == "feet" else None)
    if pose_diag:
        meta.update(pose_diag)
    if center_x_shift:
        meta["centerXShiftPx"] = round(float(center_x_shift), 2)
    if scale_factor != 1.0:
        meta["scaleFactor"] = float(scale_factor)
    if anchor == "seat" and seat_y != 566:
        meta["seatYTarget"] = float(seat_y)
    if trim_start or trim_end is not None:
        meta["sourceTrim"] = [int(trim_start), int(trim_start + len(frames))]
    if frame_translations is not None:
        meta["stabilizeGrip"] = True
        meta["gripDriftMaxPx"] = float(anchor_drifts.max())
        meta["gripDriftP90Px"] = float(np.percentile(anchor_drifts, 90))
        meta["frameTranslations"] = [[float(tx), float(ty)] for tx, ty in frame_translations]
        landmarks = [{key: value*scale+t for key, value in p.items()}
                     for p, t in zip(tracks, frame_translations, strict=True)]
    else:
        landmarks = [{key: value*scale+[dx, dy] for key, value in p.items()} for p in tracks]
    return frames, boxes, landmarks, meta


def place(frame, box, transform, *, index=None, width=W, height=H, cx=CX, feet_y=FEET,
          fps=FPS, min_margin=None, hd=None):
    scale = transform["scale"]
    if index is not None and "frameTranslations" in transform:
        dx, dy = transform["frameTranslations"][index]
    else:
        dx, dy = transform["translation"]
    # RGBa is Pillow's premultiplied mode. Use identical fractional transforms
    # for all samples, undoing only the memory-saving source crop.
    k = 1/scale
    matrix = (k, 0, -dx*k-box[0], 0, k, -dy*k-box[1])
    if hd is None:
        hd = (width, height) == (640, 960)
    if min_margin is None:
        min_margin = HD_MARGIN if hd else MIN_MARGIN
    if hd:
        # Pillow resize(box=...) supports subpixel Lanczos sampling, unlike
        # transform(AFFINE). Pad before filtering so no edge row is repeated.
        pad = max(6, math.ceil(3*k)+1)
        tile = Image.new("RGBa", (frame.width+2*pad, frame.height+2*pad))
        tile.paste(frame.convert("RGBa"), (pad,pad))
        left, top = dx+scale*box[0], dy+scale*box[1]
        x0, y0 = math.floor(left)-2, math.floor(top)-2
        x1, y1 = math.ceil(left+frame.width*scale)+2, math.ceil(top+frame.height*scale)+2
        require(x0 >= 0 and y0 >= 0 and x1 <= width and y1 <= height, "unsafe output margin")
        crop = (pad+(x0-left)*k, pad+(y0-top)*k, pad+(x1-left)*k, pad+(y1-top)*k)
        placed = tile.resize((x1-x0, y1-y0), Image.Resampling.LANCZOS, box=crop)
        result = Image.new("RGBA", (width,height))
        result.paste(placed.convert("RGBA"), (x0,y0))
    else:
        result = frame.convert("RGBa").transform((width, height), Image.Transform.AFFINE, matrix,
                                                 Image.Resampling.BICUBIC).convert("RGBA")
    pixels = np.asarray(result)
    safe_box(pixels[..., 3], min_margin)
    return pixels


def foot_position(alpha, *, width=W, feet_y=FEET):
    """Centre of the supporting shoe, excluding airborne footwear."""
    ys, xs = np.nonzero(alpha[feet_y-5:feet_y+3] >= 160)
    if not len(xs) or np.ptp(xs) > width*.21:
        return np.nan
    return float(xs.mean())


def stride(positions, *, width=W):
    delta = np.diff(np.r_[positions, positions[0]])
    stance = delta[(delta < -.5) & (delta > -width*.06)]
    require(len(stance) >= len(positions)*.3, "no measurable right-facing stance")
    return round(float(-np.median(stance)*len(positions)), 2)


def find_loop(samples, landmarks=None, *, walk=False, min_frames=16, max_velocity=.56):
    """Return [start, end). End is a matching observation, never encoded twice."""
    # Samples are reduced premultiplied RGBA, so hidden RGB cannot win a seam.
    a = np.asarray(samples, dtype='f')/255
    n = len(a)
    require(n > min_frames, "no eligible loop")
    position = np.asarray(landmarks, dtype='f') if landmarks is not None else None
    area = np.maximum(a[..., 3].sum((1, 2)), 1)
    changes = np.abs(np.diff(a, axis=0)).sum((1, 2, 3))/(4*area[:-1])
    typical = float(np.percentile(changes, 75))
    require(typical > .001, "static clip")
    mask_lim = max(.055, min(.095, typical * 1.9))
    color_lim = max(.045, min(.085, typical * 1.8))
    best = None
    # Compare both sides of each candidate over four frames. Interior matches
    # have direct phase evidence, terminal matches use their available handles.
    for i in range(n-min_frames):
        for j in range(i+min_frames, n):
            change = changes[i:j]
            if change.mean() < max(.001, .3*typical):
                continue
            norm = max(area[i], area[j])
            diff = abs(a[i]-a[j])
            mask = diff[..., 3].sum()/norm
            color = diff[..., :3].sum()/(3*norm)
            if mask > mask_lim or color > color_lim:
                continue
            key = 0 if position is None else np.linalg.norm(position[i]-position[j], axis=-1).max()
            if key > 5:
                continue
            lo, hi = max(-4, -i), min(4, n-1-j)
            legs = slice(a.shape[1]*2//3, None)
            if hi-lo >= 3:
                v1 = a[i+hi]-a[i+lo]
                v2 = a[j+hi]-a[j+lo]
            else:
                # A single full cycle can have no external handles. Compare
                # one-sided velocity over the four visible frames on each side.
                # Pixel derivatives on either side of the seam are spatially
                # offset. Compare signed first moments per colour and alpha.
                def moments(delta):
                    y, x = np.indices(delta.shape[:2])
                    return np.stack([(delta*(u-u.mean())[..., None]).sum((0, 1))
                                     for u in (x, y)])

                def direction(idx, sign):
                    velocity = sign*sum((a[idx+sign*k]-a[idx])/k for k in range(1, 5))
                    return np.stack([moments(velocity), moments(velocity[legs])])

                v1, v2 = direction(i, 1), direction(j, -1)
                legs = 1
            magnitude = np.abs(v1).sum()+np.abs(v2).sum()
            if magnitude < .002*norm:
                continue
            velocity = np.abs(v1-v2).sum()/magnitude
            if velocity > max_velocity or (v1*v2).sum() <= 0:
                continue
            phase = 0.
            if walk:
                leg_delta = np.abs(v1[legs]).sum()+np.abs(v2[legs]).sum()
                phase = np.abs(v1[legs]-v2[legs]).sum()/max(leg_delta, .001)
                if phase > .48 or leg_delta < .003*norm:
                    continue
            seam = abs(a[j-1]-a[i]).sum()/(4*norm)
            if seam > max(.006, np.percentile(change, 95)*1.6):
                continue
            penalty = .04*(change < typical*.16).mean() + .001*max(0, 8-hi+lo)
            score = float(mask+color+.06*velocity+.025*phase+.002*key+penalty)
            if best is None or score < best[0]:
                best = score, i, j
    require(best is not None, "no acceptable motion seam")
    return best[1], best[2]


def qa_sheet(sampled, metrics, action, path, *, fps=FPS):
    height,width = next(iter(sampled.values())).shape[:2]
    indices = sorted(sampled)
    tile = (176, 264)
    board = Image.new("RGB", (tile[0]*8, tile[1]*3+336), "#172235")
    draw = ImageDraw.Draw(board)
    y, x = np.indices((height, width))
    checker = Image.fromarray(np.where((x//24+y//24)%2, 208, 159).astype("uint8")).convert("RGB")
    for i, number in enumerate(indices):
        sprite = Image.fromarray(sampled[number])
        draw.text((i*176+7, 9), f"{action}   {number:03}", font_size=17)
        for j, bg in enumerate((checker, Image.new("RGB",(width,height)), Image.new("RGB",(width,height),"white"))):
            im = bg.copy()
            im.paste(sprite, mask=sprite.getchannel("A"))
            board.paste(im.resize(tile, Image.Resampling.LANCZOS), (i*176, 40+j*264))
    def premult(i):
        a = sampled[indices[i]].astype('f')
        return a[..., :3]*a[..., 3:]/255
    delta = np.abs(premult(0)-premult(-1))
    board.paste(Image.fromarray(np.clip(delta*4, 0, 255).astype("uint8")).resize(tile), (0, 848))
    for i, line in enumerate([
            "Decoded first vs last  |  absolute RGB difference on black x4",
            f"VP9 + Alpha    {metrics['frames']} frames    {fps} fps    {metrics['pixFmt']}",
            f"Minimum margin   {metrics['margin']} px     Max residual green   {metrics['maxGreenRate']:.4%}",
            f"Max PTS error   {metrics['maxPtsErrorMs']:.4f} ms     Scale drift P95   {metrics['driftP95']:.3%}",
            f"Source interval   [{metrics['start']}, {metrics['end']})"]):
        draw.text((205, 868+42*i), line, font_size=24, fill="#edf6ff")
    board.save(path)


def import_clip(source, action, out=PACK/"art_webm", *, guide=None, ref_height=512, anchor=None,
                strip_top_border_prop=False, stabilize_grip=False, trim_start=0, trim_end=None,
                pose_tolerance=False, seat_y=566, center_x_fit=False,
                scale_factor=1.0, loop_range=None, width=W, height=H, cx=CX, feet_y=FEET,
                fps=FPS, min_margin=None, hd=None, grip_y=None, bleed_mode=None, crf=None,
                cpu_used=None, trim_static=None):
    if hd is None:
        hd = (width,height) == (640,960)
    if trim_static is None:
        trim_static = hd
    if bleed_mode is None:
        bleed_mode = "full" if hd else "legacy"
    require(bleed_mode in ("full", "legacy"), "bad bleed_mode")
    bleed = bleed_edges if bleed_mode == "full" else edge_dilate
    canvas_args = dict(width=width, height=height, cx=cx, feet_y=feet_y, fps=fps)
    placement = dict(**canvas_args, hd=hd, min_margin=min_margin)
    require(re.fullmatch("[a-z][a-z0-9_]*", action), "invalid action")
    require(ref_height > 0, "invalid reference height")
    anchor = anchor or {"drag": "grip", "sit_ledge": "seat"}.get(action, "feet")
    require(anchor in ("feet", "grip", "seat"), "unknown anchor")
    out = Path(out)
    manifest = out/"manifest.json"
    canvas = dict(width=width, height=height, feetY=feet_y, cx=cx, refHeight=ref_height)
    data = dict(version=1, skin="gemini-chibi", canvas=canvas, clips={})
    if manifest.exists():
        data = json.loads(manifest.read_text(encoding="utf-8"))
        require(data["canvas"] == canvas, "cannot mix reference scales in a pack")
    cropped, boxes, tracks, meta = analyse(
        source, guide, action, anchor, ref_height,
        strip_top_border_prop=strip_top_border_prop,
        stabilize_grip=stabilize_grip,
        trim_start=trim_start,
        trim_end=trim_end,
        pose_tolerance=pose_tolerance,
        seat_y=seat_y,
        center_x_fit=center_x_fit,
        scale_factor=scale_factor, grip_y=grip_y, **placement,
    )
    samples, shoes, keys = [], [], []
    for i, (im, box, pts) in enumerate(zip(cropped, boxes, tracks, strict=True)):
        rgba = place(im, box, meta, index=i, **placement)
        thumbnail = Image.fromarray(rgba).convert("RGBa").resize((64, 96), Image.Resampling.BOX)
        samples.append(np.asarray(thumbnail))
        shoes.append(foot_position(rgba[..., 3], width=width, feet_y=feet_y))
        keys.append([pts[k] for k in ("grip", "chin", "pelvis")])
    loop = action not in ONCE
    max_vel = .72 if (pose_tolerance and action != "walk") else .56
    if loop_range is not None:
        start, end = loop_range
        require(0 <= start < end <= len(samples) and (end - start) >= 16, "invalid loop_range")
    else:
        start, end = find_loop(samples, keys, walk=action=="walk", max_velocity=max_vel) if loop else (0, len(samples))
    if not loop and trim_static:
        # The loop search thumbnails already contain premultiplied channels.
        thumbs = [Image.fromarray(a, mode="RGBa").convert("RGBA") for a in samples[start:end]]
        end = start+len(trim_tail(thumbs))
    steps = stride(shoes[start:end], width=width) if action == "walk" else 0
    count = end-start
    meta.update(start=trim_start+start, end=trim_start+end)
    out.mkdir(parents=True, exist_ok=True)
    qa = out/"qa"
    qa.mkdir(exist_ok=True)
    # Inherit the output directory ACL on Windows.
    stage = out / f".stage_{action}_{os.getpid()}_{secrets.token_hex(4)}"
    stage.mkdir()
    try:
        target = stage/f"{action}.webm"
        sequence = (bleed(place(cropped[i], boxes[i], meta, index=i, **placement))
                    for i in range(start, end))
        encode_vp9(target, sequence, crf=crf, cpu_used=cpu_used, **canvas_args)
        sample_ids = set(np.linspace(0, count-1, 8, dtype=int))
        sampled = {}

        contact_rows = []

        def capture(i, rgba):
            if anchor == "feet":
                contact_rows.append(bounds(rgba[..., 3] >= 128)[3]-1)
            if i in sample_ids:
                sampled[i] = rgba

        metrics = verify_vp9_alpha(target, expected=count, on_frame=capture, min_margin=min_margin, **canvas_args)
        meta.update(metrics)
        if contact_rows:
            support_y = float(np.percentile(contact_rows, 90))
            require(abs(support_y-feet_y) <= 2 and max(contact_rows) <= feet_y+2, "decoded shoe drift")
            meta.update(supportY=support_y, lowestSolidRowRange=[min(contact_rows), max(contact_rows)])

        def point(key):
            return np.rint(np.median([pts[key] for pts in tracks[start:end]], axis=0)).astype(int).tolist()
        clip = dict(file=target.name, fps=fps, frames=count, duration=count/fps, loop=loop,
                    anchor=anchor, facing="right", cycleFrames=count, stridePx=steps,
                    mouth=point("mouth"), grip=point("grip"), bodyBox=metrics["bodyBox"],
                    alphaVerified=metrics["alphaVerified"])
        if anchor == "seat":
            clip["seat"] = point("seat")
        data["clips"][action] = clip
        sheet = stage/f"{action}_qa.png"
        qa_sheet(sampled, meta, action, sheet, fps=fps)
        report = stage/f"{action}_qa.json"
        report.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        (stage/manifest.name).write_text(json.dumps(data, indent=2), encoding="utf-8")
        sheet.replace(qa/sheet.name)
        report.replace(qa/report.name)
        target.replace(out/target.name)
        (stage/manifest.name).replace(manifest)
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    return clip


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("--verify", action="store_true", help="check a WebM without importing")
    parser.add_argument("--action")
    parser.add_argument("--out", type=Path, default=PACK/"art_webm")
    parser.add_argument("--ref-height", type=int)
    parser.add_argument("--hd640", action="store_true", help="HD matte, full bleed, 640x960, reference 710")
    parser.add_argument("--fps", type=int, default=FPS)
    parser.add_argument("--crf", type=int)
    parser.add_argument("--cpu-used", type=int)
    parser.add_argument("--bleed-mode", choices=["full","legacy"])
    parser.add_argument("--trim-static", action=argparse.BooleanOptionalAction, default=None)
    for option in ("width","height","cx","feet-y","grip-y","min-margin"):
        parser.add_argument("--"+option,type=int)
    parser.add_argument("--anchor", choices=["feet", "grip", "seat"])
    parser.add_argument("--guide", type=Path)
    parser.add_argument("--strip-top-border-prop", action="store_true",
                        help="strip isolated top-border (y==0) props separated by a full transparent band")
    parser.add_argument("--stabilize-grip", action="store_true",
                        help="rigidly translate each frame to align grip to (CX, 162) with constant scale")
    parser.add_argument("--trim-start", type=int, default=0, help="start source frame index (inclusive)")
    parser.add_argument("--trim-end", type=int, default=None, help="end source frame index (exclusive)")
    parser.add_argument("--pose-tolerance", action="store_true",
                        help="validate expressive/occluded poses via rigid bones + silhouette anti-zoom")
    parser.add_argument("--seat-y", type=float, default=566,
                        help="target output Y coordinate for seat anchor (default 566)")
    parser.add_argument("--center-x-fit", action="store_true",
                        help="shift horizontal translation minimally within canvas when wide/asymmetric poses fit without scaling")
    parser.add_argument("--scale-factor", type=float, default=1.0,
                        help="optional multiplier applied to calibrated scale (e.g. 0.73 to match head size across poses)")
    parser.add_argument("--loop-range",
                        help="explicit [start:end) frame interval after analysis (overrides find_loop)")
    args = parser.parse_args()
    canvas = HD640.copy() if args.hd640 else dict(width=W,height=H,cx=CX,feet_y=FEET)
    canvas.update({k:vars(args)[k] for k in canvas if vars(args)[k] is not None})
    canvas.update(fps=args.fps, min_margin=args.min_margin)
    if args.verify:
        print(json.dumps(verify_vp9_alpha(args.input, **canvas), indent=2))
        return
    loop_range = None
    if args.loop_range:
        parts = args.loop_range.split(":")
        require(len(parts) == 2, "loop_range must be START:END")
        loop_range = (int(parts[0]), int(parts[1]))
    guide = json.loads(args.guide.read_text(encoding="utf-8")) if args.guide else None
    print(json.dumps(import_clip(args.input, args.action or args.input.stem, args.out,
                                 guide=guide, anchor=args.anchor, **canvas,
                                 ref_height=args.ref_height if args.ref_height is not None else (710 if args.hd640 else 512),
                                 hd=True if args.hd640 else None, grip_y=args.grip_y,
                                 cpu_used=args.cpu_used, crf=args.crf, bleed_mode=args.bleed_mode,
                                 trim_static=args.trim_static,
                                 strip_top_border_prop=args.strip_top_border_prop,
                                 stabilize_grip=args.stabilize_grip,
                                 trim_start=args.trim_start,
                                 trim_end=args.trim_end,
                                 pose_tolerance=args.pose_tolerance,
                                 seat_y=args.seat_y,
                                 center_x_fit=args.center_x_fit,
                                 scale_factor=args.scale_factor,
                                 loop_range=loop_range), indent=2))


if __name__ == "__main__":
    main()
