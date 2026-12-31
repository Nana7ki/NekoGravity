import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { dataDir, strictJSON, object, validId } from '../lib/common.mjs';
import { checkChain, safeName, redact } from '../lib/redactor.mjs';
import { POSES } from '../sidecars/nekogravity/renderer/behavior.js';
import { tools, validate } from '../lib/tools.mjs';

const versions = ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'];
const root = path.resolve(import.meta.dirname,'..');
const skin = path.join(root,'skins','gemini-chibi');
const MiB = 1024*1024, max = 12*MiB; // 8 MiB of files plus base64 and the RPC envelope
const uri = 'ui://nekogravity/app.html';
const bridgeDenied = new Error('原生侧车暂未向星米面板开放访问，请检查插件版本。');
const resource = {uri,mimeType:'text/html;profile=mcp-app',_meta:{ui:{prefersBorder:false}}};
const choice = (...values)=>({type:'string',enum:values});
const bool = {type:'boolean'};
const string = (maxLength,minLength=1)=>({type:'string',minLength,maxLength});
const text = string(4096);
const id = {...string(128),pattern:'^[a-zA-Z0-9_-]+$'};
// Transitions are intentionally non-enumerable in the legacy model contract.
const action = choice(...Object.getOwnPropertyNames(POSES),'walk');
const schema = (properties,required=[])=>({type:'object',additionalProperties:false,properties,required});
const partition = choice('work','chat');
const file = schema({name:string(255),data:{...string(4*Math.ceil(8*MiB/3),0),pattern:'^[A-Za-z0-9+/]*={0,2}$'}},['name','data']);
const entry = {
  name:'open_xingmi',title:'星米',
  description:'打开星米伙伴侧边栏（实时同步 AGY 任务、陪聊、互动、背包与全桌面悬浮开关）',
  inputSchema:schema({partition,view:choice('chat','vault','prefs')}),
  _meta:{ui:{resourceUri:uri},'com.google.antigravity/ui':{entrypoints:[
    {type:'aux_pane',title:'星米',hideFloatingComposer:true},{type:'global',title:'星米'}
  ]}}
};
const routes = new Map([[entry.name,'/api/status']]);
function appTool(name,description,route,properties={},required=[]) {
  if (route) routes.set(name,'/api/'+route);
  return {name,description,inputSchema:schema(route?{partition,...properties}:properties,required),
    _meta:{ui:{visibility:['app']}}};
}
const appTools = [entry,
  appTool('app_status','查看星米和 AGY 的近况。','status'),
  appTool('app_chat','和星米聊聊。','chat',{text},['text']),
  appTool('app_chat_history','查看当前分区的历史对话。','chat/history',{limit:{type:'integer',minimum:1,maximum:60}}),
  appTool('app_chat_clear','清空当前分区的历史对话。','chat/clear'),
  appTool('app_interact','和星米互动。','pet/interact',{
    zone:choice('head','face','body'),pose:action,event:choice('pet','tap','poke','work_start','work_done'),
    wasSleeping:bool,wasAnnoyed:bool}),
  appTool('app_mode','切换星米出现的位置。','mode',{agyOverlay:bool,desktopPet:bool}),
  appTool('app_settings','调整陪伴偏好。','settings',{activityLevel:choice('quiet','balanced','lively'),
    autoMemory:bool,petHeight:{type:'integer',minimum:200,maximum:520},muted:bool,
    chatModel:choice('flash_lite','flash')}),
  appTool('app_vault_list','看看背包里的文件。','vault/list'),
  appTool('app_vault_swallow','将文件副本放进背包。','vault/swallow',{
    files:{type:'array',items:file,minItems:1,maxItems:32},operation_id:id},['files']),
  appTool('app_vault_spit','把文件放回桌面。','vault/spit',{id,operation_id:id},['id']),
  appTool('app_vault_purge','清理已取回的过期物理缓存副本。','vault/purge',{maxAgeMs:{type:'integer',minimum:0}}),
  appTool('app_memory_search','查找记事。','memory/search',{query:string(4096,0)}),
  appTool('app_memory_append','添加记事。','memory/append',{text},['text']),
  appTool('app_memory_correct','更正记事。','memory/correct',{id:{type:'integer',minimum:1},text},['id','text']),
  appTool('app_memory_pin','置顶或取消置顶记事。','memory/pin',{id:{type:'integer',minimum:1},pinned:bool},['id','pinned']),
  appTool('app_memory_delete','软删除（归档）一条记事。','memory/delete',{id:{type:'integer',minimum:1}},['id']),
  appTool('app_memory_backup','在本机备份记事。','memory/backup'),
  appTool('app_persona_set','选择性格。','persona/set',{id,description:string(500)},['id']),
  appTool('app_get_clip','读取星米的动作。',null,{action}),
  appTool('app_get_poster','读取星米的静态立绘。',null)
];
function matches(v,s) {
  if (s.enum) return s.enum.includes(v);
  switch (s.type) {
    case 'boolean': return typeof v==='boolean';
    case 'integer': return Number.isSafeInteger(v) && v>=s.minimum && v<=(s.maximum??Number.MAX_SAFE_INTEGER);
    case 'string': return typeof v==='string' && v.length<=s.maxLength && v.trim().length>=s.minLength &&
      (!s.pattern || new RegExp(s.pattern).test(v));
    case 'array': return Array.isArray(v) && v.length>=s.minItems && v.length<=s.maxItems && v.every(x=>matches(x,s.items));
    case 'object': return object(v) && s.required.every(k=>Object.hasOwn(v,k)) &&
      Object.keys(v).every(k=>Object.hasOwn(s.properties,k) && matches(v[k],s.properties[k]));
    default: return false;
  }
}
function validateCall(name,args) {
  const def = appTools.find(t=>t.name===name);
  if (!def) return validate(name,args);
  if (!matches(args,def.inputSchema)) throw new TypeError();
  if (args.operation_id!==undefined) validId(args.operation_id);
  if (typeof args.id==='string') validId(args.id);
  if (name==='app_mode' && args.desktopPet && args.agyOverlay) throw new TypeError();
  if (name==='app_vault_swallow') {
    let total=0;
    for (const {name,data} of args.files) {
      safeName(name);
      const bytes=Buffer.from(data,'base64');
      total+=bytes.length;
      if (total>8*MiB || bytes.toString('base64')!==data) throw new TypeError();
    }
  }
}

function readBounded(file,limit) {
  const stat=checkChain(file);
  if (!stat.isFile() || !stat.size || stat.size>=limit) throw new RangeError();
  const bytes=fs.readFileSync(file);
  if (bytes.length!==stat.size) throw new RangeError();
  return bytes;
}
function poster() {
  return {mime:'image/webp',dataBase64:readBounded(path.join(skin,'art','idle.webp'),max).toString('base64')};
}
function clip(action='idle') {
  const dir=path.join(skin,'art_webm');
  try {
    const {canvas,clips,aliases}=strictJSON(readBounded(path.join(dir,'manifest.json'),MiB));
    const aliasesForAction=aliases?.[action];
    const candidates=[action].concat(aliasesForAction??[]);
    for (const resolved of candidates) {
      if (typeof resolved!=='string' || !Object.hasOwn(clips,resolved)) continue;
      const clipMeta=clips[resolved];
      const {file,loop,fps,frames}=clipMeta;
      if (typeof file!=='string' || !/^[\w-]+\.webm$/.test(file)) throw new TypeError();
      const source=path.join(dir,file);
      if (!checkChain(source,true)) continue;
      return {action,resolved,mime:'video/webm',loop,fps,frames,manifestCanvas:canvas,clipMeta,
        dataBase64:readBounded(source,max).toString('base64')};
    }
  } catch (e) {
    if (e.code!=='ENOENT') throw e;
  }
  return {action,resolved:'idle',loop:false,frames:1,fps:0,...poster()};
}
function discover() {
  try {
    const dir = dataDir();
    const {pid,port} = strictJSON(fs.readFileSync(path.join(dir,'runtime.json')));
    if (Number.isInteger(port) && port>0 && port<=65535 && Number.isSafeInteger(pid) && pid>0) {
      process.kill(pid,0);
      let token = '';
      try {
        const bridge = strictJSON(fs.readFileSync(path.join(dir,'mcp_bridge.token')));
        if (bridge.pid===pid && bridge.port===port && typeof bridge.token==='string' && bridge.token.length>=16)
          token = bridge.token;
      } catch { /* legacy sidecar without token file */ }
      return {port,token};
    }
  } catch { /* sidecar not started */ }
}
async function persistentEndpoint() {
  const proc=spawn(process.execPath,[path.join(root,'sidecars','nekogravity','server.mjs'),'--port','0'],{
    cwd:root,detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,NEKOGRAVITY_DATA_DIR:dataDir()}
  });
  proc.unref();
  await once(proc,'spawn');
  const until=Date.now()+3000;
  while (Date.now()<until) {
    const found=discover();
    if (found) return found;
    await delay(40);
  }
  throw new Error('Sidecar unavailable');
}
async function proxy(route,body) {
  let endpoint = discover(), temporary;
  if (!endpoint && route==='/api/mode' && (body.desktopPet || body.agyOverlay)) endpoint=await persistentEndpoint();
  if (!endpoint) {
    const {startSidecar} = await import('../sidecars/nekogravity/server.mjs');
    try {
      temporary = await startSidecar({port:0,native:false,watch:false,pollNative:route==='/api/status'});
      endpoint = discover() ?? {port:temporary.port,token:''};
    } catch (error) {
      // A concurrently starting host can acquire the writer lease first.
      for (let i=0;i<20 && !endpoint;i++) {
        await delay(25);
        endpoint = discover();
      }
      if (!endpoint) throw error;
    }
  }
  try {
    const headers = {'Content-Type':'application/json'};
    if (endpoint.token) headers['X-NekoGravity-Mcp'] = endpoint.token;
    const res = await fetch(`http://127.0.0.1:${endpoint.port}${route}`,{method:'POST',redirect:'error',
      headers,body:JSON.stringify(body),
      signal:AbortSignal.timeout(route==='/api/chat'?55000:route.startsWith('/api/vault/')?30000:6500)});
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status===403) throw bridgeDenied;
      throw new Error('调用失败');
    }
    return await res.json();
  } finally {
    // An idle MCP client must never prevent the native pane from starting.
    await temporary?.close();
  }
}
const result=(structuredContent,text='ok')=>({content:[{type:'text',text}],structuredContent});
function publicData(data) {
  if (Array.isArray(data)) return data.map(publicData);
  if (object(data)) return Object.fromEntries(Object.entries(data)
    .filter(([k])=>!/^(?:token|authorization|password|secret|api[_-]?key|cookie|path|targetDir)$/i.test(k))
    .map(([k,v])=>[k,publicData(v)]));
  if (typeof data==='string') return redact(data).replace(/(?:[a-z]:)?[\\/](?:users|home)[\\/][^\r\n]*/gi,'[PATH]');
  return data;
}
async function call(name,args) {
  if (name==='app_get_clip') return result(clip(args.action));
  if (name==='app_get_poster') return result(poster());
  if (!routes.has(name)) {
    const data=await proxy('/api/tool',{name,args});
    return {content:[{type:'text',text:JSON.stringify(data)}]};
  }
  const {view='chat',partition='chat',...params}=args;
  const body={partition,...params};
  if (name==='app_mode' && !Object.keys(params).length) body.desktopPet=false;
  const data=publicData(await proxy(routes.get(name),body));
  if (name===entry.name) {
    const {version,heartbeat,running,message}=data;
    return result({...data,status:{version,heartbeat,running,message},initialView:view},'星米在这里，随时可以聊聊。');
  }
  return result(Array.isArray(data)?{items:data}:data);
}
const error = (code,message)=>({error:{code,message}});
async function dispatch(req) {
  if (!object(req) || req.jsonrpc!=='2.0' || typeof req.method!=='string' ||
    ('id' in req && req.id!==null && !['string','number'].includes(typeof req.id)))
    return error(-32600,'Invalid Request');
  if (!Object.hasOwn(req,'id')) return null;
  const p = req.params ?? {};
  if (!object(p)) return error(-32602,'Invalid params');
  switch (req.method) {
    case 'initialize': return {result:{
      protocolVersion:versions.includes(p.protocolVersion)?p.protocolVersion:versions.at(-1),
      capabilities:{tools:{},resources:{}},serverInfo:{name:'nekogravity',version:'2.0.1'}
    }};
    case 'ping': return {result:{}};
    case 'resources/list': return {result:{resources:[{...resource,name:'星米伙伴',
      description:'常驻 AGY 侧边栏与全局视图的星米伙伴界面'}]}};
    case 'resources/read':
      if (p.uri!==uri) return error(-32602,'Unknown resource');
      try {
        const file=process.env.NEKOGRAVITY_APP_HTML || path.join(root,'mcp','app.html');
        const text=new TextDecoder('utf-8',{fatal:true}).decode(readBounded(file,10*MiB));
        if (!text.trim()) throw new RangeError();
        return {result:{contents:[{...resource,text}]}};
      } catch { return error(-32603,'无法读取星米界面。'); }
    case 'tools/list': return {result:{tools:[...tools,...appTools]}};
    case 'tools/call':
      try {
        if (Object.keys(p).some(k=>!['name','arguments','_meta'].includes(k))) throw new TypeError();
        if (p.arguments===undefined && appTools.some(t=>t.name===p.name)) p.arguments={};
        validateCall(p.name,p.arguments);
      } catch { return error(-32602,'Invalid params'); }
      try { return {result:await call(p.name,p.arguments)}; }
      catch (e) {
        const text=e===bridgeDenied?e.message:'暂时无法完成操作，请检查本地服务与记录。';
        return {result:{isError:true,content:[{type:'text',text}]}};
      }
    default: return error(-32601,'Method not found');
  }
}
async function send(id,response,framed) {
  if (!response) return;
  const json = JSON.stringify({jsonrpc:'2.0',id,...response});
  if (!process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : json+'\n'))
    await once(process.stdout,'drain');
}
// Grow geometrically so a large upload split across small pipe writes stays linear.
let storage=Buffer.allocUnsafe(65536),pending=storage.subarray(0,0),scanned=0;
async function receive(chunk) {
  const size=pending.length+chunk.length;
  if (size>storage.length) storage=Buffer.allocUnsafe(Math.max(size,storage.length*2));
  if (pending.buffer!==storage.buffer || pending.byteOffset!==storage.byteOffset) pending.copy(storage);
  chunk.copy(storage,pending.length);
  pending=storage.subarray(0,size);
  while (pending.length) {
    const nl = pending.indexOf(10,scanned);
    if (nl<0) { scanned=pending.length; break; }
    scanned=0;
    const framed = /^content-/i.test(pending.subarray(0,8).toString('ascii'));
    let raw;
    if (framed) {
      const headerEnd = pending.indexOf('\r\n\r\n');
      if (headerEnd<0 && pending.length<8192) break;
      if (headerEnd<0 || headerEnd>8192) throw new SyntaxError();
      const headers = pending.subarray(0,headerEnd).toString('ascii').split('\r\n');
      const lengths = headers.filter(h=>/^Content-Length:/i.test(h));
      const len = /^Content-Length:\s*(\d+)$/i.exec(lengths[0])?.[1];
      if (lengths.length!==1 || len===undefined || +len>max) throw new SyntaxError();
      const end = headerEnd+4+Number(len);
      if (pending.length<end) break;
      raw = pending.subarray(headerEnd+4,end);
      pending = pending.subarray(end);
    } else {
      if (nl>max) throw new SyntaxError();
      raw = pending.subarray(0,nl);
      pending = pending.subarray(nl+1);
      if (!raw.toString().trim()) continue;
    }
    try {
      const message = strictJSON(raw);
      const upload=message?.method==='tools/call' && message.params?.name==='app_vault_swallow';
      const response = raw.length>MiB && !upload ? error(-32602,'Request too large') : await dispatch(message);
      await send(response?.error?.code===-32600?null:message?.id??null,response,framed);
    } catch { await send(null,error(-32700,'Parse error'),framed); }
  }
  if (pending.length>max+8192) throw new SyntaxError();
}
try {
  for await (const chunk of process.stdin) await receive(chunk);
  if (pending.length) await receive(Buffer.from('\n'));
} catch { await send(null,error(-32700,'Parse error'),false); }

