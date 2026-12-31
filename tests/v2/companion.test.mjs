
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {sandbox,root} from './helpers.mjs';
import {profileDirectory,isAppWindow,parsePort,targets,overlaySource} from '../../sidecars/nekogravity/lib/cdp_overlay.mjs';
import {launchSpec,findElectron} from '../../sidecars/nekogravity/lib/desktop_launcher.mjs';
import {parseLedges,createLedgeProbe,primaryScale,isFullscreenApp} from '../../sidecars/nekogravity/lib/win32_ledges.mjs';
import {HOST_POLL_MS,hostGone,monitorHost} from '../../sidecars/nekogravity/desktop/host_liveness.mjs';
import {geometry,usableEdges,Patrol} from '../../sidecars/nekogravity/desktop/patrol.js';
import {Behavior} from '../../sidecars/nekogravity/renderer/behavior.js';
import {wrapBubbleLines} from '../../sidecars/nekogravity/renderer/fx.js';
import {resolveSkyTheme} from '../../sidecars/nekogravity/renderer/sky.js';
import {startSidecar} from '../../sidecars/nekogravity/server.mjs';
import {AgyRPC} from '../../lib/agy_rpc.mjs';

test('CDP profiles, strict port, loopback page and matching debugger endpoint',()=>{
  for (const [platform,base] of [['win32','Roaming'],['darwin','Library/Application Support'],['linux','.config']])
    assert.equal(profileDirectory({platform,home:root,env:{APPDATA:path.join(root,'Roaming')}}),path.join(root,base,'Antigravity'));
  assert.equal(parsePort('9222\r\n/devtools/browser/token'),9222);
  for (const str of ['0',' 1','65536','1e2','12evil','0x12']) assert.throws(()=>parsePort(str));
  const t={id:'A',url:'http://127.0.0.1:1234/project',type:'page',webSocketDebuggerUrl:'ws://localhost:9222/devtools/page/A'};
  assert.ok(isAppWindow(t,9222));
  assert.ok(isAppWindow({...t,url:'https://[::1]:456/'},9222));
  for (const url of ['http://127.0.0.1.evil/','http://user@localhost/','file:///tmp','https://127.1/','http://localhost@evil/'])
    assert.ok(!isAppWindow({...t,url},9222));
  for (const webSocketDebuggerUrl of ['ws://127.0.0.1:9999/devtools/page/A','ws://localhost:9222/devtools/browser/A',
    'ws://evil:9222/devtools/page/A','ws://localhost:9222/devtools/page/B','ws://localhost:9222/devtools/page/A?x'])
    assert.ok(!isAppWindow({...t,webSocketDebuggerUrl},9222));
  assert.ok(!isAppWindow({...t,type:'iframe'},9222));
});
test('real loopback discovery rejects redirects and isolates all bundled rig dependencies',async t=>{
  const dir=sandbox(t);
  const server=http.createServer((req,res)=>res.writeHead(302,{Location:'/other'}).end());
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  fs.writeFileSync(path.join(dir,'DevToolsActivePort'),String(server.address().port));
  await assert.rejects(targets(dir,new AbortController().signal));
  const src=await overlaySource();
  assert.match(src,/attachShadow\(\{mode:'closed'\}\)/);
  assert.match(src,/class Rig /);
  assert.ok(!src.includes('Authorization:'));
  assert.doesNotThrow(()=>new Function(src));
});
test('desktop launcher uses only native executable, removes node flags and AGY credentials',()=>{
  const exe=path.join(root,'fake/electron.exe');
  const env={ELECTRON_RUN_AS_NODE:'1',electron_run_as_node:'1',ANTIGRAVITY_CSRF_TOKEN:'test',
    NODE_OPTIONS:'--inspect',PATH:'path',NEKOGRAVITY_ELECTRON_PATH:exe};
  assert.equal(findElectron({env,exists:p=>p===exe}),exe);
  assert.equal(findElectron({env,exists:()=>false}),null);
  const {args,options}=launchSpec({binary:exe,url:'http://127.0.0.1:1',token:'test',hostPid:242,env});
  assert.equal(options.windowsHide,true);
  assert.equal(options.shell,false);
  assert.deepEqual(options.env,{PATH:'path'});
  assert.equal(env.ELECTRON_RUN_AS_NODE,'1');
  for(const arg of ['--host-pid=242','--sidecar-url=http://127.0.0.1:1','--token=test']) assert.ok(args.includes(arg));
});
test('an installed plugin finds the shared Electron without a local runtime and respects explicit paths',t=>{
  const dir=sandbox(t);
  const env={PLUGIN_DATA:dir};
  for (const [platform,exe] of [['win32','electron.exe'],['darwin','Electron.app/Contents/MacOS/Electron'],['linux','electron']]) {
    for (const sub of ['node_modules/electron/dist','']) {
      const file=path.join(dir,'desktop-runtime',sub,exe);
      assert.equal(findElectron({env,platform,exists:p=>p===file}),file);
    }
  }
  const shared=path.join(dir,'desktop-runtime','electron.exe');
  const override=path.join(dir,'my-electron.exe');
  const exists=p=>p===shared || p===override;
  env.NEKOGRAVITY_ELECTRON_PATH=override;
  assert.equal(findElectron({env,platform:'win32',exists}),override);
  env.NEKOGRAVITY_ELECTRON_PATH=path.join(dir,'missing.exe');
  assert.equal(findElectron({env,platform:'win32',exists}),null);
});
test('runtime discovery honors data overrides, platform home and AGY launched after terminal setup',t=>{
  const dir=sandbox(t);
  const env={HOME:dir,USERPROFILE:dir,LOCALAPPDATA:path.join(dir,'local')};
  const standard=path.join(env.LOCALAPPDATA,'NekoGravity');
  const check=(base,platform='win32')=>{
    const file=path.join(base,'desktop-runtime',platform==='win32'?'electron.exe':'electron');
    assert.equal(findElectron({env,platform,exists:p=>p===file}),file);
  };
  check(path.join(dir,'.nekogravity'),'linux');
  check(standard);
  env.ANTIGRAVITY_PLUGIN_DATA=path.join(dir,'agy');
  check(env.ANTIGRAVITY_PLUGIN_DATA);
  env.PLUGIN_DATA=path.join(dir,'plugin');
  check(env.PLUGIN_DATA);
  check(standard);
  env.NEKOGRAVITY_DATA_DIR=path.join(dir,'override');
  check(env.NEKOGRAVITY_DATA_DIR);
});
test('watchdog checks both PIDs, respects permission errors, and quits once on health failure',async()=>{
  assert.equal(HOST_POLL_MS,2000);
  const error=code=>()=>{throw Object.assign(Error(),{code});};
  assert.ok(hostGone(22,error('ESRCH')));
  assert.ok(!hostGone(22,error('EPERM')));
  assert.ok(hostGone(0));
  for (const dead of [false,true]) {
    let count=0,health=0;
    const calls=[];
    const stop=monitorHost({pids:[22,23],interval:5,kill:(pid,sig)=>{
      calls.push([pid,sig]); if (dead && pid===23) error('ESRCH')();
    },health:async()=>{health++;return false;},quit:()=>count++});
    await delay(40);
    stop();
    assert.equal(count,1);
    assert.equal(health,dead?0:1);
    assert.deepEqual(calls,[[22,0],[23,0]]);
  }
});
test('Win32 filters invalid, hidden, tool, own and occluded edges; native probe can be reused',()=>{
  const row={visible:true,pid:1,left:-800,right:500,top:200,bottom:800};
  const rows=[{...row,pid:2},{...row,visible:false},{...row,tool:true},{...row,minimized:true},
    {...row,cloaked:true},{...row,left:null},{...row,pid:3,left:-200,right:50,top:140},row];
  assert.deepEqual(parseLedges(JSON.stringify(rows),[2]),[
    {id:'3',left:-200,right:50,top:140},{id:'1',left:-800,right:-200,top:200},{id:'1',left:50,right:500,top:200}]);
  assert.deepEqual(parseLedges('{'),[]);
  const probe=createLedgeProbe([process.pid]);
  try {
    assert.ok(primaryScale()>0);
    for(let i=0;i<2;i++)assert.ok(Array.isArray(probe.read()));
  } finally {probe.close();}
  const fallback=createLedgeProbe([process.pid],{forceFallback:true});
  try {
    assert.ok(primaryScale({forceFallback:true})>0);
    assert.ok(Array.isArray(fallback.read()));
  } finally {fallback.close();}
});
test('mixed DPI work areas, ledge landing, support loss, walking to a new file and mirrored docking',()=>{
  const frame=geometry([{id:1,workArea:{x:0,y:0,width:1600,height:900}},
    {id:2,workArea:{x:-1280,y:-130,width:1280,height:760}}],1,1.25);
  assert.deepEqual(frame.bounds,{x:-1280,y:-130,width:2880,height:1030});
  const edge={id:'win',top:360,left:350,right:1500};
  const edges=usableEdges(frame,[edge]);
  assert.deepEqual(edges,[{id:'1/win',screen:'1',top:490,left:1630,right:2780}]);
  const actor=new Patrol(frame);
  const run=s=>{for(let i=0;i<s*60;i++)actor.update(1/60);};
  actor.platforms([edge]);
  actor.hop(edges[0],2000);
  run(1.5);
  assert.equal(actor.state,'sit_ledge');
  assert.ok(actor.y>490 && actor.y<550);
  actor.platforms([]);
  assert.ok(actor.flying);
  run(3);
  assert.ok(!actor.flying);
  assert.equal(actor.y,1030);
  actor.visit({x:1020,y:100});
  run(2.5);
  assert.ok(Math.abs(actor.x-2300)<5);
  actor.peek(1);
  const p=actor.update(.03);
  assert.ok(p.mirror);
  assert.equal(p.dockX,2880);
  assert.equal(p.pose,'edge_left_peek');
});
async function fixture(t,options={}) {
  const dir=sandbox(t),desktop=path.join(dir,'desktop');
  fs.mkdirSync(desktop);
  const calls=[];
  let secret,driver;
  const drivers={
    attach(config) {
      calls.push('attach');
      config.report({running:true,message:''});
      return {stop(){calls.push('detach');}};
    },
    launch(config) {
      calls.push('start');
      driver=config;
      secret=config.token;
      return {stop(){calls.push('stop');config.onExit();},ledges(){return [];}};
    },
    locate:async()=>({x:999,y:250})
  };
  const app=await startSidecar({native:false,dir,desktop,drivers,rpc:new AgyRPC({address:'',token:''}),...options});
  t.after(()=>app.close());
  const base='http://127.0.0.1:'+app.port;
  const post=async(route,args={},status=200,auth=false)=>{
    const res=await fetch(base+'/api/'+route,{method:'POST',headers:{'Content-Type':'application/json',
      ...(auth?{Authorization:'Bearer '+secret}:{})},body:JSON.stringify(args)});
    assert.equal(res.status,status,route);
    return res.json();
  };
  return {base,post,calls,desktop,app,crash:()=>driver.onExit()};
}
test('POST /api/mode exclusive transitions, idempotency, telemetry and fail-closed desktop channel',async t=>{
  const {post,calls,crash}=await fixture(t);
  assert.equal((await post('status')).mode,'sidecar_panel');
  for (const data of [{},{desktopPet:'true'},{agyOverlay:true,desktopPet:true},{desktopPet:true,evil:1}])
    await post('mode',data,400);
  const a=await post('mode',{agyOverlay:true,desktopPet:false});
  assert.equal(a.mode,'agy_overlay');
  assert.equal(a.running,true);
  const b=await post('mode',{desktopPet:true,agyOverlay:false});
  assert.equal(b.mode,'desktop_pet');
  assert.ok(!b.running);
  await post('mode',{desktopPet:true});
  assert.deepEqual(calls,['attach','detach','start']);
  await post('desktop/health',{},403);
  await post('desktop/pulse',{display:'primary',scale:1.5,count:2,hidden:false,shortcut:true,ready:true},200,true);
  const state=await post('status');
  assert.equal(state.ledgeCount,2);
  assert.equal(state.scale,1.5);
  assert.equal(state.running,true);
  assert.equal((await post('mode',{desktopPet:false,agyOverlay:false})).mode,'sidecar_panel');
  await post('desktop/health',{},403,true);
  assert.deepEqual(calls,['attach','detach','start','stop']);
  await post('mode',{desktopPet:true});
  crash();
  assert.equal((await post('status')).mode,'sidecar_panel');
  await post('desktop/health',{},403,true);
});
test('desktop SSE ticket single-use, work/chat scoped updates, copy offer and verified restore',async t=>{
  const {base,post,desktop}=await fixture(t);
  await post('mode',{desktopPet:true});
  const {ticket}=await post('events-ticket',{partition:'chat'},200,true);
  const url=base+'/api/events?ticket='+ticket;
  const stream=await fetch(url,{signal:AbortSignal.timeout(6000)});
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(()=>reader.cancel());
  let buf='';
  async function next(check) {
    for (;;) {
      while (!buf.includes('\n\n')) {
        const {value,done}=await reader.read();
        assert.ok(!done);
        buf+=value;
      }
      const index=buf.indexOf('\n\n');
      const state=JSON.parse(buf.slice(6,index));
      buf=buf.slice(index+2);
      assert.equal(state.partition,'chat');
      assert.ok(!JSON.stringify(state).includes('private work'));
      if (check(state)) return state;
    }
  }
  await next(s=>s.desktopPet);
  assert.equal((await fetch(url)).status,403);
  await post('pet/express',{action:'happy',bubble:'private work'});
  await post('memory/append',{partition:'chat',text:'星星'});
  await next(s=>s.memory.count===1);
  const file=path.join(desktop,'notes.txt');
  fs.writeFileSync(file,'hello');
  const offer=(await next(s=>s.offer)).offer;
  assert.equal(offer.point.x,999);
  assert.equal(offer.name,'notes.txt');
  await post('vault/swallow',{paths:[file],mode:'move'},400);
  await post('vault/swallow',{offer:offer.id},400);
  const {items}=await post('vault/swallow',{offer:offer.id},200,true);
  assert.equal(fs.readFileSync(file,'utf8'),'hello');
  const state=await next(s=>s.vaultCount===1);
  assert.equal(state.latest.id,items[0].id);
  assert.equal(state.pet.action,'eating');
  const result=await post('vault/spit',{id:state.latest.id},200,true);
  assert.notEqual(result.name,'notes.txt');
  assert.equal(result.sha256,items[0].sha256);
  assert.equal((await next(s=>s.vaultCount===0)).pet.action,'spit_proud');
  const back=path.join(desktop,result.name);
  assert.equal(fs.readFileSync(back,'utf8'),'hello');
  await post('vault/swallow',{paths:[back],mode:'move'},200,true);
  assert.ok(!fs.existsSync(back));
});


test('old placeholder preferences migrate without implicitly starting CDP or a desktop process',async t=>{
  const dir=sandbox(t);
  const file=path.join(dir,'panel.json');
  fs.writeFileSync(file,JSON.stringify({skin:'starlight-mochi',mode:'desktop'}));
  const {post,calls}=await fixture(t,{dir});
  const state=await post('status');
  assert.equal(state.skin,'gemini-chibi');
  assert.equal(state.mode,'sidecar_panel');
  assert.deepEqual(calls,[]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{skin:state.skin,mode:state.mode});
});

test('CDP handshake, main-document check, world-scoped calls, subscription, cleanup and disconnect',async t=>{
  const {startOverlay}=await import('../../sidecars/nekogravity/lib/cdp_overlay.mjs');
  const profile=sandbox(t),page='http://127.0.0.1:8712/app';
  const server=http.createServer((req,res)=>{
    assert.equal(req.url,'/json/list');
    res.end(JSON.stringify(['other','agy'].map(id=>({type:'page',url:page,id,
      webSocketDebuggerUrl:'ws://127.0.0.1:'+server.address().port+'/devtools/page/'+id}))));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  fs.writeFileSync(path.join(profile,'DevToolsActivePort'),String(server.address().port));
  const calls=[],updates=[],rpc=[];
  let socket;
  class MockCDP {
    constructor(url){
      this.main=url.endsWith('/agy');
      if (this.main) socket=this;
      queueMicrotask(()=>{this.readyState=1;this.onopen();});
    }
    emit(m){this.onmessage({data:JSON.stringify(m)});}
    send(raw){
      const {id,method,params}=JSON.parse(raw);
      calls.push({main:this.main,method,params});
      const replies={
        'Page.getFrameTree':{frameTree:{frame:{id:'main',url:page}}},
        'Page.createIsolatedWorld':{executionContextId:817},
        'Runtime.evaluate':{result:{value:this.main}}
      };
      queueMicrotask(()=>this.emit({id,result:replies[method]||{}}));
    }
    close(){if(this.readyState===3)return;this.readyState=3;this.onclose();}
  }
  t.mock.property(globalThis,'WebSocket',MockCDP);
  const run=()=>startOverlay({profile,snapshot:partition=>({partition}),
    dispatch:(...args)=>rpc.push(args),report:entry=>updates.push(entry)});
  async function waitForMount() {
    for(let i=0;i<150 && !updates.at(-1)?.running;i++)await delay(20);
    assert.ok(updates.at(-1)?.running);
  }
  const overlay=run();
  t.after(()=>overlay.stop());
  await waitForMount();
  assert.equal(calls.filter(c=>!c.main).length,1);
  assert.match(calls[0].params.expression,/__APP_CONFIG__/);
  assert.deepEqual(calls.find(c=>c.method==='Page.createIsolatedWorld').params,
    {frameId:'main',worldName:'nekogravity-pet'});
  const binding=calls.find(c=>c.method==='Runtime.addBinding').params;
  assert.equal(binding.executionContextId,817);
  assert.ok(calls.some(c=>c.params.contextId===817 && c.params.expression.includes('attachShadow')));
  const request=(executionContextId,route)=>socket.emit({method:'Runtime.bindingCalled',
    params:{executionContextId,name:binding.name,payload:JSON.stringify({id:9,route,data:{partition:'work'}})}});
  request(777,'chat');
  request(817,'mode');
  request(817,'subscribe');
  request(817,'chat');
  request(817,'pet/interact');
  await delay(5);
  assert.deepEqual(rpc,[['/api/chat',{partition:'work'}],['/api/pet/interact',{partition:'work'}]]);
  assert.ok(calls.some(c=>c.params.expression?.startsWith('globalThis.__neko?.receive({"state":{"partition":"work"}')));
  await overlay.stop();
  assert.equal(socket.readyState,3);
  assert.ok(calls.some(c=>c.params.expression==='globalThis.__neko?.dispose()' && c.params.contextId===817));
  assert.equal(calls.at(-1).method,'Runtime.removeBinding');
  updates.length=0;
  const again=run();
  t.after(()=>again.stop());
  await waitForMount();
  socket.close();
  assert.equal(updates.at(-1).running,false);
});

test('terminal setup error and abrupt child exit never leave a stale desktop or grant',async t=>{
  const {post}=await fixture(t,{drivers:{launch(){throw Error('no desktop');}}});
  const state=await post('mode',{desktopPet:true});
  assert.ok(state.message);
  assert.ok(!state.desktopPet && !state.agyOverlay);
  assert.equal((await post('mode',{desktopPet:false})).message,'');
  await post('desktop/health',{},403,true);
});

test('restoring a file does not prompt for a second swallow or trigger a fake automatic spit',async t=>{
  const {post,desktop}=await fixture(t);
  await post('mode',{desktopPet:true});
  const {items}=await post('vault/swallow',{files:[{name:'memo.txt',data:'YQ=='}]});
  await post('vault/spit',{id:items[0].id},200,true);
  await delay(380);
  assert.equal((await post('pet/state')).pet.action,'spit_proud');
  assert.equal(fs.readFileSync(path.join(desktop,'memo.txt'),'utf8'),'a');
  const actor=new Patrol(geometry([{id:1,workArea:{x:0,y:0,width:1200,height:800}}],1));
  actor.drop();
  for(let i=0;i<120;i++)actor.update(1/60);
  assert.equal(actor.state,'idle');
});

const patrolFace={x:600,y:300,gap:30,top:100,mouth:{x:600,y:100}};
const grab=(actor,x,y,time=10)=>{
  actor.down(x,y,time,patrolFace);
  actor.move(x+10,y,time+.02,patrolFace);
  actor.up(time+.04);
};
const singleFrame=()=>geometry([{id:1,workArea:{x:0,y:0,width:1200,height:800}}],1);

test('patrol stays on the taskbar across 20 decision rounds without flying to a window ledge',()=>{
  const actor=new Patrol(singleFrame());
  actor.platforms([{id:'win',top:300,left:200,right:900}]);
  assert.equal(actor.edges.length,1);
  let sawLedge=false,sawFlight=false,steps=0;
  while(actor.turn<20 && steps<60*900){
    actor.update(1/60);
    steps++;
    if(actor.flying) sawFlight=true;
    if(actor.state==='sit_ledge' || (actor.base && !actor.base.id.startsWith('floor/'))) sawLedge=true;
  }
  assert.ok(actor.turn>=20);
  assert.ok(!sawLedge && !sawFlight);
  assert.equal(actor.base.id,'floor/1');
  assert.ok(steps<60*900);
});

test('a gentle manual drag release near a window ledge sits steadily and stays there',()=>{
  const actor=new Patrol(singleFrame());
  actor.platforms([{id:'win',top:400,left:200,right:900}]);
  actor.x=600; actor.y=400;
  grab(actor,600,400);
  assert.equal(actor.state,'sit_ledge');
  assert.equal(actor.flying,false);
  assert.equal(actor.base.id,'1/win');
  assert.equal(actor.y,400);
  assert.ok(actor.springs.bodySquash.v<0,'landing gives a soft squash impulse');
  for(let i=0;i<60*20;i++)actor.update(1/60);
  assert.equal(actor.state,'sit_ledge');
  assert.equal(actor.flying,false);
  assert.equal(actor.base.id,'1/win');
  assert.ok(Math.abs(actor.y-(400+80*actor.view.scale))<1);
});

test('losing the ledge drops the pet in the drag pose and settles without a forced happy pose',()=>{
  const actor=new Patrol(singleFrame());
  actor.platforms([{id:'low',top:700,left:200,right:900}]);
  actor.x=600; actor.y=700;
  grab(actor,600,700);
  assert.equal(actor.state,'sit_ledge');
  for(let i=0;i<60;i++)actor.update(1/60);
  actor.platforms([]);
  assert.equal(actor.flying,true);
  assert.equal(actor.state,'drag');
  assert.equal(actor.base,null);
  let minSquash=0,steps=0;
  const states=new Set();
  while(actor.flying && steps<600){
    const p=actor.update(1/60);
    steps++;
    states.add(p.pose);
    minSquash=Math.min(minSquash,p.bodySquash);
  }
  assert.ok(!actor.flying);
  assert.ok(!states.has('surprised') && !states.has('happy'));
  assert.ok(states.has('drag'));
  assert.ok(minSquash<-0.02,'body squash compresses on landing');
  assert.equal(actor.state,'idle');
  assert.equal(actor.y,800);
  for(let i=0;i<60;i++)actor.update(1/60);
  assert.equal(actor.state,'idle');
  assert.equal(actor.base.id,'floor/1');
});

test('free fall keeps the drag pose without air stretch, bounces with squash and lands in idle rather than happy',()=>{
  const actor=new Behavior({width:1200,height:900,floor:800,scale:1,videoScale:1});
  actor.x=600; actor.y=700;
  grab(actor,600,700);
  assert.equal(actor.state,'drag');
  assert.equal(actor.flying,true);
  let flew=false,landed=false,maxAir=-Infinity,minSquash=0,steps=0;
  const after=new Set();
  while(steps<600 && (actor.flying || actor.state!=='idle')){
    const p=actor.update(1/60);
    steps++;
    if(actor.flying){ flew=true; maxAir=Math.max(maxAir,p.bodySquash); after.clear(); }
    else if(flew){ landed=true; after.add(p.pose); }
    minSquash=Math.min(minSquash,p.bodySquash);
  }
  assert.ok(flew && landed);
  assert.ok(maxAir<=0.015,'free fall has no vertical air stretch');
  assert.ok(minSquash<-0.025,'landing compresses the body with a bouncy impulse');
  assert.ok(!after.has('happy'),'landing never forces happy');
  assert.ok(!after.has('surprised'));
  assert.equal(actor.state,'idle');
  assert.equal(actor.flying,false);
  assert.equal(actor.y,800);
  assert.equal(actor.impactVy,0);
});

test('slow body taps rotate through five distinct moves without adjacent repeats',()=>{
  const actor=new Behavior({width:1200,height:900,floor:800,scale:1,videoScale:1});
  const poses=[];
  for(let i=0;i<5;i++){
    const t=10+i*3;
    actor.down(600,480,t,patrolFace);
    assert.equal(actor.pointer.zone,'body');
    actor.up(t+.04);
    poses.push(actor.state);
  }
  assert.deepEqual(poses,['happy','spit_proud','curious_peek','petting','working']);
  for(let i=1;i<poses.length;i++) assert.notEqual(poses[i],poses[i-1]);
});

test('four rapid body taps make the pet dizzy',()=>{
  const actor=new Behavior({width:1200,height:900,floor:800,scale:1,videoScale:1});
  for(let i=0;i<4;i++){
    const t=10+i*.2;
    actor.down(600,480,t,patrolFace);
    actor.up(t+.04);
  }
  assert.equal(actor.state,'dizzy');
  assert.equal(actor.ttl,2.2);
});

test('head and cheek taps respond differently; three rapid cheek taps annoy and a head tap coaxes',()=>{
  const head=new Behavior({width:1200,height:900,floor:800,scale:1,videoScale:1});
  head.down(600,150,10,patrolFace);
  assert.equal(head.pointer.zone,'head');
  assert.ok(head.pointer.face);
  head.up(10.04);
  assert.equal(head.state,'petting');
  assert.ok(head.springs.ahoge.v>0);
  const cheek=new Behavior({width:1200,height:900,floor:800,scale:1,videoScale:1});
  cheek.down(600,300,10,patrolFace);
  assert.equal(cheek.pointer.zone,'face');
  assert.ok(cheek.pointer.face);
  cheek.up(10.04);
  assert.equal(cheek.state,'surprised');
  assert.notEqual(cheek.state,head.state);
  for(const t of [10.2,10.4]){
    cheek.down(600,300,t,patrolFace);
    cheek.up(t+.04);
  }
  assert.equal(cheek.state,'annoyed');
  assert.equal(cheek.ttl,5);
  cheek.down(600,150,11,patrolFace);
  assert.equal(cheek.pointer.zone,'head');
  cheek.up(11.04);
  assert.equal(cheek.state,'coaxed');
  assert.equal(cheek.ttl,2.4);
});

test('a light tap while sleeping plays a wake-up reaction',()=>{
  const actor=new Behavior({width:1200,height:900,floor:800,scale:1,videoScale:1});
  actor.play('sleeping',20);
  actor.down(600,480,10,patrolFace);
  assert.ok(actor.pointer.wasSleeping);
  actor.up(10.04);
  assert.ok(['surprised','dizzy','curious_peek','annoyed'].includes(actor.state));
  assert.notEqual(actor.state,'sleeping');
  assert.equal(actor.lastTap.wasSleeping,true);
  assert.equal(actor.lastTap.zone,'body');
});

test('a high fall briefly enters dizzy before returning to idle',()=>{
  const actor=new Behavior({width:1200,height:3400,floor:3200,scale:1,videoScale:1});
  actor.x=600; actor.y=600;
  grab(actor,600,600);
  assert.equal(actor.state,'drag');
  let maxImpact=0,steps=0;
  while(actor.flying && steps<1200){ actor.update(1/60); steps++; maxImpact=Math.max(maxImpact,actor.impactVy); }
  assert.ok(!actor.flying);
  assert.ok(maxImpact>1100);
  assert.equal(actor.state,'dizzy');
  assert.equal(actor.ttl,1.85);
  assert.equal(actor.impactVy,0);
  for(let i=0;i<120;i++)actor.update(1/60);
  assert.equal(actor.state,'idle');
});

test('walk displacement speed follows fps, cycleFrames|frames and stridePx',()=>{
  const run=(walker,seconds,dt=1/120)=>{
    const x0=walker.x;
    for(let i=0;i<Math.round(seconds/dt);i++)walker.update(dt);
    return walker.x-x0;
  };
  const view={width:4000,height:900,floor:800,scale:1,videoScale:1};
  const a=new Behavior(view,{clips:{walk:{fps:30,cycleFrames:60,stridePx:300}}});
  a.walk();
  assert.ok(Math.abs(run(a,1)-150)<1);
  const b=new Behavior(view,{clips:{walk:{fps:20,frames:40,stridePx:120}}});
  b.walk();
  assert.ok(Math.abs(run(b,1)-60)<1);
  const c=new Behavior(view,{clips:{walk:{cycleFrames:48,stridePx:240}}});
  c.walk();
  assert.ok(Math.abs(run(c,1)-120)<1);
  const frame=singleFrame();
  const manifest={canvas:{refHeight:640,cx:256},
    clips:{idle:{},walk:{fps:20,cycleFrames:40,stridePx:200}}};
  const actor=new Patrol(frame,manifest);
  assert.equal(actor.view.videoScale,0.5);
  actor.walk();
  assert.ok(Math.abs(run(actor,1,1/60)-50)<1);
});

test('isFullscreenApp distinguishes real fullscreen apps from normal maximized windows and shell surfaces',()=>{
  const mon={left:0,top:0,right:1920,bottom:1080,workLeft:0,workTop:0,workRight:1920,workBottom:1040};
  const maximized={visible:true,pid:42,className:'Chrome_WidgetWin_1',style:0x00CF0000,left:0,top:0,right:1920,bottom:1040};
  const fullscreen={visible:true,pid:42,className:'Chrome_WidgetWin_1',style:0x16000000,left:0,top:0,right:1920,bottom:1080};
  const desktopShell={visible:true,pid:99,className:'WorkerW',style:0,left:0,top:0,right:1920,bottom:1080};
  assert.equal(isFullscreenApp({notificationState:0,foreground:maximized,monitor:mon,ownPids:[10]}),false);
  assert.equal(isFullscreenApp({notificationState:0,foreground:fullscreen,monitor:mon,ownPids:[10]}),true);
  assert.equal(isFullscreenApp({notificationState:3,foreground:maximized,monitor:mon,ownPids:[10]}),true);
  assert.equal(isFullscreenApp({notificationState:3,foreground:fullscreen,monitor:mon,ownPids:[42]}),false);
  assert.equal(isFullscreenApp({notificationState:3,foreground:desktopShell,monitor:mon,ownPids:[10]}),false);
  // Auto-hidden taskbar (work == monitor) with QUNS_BUSY (2): maximized framed app is NOT fullscreen, borderless is.
  const autoHideMon={left:0,top:0,right:1920,bottom:1080,workLeft:0,workTop:0,workRight:1920,workBottom:1080};
  const framedMax={visible:true,pid:42,className:'Chrome_WidgetWin_1',style:0x15c70000,left:-7,top:-7,right:1927,bottom:1087};
  assert.equal(isFullscreenApp({notificationState:2,foreground:framedMax,monitor:autoHideMon,ownPids:[10]}),false);
  assert.equal(isFullscreenApp({notificationState:0,foreground:framedMax,monitor:autoHideMon,ownPids:[10]}),false);
  assert.equal(isFullscreenApp({notificationState:0,foreground:fullscreen,monitor:autoHideMon,ownPids:[10]}),true);
});

test('autoLedge enables autonomous hopping onto wide window ledges and back down',()=>{
  const actor=new Patrol(singleFrame());
  actor.setAutoLedge(true);
  actor.platforms([{id:'win',top:340,left:120,right:1080}]);
  let sawLedge=false,returnedToFloor=false,steps=0;
  while(steps<60*600 && !(sawLedge && returnedToFloor)){
    actor.update(1/60);
    steps++;
    if(actor.state==='sit_ledge' && actor.base && !actor.base.id.startsWith('floor/')) sawLedge=true;
    if(sawLedge && actor.base?.id==='floor/1' && !actor.jump) returnedToFloor=true;
  }
  assert.ok(sawLedge,'autoLedge hops onto available wide window ledge');
  assert.ok(returnedToFloor,'autoLedge hops back to taskbar after sitting');
});

test('wrapBubbleLines wraps up to two lines without overflow and resolveSkyTheme tracks time of day',()=>{
  const fakeCtx={measureText:s=>({width:Array.from(s).length*14})};
  assert.deepEqual(wrapBubbleLines(fakeCtx,'短句',140),['短句']);
  const twoLines=wrapBubbleLines(fakeCtx,'这是一句超过单行宽度的温柔提醒哦',140,2);
  assert.equal(twoLines.length,2);
  assert.ok(twoLines.every(l=>fakeCtx.measureText(l).width<=140));
  const clipped=wrapBubbleLines(fakeCtx,'这是一句非常非常长长到两行都塞不下的超长文本内容哈哈哈哈哈',112,2);
  assert.equal(clipped.length,2);
  assert.ok(clipped[1].endsWith('…'));
  assert.ok(fakeCtx.measureText(clipped[1]).width<=112);

  assert.equal(resolveSkyTheme('auto',6),'dawn');
  assert.equal(resolveSkyTheme('auto',12),'day');
  assert.equal(resolveSkyTheme('auto',18),'dusk');
  assert.equal(resolveSkyTheme('auto',23),'night');
  assert.equal(resolveSkyTheme('auto',2),'night');
  assert.equal(resolveSkyTheme('night',12),'night');
  assert.equal(resolveSkyTheme('dawn',23),'dawn');
});

test('WP4 desktop pulse propagates fullscreen DND, tray prefs and tray icon exists',async t=>{
  const trayPng=fs.readFileSync(path.join(root,'assets','tray-icon.png'));
  assert.ok(trayPng.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])));
  let fakeFullscreen=true;
  let secret;
  const dir=sandbox(t),desktop=path.join(dir,'desktop');
  fs.mkdirSync(desktop);
  const app=await startSidecar({
    native:false,dir,desktop,watch:false,rpc:new AgyRPC({address:'',token:''}),
    drivers:{
      launch(config){
        secret=config.token;
        return {stop(){config.onExit();},ledges(){return [];},fullscreen(){return fakeFullscreen;},scale(){return 1.25;}};
      }
    }
  });
  t.after(()=>app.close());
  const base='http://127.0.0.1:'+app.port;
  const post=async(route,args={},status=200,auth=false)=>{
    const res=await fetch(base+'/api/'+route,{method:'POST',headers:{'Content-Type':'application/json',
      ...(auth?{Authorization:'Bearer '+secret}:{})},body:JSON.stringify(args)});
    assert.equal(res.status,status,route);
    return res.json();
  };
  await post('mode',{desktopPet:true});
  const pulse1=await post('desktop/pulse',{display:'1',scale:1,count:0,hidden:false,shortcut:true,ready:true},200,true);
  assert.equal(pulse1.fullscreen,true);
  assert.equal(pulse1.dndFullscreen,true);
  assert.equal(pulse1.scale,1.25);

  await post('settings',{dndFullscreen:false,autoLedge:true,skyTheme:'dusk',muted:true});
  const st=await post('status');
  assert.deepEqual(st.petPrefs,{height:320,muted:true});
  assert.deepEqual(st.desktopPrefs,{dndFullscreen:false,autoLedge:true,skyTheme:'dusk'});
  const pulse2=await post('desktop/pulse',{display:'1',scale:1.25,count:0,hidden:false,shortcut:true,ready:true},200,true);
  assert.equal(pulse2.fullscreen,false);
  assert.equal(pulse2.dndFullscreen,false);
  assert.equal(pulse2.muted,true);
});

test('WP5 sidecar one-click runtime installer reports progress, deduplicates, and marks installed',async t=>{
  let installed=false, runs=0, finishInstall;
  const dir=sandbox(t),desktop=path.join(dir,'desktop');
  fs.mkdirSync(desktop);
  const app=await startSidecar({
    native:false,dir,desktop,watch:false,rpc:new AgyRPC({address:'',token:''}),
    findRuntime:()=>installed,
    runtimeInstaller:({mirror,onLine})=>new Promise(resolve=>{
      runs++;
      onLine(`[2/3] mirror=${mirror}`);
      finishInstall=()=>{ installed=true; resolve(true); };
    }),
  });
  t.after(()=>app.close());
  const base='http://127.0.0.1:'+app.port;
  const post=async(route,args={})=>{
    const res=await fetch(base+'/api/'+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args)});
    assert.equal(res.status,200,route);
    return res.json();
  };
  assert.equal((await post('runtime/status')).installed,false);
  const first=await post('runtime/install',{mirror:'cn'});
  assert.equal(first.installing,true);
  const dup=await post('runtime/install',{mirror:'cn'});
  assert.equal(dup.installing,true);
  assert.equal(runs,1);
  finishInstall();
  await delay(20);
  const done=await post('runtime/status');
  assert.equal(done.installed,true);
  assert.equal(done.installing,false);
});

