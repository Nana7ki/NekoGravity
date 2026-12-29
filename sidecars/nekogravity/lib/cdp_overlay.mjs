import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const worldName='nekogravity-pet', binding='__nekoSend';
const here=path.resolve(import.meta.dirname,'..');
export function profileDirectory({platform=process.platform,env=process.env,home=homedir()}={}) {
  const base=platform==='win32'?env.APPDATA||path.join(home,'AppData/Roaming'):
    platform==='darwin'?path.join(home,'Library/Application Support'):env.XDG_CONFIG_HOME||path.join(home,'.config');
  return path.join(base,'Antigravity');
}
export function parsePort(text) {
  const line=text.split(/\r?\n/,1)[0];
  if (!/^[1-9]\d{0,4}$/.test(line) || +line>65535) throw Error('无效的调试端口');
  return +line;
}
export function isAppWindow(t,port) {
  const loop=/^(?:https?|ws):\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[1-9]\d{0,4})?(?:\/|$)/;
  try {
    if (t.type!=='page' || !loop.test(t.url) || !loop.test(t.webSocketDebuggerUrl) ||
        /[\s\\]/.test(t.url+t.webSocketDebuggerUrl)) return false;
    const ws=new URL(t.webSocketDebuggerUrl), page=new URL(t.url);
    return ['http:','https:'].includes(page.protocol) && ws.protocol==='ws:' && +ws.port===port &&
      !ws.search && !ws.hash && /^\/devtools\/page\/[a-zA-Z0-9_-]+$/.test(ws.pathname) &&
      (!t.id || ws.pathname==='/devtools/page/'+t.id);
  } catch { return false; }
}

export async function targets(profile,signal) {
  const port=parsePort(await readFile(path.join(profile,'DevToolsActivePort'),'utf8'));
  const res=await fetch('http://127.0.0.1:'+port+'/json/list',{redirect:'error',
    signal:AbortSignal.any([signal,AbortSignal.timeout(2200)])});
  if (!res.ok) throw Error('调试端口未就绪');
  const list=await res.json();
  return list.filter(t=>isAppWindow(t,port)).slice(0,12);
}

// Compile only our fixed local ESM graph into isolated closures. No host CSP
// changes, external imports, DOM script tags, bearer credentials or file URLs.
export async function overlaySource() {
  const modules=['renderer/springs.js','renderer/behavior.js','renderer/rig.js','renderer/fx.js',
    'renderer/tap_lines.js','desktop/patrol.js','desktop/companion.js'];
  let code='(async()=>{const modules={};\n';
  for (const file of modules) {
    const src=await readFile(path.join(here,file),'utf8');
    const names=[...src.matchAll(/^export (?:async )?(?:const|function|class) (\w+)/gm)].map(m=>m[1]);
    const body=src.replace(/^import (\{[^}]+\}) from '([^']+)';$/gm,(_,vars,spec)=>{
      const dep=path.posix.normalize(path.posix.join(path.posix.dirname(file),spec));
      if (!modules.includes(dep)) throw Error('未知模块');
      return 'const '+vars+'=modules["'+dep+'"];';
    }).replace(/^export /gm,'');
    code+='modules["'+file+'"]=(()=>{\n'+body+'\nreturn {'+names.join(',')+'}})();\n';
  }
  const dir=path.resolve(here,'../../skins/gemini-chibi/art');
  const manifest=JSON.parse(await readFile(path.join(dir,'rig.json'),'utf8'));
  const images={};
  for (const [pose,info] of Object.entries(manifest)) {
    if (!/^(?:[a-z_]+|walk_[1-4])$/.test(pose)) throw Error('无效的动作名');
    for (const prefix of ['',...(info.blink?['blink/']:[]),...(info.tailRect?['tail/','cut/','under/']:[])]) {
      const file=prefix+pose+'.webp';
      images[file]=await readFile(path.join(dir,file),'base64');
    }
  }
  return code+'return ('+bootstrap.toString()+')(modules["desktop/companion.js"],'+
    JSON.stringify({manifest,images})+');})()';
}

async function bootstrap({mountCompanion},assets) {
  globalThis.__neko?.dispose();
  const pending=new Map();
  let seq=0, app, alive=Date.now(), disposed=false;
  const rpc=(route,data={})=>new Promise((resolve,reject)=>{
    const id=++seq;
    pending.set(id,{resolve,reject});
    globalThis.__nekoSend(JSON.stringify({id,route,data}));
  });
  const timer=setInterval(()=>{ if (Date.now()-alive>7500) dispose(); },1500);
  function dispose() {
    if (disposed) return;
    disposed=true;
    clearInterval(timer);
    app?.dispose();
    for (const {reject} of pending.values()) reject(Error('已断开'));
    pending.clear();
    if (globalThis.__neko?.dispose===dispose) delete globalThis.__neko;
  }
  globalThis.__neko={dispose,receive(packet){
    if (app && !app.alive) { dispose(); return false; }
    alive=Date.now();
    if (packet.state) app?.receive(packet.state);
    if (packet.id) {
      const entry=pending.get(packet.id);
      pending.delete(packet.id);
      if (packet.error) entry?.reject(Error(packet.error));
      else entry?.resolve(packet.result);
    }
    return true;
  }};
  try {
    app=await mountCompanion({rpc,assets});
    if (disposed) app.dispose();
    return !disposed;
  } catch (e) { dispose(); throw e; }
}

class Connection {
  pending=new Map();
  seq=0;
  constructor(url,onEvent,onClose) {
    const socket=this.socket=new WebSocket(url);
    this.ready=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.close(),3000);
      socket.onopen=()=>{clearTimeout(timer);resolve();};
      socket.onerror=()=>this.close();
      socket.onclose=()=>{
        clearTimeout(timer);
        reject(Error('CDP 连接失败'));
        for (const cb of this.pending.values()) cb({});
        this.pending.clear();
        onClose();
      };
    });
    socket.onmessage=e=>{
      let m;
      try { m=JSON.parse(e.data); } catch { return; }
      if (m.id) this.pending.get(m.id)?.(m);
      else onEvent(m);
    };
  }
  call(method,params={},timeout=4000) {
    return new Promise((resolve,reject)=>{
      if (this.socket.readyState!==1) return reject(Error('CDP 断开'));
      const id=++this.seq;
      const timer=setTimeout(()=>this.pending.get(id)?.({}),timeout);
      this.pending.set(id,m=>{
        clearTimeout(timer);
        this.pending.delete(id);
        if (!m.result || m.result.exceptionDetails) reject(Error('CDP '+method));
        else resolve(m.result);
      });
      this.socket.send(JSON.stringify({id,method,params}));
    });
  }
  eval(expression,timeout) {
    return this.call('Runtime.evaluate',{expression,contextId:this.context,awaitPromise:true,returnByValue:true},timeout)
      .then(r=>r.result?.value);
  }
  close() { this.socket.close(); }
}

export function startOverlay({profile=profileDirectory(),snapshot,dispatch,report}) {
  const abort=new AbortController();
  let current, busy=false, partition='chat',source;
  function send(c,packet) {
    if (!c?.context) return;
    c.eval('globalThis.__neko?.receive('+JSON.stringify(packet)+')').then(ok=>{
      if (!ok) c.close();
    }).catch(()=>c.close());
  }
  function update() { if (current?.mounted) send(current,{state:snapshot(partition)}); }
  async function event(c,{method,params}) {
    if (!c.context || current!==c || abort.signal.aborted) return;
    if (method==='Runtime.executionContextsCleared' ||
        (method==='Runtime.executionContextDestroyed' && params.executionContextId===c.context)) return c.close();
    if (method!=='Runtime.bindingCalled' || params.name!==binding || params.executionContextId!==c.context ||
        typeof params.payload!=='string' || params.payload.length>24*1024*1024) return;
    let id;
    try {
      const msg=JSON.parse(params.payload);
      id=msg.id;
      if (!Number.isSafeInteger(id) || !['chat','memory/append','pet/express','pet/interact','vault/spit','vault/swallow','subscribe'].includes(msg.route) ||
          (msg.route!=='vault/swallow' && params.payload.length>65536) ||
          !['chat','work'].includes(msg.data.partition)) throw Error();
      if (msg.route==='subscribe') { partition=msg.data.partition; update(); }
      const result=msg.route==='subscribe'?snapshot(partition):await dispatch('/api/'+msg.route,msg.data);
      send(c,{id,result});
    } catch { send(c,{id,error:'这次操作没有完成。'}); }
  }
  async function tick() {
    if (abort.signal.aborted || busy) return;
    if (current?.mounted) return send(current,{});
    busy=true;
    try {
      for (const t of await targets(profile,abort.signal)) {
        if (abort.signal.aborted) break;
        const c=current=new Connection(t.webSocketDebuggerUrl,m=>event(c,m),()=>{
          if (current===c) {
            current=null;
            if (!abort.signal.aborted) report({running:false,message:'AGY 连接中断，正在重连'});
          }
        });
        try {
          await c.ready;
          const {result}=await c.call('Runtime.evaluate',{returnByValue:true,
            expression:'!!(window.__APP_CONFIG__ && document.querySelector(\'script[src="/main.js"]\'))'});
          if (result?.value!==true) continue;
          await c.call('Runtime.enable');
          const {frameTree:{frame}}=await c.call('Page.getFrameTree');
          if (!frame.id || new URL(frame.url).origin!==new URL(t.url).origin) continue;
          c.context=(await c.call('Page.createIsolatedWorld',{frameId:frame.id,worldName})).executionContextId;
          if (!Number.isInteger(c.context)) continue;
          await c.call('Runtime.addBinding',{name:binding,executionContextId:c.context});
          source??=await overlaySource();
          if (abort.signal.aborted || !await c.eval(source,20000) || current!==c) continue;
          c.mounted=true;
          report({running:true,message:''});
          update();
          return;
        } catch { /* Candidate closed, navigated, or lacked WebGL2. */ }
        finally { if (!c.mounted) c.close(); }
      }
    } catch { /* Retry if AGY has not created the active port yet. */ }
    finally { busy=false; }
    if (!abort.signal.aborted) report({running:false,message:'等待 AGY 主窗口，请检查调试端口和 WebGL2'});
  }
  const timer=setInterval(tick,2000);
  tick();
  return {update,async stop(){
    abort.abort();
    clearInterval(timer);
    const c=current;
    current=null;
    if (c?.context) {
      try { await c.eval('globalThis.__neko?.dispose()',750); } catch {}
      try { await c.call('Runtime.removeBinding',{name:binding},500); } catch {}
    }
    c?.close();
  }};
}
