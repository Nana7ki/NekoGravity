"""Generate compressed, opaque green M1 sources and run the real Flow importer."""
from __future__ import annotations

import math

import av
import numpy as np
from PIL import Image, ImageDraw

if __package__:
    from . import import_flow_webm as pipeline
else:
    import import_flow_webm as pipeline

PERIOD = {"idle": 48, "walk": 32, "drag": 36}
SIZE = (384, 576)
INK = "#31204f"
VIOLET = "#8860de"
GOLD = "#ffd678"
WHITE = "#fffcff"
SKIN = "#ffe1d5"
GUIDE = dict(refHeight=384, points={
    "skullTop": [192, 108], "chin": [192, 283], "neck": [192, 292],
    "pelvis": [192, 369], "grip": [192, 121], "mouth": [199, 252],
    "seat": [192, 390], "eyeL": [152, 219], "eyeR": [232, 219],
})


def gait(side, phase):
    """One constant-speed rearward stance and a lifted return per shoe."""
    t = (phase + .5*side) % 1
    if t < .5:
        return 38-152*t, 0
    return -38*math.cos(math.tau*(t-.5)), 30*math.sin(math.tau*(t-.5))


def render(action, index):
    phase = index % PERIOD[action] / PERIOD[action]
    t = phase*math.tau
    walk, drag = action == "walk", action == "drag"
    bob = 0 if drag else round(-5*math.sin(t)**2 if walk else -3*math.sin(t))
    sway = round(6*math.sin(t)) if drag else 0
    scale = 3
    im = Image.new("RGB", tuple(v*scale for v in SIZE), "#00ff00")
    d = ImageDraw.Draw(im)

    def xy(*v):
        return tuple(round(k*scale) for k in v)

    def oval(x, y, w, h, fill, edge=INK, width=2):
        d.ellipse(xy(x-w, y-h, x+w, y+h), fill, edge, width=round(width*scale))

    def line(points, color, width):
        d.line([xy(*p) for p in points], color, round(width*scale), joint="curve")

    def polygon(points, color, edge=INK):
        d.polygon([xy(*p) for p in points], color, edge, width=2*scale)

    def star(x, y, radius, color):
        polygon([(x+math.sin(i*math.pi/5)*radius*(.5 if i%2 else 1),
                  y-math.cos(i*math.pi/5)*radius*(.5 if i%2 else 1)) for i in range(10)], color)

    # A flexible tail follows a cubic path, independent of the legs and trunk.
    tail = []
    for u in np.linspace(0, 1, 56):
        tail.append((169+sway-112*math.sin(2.2*u)+16*u*math.cos(t),
                     367+bob+51*math.sin(4*u)-u*u*(33+37*math.sin(t))))
    for color, width in [(INK, 27), (VIOLET, 22), ("#c893fc", 6)]:
        line(tail, color, width)
    oval(*tail[-1], 13, 15, "#d9abfa")
    for side in (0, 1):
        sign = side*2-1
        x0, y0 = 192+sign*24+sway, 373+bob
        offset, lift = 0, 0
        if walk:
            offset, lift = gait(side, phase)
        elif drag:
            offset, lift = sign*(21+19*math.sin(t)), 22+16*sign*math.cos(t)
        foot_x, foot_y = x0+offset, 491-lift
        knee = ((x0+foot_x)/2+lift*.65, y0+47-lift*.27)
        limb = [(x0, y0), knee, (foot_x, foot_y-22)]
        line(limb, INK, 32)
        line(limb, SKIN, 27)
        line([knee, (foot_x, foot_y-22)], WHITE, 24)
        oval(*knee, 17, 8, WHITE, "#8369aa", 1.4)
        oval(foot_x+5, foot_y-14, 23, 15, "#504585" if side else "#9c50a6")
        oval(foot_x+8, foot_y-15, 7, 3, WHITE, None)
        line([(foot_x-10, foot_y-6), (foot_x+19, foot_y-6)], GOLD, 2)
    for sign in (-1, 1):
        dx = sign*(17*math.cos(t) if walk else 6*math.sin(t))
        arm = [(192+sign*41, 305+bob), (192+sign*63+dx, 341+bob),
               (192+sign*(56 if drag else 77)+dx, (297 if drag else 372)+bob)]
        line(arm, INK, 31)
        line(arm, VIOLET, 26)
        oval(*arm[-1], 13, 14, SKIN)
    polygon([(147, 287+bob), (237, 287+bob), (260+sway, 395+bob),
             (123+sway, 395+bob)], "#574698")
    line([(135+sway, 384+bob), (248+sway, 384+bob)], WHITE, 6)
    line([(144+sway, 362+bob), (240+sway, 362+bob)], GOLD, 3)
    star(192+sway, 368+bob, 13, GOLD)
    star(192, 309+bob, 16, WHITE)
    for sign in (-1, 1):
        polygon([(192+sign*36, 133+bob), (192+sign*81, 77+bob),
                 (192+sign*97, 178+bob)], VIOLET)
        polygon([(192+sign*55, 132+bob), (192+sign*78, 94+bob),
                 (192+sign*85, 154+bob)], "#f2abc8")
    oval(192, 197+bob, 104, 89, VIOLET)
    oval(192, 215+bob, 86, 68, SKIN)
    for sign in (-1, 1):
        oval(192+sign*93, 229+bob, 18, 70, "#996df1")
        x = 192+sign*40
        oval(x, 219+bob, 21, 25, WHITE)
        oval(x+5, 220+bob, 14, 21, GOLD if sign > 0 else "#ed658f")
        oval(x+7, 222+bob, 7, 15, INK)
        oval(x+3, 211+bob, 5, 6, WHITE, None)
        oval(x, 248+bob, 11, 4, "#ffaeb3", None)
    polygon([(120, 167+bob), (161, 126+bob), (239, 130+bob), (277, 183+bob),
             (216, 164+bob), (207, 194+bob), (170, 166+bob), (147, 186+bob)], VIOLET)
    oval(199, 252+bob, 8, 4+math.sin(t), "#bd5173")
    star(269, 153+bob, 21, GOLD)
    line([(186, 120+bob), (170, 102+bob), (184, 89+bob), (199, 95+bob)], "#5532af", 2.4)
    line([(94, 196+bob), (66, 223+bob), (61, 262+bob)], "#8753cb", 2)
    # Intentionally disconnected ornament, with thin contrasting trim.
    star(327+4*math.sin(t), 254+6*math.cos(t), 14, GOLD)
    return im.resize(SIZE, Image.Resampling.LANCZOS)


def make_mp4(path, action, *, count=None, transform=None):
    with av.open(str(path), "w", format="mp4") as out:
        stream = out.add_stream("libx264", rate=pipeline.FPS)
        cc = stream.codec_context
        cc.width, cc.height = SIZE
        cc.time_base, cc.pix_fmt = pipeline.TB, "yuv420p"
        cc.options = {"crf": "15", "preset": "fast"}
        for i in range(count or PERIOD[action]+16):
            im = render(action, i)
            if transform:
                im = transform(i, im)
            frame = av.VideoFrame.from_ndarray(np.asarray(im), format="rgb24")
            frame.pts, frame.time_base = i, pipeline.TB
            out.mux(stream.encode(frame))
        out.mux(stream.encode(None))


def make_all(out=pipeline.FIXTURES):
    inputs = out / "sources"
    inputs.mkdir(parents=True, exist_ok=True)
    for action in PERIOD:
        path = inputs / f"{action}.mp4"
        make_mp4(path, action)
        clip = pipeline.import_clip(path, action, out, guide=GUIDE)
        print(action, clip, flush=True)


if __name__ == "__main__":
    make_all()
