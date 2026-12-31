import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { paintSky } from '../../sidecars/nekogravity/renderer/sky.js';
import { POSES, TapPicker } from '../../sidecars/nekogravity/renderer/behavior.js';
import { skipTap, taskTitle } from '../../sidecars/nekogravity/renderer/tap_lines.js';

const $=id=>document.getElementById(id);
const all=selector=>[...document.querySelectorAll(selector)];
const app=new App({name:'NekoGravity',version:'2.0.1'},{});
let ready=false,part='chat',view='chat',mode='sidecar_panel',statusSeq=0;
let working=false,lastPet,noticeTimer,tapSeq=0;
const picker=new TapPicker();
const rooms={chat:{log:[],draft:'',loaded:false},work:{log:[],draft:'',loaded:false}};
let historySeq=0;

function element(tag,text,cls) {
  const node=document.createElement(tag);
  if (text!=null) node.textContent=text;
  if (cls) node.className=cls;
  return node;
}
function mark(key,value) {
  for (const b of all('button[data-'+key+']')) b.setAttribute('aria-pressed',String(b.getAttribute('data-'+key)===value));
}
function notice(message) {
  clearTimeout(noticeTimer);
  $('notice').textContent=message;
  $('notice').hidden=false;
  noticeTimer=setTimeout(()=>$('notice').hidden=true,3500);
}
function bind(node,event,fn) {
  node.addEventListener(event,async e=>{
    if (event==='submit' || event==='drop') e.preventDefault();
    try { await fn(e); } catch (err) { notice(err.friendly||'这次没连上星米，请稍后再试。'); }
  });
}
async function api(name,args={},p=part) {
  const result=await app.callServerTool({name:'app_'+name,arguments:p?{partition:p,...args}:args},
    {timeout:name==='chat'?60000:35000});
  if (result.isError || !result.structuredContent) {
    throw Object.assign(new Error(),{friendly:result.content?.[0]?.text});
  }
  return result.structuredContent;
}

// Cache both pending requests and decoded blob URLs. Only the last requested
// action can replace the current frame, including when the first idle clip is late.
const stage=$('stage'),video=stage.querySelector('video'),clips=new Map();
const labels={idle:'陪着你',working:'陪你忙',eating:'收进背包',spit_proud:'得意',sleeping:'打个盹'};
const urls=new Set();
let pose='idle',clipSeq=0,playTimer,bubbleTimer,disposed=false;
new ResizeObserver(()=>{
  if (stage.clientWidth && stage.clientHeight)
    paintSky($('sky'),stage.clientWidth,stage.clientHeight,Math.min(2,devicePixelRatio));
}).observe(stage);
function mediaUrl({mime,dataBase64}) {
  const bytes=Uint8Array.fromBase64 ? Uint8Array.fromBase64(dataBase64) : Uint8Array.from(atob(dataBase64),c=>c.charCodeAt(0));
  if (disposed) throw new Error();
  const url=URL.createObjectURL(new Blob([bytes],{type:mime}));
  urls.add(url);
  return url;
}
async function loadPoster() {
  const url=mediaUrl(await api('get_poster',{},null));
  $('poster').src=url;
  $('poster').hidden=!video.hidden;
  document.documentElement.style.setProperty('--avatar','url("'+url+'")');
}
function loadClip(action) {
  if (!clips.has(action)) {
    const request=api('get_clip',{action},null).then(data=>{
      const asset={url:mediaUrl(data),mime:data.mime,loop:data.loop,resolved:data.resolved,duration:data.clipMeta?.duration};
      if (!clips.has(data.resolved)) clips.set(data.resolved,Promise.resolve(asset));
      return asset;
    }).catch(e=>{ clips.delete(action); throw e; });
    clips.set(action,request);
  }
  return clips.get(action);
}
function say(text) {
  clearTimeout(bubbleTimer);
  const chars=[...text];
  $('bubble').textContent=chars.length>22?chars.slice(0,21).join('')+'…':text;
  $('bubble').hidden=!text;
  bubbleTimer=setTimeout(()=>$('bubble').hidden=true,3600);
}
const visible=()=>!document.hidden && stage.clientWidth>0;
function syncVideo() {
  if (!visible()) video.pause();
  else if (video.src && !video.hidden) video.play().catch(()=>{});
}
function restingPose() { return working?'working':'idle'; }
function rest() { return play(restingPose(),false); }
async function play(action,transient=true) {
  const seq=++clipSeq;
  clearTimeout(playTimer);
  pose=action;
  let duration=2.8;
  try {
    const asset=await loadClip(action);
    if (seq!==clipSeq || disposed) return;
    if (asset.mime!=='video/webm') throw new Error();
    duration=asset.duration||duration;
    video.muted=true;
    video.loop=!transient || asset.loop;
    if (video.src!==asset.url) video.src=asset.url;
    else if (transient) video.currentTime=0;
    if (visible()) await video.play();
    if (seq!==clipSeq) return;
    video.hidden=false;
    $('poster').hidden=true;
    $('pose').textContent=labels[action]||POSES[action]||POSES[asset.resolved]||'陪着你';
  } catch {
    if (seq!==clipSeq) return;
    video.pause();
    video.hidden=true;
    $('poster').hidden=!$('poster').src;
    $('pose').textContent='动作暂不可用';
  }
  if (transient && seq===clipSeq) playTimer=setTimeout(rest,duration*1000);
}
video.addEventListener('playing',()=>{
  if (!visible()) video.pause();
});
window.addEventListener('pagehide',e=>{
  if (e.persisted) return;
  disposed=true;
  clearInterval(pollTimer);
  clearTimeout(playTimer);
  for (const url of urls) URL.revokeObjectURL(url);
  clips.clear();
});

function renderLog() {
  const room=rooms[part];
  const welcome=working?'你慢慢忙，累了就靠过来歇一会儿~':'来啦？我给你挪了个位置，挨着坐吧~';
  const lines=room.log.length?room.log:[{text:welcome}];
  $('log').replaceChildren(...lines.map(({text,mine})=>{
    const line=element('div',null,mine?'line mine':'line');
    if (!mine) line.append(element('span',null,'avatar'));
    line.append(element('p',text));
    return line;
  }));
  $('log').scrollTop=$('log').scrollHeight;
  $('send').disabled=!!room.pending;
  $('message').placeholder=room.pending?'星米正在想…':part==='chat'?'和星米说点什么…':'说说手头的工作…';
}
function append(p,text,mine=false) {
  const log=rooms[p].log;
  log.push({text,mine});
  if (log.length>80) log.shift();
  if (p===part) renderLog();
}
async function touch(zone,event='tap') {
  const p=part,seq=++tapSeq;
  const args={zone,event,wasSleeping:pose==='sleeping'||pose==='sleep_enter',wasAnnoyed:pose==='annoyed'};
  const [selected]=picker.pick(args,performance.now()/1000);
  const clip=play(selected);
  const res=await api('interact',{...args,pose:selected});
  if (part!==p || seq!==tapSeq) return;
  lastPet=res.petId;
  append(p,res.bubble);
  await (res.action===selected?clip:play(res.action));
  if (part===p && seq===tapSeq && pose===res.action) say(res.bubble);
}
for (const b of all('[data-zone]')) bind(b,'click',()=>touch(b.dataset.zone));
bind($('pet'),'click',()=>touch('head','pet'));
bind($('prompt'),'click',()=>{
  $('message').value=working?'陪我歇一会儿吧。':'今天有什么开心的小事呀？';
  $('message').focus();
});
bind($('composer'),'submit',async()=>{
  const p=part,text=$('message').value.trim(),room=rooms[p];
  if (!text || room.pending) return;
  room.pending=true;
  $('message').value='';
  append(p,text,true);
  play('working',false);
  try {
    const reply=await api('chat',{text});
    append(p,reply.offline?'现在还没连上 AGY 对话。摸摸头、记事和背包都能用。':reply.reply_text);
    if (part===p) play(reply.action||'happy');
  } catch (e) {
    append(p,e.friendly||'这句没送到，稍后再试试吧。');
    if (part===p) rest();
  } finally {
    room.pending=false;
    if (part===p) renderLog();
  }
});

function badge(count) {
  $('badge').hidden=!count;
  $('badge').textContent=count>99?'99+':String(count||0);
}
function quota(data) {
  const rows=[];
  for (const group of data?.groups||[]) {
    for (const bucket of group.buckets||[]) {
      if (!Number.isFinite(bucket.remainingFraction)) continue;
      const label=[group.displayName,bucket.displayName].filter(Boolean).join(' · ')||'对话额度';
      const bar=element('progress');
      bar.max=1;
      bar.value=bucket.remainingFraction;
      bar.setAttribute('aria-label',label);
      const item=element('div',label+'  '+Math.round(bar.value*100)+'%');
      item.append(bar);
      rows.push(item);
    }
  }
  $('quota').replaceChildren(...(rows.length?rows:['暂时没有额度信息。']));
}
function showMode(state) {
  mode=state.mode;
  mark('mode',mode);
  const detached=mode!=='sidecar_panel';
  $('desktop').setAttribute('aria-pressed',String(detached));
  $('desktop').title=detached?'叫回侧栏':'脱框到全桌面悬浮';
  $('desktop').setAttribute('aria-label',$('desktop').title);
  $('modeHint').textContent=state.message || (detached ?
    (state.running?(mode==='desktop_pet'?'星米正在桌面上陪你。':'星米正在 AGY 窗口里陪你。'):'正在等星米出来…') :
    '想让星米跟着你切换窗口，可以选全桌面悬浮。');
}
function showStatus(state) {
  if (state.partition!==part) return;
  const context=state.liveContext||{};
  const wasWorking=working;
  working=!!(state.activity?.active??context.active);
  if (wasWorking!==working && !rooms[part].log.length) renderLog();
  const connected=state.online||context.available||working;
  $('presence').classList.toggle('live',connected);
  $('presence').textContent=working?'陪你忙着呢':state.online?'在呢，随时聊':connected?'AGY 已同步':'本地陪伴';
  const title=working?taskTitle(context.currentTask):'';
  $('context').hidden=!title;
  $('context').querySelector('span').textContent=title?'进行中 · '+title:'';
  $('context').title=title;
  $('prompt').textContent=working?'陪我歇会儿':'聊聊今天';
  showMode(state);
  badge(state.vaultCount);
  quota(state.quota);
  mark('level',state.settings.activityLevel);
  mark('chat-model',state.chatModel||'flash_lite');
  $('auto').checked=state.settings.autoMemory;
  $('noteTitle').textContent=(part==='work'?'工作':'陪伴')+'记事 · '+state.memory.count+' 条';
  const pet=state.pet;
  if ((pet?.partition===part || pet?.workAnnouncement) && !skipTap(pet) && pet.id!==lastPet && !rooms[part].pending && pose===(wasWorking?'working':'idle')) {
    play(pet.action);
    if (pet.bubble) say(pet.bubble);
  } else if (working!==wasWorking && !rooms[part].pending && (pose==='idle' || pose==='working')) rest();
  lastPet=pet?.id;
}
async function loadHistory(p=part,force=false) {
  if (!ready || (!force && rooms[p].loaded)) return;
  const seq=++historySeq;
  try {
    const {items=[]}=await api('chat_history',{limit:60},p);
    if (seq!==historySeq) return;
    rooms[p].loaded=true;
    rooms[p].log=items.map(item=>({text:item.text,mine:item.role==='user'}));
    if (p===part) renderLog();
  } catch { /* ignore transient history fetch failure */ }
}
async function refresh() {
  if (!ready || document.hidden) return;
  const seq=++statusSeq;
  try {
    const state=await api('status');
    if (seq===statusSeq) showStatus(state);
  } catch (error) {
    if (seq!==statusSeq) return;
    $('presence').classList.remove('live');
    $('presence').textContent='连接中断';
    $('context').hidden=!error.friendly;
    $('context').querySelector('span').textContent=error.friendly||'';
    $('context').title=error.friendly||'';
  }
}
function switchPart(next) {
  if (!Object.hasOwn(rooms,next) || part===next) return;
  rooms[part].draft=$('message').value;
  part=next;
  ++tapSeq;
  ++statusSeq;
  $('message').value=rooms[part].draft;
  mark('part',part);
  resetEdit();
  $('query').value='';
  $('notes').replaceChildren();
  $('noteTitle').textContent=part==='chat'?'陪伴记事':'工作记事';
  $('notice').hidden=true;
  say('');
  renderLog();
  if (ready) rest();
  refresh();
  loadHistory(part);
}
bind($('clear-chat'),'click',async()=>{
  const p=part;
  await api('chat_clear',{},p);
  rooms[p].log=[];
  rooms[p].loaded=true;
  if (p===part) renderLog();
  notice('已清空当前对话。');
});
for (const b of all('[data-part]')) bind(b,'click',()=>switchPart(b.dataset.part));
async function setMode(next) {
  const buttons=[$('desktop'),...all('[data-mode]')];
  buttons.forEach(b=>b.disabled=true);
  try {
    const state=await api('mode',{desktopPet:next==='desktop_pet'});
    showMode(state);
    notice(state.message||(state.mode==='sidecar_panel'?'星米回到侧栏了。':$('modeHint').textContent));
  } finally { buttons.forEach(b=>b.disabled=false); }
}
bind($('desktop'),'click',()=>setMode(mode==='sidecar_panel'?'desktop_pet':'sidecar_panel'));
for (const b of all('[data-mode]')) bind(b,'click',()=>setMode(b.dataset.mode));

function entry(label,detail,action,fn) {
  const row=element('div',null,'entry');
  const info=element('div',label),button=element('button',action);
  info.append(element('small',detail));
  bind(button,'click',async()=>{
    button.disabled=true;
    try { await fn(); } finally { button.disabled=false; }
  });
  row.append(info,button);
  return row;
}
async function listFiles() {
  const {items,stats}=await api('vault_list');
  badge(items.length);
  if (stats && $('vaultUsage')) {
    const fmt=b=>b>=1024*1024?(b/(1024*1024)).toFixed(2)+' MB':Math.max(0,Math.ceil((b||0)/1024))+' KB';
    const ret=stats.returnedCount>0?`（含 ${stats.returnedCount} 个已取回缓存 ${fmt(stats.returnedBytes)}）`:'';
    $('vaultUsage').textContent='背包空间：'+fmt(stats.totalBytes)+ret;
    $('vaultPurge').hidden=!(stats.returnedCount>0);
  }
  $('items').replaceChildren(...items.map(file=>entry(file.name,Math.ceil(file.size/1024)+' KiB',
    file.pending?'继续放回':'放回桌面',async()=>{
      const restored=await api('vault_spit',{id:file.id,operation_id:file.pending||crypto.randomUUID()});
      play('spit_proud');
      notice('已放回桌面 · '+restored.name);
      await listFiles();
    })));
  if (!items.length) $('items').textContent='背包还空着，拖个文件给星米吧。';
}
bind($('vaultPurge'),'click',async()=>{
  const res=await api('vault_purge',{maxAgeMs:0});
  notice(res.purged>0?`已清理 ${res.purged} 个缓存副本。`:'暂无可清理的缓存。');
  await listFiles();
});
function fileData(file) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve({name:file.name,data:reader.result.split(',')[1]});
    reader.onerror=reject;
    reader.readAsDataURL(file);
  });
}
async function upload(files) {
  if (!files.length) return;
  if (files.length>32 || files.reduce((n,f)=>n+f.size,0)>8*1024*1024)
    return notice('每次最多放 32 个文件，合计不超过 8 MiB。');
  const p=part;
  const payload=await Promise.all(files.map(fileData));
  await api('vault_swallow',{files:payload,operation_id:crypto.randomUUID()},p);
  play('eating');
  notice('收好啦，背包里多了 '+files.length+' 个文件。');
  await listFiles();
}
bind($('choose'),'click',()=>$('files').click());
bind($('files'),'change',()=>{
  const files=[...$('files').files];
  $('files').value='';
  return upload(files);
});
for (const zone of [stage,$('choose')]) {
  zone.ondragover=e=>{
    e.preventDefault();
    if (e.dataTransfer.types.includes('Files')) zone.classList.add('drag');
  };
  zone.ondragleave=e=>{ if (!zone.contains(e.relatedTarget)) zone.classList.remove('drag'); };
  bind(zone,'drop',e=>{
    zone.classList.remove('drag');
    return upload([...e.dataTransfer.files]);
  });
}
for (const event of ['drop','dragover']) window.addEventListener(event,e=>e.preventDefault());

for (const b of all('[data-level]')) bind(b,'click',async()=>{
  const settings=await api('settings',{activityLevel:b.dataset.level});
  mark('level',settings.activityLevel);
});
for (const b of all('[data-chat-model]')) bind(b,'click',async()=>{
  const next=b.getAttribute('data-chat-model');
  await api('settings',{chatModel:next});
  mark('chat-model',next);
  notice(next==='flash'?'已切到 Flash 细腻模式。':'已切回 Flash Lite 轻快省额模式。');
});
bind($('auto'),'change',async()=>{
  const autoMemory=$('auto').checked;
  try { await api('settings',{autoMemory}); }
  catch (e) { $('auto').checked=!autoMemory; throw e; }
});
let correction=null,searchSeq=0;
function resetEdit() {
  correction=null;
  $('cancel').hidden=true;
  $('save').textContent='记下来';
  $('note').value='';
}
async function search() {
  const seq=++searchSeq,p=part;
  const {items}=await api('memory_search',{query:$('query').value});
  if (seq!==searchSeq || p!==part) return;
  $('notes').replaceChildren(...items.map(note=>{
    const row=element('div',null,'entry');
    const info=element('div',(note.pinned?'[置顶] ':'')+note.text);
    info.append(element('small',new Date(note.created_at).toLocaleString('zh-CN')));
    const ops=element('div',null,'row');
    const mk=(label,fn)=>{
      const b=element('button',label);
      bind(b,'click',async()=>{ b.disabled=true; try { await fn(); } finally { b.disabled=false; } });
      return b;
    };
    ops.append(
      mk(note.pinned?'取消置顶':'置顶',async()=>{
        await api('memory_pin',{id:note.id,pinned:!note.pinned});
        await search();
      }),
      mk('更正',()=>{
        correction=note.id;
        $('note').value=note.text;
        $('cancel').hidden=false;
        $('save').textContent='保存更正';
        $('note').focus();
      }),
      mk('删除',async()=>{
        await api('memory_delete',{id:note.id});
        if (correction===note.id) resetEdit();
        await Promise.all([search(),refresh()]);
      })
    );
    row.append(info,ops);
    return row;
  }));
  if (!items.length) $('notes').textContent=$('query').value?'没找到相关的记事。':'这里还没有记事。';
}
bind($('search'),'submit',search);
bind($('cancel'),'click',resetEdit);
bind($('edit'),'submit',async()=>{
  const p=part,text=$('note').value.trim();
  if (!text || $('save').disabled) return;
  $('save').disabled=true;
  try {
    if (correction) await api('memory_correct',{id:correction,text});
    else await api('memory_append',{text});
    if (part!==p) return;
    resetEdit();
    $('query').value='';
    notice('记住啦。');
    await Promise.all([search(),refresh()]);
  } finally { $('save').disabled=false; }
});
bind($('backup'),'click',async()=>{
  await api('memory_backup');
  notice('已在本机备份全部记事。');
});

async function navigate(next) {
  if (!['chat','prefs','vault'].includes(next)) return;
  document.body.dataset.view=view=next;
  for (const name of ['chat','vault','prefs']) $(name).hidden=name!==view;
  mark('view',view);
  syncVideo();
  if (!ready) return;
  if (view==='vault') await listFiles();
  if (view==='prefs') await search();
  if (view==='chat') renderLog();
}
for (const b of all('button[data-view]')) bind(b,'click',()=>navigate(b.dataset.view===view?'chat':b.dataset.view));
bind($('remember'),'click',async()=>{
  await navigate('prefs');
  $('note').focus();
});
function applyContext(ctx) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}
function open(args) {
  if (args?.partition) switchPart(args.partition);
  const next=args?.initialView||args?.view;
  if (next && next!==view) navigate(next).catch(()=>notice('暂时没能载入这个页面。'));
}
app.ontoolinput=input=>open(input.arguments);
app.ontoolresult=result=>{
  const state=result.structuredContent;
  if (!state?.initialView) return;
  open(state);
  showStatus(state);
};
app.onhostcontextchanged=applyContext;
const pollTimer=setInterval(()=>{ if (!document.hidden) refresh(); },8000);
document.addEventListener('visibilitychange',()=>{
  syncVideo();
  if (!document.hidden) refresh();
});
async function init() {
  renderLog();
  await app.connect();
  applyContext(app.getHostContext());
  const caps=app.getHostCapabilities();
  // Global views may omit both conversation capabilities. All actions, including
  // chat, stay on the server-tool channel, never in the host's model context.
  if (!caps?.message && !caps?.updateModelContext) $('composer').setAttribute('aria-label','与星米单独聊天');
  ready=true;
  loadPoster().catch(()=>notice('暂时读不到星米的立绘。'));
  play('idle',false);
  if (working) rest();
  refresh();
  loadHistory(part);
  if (view!=='chat') await navigate(view);
}
init().catch(()=>{
  $('presence').textContent='未连接';
  notice('请在 AGY 里重新打开星米。');
});
