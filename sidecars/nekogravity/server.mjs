import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { parseArgs } from 'node:util';
import { atomicWrite, dataDir, object, partition, strictJSON } from '../../lib/common.mjs';
import { checkChain, prepareDir, redact } from '../../lib/redactor.mjs';
import { openMemory } from '../../lib/memory_db.mjs';
import { Vault, LedgerRecoveryNeededError, LedgerCorruptError, ConflictError, IntegrityError } from '../../lib/vault.mjs';
import { AgyRPC, AgyError, CHAT_MODELS } from '../../lib/agy_rpc.mjs';
import { soulChat, craftLiveReaction, actions } from '../../lib/soul_chat.mjs';
import { consolidateFromNativeSessions, consolidateTicket } from '../../lib/consolidator.mjs';
import { defaultAgyRoot, detectAgyActivity, readLiveAgyContext } from '../../lib/agy_native.mjs';
import { DesktopWatcher } from '../../lib/desktop_watcher.mjs';
import { invoke, tools } from '../../lib/tools.mjs';
import { LiveRuntime, modes, requestedMode } from './lib/live_runtime.mjs';
import { findElectron } from './lib/desktop_launcher.mjs';
import { fileOperation } from './lib/vault_worker.mjs';
import { serveMedia, safeTarget } from './lib/media_serve.mjs';

const here = import.meta.dirname;
const root = path.resolve(here,'../..');
const skin = 'gemini-chibi';
const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.webp':'image/webp','.png':'image/png'};
const readonly = new Set(['/api/status','/api/memory/search','/api/memory/timeline','/api/memory/status',
  '/api/vault/list','/api/persona/get','/api/pet/state','/api/quota','/api/settings',
  '/api/chat/history','/api/runtime/status',
  '/api/agy/memory/status','/api/agy/memory/search','/api/agy/memory/artifacts']);
const toolPaths = new Map(tools.map(t=>['/api/'+t.name.replaceAll('_','/'),t.name]));
const routes = new Set([...readonly,...toolPaths.keys(),'/api/memory/backup','/api/persona/set',
  '/api/vault/swallow','/api/vault/spit','/api/vault/purge','/api/chat','/api/chat/clear','/api/skin','/api/mode','/api/events-ticket',
  '/api/runtime/install','/api/agy/memory/sync','/api/agy/memory/import','/api/pet/interact']);
const mcpAppRoutes = new Set(['/api/status','/api/chat','/api/chat/history','/api/chat/clear','/api/pet/interact','/api/mode','/api/settings',
  '/api/vault/list','/api/vault/swallow','/api/vault/spit','/api/vault/purge','/api/memory/search','/api/memory/append',
  '/api/memory/correct','/api/memory/pin','/api/memory/delete','/api/memory/backup','/api/persona/set']);
const ACTIVITY_LEVELS = new Set(['quiet','balanced','lively']);
const SKY_THEMES = new Set(['auto','night','dawn','day','dusk']);
const WORK_TTL_MS = 35000;
const INTERNAL_CID_TTL_MS = 10 * 60 * 1000;

function asset(url) {
  if (url==='/') return path.join(here,'panel/index.html');
  if (/^\/desktop\/(?:desktop_pet\.html|(?:desktop_pet|patrol|companion)\.js)$/.test(url)) return path.join(here,url);
  if (/^\/panel\/(?:index\.html|panel\.css|panel\.js)$|^\/renderer\/(?:rig|video_rig|springs|behavior|tap_lines|fx|sky)\.js$/.test(url))
    return path.join(here,url);
  if (/^\/skins\/gemini-chibi\/(?:skin\.json|art\/(?:rig\.json|(?:[a-z_]+|walk_[1-4])\.webp))$/.test(url))
    return path.join(root,url);
}
function serveFile(file,req,res) {
  if (!checkChain(file,true)?.isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200,{'Content-Type':types[path.extname(file)],'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'"});
  if (req.method==='HEAD') res.end();
  else fs.createReadStream(file).on('error',()=>res.destroy()).pipe(res);
}
function problem(e) {
  if (e instanceof LedgerRecoveryNeededError || e instanceof LedgerCorruptError ||
      e instanceof ConflictError || e instanceof IntegrityError) return [409,e.message];
  if (e instanceof AgyError) return [502,e.message];
  if (e instanceof TypeError && typeof e.message==='string' &&
      /^(?:为了|文件名|系统保留|文件路径|暂不支持|记忆内容|请选择|文件数量|写点想说|这条记事|清理时间)/.test(e.message)) {
    return [400,e.message];
  }
  if (e instanceof SyntaxError || e instanceof TypeError || e instanceof RangeError) return [400,'请检查输入内容和文件位置。'];
  return [503,'操作未完成，请检查文件或稍后再试。'];
}
async function bodyOf(req,route) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??'')) throw new TypeError();
  const max = route==='/api/vault/swallow' ? 24*1024*1024 : 1024*1024;
  const chunks = [];
  let size = 0;
  for await (const part of req) {
    if ((size+=part.length)>max) throw new RangeError();
    chunks.push(part);
  }
  return strictJSON(Buffer.concat(chunks));
}

const TICKET_QUARANTINE_CAP = 20;
const TICKET_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const TICKET_MAX_RETRIES = 3;

function quarantineTicket(dir,file,name) {
  try {
    const qDir = prepareDir(path.join(dir,'quarantine'));
    const target = path.join(qDir,`${Date.now()}-${name}`);
    fs.renameSync(file,target);
    const items = fs.readdirSync(qDir)
      .filter(n=>n.endsWith('.json'))
      .map(n=>({name:n,ts:Number(n.split('-')[0])||0}))
      .sort((a,b)=>b.ts-a.ts || b.name.localeCompare(a.name));
    for (const stale of items.slice(TICKET_QUARANTINE_CAP)) {
      fs.rmSync(path.join(qDir,stale.name),{force:true});
    }
  } catch {
    try { fs.rmSync(file,{force:true}); } catch { /* ignore */ }
  }
}

export function drainTickets(dir,store,options={}) {
  let changed = false;
  const isInternal = typeof options.isInternalCid === 'function' ? options.isInternalCid : () => false;
  const failures = options.failures instanceof Map ? options.failures : new Map();
  const now = options.now ?? Date.now();
  try {
    for (const name of fs.readdirSync(dir).filter(n=>/^[a-f0-9-]{36}\.json$/.test(n)).slice(0,128)) {
      const file = path.join(dir,name);
      try {
        const stat = checkChain(file);
        if (stat.size>16384) {
          quarantineTicket(dir,file,name);
          failures.delete(name);
          continue;
        }
        const row = strictJSON(fs.readFileSync(file));
        const {cid,time} = row;
        if (!Number.isSafeInteger(time) || typeof cid!=='string' ||
            time <= 0 || now - time > TICKET_MAX_AGE_MS) {
          quarantineTicket(dir,file,name);
          failures.delete(name);
          continue;
        }
        if (/^__nekogravity_/i.test(cid) || isInternal(cid)) {
          fs.unlinkSync(file);
          failures.delete(name);
          continue;
        }
        const result = consolidateTicket(row,store,options);
        if (result?.added>0) changed = true;
        fs.unlinkSync(file);
        failures.delete(name);
      } catch (err) {
        const count = (failures.get(name) || 0) + 1;
        if (err instanceof SyntaxError || err instanceof TypeError || count >= TICKET_MAX_RETRIES) {
          quarantineTicket(dir,file,name);
          failures.delete(name);
        } else {
          failures.set(name, count);
        }
      }
    }
  } catch { /* retry on next tick */ }
  return changed;
}

function service(dir,store,vault,rpc,drivers,options={}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const pollNative = options.pollNative !== false;
  const longWorkMs = Number.isFinite(options.longWorkMs) ? options.longWorkMs : 10000;
  const minWorkMs = Number.isFinite(options.minWorkMs) ? options.minWorkMs : 4000;
  const startCooldownMs = Number.isFinite(options.announceCooldownMs) ? options.announceCooldownMs : 25000;
  const doneCooldownMs = Number.isFinite(options.doneCooldownMs) ? options.doneCooldownMs : 12000;
  const settings = path.join(dir,'panel.json');
  const prefsFile = path.join(dir,'settings.json');
  let activityLevel = 'balanced', autoMemory = true, petHeight = 320, muted = false, chatModel = 'flash_lite';
  let dndFullscreen = true, autoLedge = false, skyTheme = 'auto';
  const savePrefs = ()=>{
    const payload = {activityLevel,autoMemory};
    if (petHeight !== 320) payload.petHeight = petHeight;
    if (muted) payload.muted = muted;
    if (chatModel !== 'flash_lite') payload.chatModel = chatModel;
    if (!dndFullscreen) payload.dndFullscreen = false;
    if (autoLedge) payload.autoLedge = true;
    if (skyTheme !== 'auto') payload.skyTheme = skyTheme;
    atomicWrite(prefsFile,JSON.stringify(payload));
  };
  // Old preferences described a placeholder. They must never trigger CDP or
  // start a desktop process without an explicit action in the new session.
  if (checkChain(settings,true)) {
    const old=strictJSON(fs.readFileSync(settings));
    if (!object(old) || typeof old.skin!=='string' || ![...modes,'sidebar','desktop','overlay'].includes(old.mode)) throw new TypeError();
    if (old.skin!==skin || old.mode!==modes[0]) atomicWrite(settings,JSON.stringify({skin,mode:modes[0]}));
  }
  if (checkChain(prefsFile,true)) {
    const saved=strictJSON(fs.readFileSync(prefsFile));
    if (object(saved)) {
      if (typeof saved.activityLevel==='string' && ACTIVITY_LEVELS.has(saved.activityLevel)) activityLevel=saved.activityLevel;
      if (typeof saved.autoMemory==='boolean') autoMemory=saved.autoMemory;
      if (Number.isInteger(saved.petHeight) && saved.petHeight>=200 && saved.petHeight<=520) petHeight=saved.petHeight;
      if (typeof saved.muted==='boolean') muted=saved.muted;
      if (typeof saved.chatModel==='string' && CHAT_MODELS.has(saved.chatModel)) chatModel=saved.chatModel;
      if (typeof saved.dndFullscreen==='boolean') dndFullscreen=saved.dndFullscreen;
      if (typeof saved.autoLedge==='boolean') autoLedge=saved.autoLedge;
      if (typeof saved.skyTheme==='string' && SKY_THEMES.has(saved.skyTheme)) skyTheme=saved.skyTheme;
    }
  }
  const internalCids = new Map();
  function pruneInternalCids(now = Date.now()) {
    for (const [id, exp] of internalCids) if (exp <= now) internalCids.delete(id);
  }
  function registerInternalCid(cid) {
    if (typeof cid !== 'string' || !cid) return;
    const now = Date.now();
    pruneInternalCids(now);
    internalCids.set(cid, now + INTERNAL_CID_TTL_MS);
    if (internalCids.size > 256) internalCids.delete(internalCids.keys().next().value);
  }
  function isInternalCid(cid) {
    if (typeof cid !== 'string' || !cid) return false;
    if (/^__nekogravity_/i.test(cid)) return true;
    const exp = internalCids.get(cid);
    if (!exp) return false;
    if (exp <= Date.now()) { internalCids.delete(cid); return false; }
    return true;
  }
  if (typeof rpc?.onInternalCid === 'function') rpc.onInternalCid(registerInternalCid);
  let workUntil = 0, workActive = false;
  let nativeActivity = {available:false,active:false,runningCount:0,sessions:[]};
  let rpcActive = false;
  let cachedLive = null, cachedLiveAt = 0;
  let announcementSeq = 0;
  let workStartedAt = 0, lastAnnouncedAt = 0, lastActiveTaskTitle = '';
  function probeNativeActivity(now = Date.now()) {
    const probed = detectAgyActivity({agyRoot,now});
    if (!probed.sessions?.length || !internalCids.size) return probed;
    const sessions = probed.sessions.filter(s => !isInternalCid(s.id));
    return {...probed, sessions, runningCount: sessions.length, active: sessions.length > 0};
  }
  function getLiveContext(force = false, now = Date.now()) {
    if (!pollNative && !force && !cachedLive) {
      return {available:false,active:false,runningCount:0,currentTask:null,lastUser:'',lastAgent:'',recentTurns:[],recentArtifacts:[],recentTopics:[],rulesSummary:''};
    }
    if (!force && cachedLive && now - cachedLiveAt < 2500) return cachedLive;
    const raw = readLiveAgyContext({agyRoot,now});
    const act = currentActivity(now);
    cachedLive = {
      ...raw,
      active: act.active,
      runningCount: act.runningCount,
      currentTask: raw.currentTask ? {...raw.currentTask, running: act.active && raw.currentTask.running} : null,
    };
    cachedLiveAt = now;
    return cachedLive;
  }
  function currentActivity(now = Date.now()) {
    const hookOn = workActive && workUntil > now;
    const nativeOn = Boolean(nativeActivity.active);
    const active = hookOn || nativeOn || rpcActive;
    const source = hookOn ? 'hook' : nativeOn ? 'native_db' : rpcActive ? 'rpc' : 'idle';
    const runningCount = nativeActivity.runningCount || (active ? 1 : 0);
    return {
      active,
      until: hookOn ? workUntil : 0,
      source,
      runningCount,
      sessions: nativeActivity.sessions || [],
    };
  }
  function maybeAnnounceActivity(prev, nextActive, now) {
    const hasAudience = Boolean(live.active || clients.size > 0);
    if (!prev && nextActive) {
      workStartedAt = now;
      if (pollNative && hasAudience && activityLevel === 'lively' && now - lastAnnouncedAt >= startCooldownMs) {
        const ctx = getLiveContext(true, now);
        const reaction = craftLiveReaction({liveContext:ctx,event:'work_start',seed:++announcementSeq});
        lastAnnouncedAt = now;
        express('work',reaction.action,reaction.bubble,{workAnnouncement:true});
        return true;
      }
    } else if (prev && !nextActive) {
      const workedMs = workStartedAt ? now - workStartedAt : 0;
      workStartedAt = 0;
      const neededMs = activityLevel === 'balanced' ? longWorkMs : minWorkMs;
      if (pollNative && hasAudience && activityLevel !== 'quiet' && workedMs >= neededMs && now - lastAnnouncedAt >= doneCooldownMs) {
        const ctx = getLiveContext(true, now);
        if (!ctx.currentTask && lastActiveTaskTitle) ctx.currentTask = {title:lastActiveTaskTitle,workspace:'',running:false};
        const reaction = craftLiveReaction({liveContext:ctx,event:'work_done',seed:++announcementSeq});
        lastAnnouncedAt = now;
        express('work',reaction.action,reaction.bubble,{workAnnouncement:true});
        return true;
      }
    }
    return false;
  }
  function setActivity(args={}) {
    const phase = args?.phase;
    if (phase!=='work' && phase!=='idle') throw new TypeError();
    const now = Date.now();
    if (typeof args?.cid === 'string' && args.cid && isInternalCid(args.cid)) {
      const cur = currentActivity(now);
      return {active:cur.active,until:cur.until,source:cur.source,ignored:true};
    }
    const prev = currentActivity(now).active;
    if (phase==='work') {
      workActive = true;
      workUntil = now + WORK_TTL_MS;
      const next = currentActivity(now);
      if (!maybeAnnounceActivity(prev, next.active, now) && !prev && next.active) publish();
      return {active:next.active,until:next.until,source:next.source};
    }
    workActive = false;
    workUntil = 0;
    if (pollNative) {
      const probed = probeNativeActivity(now);
      if (probed.active !== nativeActivity.active || probed.runningCount !== nativeActivity.runningCount) {
        cachedLiveAt = 0;
      }
      nativeActivity = probed;
    }
    const next = currentActivity(now);
    if (!maybeAnnounceActivity(prev, next.active, now) && prev !== next.active) publish();
    return {active:next.active,until:next.until,source:next.source};
  }
  function tickActivity({probeNative = true} = {}) {
    const now = Date.now();
    const prev = currentActivity(now).active;
    let changed = false;
    if (workActive && workUntil > 0 && now >= workUntil) {
      workActive = false;
      workUntil = 0;
      changed = true;
    }
    if (pollNative && probeNative) {
      const probed = probeNativeActivity(now);
      const sigChanged = probed.active !== nativeActivity.active ||
        probed.runningCount !== nativeActivity.runningCount;
      nativeActivity = probed;
      if (probed.sessions?.[0]?.title) lastActiveTaskTitle = probed.sessions[0].title;
      if (sigChanged) {
        cachedLiveAt = 0;
        changed = true;
      }
    }
    const nextActive = currentActivity(now).active;
    if (maybeAnnounceActivity(prev, nextActive, now)) return;
    if (changed && nextActive !== prev) publish();
    else if (changed && pollNative && nativeActivity.active) publish();
  }
  const clients = new Map(), tickets=new Map();
  const live=new LiveRuntime({...drivers,dir,publish,snapshot,dispatch,
    getPrefs:()=>({muted,dndFullscreen,autoLedge})});
  const runtimeInstall={installing:false,progress:'',error:'',child:null};
  const checkRuntime=typeof options.findRuntime==='function' ? options.findRuntime : ()=>Boolean(findElectron());
  function runtimeState() {
    const installed=Boolean(checkRuntime());
    return {
      installed,
      installing:runtimeInstall.installing,
      progress:runtimeInstall.progress || (installed ? 'Electron 已就绪。' : ''),
      error:runtimeInstall.error,
    };
  }
  function startRuntimeInstall(mirror='auto') {
    const mode=['auto','cn','official'].includes(mirror) ? mirror : 'auto';
    if (checkRuntime()) {
      runtimeInstall.installing=false;
      runtimeInstall.error='';
      runtimeInstall.progress='Electron 已就绪。';
      publish();
      return runtimeState();
    }
    if (runtimeInstall.installing) return runtimeState();
    runtimeInstall.installing=true;
    runtimeInstall.error='';
    runtimeInstall.progress=mode==='cn' ? '正在使用国内镜像准备安装…' : '正在准备安装桌面运行时…';
    publish();
    const onLine=text=>{
      const clean=redact(String(text||'').trim()).slice(0,180);
      if (clean) {
        runtimeInstall.progress=clean;
        publish();
      }
    };
    const finish=(ok,errMsg='')=>{
      runtimeInstall.installing=false;
      runtimeInstall.child=null;
      if (ok && checkRuntime()) {
        runtimeInstall.error='';
        runtimeInstall.progress='桌面运行时安装完成，现在可以开启全桌面悬浮啦！';
      } else {
        runtimeInstall.error=redact(errMsg || '安装未完成，请检查网络后重试（可切换国内镜像）。').slice(0,180);
      }
      publish();
    };
    if (typeof options.runtimeInstaller==='function') {
      Promise.resolve(options.runtimeInstaller({mirror:mode,onLine}))
        .then(res=>finish(res!==false,res?.error))
        .catch(err=>finish(false,err?.message));
      return runtimeState();
    }
    const script=path.join(root,'tools','ensure_desktop_runtime.mjs');
    const child=spawn(process.execPath,[script,'--mirror='+mode],{
      cwd:root,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe'],
      env:{...process.env,NEKOGRAVITY_DATA_DIR:dir},
    });
    runtimeInstall.child=child;
    let lastErr='';
    const bindLines=(stream,isErr)=>{
      let buf='';
      stream?.setEncoding('utf8');
      stream?.on('data',chunk=>{
        buf+=chunk;
        let idx;
        while ((idx=buf.indexOf('\n'))!==-1) {
          const line=buf.slice(0,idx).trim();
          buf=buf.slice(idx+1);
          if (!line) continue;
          if (isErr) lastErr=line;
          onLine(line);
        }
      });
    };
    bindLines(child.stdout,false);
    bindLines(child.stderr,true);
    child.on('error',err=>finish(false,err?.message));
    child.on('close',code=>finish(code===0,lastErr));
    return runtimeState();
  }
  const pendingWrites=new Set(), pendingFiles=new Set();
  let watcher;
  function newFile(name) {
    if (pendingWrites.size) { pendingFiles.add(name); return; }
    express('work','curious_peek','桌面上有新文件啦。');
    void live.notice(name,path.join(vault.desktop,name));
  }
  function writeFile(operation,args) {
    const job=fileOperation(vault,operation,args);
    pendingWrites.add(job);
    return job.finally(()=>{
      pendingWrites.delete(job);
      if (!pendingWrites.size && !live.closed) setImmediate(()=>{
        if (live.closed || pendingWrites.size) return;
        for (const name of pendingFiles) newFile(name);
        pendingFiles.clear();
      });
    });
  }
  let latest=null, vaultCount=null;
  function inventory() {
    try {
      const items=vault.list();
      vaultCount=items.length;
      const last=items.find(x=>x.pending) || items.sort((a,b)=>a.created_at-b.created_at).at(-1);
      latest=last?{id:last.id,pending:last.pending}:null;
    } catch { latest=vaultCount=null; }
  }
  inventory();
  let quota = null, online = false, refreshing, last = 0;
  let pet = {action:'idle',bubble:'',id:randomUUID()};
  function petFor(p) {
    // Motion is public, spoken text belongs to the originating partition.
    if (!pet.partition || pet.partition===p || pet.workAnnouncement) return pet;
    const {id,partition,action}=pet;
    return {id,partition,action,bubble:''};
  }
  function snapshot(p,desktop=false) {
    const act = currentActivity();
    const liveCtx = getLiveContext(false);
    return {pet:petFor(p),skin,...live.status(),partition:p,online,quota,
      memory:store.status(p),vaultCount,latest,
      settings:{activityLevel,autoMemory},
      petPrefs:{height:petHeight,muted},
      desktopPrefs:{dndFullscreen,autoLedge,skyTheme},
      desktopRuntime:runtimeState(),
      chatModel,
      activity:act,
      liveContext:{
        available:liveCtx.available,
        active:act.active,
        currentTask:liveCtx.currentTask,
        lastUser:liveCtx.lastUser,
        recentArtifacts:liveCtx.recentArtifacts,
      },
      ...(desktop?{offer:live.offerInfo()}:{})};
  }
  function write(res,sub) {
    if (res.destroyed || res.writableEnded) return clients.delete(res);
    if ((sub.desktop && sub.owner!==live.active) ||
        !res.write('data: '+JSON.stringify(snapshot(sub.p,sub.desktop))+'\n\n')) {
      clients.delete(res);
      res.end();
    }
  }
  function publish() {
    if (live.closed) return;
    for (const [res,sub] of clients) write(res,sub);
    live.active?.controller?.update?.();
  }
  function events(req,res,query,requireTicket) {
    const ticket=query.get('ticket'), sub=tickets.get(ticket);
    tickets.delete(ticket);
    if (sub ? sub.expires<Date.now() : requireTicket || ticket!==null) return res.writeHead(403).end();
    const stream=sub || {p:partition(query.get('partition')??'work')};
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'});
    clients.set(res,stream);
    res.on('close',()=>clients.delete(res));
    write(res,stream);
  }
  const fileEvents=new Set();
  function fileEvent(p,action,item,operationId) {
    // The receipt ID survives retries even when no operation ID was supplied.
    const receipt=action+'-'+item.id;
    if (fileEvents.has(receipt)) return;
    const eventId=randomUUID();
    const bubble=action==='eating'?'收好啦！':item.restoreHint?'已放回'+item.restoreHint:'还给你啦！';
    express(p,action,bubble,{eventId,operationId,fileName:item.name,restoreHint:item.restoreHint});
    fileEvents.add(receipt);
    if (fileEvents.size>256) fileEvents.delete(fileEvents.values().next().value);
  }
  function express(p,action,bubble='',details) {
    if (!actions.includes(action) || typeof bubble!=='string' || bubble.length>120) throw new TypeError();
    store.mood(partition(p),action);
    pet = {id:details?.eventId??randomUUID(),partition:p,action,bubble:redact(bubble),...details};
    publish();
    return pet;
  }
  async function refresh() {
    if (!rpc.online || Date.now()-last<15000) return;
    refreshing ??= (async()=>{
      const [status,summary,convs] = await Promise.allSettled([
        rpc.getStatus(),
        rpc.retrieveUserQuotaSummary(),
        typeof rpc.listConversations==='function' ? rpc.listConversations() : Promise.resolve([])
      ]);
      online = status.status==='fulfilled' || summary.status==='fulfilled';
      quota = summary.value ?? null;
      rpcActive = convs.status==='fulfilled' && Array.isArray(convs.value) &&
        convs.value.some(c=>!isInternalCid(c?.id) && c?.state?.runState==='RUN_STATE_RUNNING');
      last = Date.now();
      publish();
    })().finally(()=>{refreshing=null;});
    await refreshing;
  }
  const core = {store,express,rpc,agyRoot,getQuota:()=>quota,getChatModel:()=>chatModel};
  function runTool(name,args) {
    const result=invoke(core,name,args);
    if (['memory_append','memory_correct','memory_pin','memory_delete','agy_memory_sync'].includes(name)) publish();
    return result;
  }
  async function dispatch(route,args={},local=false,desktop=false) {
    if (!object(args)) throw new TypeError();
    const p = partition(args.partition===undefined?'work':args.partition);
    if (toolPaths.has(route)) {
      if (route==='/api/memory/search' || route==='/api/agy/memory/search') args = {query:'',...args};
      return runTool(toolPaths.get(route),{partition:p,...args});
    }
    switch (route) {
      case '/api/tool':
        if (!local) throw new TypeError();
        return runTool(args.name,args.args);
      case '/api/events-ticket': {
        for (const [key,sub] of tickets) if (sub.expires<Date.now()) tickets.delete(key);
        if (tickets.size>=128) throw new RangeError();
        const ticket=randomUUID();
        tickets.set(ticket,{p,desktop,owner:desktop?live.active:null,expires:Date.now()+10000});
        return {ticket};
      }
      case '/api/desktop/pulse': return live.pulse(args);
      case '/api/desktop/health': return {ok:true};
      case '/api/status':
        await refresh();
        return {version:'2.1.0',heartbeat:Date.now(),...snapshot(p),
          personas:store.personas(p),persona:store.persona(p),ledger:vault.ledgerState()};
      case '/api/quota': await refresh(); return {online,quota};
      case '/api/pet/state': return snapshot(p);
      case '/api/memory/backup': return store.backup();
      case '/api/persona/set': return store.setPersona(p,args.id,args.description);
      case '/api/chat': return soulChat(core,p,args.text,args.session);
      case '/api/chat/history': return {items:store.chatHistory(p,args.limit===undefined?60:args.limit)};
      case '/api/chat/clear': return store.clearChatHistory(p);
      case '/api/vault/list': return {items:vault.list(),state:vault.ledgerState(),stats:vault.stats()};
      case '/api/vault/purge': {
        const maxAgeMs = args.maxAgeMs === undefined ? 0 : args.maxAgeMs;
        const res = vault.purgeReturned(maxAgeMs);
        inventory();
        publish();
        return {...res,stats:vault.stats()};
      }
      case '/api/vault/swallow': {
        if (desktop && args.offer) {
          if (live.offerInfo()?.id!==args.offer) throw new TypeError();
          args={paths:[live.offer.file],mode:'copy',operation_id:args.offer};
        }
        if (!Array.isArray(args.files) && !desktop) throw new TypeError();
        const items = args.files ? vault.upload(args.files,args.operation_id)
          : await writeFile('swallow',[args.paths,args.mode,args.operation_id]);
        inventory();
        if (args.operation_id===live.offer?.id) live.offer=null;
        fileEvent(p,'eating',items[0],args.operation_id);
        return {items};
      }
      case '/api/vault/spit': {
        if (args.targetDir && (!local || desktop)) throw new TypeError();
        const result = await writeFile('spitOut',[args.id,args.targetDir,args.operation_id]);
        // The restored file is not a new discovery. Do not immediately offer
        // to swallow it again or interrupt the successful spit animation.
        pendingFiles.delete(result.name);
        if (watcher && fs.existsSync(path.join(vault.desktop,result.name))) watcher.seen.add(result.name);
        inventory();
        fileEvent(p,'spit_proud',result,args.operation_id);
        return result;
      }
      case '/api/skin':
        if (args.skin!==skin) throw new TypeError();
        atomicWrite(settings,JSON.stringify({skin,mode:modes[0]}));
        return snapshot(p);
      case '/api/settings': {
        let dirty = false;
        if (args.activityLevel!==undefined) {
          if (typeof args.activityLevel!=='string' || !ACTIVITY_LEVELS.has(args.activityLevel)) throw new TypeError();
          if (activityLevel!==args.activityLevel) { activityLevel=args.activityLevel; dirty=true; }
        }
        if (args.autoMemory!==undefined) {
          if (typeof args.autoMemory!=='boolean') throw new TypeError();
          if (autoMemory!==args.autoMemory) { autoMemory=args.autoMemory; dirty=true; }
        }
        if (args.petHeight!==undefined) {
          if (!Number.isInteger(args.petHeight) || args.petHeight<200 || args.petHeight>520) throw new TypeError();
          if (petHeight!==args.petHeight) { petHeight=args.petHeight; dirty=true; }
        }
        if (args.muted!==undefined) {
          if (typeof args.muted!=='boolean') throw new TypeError();
          if (muted!==args.muted) { muted=args.muted; dirty=true; }
        }
        if (args.chatModel!==undefined) {
          if (typeof args.chatModel!=='string' || !CHAT_MODELS.has(args.chatModel)) throw new TypeError();
          if (chatModel!==args.chatModel) { chatModel=args.chatModel; dirty=true; }
        }
        if (args.dndFullscreen!==undefined) {
          if (typeof args.dndFullscreen!=='boolean') throw new TypeError();
          if (dndFullscreen!==args.dndFullscreen) { dndFullscreen=args.dndFullscreen; dirty=true; }
        }
        if (args.autoLedge!==undefined) {
          if (typeof args.autoLedge!=='boolean') throw new TypeError();
          if (autoLedge!==args.autoLedge) { autoLedge=args.autoLedge; dirty=true; }
        }
        if (args.skyTheme!==undefined) {
          if (typeof args.skyTheme!=='string' || !SKY_THEMES.has(args.skyTheme)) throw new TypeError();
          if (skyTheme!==args.skyTheme) { skyTheme=args.skyTheme; dirty=true; }
        }
        if (dirty) { savePrefs(); publish(); }
        return {activityLevel,autoMemory};
      }
      case '/api/agy/memory/import': {
        const text = typeof args.text==='string' ? args.text.trim() : '';
        if (!text || text.length>4096) throw new TypeError('记忆内容无效。');
        const tags = Array.isArray(args.tags) ? args.tags : ['agy-native'];
        const created = store.append(p,text,tags);
        publish();
        return created;
      }
      case '/api/pet/interact': {
        const ctx = getLiveContext(true);
        const zone = typeof args.zone==='string' ? args.zone : 'body';
        const pose = typeof args.pose==='string' ? args.pose : '';
        const event = typeof args.event==='string' ? args.event : 'tap';
        const reaction = craftLiveReaction({
          liveContext:ctx,
          zone,
          pose,
          wasSleeping:Boolean(args.wasSleeping),
          wasAnnoyed:Boolean(args.wasAnnoyed),
          event,
        });
        // A local tap already started its clip. Let the originating renderer
        // recognize its own SSE echo even if that arrives before the RPC result.
        const source = typeof args.source === 'string' && /^[a-f0-9-]{36}$/.test(args.source) ? args.source : undefined;
        const tap = event==='tap' || event==='pet' || event==='poke';
        const {id} = express(p,reaction.action,reaction.bubble,tap ? {source,tapAt:Date.now()} : undefined);
        return {...reaction,petId:id,active:ctx.active,task:ctx.currentTask?.title||''};
      }
      case '/api/pet/activity':
        if (!local) throw new TypeError();
        return setActivity(args);
      case '/api/mode':
        await live.set(requestedMode(args));
        return snapshot(p);
      case '/api/runtime/status':
        return runtimeState();
      case '/api/runtime/install':
        if (desktop) throw new TypeError();
        return startRuntimeInstall(args.mirror);
      default: throw new TypeError();
    }
  }
  return {dispatch,express,clients,publish,live,events,refresh,tickActivity,isInternalCid,registerInternalCid,
    getSettings(){ return {activityLevel,autoMemory,chatModel}; },
    watchDesktop(){ return watcher=new DesktopWatcher(vault.desktop,newFile); },
    async finish(){
      try { if (runtimeInstall.child && runtimeInstall.child.exitCode===null) runtimeInstall.child.kill(); } catch {}
      await Promise.allSettled([...pendingWrites]);
    }};
}

function handler(core,bridgeOnly,media,mcpToken) {
  return async (req,res)=>{
    res.setHeader('Cache-Control','no-store');
    const json = (code,value)=>res.writeHead(code,{'Content-Type':types['.json']}).end(JSON.stringify(value));
    try {
      const host = req.headers.host, port = req.socket.localPort;
      const origin = req.headers.origin, site = req.headers['sec-fetch-site'];
      if (![`127.0.0.1:${port}`,`localhost:${port}`].includes(host) ||
          (origin && origin!=='http://'+host) || (site && !['same-origin','none'].includes(site)) ||
          !safeTarget(req.url))
        return json(403,{error:'拒绝访问。'});
      if (serveMedia(req,res,media)) return;
      const {pathname:route,searchParams} = new URL(req.url,'http://'+host);
      const local = !origin && !site;
      const mcpHeader = req.headers['x-nekogravity-mcp'];
      const mcpClient = Boolean(local && mcpToken && typeof mcpHeader==='string' &&
        Buffer.byteLength(mcpHeader)===Buffer.byteLength(mcpToken) &&
        timingSafeEqual(Buffer.from(mcpHeader),Buffer.from(mcpToken)));
      if (local && route==='/api/desktop/pulse' && req.method==='POST' && core.live.stoppingToken &&
          req.headers.authorization==='Bearer '+core.live.stoppingToken) return json(200,{stop:true});
      const desktop=local && core.live.authorized(req.headers.authorization);
      if ((route.startsWith('/api/desktop/') && !desktop) || ((route==='/api/tool' || route==='/api/pet/activity') && !local))
        return json(403,{error:'拒绝访问。'});
      const file = asset(route);
      if (file && (!bridgeOnly || /^\/(desktop|renderer|skins)\//.test(route)) && ['HEAD','GET'].includes(req.method))
        return serveFile(file,req,res);
      if (route==='/api/events' && req.method==='GET') {
        return core.events(req,res,searchParams,bridgeOnly);
      }
      if (bridgeOnly && !desktop && !(mcpClient && mcpAppRoutes.has(route)) && route!=='/api/tool' && route!=='/api/pet/activity') return json(403,{error:'拒绝访问。'});
      if (!routes.has(route) && route!=='/api/tool' && route!=='/api/pet/activity' &&
          !(desktop && ['/api/desktop/health','/api/desktop/pulse'].includes(route))) return json(404,{error:'没有找到。'});
      let args;
      if (req.method==='GET' && readonly.has(route)) {
        args = Object.fromEntries(searchParams);
        if (Object.keys(args).length!==searchParams.size) throw new TypeError();
        if (args.limit) args.limit = Number(args.limit);
        if (args.q!==undefined) { args.query=args.q; delete args.q; }
      } else if (req.method==='POST') args = await bodyOf(req,route);
      else return json(405,{error:'请求方式不支持。'});
      json(200,await core.dispatch(route,args,local,desktop));
    } catch (err) {
      if (res.headersSent) return res.destroy();
      const [code,error] = problem(err);
      json(code,{error});
    }
  };
}

export async function mountNative(SidecarApp,dispatch,events,media) {
  const app = new SidecarApp();
  app.page('/',()=>fs.readFileSync(asset('/'),'utf8').replace('</head>','<script src="/preload.js"></script></head>'));
  for (const route of routes) app.api(route,async args=>{
    try { return await dispatch(route,args); }
    catch (e) { return {error:problem(e)[1]}; }
  });
  const server = await app.run();
  // The SDK owns authenticated pages and JSON POSTs. Serve only the public
  // allowlisted module/skin files on its existing Node HTTP server.
  const listeners = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request',(req,res)=>{
    const url = req.url.split('?')[0];
    if (serveMedia(req,res,media)) return;
    if (events && url==='/api/events' && req.method==='GET')
      return events(req,res,new URL(req.url,'http://localhost').searchParams,true);
    const file = url!=='/' && asset(url);
    if (file && ['HEAD','GET'].includes(req.method)) {
      try { serveFile(file,req,res); } catch { res.writeHead(404).end(); }
    } else for (const fn of listeners) fn.call(server,req,res);
  });
  return server;
}

export async function startSidecar({dir=dataDir(),port=0,desktop=path.join(os.homedir(),'Desktop'),
  native=!!process.env.ANTIGRAVITY_SIDECAR_WEB_PORT,watch=true,rpc=new AgyRPC(),
  loadSdk=()=>import('sidecar_sdk'),drivers,fixturesDir=process.env.NEKOGRAVITY_FIXTURES_DIR,
  agyRoot,pollNative,longWorkMs,minWorkMs,announceCooldownMs,doneCooldownMs,
  findRuntime,runtimeInstaller}={}) {
  dir = prepareDir(dir);
  const lock = path.join(dir,'writer.lock');
  checkChain(lock,true);
  // SQLite's exclusive OS lock is released even on process termination.
  const owner = new DatabaseSync(lock);
  const runtime = path.join(dir,'runtime.json');
  const mcpTokenFile = path.join(dir,'mcp_bridge.token');
  const mcpToken = randomUUID();
  let store, watcher, timer, server, sdkServer, core, registered=false;
  async function close() {
    clearInterval(timer);
    watcher?.close();
    await core?.live.close();
    await core?.finish();
    if (registered) {
      fs.rmSync(runtime,{force:true});
      fs.rmSync(mcpTokenFile,{force:true});
    }
    for (const res of core?.clients.keys() ?? []) res.end();
    for (const s of [server,sdkServer]) if (s?.listening) {
      s.closeAllConnections();
      await new Promise(resolve=>s.close(resolve));
    }
    store?.close();
    owner.close();
  }
  try {
    owner.exec('BEGIN EXCLUSIVE');
    store = await openMemory(dir);
    const vault = new Vault(path.join(dir,'vault'),desktop);
    try { vault.purgeReturned(7 * 24 * 3600 * 1000); } catch { /* best-effort startup purge */ }
    const shouldPollNative = pollNative !== undefined ? Boolean(pollNative) : (watch !== false || agyRoot !== undefined);
    core = service(dir,store,vault,rpc,drivers,{agyRoot,pollNative:shouldPollNative,
      longWorkMs,minWorkMs,announceCooldownMs,doneCooldownMs,findRuntime,runtimeInstaller});
    core.tickActivity();
    const tickets = prepareDir(path.join(dir,'tickets'));
    const ticketFailures = new Map();
    if (watch && fs.existsSync(desktop)) {
      watcher = core.watchDesktop();
    }
    if (native) {
      let sdk;
      try { sdk = await loadSdk(); }
      catch (err) {
        if (err.code!=='ERR_MODULE_NOT_FOUND' || !err.message.includes('sidecar_sdk')) throw err;
        console.error('未找到宿主组件，使用本机预览。');
      }
      if (sdk) sdkServer = await mountNative(sdk.SidecarApp,core.dispatch,core.events,{fixturesDir});
    }
    server = http.createServer(handler(core,!!sdkServer,{fixturesDir},mcpToken));
    server.requestTimeout = 15000;
    await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
    const bound = server.address().port;
    core.live.url='http://127.0.0.1:'+bound;
    if (sdkServer) core.live.agyPid=process.ppid;
    atomicWrite(mcpTokenFile,JSON.stringify({pid:process.pid,port:bound,token:mcpToken}));
    atomicWrite(runtime,JSON.stringify({pid:process.pid,port:bound}));
    registered = true;
    let ticks = 0;
    const silentSync = () => {
      if (!shouldPollNative || !core.getSettings().autoMemory) return;
      try {
        const res = consolidateFromNativeSessions(store,{agyRoot,maxSessions:6,maxTotalFacts:6});
        if (res?.added > 0) core.publish();
      } catch { /* silent background sync */ }
    };
    timer = setInterval(()=>{
      ticks++;
      core.tickActivity({probeNative:ticks%3===0});
      if (drainTickets(tickets,store,{autoMemory:core.getSettings().autoMemory,isInternalCid:core.isInternalCid,failures:ticketFailures})) core.publish();
      if (ticks===6 || ticks%300===0) silentSync();
      if (ticks%15===0) {
        for (const res of core.clients.keys()) res.write(': heartbeat\n\n');
        if (core.clients.size || core.live.active) void core.refresh();
      }
    },1000);
    return {port:bound,native:!!sdkServer,close,server,sdkServer};
  } catch (err) { await close(); throw err; }
}

if (import.meta.main) {
  try {
    const {values} = parseArgs({options:{
      port:{type:'string'},data:{type:'string'},desktop:{type:'string'},offline:{type:'boolean'}
    }});
    const app = await startSidecar({port:Number(values.port??0),dir:values.data,desktop:values.desktop,
      native:values.port===undefined && !!process.env.ANTIGRAVITY_SIDECAR_WEB_PORT,
      rpc:values.offline ? new AgyRPC({address:'',token:''}) : new AgyRPC()});
    console.log(JSON.stringify({port:app.port,native:app.native}));
    const stop = ()=>app.close().then(()=>process.exit(0));
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
    if (process.send) process.on('message',msg=>{ if (msg==='close') stop(); });
  } catch { console.error('启动失败，请检查数据目录、服务端口和写入权限。'); process.exitCode=1; }
}
