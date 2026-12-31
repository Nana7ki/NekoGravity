// Shared by the inlined AGY WebP renderer and the network VideoRig.
const SLEEP_CLIPS=new Set(['sleeping','sleep_enter','sleep_wake']);
export const TRANSITION_CLIPS=new Set(['work_enter','work_exit','sit_enter','sit_exit']);
export function alphaMap(ctx,width,height) {
  const data=ctx.getImageData(0,0,width,height).data;
  const cols=Math.ceil(width/8),cells=new Uint8Array(cols*Math.ceil(height/8));
  const alpha=new Uint8Array(width*height);
  let clear=false,solid=false;
  for (let y=0,i=0;y<height;y++) {
    const row=(y>>3)*cols;
    for (let x=0;x<width;x++,i++) {
      const a=alpha[i]=data[4*i+3];
      if (a<8) clear=true;
      if (a>=224) solid=true;
      // OR, never average. Even one pixel of hair survives coarse rejection.
      if (a>20) cells[row+(x>>3)]=1;
    }
  }
  return {alpha,cells,cols,width,height,mapWidth:width,mapHeight:height,verified:clear && solid};
}

export function sampleAlphaMask(ctx,mapWidth,mapHeight,width=mapWidth,height=mapHeight) {
  const map=alphaMap(ctx,mapWidth,mapHeight);
  if (mapWidth===width && mapHeight===height) return map;
  return {...map,width,height,mapWidth,mapHeight};
}

function staticFrame(pose,reference) {
  const {info,gap,cx,body,name}=pose;
  const [width,height]=info.size;
  const c=document.createElement('canvas');
  c.width=width; c.height=height;
  const ctx=c.getContext('2d',{willReadFrequently:true});
  ctx.drawImage(body.image,0,0);
  const mask=alphaMap(ctx,width,height);
  const [l,r]=info.eyes, eyeY=(l[1]+r[1])/2;
  // Published standing art shares a 640-unit rig. For the seated and cropped
  // drawings, lock the head to the reference with a median of landmark ratios.
  let scale=640/reference.info.size[1];
  if (info.edge || name==='sit_ledge') {
    const span=a=>Math.hypot(a.earR[0]-a.earL[0],a.earR[1]-a.earL[1]);
    scale*=[reference.gap/gap,span(reference.info)/span(info),reference.info.neckY/info.neckY]
      .sort((a,b)=>a-b)[1];
  }
  return {image:body.image,mask,name,scale,cx,feetY:height,eyeY,gap,
    top:Math.min(info.ahoge[1],info.earL[1],info.earR[1]),
    mouth:[cx-.45*(r[1]-l[1]),eyeY+.45*(r[0]-l[0])],
    seat:[cx,info.skirtRange[1]],grip:info.ahoge,inset:info.edgeInset,
    anchor:info.edge?'edge':name==='drag'?'grip':name==='sit_ledge'?'seat':'feet'};
}

function transform(frame,p,view) {
  const {mask,cx,feetY,gap,eyeY,anchor}=frame;
  const scale=frame.video ? (view.videoScale??p.scale*640/frame.refHeight) : p.scale*frame.scale;
  const sq=Math.max(-0.24,Math.min(0.20,Number.isFinite(p.bodySquash)?p.bodySquash:0));
  const scaleY=scale*(1+sq),scaleX=scale/Math.sqrt(Math.max(0.55,1+sq));
  const sx=(!!p.mirror !== (frame.facing==='left')) ? -scaleX : scaleX;
  const sy=scaleY;
  let ax=cx,ay=feetY,x=p.x,y=p.y;
  if (anchor==='grip' && frame.grip && p.grip) {
    [ax,ay]=frame.grip;
    ({x,y}=p.grip);
  } else if (anchor==='seat' && frame.seat && p.seatY!=null) {
    // On a ledge the standing feet and seated hips share one world point.
    // Follow decoded frames (including a held tail), not the actor's next TTL.
    let seated=1;
    if (frame.name==='sit_enter' || frame.name==='sit_exit') {
      const progress=frame.frames>1 ? frame.time*frame.fps/(frame.frames-1) : 0;
      const t=Math.max(0,Math.min(1,progress || 0));
      const ease=t*t*(3-2*t);
      seated=frame.name==='sit_enter' ? ease : 1-ease;
    }
    ax=cx+(frame.seat[0]-cx)*seated;
    ay=feetY+(frame.seat[1]-feetY)*seated;
    y=p.seatY;
  } else if (anchor==='edge' && p.dock) {
    ax=frame.inset||0;
    x=p.dockX??(p.dock<0?0:view.width);
    y=p.dockY??view.height;
  }
  const left=x-ax*sx,top=y-ay*sy;
  const point=([u,v])=>({x:left+u*sx,y:top+v*sy});
  const face={...point([cx,eyeY]),gap:gap*scale,top:top+frame.top*sy,
    mouth:point(frame.mouth),seat:frame.seat && point(frame.seat)};
  return {left,top,sx,sy,scale,width:mask.width*sx,height:mask.height*sy,face};
}

// A single premultiplied rectangle, with the same logical coordinates as 2D.
class Quad {
  constructor(gl) {
    this.gl=gl;
    const program=this.program=gl.createProgram();
    const attach=(type,src)=>{
      const shader=gl.createShader(type);
      gl.shaderSource(shader,'#version 300 es\n'+src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program,shader);
      gl.deleteShader(shader);
    };
    attach(gl.VERTEX_SHADER,
      'uniform vec4 rect; out vec2 uv; void main(){'+
      'uv=vec2(gl_VertexID & 1,gl_VertexID >> 1);'+
      'vec2 p=rect.xy+uv*rect.zw; gl_Position=vec4(p.x*2.-1.,1.-p.y*2.,0.,1.);}');
    attach(gl.FRAGMENT_SHADER,
      'precision highp float; in vec2 uv; uniform sampler2D image; uniform float alpha; out vec4 color;'+
      'void main(){color=texture(image,uv)*alpha;}');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    this.rect=gl.getUniformLocation(program,'rect');
    this.alpha=gl.getUniformLocation(program,'alpha');
    this.texture=this.makeTexture();
    this.prevTexture=this.makeTexture();
    this.uploaded=null;
    this.uploadedPrevId=null;
  }
  makeTexture() {
    const gl=this.gl,texture=gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    return texture;
  }
  prepare(rect,view,alpha) {
    const gl=this.gl;
    gl.viewport(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight);
    gl.uniform4f(this.rect,rect.left/view.width,rect.top/view.height,
      rect.width/view.width,rect.height/view.height);
    gl.uniform1f(this.alpha,alpha);
  }
  draw(frame,rect,view) {
    const gl=this.gl;
    gl.disable(gl.BLEND);
    gl.bindTexture(gl.TEXTURE_2D,this.texture);
    if (frame!==this.uploaded) {
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,frame.image);
      this.uploaded=frame;
    }
    this.prepare(rect,view,1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
  }
  drawBlend(prevFrame,prevRect,frame,rect,view,t) {
    const gl=this.gl;
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.BLEND);
    gl.bindTexture(gl.TEXTURE_2D,this.prevTexture);
    if (prevFrame.snapId!==this.uploadedPrevId) {
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,prevFrame.image);
      this.uploadedPrevId=prevFrame.snapId;
    }
    this.prepare(prevRect,view,1-t);
    gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE,gl.ONE);
    gl.bindTexture(gl.TEXTURE_2D,this.texture);
    if (frame!==this.uploaded) {
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,frame.image);
      this.uploaded=frame;
    }
    this.prepare(rect,view,t);
    gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
    gl.disable(gl.BLEND);
  }
  dispose() {
    if (this.texture) this.gl.deleteTexture(this.texture);
    if (this.prevTexture) this.gl.deleteTexture(this.prevTexture);
    this.gl.deleteProgram(this.program);
    this.texture=this.prevTexture=null;
    this.uploaded=this.uploadedPrevId=null;
  }
}

export class RigidSurface {
  constructor(canvas,{force2D=false,dpr,crossfadeMs=180}={}) {
    this.canvas=canvas;
    this.defaultDpr=dpr;
    this.crossfadeMs=crossfadeMs;
    this.prevCanvas=null;
    this.transition=null;
    this.snapId=0;
    this.lastP=null;
    const gl=!force2D && canvas.getContext('webgl2',{alpha:true,premultipliedAlpha:true,antialias:false});
    if (gl) this.quad=new Quad(gl);
    else this.ctx=canvas.getContext('2d',{alpha:true});
    this.mode=gl?'WebGL2':'Canvas2D';
    this.loss=e=>{
      e.preventDefault();
      this.lost=true;
      this.transition=null;
      this.releaseSnapshot();
      if (this.quad) {
        this.quad.prevTexture=null;
        this.quad.uploadedPrevId=null;
      }
    };
    this.restore=()=>{
      this.transition=null;
      this.releaseSnapshot();
      if (this.quad) {
        this.quad.prevTexture=null;
        this.quad.uploadedPrevId=null;
      }
      this.quad=new Quad(gl);
      this.lost=false;
      if (this.frame) this.quad.draw(this.frame,this.rect,this.view);
    };
    canvas.addEventListener('webglcontextlost',this.loss);
    canvas.addEventListener('webglcontextrestored',this.restore);
    this.stats={renderFps:0,decodedVideoFps:0,presentedVideoFrames:0,activeClip:null,
      activeMode:'static_fallback',alphaVerified:false,loopCount:0,loopGapMs:0,droppedFrames:0,switchLatencyMs:0};
    this.resetRates();
  }
  resetRates() {
    this.epoch=performance.now();
    this.renders=this.decodes=this.stats.renderFps=this.stats.decodedVideoFps=0;
  }
  resize(view,dpr=this.defaultDpr??globalThis.devicePixelRatio??1) {
    this.view=view;
    this.dpr=dpr;
    this.canvas.width=Math.round(view.width*dpr);
    this.canvas.height=Math.round(view.height*dpr);
  }
  releaseSnapshot() {
    if (this.prevCanvas) {
      this.prevCanvas.width=this.prevCanvas.height=0;
      this.prevCanvas=null;
    }
  }
  snapshot(frame,p,now) {
    const prev=this.frame;
    try {
      const image=prev.image;
      const width=image?.width || image?.naturalWidth || image?.videoWidth || prev.mask?.width;
      const height=image?.height || image?.naturalHeight || image?.videoHeight || prev.mask?.height;
      if (!image || !(width>0) || !(height>0)) return false;
      let canvas=this.prevCanvas;
      if (!canvas) {
        canvas=document.createElement('canvas');
        if (!canvas) return false;
        this.prevCanvas=canvas;
      }
      if (canvas.width!==width || canvas.height!==height) {
        canvas.width=width;
        canvas.height=height;
      }
      const ctx=canvas.getContext('2d');
      if (!ctx || typeof ctx.drawImage!=='function') return false;
      ctx.globalCompositeOperation='copy';
      ctx.drawImage(image,0,0);
      this.transition={
        prevFrame:{...prev,image:canvas,snapId:++this.snapId},
        prevRect:this.rect,
        prevX:this.lastP?.x ?? p.x,
        prevY:this.lastP?.y ?? p.y,
        prevMirror:!!this.lastP?.mirror,
        startAt:now,
        duration:SLEEP_CLIPS.has(prev.name)||SLEEP_CLIPS.has(frame.name)
          ? Math.max(this.crossfadeMs,360)
          : TRANSITION_CLIPS.has(prev.name)||TRANSITION_CLIPS.has(frame.name) ? 60 : this.crossfadeMs
      };
      return true;
    } catch {
      return false;
    }
  }
  draw(frame,p) {
    if (!frame || this.lost) return false;
    const now=performance.now();
    if (this.frame && frame.name!==this.frame.name) {
      const mirrorFlip=this.lastP!=null && !!this.lastP.mirror!==!!p.mirror;
      if (!(!mirrorFlip && this.crossfadeMs>0 && this.snapshot(frame,p,now))) this.transition=null;
    }
    const rect=transform(frame,p,this.view);
    let blended=false;
    if (this.transition) {
      const tr=this.transition;
      const raw=(now-tr.startAt)/tr.duration;
      if (raw>=1 || raw<0) this.transition=null;
      else {
        const t=raw*raw*(3-2*raw);
        let prevRect;
        if (tr.prevFrame.anchor===frame.anchor) {
          prevRect=transform(tr.prevFrame,{...p,mirror:tr.prevMirror},this.view);
        } else {
          prevRect={...tr.prevRect,
            left:tr.prevRect.left+(p.x-tr.prevX),
            top:tr.prevRect.top+(p.y-tr.prevY)};
        }
        if (this.quad) {
          this.quad.drawBlend(tr.prevFrame,prevRect,frame,rect,this.view,t);
          blended=true;
        } else if (typeof this.ctx?.clearRect==='function') {
          const c=this.ctx,d=this.dpr;
          c.setTransform(1,0,0,1,0,0);
          c.clearRect(0,0,this.canvas.width,this.canvas.height);
          c.globalCompositeOperation='source-over';
          c.globalAlpha=1-t;
          c.setTransform(prevRect.sx*d,0,0,prevRect.sy*d,prevRect.left*d,prevRect.top*d);
          c.drawImage(tr.prevFrame.image,0,0);
          c.globalCompositeOperation='lighter';
          c.globalAlpha=t;
          c.setTransform(rect.sx*d,0,0,rect.sy*d,rect.left*d,rect.top*d);
          c.drawImage(frame.image,0,0);
          c.globalAlpha=1;
          c.globalCompositeOperation='source-over';
          blended=true;
        } else this.transition=null;
      }
    }
    if (!blended) {
      if (this.quad) this.quad.draw(frame,rect,this.view);
      else {
        const c=this.ctx,d=this.dpr;
        c.setTransform(rect.sx*d,0,0,rect.sy*d,rect.left*d,rect.top*d);
        c.globalCompositeOperation='copy';
        c.drawImage(frame.image,0,0);
      }
    }
    this.frame=frame;
    this.rect=rect;
    this.lastP={x:p.x,y:p.y,mirror:!!p.mirror};
    this.captured=p.captured;
    const s=this.stats;
    s.activeClip=frame.name;
    s.activeMode=frame.video?'video':'static_fallback';
    s.alphaVerified=!!frame.video && frame.mask.verified;
    const elapsed=now-this.epoch;
    this.renders++;
    if (elapsed>=1000) {
      s.renderFps=Math.round(this.renders*1000/elapsed);
      s.decodedVideoFps=Math.round(this.decodes*1000/elapsed);
      this.renders=this.decodes=0;
      this.epoch=now;
    }
    return true;
  }
  opaqueAt(x,y) {
    if (!this.frame || this.lost || document.hidden) return false;
    if (this.captured) return true;
    const {left,top,sx}=this.rect;
    const u=Math.floor((x-left)/sx),v=Math.floor((y-top)/(this.rect.sy ?? this.rect.scale));
    const mask=this.frame.mask;
    if (!mask || u<0 || v<0 || u>=mask.width || v>=mask.height) return false;
    const box=this.frame.bodyBox;
    if (Array.isArray(box) && box.length===4) {
      const pad=16;
      if (u<box[0]-pad || v<box[1]-pad || u>=box[0]+box[2]+pad || v>=box[1]+box[3]+pad) return false;
    }
    if (!mask.alpha && typeof mask.resolve==='function') {
      if (!mask.resolve() || !mask.alpha) return false;
    }
    const mw=mask.mapWidth || mask.width;
    const mh=mask.mapHeight || mask.height;
    const mu=mw===mask.width ? u : Math.min(mw-1,Math.floor(u*mw/mask.width));
    const mv=mh===mask.height ? v : Math.min(mh-1,Math.floor(v*mh/mask.height));
    return !!mask.cells[(mv>>3)*mask.cols+(mu>>3)] && mask.alpha[mv*mw+mu]>20;
  }
  dispose() {
    this.canvas.removeEventListener('webglcontextlost',this.loss);
    this.canvas.removeEventListener('webglcontextrestored',this.restore);
    this.quad?.dispose();
    this.transition=null;
    this.releaseSnapshot();
    this.frame=this.rect=null;
    this.lastP=null;
  }
}

async function loadImage(url) {
  const image=new Image();
  image.crossOrigin='anonymous';
  image.src=url;
  await image.decode();
  return image;
}

export class Rig {
  poses=new Map();
  loadingPoses=new Set();
  constructor(canvas,options={}) {
    this.canvas=canvas;
    this.options=options;
    this.surface=new RigidSurface(canvas,options);
    this.mode=this.surface.mode;
    this.mediaBase=options.mediaBase;
  }
  async loadPose(name,info,assets) {
    if (this.poses.has(name) || this.disposed) return this.poses.get(name);
    const file=name+'.webp';
    const image=assets ? await createImageBitmap(new Blob([
      Uint8Array.from(atob(assets.images[file]),c=>c.charCodeAt(0))],{type:'image/webp'}))
      : await loadImage(new URL('art/'+file,this.base));
    if (this.disposed) { image.close?.(); return; }
    const [l,r]=info.eyes;
    const pose={name,info,body:{image},cx:(l[0]+r[0])/2,gap:Math.hypot(r[0]-l[0],r[1]-l[1])};
    this.poses.set(name,pose);
    return pose;
  }
  ensurePose(name) {
    if (this.poses.has(name) || this.loadingPoses.has(name) || this.disposed || this.embedded) return;
    const info=this.rigJson?.[name];
    if (!info) return;
    this.loadingPoses.add(name);
    this.loadPose(name,info,null).catch(()=>{}).finally(()=>{ this.loadingPoses.delete(name); });
  }
  async load(base,{assets,mediaBase=this.mediaBase,videoURL,manifest}={}) {
    this.base=new URL(base,document.baseURI);
    if (!this.base.pathname.endsWith('/')) this.base.pathname+='/';
    this.videoURL=videoURL;
    this.embedded=!!assets;
    const json=assets?.manifest ?? await fetch(new URL('art/rig.json',this.base)).then(r=>{
      if (!r.ok) throw Error('rig.json — HTTP '+r.status);
      return r.json();
    });
    this.rigJson=json;
    this.defaultPose=json.idle?'idle':Object.keys(json)[0];
    if (!this.defaultPose) throw Error('Empty rig.json');
    if (assets) {
      await Promise.all(Object.entries(json).map(([name,info])=>this.loadPose(name,info,assets)));
    } else {
      // Only preload the default idle pose; remaining static fallbacks load lazily on demand.
      await this.loadPose(this.defaultPose,json[this.defaultPose],null);
    }
    // Legacy videos:[] enumerated loose files. Only a manifest authorizes V4
    // playback. Embedded CDP has no network access to the skin directory.
    if (!this.disposed && !assets) await this.setMediaBase(mediaBase??this.base,manifest);
    return this;
  }
  async setMediaBase(base,manifest) {
    this.mediaBase=base;
    if (!this.base || this.disposed || this.embedded) return;
    this.loading?.abort();
    const abort=this.loading=new AbortController();
    const url=new URL(base,this.base);
    url.pathname=url.pathname.replace(/\/manifest\.json$/,'').replace(/\/?$/,'/');
    if (!url.pathname.endsWith('/art_webm/')) url.pathname+='art_webm/';
    let video;
    this.mediaError=null;
    try {
      if (!manifest) {
        const res=await fetch(new URL('manifest.json',url),{
          signal:AbortSignal.any([abort.signal,AbortSignal.timeout(5000)]),redirect:'error'});
        if (!res.ok) throw Error('manifest.json — HTTP '+res.status);
        manifest=await res.json();
      }
      const {VideoRig}=await import('./video_rig.js');
      if (abort.signal.aborted) return;
      video=new VideoRig(this.canvas,{...this.options,surface:this.surface,videoURL:this.videoURL});
      video.load(url,manifest);
    } catch (error) {
      if (abort.signal.aborted) return;
      video?.dispose();
      video=null;
      this.mediaError=error.message;
    }
    this.video?.dispose();
    this.video=video;
    this.manifest=video?.manifest;
    return this.manifest;
  }
  resize(view,dpr) {
    this.view=view;
    this.surface.resize(view,dpr);
    this.dpr=this.surface.dpr;
  }
  render(p) {
    if (this.disposed) return;
    const reference=this.poses.get(this.defaultPose);
    if (!reference) return;
    const fallback=()=>{
      if (!this.poses.has(p.pose) && this.rigJson?.[p.pose]) this.ensurePose(p.pose);
      const pose=this.poses.get(p.pose)??reference;
      return pose.frame??=staticFrame(pose,reference);
    };
    if (this.video) this.video.render(p,fallback);
    else this.surface.draw(fallback(),p);
    return this.face=this.surface.rect?.face;
  }
  opaqueAt(x,y) { return this.surface.opaqueAt(x,y); }
  getStats() { return {...this.surface.stats}; }
  setPaused(value) { this.video?.setPaused(value); }
  dispose() {
    if (this.disposed) return;
    this.disposed=true;
    this.loading?.abort();
    this.video?.dispose();
    this.surface.dispose();
    for (const pose of this.poses.values()) pose.body.image.close?.();
    this.poses.clear();
  }
}
