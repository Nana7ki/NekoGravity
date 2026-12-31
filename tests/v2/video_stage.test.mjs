import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { sandbox } from './helpers.mjs';
import { startSidecar } from '../../sidecars/nekogravity/server.mjs';
import { serveMedia } from '../../sidecars/nekogravity/lib/media_serve.mjs';
import { createPreviewServer } from '../../sidecars/nekogravity/renderer/preview_server.mjs';
import { Behavior, POSES } from '../../sidecars/nekogravity/renderer/behavior.js';
import { Effects, star } from '../../sidecars/nekogravity/renderer/fx.js';
import { Rig, RigidSurface, alphaMap } from '../../sidecars/nekogravity/renderer/rig.js';
import { VideoRig } from '../../sidecars/nekogravity/renderer/video_rig.js';
import { Vault } from '../../lib/vault.mjs';

const prefix='/fixtures/art_webm/';
function mediaFiles(root) {
  const dir=path.join(root,'art_webm');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'idle.webm'),'0123456789');
  fs.writeFileSync(path.join(dir,'manifest.json'),'{"version":1}');
  fs.writeFileSync(path.join(dir,'main.mjs'),'private');
  return dir;
}
async function listen(t,server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return 'http://127.0.0.1:'+server.address().port;
}
async function sidecar(t,dir,options={}) {
  const app=await startSidecar({dir:path.join(dir,'data'),desktop:dir,watch:false,native:false,
    rpc:{online:false},...options});
  t.after(()=>app.close());
  return {app,url:'http://127.0.0.1:'+app.port};
}
function raw(url,target,headers={}) {
  return new Promise((resolve,reject)=>{
    http.get(url,{path:target,headers},res=>{res.resume();resolve(res.statusCode);}).on('error',reject);
  });
}
async function checkMedia(url,base=prefix) {
  const file=url+base+'idle.webm';
  const json=await fetch(url+base+'manifest.json');
  assert.equal(json.headers.get('content-type'),'application/json; charset=utf-8');
  assert.deepEqual(await json.json(),{version:1});
  for (const [range,start,end] of [[null,0,9],['bytes=2-5',2,5],['bytes=6-',6,9],
    ['bytes=-3',7,9],['bytes=-40',0,9],['bytes=8-42',8,9],['bytes=0-0',0,0]]) {
    for (const method of ['GET','HEAD']) {
      const r=await fetch(file,{method,headers:range?{range}:{}});
      assert.equal(r.status,range?206:200);
      assert.equal(r.headers.get('content-type'),'video/webm');
      assert.equal(r.headers.get('accept-ranges'),'bytes');
      assert.equal(r.headers.get('content-length'),String(end-start+1));
      assert.equal(r.headers.get('content-range'),range?'bytes '+start+'-'+end+'/10':null);
      assert.equal(await r.text(),method==='HEAD'?'':'0123456789'.slice(start,end+1));
    }
  }
  for (const range of ['bytes=10-','bytes=5-2','bytes=-','bytes=-0','bytes=1-2,4-5','junk=2-3']) {
    const r=await fetch(file,{headers:{range}});
    assert.equal(r.status,416,range);
    assert.equal(r.headers.get('content-range'),'bytes */10');
    assert.equal(await r.text(),'');
  }
  assert.equal((await fetch(file,{method:'POST'})).status,405);
  assert.equal((await fetch(file,{headers:{Origin:'https://invalid.example'}})).status,403);
  for (const name of ['main.mjs','idle.webm.js','file.json','nested/idle.webm','a:idle.webm',
    '../art_webm/idle.webm','%2e%2e/art_webm/idle.webm','%252e%252e%252fmain.mjs','..\\main.mjs'])
    assert.ok([403,404].includes(await raw(url,base+name)),name);
}
test('both preview and official bridge + native SDK serve the same finite byte ranges',async t=>{
  const dir=sandbox(t);
  mediaFiles(dir);
  class SidecarApp {
    page() {}
    api() {}
    async run() {
      const s=http.createServer((req,res)=>res.writeHead(401).end());
      s.listen(0,'127.0.0.1');
      await once(s,'listening');
      return s;
    }
  }
  const {url,app}=await sidecar(t,dir,{fixturesDir:dir,native:true,loadSdk:async()=>({SidecarApp})});
  const preview=await listen(t,createPreviewServer({fixturesDir:dir}));
  for (const base of [url,'http://127.0.0.1:'+app.sdkServer.address().port,preview]) {
    await checkMedia(base);
    assert.equal((await fetch(base+'/renderer/video_rig.js')).status,200);
    for (const route of ['/desktop/main.mjs','/desktop/preload.cjs','/lib/vault.mjs','/server.mjs',
      '/skins/gemini-chibi/art_webm/../../server.mjs','/renderer/preview_server.mjs'])
      assert.ok([401,403,404].includes(await raw(base,route)),route);
  }
  const html=await (await fetch(preview+'/?fixtures=1')).text();
  assert.match(html,/min="240" max="520" value="420"/);
  for (const id of ['activeClip','activeMode','presentedVideoFrames','loopCount','loopGapMs','alphaVerified','rulers'])
    assert.ok(html.includes('id="'+id+'"'));
});
test('skin names are one segment, hardlinks and unenabled fixtures are never served',async t=>{
  const skinsDir=sandbox(t),art=mediaFiles(path.join(skinsDir,'test-skin'));
  fs.linkSync(path.join(art,'main.mjs'),path.join(art,'linked.webm'));
  const server=http.createServer((req,res)=>{
    if (!serveMedia(req,res,{skinsDir})) res.writeHead(404).end();
  });
  const base=await listen(t,server);
  await checkMedia(base,'/skins/test-skin/art_webm/');
  assert.equal(await raw(base,'/skins/test-skin/art_webm/linked.webm'),404);
  for (const route of ['/skins/../test-skin/art_webm/idle.webm','/skins/test-skin%2f/art_webm/idle.webm',
    '/skins/test-skin/art_webm/idle.webm%00']) assert.equal(await raw(base,route),403);
  const preview=await listen(t,createPreviewServer({fixturesDir:null}));
  const {url}=await sidecar(t,skinsDir,{fixturesDir:null});
  for (const origin of [base,preview,url])
    assert.equal(await raw(origin,prefix+'manifest.json?fixtures=1'),404);
});

const view={width:1200,height:700,floor:650,scale:.75};
test('24 legacy poses and both feet share one uninterrupted walk with measured stride',()=>{
  assert.equal(Object.keys(POSES).length,24);
  const a=new Behavior(view,{clips:{walk:{stridePx:160,cycleFrames:48}}});
  a.walk();
  const x=a.x,poses=new Set(),revisions=new Set();
  for (let i=0;i<120;i++) {
    const p=a.update(1/60);
    poses.add(p.pose); revisions.add(p.revision);
    assert.equal(p.clip,'walk');
    assert.equal(p.y,view.floor);
  }
  assert.deepEqual([...poses],['walk_a','walk_b']);
  assert.equal(revisions.size,1);
  assert.equal(a.x-x,120);
  a.down(500,300,2,{x:500,y:300,gap:30});
  a.move(520,310,2.02,{x:500,y:300,gap:30});
  const p=a.update(0);
  assert.equal(p.clip,'drag');
  assert.deepEqual(p.grip,{x:520,y:310});
  assert.ok(p.captured);
  a.up(2.03);
  assert.equal(a.update(0).captured,false);
});
test('local and SSE receipts deduplicate in both orders without cancelling a new operation',()=>{
  const actor=new Behavior(view);
  assert.ok(actor.drop(false,{operation_id:'a'}));
  actor.update(.1);
  const age=actor.age;
  assert.equal(actor.play('eating',2,{operationId:'a',eventId:'x'}),false);
  assert.equal(actor.drop({eventId:'x'}),false);
  assert.equal(actor.age,age);
  assert.ok(actor.drop({eventId:'y',operationId:'b'}));
  assert.equal(actor.age,0);
  assert.equal(actor.drop(false,'b'),false);
  assert.ok(actor.spit({operationId:'c'}));
  assert.equal(actor.spit({operation_id:'c'}),false);
  actor.reset();
  assert.ok(actor.drop());
  actor.update(.1);
  assert.equal(actor.drop(),false);
  assert.ok(actor.age>0);
});
test('vault receipts name only the actual destination category, including retry and explicit restore',t=>{
  const dir=sandbox(t),desktop=path.join(dir,'desktop'),original=path.join(dir,'original');
  fs.mkdirSync(desktop); fs.mkdirSync(original);
  const source=path.join(original,'report.txt');
  fs.writeFileSync(source,'contents');
  const v=new Vault(path.join(dir,'vault'),desktop);
  for (const [hint,target] of [['原目录',null],['桌面',desktop],['指定目录',dir]]) {
    const [item]=v.swallow([source],'copy');
    const result=v.spitOut(item.id,target,item.id);
    assert.equal(result.restoreHint,hint);
    assert.deepEqual(v.spitOut(item.id,target,item.id),result);
    assert.deepEqual(Object.keys(result).sort(),['id','name','restoreHint','sha256']);
    assert.doesNotMatch(JSON.stringify(result),/[\\/]/);
    assert.ok(fs.existsSync(path.join(target??original,result.name)));
  }
});
test('successful file events carry the receipt once, while another partition gets no file details',async t=>{
  const {url}=await sidecar(t,sandbox(t));
  async function post(route,args) {
    const res=await fetch(url+'/api/'+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args)});
    assert.ok(res.ok);
    return res.json();
  }
  const args={partition:'chat',files:[{name:'memo.txt',data:'YQ=='}],operation_id:'first'};
  const {items}=await post('vault/swallow',args);
  const pet=async partition=>(await post('pet/state',{partition})).pet;
  const first=await pet('chat');
  assert.equal(first.operationId,'first');
  assert.equal(first.fileName,'memo.txt');
  assert.equal(first.eventId,first.id);
  assert.equal((await pet('work')).fileName,undefined);
  await post('vault/swallow',args);
  assert.deepEqual(await pet('chat'),first);
  await post('vault/spit',{id:items[0].id,partition:'chat',operation_id:'second'});
  assert.equal((await pet('chat')).bubble,'已放回桌面');
  assert.equal((await pet('work')).restoreHint,undefined);
  await post('vault/swallow',args);
  assert.equal((await pet('chat')).operationId,'second');
});

test('card effects keep the sky star export, retire star bursts, truncate names and clear the toolbar',()=>{
  assert.equal(typeof star,'function');
  const labels=[],rects=[];
  const ctx=new Proxy({
    roundRect(...args){rects.push(args);},
    measureText(text){return {width:Array.from(text).length*12};},
    fillText(text){labels.push(text);}
  },{get:(obj,key)=>obj[key]??(()=>{})});
  const fx=new Effects({getContext:()=>ctx});
  fx.resize({...view,width:320,safeTopRight:{x:100,y:0,width:220,height:80}},1);
  const face={x:285,y:60,gap:21,top:0,mouth:{x:250,y:110}};
  const paint=(pose,revision)=>fx.render({pose,revision,scale:1,t:revision,y:500},face,.1);
  fx.startFeedCard('C:\\hidden\\a-long-very-private-report.pdf');
  paint('eating',1);
  assert.ok(labels.includes('PDF'));
  assert.ok(labels.some(s=>s.endsWith('…')));
  assert.ok(labels.every(s=>!s.includes('hidden')));
  fx.startSpitCard('test.txt','原目录');
  paint('spit_proud',2);
  assert.ok(labels.includes('已放回原目录'));
  const [x,y,w]=rects.find(r=>r[3]===39);
  assert.ok(y>80 || x+w<100);
  fx.startSpitCard('','C:\\secret');
  paint('dizzy',3);
  assert.ok(labels.every(s=>!s.includes('secret')));
  assert.equal(fx.particles.length,0);
  paint('spit_proud',4);
  assert.equal(fx.card,null,'a proud tap alone must not create a returned-file card');
  fx.render({pose:'spit_proud',revision:5,scale:1,t:5,y:500,
    fileEvent:{fileName:'星图.txt',restoreHint:'桌面'}},face,.1);
  assert.equal(fx.card.name,'星图.txt');
  assert.ok(labels.includes('已放回桌面'));
  paint('spit_proud',6);
  assert.equal(fx.card,null,'a subsequent proud tap must clear a stale file receipt');
  const source=fs.readFileSync(new URL('../../sidecars/nekogravity/renderer/fx.js',import.meta.url),'utf8');
  assert.equal(source.match(/\bstar\s*\(/g)?.length,1);
  assert.doesNotMatch(source,/emit\(['"]star/);
});

function fakeBrowser(t) {
  const doc=new EventTarget(),videos=[];
  const listeners=new Map();
  let reads=0,serial=0;
  const context={
    setTransform(){},drawImage(){},
    getImageData(){
      reads++;
      const data=new Uint8ClampedArray(16*16*4);
      data[(2*16+3)*4+3]=255;
      return {data};
    }
  };
  const canvas=()=>Object.assign(new EventTarget(),{getContext:()=>context});
  Object.assign(doc,{baseURI:'http://localhost/',hidden:false,createElement(tag){
    if (tag==='canvas') return canvas();
    assert.equal(tag,'video');
    const v={videoWidth:16,videoHeight:16,readyState:3,
      play:()=>Promise.resolve(),pause(){},load(){},removeAttribute(){delete this.src;},
      requestVideoFrameCallback(fn){listeners.set(++serial,fn);return serial;},
      cancelVideoFrameCallback(id){listeners.delete(id);}
    };
    videos.push(v);
    return v;
  }});
  globalThis.document=doc;
  t.after(()=>{doc.rig?.dispose();delete globalThis.document;});
  return {doc,videos,canvas:canvas(),context,reads:()=>reads,listeners,
    decode(job,time=0){
      const id=job.callback,fn=listeners.get(id);
      listeners.delete(id);
      fn(performance.now(),{mediaTime:time});
    }};
}
const manifest={version:1,canvas:{width:16,height:16,cx:8,feetY:14,refHeight:12},
  clips:Object.fromEntries(['idle','walk','drag'].map(name=>[name,{file:name+'.webm',fps:24,
    loop:true,anchor:name==='drag'?'grip':'feet',grip:[4,4],mouth:[8,6]}]))};
const position={x:80,y:100,scale:1,pose:'idle',revision:1};

test('one cached full-resolution pixel survives coarse mask, anchor, mirror, scale and translation at DPR 1',t=>{
  const b=fakeBrowser(t);
  const surface=new RigidSurface(b.canvas,{force2D:true,dpr:1});
  surface.resize({...view,videoScale:2});
  assert.equal(b.canvas.width,view.width);
  const frame={...manifest.canvas,video:true,eyeY:5,gap:3,top:0,anchor:'grip',grip:[4,4],mouth:[8,6],
    mask:alphaMap(b.context,16,16)};
  surface.draw(frame,{...position,grip:{x:80,y:100},mirror:true});
  assert.equal(surface.opaqueAt(81,97),true);
  assert.equal(surface.opaqueAt(79,97),false);
  assert.equal(surface.opaqueAt(0,0),false);
  for (let i=0;i<200;i++) assert.equal(surface.opaqueAt(81,95),false);
  assert.equal(b.reads(),1);
  surface.draw(frame,{...position,captured:true});
  assert.ok(surface.opaqueAt(-50,0));
  surface.dispose();
  assert.equal(surface.opaqueAt(81,97),false);
});
test('delayed play, cancelled frame, stale callback, hidden page, loop accounting and disposal',async t=>{
  const b=fakeBrowser(t);
  const rig=new VideoRig(b.canvas,{force2D:true}).load('/fixtures/art_webm/',manifest);
  b.doc.rig=rig;
  rig.resize({...view,videoScale:1},1);
  assert.equal(b.videos.length,2);
  assert.ok(b.videos.every(v=>v.muted && v.playsInline && v.preload==='auto'));
  const render=pose=>rig.render({...position,pose});
  render('idle');
  await Promise.resolve();
  b.decode(rig.pending);
  render('idle');
  assert.equal(rig.getStats().activeClip,'idle');
  const old=rig.front;
  render('walk_a');
  const stale=b.listeners.get(rig.pending.callback),id=rig.requestId;
  render('walk_b');
  assert.equal(rig.requestId,id);
  const play=Promise.withResolvers();
  rig.pending.slot.v.play=()=>play.promise;
  render('drag');
  stale(0,{mediaTime:0});
  assert.equal(b.reads(),1);
  b.decode(rig.pending);
  render('drag');
  assert.equal(rig.front,old);
  play.resolve();
  await Promise.resolve();
  render('drag');
  assert.equal(old.slot.v.src,undefined);
  assert.equal(rig.getStats().activeClip,'drag');
  assert.ok(rig.getStats().alphaVerified);
  b.decode(rig.front,.25); render('drag');
  b.decode(rig.front,0); render('drag');
  for (let i=0;i<40;i++) render('drag');
  // Only the first frame of each clip reads pixels for alpha verification; subsequent frames sample lazily on opaqueAt().
  assert.equal(b.reads(),2);
  assert.equal(rig.getStats().loopCount,1);
  assert.equal(rig.getStats().presentedVideoFrames,4);
  b.doc.hidden=true;
  b.doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(b.listeners.size,0);
  b.doc.hidden=false;
  b.doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(b.listeners.size,1);
  const late=b.listeners.get(rig.front.callback);
  rig.dispose();
  late(0,{mediaTime:.5});
  assert.equal(b.reads(),2);
  assert.equal(b.listeners.size,0);
  assert.ok(b.videos.every(v=>!v.src));
});
test('play rejection, timeout and decoding errors fall back once, not once per render',async t=>{
  const b=fakeBrowser(t);
  const rig=new VideoRig(b.canvas,{force2D:true,timeoutMs:15}).load('/fixtures/art_webm/',manifest);
  b.doc.rig=rig;
  rig.resize(view,1);
  const fallback=()=>({name:'idle',scale:1,cx:8,feetY:14,eyeY:4,gap:2,mouth:[8,6],top:0,mask:alphaMap(b.context,16,16)});
  const paint=pose=>rig.render({...position,pose},fallback);
  b.videos[0].play=()=>Promise.reject(Error('denied'));
  paint('idle'); await Promise.resolve();paint('idle');
  assert.equal(rig.error.message,'denied');
  assert.equal(rig.requestId,1);
  b.videos[0].play=()=>Promise.resolve();
  paint('walk_a');
  await new Promise(resolve=>setTimeout(resolve,40));
  paint('walk_b');
  assert.match(rig.error.message,/超时/);
  paint('drag');
  rig.pending.slot.v.onerror();
  paint('drag');
  assert.equal(rig.requestId,3);
  assert.equal(rig.getStats().activeMode,'static_fallback');
  assert.equal(rig.getStats().presentedVideoFrames,0);
  assert.equal(rig.getStats().alphaVerified,false);
  assert.equal(b.listeners.size,0);
  assert.deepEqual(Object.keys(rig.getStats()).sort(),['activeClip','activeMode','alphaVerified',
    'decodedVideoFps','droppedFrames','loopCount','loopGapMs','presentedVideoFrames','renderFps','switchLatencyMs']);
  for (const name of ['load','resize','render','opaqueAt','dispose','getStats','setMediaBase'])
    assert.equal(typeof Rig.prototype[name],'function');
});

test('loadeddata fallback waits for rAF, reuses identical frames, and cancels a waiting tick',async t=>{
  const b=fakeBrowser(t);
  const callbacks=new Map();
  let id=0;
  globalThis.requestAnimationFrame=fn=>{callbacks.set(++id,fn);return id;};
  globalThis.cancelAnimationFrame=key=>callbacks.delete(key);
  t.after(()=>{delete globalThis.requestAnimationFrame;delete globalThis.cancelAnimationFrame;});
  const rig=b.doc.rig=new VideoRig(b.canvas,{force2D:true}).load('/fixtures/art_webm/',manifest);
  for (const v of b.videos) {
    delete v.requestVideoFrameCallback;
    v.readyState=0;
    v.currentTime=0;
  }
  rig.resize({...view,videoScale:1},1);
  rig.render(position);
  await Promise.resolve();
  assert.equal(callbacks.size,0);
  const v=rig.pending.slot.v;
  v.readyState=2;
  v.onloadeddata();
  assert.equal(rig.getStats().presentedVideoFrames,0);
  function tick() {
    const fn=callbacks.get(id);
    callbacks.delete(id);
    fn();
    rig.render(position);
  }
  tick();tick();
  assert.equal(b.reads(),1);
  v.currentTime=.043;
  tick();
  assert.equal(rig.getStats().presentedVideoFrames,2);
  rig.dispose();
  assert.equal(callbacks.size,0);
});
test('loop seek bridges only the confirmed first frame and never shows a stale tail',async t=>{
  const b=fakeBrowser(t);
  const rig=b.doc.rig=new VideoRig(b.canvas,{force2D:true}).load('/fixtures/art_webm/',
    {...manifest,clips:{idle:{...manifest.clips.idle,frames:8}}});
  rig.resize({...view,videoScale:1},1);
  rig.render(position);
  await Promise.resolve();
  b.decode(rig.pending,0);
  rig.render(position);
  b.decode(rig.front,7/24);
  rig.render(position);
  rig.front.lastAt-=48;
  rig.render(position);
  assert.equal(rig.getStats().loopCount,1);
  assert.equal(rig.surface.frame.time,0);
  rig.render(position);
  assert.equal(rig.surface.frame.time,0);
  b.decode(rig.front,0);
  rig.render(position);
  assert.equal(rig.getStats().presentedVideoFrames,3);
  b.decode(rig.front,1/24);
  rig.render(position);
  assert.equal(rig.surface.frame.time,1/24);
  assert.equal(rig.getStats().loopCount,1);
});
test('metadata alone cannot mark an opaque or empty video as verified',async t=>{
  const b=fakeBrowser(t);
  const rig=b.doc.rig=new VideoRig(b.canvas,{force2D:true}).load('/fixtures/art_webm/',manifest);
  rig.resize(view,1);
  for (const [pose,alpha] of [['idle',255],['drag',0]]) {
    b.context.getImageData=()=>({data:new Uint8ClampedArray(16*16*4).fill(alpha)});
    rig.render({...position,pose});
    await Promise.resolve();
    b.decode(rig.pending);
    assert.match(rig.error.message,/透明区或主体/);
    assert.equal(rig.getStats().alphaVerified,false);
    assert.equal(rig.getStats().presentedVideoFrames,0);
  }
});
test('VideoRig.resolveClip and render follow manifest.aliases order, prefer direct clips, and fall back statically when missing',async t=>{
  const b=fakeBrowser(t);
  const clip=(name)=>({file:name+'.webm',fps:24,loop:true,anchor:'feet',grip:[4,4],mouth:[8,6]});
  const fallback=()=>({name:'idle',scale:1,cx:8,feetY:14,eyeY:4,gap:2,mouth:[8,6],top:0,mask:alphaMap(b.context,16,16)});
  const withAliases={
    ...manifest,
    clips:{...manifest.clips,petting:clip('petting')},
    aliases:{coaxed:['petting','happy','idle'],petting:['idle'],shy:['happy','idle'],orphan:['missing_a','missing_b']}
  };
  const rig=b.doc.rig=new VideoRig(b.canvas,{force2D:true}).load('/fixtures/art_webm/',withAliases);
  rig.resize({...view,videoScale:1},1);
  // (a) Ordered alias resolution: coaxed -> petting (first existing), shy -> idle (skips missing happy)
  assert.equal(rig.resolveClip('coaxed')[0],'petting');
  assert.equal(rig.resolveClip('shy')[0],'idle');
  rig.render({...position,pose:'coaxed'},fallback);
  await Promise.resolve();
  b.decode(rig.pending,0);
  rig.render({...position,pose:'coaxed'},fallback);
  assert.equal(rig.getStats().activeClip,'petting');
  // (b) Direct clip in manifest.clips takes priority over alias entry for the same name
  assert.equal(rig.resolveClip('petting')[0],'petting');
  assert.equal(rig.resolveClip('petting')[1],withAliases.clips.petting);
  // Switching to shy skips missing 'happy' and renders 'idle'
  rig.render({...position,pose:'shy'},fallback);
  await Promise.resolve();
  b.decode(rig.pending,0);
  rig.render({...position,pose:'shy'},fallback);
  assert.equal(rig.getStats().activeClip,'idle');
  // (c) Missing alias candidates or manifest without aliases fall back to static_fallback
  assert.deepEqual(rig.resolveClip('orphan'),['orphan',undefined]);
  let fallbackCalls=0;
  const countFallback=()=>{fallbackCalls++;return fallback();};
  rig.render({...position,pose:'orphan'},countFallback);
  assert.equal(rig.failed,true);
  assert.equal(rig.getStats().activeMode,'static_fallback');
  assert.equal(fallbackCalls,1);
  const noAliasRig=new VideoRig(b.canvas,{force2D:true}).load('/fixtures/art_webm/',manifest);
  noAliasRig.resize({...view,videoScale:1},1);
  assert.deepEqual(noAliasRig.resolveClip('coaxed'),['coaxed',undefined]);
  noAliasRig.render({...position,pose:'coaxed'},countFallback);
  assert.equal(noAliasRig.failed,true);
  assert.equal(noAliasRig.getStats().activeMode,'static_fallback');
  assert.equal(fallbackCalls,2);
  noAliasRig.dispose();
});

test('bodySquash compresses around the feet anchor and hit-tests the deformed frame',t=>{
  const b=fakeBrowser(t);
  const surface=new RigidSurface(b.canvas,{force2D:true,dpr:1});
  surface.resize({...view,videoScale:1});
  const mask=alphaMap(b.context,16,16);
  const frame={name:'idle',scale:1,cx:8,feetY:14,eyeY:4,gap:2,top:0,mouth:[8,6],
    anchor:'feet',seat:[8,14],mask};
  const pose={x:80,y:100,scale:1};
  surface.draw(frame,{...pose,bodySquash:0});
  const upright=surface.rect;
  assert.ok(Math.abs(upright.top+frame.feetY*upright.sy-pose.y)<1e-9);
  surface.draw(frame,{...pose,bodySquash:-0.2});
  const squashed=surface.rect;
  assert.ok(Math.abs(squashed.top+frame.feetY*squashed.sy-pose.y)<1e-9);
  assert.ok(squashed.height<upright.height);
  assert.ok(squashed.width>upright.width);
  assert.ok(Math.abs(squashed.sy-upright.sy*0.8)<1e-9);
  assert.ok(Math.abs(squashed.sx-upright.sx/Math.sqrt(0.8))<1e-9);
  const hitX=squashed.left+3.5*squashed.sx,hitY=squashed.top+2.5*squashed.sy;
  assert.equal(surface.opaqueAt(hitX,hitY),true);
  const oldX=upright.left+3.5*upright.sx,oldY=upright.top+2.5*upright.sy;
  assert.equal(surface.opaqueAt(oldX,oldY),false);
  surface.dispose();
});
test('clip switches crossfade for 180ms on Canvas2D then return to a single copy draw',t=>{
  const ops=[];
  const makeCanvas=label=>{
    const canvas=new EventTarget();
    canvas.width=canvas.height=0;
    const ctx={
      globalAlpha:1,globalCompositeOperation:'source-over',transform:[1,0,0,1,0,0],
      setTransform(...m){this.transform=m;ops.push({name:label,op:'setTransform',args:m});},
      clearRect(...args){ops.push({name:label,op:'clearRect',args});},
      drawImage(image,...args){ops.push({name:label,op:'drawImage',image,args,
        alpha:this.globalAlpha,composite:this.globalCompositeOperation,transform:[...this.transform]});}
    };
    canvas.getContext=type=>type==='2d'?ctx:null;
    return canvas;
  };
  const main=makeCanvas('main'),created=[];
  const doc={hidden:false,createElement(tag){
    assert.equal(tag,'canvas');
    const canvas=makeCanvas('snap');
    created.push(canvas);
    return canvas;
  }};
  const realDocument=globalThis.document,realNow=performance.now;
  let now=1000;
  globalThis.document=doc;
  performance.now=()=>now;
  t.after(()=>{
    performance.now=realNow;
    if (realDocument===undefined) delete globalThis.document;
    else globalThis.document=realDocument;
  });
  const surface=new RigidSurface(main,{force2D:true,dpr:1});
  surface.resize(view,1);
  const mask={width:16,height:16,cols:2,cells:new Uint8Array(4),alpha:new Uint8Array(256)};
  mask.cells[0]=1; mask.alpha[2*16+3]=255;
  const frame=(name,id)=>({name,image:{id,width:16,height:16},mask,scale:1,cx:8,feetY:14,
    eyeY:4,gap:2,top:0,mouth:[8,6],anchor:'feet',seat:[8,14]});
  const a=frame('idle','A'),b=frame('walk','B');
  const p={x:80,y:100,scale:1};
  assert.equal(surface.crossfadeMs,180);
  surface.draw(a,p);
  assert.equal(surface.stats.activeClip,'idle');
  ops.length=0; now=1100;
  surface.draw(b,p);
  assert.equal(surface.stats.activeClip,'walk');
  assert.equal(surface.frame,b);
  assert.equal(surface.transition.duration,180);
  assert.equal(surface.transition.startAt,1100);
  assert.equal(surface.transition.prevFrame.name,'idle');
  assert.equal(surface.transition.prevFrame.snapId,1);
  assert.equal(surface.transition.prevFrame.image,created[0]);
  assert.equal(created.length,1);
  const snapDraw=ops.find(o=>o.name!=='main'&&o.op==='drawImage');
  assert.ok(snapDraw);
  assert.equal(snapDraw.image.id,'A');
  assert.equal(snapDraw.composite,'copy');
  let draws=ops.filter(o=>o.name==='main'&&o.op==='drawImage');
  let clears=ops.filter(o=>o.name==='main'&&o.op==='clearRect');
  assert.equal(clears.length,1);
  assert.deepEqual(clears[0].args,[0,0,main.width,main.height]);
  assert.equal(draws.length,2);
  assert.equal(draws[0].image,created[0]);
  assert.equal(draws[0].alpha,1);
  assert.equal(draws[0].composite,'source-over');
  assert.equal(draws[1].image,b.image);
  assert.equal(draws[1].alpha,0);
  assert.equal(draws[1].composite,'lighter');
  ops.length=0; now=1190;
  surface.draw(b,p);
  draws=ops.filter(o=>o.name==='main'&&o.op==='drawImage');
  assert.equal(draws.length,2);
  assert.equal(draws[0].image,created[0]);
  assert.ok(Math.abs(draws[0].alpha-.5)<1e-12);
  assert.equal(draws[0].composite,'source-over');
  assert.equal(draws[1].image,b.image);
  assert.ok(Math.abs(draws[1].alpha-.5)<1e-12);
  assert.equal(draws[1].composite,'lighter');
  assert.ok(surface.transition);
  assert.equal(surface.stats.activeClip,'walk');
  ops.length=0; now=1281;
  surface.draw(b,p);
  assert.equal(surface.transition,null);
  draws=ops.filter(o=>o.name==='main'&&o.op==='drawImage');
  clears=ops.filter(o=>o.name==='main'&&o.op==='clearRect');
  assert.equal(clears.length,0);
  assert.equal(draws.length,1);
  assert.equal(draws[0].image,b.image);
  assert.equal(draws[0].alpha,1);
  assert.equal(draws[0].composite,'copy');
  ops.length=0; now=1300;
  surface.draw(frame('drag','C'),p);
  assert.equal(created.length,1);
  assert.equal(surface.transition.prevFrame.snapId,2);
  surface.dispose();
  assert.equal(surface.transition,null);
  assert.equal(surface.prevCanvas,null);
});

test('WP1: VideoRig lazily samples downsampled hit mask only inside bodyBox and caches per frame',async t=>{
  const b=fakeBrowser(t);
  const bigCanvas={width:640,height:960,cx:320,feetY:916,refHeight:710};
  const bigManifest={version:1,canvas:bigCanvas,clips:{
    idle:{file:'idle.webm',fps:24,loop:true,anchor:'feet',mouth:[320,340],bodyBox:[100,160,440,750]},
  }};
  let lastDims=null;
  b.context.getImageData=(x,y,w,h)=>{
    lastDims=[w,h];
    const data=new Uint8ClampedArray(w*h*4);
    data[Math.floor(h/2)*w*4+Math.floor(w/2)*4+3]=255;
    return {data};
  };
  let sampleReads=0;
  const origGet=b.context.getImageData;
  b.context.getImageData=(...args)=>{ sampleReads++; return origGet(...args); };
  const rig=b.doc.rig=new VideoRig(b.canvas,{force2D:true}).load('/fixtures/art_webm/',bigManifest);
  for (const v of b.videos) { v.videoWidth=640; v.videoHeight=960; }
  rig.resize({width:640,height:960,floor:916,scale:1,videoScale:1},1);
  rig.render({...position,x:320,y:916,pose:'idle'});
  await Promise.resolve();
  b.decode(rig.pending,0);
  rig.render({...position,x:320,y:916,pose:'idle'});
  assert.equal(sampleReads,1);
  assert.deepEqual(lastDims,[160,240]);
  // Subsequent frame skips getImageData entirely until opaqueAt hits bodyBox.
  b.decode(rig.front,1/24);
  rig.render({...position,x:320,y:916,pose:'idle'});
  assert.equal(sampleReads,1);
  assert.equal(rig.opaqueAt(10,10),false);
  assert.equal(sampleReads,1);
  // Hitting inside bodyBox resolves once and caches for repeated queries on the same frame.
  assert.equal(rig.opaqueAt(320,480),true);
  assert.equal(sampleReads,2);
  assert.equal(rig.opaqueAt(320,480),true);
  assert.equal(rig.opaqueAt(120,200),false);
  assert.equal(sampleReads,2);
});

test('WP1: serveMedia emits ETag + private cache headers and answers If-None-Match with 304',async t=>{
  const dir=sandbox(t);
  mediaFiles(dir);
  const server=http.createServer((req,res)=>{
    if (!serveMedia(req,res,{fixturesDir:dir})) res.writeHead(404).end();
  });
  const base=await listen(t,server);
  const first=await fetch(base+prefix+'idle.webm');
  assert.equal(first.status,200);
  const etag=first.headers.get('etag');
  assert.ok(etag && etag.startsWith('W/"'));
  assert.equal(first.headers.get('cache-control'),'private, max-age=86400');
  assert.equal(await first.text(),'0123456789');
  const cached=await fetch(base+prefix+'idle.webm',{headers:{'If-None-Match':etag}});
  assert.equal(cached.status,304);
  assert.equal(cached.headers.get('etag'),etag);
  assert.equal(await cached.text(),'');
  // Range request bypasses 304 and still returns 206 partial content.
  const partial=await fetch(base+prefix+'idle.webm',{headers:{'If-None-Match':etag,Range:'bytes=0-3'}});
  assert.equal(partial.status,206);
  assert.equal(await partial.text(),'0123');
});

test('WP1: Behavior skips 16 dead v1 mesh springs in video mode while keeping bodySquash physics',()=>{
  const a=new Behavior(view,{clips:{idle:{},walk:{stridePx:160,cycleFrames:48}}});
  a.springs.bodySquash.impulse(-0.5);
  for (let i=0;i<60;i++) a.update(1/60);
  assert.equal(a.springs.hairL.x,0);
  assert.equal(a.springs.tail.x,0);
  assert.equal(a.springs.ahoge.x,0);
  assert.equal(a.springs.skirt.x,0);
  assert.notEqual(a.springs.bodySquash.x,0);
});

test('WP1: Rig preloads only default idle static art and lazily loads fallback poses on demand',async t=>{
  const b=fakeBrowser(t);
  const loadedUrls=[];
  const origImage=globalThis.Image, origFetch=globalThis.fetch;
  globalThis.Image=class {
    set src(u){ this._src=String(u); loadedUrls.push(this._src); }
    get src(){ return this._src; }
    decode(){ return Promise.resolve(); }
  };
  const rigJson={
    idle:{size:[16,16],eyes:[[4,4],[12,4]],ahoge:[8,1],earL:[2,2],earR:[14,2],neckY:8,skirtRange:[10,14]},
    happy:{size:[16,16],eyes:[[4,4],[12,4]],ahoge:[8,1],earL:[2,2],earR:[14,2],neckY:8,skirtRange:[10,14]},
    working:{size:[16,16],eyes:[[4,4],[12,4]],ahoge:[8,1],earL:[2,2],earR:[14,2],neckY:8,skirtRange:[10,14]},
  };
  globalThis.fetch=async url=>{
    if (String(url).endsWith('rig.json')) return {ok:true,json:async()=>rigJson};
    return {ok:false,status:404};
  };
  t.after(()=>{ globalThis.Image=origImage; globalThis.fetch=origFetch; });
  const rig=new Rig(b.canvas,{force2D:true});
  t.after(()=>rig.dispose());
  await rig.load('/skins/gemini-chibi/',{manifest:undefined});
  rig.resize(view,1);
  assert.deepEqual(loadedUrls,['http://localhost/skins/gemini-chibi/art/idle.webp']);
  assert.deepEqual([...rig.poses.keys()],['idle']);
  // Rendering a non-default pose in static fallback triggers lazy load for that pose only.
  rig.render({...position,pose:'happy'});
  await new Promise(r=>setTimeout(r,10));
  assert.deepEqual(loadedUrls,[
    'http://localhost/skins/gemini-chibi/art/idle.webp',
    'http://localhost/skins/gemini-chibi/art/happy.webp',
  ]);
  assert.equal(rig.poses.has('happy'),true);
  assert.equal(rig.poses.has('working'),false);
});
