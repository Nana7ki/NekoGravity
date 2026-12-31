import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openMemory } from '../../lib/memory_db.mjs';
import { tools as modelTools } from '../../lib/tools.mjs';
import { startSidecar } from '../../sidecars/nekogravity/server.mjs';
import { sandbox,env,root,child } from './helpers.mjs';

const hook=(name,dir,row)=>child(['hooks/'+name+'.mjs'],dir,typeof row==='string'?row:JSON.stringify(row)).then(JSON.parse);
function readConfig(file) { return JSON.parse(fs.readFileSync(path.join(root,file))); }

test('plugin, native view, MCP placeholders, hook commands and skill entry points',()=>{
  const plugin=readConfig('plugin.json');
  assert.equal(plugin.name,'nekogravity');
  assert.equal(plugin.version,'2.0.1');
  const config=readConfig(plugin.mcpServers).mcpServers.nekogravity;
  assert.equal(config.command,'node');
  assert.ok(config.args[0].includes('$'+'{PLUGIN_ROOT}'));
  assert.equal(config.env.PLUGIN_DATA,'$'+'{PLUGIN_DATA}');
  const view=readConfig(plugin.sidecars[0]);
  assert.doesNotMatch(JSON.stringify(view),/点她就是点你/);
  assert.equal(view.description,'常驻 AGY 侧边栏的星米伙伴：实时同步你正在忙的事，随时陪聊、收文件进背包，或一键脱框到全桌面。');
  assert.ok(view.has_web_ui && view.allows_user_interactions);
  assert.equal(view.restart_policy,'always');
  assert.equal(view.ui_config.views[0].entrypoint,'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  assert.equal(view.ui_config.views[0].path,'/');
  assert.ok(fs.existsSync(path.join(root,'rules/AGENTS.md')));
  assert.match(fs.readFileSync(path.join(root,'skills/nekogravity-soul/SKILL.md'),'utf8'),/^---\r?\nname: nekogravity-soul\r?\ndescription:/);
  const group=readConfig(plugin.hooks)['nekogravity-memory'];
  for (const [event,name] of [['Stop','stop'],['SessionStart','session_start']])
    assert.deepEqual(group[event],[{type:'command',command:'node hooks/'+name+'.mjs',timeout:5}]);
});
test('L1 is work-only, active, redacted, well-formed UTF-8 within 1500 bytes and read-only',async t=>{
  const dir=sandbox(t);
  assert.deepEqual(await hook('session_start',dir,{}),{});
  assert.equal(fs.existsSync(path.join(dir,'memory.sqlite3')),false);
  const m=await openMemory(dir);
  t.after(()=>m.close());
  m.append('chat','隔离标识');
  const old=m.append('work','失效标识');
  m.correct('work',old.id,'最新');
  m.append('work','中文🌙'.repeat(385));
  m.append('work','api_key=SHOULD_NOT_LEAK');
  const out=await hook('session_start',dir,{hook_event_name:'SessionStart'});
  const text=out.injectSteps[0].systemMessage.systemMessage;
  assert.deepEqual(out,{injectSteps:[{systemMessage:{systemMessage:text}}]});
  assert.match(text,/中文🌙/);
  assert.doesNotMatch(text,/SHOULD_NOT_LEAK|隔离标识|失效标识|�/);
  assert.ok(Buffer.byteLength(text)<=1500 && Buffer.byteLength(text)>1400);
  assert.equal(m.status('work').count,3);
  const pinned=m.append('work','第一优先置顶规则');
  m.setPinned('work',pinned.id,true);
  const pinnedOut=await hook('session_start',dir,{hook_event_name:'SessionStart'});
  assert.match(pinnedOut.injectSteps[0].systemMessage.systemMessage,/^工作记忆[^\n]*\n• 第一优先置顶规则/);
  m.append('work','"星米🌙"'.repeat(500));
  const raw=await child(['hooks/session_start.mjs'],dir,'{}');
  assert.ok(Buffer.byteLength(raw)<=1500);
  assert.match(JSON.parse(raw).injectSteps[0].systemMessage.systemMessage,/"星米🌙"/);
});
test('malformed, duplicate, oversized, private and recursive events fail open without a ticket',async t=>{
  const dir=sandbox(t);
  const m=await openMemory(dir);
  m.append('work','internal');
  m.close();
  for (const input of ['{}x','{"session_id":"id","\\u0073ession_id":"src"}',
    JSON.stringify({session_id:'session',message:'a'.repeat(65536)})]) {
    for (const name of ['stop','session_start']) assert.deepEqual(await hook(name,dir,input),{});
  }
  for (const flags of [{title:'__nekogravity_private'},{annotations:{tags:['nekogravity-soul']}},
    {tags:['chat']},{metadata:{tags:['private']}},{conversation:{tags:['incognito']}},
    {stop_hook_active:true},{partition:'chat'},{conversation_id:'../outside'},{tags:'wrong'}])
    assert.deepEqual(await hook('stop',dir,{session_id:'abc',...flags}),{});
  assert.ok(!fs.existsSync(path.join(dir,'tickets')));
  assert.deepEqual(await hook('session_start',dir,{tags:['private']}),{});
  assert.deepEqual(await hook('stop',dir,{session_id:'session',text:'sensitive'}),{});
  const tickets=fs.readdirSync(path.join(dir,'tickets'));
  assert.equal(tickets.length,1);
  const ticket=readConfig(path.relative(root,path.join(dir,'tickets',tickets[0])));
  assert.deepEqual(ticket,{cid:'session',time:ticket.time});
  assert.ok(Number.isSafeInteger(ticket.time));
});
test('hook runtime under 100ms including Node initialization and real stdin, disk and stdout',async t=>{
  const dir=sandbox(t);
  const m=await openMemory(dir);
  m.append('work','星米'.repeat(500));
  m.close();
  for (const name of ['session_start','stop']) {
    // Report OS process creation separately; the in-process clock starts
    // before module evaluation and measures through the actual stdout write.
    const start=performance.now();
    const probe="process.on('beforeExit',()=>console.error('elapsed='+performance.now()))";
    const proc=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(probe),'hooks/'+name+'.mjs'],
      {cwd:root,env:env(dir),windowsHide:true});
    let out='',err='',response;
    proc.stdout.on('data',d=>{response??=performance.now()-start;out+=d;});
    proc.stderr.on('data',d=>err+=d);
    proc.stdin.end('{"conversation_id":"latency"}');
    assert.equal((await once(proc,'close'))[0],0);
    const elapsed=Number(/elapsed=([\d.]+)/.exec(err)?.[1]);
    t.diagnostic(`${name}: Node ${elapsed.toFixed(1)} ms, spawn to stdout ${response.toFixed(1)} ms`);
    assert.ok(elapsed<100,err);
    assert.ok(response<100, name+' startup exceeded 100ms: '+response);
    if (name==='session_start') assert.ok(JSON.parse(out).injectSteps);
    else assert.equal(fs.readdirSync(path.join(dir,'tickets')).length,1);
  }
});

test('incomplete open stdin fails open once and never writes a late ticket',async t=>{
  const dir=sandbox(t);
  const proc=spawn(process.execPath,['hooks/stop.mjs'],{cwd:root,env:env(dir),windowsHide:true});
  let out='';
  proc.stdout.on('data',d=>out+=d);
  proc.stdin.write('{"session_id":"partial"');
  assert.equal((await once(proc,'close',{signal:AbortSignal.timeout(1800)}))[0],0);
  assert.equal(out,'{}\n');
  assert.deepEqual(fs.readdirSync(dir),[]);
});
const rpc=(id,method,params={})=>JSON.stringify({jsonrpc:'2.0',id,method,params});
const call=(id,name,args)=>rpc(id,'tools/call',{name,arguments:args});
const frame=s=>'Content-Length: '+Buffer.byteLength(s)+'\r\n\r\n'+s;
const value=msg=>JSON.parse(msg.result.content[0].text);

const uri='ui://nekogravity/app.html', mimeType='text/html;profile=mcp-app';
const appNames=['status','chat','chat_history','chat_clear','interact','mode','settings','vault_list','vault_swallow','vault_spit','vault_purge',
  'memory_search','memory_append','memory_correct','memory_pin','memory_delete','memory_backup','persona_set','get_clip','get_poster'].map(n=>'app_'+n);

test('MCP both byte framings, initialized notification, model and app tools, strict validation and partition separation',async t=>{
  const dir=sandbox(t);
  const work={partition:'work'};
  const requests=[rpc(1,'initialize',{protocolVersion:'2024-11-05'}),rpc(undefined,'notifications/initialized'),
    rpc(2,'tools/list'),call(3,'memory_append',{...work,text:'星米'}),call(4,'memory_search',{...work,query:'星米'}),
    call(5,'memory_correct',{...work,id:1,text:'抹茶'}),call(6,'memory_timeline',work),
    call(7,'memory_status',work),call(8,'persona_get',work),call(9,'memory_status',{partition:'chat'}),
    call(10,'memory_append',{...work,text:'x',admin:true}),call(11,'memory_search',{partition:'bad',query:'x'}),
    call(12,'memory_correct',{...work,id:'1',text:'x'}),call(13,'pet_express',{...work,action:'unknown'}),
    call(14,'memory_status',{}),call(15,'memory_timeline',{...work,limit:0}),rpc(16,'unknown')];
  const frames=[rpc(17,'initialize',{protocolVersion:'2025-11-25'}),call(18,'memory_search',{...work,query:'抹茶'})];
  const raw=await child(['mcp/server.mjs'],dir,requests.join('\n')+'\n'+frames.map(frame).join(''));
  const lines=raw.split('Content-Length: ');
  const messages=lines.shift().trim().split('\n').map(JSON.parse);
  assert.equal(messages.length,16);
  assert.equal(messages[0].result.protocolVersion,'2024-11-05');
  const definitions=messages[1].result.tools;
  assert.deepEqual(messages[0].result.capabilities,{tools:{},resources:{}});
  assert.equal(definitions.length,34);
  assert.equal(modelTools.length,13);
  assert.deepEqual(definitions.filter(x=>modelTools.some(y=>y.name===x.name)),modelTools);
  const entry=definitions.find(x=>x.name==='open_xingmi');
  assert.equal(entry.title,'星米');
  assert.deepEqual(entry.inputSchema.required,[]);
  assert.deepEqual(entry._meta.ui,{resourceUri:uri});
  assert.deepEqual(entry._meta['com.google.antigravity/ui'].entrypoints,[
    {type:'aux_pane',title:'星米',hideFloatingComposer:true},{type:'global',title:'星米'}]);
  for (const name of appNames)
    assert.deepEqual(definitions.find(x=>x.name===name)?._meta,{ui:{visibility:['app']}},name);
  assert.ok(['agy_memory_status','agy_memory_search','agy_memory_artifacts','agy_memory_sync']
    .every(n=>definitions.some(x=>x.name===n)));
  assert.ok(definitions.every(x=>x.inputSchema.additionalProperties===false));
  assert.equal(value(messages[2]).text,'星米');
  assert.equal(value(messages[3])[0].text,'星米');
  assert.equal(value(messages[4]).supersedes_id,1);
  assert.equal(value(messages[5]).length,2);
  assert.equal(value(messages[6]).count,1);
  assert.equal(value(messages[7]).name,'星米');
  assert.equal(value(messages[8]).count,0);
  for (const msg of messages.slice(9,15)) assert.equal(msg.error.code,-32602);
  assert.equal(messages[15].error.code,-32601);
  const framed=lines.map(s=>{
    const [size,raw]=s.split('\r\n\r\n');
    assert.equal(+size,Buffer.byteLength(raw));
    return JSON.parse(raw);
  });
  assert.equal(framed[0].result.protocolVersion,'2025-11-25');
  assert.equal(value(framed[1])[0].text,'抹茶');
});

// Keep the live-context reader and all writes inside the same disposable fixture.
async function appCalls(dir,requests,overrides={}) {
  const setup='Object.assign(process.env,'+JSON.stringify({
    NEKOGRAVITY_AGY_HOME:path.join(dir,'agy'),...overrides
  })+')';
  const output=await child(['--import','data:text/javascript,'+encodeURIComponent(setup),'mcp/server.mjs'],
    dir,requests.join('\n')+'\n');
  return output.trim().split('\n').map(JSON.parse);
}
test('MCP advertises a self-contained app, validates resource URI and rejects empty or oversized HTML',async t=>{
  const dir=sandbox(t), read=rpc(2,'resources/read',{uri});
  const [list,html,bad]=await appCalls(dir,[rpc(1,'resources/list'),read,rpc(3,'resources/read',{uri:uri+'/..'})]);
  const common={uri,mimeType,_meta:{ui:{prefersBorder:false}}};
  assert.deepEqual(list.result.resources,[{...common,name:'星米伙伴',description:'常驻 AGY 侧边栏与全局视图的星米伙伴界面'}]);
  const source=fs.readFileSync(path.join(root,'mcp/app.html'),'utf8');
  assert.deepEqual(html.result.contents,[{...common,text:source}]);
  assert.match(source,/^<!doctype html/i);
  assert.ok(Buffer.byteLength(source)<1024*1024);
  assert.doesNotMatch(source,/<script\b[^>]*\bsrc\s*=|<link\b[^>]*\bhref\s*=/i);
  assert.equal(bad.error.code,-32602);
  const file=path.join(dir,'override.html');
  for (const size of [0,10*1024*1024]) {
    fs.writeFileSync(file,'');
    fs.truncateSync(file,size);
    const [response]=await appCalls(dir,[read],{NEKOGRAVITY_APP_HTML:file});
    assert.ok(response.error);
    assert.ok(!JSON.stringify(response).includes('override.html'));
  }
});
test('empty entrypoint launch, temporary status, touch and real binary assets over stdio',async t=>{
  const dir=sandbox(t);
  const [open,status,touch,poster,clip,alias]=await appCalls(dir,[call(1,'open_xingmi',{}),
    call(2,'app_status',{partition:'work'}),call(3,'app_interact',{zone:'head',event:'pet'}),
    call(4,'app_get_poster',{}),call(5,'app_get_clip',{}),call(6,'app_get_clip',{action:'thinking'})]);
  assert.match(open.result.content[0].text,/星米/);
  const initial=open.result.structuredContent;
  assert.equal(initial.initialView,'chat');
  assert.equal(initial.persona.name,'星米');
  assert.equal(initial.personas.length,3);
  for (const key of ['liveContext','vaultCount','settings','activity','mode','online']) assert.ok(key in initial,key);
  assert.equal(status.result.structuredContent.partition,'work');
  assert.equal(touch.result.structuredContent.action,'petting');
  assert.ok(touch.result.structuredContent.bubble);
  assert.equal(poster.result.structuredContent.mime,'image/webp');
  assert.equal(clip.result.structuredContent.mime,'video/webm');
  assert.equal(clip.result.structuredContent.loop,true);
  assert.equal(alias.result.structuredContent.resolved,'working');
  for (const [msg,file] of [[clip,'art_webm/idle.webm'],[alias,'art_webm/working.webm'],[poster,'art/idle.webp']]) {
    assert.deepEqual(msg.result.content,[{type:'text',text:'ok'}]);
    const bytes=Buffer.from(msg.result.structuredContent.dataBase64,'base64');
    assert.ok(bytes.equals(fs.readFileSync(path.join(root,'skins/gemini-chibi',file))));
  }
  assert.equal(fs.existsSync(path.join(dir,'runtime.json')),false);
});
test('temporary entrypoint follows a running AGY task without surfacing private sessions, secrets or paths',async t=>{
  const dir=sandbox(t),agy=path.join(dir,'agy');
  fs.mkdirSync(agy);
  const db=new DatabaseSync(path.join(agy,'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,preview TEXT,status TEXT,'+
      'not_fully_idle INTEGER,step_count INTEGER,last_modified_time TEXT,workspace_uris TEXT,killed INTEGER)');
    const add=db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,1,3,?,?,0)');
    const now=Date.now();
    add.run('example','整理星图 api_key=FAKE_VALUE','', 'RUNNING',new Date(now-5000).toISOString(),
      '["file:///C:/Users/SyntheticName/Sketch"]');
    add.run('hidden','__nekogravity_private','secret-note','RUNNING',new Date(now).toISOString(),'');
  } finally { db.close(); }
  const [open]=await appCalls(dir,[call(1,'open_xingmi',{})]);
  const data=open.result.structuredContent;
  assert.equal(data.status.heartbeat,data.heartbeat);
  assert.equal(data.activity.active,true);
  assert.equal(data.liveContext.active,true);
  assert.match(data.liveContext.currentTask.title,/整理星图/);
  assert.doesNotMatch(JSON.stringify(data),/SyntheticName|FAKE_VALUE|__nekogravity_private|secret-note/);
});
test('temporary MCP interactions rotate lines and keep the tap count across short-lived sidecars',async t=>{
  const dir=sandbox(t),agy=path.join(dir,'agy');
  fs.mkdirSync(agy);
  const db=new DatabaseSync(path.join(agy,'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,preview TEXT,status TEXT,'+
      'not_fully_idle INTEGER,step_count INTEGER,last_modified_time TEXT,workspace_uris TEXT,killed INTEGER)');
    db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,1,3,?,?,0)')
      .run('example','画星图','','RUNNING',new Date().toISOString(),'[]');
  } finally { db.close(); }
  const poses=['spit_proud','curious_peek','happy','petting','happy','spit_proud'];
  const replies=await appCalls(dir,poses.map((pose,i)=>call(i+1,'app_interact',{event:'tap',zone:'body',pose})));
  const taps=replies.map(r=>r.result.structuredContent);
  assert.deepEqual(taps.map(t=>t.action),poses);
  assert.deepEqual(taps.map(t=>t.bubble.includes('画星图')),[false,false,false,false,true,false]);
  assert.notEqual(taps[0].bubble,taps[5].bubble);
  assert.equal(fs.existsSync(path.join(dir,'runtime.json')),false);
});
test('app schemas reject unknown arguments, unsafe files, bad partitions and conflicting modes before starting a writer',async t=>{
  const dir=sandbox(t);
  const bad=[...appNames.map(n=>[n,{admin:true}]),['open_xingmi',{view:'other'}],['app_status',{partition:'all'}],
    ['app_get_clip',{action:'../idle'}],['app_chat',{text:''}],['app_mode',{desktopPet:true,agyOverlay:true}],
    ['app_settings',{petHeight:521}],['app_interact',{wasAnnoyed:1}],['app_memory_correct',{id:'1',text:'x'}],
    ['app_vault_swallow',{files:[{name:'../file',data:'YQ=='}]}],['app_vault_swallow',{files:[{name:'a',data:'!'}]}],
    ['app_vault_swallow',{files:[{name:'a',data:'YQ==',path:'file'}]}],['app_vault_spit',{id:'a',targetDir:'here'}]];
  const results=await appCalls(dir,bad.map(([name,args],i)=>call(i,name,args)));
  assert.equal(results.length,bad.length);
  for (const msg of results) assert.equal(msg.error?.code,-32602,bad[msg.id][0]);
  assert.deepEqual(fs.readdirSync(dir),[]);
});
test('app tools share the live writer for chat, settings, persona, notes, backup, modes and file round trips',async t=>{
  const dir=sandbox(t),desktop=path.join(dir,'desktop');
  fs.mkdirSync(desktop);
  let stops=0;
  const app=await startSidecar({dir,desktop,watch:false,native:false,pollNative:false,agyRoot:path.join(dir,'agy'),
    rpc:{online:false},drivers:{launch:()=>({stop:async()=>{ stops++; }})}});
  t.after(()=>app.close());
  const run=async requests=>{
    const messages=await appCalls(dir,requests.map(([name,args],i)=>call(i,name,args)));
    assert.equal(messages.length,requests.length);
    return messages.map(({result},i)=>{
      assert.ok(result?.structuredContent && !result.isError,requests[i][0]);
      return result.structuredContent;
    });
  };
  const bytes=Buffer.alloc(1024*1024,42);
  const upload={files:[{name:'roundtrip.bin',data:bytes.toString('base64')}],operation_id:'ingest-1'};
  const [open,chat,settings,persona,note,uploadResult,inventory,mode]=await run([
    ['open_xingmi',{partition:'work',view:'vault'}],['app_chat',{text:'你好'}],
    ['app_settings',{activityLevel:'quiet',muted:true,petHeight:260,autoMemory:false,chatModel:'flash'}],
    ['app_persona_set',{id:'matcha',description:'安静地陪着我。'}],
    ['app_memory_append',{text:'蓝莓'}],['app_vault_swallow',upload],['app_vault_list',{}],
    ['app_mode',{desktopPet:true}]]);
  assert.equal(open.initialView,'vault');
  assert.equal(open.partition,'work');
  assert.ok(chat.offline && chat.reply_text);
  assert.equal(settings.activityLevel,'quiet');
  assert.equal(persona.id,'matcha');
  assert.equal(mode.mode,'desktop_pet');
  assert.equal(inventory.items.length,1);
  const {id}=inventory.items[0];
  assert.equal(uploadResult.items[0].id,id);
  const [correct,pinnedNote,search,other,backup,spit,purged,delNote,panel,status,hist,cleared]=await run([
    ['app_memory_correct',{id:note.id,text:'草莓'}],
    ['app_memory_pin',{id:note.id+1,pinned:true}],
    ['app_memory_search',{query:'草莓'}],
    ['app_memory_search',{partition:'work'}],['app_memory_backup',{}],
    ['app_vault_spit',{id,operation_id:'restore-1'}],
    ['app_vault_purge',{maxAgeMs:0}],
    ['app_memory_delete',{id:note.id+1}],
    ['app_mode',{desktopPet:false}],['app_status',{}],
    ['app_chat_history',{partition:'chat'}],['app_chat_clear',{partition:'chat'}]]);
  assert.equal(correct.supersedes_id,note.id);
  assert.equal(pinnedNote.pinned,true);
  assert.equal(search.items[0].text,'草莓');
  assert.deepEqual(other.items,[]);
  assert.match(backup.sha256,/^[a-f0-9]{64}$/);
  assert.equal(spit.name,'roundtrip.bin');
  assert.equal(purged.purged,1);
  assert.equal(delNote.status,'archived');
  assert.ok(fs.readFileSync(path.join(desktop,spit.name)).equals(bytes));
  assert.equal(panel.mode,'sidecar_panel');
  assert.equal(stops,1);
  assert.equal(status.vaultCount,0);
  assert.equal(status.chatModel,'flash');
  assert.deepEqual(hist.items,[]);
  assert.equal(cleared.cleared,0);
  assert.equal(status.persona.description,'安静地陪着我。');
  assert.deepEqual(status.petPrefs,{height:260,muted:true});
  assert.equal(status.settings.autoMemory,false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'runtime.json'))).port,app.port);
});
test('desktop request without a writer leaves a persistent sidecar after MCP exits, even if Electron is unavailable',async t=>{
  const dir=sandbox(t),runtime=path.join(dir,'runtime.json');
  const [first]=await appCalls(dir,[call(1,'app_mode',{desktopPet:true})],{
    NEKOGRAVITY_ELECTRON_PATH:path.join(dir,'missing.exe'),USERPROFILE:dir,HOME:dir
  });
  const {pid,port}=JSON.parse(fs.readFileSync(runtime));
  assert.ok(Number.isSafeInteger(pid) && pid>0 && pid!==process.pid);
  t.after(async()=>{
    if (fs.existsSync(runtime) && JSON.parse(fs.readFileSync(runtime)).pid===pid) {
      process.kill(pid,'SIGTERM');
      for (let i=0;i<50;i++) {
        try { process.kill(pid,0); } catch { return; }
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.fail('Test sidecar did not exit');
    }
  });
  assert.match(first.result.structuredContent.message,/Electron/);
  const [second]=await appCalls(dir,[call(2,'app_status',{})]);
  assert.equal(second.result.structuredContent.message,first.result.structuredContent.message);
  assert.deepEqual(JSON.parse(fs.readFileSync(runtime)),{pid,port});
});
test('an MCP client started first yields its temporary writer to the native host while stdin stays open',async t=>{
  const dir=sandbox(t);
  const proc=spawn(process.execPath,['mcp/server.mjs'],{cwd:root,env:env(dir),windowsHide:true});
  t.after(async()=>{if (proc.exitCode===null) {proc.stdin.end();await once(proc,'close');}});
  const send=async(line)=>{
    proc.stdin.write(line+'\n');
    const [out]=await once(proc.stdout,'data',{signal:AbortSignal.timeout(4000)});
    return value(JSON.parse(out));
  };
  const receipt=await send(call(1,'memory_append',{partition:'work',text:'before pane'}));
  assert.equal(receipt.text,'before pane');
  const app=await startSidecar({dir,watch:false,native:false,rpc:{online:false}});
  t.after(()=>app.close());
  const status=await send(call(2,'memory_status',{partition:'work'}));
  assert.equal(status.count,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'runtime.json'))).port,app.port);
});
test('MCP attaches to live writer and broadcasts pet_express through the SSE stream',async t=>{
  const dir=sandbox(t),app=await startSidecar({dir,watch:false,native:false,rpc:{online:false}});
  t.after(()=>app.close());
  const stream=await fetch('http://127.0.0.1:'+app.port+'/api/events',{signal:AbortSignal.timeout(5000)});
  const reader=stream.body.getReader();
  await reader.read();
  const out=await child(['mcp/server.mjs'],dir,call(9,'pet_express',{partition:'work',action:'happy',bubble:'好呀'})+'\n');
  const pet=value(JSON.parse(out));
  assert.equal(pet.action,'happy');
  const event=Buffer.from((await reader.read()).value).toString();
  assert.equal(JSON.parse(event.slice(6)).pet.bubble,'好呀');
  await reader.cancel();
});
test('MCP App authenticates against native bridgeOnly sidecar while unauthenticated and Origin calls stay 403',async t=>{
  const dir=sandbox(t),desktop=path.join(dir,'desktop');
  fs.mkdirSync(desktop);
  class FakeSidecarApp {
    page() {}
    api() {}
    async run() {
      const s=http.createServer((req,res)=>res.writeHead(200).end('sdk'));
      await new Promise(r=>s.listen(0,'127.0.0.1',r));
      return s;
    }
  }
  const app=await startSidecar({
    dir,desktop,watch:false,native:true,pollNative:false,
    loadSdk:async()=>({SidecarApp:FakeSidecarApp}),rpc:{online:false}
  });
  t.after(()=>app.close());
  assert.equal(app.native,true);
  const unauth=await fetch('http://127.0.0.1:'+app.port+'/api/status',{
    method:'POST',headers:{'Content-Type':'application/json'},body:'{}'
  });
  assert.equal(unauth.status,403);
  const {token}=JSON.parse(fs.readFileSync(path.join(dir,'mcp_bridge.token'),'utf8'));
  const spoof=await fetch('http://127.0.0.1:'+app.port+'/api/status',{
    method:'POST',
    headers:{'Content-Type':'application/json','Origin':'http://127.0.0.1:'+app.port,'X-NekoGravity-Mcp':token},
    body:'{}'
  });
  assert.equal(spoof.status,403);
  const [open,tap]=await appCalls(dir,[
    call(1,'open_xingmi',{}),
    call(2,'app_interact',{partition:'chat',zone:'head',event:'pet'})
  ]);
  assert.ok(!open.result.isError && open.result.structuredContent.skin==='gemini-chibi');
  assert.ok(!tap.result.isError && tap.result.structuredContent.action==='petting');
});
