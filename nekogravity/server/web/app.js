"use strict";
const $ = id => document.getElementById(id);
const tabs = [
  ["overview","home","小屋","星米小屋","HOME"],
  ["personas","spark","灵魂","角色灵魂工坊","PERSONAS"],
  ["memories","book","记忆","记忆时间线","MEMORIES"],
  ["vault","bag","肚兜","肚兜文件仓","VAULT"],
  ["skins","tune","外观","外观与微调","APPEARANCE"],
  ["game","game","猜词","默契猜词","PLAY"]
];
const kinds={fact:"事实",preference:"偏好",event:"事件",mood:"心情",decision:"决策",pitfall:"踩坑",file_note:"文件"};
const origins={agy_main:"AGY 主窗",desktop_pet:"桌面桌宠",file_vault:"肚兜文件",hook_consolidator:"钩子巩固",user_manual:"手动录入"};
const motions={idle:"发呆",walk:"散步",curious:"好奇",work:"守望",peek:"探头",happy:"开心",sleep:"小憩",drag:"拎起",eat:"啊呜"};
const parts={chat:"陪伴记忆",work:"工程记忆"};
const date=s=>new Date(s).toLocaleString("zh-CN",{hour12:false});
const fields=form=>Object.fromEntries(new FormData(form));
const size=n=>n<1024?n+" B":n<1048576?(n/1024).toFixed(1)+" KB":(n/1048576).toFixed(2)+" MB";
let state, settings, skins=[], page="overview", partition="chat", scope="chat", editing, timer, chatBusy=false;
let sequence=0,viewSeq=0,chatStarted=false, gameBusy=false, action="idle",actionUntil=0;
const frames=new Map();
function el(tag,text,cls){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(cls)node.className=cls;
  return node;
}
function box(cls,...children){const n=el("div",undefined,cls);n.append(...children);return n}
function icon(name){
  const n=document.createElementNS("http://www.w3.org/2000/svg","svg");
  const ref=document.createElementNS(n.namespaceURI,"use");ref.setAttribute("href","#"+name);n.append(ref);return n;
}
function button(text,fn,cls){
  const b=el("button",text,cls);b.type="button";b.onclick=()=>busy(b,fn);return b;
}
function notify(text){clearTimeout(timer);$("notice").textContent=text;$("notice").hidden=false;
  timer=setTimeout(()=>$("notice").hidden=true,4800)}
function fail(e){notify(e.message||"本地连接中断，请重新打开猫窝")}
const channelName=code=>state?.labels.channels[code]||"未知通道";
const modelName=code=>state?.labels.models[code]||"其他模型";
function quotaName(label){
  if(!label)return "模型额度";
  return label.replace(/[a-z][a-z0-9_-]*/gi,key=>state.labels.models[key]||state.labels.channels[key]||key);
}
async function busy(b,fn){
  b.disabled=true;
  try{await fn()}catch(e){fail(e)}finally{b.disabled=false}
}
function confirmBox(label,initial){
  $("question").textContent=label;$("answer").hidden=initial===undefined;$("answer").value=initial||"";
  const modal=$("modal");modal.returnValue="cancel";modal.showModal();
  return new Promise(resolve=>modal.onclose=()=>resolve(modal.returnValue==="ok"?(initial===undefined?true:$("answer").value.trim()):false));
}
async function api(path,data,method){
  const resp=await fetch("/api/"+path,{method:method||(data?"POST":"GET"),cache:"no-store",
    credentials:"same-origin",headers:data?{"Content-Type":"application/json"}:{},body:data?JSON.stringify(data):undefined});
  const value=await resp.json();
  if(!resp.ok)throw Object.assign(new Error(value.error?.message||"请求失败"),{status:resp.status});
  return value;
}
function onForm(id,fn){
  $(id).onsubmit=e=>{e.preventDefault();const form=e.currentTarget, data=fields(form), trigger=e.submitter;
    if(form.dataset.busy)return;form.dataset.busy="1";
    busy(trigger||form.querySelector("button"),()=>fn(data,trigger)).finally(()=>delete form.dataset.busy)};
}
function choices(id,items,active,fn){
  $(id).replaceChildren(...Object.entries(items).map(([k,v])=>button(v,()=>fn(k),active===k?"selected":"")));
}
function sprite(img,skin,motion){
  if(!skin)return;
  if(!Object.hasOwn(skin.animations,motion))motion="idle";
  const anim=skin.animations[motion];
  const old=frames.get(img);
  if(old?.anim===anim)return;
  const playback={anim,skin,motion,t:performance.now()};
  frames.set(img,playback);
  if(img.parentElement?.id==="mascot"){
    img.onload=()=>{
      if(frames.get(img)!==playback)return;
      img.dataset.motion=motion;
      $("mood").textContent="✦  "+(motions[motion]||"陪伴");
    };
    img.onerror=()=>{
      if(frames.get(img)!==playback)return;
      $("mood").textContent="图像加载失败";
      frames.delete(img);
    };
  }
  img.src=src(skin,anim.frames[0]);
}
const src=(skin,path)=>"/skins/"+skin.id+"/"+path.split("/").map(encodeURIComponent).join("/");
const reduced=matchMedia("(prefers-reduced-motion: reduce)");
function animate(t){
  if(!document.hidden){
    for(const [img,{anim,skin,t:start}] of frames){
      if(!img.isConnected){frames.delete(img);continue}
      if(!img.getClientRects().length)continue;
      const n=anim.frames.length, i=reduced.matches?0:Math.floor(Math.max(0,t-start)*anim.fps/1000);
      const url=src(skin,anim.frames[anim.loop?i%n:Math.min(i,n-1)]);
      if(img.getAttribute("src")!==url)img.src=url;
    }
    if(actionUntil&&t>actionUntil){actionUntil=0;showMotion()}
  }
  requestAnimationFrame(animate);
}
function showMotion(name,seconds=2.5){
  if(name){action=name;actionUntil=performance.now()+seconds*1000}
  const a=actionUntil?action:state?.thinking?"work":({working:"work",sleeping:"sleep",thinking:"curious"}[state?.activity]||"idle");
  sprite($("mascot").querySelector("img"),skins.find(s=>s.id===state?.skin),a);
}
function theme(value){
  document.documentElement.dataset.theme=value;
  $("theme").replaceChildren(icon(value==="night"?"sun":"moon"));
}
function traceCard(t){
  const node=$("trace");node.replaceChildren();
  node.classList.toggle("empty",!t);
  if(!t){
    const orbit=box("orbit",icon("spark"));
    orbit.setAttribute("aria-hidden","true");
    node.append(orbit,el("b","等待第一次对话"),el("p","收到回复后，可以在这里查看\n模型、耗时和引用的记忆。","muted"));
    return;
  }
  node.append(el("p",t.demo_mode?"演示态 · 未调用模型":modelName(t.model_used)+" · "+(t.latency_ms/1000).toFixed(2)+" s","pill"),
    el("p",channelName(t.source_channel)+" · "+parts[t.partition]+" · "+date(t.timestamp),"muted"),
    el("p","注入记忆 "+t.memory_ids_used.length+" 条  ·  新增 "+t.memory_ids_added.length+" 条"));
  for(const r of t.memory_summaries||[])node.append(el("p",(r.cited?"引用 · ":"上下文 · ")+(r.reason==="recency_fallback"?"近期补入 · ":"")+r.summary),el("code",r.id));
  for(const id of t.memory_ids_added)node.append(el("code","+ "+id));
  for(const w of t.warnings)node.append(el("p",state.labels.warnings[w]||"推理时出现提示，请检查连接","danger"));
  node.append(el("p","校验摘要 · SHA-256","muted"),el("code",t.verification_hash));
}
function renderStatus(){
  const s=state;theme(s.settings.theme);
  $("channel").classList.toggle("online",s.connected);$("channel").textContent=s.channel_label;
  $("channel").title=s.source_channel;
  $("runtime").classList.toggle("offline",!s.connected);
  $("chat").classList.toggle("offline",!s.connected);
  const send=$("chat").querySelector("button");
  send.formNoValidate=!s.connected;
  send.title=s.connected?"发送":"演示态 · 点击查看接入提示，保留输入";
  send.setAttribute("aria-label",send.title);
  $("uptime").textContent=s.connected?"已运行 "+Math.floor(s.uptime/3600)+" 时 "+Math.floor(s.uptime/60)%60+" 分":"待唤醒";
  $("activity").textContent=s.connected?(s.thinking?"思考中…":({working:"工作中",sleeping:"休息中",thinking:"思考中",waiting:"等待回应",idle:"已连接 · 空闲"}[s.activity]||"已连接")):"等待 AGY 接入";
  $("identity").textContent=s.persona.name+"  ✦";$("model").textContent=s.model_label;$("model").title=s.model;
  if(!chatStarted)$("reply").textContent=s.connected?"会话通道已接通，和我说句话吧。":"喵～我先陪你发会儿呆。\n在 AGY 里挂载插件，就能和我聊天啦！";
  $("stats").replaceChildren(...[["陪伴记忆",s.memories.chat.active],["工程记忆",s.memories.work.active],["肚兜文件",s.vault.count]]
    .map(([k,v])=>box("",el("b",v),el("small",k))));
  const quota=$("quota");quota.replaceChildren();
  if(!s.quota?.groups?.length)quota.append(el("p",s.connected?"暂未取得额度摘要":"连接后显示各模型剩余额度","muted"));
  for(const g of s.quota?.groups||[]){
    quota.append(el("p",quotaName(g.displayName)));
    for(const b of g.buckets){
      const bar=el("progress");bar.max=1;
      if(Number.isFinite(b.remainingFraction))bar.value=b.remainingFraction;
      bar.title=[b.description,b.window,b.resetTime?date(b.resetTime):""].filter(Boolean).join(" · ");
      quota.append(box("between muted",el("span",quotaName(b.displayName||b.bucketId)),el("b",bar.hasAttribute("value")?Math.round(bar.value*100)+"%":"未知")),bar);
    }
  }
  showMotion();traceCard(s.trace);
  $("start").disabled=!s.connected||gameBusy;
  $("gameHint").textContent=s.connected?"仅使用近期陪伴记忆。由 AGY 现场出题，回答后再揭晓。":"暂未解锁 · 请先在 AGY 中挂载插件并连接本尊。";
  if(!s.connected)$("puzzle").replaceChildren();
  sprite($("playCat"),skins.find(v=>v.id===s.skin),s.connected?"curious":"sleep");
}
async function refresh(){
  const n=++sequence;
  try{
    const s=await api("status");if(n!==sequence)return;
    if(!skins.some(x=>x.id===s.skin))skins=(await api("skins")).items;
    if(n!==sequence)return;
    const changed=JSON.stringify(state?.settings)!==JSON.stringify(s.settings);
    state=s;renderStatus();
    if(page==="skins"&&changed)await appearance();
  }catch(e){
    $("channel").textContent="连接中断";$("channel").classList.remove("online");$("start").disabled=true;
    $("activity").textContent="正在重连猫窝…";throw e;
  }
}
async function chat(event,text=""){
  if(chatBusy)return;
  // A reconnection while the demo hint is visible must never submit a draft.
  if(!event&&!state?.connected){
    notify("演示态 · 请先连接 AGY"+(text?"，已保留输入":""));
    refresh().catch(fail);
    return;
  }
  chatBusy=chatStarted=true;
  const c=$("chat"),submit=c.querySelector("button");submit.disabled=true;
  $("reply").textContent=state?.connected?"正在等待本尊回复…":"正在检查连接…";showMotion("work",65);
  try{
    const r=await api(event?"interact":"chat",{event,text,partition:c.elements.partition.value});
    $("reply").textContent=r.reply_text;traceCard(r.trace);
    if(!event&&r.demo_mode)notify("演示态 · 尚未连接 AGY，已保留输入");
    showMotion(event==="feed"?"eat":event==="pet"?"happy":motions[r.action]?r.action:r.mood);
    if(!event&&!r.demo_mode&&text===c.elements.text.value)c.elements.text.value="";
  }catch(e){$("reply").textContent=e.message;showMotion("curious")}
  finally{chatBusy=false;submit.disabled=false;refresh().catch(fail)}
}
onForm("chat",v=>chat(null,v.text));
$("mascot").onclick=()=>chat("pet");
document.querySelectorAll("[data-pet]").forEach(b=>b.onclick=()=>chat(b.dataset.pet));
async function personas(){
  const snap=scope;
  choices("scope",parts,scope,k=>{scope=k;$("personaForm").reset();return personas()});
  const r=await api("personas?partition="+scope);
  if(snap!==scope)return;
  $("cards").replaceChildren(...r.items.map(c=>{
    const active=c.id===r.active,preset=r.presets.includes(c.id);
    const controls=box("row");
    if(!active)controls.append(button("启用",async()=>{await api("personas/activate",{id:c.id,partition:scope});await personas();await refresh()},"primary"));
    controls.append(button(preset?"以此新建":"编辑",()=>{
      $("personaForm").reset();editing=preset?null:c.id;$("editTitle").textContent=preset?"创建角色卡":"编辑角色卡";
      for(const [key,v] of Object.entries(c))if($("personaForm").elements.namedItem(key))$("personaForm").elements.namedItem(key).value=v;
      $("personaForm").elements.namedItem("name").focus();
    }));
    if(!preset&&!active)controls.append(button("删除",async()=>{
      if(await confirmBox("删除角色卡「"+c.name+"」？")){await api("personas/"+c.id,{partition:scope},"DELETE");await personas()}
    },"danger"));
    const card=el("article");card.append(box("between",el("h2",c.name),el("span",active?"使用中":preset?"预设":"自定义","pill")),
      el("p",c.identity),el("p",c.style,"muted"),el("p",c.boundaries,"hint"),controls);
    return card;
  }));
}
$("personaForm").onreset=()=>{editing=null;$("editTitle").textContent="创建角色卡"};
onForm("personaForm",async card=>{
  if(editing)card.id=editing;
  await api("personas",{card,partition:scope});$("personaForm").reset();await personas();notify("角色卡已保存");
});
function debounce(fn){
  let id;return ()=>{clearTimeout(id);id=setTimeout(()=>fn().catch(fail),180)};
}
for(const [k,v] of Object.entries(kinds)){ $("kind").add(new Option(v,k));$("filter").add(new Option(v,k)) }
$("filter").add(new Option("全部类型","",true,true),0);
async function memories(){
  const seq=++viewSeq;
  choices("parts",{all:"全部",...parts},partition,k=>{partition=k;return memories()});
  $("newMemory").hidden=partition==="all";
  const params=new URLSearchParams({partition,q:$("query").value,kind:$("filter").value,history:$("history").checked?"1":"0"});
  const r=await api("memories?"+params);if(seq!==viewSeq)return;
  $("timeline").replaceChildren(...r.items.map(m=>{
    const card=el("article");
    const row=box("row",el("span",parts[m.partition]+" · "+kinds[m.kind],"pill"),
      el("small",origins[m.source_origin]+" · "+Math.round(m.confidence*100)+"% · "+date(m.occurred_at)));
    card.append(row,el("p",m.content),el("code",m.id+(m.supersedes_id?" ← "+m.supersedes_id:"")));
    if(m.status==="active"){
      card.append(box("row",button("纠偏",async()=>{
        const value=await confirmBox("纠偏后会保留旧版本",m.content);
        if(value&&value!==m.content){await api("memories/"+m.id+"/correct",{partition:m.partition,content:value});await memories()}
      }),button("删除",async()=>{
        if(await confirmBox("从有效记忆中移除？历史版本仍会保留。")){
          await api("memories/"+m.id,{partition:m.partition},"DELETE");await memories()
        }
      },"danger")));
    }else card.append(el("small",m.status==="deleted"?"已删除":"已纠偏"));
    return card;
  }));
  if(!r.items.length)$("timeline").append(el("p","这里还没有符合条件的记忆。","hint"));
}
async function backups(){
  const r=await api("memories/backups");
  $("snapshots").replaceChildren(...r.items.map(s=>box("between",el("span",date(s.at)+" · "+s.label),
    button("回滚",async()=>{
      if(await confirmBox("回滚两个分区及角色卡？操作前会自动备份当前库。")){
        const res=await api("memories/backups/"+s.id+"/restore",{});notify("已回滚，撤销备份 "+res.undo_snapshot_id.slice(0,10));
        await Promise.all([memories(),backups(),refresh()]);
      }
    }))));
}
$("backup").onclick=()=>busy($("backup"),async()=>{await api("memories/backups",{});await backups();notify("备份已校验")});
$("query").oninput=debounce(memories);$("filter").onchange=$("history").onchange=()=>memories().catch(fail);
onForm("newMemory",async v=>{await api("memories",{partition,...v});$("newMemory").elements.content.value="";await memories()});
const pending=new Map();
async function vaultOperation(action,body){
  const key=JSON.stringify([action,body]);
  if(!pending.has(key))pending.set(key,crypto.randomUUID());
  const result=await api("vault/"+action,{...body,operation_id:pending.get(key)});
  pending.delete(key);return result;
}
async function vault(){
  const seq=++viewSeq,r=await api("vault?q="+encodeURIComponent($("fileQuery").value));if(seq!==viewSeq)return;
  $("files").replaceChildren(...r.items.sort((a,b)=>b.created_at.localeCompare(a.created_at)).map(f=>{
    const card=el("article");
    const spit=target=>async()=>{
      const resp=await vaultOperation("spit",{item_id:f.id,target});notify("已安全吐出 "+resp.name);await vault();
    };
    const buttons=box("row");
    if(f.original_path)buttons.append(button("吐回原处",spit("original"),"primary"));
    buttons.append(button("吐到桌面",spit("desktop")));
    card.append(el("h3",f.name),el("small",size(f.size)+" · "+date(f.created_at)),
      el("p",f.original_path||"旧账本未记录原路径"),el("code","SHA-256  "+f.sha256.slice(0,20)+"…"),buttons);return card;
  }));
  if(!r.items.length)$("files").append(el("p","没有待吐回的文件。也可以把文件拖到桌宠身上，按住 Shift 保留原件。","hint"));
}
$("fileQuery").oninput=debounce(vault);
onForm("swallow",async v=>{
  if(v.mode==="move"&&!await confirmBox("校验入仓后将移除原件，确认继续？"))return;
  const r=await vaultOperation("swallow",{paths:[v.path.trim().replace(/^"|"$/g,"")],mode:v.mode});
  notify(r.items[0].original_removed?"已移入肚兜":"已收好副本，保留原件");$("swallow").reset();await vault();
});
$("verify").onclick=()=>busy($("verify"),async()=>{
  const r=await api("vault/verify",{});$("integrity").textContent="已校验 "+r.checked+" 件 · "+
    (r.ok?"全部完整":"异常 "+r.failed.join("，")+" · 未登记 "+r.orphans.length+" 件"+(r.pending?" · 存在未完操作":""));
});
async function update(data){
  const value=await api("settings",data);state.settings=value;theme(value.theme);await refresh();
}
$("theme").onclick=()=>busy($("theme"),async()=>{
  await update({theme:state.settings.theme==="night"?"cream":"night"});if(page==="skins")await appearance();
});
async function appearance(){
  const [r,s]=await Promise.all([api("skins"),api("settings")]);skins=r.items;settings=s;
  $("gallery").replaceChildren(...skins.map(skin=>{
    const img=el("img");img.alt=skin.name;
    sprite(img,skin,"idle");
    const select=el("select");select.setAttribute("aria-label","选择动作");
    let extra=0;
    for(const k of Object.keys(skin.animations))select.add(new Option(motions[k]||"自定义动作 "+(++extra),k));
    select.value="idle";select.onchange=()=>sprite(img,skin,select.value);
    const choose=button("启用",async()=>{await api("skins/activate",{id:skin.id});await refresh();await appearance()},"primary");
    return box("",img,box("between",el("h3",skin.name),skin.id===r.active?el("span","使用中","pill"):choose),
      box("between",el("small",skin.author+" · "+skin.license),select));
  }));
  const controls=$("controls");controls.replaceChildren();
  function setting(key,title,values){
    const row=el("label"), label=el("span",title);
    const w=el(values?"select":"input");row.append(label,w);controls.append(row);
    if(values){
      for(const [key,val] of Object.entries(values))w.add(new Option(val,key));
      w.value=s[key];
    }else if(typeof s[key]==="number"){
      w.type="range";w.min=key==="scale"?".5":".4";w.max=key==="scale"?"2":"1";w.step=".01";w.value=s[key];
      w.oninput=()=>label.textContent=title+"  "+Math.round(w.value*100)+"%";w.oninput();
    }else{
      w.type="checkbox";w.checked=s[key];w.setAttribute("role","switch");row.className="between";
    }
    w.onchange=()=>busy(w,async()=>{
      const value=w.type==="checkbox"?w.checked:w.type==="range"?Number(w.value):w.value;
      const data={[key]:value};
      if(key==="screen_enabled"&&value){
        if(!await confirmBox("允许屏幕感知？仅在你点击桌宠的「看一眼」时获取活动窗口缩略图。只向本机 AGY 提供尺寸和亮度，不保存或发送图片。")){w.checked=false;return}
        data.confirm_screen=true;
      }
      try{await update(data);s[key]=value}catch(e){await appearance();throw e}
    });
  }
  setting("scale","缩放");setting("opacity","透明度");
  for(const [k,v] of Object.entries({roam:"自由漫游",locked:"锁定位置",dnd:"勿扰专注",startup_peek:"启动时探头",peek:"贴边探头",screen_enabled:"允许屏幕感知"}))setting(k,v);
  setting("model","首选 AGY 模型",Object.fromEntries(s.models.map(m=>[m,modelName(m)])));
  setting("theme","猫窝主题",{cream:"温润奶油",night:"柔和星夜"});
}
onForm("validate",async (v,trigger)=>{
  const data=v.directory?{directory:v.directory,import:trigger?.value==="yes"}:{};
  const r=await api("skins/validate",data), node=$("diagnostics");
  node.replaceChildren(el("h3",r.errors.length+" 错误 · "+r.warnings.length+" 警告"+(r.imported?" · 已导入":"")));
  for(const text of [...r.errors,...r.warnings])node.append(el("p",text,"danger"));
  if(r.imported)await appearance();
  for(const [label,v] of Object.entries(r.metrics)){
    const caption=label.replace(/^([a-z0-9_-]+)\[(\d+)\]$/i,(_,key,i)=>(motions[key]||"自定义动作")+" · 第 "+(+i+1)+" 帧");
    const line=box("row",el("small",caption+" · 顶 "+v.top_y+" · 脚底 "+v.feet_y+" · 离地 "+v.lift));
    const preview=r.previews?.[v.path];
    if(preview||(r.skin&&skins.some(k=>k.id===r.skin.id)&&(!data.directory||r.imported))){
      const img=el("img");img.alt=caption;img.loading="lazy";
      img.src=preview?"data:image/png;base64,"+preview:src(r.skin,v.path);line.prepend(img);
    }
    node.append(line);
  }
});
async function play(id,choice){
  if(gameBusy||!state.connected)return;
  gameBusy=true;$("start").disabled=true;
  const node=$("puzzle");node.replaceChildren(el("p","本尊正在思考…","hint"));
  try{
    const r=await api("game/riddle/"+(id?"answer":"start"),id?{id,answer:choice}:{});
    if(r.message){node.replaceChildren(el("p",r.message));return}
    if(id){
      node.replaceChildren(el("h3",r.correct?"答对啦！":"正确选项是 "+("ABC"[r.answer])),el("p",r.comment));
    }else{
      node.replaceChildren(el("h3",r.question),...r.options.map((s,i)=>button("ABC"[i]+" · "+s,()=>play(r.id,i))));
    }
    node.append(el("small",channelName(r.trace.source_channel)+" · "+modelName(r.trace.model_used)+" · "+(r.trace.latency_ms/1000).toFixed(1)+" s"));
  }catch(e){node.replaceChildren(el("p",e.message,"hint"));if(id&&(!e.status||e.status>=500))node.append(button("重试点评",()=>play(id,choice)))}
  finally{gameBusy=false;$("start").disabled=!state.connected}
}
$("start").onclick=()=>play();
async function openPage(tab){
  page=tab[0];
  document.querySelectorAll(".page").forEach(n=>n.hidden=n.id!==page);
  document.querySelectorAll("nav button").forEach((n,i)=>{
    n.classList.toggle("active",tabs[i]===tab);n.setAttribute("aria-current",tabs[i]===tab?"page":"false")
  });
  $("heading").textContent=tab[3];$("eyebrow").textContent="NEKOGRAVITY  /  "+tab[4];
  document.querySelector("main").scrollTop=0;
  window.scrollTo(0,0);
  if(page==="personas")await personas();
  if(page==="memories")await Promise.all([memories(),backups()]);
  if(page==="vault")await vault();
  if(page==="skins")await appearance();
  if(page==="overview"||page==="game")await refresh();
}
async function init(){
  const ticket=location.hash.slice(1);
  if(ticket){history.replaceState(null,"","/");await api("session",{ticket})}
  document.querySelector("nav").replaceChildren(...tabs.map(t=>{
    const b=button(t[2],()=>openPage(t),page===t[0]?"active":"");b.prepend(icon(t[1]));return b;
  }));
  requestAnimationFrame(animate);
  await openPage(tabs[0]);
  $("chat").elements.partition.value=state.persona.default_partition||"chat";
  setInterval(()=>{if(!document.hidden)refresh().catch(()=>{})},5500);
}
init().catch(e=>{fail(e);$("reply").textContent="无法连接猫窝。请从系统托盘或「打开猫窝控制台」重新进入。"});
