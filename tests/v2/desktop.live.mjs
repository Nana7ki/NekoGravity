/**
 * Native Windows acceptance. The real desktop entry runs with the launcher's
 * sanitized options, a disposable profile and a loopback-only CDP test port.
 * No global mouse clicks, keyboard input or changes to the real desktop.
 */
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {startSidecar} from '../../sidecars/nekogravity/server.mjs';
import {findElectron,launchSpec,setupHint} from '../../sidecars/nekogravity/lib/desktop_launcher.mjs';
import {primaryScale,createLedgeProbe} from '../../sidecars/nekogravity/lib/win32_ledges.mjs';
import {AgyRPC} from '../../lib/agy_rpc.mjs';

const base=path.resolve(import.meta.dirname,'../../out');
const fixturesDir=path.join(base,'m1_fixtures/art_webm');
const manifest=JSON.parse(fs.readFileSync(path.join(fixturesDir,'manifest.json'),'utf8'));
const binary=findElectron();
assert.equal(process.platform,'win32','实窗验收需要 Windows 桌面。');
assert.ok(binary,setupHint);
const dir=fs.mkdtempSync(path.join(base,'webm-live-'));
const desktop=path.join(dir,'Desktop');
fs.mkdirSync(desktop);
const profile=path.join(dir,'electron-profile');
const scale=primaryScale();
const pids=new Set(),reports=[];
let child,ended=false,requested=false,forced=false,reason='',auth,exitCode,cdp,debugPort;

// launchDesktop does not pass extra flags or return the child. Reuse its
// launchSpec, including the production desktop directory and both host PIDs.
function launch(config) {
  auth='Bearer '+config.token;
  const {args,options}=launchSpec({...config,binary,scale});
  for (const key of ['TEMP','TMP','TMPDIR','APPDATA','LOCALAPPDATA']) options.env[key]=dir;
  args.push('--fixtures=1','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0');
  child=spawn(binary,args,options);
  if (child.pid) pids.add(child.pid);
  child.stderr.on('data',chunk=>{
    const match=/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(chunk.toString());
    if (match) debugPort=Number(match[1]);
    if (/install_dir_access|Sandboxed processes cannot read/i.test(chunk.toString()))
      reason='Electron 沙箱无法读取运行时目录。';
  });
  child.once('error',err=>{ reason='Electron 启动失败 '+err.code; });
  let probe;
  const closed=new Promise(resolve=>child.once('close',code=>{
    ended=true;
    exitCode=code;
    probe?.close();
    config.onExit(reason);
    resolve();
  }));
  return {
    ledges() {
      if (ended || !child.pid) return [];
      probe??=createLedgeProbe([child.pid,process.pid]);
      return probe.read();
    },
    async stop() {
      requested=true;
      const timer=setTimeout(()=>{ if (!ended) { forced=true; child.kill(); } },5000);
      try { await closed; } finally { clearTimeout(timer); }
    }
  };
}

const app=await startSidecar({dir,desktop,fixturesDir,watch:false,native:false,
  rpc:new AgyRPC({token:'',address:''}),drivers:{launch}});
const baseURL='http://127.0.0.1:'+app.port;
// LiveRuntime publishes only its legacy summary. Observe the same authenticated
// requests in transit, without consuming the body or replacing the handler.
app.server.prependListener('request',(req,res)=>{
  if (!auth || req.headers.authorization!==auth || req.url!=='/api/desktop/pulse') return;
  let raw='';
  req.on('data',chunk=>{ raw+=chunk; });
  res.once('finish',()=>{
    if (res.statusCode!==200) return;
    const report=JSON.parse(raw);
    for (const pid of report.pids) pids.add(pid);
    reports.push(report);
  });
});
async function api(route,data={}) {
  const res=await fetch(baseURL+'/api/'+route,{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(8000)});
  assert.equal(res.status,200,route);
  return res.json();
}
async function until(label,read,ms=6000) {
  const deadline=Date.now()+ms;
  do {
    assert.ok(!ended,reason||'桌宠提前退出 '+exitCode);
    const result=await read();
    if (result) return result;
    await delay(50);
  } while (Date.now()<deadline);
  assert.fail(label+'超时，最后一帧 '+JSON.stringify(reports.at(-1)?.stats));
}
const nextReport=(label,predicate,start=reports.length,ms)=>until(label,
  ()=>reports.slice(start).find(r=>r.ready && r.stats && predicate(r)),ms);

async function connect() {
  const portFile=path.join(profile,'DevToolsActivePort');
  const target=await until('连接本次桌宠窗口',async()=>{
    const port=debugPort || (fs.existsSync(portFile) && parseInt(fs.readFileSync(portFile,'utf8'),10));
    if (!(port>0 && port<65536)) return;
    const res=await fetch('http://127.0.0.1:'+port+'/json/list',{redirect:'error',signal:AbortSignal.timeout(2000)});
    return (await res.json()).find(p=>p.type==='page' && p.url.startsWith(baseURL+'/desktop/desktop_pet.html?') &&
      p.webSocketDebuggerUrl==='ws://127.0.0.1:'+port+'/devtools/page/'+p.id);
  },30000);
  const socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{ socket.close(); reject(Error('连接实窗超时')); },5000);
    socket.onopen=()=>{ clearTimeout(timer); resolve(); };
    socket.onerror=()=>{ clearTimeout(timer); reject(Error('无法连接实窗')); };
  });
  let seq=0;
  function call(method,params={}) {
    return new Promise((resolve,reject)=>{
      const id=++seq;
      const timer=setTimeout(()=>reject(Error(method+' 超时')),5000);
      socket.onmessage=({data})=>{
        const m=JSON.parse(data);
        if (m.id!==id) return;
        clearTimeout(timer);
        if (m.error) reject(Error(m.error.message));
        else resolve(m.result);
      };
      socket.send(JSON.stringify({id,method,params}));
    });
  }
  return {call,close:()=>socket.close(),mouse:(type,{x,y},buttons=0)=>call('Input.dispatchMouseEvent',
    {type,x,y,buttons,button:type==='mouseMoved'?'none':'left',clickCount:type==='mouseMoved'?0:1})};
}

// Inspect the composited page, independently of Rig's decoder counters. Sample
// a shoe near the bottom and an empty point INSIDE the video rectangle.
async function inspectPixels({stats:{rect}}) {
  const {data}=await cdp.call('Page.captureScreenshot',{format:'png',fromSurface:true});
  const result=await cdp.call('Runtime.evaluate',{awaitPromise:true,returnByValue:true,
    expression:'('+readPixels.toString()+')('+JSON.stringify(data)+','+JSON.stringify(rect)+')'});
  assert.ok(!result.exceptionDetails,result.exceptionDetails?.exception?.description);
  const pixels=result.result.value;
  assert.ok(Math.abs(pixels.height-320*scale)<=10*scale,'合成后的主体高度 '+pixels.height);
  assert.ok(pixels.solid && pixels.clear,'没有找到鞋底和透明区');
  return pixels;
}
async function readPixels(data,rect) {
  const image=await createImageBitmap(new Blob([Uint8Array.fromBase64(data)],{type:'image/png'}));
  const {width,height}=image;
  const c=new OffscreenCanvas(width,height).getContext('2d');
  c.drawImage(image,0,0);
  image.close();
  const rgba=c.getImageData(0,0,width,height).data;
  let top=height,bottom=-1,solid;
  for (let i=3;i<rgba.length;i+=4) if (rgba[i]>220) {
    const y=Math.floor((i>>2)/width);
    top=Math.min(top,y);
    bottom=Math.max(bottom,y);
  }
  const y=bottom-Math.round((bottom-top)*.035);
  for (let x=8;x<width-8;x++) {
    const k=(y*width+x)*4+3;
    if (rgba[k]>245 && rgba[k-32]>245 && rgba[k+32]>245) { solid={x,y}; break; }
  }
  const clear={x:Math.round(rect.left+rect.width*.04),y:Math.round(rect.top+rect.height*.4)};
  // The same foreground must remain solid over black and white. Background
  // pixels must pick up each backdrop, including in the padded video region.
  for (const background of ['black','white']) {
    c.globalCompositeOperation='destination-over';
    c.fillStyle=background;
    c.fillRect(0,0,width,height);
    const rgb=({x,y})=>c.getImageData(x,y,1,1).data.subarray(0,3);
    if (!rgb(clear).every(value=>value===(background==='white'?255:0))) throw Error('透明区域合成错误');
    if (solid && !rgb(solid).every((value,i)=>Math.abs(value-rgba[(solid.y*width+solid.x)*4+i])<5))
      throw Error('鞋底合成错误');
    c.putImageData(new ImageData(rgba,width,height),0,0);
  }
  return {height:bottom-top+1,solid,clear};
}

// Check the real WS_EX_TRANSPARENT bit on this process's top-level window.
// Hiding via minimize also exercises the native visibility handlers without
// sending a global hotkey to an unrelated application.
function nativeWindow() {
  const ffi=process.getBuiltinModule('node:ffi'),word=process.arch==='ia32'?'int32':'int64';
  const sig=(...args)=>({arguments:args,return:'int32'});
  const {lib,functions:u}=ffi.dlopen('user32.dll',{
    EnumWindows:sig('pointer',word),IsWindowVisible:sig('pointer'),GetWindowLongW:sig('pointer','int32'),
    GetWindowThreadProcessId:sig('pointer','pointer'),ShowWindowAsync:sig('pointer','int32')
  });
  const buf=Buffer.alloc(4);
  let hwnd;
  const callback=lib.registerCallback(sig('pointer',word),h=>{
    if (u.IsWindowVisible(h) && u.GetWindowThreadProcessId(h,buf) && buf.readUInt32LE()===child.pid) {
      hwnd=h;
      return 0;
    }
    return 1;
  });
  try { u.EnumWindows(callback,word==='int32'?0:0n); }
  finally { lib.unregisterCallback(callback); }
  if (!hwnd) { lib.close(); assert.fail('未找到透明窗'); }
  return {
    passing:()=>!!(u.GetWindowLongW(hwnd,-20)&0x20),
    minimize:()=>u.ShowWindowAsync(hwnd,6),restore:()=>u.ShowWindowAsync(hwnd,9),
    close:()=>lib.close()
  };
}
function checkVideo({stats:s,electron,bounds,scale:dpi},clip) {
  assert.equal(electron,'45.8.2');
  assert.equal(dpi,scale);
  assert.equal(s.logicalHeight,320);
  assert.equal(s.canvasWidth,bounds.width);
  assert.equal(s.canvasHeight,bounds.height);
  assert.equal(s.activeMode,'video');
  assert.equal(s.activeClip,clip);
  assert.equal(s.alphaVerified,true);
  assert.ok(s.presentedVideoFrames>0 && s.renderFps>0 && s.decodedVideoFps>0);
  assert.ok(Number.isSafeInteger(s.requestId) && s.requestId>0);
  for (const key of ['loopCount','loopGapMs','droppedFrames','switchLatencyMs'])
    assert.ok(Number.isFinite(s[key]) && s[key]>=0,key);
  const visible=Math.abs(s.rect.height)*manifest.clips.idle.bodyBox[3]/manifest.canvas.height;
  assert.ok(Math.abs(visible-320*dpi)<1,'DPI 缩放重复或缺失');
}
const express=action=>api('pet/express',{partition:'chat',action});
async function checkPlayback() {
  await express('idle');
  const idle=await nextReport('idle 视频',r=>r.stats.activeClip==='idle' && r.stats.decodedVideoFps>0);
  checkVideo(idle,'idle');
  const start=reports.length;
  await express('walk');
  const first=await nextReport('walk 视频',r=>r.stats.activeClip==='walk',start);
  checkVideo(first,'walk');
  assert.notEqual(idle.stats.requestId,first.stats.requestId);
  let last=first.stats;
  const samples=[];
  let index=reports.indexOf(first);
  // Every observed pulse must belong to the same decoder job across two seams.
  while (samples.length<4 || last.loopCount<first.stats.loopCount+2) {
    const report=await nextReport('连续行走',()=>true,index);
    index=reports.indexOf(report)+1;
    checkVideo(report,'walk');
    const {stats}=report;
    assert.equal(stats.requestId,first.stats.requestId,'行走中途重启');
    if (samples.length) assert.ok(stats.presentedVideoFrames>last.presentedVideoFrames,'视频未推进');
    assert.ok(stats.loopCount>=last.loopCount);
    if (stats.loopCount>last.loopCount) assert.ok(stats.loopGapMs>0);
    last=stats;
    const state=await api('pet/state');
    assert.ok(state.desktopPet && state.running && !ended,state.message||'桌宠提前退出。');
    assert.ok(state.fps>0 && state.scale>0 && state.display && state.ledgeCount>=0);
    samples.push(state.fps);
    console.log(JSON.stringify({display:state.display,scale:state.scale,ledges:state.ledgeCount,...stats}));
    assert.ok(samples.length<=12,'循环没有连续推进');
  }
  assert.ok(samples.length>=4,'没有收到连续的桌面渲染数据。');
}
async function checkInput(win) {
  await express('idle');
  const idle=await nextReport('回到待机',r=>r.stats.activeClip==='idle');
  checkVideo(idle,'idle');
  const {solid,clear,height}=await inspectPixels(idle);
  console.log(JSON.stringify({height,scale,solid,clear}));
  async function move(point,passing) {
    await cdp.mouse('mouseMoved',point);
    await nextReport('像素命中',r=>r.ignoreMouseEvents===passing && !r.captured);
    assert.equal(win.passing(),passing,'原生窗穿透状态不符');
  }
  await move(clear,true);
  await express('idle');
  await move(solid,false);
  await cdp.mouse('mousePressed',solid,1);
  await cdp.mouse('mouseMoved',clear,1);
  const drag=await nextReport('实心拖起',r=>r.captured && r.stats.activeClip==='drag');
  checkVideo(drag,'drag');
  assert.ok(!drag.ignoreMouseEvents && !win.passing());
  await cdp.mouse('mouseReleased',clear);
  await cdp.mouse('mouseMoved',{x:2,y:2});
  await nextReport('松开后穿透',r=>!r.captured && r.ignoreMouseEvents);
  assert.ok(win.passing());
  win.minimize();
  try {
    const hidden=await nextReport('隐藏',r=>r.hidden);
    assert.ok(hidden.ignoreMouseEvents && !hidden.captured && win.passing());
  } finally { win.restore(); }
  await nextReport('恢复',r=>!r.hidden);
  await express('idle');
  const resumed=await nextReport('恢复解码',r=>r.stats.activeClip==='idle' &&
    r.stats.decodedVideoFps>0 && r.stats.presentedVideoFrames>drag.stats.presentedVideoFrames);
  checkVideo(resumed,'idle');
}

// Chromium helpers can outlive their parent (or be omitted by getAppMetrics).
// Follow only parent-PID links rooted at our child, even after it has exited.
function remainingProcesses() {
  const ffi=process.getBuiltinModule('node:ffi');
  const read={arguments:['pointer','pointer'],return:'int32'};
  const {lib,functions:k}=ffi.dlopen('kernel32.dll',{
    CreateToolhelp32Snapshot:{arguments:['uint32','uint32'],return:'pointer'},
    Process32FirstW:read,Process32NextW:read,
    CloseHandle:{arguments:['pointer'],return:'int32'}
  });
  const tree=new Map();
  const snapshot=k.CreateToolhelp32Snapshot(2,0);
  try {
    const x86=process.arch==='ia32';
    const row=Buffer.alloc(x86?556:568); // PROCESSENTRY32W
    row.writeUInt32LE(row.length);
    assert.ok(k.Process32FirstW(snapshot,row),'无法核验进程树');
    do {
      tree.set(row.readUInt32LE(8),row.readUInt32LE(x86?24:32));
    } while (k.Process32NextW(snapshot,row));
  } finally { k.CloseHandle(snapshot); lib.close(); }
  for (const pid of tree.keys()) {
    const chain=new Set();
    let parent=pid;
    while (tree.has(parent) && !pids.has(parent) && !chain.has(parent)) {
      chain.add(parent);
      parent=tree.get(parent);
    }
    if (pids.has(parent)) for (const id of chain) pids.add(id);
  }
  return [...pids].filter(pid=>tree.has(pid));
}
async function closeSidecar() {
  for (let attempt=0;;attempt++) {
    try { return await app.close(); }
    catch (err) {
      // A transient Windows sharing violation here precedes closing SQLite.
      if (attempt>=4 || err.path!==path.join(dir,'runtime.json') ||
          !['EPERM','EBUSY','EACCES'].includes(err.code)) throw err;
      await delay(100*(attempt+1));
    }
  }
}
let passed=false,win,failure;
try {
  const initial=await api('mode',{desktopPet:true,agyOverlay:false});
  assert.ok(initial.desktopPet,initial.message);
  await nextReport('桌宠启动',()=>true,0,32000);
  cdp=await connect();
  win=nativeWindow();
  await checkPlayback();
  await checkInput(win);
  cdp.close();
  assert.ok(remainingProcesses().length>1,'未观察到 Electron 子进程');
  assert.equal((await api('mode',{desktopPet:false,agyOverlay:false})).mode,'sidecar_panel');
  assert.ok(requested && ended,'未观察到桌宠关闭。');
  assert.ok(!forced && exitCode===0,'Electron 未优雅退出');
  assert.ok(pids.size>1 && pids.has(child.pid),'未采集到 Electron 子进程');
  for (let i=0;i<50 && remainingProcesses().length;i++) await delay(100);
  assert.deepEqual(remainingProcesses(),[],'Electron 仍有残留进程');
  console.log('Electron 退出，已核对 '+pids.size+' 个进程。');
  passed=true;
} catch (error) {
  failure=error;
  throw error;
} finally {
  win?.close();
  cdp?.close();
  if (!passed) console.error('保留隔离验收目录 '+path.basename(dir));
  try { await closeSidecar(); }
  catch (error) {
    if (failure) throw new AggregateError([failure,error],'实窗验收及侧车关闭失败');
    throw error;
  }
  if (passed && path.dirname(dir)===base) fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});
}
