"""Offline M4 production from the original M3 plates and their QA calibration.

    python -B -X utf8 tools/rebuild_m4_hd_pack.py [--stage-only | --probe | --verify]

Requires the importer dependencies and OpenCV (tested with opencv-python-headless
4.12.0.88). For an isolated install, use pip --target out/m4_qa/packages.
The full build uses about 4 GiB of temporary memory-mapped RGBA on disk.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import shutil
import sys

import av
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage as nd

if __package__:
    from . import import_flow_webm as v
else:
    import import_flow_webm as v

ROOT = v.ROOT
OUT = ROOT / 'out'
PACK = ROOT / 'skins/gemini-chibi/art_webm'
OLD = OUT / 'm4_backup_512'
QA = OUT / 'm4_qa'
STAGE = QA / 'stage'
MATCH = QA / 'source_matches.json'


def load(p):
    return json.loads(p.read_text(encoding='utf-8-sig'))


def save(p, data):
    p.write_text(json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + '\n', encoding='utf8')


def digest(p):
    return sha256(p.read_bytes()).hexdigest()


def backup():
    if not OLD.exists():
        v.require(load(PACK/'manifest.json')['canvas']['width'] == 512, 'need the original pack')
        shutil.copytree(PACK, OLD)
    m = load(OLD/'manifest.json')
    v.require(m['canvas']['width'] == 512 and len(m['clips']) == 16, 'bad M3 backup')
    if load(PACK/'manifest.json')['canvas']['width'] == 512:
        for p in PACK.rglob('*'):
            if p.is_file():
                v.require(digest(p) == digest(OLD/p.relative_to(PACK)), f'backup mismatch {p}')
    QA.mkdir(exist_ok=True)
    return m


def decoded(path):
    with av.open(str(path)) as src:
        dec = av.CodecContext.create('libvpx-vp9', 'r')
        for packet in src.demux(video=0):
            for frame in dec.decode(packet):
                yield frame.to_ndarray(format='rgba')


def signature(a):
    # Raw moments provide registration independent of framing and translation.
    m = (a[..., 3] >= 128).astype('f')
    area = m.sum()
    x, y = [float(m.sum(axis) @ np.arange(m.shape[1-axis]) / area) for axis in [0, 1]]
    return np.array([x+.5, y+.5, math.sqrt(area)])


def register(src, dst):
    x, y, size = signature(src)
    u, w, ref = signature(dst)
    scale = ref/size
    return scale, u-x*scale, w-y*scale


def fingerprint(a):
    return np.asarray(Image.fromarray(a).convert('RGBa').resize((128,192), Image.Resampling.BOX), 'f')


def candidate_score(p, samples, start, meta):
    scores, transforms = [], []
    with av.open(str(p)) as src:
        stream = src.streams.video[0]
        v.require(stream.average_rate == 24, 'source rate changed')
        for n, f in enumerate(src.decode(stream)):
            i = n - start
            if i not in samples:
                continue
            rgb = f.to_ndarray(format='rgb24')
            r, g, b = rgb.transpose(2, 0, 1)
            excess = g.astype('f') - np.maximum(r, b)
            rough = np.dstack([rgb, np.clip((175-excess)*1.65,0,255).astype('uint8')])
            if meta:
                s = meta['scale']
                dx, dy = (meta['frameTranslations'][n] if 'frameTranslations' in meta
                          else meta['translation'])
            else:
                s, dx, dy = register(rough, samples[i])
            transforms.append([s,dx,dy])
            im = Image.fromarray(rough).convert('RGBa').transform((512,768), Image.Transform.AFFINE,
                (1/s,0,-dx/s,0,1/s,-dy/s), Image.Resampling.BILINEAR)
            error = np.abs(np.asarray(im.resize((128,192), Image.Resampling.BOX))-fingerprint(samples[i]))
            scores.append(float(error.mean()))
            if i == max(samples):
                break
        v.require(len(scores) == len(samples), f'too short: {p}')
    return dict(path=p.relative_to(ROOT).as_posix(), meanMAE=float(np.mean(scores)),
                sampleMAE=scores, registration=transforms)


def fit_r3(path, samples):
    from scipy.optimize import least_squares
    fits = []
    for i, rgb in enumerate(v.resample(path)):
        if i not in samples:
            continue
        a = v.key_green(rgb)
        b = samples[i]
        y,x = np.nonzero((b[...,3] > 30) & (b[...,3] < 222))

        def residual(p):
            s,dx,dy = p
            coords = [(y+.5-dy)/s-.5, (x+.5-dx)/s-.5]
            return nd.map_coordinates(a[...,3],coords,order=1,output='f').astype(float)-b[y,x,3]

        fits.append(least_squares(residual,register(a,b),diff_step=1e-5).x.tolist())
    inverse = [6/7,-368/7,-159]
    v.require(np.all(np.abs(np.asarray(fits)-inverse) < [.0001,.045,.09]), 'R3 registration changed')
    return dict(scale=inverse[0], translation=inverse[1:], fits=fits)


def probe(m):
    sources = sorted([*(OUT/'m3_batch/sources').glob('*.mp4'),
                      *(OUT/'flow_pack_m3/polish').rglob('*.mp4'), *(OUT/'flow_pack').rglob('*.mp4')])
    results = {}
    with ThreadPoolExecutor(3) as pool:
        for name, entry in m['clips'].items():
            n = entry['frames']
            samples = {i:a for i,a in enumerate(decoded(OLD/entry['file']))
                       if i in (0,n//4,n//2,3*n//4,n-1)}
            p = OLD/f'qa/{name}_qa.json'
            meta = load(p) if p.exists() else {}
            start = meta.get('start',0)
            v.require(meta.get('end', n)-start == n and len(samples)==5, 'bad interval')
            jobs = [pool.submit(candidate_score,p,samples,start,meta) for p in sources
                    if p.stem.startswith(name+'_') or p.stem == name]
            ranked = sorted([job.result() for job in jobs], key=lambda x:x['meanMAE'])
            best = ranked[0]
            v.require(best['meanMAE'] < 1.5 and ranked[1]['meanMAE'] > 2*best['meanMAE'],
                      f'ambiguous source: {name}')
            if not meta:
                # R3 used 1.75x 1080 plates offset (92,280) and a one-row
                # shoe correction. Verify the inverse via full-resolution alpha.
                meta = fit_r3(ROOT/best['path'], samples)
            print(name, Path(best['path']).name, round(best['meanMAE'],3), flush=True)
            results[name] = dict(source=best['path'], sha256=digest(ROOT/best['path']),
                                 interval=[start,start+n], anchor=entry['anchor'], samples=list(samples),
                                 scale=meta.get('scale'), scaleFactor=meta.get('scaleFactor',1),
                                 translation=meta.get('translation'), seat=entry.get('seat'),
                                 stabilized=meta.get('stabilizeGrip',False), candidates=ranked,
                                 calibrationFits=meta.get('fits'))
    save(MATCH, results)
    return results


HD = v.HD640
REF = 710
K = REF / 512
CANVAS = dict(width=640, height=960, feetY=916, cx=320, refHeight=REF)
CACHE = QA/'rgba'
TRANSITIONS = dict(work_enter=('idle','working'), work_exit=('working','idle'),
                   sit_enter=('idle','sit_ledge'), sit_exit=('sit_ledge','idle'))


# Crown-to-chin landmarks measured on the uncorrected HD frame-zero proofs.
# Excludes ears and the curl. Seated artwork is about 11% larger, despite
# the standing guides sharing a reference length. Scale about the seat.
HEADS = {
    'idle': ((320,206),(335,366)), 'walk': ((305,221),(316,378)),
    'drag': ((328,130),(344,287)), 'annoyed': ((292,207),(305,363)),
    'working': ((320,207),(335,367)), 'eating': ((320,209),(335,368)),
    'sleeping': ((263,502),(279,664)), 'petting': ((319,209),(335,367)),
    'sit_ledge': ((295,131),(303,309)), 'happy': ((294,188),(312,349)),
    'spit_proud': ((306,208),(322,370)), 'curious_peek': ((293,210),(308,368)),
    'dizzy': ((319,207),(334,365)), 'feed_open': ((316,207),(331,367)),
    'sleep_enter': ((320,201),(336,359)), 'sleep_wake': ((261,503),(278,663)),
}
SEAT_FACTOR = math.dist(*HEADS['idle'])/math.dist(*HEADS['sit_ledge'])
SEAT_PIVOT = np.array([320.,550.])


def about_seat(p):
    return SEAT_PIVOT + SEAT_FACTOR*(np.asarray(p)-SEAT_PIVOT)


def layout(entry):
    # Fit the entire calibrated envelope with one translation. Retain the
    # pivot exactly for drag and ledge, including asymmetric poses.
    x,y,w,h = entry['bodyBox']
    k = K
    if entry['anchor'] in ('grip','seat'):
        k = min(K, 297/max(256-x, x+w-256))
    dx = np.clip(320, 23+(256-x)*k, 617-(x+w-256)*k)
    dy = 917-717*k
    if entry['anchor'] == 'grip':
        dy = 145-entry['grip'][1]*k
    offset = np.array([dx-256*k,dy])
    if entry['anchor']=='seat':
        offset = about_seat(offset)
        k *= SEAT_FACTOR
    return k,offset


def petting_range():
    samples = np.stack([fingerprint(a) for a in decoded(OLD/'petting.webm')])/255
    def jump(i,j):
        return float(abs(samples[i]-samples[j-1]).sum()/(4*samples[i,:,:,3].sum()))
    full = jump(0,len(samples))
    best,i,j = min((jump(i,j),i,j) for i in range(len(samples))
                   for j in range(i+72,min(len(samples),i+110)+1))
    # A lower seam cost is necessary but not sufficient: check velocity too.
    chosen = (0,len(samples))
    if best <= full:
        try:
            if v.find_loop(samples[i:j+1]*255,min_frames=j-i) == (0,j-i):
                chosen = i,j
        except ValueError:  # discontinuous phase; retain the established loop
            pass
    return chosen, dict(originalJump=full, bestShortJump=best, bestInterval=[i,j], selected=chosen)


def ground(a):
    return v.bounds(a[...,3] >= 128)[3]-1


def render_base(name, entry, match):
    path = ROOT/match['source']
    v.require(digest(path)==match['sha256'], 'plate changed after probe')
    start, end = match['interval']
    diag = dict(source=match['source'], sha256=match['sha256'])
    if name == 'petting':
        (start,end),diag['seam'] = petting_range()
    k,offset = layout(entry)
    tr = dict(scale=k*match['scale'], translation=k*np.array(match['translation'])+offset)
    if match['stabilized']:
        original = load(OLD/f'qa/{name}_qa.json')
        tr['frameTranslations'] = k*np.asarray(original['frameTranslations'])+offset
    diag.update(scale=tr['scale'], ratioToM3=k, sourceInterval=[start,end],
                translation=tr['translation'].tolist())
    cache = CACHE/f'{name}.npy'
    frames = np.lib.format.open_memmap(cache,mode='w+',dtype='uint8',shape=(end-start,960,640,4))
    previous = None
    rows = []
    for i, rgb in enumerate(v.resample(path)):
        if i >= end:
            break
        if i < start:
            continue
        previous = v.estimate_green(rgb,previous)
        rgba = v.key_green_hd(rgb,previous)
        if entry['anchor']=='grip':
            rgba = v.clear_top_border_prop(rgba)
        box = v.safe_box(rgba[...,3],2)
        a = v.place(Image.fromarray(rgba).crop(box),box,tr,index=i,**HD)
        frames[i-start] = a
        rows.append(ground(a))
    v.require(len(rows)==len(frames),f'truncated plate {name}')
    if name in v.ONCE:
        frames = v.trim_tail(frames)
    diag.update(trimmed=end-start-len(frames),frames=len(frames),fps=24)
    # Keep real airborne phases. Correct the support plane once and cap
    # below-ground penetrations, including R3's sinking mid-squat.
    shifts = np.zeros(len(frames),int)
    if entry['anchor']=='feet':
        support = round(np.percentile(rows[:len(frames)],90))
        shifts = 916-np.maximum(support,rows[:len(frames)])
        diag['groundShiftPx'] = shifts.tolist()
        offset[1] += np.median(shifts)
    for j,a in enumerate(frames):
        if shifts[j]:
            v.require(abs(shifts[j]) < 40, 'unexpected shoe travel')
            a = np.roll(a,shifts[j],axis=0)
        v.safe_box(a[...,3],20)
        frames[j] = v.bleed_edges(a)
    frames.flush()
    diag.update(points={p:np.rint(k*np.asarray(entry[p])+offset).astype(int).tolist()
                        for p in ('grip','seat','mouth') if p in entry},
                stridePx=round(entry['stridePx']*k,2), anchor=entry['anchor'])
    save(CACHE/f'{name}.json',diag)
    return diag


def raw(name):
    n = load(CACHE/f'{name}.json')['frames']
    return np.load(CACHE/f'{name}.npy',mmap_mode='r')[:n]


def finish_edges(a):
    """Use the local opaque pigment to remove dark pinholes in the matte."""
    import cv2
    alpha = a[...,3]
    # Median coverage is robust against isolated 4:2:0 ringing. Limit the
    # correction so subpixel highlights and hairlines survive.
    median = cv2.medianBlur(alpha,3)
    change = np.clip(median.astype('i2')-alpha,-45,45)
    coverage = np.where((alpha>5)&(alpha<250),alpha+change*.82,alpha)
    fixed = a.copy()
    fixed[...,3] = np.rint(coverage).astype('uint8')
    # Normalised convolution on solid donors ignores the invisible RGB.
    pigment = a.astype('f')
    opacity = np.clip((pigment[...,3]-195)/60,0,1)
    pigment[...,3] = 255
    pigment *= opacity[...,None]
    low = cv2.resize(pigment,None,fx=.5,fy=.5,interpolation=cv2.INTER_AREA)
    prior = cv2.resize(cv2.GaussianBlur(low,(11,11),2.0), (a.shape[1],a.shape[0]))
    y,x = np.nonzero((alpha>0)&(alpha<255)&(prior[...,3]>8))
    original = a[y,x,:3].astype('f')
    q = prior[y,x,:3]*255/prior[y,x,3:]
    strength = np.clip((q-original).mean(1)/28,0,1)
    blend = strength*np.clip((255-alpha[y,x].astype('f'))/24,0,1)
    rgb = original+(q-original)*blend[:,None]
    # Keep small saturated features clean even when borrowing neighbouring colour.
    rgb[:,1] = np.minimum(rgb[:,1],np.maximum(rgb[:,0],rgb[:,2])+3)
    fixed[y,x,:3] = np.clip(rgb,0,255)
    return fixed


def encode(name, crf):
    info = load(CACHE/f'{name}.json')
    target = STAGE/f'{name}.webm'
    frames = raw(name)
    fps = info['fps']
    v.encode_vp9(target,(finish_edges(a) for a in frames),fps=fps,crf=crf,cpu_used=2,**HD)
    rows = []
    meta = v.verify_vp9_alpha(target,expected=len(frames),fps=fps,**HD,
                              on_frame=lambda i,a:rows.append(ground(a)))
    if info['anchor']=='feet' and name not in TRANSITIONS:
        v.require(abs(np.percentile(rows,90)-916)<=2 and max(rows)<=918,f'{name} support: {rows}')
    info.update(meta,crf=crf,cpuUsed=2,lowestSolidRowRange=[min(rows),max(rows)],
                supportY=float(np.percentile(rows,90)),bytes=target.stat().st_size)
    save(STAGE/f'{name}.json',info)
    print(name, len(frames), info['bytes'], info['margin'], info['maxGreenRate'], flush=True)


def bases(m,matches,names,workers,crf,cache=False):
    CACHE.mkdir(exist_ok=True)
    STAGE.mkdir(exist_ok=True)
    def produce(name):
        if not cache:
            render_base(name,m['clips'][name],matches[name])
        encode(name,crf)
    errors = []
    with ThreadPoolExecutor(workers) as pool:
        jobs = {k:pool.submit(produce,k) for k in names}
        for k,job in jobs.items():
            if job.exception():
                print(k,repr(job.exception()),flush=True)
                errors.append(job.exception())
    if errors:
        raise ExceptionGroup('M4 stage failures',errors)


# Corresponding pose landmarks measured on the HD first frames at half scale.
# Tuples are (idle x,y, destination x,y). The fingers and crossed shoes need
# manual correspondences: optical flow alone attaches them to nearby hair.
WORK = [
    (150,100,150,100),(113,112,113,112),(195,92,195,92),
    (153,163,153,164),(178,153,178,154),(169,174,168,180),
    (134,196,124,216),(130,223,118,233),(165,200,165,200),
    (208,204,200,213),(238,207,179,229),(260,201,228,232),
    (96,209,96,209),(77,242,76,241),(243,266,237,275),
    (147,251,147,256),(156,296,156,296),(91,295,91,295),
    (65,322,65,322),(262,319,256,327),(165,335,165,335),
    (152,388,152,388),(157,439,157,439),(197,393,197,393),
]
SIT = [
    (154,93,146,54),(113,113,96,68),(194,89,189,54),
    (153,163,133,132),(178,153,164,124),(169,173,151,144),
    (160,185,148,156),(201,145,194,112),(122,159,100,120),
    (138,198,116,175),(165,203,148,176),(202,198,187,170),
    (133,226,98,214),(238,205,211,214),(268,230,239,217),
    (99,209,83,173),(82,243,67,207),(173,239,149,210),
    (121,272,96,246),(162,272,145,244),(220,265,199,239),
    (68,305,28,272),(112,299,77,279),(167,310,137,285),
    (214,306,183,280),(271,321,271,277),
    (146,339,110,300),(174,336,134,302),(146,386,82,349),
    (190,365,145,355),(158,434,74,405),(194,396,152,399),
    (158,457,74,428),(187,418,150,421),
]


def smooth(t):
    u = np.clip(t,0,1)
    return u*u*(3-2*u)


def transition_frames(idle, target, sit, entering, count):
    import cv2
    from scipy.interpolate import RBFInterpolator
    # Start with thin-plate splines, then compute small residual optical flows
    # relative to a shared mid-pose. Never accumulate resampling between frames.
    a,b = np.split(2*np.array(SIT if sit else WORK,dtype='f'),2,axis=1)
    if sit:
        b = about_seat(b).astype('f')
    grid = np.indices((960,640),dtype='f')[::-1].transpose(1,2,0).copy()
    y = grid[...,1]
    def maps(t):
        middle = (1-t)*a+t*b
        fit = RBFInterpolator(middle,b-a,smoothing=95)
        low = fit(grid[4::8,4::8].reshape(-1,2)).reshape(120,80,2)
        d = cv2.resize(low.astype('f'),(640,960),interpolation=cv2.INTER_CUBIC)
        return grid-t*d,grid+(1-t)*d

    def sample(im, coords, method=cv2.INTER_LINEAR):
        return cv2.remap(im,coords,None,method,borderMode=cv2.BORDER_REPLICATE)

    def grey(im,coords):
        luminance = cv2.cvtColor(im,cv2.COLOR_RGBA2GRAY).astype('f')
        return sample((255+(luminance-255)*im[...,3]/255).astype('uint8'),coords)

    def flow(x,z):
        dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
        d = cv2.GaussianBlur(dis.calc(x,z,None),(0,0),4)
        return d/np.maximum(1,np.linalg.norm(d,axis=2,keepdims=True)/16)

    def distance(im):
        alpha = im[...,3].astype('f')/255
        m = (alpha >= .5).astype('uint8')
        def edt(q):
            return cv2.distanceTransform(q,cv2.DIST_L2,5)
        return np.clip(edt(m)-edt(1-m)-m.astype('f')+alpha,-24,24)

    ma,mb = maps(.5)
    ga,gb = grey(idle,ma),grey(target,mb)
    correction = .5*(flow(ga,gb)-flow(gb,ga))
    da,db = distance(idle),distance(target)
    for i in range(count):
        u = i/(count-1)
        if i in (0,count-1):
            yield idle if (i==0)==entering else target
            continue
        progress = float(smooth((u-.105)/.79))
        t = progress if entering else 1-progress
        def pulse(start,end):
            return math.sin(math.pi*np.clip((u-start)/(end-start),0,1))**2
        # Anticipation, airborne tuck, then a damped landing. Both heels are
        # supported before push-off, with the squash pivot at the support row.
        squash = (.036 if sit else .014)*pulse(0,.31)+(.026 if sit else .009)*pulse(.64,1)
        stretch = (.015 if sit else .009)*pulse(.24,.67)
        sy = 1+stretch-squash
        sx = 1-.38*(stretch-squash)
        lift = (43 if entering else 37)*pulse(.17,.78) if sit else 0
        lean = (9 if sit else 14)*pulse(.08,.89)*(1 if entering else -.7)
        pivot = 916-((916-about_seat([0,856])[1])*t if sit else 0)
        coords = grid.copy()
        coords[...,1] = (y+lift-pivot)/sy+pivot
        coords[...,0] = (grid[...,0]-320-lean*(pivot-y)/720)/sx+320
        m0,m1 = maps(t)
        weight = 4*t*(1-t)
        c0 = sample(m0-t*weight*correction,coords)
        c1 = sample(m1+(1-t)*weight*correction,coords)
        left,right = (sample(im,c,cv2.INTER_CUBIC).astype('f')
                      for im,c in ((idle,c0),(target,c1)))
        # Distances enforce one contour. Shift texture transfer progressively
        # from torso to extremities and prefer ink on the occupied side.
        phase = np.clip((y-460)/450,-1,1)
        sweep = .025*phase+.018*(grid[...,0]-320)/320
        # Broad timing for aligned surfaces, fast occlusion for unrelated
        # details. The outgoing tail must never survive as a pale duplicate.
        delta = np.abs(left[...,:3]-right[...,:3]).mean(2)
        duration = .045+.285*np.exp(-np.square(delta/28))
        mix = smooth(.5+(t-.5-sweep)/duration)
        d0,d1 = sample(da,c0),sample(db,c1)
        # On topology changes (e.g. a tail travelling behind both legs)
        # interpolate only co-located silhouettes, with a clean occlusion
        # handover where a blend would leave a detached piece.
        span = .12+.40*np.exp(-np.square((d0-d1)/9))
        local_t = smooth(.5+(t-.5-sweep)/span)
        distance_mix = (1-local_t)*d0+local_t*d1
        contour = smooth(.5+distance_mix/2.2)
        native = (left[...,3]*(1-local_t)+right[...,3]*local_t)/255
        # Preserve fine endpoint ink without mixing non-coincident masks.
        alpha = np.where(local_t==0, left[...,3]/255,
                         np.where(local_t==1,right[...,3]/255,
                                  np.where(abs(d0-d1)<1.5,native,contour)))
        mix = np.where((local_t==0)&(d1<0),0,np.where((local_t==1)&(d0<0),1,mix))
        w0 = (1-mix)*(.04+left[...,3]/255)
        w1 = mix*(.04+right[...,3]/255)
        w = (w1/(w0+w1))[...,None]
        color = (1-w)*left[...,:3]+w*right[...,:3]
        out = np.dstack([color,255*alpha]).clip(0,255).round().astype('uint8')
        v.safe_box(out[...,3],20)
        yield v.bleed_edges(out)


def transitions(crf, names=TRANSITIONS):
    import cv2
    cv2.setNumThreads(1)
    for name in names:
        src,dst = TRANSITIONS[name]
        sit = name.startswith('sit')
        other = 'sit_ledge' if sit else 'working'
        n = 22 if sit else 20
        frames = np.lib.format.open_memmap(CACHE/f'{name}.npy',mode='w+',dtype='uint8',shape=(n,960,640,4))
        for j,frame in enumerate(transition_frames(raw('idle')[0],raw(other)[0],sit,src=='idle',n)):
            frames[j] = frame
        v.require(np.array_equal(frames[0],raw(src)[0]) and np.array_equal(frames[-1],raw(dst)[0]),
                  f'{name} endpoints changed')
        frames.flush()
        points = load(CACHE/f'{other}.json')['points']
        save(CACHE/f'{name}.json',dict(frames=n,fps=30,points=points,anchor='seat' if sit else 'feet',
                                     stridePx=0,source=[src,dst],losslessEndpointsMatch=True))
        encode(name,crf)


def white(a):
    im = Image.fromarray(a)
    bg = Image.new('RGB',im.size,'white')
    bg.paste(im,mask=im)
    return bg


def edge_counts(a):
    """Pixel-weighted, decoded measurements. Count dark ink separately from local outliers."""
    import cv2
    alpha = a[...,3]
    lum = cv2.cvtColor(a,cv2.COLOR_RGBA2GRAY)
    paper = 255-((255-lum).astype(np.uint16)*alpha+127)//255
    paper = paper.astype('uint8')
    edge = (alpha>16)&(alpha<240)
    y,x = np.nonzero(edge)
    dark = paper[y,x]<128
    spots = (cv2.medianBlur(paper,3)[y,x].astype('i2')-paper[y,x])>20
    color = a[y,x,:3]
    g = color[:,1].astype('i2')-np.maximum(color[:,0],color[:,2])
    # Top band follows the highest solid detail (a proxy when head is tilted).
    top = v.bounds(alpha>=128)[1]
    ahoge = y < top+round(.07*a.shape[0])
    green = g>12
    return np.array([len(x),dark.sum(),spots.sum(),green.sum(),ahoge.sum(),(green&ahoge).sum()],
                    dtype=np.int64)


def ratios(counts):
    n,d,spots,g,h,hg = map(int,counts)
    v.require(n and h,'no silhouette samples')
    return dict(edgePixels=n,whiteDarkRatio=d/n,darkOutlierRate=spots/n,edgeGreenRate=g/n,
                ahogeBandPixels=h,ahogeGreenRate=hg/h,counts=[n,d,spots,g,h,hg])


def quality(directory,name,entry):
    path = directory/entry['file']
    size = path.stat().st_size
    old = directory==OLD
    n = entry['frames']
    first = last = selected = None
    counts = np.zeros(6,dtype=np.int64)
    rows = []
    def capture(i,a):
        nonlocal first,last,selected
        counts[:] += edge_counts(a)
        rows.append(ground(a))
        if i==0:
            first = a
        if i==n//2:
            selected = a
        if i==n-1:
            last = a

    dims = dict(width=512,height=768,cx=256,feet_y=716) if old else HD
    verified = v.verify_vp9_alpha(path,expected=n,fps=entry['fps'],on_frame=capture,**dims)
    if not old:
        v.require(verified['bodyBox']==entry['bodyBox'] and entry['alphaVerified'],f'{name}: wrong geometry')
        v.require(entry['loop']==(name not in v.ONCE) and entry['fps']==(30 if name in TRANSITIONS else 24)
                  and entry['duration']==n/entry['fps'] and entry['cycleFrames']==n, f'{name}: timing')
        if entry['anchor']=='feet':
            v.require(abs(np.percentile(rows,90)-916)<=2 and max(rows)<=918, f'{name}: ground')
    verified.update(width=dims['width'],height=dims['height'],fps=entry['fps'],sha256=digest(path),
                    bytes=size,MB=size/1e6,MiB=size/2**20,loop=entry['loop'],anchor=entry['anchor'],
                    supportY=float(np.percentile(rows,90)) if entry['anchor']=='feet' else None,
                    lowestSolidRowRange=[min(rows),max(rows)],**ratios(counts))
    return verified,first,selected,last


def build_manifest(m):
    result = dict(version=1,skin='gemini-chibi',canvas=CANVAS,aliases=m['aliases'],clips={})
    for name in [*m['clips'],*TRANSITIONS]:
        d = load(STAGE/f'{name}.json')
        n = d['frames']
        result['clips'][name] = dict(file=f'{name}.webm',fps=d['fps'],frames=n,duration=n/d['fps'],
            loop=name not in v.ONCE,anchor=d['anchor'],facing='right',cycleFrames=n,stridePx=d['stridePx'],
            **d['points'],bodyBox=d['bodyBox'],alphaVerified=d['alphaVerified'])
    save(STAGE/'manifest.json',result)


def totals(clips):
    size = sum(e['bytes'] for e in clips.values())
    return dict(bytes=size,MB=size/1e6,MiB=size/2**20,clips=len(clips),
                frames=sum(e['frames'] for e in clips.values()),
                verified=sum(e['alphaVerified'] for e in clips.values()),
                minMargin=min(e['margin'] for e in clips.values()),
                maxGreenRate=max(e['maxGreenRate'] for e in clips.values()),
                **ratios(np.sum([e['counts'] for e in clips.values()],axis=0)))


def inspect_pack(directory,workers):
    import cv2
    cv2.setNumThreads(1)
    old = directory==OLD
    m = load(directory/'manifest.json')
    if not old:
        original = load(OLD/'manifest.json')
        v.require(m['version']==1 and m['skin']=='gemini-chibi' and m['canvas']==CANVAS
                  and m['aliases']==original['aliases'], 'pack identity, geometry or aliases changed')
        v.require(set(m['clips'])==set(original['clips'])|set(TRANSITIONS), 'unexpected action set')
        v.require({p.name for p in directory.glob('*.webm')}=={k+'.webm' for k in m['clips']},
                  'missing or extra clips')
        for k,e in m['clips'].items():
            v.require(e['file']==k+'.webm' and e['anchor']==(
                'seat' if k in ('sit_ledge','sit_enter','sit_exit') else 'grip' if k=='drag' else 'feet'),
                f'{k} has wrong file or anchor')
            if e['anchor']=='seat':
                v.require(e['seat']==m['clips']['sit_ledge']['seat'], 'wrong seat')
    results,firsts,mids,lasts = {},{},{},{}
    with ThreadPoolExecutor(workers) as pool:
        jobs = {k:pool.submit(quality,directory,k,e) for k,e in m['clips'].items()}
        for k,job in jobs.items():
            results[k],firsts[k],mids[k],lasts[k] = job.result()
            print(directory.name,k,results[k]['frames'],results[k]['margin'],flush=True)
    if not old:
        for k,(src,dst) in TRANSITIONS.items():
            def difference(a,b):
                l,r = np.asarray(white(a),'f'),np.asarray(white(b),'f')
                occupied = (a[...,3]>16)|(b[...,3]>16)
                return float(np.abs(l-r)[occupied].mean())
            errors = [difference(firsts[k],firsts[src]),difference(lasts[k],firsts[dst])]
            v.require(max(errors)<10, f'{k} endpoints diverge: {errors}')
            results[k]['endpointWhiteMAE'] = errors
    summary = dict(total=totals(results), clips=results,manifestSHA256=digest(directory/'manifest.json'))
    print(summary['total'],flush=True)
    return summary,firsts,mids,lasts


def label(draw,x,y,text,size=22,bold=False,ink='#25304b'):
    family = 'segoeuib' if bold else 'segoeui'
    font = Path(os.environ.get('WINDIR', '')) / 'Fonts' / f'{family}.ttf'
    face = ImageFont.truetype(str(font),size) if os.environ.get('WINDIR') and font.is_file() else ImageFont.load_default(size=size)
    draw.text((x,y),text,font=face,fill=ink)


def comparison(old,new,before,after):
    board = Image.new('RGB',(1680,1560),'white')
    d = ImageDraw.Draw(board)
    for col,(im,metrics,title,ref) in enumerate(((old,before,'M3',512),(new,after,'M4',710))):
        x = 840*col
        item = metrics['clips']['idle']
        ink = '#5c6681' if col==0 else '#6240aa'
        label(d,x+40,16,f"{title}    {item['width']} x {item['height']}    /    IDLE   00",34,True,ink)
        label(d,x+40,72,f"Full clip    {item['MiB']:.2f} MiB      |      Edge green    {item['edgeGreenRate']:.4%}",23)
        label(d,x+40,110,f"Dark outliers    {item['darkOutlierRate']:.2%}      |      Margin    {item['margin']} px",23)
        full = white(im)
        ratio = 635/ref
        tile = full.resize(tuple(round(v*ratio) for v in full.size),Image.Resampling.LANCZOS)
        feet = 716 if col==0 else 916
        top = round(feet*ratio)-704
        tile = tile.crop((0,top,tile.width,min(tile.height,top+746)))
        board.paste(tile,(x+(840-tile.width)//2,155))
        d.line((x+40,915,x+800,915),fill='#dde1ea',width=2)
        label(d,x+40,930,'2x    /    Hair detail at matched scale',24,True,ink)
        # Map the same patch around the calibrated ground axis. M3 pixels
        # are enlarged to the same standing height as M4 before the 2x view.
        factor = ref/REF
        left = full.width/2-200*factor
        top = feet-767*factor
        patch = full.resize((800,540),Image.Resampling.BICUBIC,
                            box=(left,top,left+400*factor,top+270*factor))
        board.paste(patch,(x+20,985))
    d.line((840,24,840,1525),fill='#dce0e8',width=2)
    board.save(QA/'xingmi_edge_compare_m3_vs_m4.png')


def gallery(mids,results):
    board = Image.new('RGB',(1600,2260),'white')
    d = ImageDraw.Draw(board)
    label(d,28,12,'XINGMI    /    M4  MOTION SHEET',34,True)
    label(d,30,64,'Decoded midpoint    /    640 x 960    /    50% scale    /    minimum decoded margin per clip',22)
    for i,(key,a) in enumerate(mids.items()):
        x,y = i%5*320,110+i//5*535
        q = results['clips'][key]
        board.paste(white(a).resize((320,480),Image.Resampling.LANCZOS),(x,y))
        d.line((x+18,y+482,x+302,y+482),fill='#e0e3ec',width=2)
        label(d,x+18,y+483,key,20,True,'#6240aa' if key in TRANSITIONS else '#25304b')
        label(d,x+18,y+508,f"{q['fps']} fps    /    {q['frames']} frames    /    {q['margin']} px",17,ink='#545e79')
    board.save(QA/'m4_all_clips_whitebg_grid.png')


def head_sheet(firsts):
    board = Image.new('RGB',(1280,1160),'white')
    d = ImageDraw.Draw(board)
    measures = {}
    for i,(name,landmarks) in enumerate(HEADS.items()):
        pts = about_seat(landmarks) if name=='sit_ledge' else np.array(landmarks)
        x,y = 320*(i%4),290*(i//4)
        l,t = (np.rint(pts.mean(0)-[160,134])).astype(int)
        tile = white(firsts[name]).crop((l,t,l+320,t+250))
        board.paste(tile,(x,y))
        for px,py in pts:
            d.line((x+12,y+py-t,x+56,y+py-t),fill='#028b9f',width=2)
            d.ellipse((x+px-l-3,y+py-t-3,x+px-l+3,y+py-t+3),outline='#028b9f',width=2)
        distance = math.dist(*pts)
        label(d,x+14,y+251,f'{name}   /   {distance:.1f} px',20,True)
        measures[name] = dict(crownChinPx=distance,points=pts.tolist(),relativeToIdle=distance/math.dist(*HEADS['idle']))
    board.save(QA/'m4_head_calibration.png')
    return measures


def transition_sheet(directory):
    board = Image.new('RGB',(8*200,4*335),'white')
    d = ImageDraw.Draw(board)
    for row,k in enumerate(TRANSITIONS):
        n = load(directory/'manifest.json')['clips'][k]['frames']
        ids = [0,5,7,9,10,11,14,n-1]
        for i,a in enumerate(decoded(directory/f'{k}.webm')):
            if i in ids:
                x,y = ids.index(i)*200,row*335
                board.paste(white(a).resize((200,300),Image.Resampling.LANCZOS),(x,y))
                label(d,x+10,y+300,f'{k}   {i:02d}',17,True)
    board.save(QA/'m4_transitions_whitebg.png')


def report(directory,before,after,firsts,mids):
    comparison(next(decoded(OLD/'idle.webm')),firsts['idle'],before,after)
    gallery(mids,after)
    transition_sheet(directory)
    heads = head_sheet(firsts)
    common = totals({k:after['clips'][k] for k in before['clips']})
    production = {k:load(STAGE/f'{k}.json') for k in after['clips']}
    for k,d in production.items():
        v.require(d['bytes']==after['clips'][k]['bytes'] and d['bodyBox']==after['clips'][k]['bodyBox'],
                  f'stale production record: {k}')
    data = dict(
        scope='All original and rebuilt VP9 packets and decoded frames. Sizes exclude QA and manifest.',
        method=dict(edge='16 < decoded alpha < 240. Pixel-weighted over all frames.',
            whiteDarkRatio='BT.601 grayscale < 128 after compositing on #FFFFFF. Includes intentional outlines.',
            darkOutlierRate='White composite luma more than 20 levels below its 3x3 median, on edge pixels.',
            edgeGreenRate='G - max(R,B) > 12 among edge pixels.',
            ahogeGreenRate='Same on edge pixels in the top 7% of canvas height from the first solid row. Curl-region proxy, includes ears.',
            maxGreenRate='Maximum per-frame fraction of alpha > 32 with G - max(R,B) > 42.',
            counts=['edge','whiteDark','darkOutlier','edgeGreen','ahogeBand','ahogeGreen'],
            reference='The prior 14.5% estimate did not specify a formula. M3 was remeasured here.',
            heads='Manually marked first-frame crown to chin, excluding ears and curl. Approximate, not per-frame tracking.',
            endpointWhiteMAE='RGB absolute error in 8-bit units on union alpha > 16 after white composite, versus decoded source/destination frame 0.',
            sourceMatches='5 registered samples per candidate. Premultiplied RGBA MAE at 128x192, [start,end) at 24 Hz.',
            sizes='MB = 1000000 bytes. MiB = 1048576 bytes.'),
        canvas=CANVAS,before=before,after=after,matchedBaseClipsAfter=common,
        sizeReduction=1-after['total']['bytes']/before['total']['bytes'],
        below28MB=after['total']['bytes']<=28_000_000,heads=heads,
        production=production,sourceMatches=load(MATCH))
    save(QA/'m4_quality_report.json',data)


def pack_hashes(directory):
    return {p.name:digest(p) for p in sorted(directory.glob('*.webm'))} | {
        'manifest.json':digest(directory/'manifest.json')}


def install(baseline):
    """Replace only enumerated media. Keep the old manifest valid until the last step."""
    from tempfile import TemporaryDirectory
    # Files on the same volume can be replaced atomically one by one. Keep
    # rollback copies until the installed bytes have also been decoded.
    v.require(pack_hashes(PACK)==baseline,'live pack changed during production')
    desired = pack_hashes(STAGE)
    v.require(set(baseline)<=set(desired),'unexpected media in live pack')
    old_qa = PACK/'qa'
    archive = QA/'m3_legacy_qa'
    if old_qa.exists():
        v.require(not archive.exists() and not old_qa.is_symlink() and not old_qa.is_junction(),
                  'preserve existing QA directory')
        for p in old_qa.rglob('*'):
            if p.is_file():
                v.require(digest(p)==digest(OLD/p.relative_to(PACK)),f'unexpected QA file {p}')
    with TemporaryDirectory(dir=QA,prefix='publish_') as temp:
        root = Path(temp)
        previous = root/'previous'
        previous.mkdir()
        for name in baseline:
            shutil.copy2(PACK/name,previous/name)
        for name in desired:
            shutil.copy2(STAGE/name,root/name)
        changed = []
        moved_qa = False
        try:
            for name in desired:
                (root/name).replace(PACK/name)
                changed.append(name)
            v.require(pack_hashes(PACK)==desired,'copy mismatch')
            if old_qa.exists():
                old_qa.rename(archive)
                moved_qa = True
            check_installed()
        except BaseException:
            for name in reversed(changed):
                if name in baseline:
                    (previous/name).replace(PACK/name)
                else:
                    (PACK/name).replace(root/name)
            if moved_qa:
                archive.rename(old_qa)
            raise


def check_installed(workers=2):
    """Re-decode the actual published files. Reject mismatched manifest or stale QA."""
    evidence = load(QA/'m4_quality_report.json')
    current,_,_,_ = inspect_pack(PACK,workers)
    v.require(current==evidence['after'],'published bytes, decoded data or metadata differ from QA')
    save(QA/'installed_verification.json',dict(verified=current['total']['verified'],
         frames=current['total']['frames'],sha256=pack_hashes(PACK),matchesReport=True))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    # Keep OpenCV local to the production tool, never the desktop runtime.
    if (QA/'packages/cv2').is_dir():
        sys.path.append(str(QA/'packages'))
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--verify',action='store_true',help='read back the published pack and compare with QA')
    mode.add_argument('--probe',action='store_true',help='backup, register candidates and stop')
    mode.add_argument('--publish-staged',action='store_true',help='publish a previously verified stage')
    mode.add_argument('--stage-only',action='store_true',help='produce and audit without publishing')
    parser.add_argument('--workers',type=int,default=2)
    parser.add_argument('--crf',type=int,default=36)
    parser.add_argument('--transition-crf',type=int,default=34)
    args = parser.parse_args()
    v.require(args.workers>0,'invalid concurrency')
    if args.verify:
        check_installed(args.workers)
        return
    m = backup()
    baseline = pack_hashes(PACK)
    if args.publish_staged:
        qa = load(QA/'m4_quality_report.json')
        v.require(pack_hashes(OLD)==baseline,'only publish a saved stage over its original M3 baseline')
        expected = {k+'.webm':e['sha256'] for k,e in qa['after']['clips'].items()}
        expected['manifest.json'] = qa['after']['manifestSHA256']
        v.require(pack_hashes(STAGE)==expected,'stage has changed since inspection')
        install(baseline)
        return
    matches = probe(m)
    if args.probe:
        return
    import cv2
    cv2.setNumThreads(1)
    from tempfile import TemporaryDirectory
    global CACHE
    with TemporaryDirectory(dir=QA,prefix='raw_') as tmp:
        CACHE = Path(tmp)
        bases(m,matches,m['clips'],args.workers,args.crf)
        transitions(args.transition_crf)
        build_manifest(m)
    before = inspect_pack(OLD,args.workers)[0]
    after,firsts,mids,_ = inspect_pack(STAGE,args.workers)
    report(STAGE,before,after,firsts,mids)
    if not args.stage_only:
        install(baseline)


if __name__=='__main__':
    main()

