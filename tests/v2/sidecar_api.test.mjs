import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from '../../sidecars/nekogravity/server.mjs';
import { DesktopWatcher } from '../../lib/desktop_watcher.mjs';
import { AgyRPC } from '../../lib/agy_rpc.mjs';
import { POSES,Behavior } from '../../sidecars/nekogravity/renderer/behavior.js';
import { sandbox,env,child,root } from './helpers.mjs';

async function setup(t,options={}) {
  const dir=sandbox(t),desktop=path.join(dir,'desktop');
  fs.mkdirSync(desktop);
  const config={dir,desktop,rpc:new AgyRPC({address:'',token:''}),native:false,...options};
  const app=await startSidecar(config);
  const url='http://127.0.0.1:'+app.port;
  t.after(()=>app.close());
  const post=async(route,data={},expected=200)=>{
    const r=await fetch(url+'/api/'+route,{method:'POST',headers:{'Content-Type':'application/json'},
      body:typeof data==='string'?data:JSON.stringify(data)});
    assert.equal(r.status,expected,route);
    assert.equal(r.headers.get('cache-control'),'no-store');
    return r.json();
  };
  return {dir,desktop,config,app,url,post};
}
test('CLI --port 0 starts offline with the five required routes, real module graph and all art layers',async t=>{
  const dir=sandbox(t);
  const proc=fork(path.join(root,'sidecars/nekogravity/server.mjs'),['--port','0','--desktop',dir,'--offline'],
    {cwd:root,env:env(dir),silent:true,windowsHide:true});
  t.after(async()=>{ if (proc.connected) {proc.send('close');await once(proc,'close');} });
  const [buf]=await once(proc.stdout,'data',{signal:AbortSignal.timeout(6000)});
  const {port,native}=JSON.parse(buf);
  assert.ok(port>0 && !native);
  const get=async route=>{
    const r=await fetch('http://127.0.0.1:'+port+route);
    assert.equal(r.status,200,route);
    assert.equal(r.headers.get('cache-control'),'no-store');
    return r;
  };
  const page=await (await get('/')).text();
  for (const id of ['body','overlay','memory','vault','ask','activity-group','skin','desktop'])
    assert.ok(page.includes('id="'+id+'"'));
  assert.doesNotMatch(page,/id="persona"|data-mode="agy_overlay"|保存性格/);
  for (const file of ['/panel/panel.css','/panel/panel.js','/renderer/rig.js','/renderer/behavior.js',
    '/renderer/springs.js','/renderer/fx.js','/renderer/sky.js']) assert.ok((await (await get(file)).text()).length>120);
  assert.equal((await (await get('/api/status')).json()).online,false);
  assert.deepEqual(await (await get('/api/memory/search')).json(),[]);
  assert.deepEqual((await (await get('/api/vault/list')).json()).items,[]);
  const art='/skins/gemini-chibi/art/';
  const rig=await (await get(art+'rig.json')).json();
  assert.deepEqual(Object.keys(rig).sort(),Object.keys(POSES).sort());
  for (const [pose,info] of Object.entries(rig)) {
    const layers=['',...(info.blink?['blink/']:[]),...(info.tailRect?['tail/','under/','cut/']:[])];
    for (const layer of layers) {
      const response=await get(art+layer+pose+'.webp');
      assert.equal(response.headers.get('content-type'),'image/webp');
      assert.equal(Buffer.from(await response.arrayBuffer()).toString('ascii',8,12),'WEBP');
    }
  }
  const manifest=await (await get('/skins/gemini-chibi/skin.json')).json();
  assert.deepEqual(manifest.poses.sort(),Object.keys(rig).sort());
  assert.equal(manifest.fps,60);
  assert.equal(manifest.renderer,'webgl2');
  for (const file of ['skin.json','frames/idle/f0.png'])
    assert.equal((await fetch('http://127.0.0.1:'+port+'/skins/starlight-mochi/'+file)).status,404);
  for (const file of ['desktop_pet.html','desktop_pet.js','companion.js','patrol.js'])
    assert.ok((await (await get('/desktop/'+file)).text()).length>120);
  for (const file of ['main.mjs','preload.cjs','package.json'])
    assert.equal((await fetch('http://127.0.0.1:'+port+'/desktop/'+file)).status,404);
});
test('single writer, Host and Origin boundaries, traversal, malformed body and API type checks',async t=>{
  const {url,config,post,app}=await setup(t);
  await assert.rejects(startSidecar(config),/locked|busy/);
  assert.equal(app.server.address().address,'127.0.0.1');
  for (const [route,headers] of [['/api/status',{Host:'127.0.0.1@evil:80'}],['/api/status',{Origin:'https://evil.test'}],
    ['/api/status',{'Sec-Fetch-Site':'cross-site'}],['/skins/../plugin.json',{}],['/renderer/%2e%2e/server.mjs',{}]]) {
    const r=await new Promise((resolve,reject)=>http.get(url,{path:route,headers},resolve).on('error',reject));
    r.resume();
    assert.equal(r.statusCode,403);
  }
  for (const file of ['/plugin.json','/server.mjs','/renderer/stage_preview.js','/lib/memory_db.mjs'])
    assert.equal((await fetch(url+file)).status,404);
  assert.equal((await fetch(url+'/api/memory/append')).status,405);
  await post('memory/append','{"text":"one","text":"two"}',400);
  await post('memory/append',{text:'danger',admin:true},400);
  await post('memory/search',{partition:'other'},400);
  await post('mode',{mode:'unsupported'},400);
  await post('skin',{skin:'../outside'},400);
  assert.equal((await post('memory/status')).count,0);
});
test('panel memory CRUD, snapshots, persona, mode, offline response, skin, ticket consumer',async t=>{
  const {post,dir,url}=await setup(t);
  const row=await post('memory/append',{text:'星米项目'});
  assert.equal((await (await fetch(url+'/api/memory/search?q=星米')).json())[0].id,row.id);
  await post('memory/correct',{id:row.id,text:'新项目'});
  assert.equal((await post('memory/timeline'))[1].status,'superseded');
  assert.equal((await post('memory/search',{query:'项目',partition:'chat'})).length,0);
  const backup=await post('memory/backup');
  assert.ok(fs.existsSync(path.join(dir,'snapshots',backup.id+'.json')));
  await post('persona/set',{id:'cocoa',partition:'chat',description:'喜欢阳光'});
  assert.equal((await post('persona/get',{partition:'chat'})).description,'喜欢阳光');
  assert.equal((await post('persona/get')).name,'星米');
  const reply=await post('chat',{text:'在吗',partition:'chat'});
  assert.ok(reply.offline && reply.reply_text);
  await post('skin',{skin:'starlight-mochi'},400);
  await post('skin',{skin:'gemini-chibi'});
  for (const mode of ['desktop','overlay','sidebar']) await post('mode',{mode},400);
  assert.equal((await post('mode',{desktopPet:false,agyOverlay:false})).mode,'sidecar_panel');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'panel.json'))),{skin:'gemini-chibi',mode:'sidecar_panel'});
  await child(['hooks/stop.mjs'],dir,'{"conversation_id":"new_session"}');
  for (let i=0;i<30 && fs.readdirSync(path.join(dir,'tickets')).length;i++) await delay(60);
  const db=new DatabaseSync(path.join(dir,'memory.sqlite3'),{readOnly:true});
  try {
    assert.equal(db.prepare('SELECT conversation_id FROM work_watermarks').get().conversation_id,'new_session');
    assert.equal(db.prepare('SELECT count(*) n FROM chat_watermarks').get().n,0);
  } finally {db.close();}
});
test('chat bubble never appears in work status, polling or SSE and vice versa',async t=>{
  const {url,post}=await setup(t);
  for (const p of ['work','chat']) {
    const other=p==='work'?'chat':'work';
    await post('pet/express',{partition:p,action:'happy',bubble:'private-'+p});
    const same=await post('pet/state',{partition:p});
    assert.equal(same.pet.bubble,'private-'+p);
    for (const endpoint of ['pet/state','status']) {
      const hidden=await post(endpoint,{partition:other});
      assert.equal(hidden.pet.bubble,'');
      assert.equal(hidden.pet.action,'happy');
    }
    const events=await fetch(url+'/api/events?partition='+other);
    const reader=events.body.getReader();
    const line=Buffer.from((await reader.read()).value).toString();
    assert.ok(!line.includes('private-'+p));
    await reader.cancel();
  }
});
test('browser file bytes survive retries, spit and collision, sensitive names and path spoofing rejected',async t=>{
  const {post,desktop}=await setup(t);
  const upload={files:[{name:'星米.txt',data:Buffer.from('内容').toString('base64')}],operation_id:'op'};
  const a=await post('vault/swallow',upload);
  assert.deepEqual(await post('vault/swallow',upload),a);
  await post('vault/swallow',{...upload,files:[{name:'other',data:'YQ=='}]},409);
  await post('vault/swallow',{files:[{name:'../escape',data:'YQ=='}]},400);
  await post('vault/swallow',{files:[{name:'private.key',data:'YQ=='}]},400);
  fs.writeFileSync(path.join(desktop,'星米.txt'),'保留');
  const id=(await post('vault/list')).items[0].id;
  const b=await post('vault/spit',{id,operation_id:'back'});
  assert.equal(fs.readFileSync(path.join(desktop,b.name),'utf8'),'内容');
  assert.equal(fs.readFileSync(path.join(desktop,'星米.txt'),'utf8'),'保留');
  assert.deepEqual(await post('vault/spit',{id,operation_id:'back'}),b);
  assert.equal((await post('vault/list')).items.length,0);
});
test('16 MiB panel upload, durable bytes, no stack overflow during duplicate-key scan',async t=>{
  const {post,desktop}=await setup(t);
  const payload=Buffer.alloc(16*1024*1024,0x9f);
  const {items}=await post('vault/swallow',{files:[{name:'big.bin',data:payload.toString('base64')}]});
  const {name}=await post('vault/spit',{id:items[0].id});
  assert.ok(fs.readFileSync(path.join(desktop,name)).equals(payload));
});
test('native SDK adapter registers page, authenticating APIs, static art and shared state; missing SDK falls back',async t=>{
  const routes=new Map();
  class SidecarApp {
    page(name,fn) { routes.set(name,fn); }
    api(name,fn) { routes.set(name,fn); }
    async run() {
      const s=http.createServer((req,res)=>res.writeHead(401).end());
      s.listen(0,'127.0.0.1');
      await once(s,'listening');
      return s;
    }
  }
  const {app,url}=await setup(t,{native:true,loadSdk:async()=>({SidecarApp})});
  assert.ok(app.native);
  assert.match(routes.get('/')(),/preload\.js/);
  assert.ok(routes.has('/api/vault/spit'));
  await routes.get('/api/memory/append')({text:'native'});
  assert.equal((await routes.get('/api/memory/search')({query:'native'}))[0].text,'native');
  assert.equal((await fetch(url+'/api/status')).status,403);
  const base='http://127.0.0.1:'+app.sdkServer.address().port;
  assert.equal((await fetch(base+'/api/status')).status,401);
  assert.equal((await fetch(base+'/api/events')).status,403);
  const {ticket}=await routes.get('/api/events-ticket')({partition:'chat'});
  const events=await fetch(base+'/api/events?ticket='+ticket);
  const stream=events.body.getReader();
  assert.match(Buffer.from((await stream.read()).value).toString(),/"partition":"chat"/);
  await stream.cancel();
  assert.equal((await fetch(base+'/api/events?ticket='+ticket)).status,403);
  assert.equal((await fetch(base+'/renderer/rig.js')).status,200);
  const fallback=await setup(t,{native:true,loadSdk:async()=>{throw Object.assign(new Error('sidecar_sdk'),{code:'ERR_MODULE_NOT_FOUND'});}});
  assert.equal(fallback.app.native,false);
  assert.equal((await fetch(fallback.url+'/')).status,200);
});
test('desktop snapshot ignores existing files, directories, hidden, locks, partial writes and modifications',async t=>{
  const dir=sandbox(t),events=[];
  fs.writeFileSync(path.join(dir,'existing.txt'),'old');
  const watcher=new DesktopWatcher(dir,name=>events.push(name));
  t.after(()=>watcher.close());
  fs.mkdirSync(path.join(dir,'folder'));
  for(const name of ['.hidden','~$doc.docx','partial.crdownload','x.tmp','x.part','existing.txt','new.txt','profile.key'])
    fs.writeFileSync(path.join(dir,name),'data');
  for (let i=0;i<25 && !events.length;i++) await delay(50);
  watcher.scan();
  assert.deepEqual(events,['new.txt']);
});
test('Stage 1 behavior handles pointer, walk, feeding, dropping and pose updates in seconds',()=>{
  const actor=new Behavior({width:380,height:340,floor:320,scale:.42});
  const face={x:190,y:150,gap:34,top:80,mouth:{x:190,y:170}};
  actor.walk();
  assert.notEqual(actor.update(.06).x,190);
  actor.down(190,150,0,face);
  actor.move(215,130,.06,face);
  assert.equal(actor.update(.02).pose,'drag');
  actor.up(.15);
  actor.fileMove(190,172,face);
  assert.equal(actor.update(.03).pose,'feed_open');
  actor.drop();
  assert.equal(actor.update(.04).pose,'eating');
});
