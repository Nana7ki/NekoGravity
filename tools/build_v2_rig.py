"""Build Gemini Chibi WebGL sprites locally.

Optional tools/gemini_landmarks.json maps pose names to overrides:
{"idle":{"eyes":[[x,y],[x,y]],"tail":[[rootX,rootY],[midX,midY],[tipX,tipY]],
"tailSeeds":[],"notTail":[]}}. All points use normalized image pixels.
Crown points, neckY, waistY, skirtRange, legRange, noTail and noBlink can
also be overridden. Rectangles use [x,y,width,height].
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont
from scipy import ndimage as nd

ROOT = Path(__file__).resolve().parents[1]
HEIGHT = 640
CLOSED = {"sleeping", "sleepy_yawn", "petting", "dizzy", "eating"}
DONORS = ("sleepy_yawn", "petting", "sleeping")
CROSS = nd.generate_binary_structure(2, 1)
EIGHT = nd.generate_binary_structure(2, 2)


def bounds(mask, pad=0):
    y, x = np.nonzero(mask)
    h, w = mask.shape
    if not len(x):
        raise ValueError("Empty foreground or mask")
    return (max(0, int(x.min()) - pad), max(0, int(y.min()) - pad),
            min(w, int(x.max()) + 1 + pad), min(h, int(y.max()) + 1 + pad))


def cutout(image):
    rgba = np.asarray(image.convert("RGBA"), np.float32)
    rgb, alpha = rgba[..., :3], rgba[..., 3] / 255
    paper = (rgb.min(2) > 238) | (alpha < .04)
    seeds = np.zeros_like(paper)
    seeds[[0, -1], :] = True
    seeds[:, [0, -1]] = True
    bg = nd.binary_propagation(seeds & paper, CROSS, mask=paper)
    labels, n = nd.label(~bg & (alpha >= .04), EIGHT)
    if not n:
        raise ValueError("No character found on this background")
    counts = np.bincount(labels.ravel())
    main = int(counts[1:].argmax()) + 1
    area = counts[main]
    fg = labels == main
    x0, y0, x1, y1 = bounds(fg, 18)
    distances = nd.distance_transform_edt(~fg)
    for i, region in enumerate(nd.find_objects(labels), 1):
        if i == main or counts[i] < area * .002:
            continue
        sy, sx = region
        if sx.stop <= x0 or sx.start >= x1 or sy.stop <= y0 or sy.start >= y1:
            continue
        part = labels[region] == i
        gap = distances[region][part].min() - 1
        if gap <= 12 or (counts[i] >= area * .015 and gap <= 18):
            fg[region] |= part

    # Also punch out enclosed pure-white paper holes trapped between hair, sleeves, skirt, and tail,
    # while keeping sclera, white socks/ruffles, and glowing props untouched.
    pure_paper = fg & (alpha > .95) & (rgb.min(2) >= 247) & ((rgb.max(2) - rgb.min(2)) <= 7)
    h_lab, h_n = nd.label(pure_paper, CROSS)
    if h_n:
        h_counts = np.bincount(h_lab.ravel())
        min_hole = max(18, int(area * .00014))
        for i, region in enumerate(nd.find_objects(h_lab), 1):
            if h_counts[i] < min_hole:
                continue
            sy, sx = region
            pad = (slice(max(0, sy.start - 4), min(rgb.shape[0], sy.stop + 4)),
                   slice(max(0, sx.start - 4), min(rgb.shape[1], sx.stop + 4)))
            sub_m = h_lab[pad] == i
            if rgb[pad][sub_m].min(1).mean() < 250.5:
                continue
            ring = nd.binary_dilation(sub_m, EIGHT, iterations=3) & ~sub_m & fg[pad]
            if not ring.any():
                continue
            rr = rgb[pad][ring]
            luma = .30 * rr[:, 0] + .59 * rr[:, 1] + .11 * rr[:, 2]
            sat = rr.max(1) - rr.min(1)
            skin_like = (rr[:, 0] > 205) & (rr[:, 1] > 145) & (rr[:, 2] > 120) & (rr[:, 0] > rr[:, 2] + 8) & (rr[:, 0] > rr[:, 1] + 5)
            dark_or_color = (luma < 180) | (sat > 34)
            in_face_band = ((sy.start + sy.stop) * .5) < rgb.shape[0] * .48
            allow_hole = (dark_or_color.mean() >= .54 and skin_like.mean() < .15) if in_face_band else (
                (dark_or_color.mean() >= .40 or skin_like.mean() >= .35) and rgb[pad][sub_m].min(1).mean() >= 251.0
            )
            if allow_hole:
                # Expand hole by 1px into near-white fringe so matte unmix catches edges cleanly
                hole_soft = nd.binary_dilation(sub_m, CROSS) & (rgb[pad].min(2) > 238) & fg[pad]
                fg[pad] &= ~hole_soft
                bg[pad] |= hole_soft

    # Unmix the paper matte only at the outer contour (and punched paper holes). Preserve native PNG alpha.
    near = nd.binary_dilation(fg, EIGHT) & nd.binary_dilation(bg, EIGHT, iterations=2)
    ink = 255 - rgb.min(2)
    coverage = ink / np.maximum(nd.maximum_filter(ink, size=5), 1)
    matte = near & (alpha > .99) & (fg | bg)
    opacity = np.where(matte, coverage, fg * alpha)
    opacity[opacity < .065] = 0
    rgb[matte] = 255 + (rgb[matte] - 255) / np.maximum(opacity[matte, None], .001)
    pixels = np.dstack((rgb, opacity * 255)).clip(0, 255).astype(np.uint8)
    return Image.fromarray(pixels).crop(bounds(opacity > 0))


def normalize(path, target_height=None):
    with Image.open(path) as src:
        sprite = cutout(src)
    h = int(target_height) if target_height else HEIGHT
    h = max(120, min(HEIGHT, h))
    width = max(1, round(sprite.width * h / sprite.height))
    sprite = sprite.convert("RGBa").resize((width, h), Image.Resampling.LANCZOS).convert("RGBA")
    left = 0 if path.stem.startswith("edge_left") else 2
    right = 0 if path.stem.startswith("edge_right") else 2
    result = Image.new("RGBA", (width + left + right, HEIGHT))
    result.paste(sprite, (left, HEIGHT - h))
    return result


def skin_mask(a):
    r, g, b, alpha = a.transpose(2, 0, 1)
    return (alpha > 190) & (r > 201) & (g > 147) & (b > 122) & (r > b + 5) & (r > g + 4)


def candidates(mask, skin):
    labels, _ = nd.label(nd.binary_closing(mask, iterations=2), EIGHT)
    result = []
    h, w = mask.shape
    for index, (sy, sx) in enumerate(nd.find_objects(labels), 1):
        cells = labels[sy, sx] == index
        area = cells.sum()
        if area < 5 or max(cells.shape) > .18 * h:
            continue
        x, y = (sx.start + sx.stop - 1) / 2, (sy.start + sy.stop - 1) / 2
        radius = max(14, int(1.25 * max(cells.shape)))
        face = skin[max(0, int(y)-radius):int(y)+radius, max(0, int(x)-radius):int(x)+radius]
        score = area ** .65 * (.04 + face.mean()) / (1 + abs(x / w - .5))
        result.append((float(score), x, y))
    return sorted(result, reverse=True)[:12]


def find_eyes(a):
    h, w = a.shape[:2]
    yy, xx = np.indices((h, w))
    r, g, b, alpha = a.transpose(2, 0, 1)
    band = (yy >= .14 * h) & (yy <= .56 * h) & (alpha > 180)
    skin = skin_mask(a)
    rose = candidates(band & (r > 96) & (r > g + 54) & (b > g + 20) & (r > b + 10), skin)
    gold = candidates(band & (r > 138) & (g > b + 45) & (r > g + 7) & (r > b + 75), skin)
    pairs = []
    for ls, lx, ly in rose:
        for rs, rx, ry in gold:
            gap = rx - lx
            if max(13, .029*h) <= gap <= min(.43*w, .35*h) and abs(ly-ry) < gap * .78:
                score = ls * rs / (1 + abs(ly-ry)/gap + .25*abs(gap/h - .14))
                pairs.append((score, [[lx, ly], [rx, ry]]))
    if pairs:
        return max(pairs)[1], "color"
    # Look for paired, horizontally elongated lash strokes surrounded by skin.
    ink = band & (.30*r+.59*g+.11*b < 110) & (b-r < 29)
    lashes = []
    labels, _ = nd.label(ink, EIGHT)
    for i, (sy, sx) in enumerate(nd.find_objects(labels), 1):
        width, height = sx.stop-sx.start, sy.stop-sy.start
        if 10 < width < .13*h and 2 < height < width*.83:
            x, y = (sx.start+sx.stop)/2, (sy.start+sy.stop)/2
            weight = skin[sy.start-7:sy.stop+7, max(0, sx.start-7):sx.stop+7].mean()
            lashes.append((x, y, width, weight*(labels[sy, sx] == i).sum()))
    for lx, ly, lw, ls in lashes:
        for rx, ry, rw, rs in lashes:
            if 1.33*max(lw, rw) < rx-lx < 3.1*min(lw, rw) and abs(ry-ly) < .8*(rx-lx):
                pairs.append((ls*rs, [[lx, ly], [rx, ry]]))
    if pairs:
        return max(pairs)[1], "lashes"
    # Estimate the face location even for a profile or closed eyes.
    regions, _ = nd.label(nd.binary_closing(skin & band, iterations=6))
    areas = np.bincount(regions.ravel())[1:]
    cx, cy, gap = w*.5, h*.32, min(w*.19, h*.15)
    if areas.size:
        region = regions == (areas.argmax()+1)
        x0, y0, x1, y1 = bounds(region)
        cx, cy = np.mean(xx[region]), y0 + (y1-y0)*.45
        gap = np.clip((x1-x0)*.59, w*.085, min(w*.34, h*.26))
    for group, side in ((rose, -1), (gold, 1)):
        if group:
            _, x, y = group[0]
            if abs(x-cx) < gap and abs(y-cy) < gap * .65:
                cx, cy = x - side*gap/2, y
                break
    cx = np.clip(cx, gap*.52, w-gap*.52)
    return [[round(float(cx+s*gap/2), 1), round(float(cy), 1)] for s in (-1, 1)], "estimated"


def landmarks(image, name, overrides):
    a = np.asarray(image, np.float32)
    h, w = a.shape[:2]
    eyes, source = find_eyes(a)
    if "eyes" in overrides:
        eyes, source = overrides["eyes"], "manual"
    (lx, ly), (rx, ry) = eyes
    if not (0 <= lx < rx < w and 0 <= ly < h and 0 <= ry < h):
        raise ValueError(f"{name}: invalid eyes {eyes}")
    cx, cy, gap = (lx+rx)/2, (ly+ry)/2, math.dist(*eyes)
    solid = a[..., 3] > 108
    top = np.where(solid.any(0), solid.argmax(0), h)

    crown_x = cx + (ry-ly)*1.42

    def peak(lo, hi):
        xs = np.arange(w)
        valid = (xs >= crown_x+lo*gap) & (xs <= crown_x+hi*gap) & (top < cy)
        if not valid.any():
            valid = top < cy
        cost = top.astype(float)
        if lo*hi > 0:
            cost -= (xs-cx)*(ry-ly)/(rx-lx)*.65
            cost += .16*abs(abs(xs-crown_x)-gap*1.65)
        x = int(np.argmin(np.where(valid, cost, np.inf)))
        return [x, int(min(top[x], h-1))]

    strip = skin_mask(a)[:, max(0, round(cx-.28*gap)):round(cx+.28*gap)]
    chin = np.flatnonzero(strip.mean(1) > .28)
    chin = chin[(chin > cy+.38*gap) & (chin < cy+1.06*gap)]
    neck = round(min(.81*h, chin[-1]+.09*gap if chin.size else cy+.79*gap))
    neck = overrides.get("neckY", neck)
    seated = name.startswith("sit")
    curled = name == "sleeping"
    partial = "peek" in name and solid[-3].sum() > .18*w
    waist = overrides.get("waistY", round(neck + (h-neck)*(.44 if partial else .29 if seated or curled else .245)))
    hem = round(waist + (h-waist)*(.68 if partial else .60 if curled else .40))
    # Locate sustained exposed thigh/hand spans after the bodice. Suppress
    # isolated gold details and short bands of skin at the waist.
    spans = nd.gaussian_filter1d(skin_mask(a).sum(1).astype(float), 5)
    if seated:
        lo, hi = round(waist+.10*(h-waist)), round(waist+.45*(h-waist))
        if hi > lo and spans[lo:hi].max() > .95*gap:
            hem = lo+int(spans[lo:hi].argmax())
    elif not partial and not curled:
        probable = nd.uniform_filter1d((spans > .85*gap).astype(float), 28)
        exposed = np.flatnonzero(probable > .85)
        exposed = exposed[(exposed > waist+.20*(h-waist)) & (exposed < waist+.58*(h-waist))]
        if exposed.size:
            hem = int(exposed[0])
    skirt = overrides.get("skirtRange", [waist, hem])
    edge = "left" if name.startswith("edge_left") else "right" if name.startswith("edge_right") else None
    edge_inset = 0
    if edge:
        # Align the long clipped edge, ignoring fingers wrapped around it.
        lower = solid[h//2:]
        if edge == "right":
            lower = lower[:, ::-1]
        runs = np.bincount(lower[lower.any(1)].argmax(1))
        if runs.size and runs.max() > h*.14:
            edge_inset = int(runs.argmax())
    return dict(size=[w, h], eyes=eyes, eyeSource=source, edgeInset=edge_inset,
                ahoge=overrides.get("ahoge", peak(-.72, .72)),
                earL=overrides.get("earL", peak(-2.55, -.82)),
                earR=overrides.get("earR", peak(.82, 2.55)),
                neckY=neck, waistY=waist, skirtRange=skirt,
                legRange=overrides.get("legRange", [skirt[1], h]),
                tail=None, blink=None, tailRect=None, noTail=True,
                noBlink=bool(overrides.get("noBlink", name in CLOSED)), edge=edge)


def laplace(rgb, hole, known, iterations=110):
    """Initialize from valid nearby pixels, solve the four-neighbor Dirichlet problem."""
    if not hole.any() or not known.any():
        return rgb.copy()
    nearest = nd.distance_transform_edt(~known, return_distances=False, return_indices=True)
    filled = rgb[tuple(nearest)].astype(np.float32)
    y, x = np.nonzero(hole)
    height, width = hole.shape
    up, down = np.maximum(y-1, 0), np.minimum(y+1, height-1)
    left, right = np.maximum(x-1, 0), np.minimum(x+1, width-1)
    for _ in range(iterations):
        average = (filled[up, x]+filled[down, x]+filled[y, left]+filled[y, right])*.25
        filled[y, x] += (average - filled[y, x])*.72
    return filled


def donor_lashes(image, eyes):
    """Isolate a thin ink component near each closed eye, rejecting long bangs."""
    gap = math.dist(*eyes)
    tilt = math.degrees(math.atan2(eyes[1][1]-eyes[0][1], eyes[1][0]-eyes[0][0]))
    pieces = []
    for x, y in eyes:
        patch = image.crop((round(x-.55*gap), round(y-.45*gap), round(x+.55*gap), round(y+.45*gap)))
        patch = patch.rotate(tilt, Image.Resampling.BICUBIC)
        a = np.asarray(patch, np.float32)
        r, g, b, alpha = a.transpose(2, 0, 1)
        luma = .30*r+.59*g+.11*b
        ink = (alpha > 160) & (luma < 120) & (b-r < 36)
        labels, _ = nd.label(ink, EIGHT)
        possibilities = []
        for n, (sy, sx) in enumerate(nd.find_objects(labels), 1):
            w, h = sx.stop-sx.start, sy.stop-sy.start
            if .24*gap < w < gap and 1.55*h < w and h < .32*gap:
                offset = abs(sy.start+sy.stop-patch.height) + abs(sx.start+sx.stop-patch.width)
                possibilities.append((w-offset*.48, n))
        if not possibilities:
            pieces.append(None)
            continue
        mask = nd.binary_dilation(labels == max(possibilities)[1], EIGHT)
        a = a.copy()
        a[..., 3] *= mask * np.clip((179-luma)/77, 0, 1)
        pieces.append(Image.fromarray(a.astype('uint8')).crop(bounds(mask)))
    return pieces


def drawn_lash(side):
    im = Image.new("RGBA", (240, 84))
    d = ImageDraw.Draw(im)
    points = [(x, round(17+36*(1-((x-120)/110)**2))) for x in range(10, 231)]
    ink = (62, 32, 70, 255)
    d.line(points, ink, width=15, joint="curve")
    for x in (19, 44):
        u, v = points[x]
        d.polygon([(u-5, v+4), (u-26, v-25), (u+17, v+7)], ink)
    return im if side == 0 else im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)


def make_blink(image, eyes, donor):
    (lx, ly), (rx, ry) = eyes
    gap = math.dist(*eyes)
    tilt = math.atan2(ry-ly, rx-lx)
    co, si = math.cos(tilt), math.sin(tilt)
    x0, y0 = max(0, int(lx-.74*gap)), max(0, int(min(ly, ry)-.76*gap))
    x1 = min(image.width, math.ceil(rx+.74*gap))
    y1 = min(image.height, math.ceil(max(ly, ry)+.61*gap))
    a = np.asarray(image.crop((x0, y0, x1, y1)), np.float32)
    r, g, b, alpha = a.transpose(2, 0, 1)
    yy, xx = np.indices(r.shape)
    socket = np.zeros_like(r, bool)
    for i, (x, y) in enumerate(eyes):
        dx, dy = xx+x0-x, yy+y0-y
        u = (dx*co+dy*si)/gap - (2*i-1)*.035
        v = (dy*co-dx*si)/gap + .094
        socket |= (u/.445)**2 + (v/.39)**2 <= 1
    hair = (b > r+7) & (b > g+15) & (b > 94)
    bangs = nd.binary_propagation(hair & ~socket, EIGHT, mask=hair)
    hole = socket & ~bangs & (alpha > 167)
    skin = skin_mask(a) & ~hole
    if not skin.any():
        skin = (alpha > 180) & (r > g) & ~hole & ~bangs
    fill = laplace(a[..., :3], hole, skin)
    soft = nd.gaussian_filter(hole.astype(np.float32), .78) * ~bangs
    out = Image.fromarray(np.dstack((fill, soft*alpha)).clip(0, 255).astype("uint8"))
    for i, (x, y) in enumerate(eyes):
        lash = donor[i] or drawn_lash(i)
        k = gap*.575/lash.width
        lash = lash.resize((max(1, round(lash.width*k)), max(1, round(lash.height*k))),
                           Image.Resampling.LANCZOS)
        lash = lash.rotate(-math.degrees(tilt), Image.Resampling.BICUBIC, expand=True)
        out.alpha_composite(lash, (round(x-x0-lash.width/2-si*.042*gap),
                                   round(y-y0-lash.height/2+co*.042*gap)))
    out.putalpha(Image.fromarray(np.where(bangs | (alpha < 130), 0, np.asarray(out)[..., 3]).astype("uint8")))
    return out, [x0, y0, out.width, out.height]


def tail_candidate(a, info):
    """Prefer isolated pastel fur with both blue highlights and a pink tip."""
    h, w = a.shape[:2]
    r, g, b, alpha = a.transpose(2, 0, 1)
    yy, xx = np.indices((h, w))
    mx = np.mean(info["eyes"], axis=0)[0]
    gap = math.dist(*info["eyes"])
    band = (yy > h*.48) & (yy < h*.96) & (abs(xx-mx) > .51*gap)
    fur = band & (alpha > 155) & (b > r+22) & (b > g+24) & (b > 165) & (g > 80)
    labels, _ = nd.label(nd.binary_opening(fur, iterations=2), EIGHT)
    outside = nd.maximum_filter(alpha < 45, size=13)
    best, score = None, 0
    for n, region in enumerate(nd.find_objects(labels), 1):
        mask = labels[region] == n
        area = int(mask.sum())
        if area < .0016*h*h or area > .09*h*h or min(mask.shape) < 14:
            continue
        blue = ((g[region]+9 > r[region]) & (b[region] > 179) & mask).sum()/area
        pink = ((r[region] > g[region]+31) & (r[region] > 154) & (b[region] > 203) & mask).sum()/area
        exposed = (outside[region] & mask).sum()/math.sqrt(area)
        if min(blue, pink) < .025 or exposed < 1.25 or g[region][mask].mean() < 108:
            continue
        # Reject ribbons merging into the upper hair and material close to the soles.
        sy, sx = region
        if sy.start <= .48*h+2 or sy.stop >= .96*h-2:
            continue
        value = min(blue, pink)*area*exposed*(sy.start/h)**2
        if value > score:
            best, score = n, value
    return None if best is None else labels == best


def split_tail(image, info, manual):
    a = np.asarray(image, np.float32)
    solid = a[..., 3] > 72
    if manual.get("noTail") or ("tail" in manual and not manual["tail"]):
        return None
    seeds = manual.get("tailSeeds") or manual.get("tail", [])[1:]
    y, x = np.indices(solid.shape)
    if seeds:
        core = np.zeros_like(solid)
        for px, py in seeds:
            core |= (x-px)**2 + (y-py)**2 < 36
        core &= solid
        reach = max(40, int(.9*math.dist(*info["eyes"])))
    else:
        core = tail_candidate(a, info)
        reach = 11
    if core is None or not core.any():
        return None
    other = ~nd.binary_dilation(core, EIGHT, iterations=reach)
    other |= skin_mask(a)
    other |= (a[..., :3].min(2) > 145) & (np.ptp(a[..., :3], axis=2) < 48) & solid
    for px, py in manual.get("notTail", []):
        other |= (x-px)**2 + (y-py)**2 < 49
    labels = np.zeros(solid.shape, np.int32)
    labels[nd.binary_erosion(core) & solid] = 1
    labels[solid & other] = 2
    if not np.any(labels == 1):
        return None
    # Marker floods meet on maximum darkness. Transparent pixels are barriers.
    cost = (255 - a[..., :3] @ [.299, .587, .114]).clip(0, 254).astype(np.uint8)
    cost[~solid] = 255
    flooded = nd.watershed_ift(cost, labels, structure=CROSS)
    mask = (flooded == 1) & solid
    groups, _ = nd.label(mask, EIGHT)
    if not groups.max():
        return None
    mask = groups == (np.bincount(groups[core])[1:].argmax()+1)
    if not seeds and not .75*core.sum() < mask.sum() < 1.9*core.sum():
        return None
    # Reattach disconnected contour fragments on the outside of the fur.
    body_core = nd.binary_erosion(solid & ~mask, EIGHT, iterations=3)
    body = nd.binary_propagation(body_core, EIGHT, mask=solid & ~mask)
    fringe = solid & ~nd.binary_dilation(body_core, EIGHT, iterations=5)
    mask |= (fringe | (solid & ~body)) & nd.binary_dilation(mask, EIGHT, iterations=5)
    # Keep the translucent edge with the same layer as its nearest opaque pixel.
    near = nd.distance_transform_edt(~solid, return_distances=False, return_indices=True)
    mask = mask[tuple(near)] & (a[..., 3] > 0)
    join = mask & nd.binary_dilation(body & ~mask, EIGHT) & nd.binary_dilation(body_core, EIGHT, iterations=5)
    if not join.any() and not manual.get("tail"):
        return None
    if manual.get("tail"):
        points = manual["tail"]
    else:
        ry, rx = nd.center_of_mass(join)
        root_index = np.argmin(np.where(join, (y-ry)**2+(x-rx)**2, np.inf))
        ry, rx = np.unravel_index(root_index, mask.shape)
        # Distance through the silhouette follows curls that double back on themselves.
        # Restrict the geodesic walk to the small local patch.
        bx, by, ex, ey = bounds(mask)
        local = mask[by:ey, bx:ex]
        walked = np.full(local.shape, -1, np.int32)
        front = np.zeros_like(local)
        front[ry-by, rx-bx] = True
        length = 0
        while front.any():
            walked[front] = length
            front = nd.binary_dilation(front, EIGHT) & local & (walked < 0)
            length += 1
        if length < 36 or join.sum() > 1.15*length:
            return None
        depth = nd.distance_transform_edt(local)
        my, mx = np.unravel_index(np.argmax(depth - abs(walked-length*.5)*.75), local.shape)
        ty, tx = np.unravel_index(walked.argmax(), local.shape)
        points = [[int(px), int(py)] for px, py in ((rx, ry), (mx+bx, my+by), (tx+bx, ty+by))]
    x0, y0, x1, y1 = bounds(mask, 3)
    rect = [x0, y0, x1-x0, y1-y0]
    patch = a[y0:y1, x0:x1]
    cut = mask[y0:y1, x0:x1]
    body = ~cut & (patch[..., 3] > 130)
    seam = nd.binary_dilation(join[y0:y1, x0:x1], EIGHT, iterations=2) & cut
    under = laplace(patch[..., :3], seam, body, 45)
    tail = patch.copy()
    tail[~cut] = 0
    info.update(tail=points, tailRect=rect, noTail=False)
    return {"tail": Image.fromarray(tail.astype("uint8")),
            "cut": Image.fromarray(np.dstack([cut]*4).astype("uint8")*255),
            "under": Image.fromarray(np.dstack((under, seam*255)).astype("uint8"))}


def audit(rig, out, path):
    tile_w, tile_h = 610, 650
    cols = min(3, len(rig))
    page = Image.new("RGB", (tile_w*cols, tile_h*math.ceil(len(rig)/cols)), "#121525")
    font = ImageFont.load_default(size=16)
    small = ImageFont.load_default(size=13)
    for index, (name, entry) in enumerate(rig.items()):
        tile = Image.new("RGB", (tile_w, tile_h), "#17192a")
        d = ImageDraw.Draw(tile)
        for y in range(48, tile_h-24, 16):
            for x in range(200, 400, 16):
                d.rectangle((x, y, x+15, y+15), "#454861" if (x//16+y//16)%2 else "#33364b")
        im = Image.open(out/f"{name}.webp").convert("RGBA")
        scale = min(384/im.width, 555/HEIGHT)
        view = im.resize(tuple(round(i*scale) for i in im.size), Image.Resampling.LANCZOS)
        dx, dy = (405-view.width)//2, 55
        tile.paste(view, (dx, dy), view)
        d.text((16, 14), f"{name}   /   {im.width} x {im.height}   /   eyes: {entry['eyeSource']}", "#ffffff", font)
        def point(p):
            return round(dx+p[0]*scale), round(dy+p[1]*scale)
        for p, color in zip([*entry["eyes"], entry["ahoge"], entry["earL"], entry["earR"]],
                            ("#ff6199", "#ffcf5e", "#8affe6", "#94d9ff", "#94d9ff")):
            x, y = point(p)
            d.ellipse((x-5, y-5, x+5, y+5), outline=color, width=2)
        for key in ("neckY", "waistY"):
            y = round(dy+entry[key]*scale)
            d.line((8, y, 33, y), "#8ea7d2", 1)
            d.text((8, y-17), key, "#c6d1ea", small)
        if entry["blink"]:
            x, y, w, h = entry["blink"]
            blink = Image.open(out/"blink"/f"{name}.webp").convert("RGBA")
            closed = im.crop((x, y, x+w, y+h))
            closed.alpha_composite(blink)
            zoom = closed.resize((178, round(h*178/w)))
            tile.paste(zoom, (422, 82), zoom)
            d.text((422, 55), "BLINK", "#b2b9e5", small)
        if entry["tailRect"]:
            pts = list(map(point, entry["tail"]))
            d.line(pts, "#58ffce", 2)
            for x, y in pts:
                d.ellipse((x-4, y-4, x+4, y+4), fill="#58ffce")
            tail = Image.open(out/"tail"/f"{name}.webp").convert("RGBA")
            x, y, w, h = entry["tailRect"]
            cut = Image.open(out/"cut"/f"{name}.webp").convert("RGBA")
            patch = im.crop((x-18, y-18, x+w+18, y+h+18))
            patch.paste((0, 0, 0, 0), (18, 18, w+18, h+18), cut.getchannel("A"))
            with Image.open(out/"under"/f"{name}.webp") as under:
                patch.alpha_composite(under.convert("RGBA"), (18, 18))
            for title, sample, top in (("TAIL", tail, 246), ("BODY AT SEAM", patch, 442)):
                d.text((422, top), title, "#b2b9e5", small)
                sample.thumbnail((175, 165))
                tile.paste(sample, (422, top+22), sample)
        page.paste(tile, (index%cols*tile_w, index//cols*tile_h))
    path.parent.mkdir(parents=True, exist_ok=True)
    page.save(path)


def build(src, out, only, audit_path):
    manifest = ROOT / "skins/gemini-chibi/skin.json"
    poses = set(json.loads(manifest.read_text(encoding="utf-8-sig"))["poses"])
    inputs = {p.stem: p for p in sorted(src.glob("*.png")) if p.stem in poses}
    if not inputs:
        raise ValueError(f"No PNGs in {src}")
    selected = {p.strip() for p in only.split(",")} if only else poses
    if selected - inputs.keys():
        raise ValueError(f"Missing poses: {sorted(selected-inputs.keys())}")
    config = Path(__file__).with_name("gemini_landmarks.json")
    manual = json.loads(config.read_text(encoding="utf-8-sig")) if config.exists() else {}
    manual = manual.get("poses", manual)
    rig_path = out/"rig.json"
    rig = json.loads(rig_path.read_text("utf8")) if only and rig_path.exists() else {}
    rig = {name: entry for name, entry in rig.items() if name in poses}
    donor = [None, None]
    for name in DONORS:
        if name in inputs:
            image = normalize(inputs[name])
            entry = landmarks(image, name, manual.get(name, {}))
            pieces = donor_lashes(image, entry["eyes"])
            donor = [old or new for old, new in zip(donor, pieces)]
            if all(donor):
                break
    print("Lashes:", ", ".join("donor" if x else "drawn" for x in donor))
    for name, path in inputs.items():
        if name not in selected:
            continue
        overrides = manual.get(name, {})
        image = normalize(path, overrides.get("targetHeight"))
        entry = landmarks(image, name, overrides)
        layers = {"": image}
        if not entry["noBlink"]:
            layers["blink"], entry["blink"] = make_blink(image, entry["eyes"], donor)
        layers.update(split_tail(image, entry, overrides) or {})
        for layer, bitmap in layers.items():
            target = out/layer/f"{name}.webp"
            target.parent.mkdir(parents=True, exist_ok=True)
            bitmap.save(target, lossless=True, quality=92, exact=True)
        rig[name] = entry
        print(name, entry["size"], entry["eyeSource"], entry["eyes"], "tail", entry["tail"])
    audit(rig, out, audit_path)
    rig_path.write_text(json.dumps(rig, indent=2, ensure_ascii=False)+"\n", encoding="utf8")
    print(f"{len(rig)} poses -> {rig_path} | {audit_path}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--only", help="Comma-separated names without extensions")
    parser.add_argument("--audit", type=Path, default=ROOT/"out/stage1_rig_audit.png")
    args = parser.parse_args()
    try:
        build(args.input_dir, args.out_dir, args.only, args.audit)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
