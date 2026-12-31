import { RigidSurface, sampleAlphaMask, TRANSITION_CLIPS } from './rig.js';

const MAX_HIT_W=160, MAX_HIT_H=240;

function hitDims(width,height) {
  if (width<=MAX_HIT_W && height<=MAX_HIT_H) return [width,height];
  const scale=Math.min(MAX_HIT_W/width,MAX_HIT_H/height);
  return [Math.max(1,Math.round(width*scale)),Math.max(1,Math.round(height*scale))];
}

function decoder() {
  const v=document.createElement('video');
  v.muted=v.defaultMuted=v.playsInline=true;
  v.preload='auto';
  v.crossOrigin='anonymous';
  const hitCanvas=document.createElement('canvas');
  const hitCtx=hitCanvas.getContext('2d',{willReadFrequently:true});
  return {v,hitCanvas,hitCtx};
}

function geometry(canvas,clip) {
  const {cx,feetY,refHeight}=canvas;
  const gap=clip.eyeGap??refHeight*.074;
  const mouth=clip.mouth??[cx,feetY-refHeight*.78];
  const fps=clip.fps || 24;
  const lastTime=clip.loop===false && clip.frames>0 ? (clip.frames-1)/fps : undefined;
  return {...canvas,...clip,fps,lastTime,video:true,gap,mouth,eyeY:mouth[1]-.45*gap,
    top:clip.bodyBox?.[1]??feetY-refHeight};
}

// Each request owns a slot only until cancellation. Callbacks capture the
// request object, never a reusable video element as their identity.
export class VideoRig {
  requestId=0;
  slots=[decoder(),decoder()];
  constructor(canvas,options={}) {
    this.ownsSurface=!options.surface;
    this.surface=options.surface??new RigidSurface(canvas,options);
    this.mode=this.surface.mode;
    this.videoURL=options.videoURL;
    this.timeoutMs=options.timeoutMs??4000;
    this.visibility=()=>this.suspend(document.hidden || this.paused);
    document.addEventListener('visibilitychange',this.visibility);
    this.visibility();
  }
  load(base,manifest) {
    const c=manifest?.canvas;
    if (manifest?.version!==1 || !manifest.clips || !c ||
        ![c.width,c.height].every(n=>Number.isInteger(n) && n>0 && n<=4096) ||
        ![c.cx,c.feetY,c.refHeight].every(Number.isFinite) || c.refHeight<=0)
      throw Error('无效的视频画布或清单版本');
    this.base=new URL(base,document.baseURI);
    this.manifest=manifest;
    return this;
  }
  resize(view,dpr) { this.surface.resize(view,dpr); }
  opaqueAt(x,y) { return this.surface.opaqueAt(x,y); }
  getStats() { return {...this.surface.stats}; }
  setPaused(value) {
    this.paused=value;
    this.visibility();
  }
  suspend(value) {
    if (this.disposed || this.suspended===!!value) return;
    this.suspended=!!value;
    this.surface.resetRates();
    for (const job of [this.front,this.pending]) {
      if (!job) continue;
      if (value) this.pause(job);
      else if (!job.slot.v.ended) this.start(job);
    }
  }
  pause(job) {
    const {v}=job.slot;
    job.run++;
    job.seam=null;
    job.lastAt=undefined;
    clearTimeout(job.timer);
    if (job.callback!=null) v.cancelVideoFrameCallback?.(job.callback);
    if (job.raf!=null) cancelAnimationFrame(job.raf);
    job.callback=job.raf=null;
    v.onloadeddata=v.onended=null;
    v.pause();
  }
  release(job) {
    if (!job) return;
    this.pause(job);
    const {v}=job.slot;
    v.onerror=v.onended=null;
    v.removeAttribute('src');
    v.load();
    if (job.first && job.first!==this.surface.frame) job.first.image.width=job.first.image.height=0;
    if (this.front===job) this.front=null;
    if (this.pending===job) this.pending=null;
  }
  fail(job,error) {
    if (job!==this.pending && job!==this.front) return;
    this.error=error;
    this.release(job);
    // Leave the committed pixels in place. render() submits a static fallback
    // once on failure, without issuing another request on every animation tick.
    if (job.id===this.requestId) this.failed=true;
  }
  select(name,key,clip) {
    if (key===this.key) return;
    this.key=key;
    this.requestId++;
    this.release(this.pending);
    this.failed=false;
    this.error=null;
    if (!clip || !/^[\w-]+\.webm$/.test(clip.file) || clip.alphaVerified===false) {
      this.failed=true;
      return;
    }
    if (this.front?.key===key) {
      this.front.id=this.requestId;
      return;
    }
    const slot=this.slots.find(s=>s!==this.front?.slot);
    const job=this.pending={id:this.requestId,slot,key,name,run:0,started:performance.now(),
      geometry:geometry(this.manifest.canvas,clip)};
    const {v}=slot;
    v.loop=!!clip.loop;
    v.onerror=()=>this.fail(job,Error('解码失败 '+name));
    try {
      v.src=new URL(this.videoURL?.(name)??clip.file,this.base).href;
      v.load();
      if (!this.suspended) this.start(job);
    } catch (error) { this.fail(job,error); }
  }
  start(job) {
    const {slot,geometry:g}=job,{v}=slot;
    const run=++job.run;
    const current=()=>!this.disposed && run===job.run &&
      (job===this.front || (job===this.pending && job.id===this.requestId));
    const watchdog=()=>{
      clearTimeout(job.timer);
      if (job.playing && job.frame && (v.ended || job.frame.time===g.lastTime)) return;
      job.timer=setTimeout(()=>{
        if (current()) this.fail(job,Error('等待视频帧超时 '+job.name));
      },this.timeoutMs);
    };
    const capture=time=>{
      if (!current() || v.readyState<2 || !Number.isFinite(time) || time<0 ||
          !v.videoWidth || !v.videoHeight) return;
      // WebM timestamps are rounded to the container timebase. Normalize
      // one-shots to their own frame grid, never the loop's rate or duration.
      if (g.lastTime!=null) time=Math.min(g.lastTime,Math.round(time*g.fps)/g.fps);
      if (time===job.frame?.time || (job.frame && job.frame.time===g.lastTime)) return;
      if (v.videoWidth!==g.width || v.videoHeight!==g.height)
        return this.fail(job,Error('视频与清单尺寸不一致'));
      try {
        const {hitCanvas,hitCtx}=slot;
        const [mw,mh]=hitDims(g.width,g.height);
        let mask;
        if (!job.verified) {
          // Verify real transparency and solid pixels on the first decoded frame.
          if (hitCanvas.width!==mw || hitCanvas.height!==mh) {
            hitCanvas.width=mw; hitCanvas.height=mh;
          }
          hitCtx.globalCompositeOperation='copy';
          hitCtx.drawImage(v,0,0,mw,mh);
          mask=sampleAlphaMask(hitCtx,mw,mh,g.width,g.height);
          if (!mask.verified) return this.fail(job,Error('解码帧缺失透明区或主体'));
          job.verified=true;
        } else {
          // Upload video directly to WebGL2/Canvas2D; only sample hit mask on demand.
          mask={
            width:g.width,height:g.height,verified:true,
            resolve:()=>{
              if (mask.alpha) return mask;
              if (this.disposed || v.readyState<2 || !v.videoWidth || !v.videoHeight) return null;
              if (hitCanvas.width!==mw || hitCanvas.height!==mh) {
                hitCanvas.width=mw; hitCanvas.height=mh;
              }
              hitCtx.globalCompositeOperation='copy';
              hitCtx.drawImage(v,0,0,mw,mh);
              Object.assign(mask,sampleAlphaMask(hitCtx,mw,mh,g.width,g.height));
              return mask;
            }
          };
        }
        this.surface.decodes++;
        job.frame={...g,name:job.name,time,image:v,mask};
        // A single independent snapshot per decoder covers native loop seeks.
        // Never use the cached frame to satisfy a different action request.
        if (!job.first && g.loop && g.frames>1 && time<.5/g.fps) {
          const first=document.createElement('canvas');
          first.width=g.width; first.height=g.height;
          first.getContext('2d').drawImage(v,0,0);
          job.first={...job.frame,image:first,mask};
        }
        if (job.playing) watchdog();
      } catch (error) { this.fail(job,error); }
    };
    // An ended event can precede the final video callback, especially with
    // rAF sampling. The decoder still holds the last picture at this point.
    if (g.loop===false) v.onended=()=>{
      if (!current()) return;
      capture(g.lastTime ?? v.currentTime);
      if (job.playing && job.frame) clearTimeout(job.timer);
    };
    // Register before play(). The play promise and frame callback can arrive
    // in either order. A rejected play must never commit a staged first frame.
    if (typeof v.requestVideoFrameCallback==='function') {
      const frame=(_,meta)=>{
        if (!current()) return;
        capture(meta.mediaTime);
        if (current() && !v.ended) job.callback=v.requestVideoFrameCallback(frame);
      };
      job.callback=v.requestVideoFrameCallback(frame);
    } else {
      const tick=()=>{
        if (!current()) return;
        const fps=g.fps||24;
        // totalVideoFrames may include buffered frames. Quantize the actual
        // playback position to avoid skipping frames or reading every rAF.
        capture(Math.floor(v.currentTime*fps)/fps);
        if (current() && !v.ended) job.raf=requestAnimationFrame(tick);
      };
      const ready=()=>{if (current()) job.raf=requestAnimationFrame(tick);};
      if (v.readyState>=2) ready();
      else v.onloadeddata=()=>{v.onloadeddata=null;ready();};
    }
    watchdog();
    try {
      Promise.resolve(v.play()).then(()=>{
        if (!current()) return;
        job.playing=true;
        // Commit a decoded one-shot head at the first render after play()
        // resolves, even if the first video callback is a refresh late.
        if (g.loop===false && !job.frame && v.currentTime<1/g.fps) capture(0);
        if (current()) watchdog();
      },error=>{if (current()) this.fail(job,error);});
    } catch (error) { this.fail(job,error); }
  }
  presentation(job,now) {
    const {first,frame,presented,geometry:g}=job;
    if (!g.loop || !first || !presented || job.lastAt==null) return frame;
    // The last frame still receives its full display interval. If seeking
    // stalls, show the verified head once and never regress to the old tail.
    if (job.seam) {
      if (frame.time>=job.seam.tail || frame.time===first.time) return first;
      job.seam=null;
      return frame;
    }
    if (frame===presented && frame.time*g.fps>=g.frames-1.5 && now-job.lastAt>=1000/g.fps) {
      job.seam={tail:frame.time};
      return first;
    }
    return frame;
  }
  finishingTransition(next) {
    const old=this.front;
    if (!old || !TRANSITION_CLIPS.has(old.name) || old.geometry.lastTime==null ||
        old.presented?.time===old.geometry.lastTime) return false;
    // Let the last picture reach the surface before snapshotting it. Never
    // block an interruption or wait indefinitely for a stalled decoder.
    const successor=old.name==='work_enter' ? next.name==='working'
      : old.name==='sit_enter' ? next.name==='sit_ledge'
      : ['idle','idle_relaxed','walk','working'].includes(next.name);
    return successor && (old.frame.time===old.geometry.lastTime ||
      performance.now()-next.started < 3000/old.geometry.fps);
  }
  resolveClip(rawName) {
    if (this.manifest.clips[rawName]) return [rawName, this.manifest.clips[rawName]];
    const fallback = this.manifest.aliases?.[rawName];
    const list = Array.isArray(fallback) ? fallback : (typeof fallback === 'string' ? [fallback] : []);
    for (const candidate of list) {
      if (this.manifest.clips[candidate]) return [candidate, this.manifest.clips[candidate]];
    }
    return [rawName, undefined];
  }
  render(p,fallback) {
    if (this.disposed || this.surface.lost) return;
    if (this.suspended) {
      this.surface.draw(this.surface.frame??fallback?.(),p);
      return this.surface.rect?.face;
    }
    const rawName=p.clip??(/^walk_[ab]$/.test(p.pose)?'walk':p.pose);
    const [name, clip]=this.resolveClip(rawName);
    const key=clip?.loop===false?name+'#'+p.revision:name;
    this.select(name,key,clip);
    const next=this.pending?.playing && this.pending.frame &&
      !this.finishingTransition(this.pending) ? this.pending : null;
    const job=next??(!this.failed && this.front);
    if (!job) {
      const frame=!this.failed && this.surface.frame || fallback?.();
      if (this.surface.draw(frame,p) && this.failed) this.release(this.front);
      return this.surface.rect?.face;
    }
    const frame=this.presentation(job,performance.now());
    if (!this.surface.draw(frame,p)) return;
    const now=performance.now(),stats=this.surface.stats;
    if (next) {
      const old=this.front;
      this.front=next;
      this.pending=null;
      stats.switchLatencyMs=now-next.started;
      this.release(old);
    }
    if (job.presented!==frame) {
      if (job.lastAt!=null && frame.time<job.presented?.time) {
        stats.loopCount++;
        stats.loopGapMs=now-job.lastAt;
      }
      job.presented=frame;
      job.lastAt=now;
      stats.presentedVideoFrames++;
      const dropped=job.slot.v.getVideoPlaybackQuality?.().droppedVideoFrames??0;
      stats.droppedFrames+=Math.max(0,dropped-(job.dropped??0));
      job.dropped=dropped;
    }
    return this.surface.rect.face;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed=true;
    this.requestId++;
    document.removeEventListener('visibilitychange',this.visibility);
    this.release(this.pending);
    this.release(this.front);
    for (const {hitCanvas} of this.slots) {
      if (hitCanvas && hitCanvas!==this.surface.frame?.image) hitCanvas.width=hitCanvas.height=0;
    }
    this.slots=[];
    if (this.ownsSurface) this.surface.dispose();
  }
}
