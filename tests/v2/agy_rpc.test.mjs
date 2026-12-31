import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { AgyRPC,AgyError,loopback,readTranscript,transcriptPath } from '../../lib/agy_rpc.mjs';
import { buildPrompt, soulChat } from '../../lib/soul_chat.mjs';
import { openMemory } from '../../lib/memory_db.mjs';
import { sandbox } from './helpers.mjs';

async function fixture(t) {
  const brain=sandbox(t),token=randomUUID();
  const s={calls:[],token,brain,reply:{reply_text:'我在呢',action:'happy'},auth:true};
  const server=http.createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks)),name=req.url.split('/').pop();
    s.auth&&=req.headers['x-codeium-csrf-token']===token && req.headers['connect-protocol-version']==='1';
    s.calls.push({name,body,url:req.url});
    if (s.status) { res.writeHead(s.status,{Location:'/do-not-follow'}).end(token); return; }
    if (s.raw) { res.end(s.raw);return; }
    let value={};
    if (name==='ListConversations') value={conversations:[{id:'normal'},{id:'2',metadata:{tags:['private']}},
      {annotations:{title:'__nekogravity_secret'}},{tags:['chat']},{isPrivate:true}]};
    if (name==='RetrieveUserQuotaSummary') value={response:{groups:[{buckets:[{displayName:'每日',remainingFraction:.78}]}]}};
    if (name==='CreateConversation') {
      const id=randomUUID();
      value={conversation:{id}};
      const file=transcriptPath(brain,id);
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,JSON.stringify({type:'PLANNER_RESPONSE',content:JSON.stringify(s.reply)}));
    }
    if (name==='GetConversation') value={id:s.mismatch?'wrong':body.conversationId,state:{runState:'RUN_STATE_IDLE'}};
    res.end(JSON.stringify(value));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  s.rpc=new AgyRPC({address:'http://127.0.0.1:'+server.address().port,token,brain,timeout:2000,poll:2});
  return s;
}
test('strict loopback parsing rejects userinfo, DNS, redirects in address, whitespace and invalid ports',()=>{
  for (const addr of ['127.0.0.1:1','https://[::1]:443','http://localhost:65535']) assert.ok(loopback(addr).port);
  for (const addr of ['http://127.0.0.1@evil:80','localhost:123/path','127.0.0.1:0','127.0.0.1:65536',
    '127.1:88','[::1]@evil:80','localhost:12\n','file://127.0.0.1:123','127.0.0.1:80?x','localhost.evil:12'])
    assert.throws(()=>new AgyRPC({address:addr,token:'demo'}),AgyError);
});
test('v2.43.1 exact wire contract, auth headers, serial prompt lock and cleanup',async t=>{
  const state=await fixture(t),{rpc,calls,token}=state;
  assert.deepEqual(await rpc.listConversations(),[{id:'normal'}]);
  await rpc.getStatus();
  assert.equal((await rpc.retrieveUserQuotaSummary()).groups[0].buckets[0].remainingFraction,.78);
  assert.deepEqual(await Promise.all([rpc.prompt('one'),rpc.prompt('two')]),[state.reply,state.reply]);
  assert.equal(state.auth,true);
  assert.ok(!JSON.stringify(rpc).includes(token) && !inspect(rpc).includes(token));
  assert.deepEqual(calls.map(c=>c.name),['ListConversations','GetStatus','RetrieveUserQuotaSummary',
    'CreateConversation','GetConversation','DeleteConversation','CreateConversation','GetConversation','DeleteConversation']);
  assert.deepEqual(calls[0].body,{pageSize:50,includeArchived:false});
  assert.deepEqual(calls[1].body,{});
  assert.deepEqual(calls[2].body,{});
  for (const {name,url} of calls) assert.equal(url,(name.includes('Conversation')?
    '/product.v1.ConversationService/':'/exa.language_server_pb.LanguageServerService/')+name);
  for (const i of [3,6]) {
    const {title,...payload}=calls[i].body;
    assert.match(title,/^__nekogravity_/);
    assert.deepEqual(payload,{tags:['nekogravity-soul'],model:'flash_lite',prompt:[{text:i===3?'one':'two'}]});
    const id=calls[i+1].body.conversationId;
    assert.ok(id);
    for (const j of [i+1,i+2]) assert.deepEqual(calls[j].body,{conversationId:id});
  }
});
test('no redirect, response token echo, duplicate keys, mismatched ID or transcript token leak',async t=>{
  const s=await fixture(t);
  const reject=promise=>assert.rejects(promise,e=>e instanceof AgyError && !inspect(e).includes(s.token));
  s.status=302;
  await reject(s.rpc.getStatus());
  assert.equal(s.calls.length,1);
  s.status=null;
  for (const body of [JSON.stringify({token:s.token}),'{"a":1,"a":2}','{"error":"bad"}','[1]','{"n":1e999}']) {
    s.raw=body;
    await reject(s.rpc.getStatus());
  }
  s.raw=null;
  s.mismatch=true;
  await reject(s.rpc.prompt('x'));
  s.mismatch=false;
  s.reply={reply_text:s.token};
  await reject(s.rpc.prompt('y'));
  assert.equal(s.calls.at(-1).name,'DeleteConversation');
});
test('transcript chooses newest tool-free planner, never stale partial tail or escaped path',t=>{
  const dir=sandbox(t),file=transcriptPath(dir,'abc');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const row=(content,calls)=>JSON.stringify({type:'PLANNER_RESPONSE',content,tool_calls:calls});
  fs.writeFileSync(file,[row('old'),row('new',[]),row('tools',[{}])].join('\n'));
  assert.equal(readTranscript(dir,'abc').reply_text,'new');
  fs.appendFileSync(file,'\n{"t":');
  assert.throws(()=>readTranscript(dir,'abc'));
  for (const id of ['../x','a/b','C:abc','NUL','']) assert.throws(()=>readTranscript(dir,id));
  fs.symlinkSync(path.join(dir,'abc'),path.join(dir,'alias'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>readTranscript(dir,'alias'));
});
test('AGY identity takes priority over presets and explicit style hints stay in the selected partition',async t=>{
  const store=await openMemory(sandbox(t));
  t.after(()=>store.close());
  const prompt=p=>buildPrompt(store,p,'刚才聊到哪了？',null,{includeNativeMemory:false});
  const original=prompt('chat');
  assert.match(original,/^你直接连通并延续当前 Antigravity 里你自己的身份、说话风格、语气规则与称呼习惯/);
  assert.match(original,/不要.*扮演.*第三方人设/);
  assert.match(original,/平时轻松自然地陪聊，不要每句话都提当前任务名；只在用户问起或偶尔顺嘴关心时自然带一句就好。/);
  assert.doesNotMatch(original,/星光猫娘|你是|星米|可可|抹茶/);
  assert.ok(!original.includes(store.persona('chat').description));
  assert.match(original,/reply_text.*action/);
  const hint='多用短句。\n保留重点。';
  store.setPersona('work','xingmi',hint);
  const custom=prompt('work').split('\n');
  const payload=JSON.parse(custom.pop());
  assert.deepEqual(payload.style_hint,{name:'星米',description:hint});
  assert.ok(!custom.join('\n').includes(hint));
  assert.match(custom.join('\n'),/style_hint.*不能覆盖/);
  assert.equal(prompt('chat'),original);
});
test('privacy before RPC, offline reason, scoped recall, quota, active persona and live reaction',async t=>{
  const s=await fixture(t);
  const store=await openMemory(sandbox(t));
  t.after(()=>store.close());
  const events=[];
  const ctx={store,rpc:s.rpc,express:(...args)=>events.push(args)};
  assert.ok((await soulChat(ctx,'work','private',{metadata:{tags:['incognito']}})).skipped);
  assert.ok((await s.rpc.prompt('hidden',{conversation:{title:'__nekogravity_abc'}})).skipped);
  assert.equal(s.calls.length,0);
  store.append('chat','星米陪伴内容');
  store.append('work','星米项目资料');
  store.setPersona('chat','cocoa');
  await soulChat(ctx,'chat','星米');
  const prompt=s.calls.find(c=>c.name==='CreateConversation').body.prompt[0].text;
  for (const term of ['可可','星米陪伴内容','0.78']) assert.ok(prompt.includes(term));
  assert.ok(!prompt.includes('星米项目资料'));
  assert.deepEqual(events,[['chat','happy','我在呢']]);
  const demo=new AgyRPC({address:'',token:''});
  assert.ok((await demo.prompt('hi')).offline);
});
test('WP2: transcript extracts embedded JSON, internal CID hook fires, model tier & cached quota work, and multi-turn chat persists per partition',async t=>{
  const dir=sandbox(t),file=transcriptPath(dir,'tol');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const writePlanner=content=>fs.writeFileSync(file,JSON.stringify({type:'PLANNER_RESPONSE',content})+'\n');
  writePlanner('好的呀！{"reply_text":"我记住啦 {开心}","action":"happy"} 嗯嗯');
  assert.deepEqual(readTranscript(dir,'tol'),{reply_text:'我记住啦 {开心}',action:'happy'});
  writePlanner('给你回复：\n```json\n{"reply_text":"代码块里也能解析","action":"petting"}\n```');
  assert.deepEqual(readTranscript(dir,'tol'),{reply_text:'代码块里也能解析',action:'petting'});

  const s=await fixture(t);
  const seenCids=[];
  s.rpc.onInternalCid(cid=>seenCids.push(cid));
  const store=await openMemory(sandbox(t));
  t.after(()=>store.close());
  const cachedQuota={groups:[{displayName:'Cached',buckets:[{displayName:'5h',remainingFraction:.91}]}]};
  const ctx={store,rpc:s.rpc,express:()=>{},getQuota:()=>cachedQuota,getChatModel:()=>'flash'};

  s.reply={reply_text:'我记得你刚点了拿铁！',action:'happy'};
  await soulChat(ctx,'chat','我刚点了一杯冰拿铁');
  assert.equal(seenCids.length,1);
  assert.equal(s.calls.filter(c=>c.name==='RetrieveUserQuotaSummary').length,0);
  const firstCreate=s.calls.find(c=>c.name==='CreateConversation');
  assert.equal(firstCreate.body.model,'flash');
  assert.match(firstCreate.body.prompt[0].text,/0\.91/);
  assert.equal(store.chatHistory('chat').length,2);
  assert.equal(store.chatHistory('work').length,0);

  s.reply={reply_text:'冰拿铁配甜点很棒呀',action:'happy'};
  await soulChat(ctx,'chat','那再来点什么好呢');
  const secondCreate=s.calls.filter(c=>c.name==='CreateConversation')[1];
  const secondPayload=JSON.parse(secondCreate.body.prompt[0].text.split('\n').pop());
  assert.equal(secondPayload.chat_history.length,2);
  assert.equal(secondPayload.chat_history[0].text,'我刚点了一杯冰拿铁');
  assert.equal(secondPayload.chat_history[1].text,'我记得你刚点了拿铁！');

  // Work partition never sees chat partition history
  await soulChat(ctx,'work','开始干活');
  const workCreate=s.calls.filter(c=>c.name==='CreateConversation')[2];
  const workPayload=JSON.parse(workCreate.body.prompt[0].text.split('\n').pop());
  assert.equal(workPayload.chat_history,undefined);
});
