import { Rig } from '../renderer/rig.js';
import { Effects } from '../renderer/fx.js';
import { createTapReactor, skipTap, taskTitle } from '../renderer/tap_lines.js';
import { POSES } from '../renderer/behavior.js';
import { clamp } from '../renderer/springs.js';
import { Patrol, geometry } from './patrol.js';

const css=`
:host { all:initial; position:fixed; inset:0; z-index:2147483646; pointer-events:none; overflow:hidden;
  font:14px/1.5 "Segoe UI","Microsoft YaHei UI",sans-serif; color:#282043; user-select:none }
* {box-sizing:border-box}
[hidden] {display:none!important}
canvas {position:absolute;top:0;left:0;pointer-events:none}
.actor {touch-action:none;cursor:grab;will-change:transform}
.actor.glow {filter:drop-shadow(0 0 9px #fff49a) drop-shadow(0 0 12px #aaf6ff)}
.glass {position:absolute;pointer-events:auto;max-width:calc(100% - 12px);border:1px solid #fff;
  border-radius:17px;background:linear-gradient(126deg,#fffbfff7,#edf0ffd9);
  box-shadow:0 5px 22px #29205e33, inset 0 0 3px #fff;backdrop-filter:blur(18px);padding:10px;
  transform-origin:top left}
.bubble {white-space:pre-wrap;word-break:break-word;max-height:155px;width:max-content;
  overflow:auto;max-width:min(280px,90vw);padding:10px 15px;user-select:text}
button,input {font:inherit;outline-offset:2px;border:0;border-radius:10px;padding:6px 10px;color:inherit}
button {background:#dedafa;cursor:pointer;font-weight:500;white-space:nowrap}
button:hover {background:#cfc5ff}
button:disabled {opacity:.58}
button.selected,button.send {color:#fff;background:#6854b7}
.badge {padding:4px 10px;font-size:12px;color:#543b92;font-weight:650}
form {width:286px}
.row {display:flex;gap:5px;align-items:center}
.row+.row {margin-top:8px}
input {width:100%;min-width:0;background:#ffffffdb;user-select:text}
small {color:#574784;flex:1;font-size:11px}
.menu {display:grid;gap:5px;width:248px;max-height:calc(100vh - 20px);overflow-y:auto}
.menu button {text-align:left;padding:6px 10px;font-size:13px}
.menu label {padding:4px 8px;font-size:12px}
.menu input {display:block;padding:0;accent-color:#6854b7;width:100%}
.menu-head {display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 6px 6px;border-bottom:1px solid #d9d1f6;font-size:12px}
.menu-status {display:inline-flex;align-items:center;gap:5px;font-weight:650;color:#4a3c78}
.menu-dot {width:8px;height:8px;border-radius:50%;background:#9c93c4;flex:none}
.menu-dot.on {background:#22b573;box-shadow:0 0 6px #22b573aa}
.menu-meta {font-size:11px;color:#6c5c99}
.menu-sep {height:1px;background:#e3dcfb;margin:2px 0}
.menu-sec {padding:2px 6px 0;font-size:11px;font-weight:650;color:#6b5b99;letter-spacing:.3px}
.menu-grid {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px}
.menu-grid button {text-align:center;padding:5px 4px;font-size:12px;border-radius:8px}
.menu-files {display:grid;gap:4px}
.menu-files button {display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 8px;font-size:12px;border-radius:8px}
.menu-files span {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.menu-files em {font-style:normal;font-size:11px;color:#6c5c99;flex:none}
.menu-split {display:flex;gap:4px}
.menu-split button {flex:1;text-align:center;padding:5px 6px;font-size:12px;border-radius:9px}
.activity-label {padding:4px 8px 0;font-size:12px;font-weight:650;color:#574784}
.activity {gap:4px}
.activity button {flex:1;text-align:center;padding:4px 6px;font-size:12px;border-radius:9px}
.offer {max-width:220px;word-break:break-all}
.offer div {margin-top:7px}
`;
function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary='';
  const chunk=0x8000;
  for (let i=0;i<bytes.length;i+=chunk) binary+=String.fromCharCode(...bytes.subarray(i,i+chunk));
  return btoa(binary);
}
function viewport() {
  return geometry([{id:0,workArea:{x:0,y:0,width:innerWidth,height:innerHeight}}],0,.86);
}

export async function mountCompanion({rpc,frame=viewport(),host,assets,mediaBase,height=320}) {
  const openedAt=Date.now();
  const node=document.createElement('div');
  const root=node.attachShadow({mode:'closed'});
  const sheet=new CSSStyleSheet();
  sheet.replaceSync(css);
  root.adoptedStyleSheets=[sheet];
  const abort=new AbortController();
  function listen(target,event,fn,capture=false) { target.addEventListener(event,fn,{signal:abort.signal,capture}); }
  function add(parent,tag,cls='',text='') {
    const el=document.createElement(tag);
    el.className=cls;
    el.textContent=text;
    parent.append(el);
    return el;
  }
  function button(parent,label,fn,cls='') {
    const b=add(parent,'button',cls,label);
    b.type='button';
    b.onclick=async()=>{
      b.disabled=true;
      try { await fn(); }
      catch { say('刚才没连上，再试一次看看？',4,{force:true}); }
      finally { b.disabled=false; }
    };
    return b;
  }
  const canvas=add(root,'canvas','actor'),particles=add(root,'canvas');
  const rig=new Rig(canvas,{mediaBase}),fx=new Effects(particles);
  try { await rig.load(new URL('/skins/gemini-chibi/',location.href),{assets}); }
  catch (err) { rig.dispose(); throw err; }
  let actor,face,raf=null,last=performance.now(),cursorX=-1,cursorY=-1,interactive,screenId;
  let actorOrigin={x:0,y:0},actorView={width:1,height:1,scale:1,videoScale:1};
  let partition='chat',petId,latest,offerId,move=false,muted=false,dndFullscreen=true,autoLedge=false,expires=0,care=Date.now()+45*60000;
  let reported=false,dragTimer,lastTouch=0,alive=true,heightSaveTimer=null,careIndex=0;
  let latestActivity={active:false,runningCount:0,source:'idle',sessions:[]};
  let latestLiveContext={available:false,active:false,currentTask:null,lastUser:''};
  let latestMemCount=0,latestVaultCount=0;
  function currentTopicTag() {
    const topic=taskTitle(latestLiveContext?.currentTask,14);
    return topic ? '「'+topic+'」' : '';
  }
  const tapSource=crypto.randomUUID();
  const reactToTap=createTapReactor();
  function tapLine(info) {
    return reactToTap(info,currentTopicTag(),latestActivity.active).bubble;
  }
  function interact({zone,pose,wasSleeping=false,wasAnnoyed=false,event='tap'}) {
    const info={zone,pose,wasSleeping,wasAnnoyed,event};
    // The local clip and its single line start together, even when offline.
    // The RPC only syncs mood and other views. Never repaint on a late reply.
    fx.say('');
    say(tapLine(info),3.4,{force:event==='pet'});
    rpc('pet/interact',data({...info,source:tapSource})).catch(()=>{});
  }
  let sampleStart=last,clip,captureId,hidden=false;
  const bubble=add(root,'div','glass bubble');
  bubble.setAttribute('role','status');
  function say(text,seconds=5,{force=false}={}) {
    if (muted && !force && text) return;
    bubble.textContent=text;
    bubble.hidden=!text;
    expires=Date.now()+seconds*1000;
  }
  const data=(args={})=>({partition,...args});
  function speak(action) {
    rpc('pet/express',data({action})).catch(()=>{});
  }
  async function spit(target=null) {
    menu.hidden=true;
    if (reported) return;
    const picked=target || latest;
    if (!picked) return say('背包还是空的，拖个文件给我吧。',4,{force:true});
    reported=true;
    try {
      const p=partition,operationId=picked.pending||crypto.randomUUID();
      const result=await rpc('vault/spit',{partition:p,id:picked.id,operation_id:operationId});
      if (p===partition) fileAction({action:'spit_proud',operationId,fileName:result.name,restoreHint:result.restoreHint});
    } catch {
      say('没能取回文件，先看看背包里的状态吧。',5,{force:true});
    } finally { reported=false; }
  }
  const badge=button(root,'',spit,'glass badge');
  badge.title='取回背包里最新的文件';
  const menu=add(root,'div','glass menu');
  const form=add(root,'form','glass');
  const header=add(form,'div','row');
  const tabs=['chat','work'].map((p,i)=>button(header,i?'工作':'陪伴',async()=>{
    if (p===partition) return;
    partition=p;
    if (actor.fileEvent || actor.feeding) actor.play('idle');
    fx.card=fx.hover=null;
    fx.say('');
    input.value='';
    say('');
    select();
    const state=await rpc('subscribe',data());
    if (state) receive(state);
  }));
  const info=add(header,'small');
  button(header,'×',()=>{form.hidden=true;}).title='关闭';
  function select() {
    info.textContent='';
    tabs.forEach((b,i)=>b.classList.toggle('selected',i===(partition==='chat'?0:1)));
  }
  select();
  const row=add(form,'div','row');
  const input=add(row,'input');
  input.placeholder='和星米说说话…';
  input.maxLength=4096;
  input.required=true;
  input.autocomplete='off';
  const send=add(row,'button','send','发送');
  button(row,'记住',()=>submit(true)).title='把这句话记在当前的记事里';
  function quickChat() {
    menu.hidden=true;
    form.hidden=false;
    input.focus();
  }
  async function submit(save) {
    const text=input.value.trim(),p=partition;
    if (!text || send.disabled) return;
    send.disabled=true;
    actor.play('thinking',3);
    try {
      const result=await rpc(save?'memory/append':'chat',data({text}));
      if (p!==partition) return;
      if (!result.offline && input.value.trim()===text) input.value='';
      say(save?'记好啦~':result.reply_text,12,{force:true});
    } catch {
      if (p===partition) say(save?'这条没记上，原文还在，再试一次吧。':'刚才没连上，再发一次好吗？',5,{force:true});
    }
    finally { send.disabled=false; }
  }
  form.onsubmit=e=>{ e.preventDefault(); void submit(false); };
  // Desktop actions and status
  const menuHead=add(menu,'div','menu-head');
  const statusWrap=add(menuHead,'span','menu-status');
  const statusDot=add(statusWrap,'i','menu-dot');
  const statusText=add(statusWrap,'span','','在你旁边');
  const menuMeta=add(menuHead,'span','menu-meta','背包 0');

  const quickRow=add(menu,'div','menu-split');
  button(quickRow,'💬 聊天',quickChat);
  button(quickRow,'✋ 摸摸头',()=>{
    menu.hidden=true;
    actor.play('petting',2.6);
    interact({zone:'head',pose:'petting',event:'pet'});
  });
  const sleepBtn=button(menu,'💤 让星米眯一会儿',()=>{
    menu.hidden=true;
    const sleeping=actor.state==='sleeping' || actor.state==='sleep_enter';
    if (sleeping) {
      actor.holdAction('auto');
      say('唔…醒啦，让我伸个懒腰~',2.8,{force:true});
    } else {
      actor.holdAction('sleeping',180);
      say('借个小角落，我眯一会儿…',2.8,{force:true});
    }
    syncMenuState();
  });

  add(menu,'div','menu-sep');
  const ACTIONS=[
    ['idle','歇一会儿'],['walk','散步'],['working','陪你干活'],
    ['happy','开心'],['petting','摸摸头'],['annoyed','鼓脸'],
    ['dizzy','晕乎乎'],['curious_peek','探头'],['sit_ledge','坐窗沿'],
    ['sleeping','睡觉'],['spit_proud','得意'],['auto','自由活动'],
  ];
  const ACTION_LINES={
    idle:'好呀，我就在这儿歇会儿。',walk:'我去桌边溜达一圈~',working:'往旁边挪挪，咱俩一起看。',
    happy:'嘿嘿，尾巴都翘起来了！',petting:'唔…再蹭一下手心~',annoyed:'哼，我可要鼓脸了！',
    dizzy:'咦，怎么桌子也在转…',curious_peek:'让我也瞧一眼嘛。',sit_ledge:'这儿正好能坐着晃晃脚~',
    sleeping:'困啦，借个角落打个盹…',spit_proud:'怎么样，我厉害吧！',auto:'那我自己找个舒服的地方啦~',
  };
  let actionsOpen=false;
  const actionsToggle=button(menu,'🎬 选择动作 ▸',()=>{
    actionsOpen=!actionsOpen;
    actionGrid.hidden=!actionsOpen;
    syncMenuState();
  });
  const actionGrid=add(menu,'div','menu-grid');
  actionGrid.hidden=true;
  const actionButtons={};
  for (const [key,label] of ACTIONS) {
    const b=button(actionGrid,label,()=>{
      menu.hidden=true;
      actionsOpen=false;
      actionGrid.hidden=true;
      if (key==='auto') {
        actor.holdAction('auto');
        say(actor.agyWorking?'我回来陪你忙啦~':ACTION_LINES.auto,2.4,{force:true});
      } else {
        actor.holdAction(key,key==='sleeping'?180:60);
        speak(key==='walk'?'walk':key);
        say(ACTION_LINES[key],2.4,{force:true});
      }
      syncMenuState();
    });
    actionButtons[key]=b;
  }

  add(menu,'div','menu-sep');
  let bagOpen=false;
  const bagRow=add(menu,'div','menu-split');
  const spitBtn=button(bagRow,'🎒 背包 ▸',async()=>{
    if (!latestVaultCount) return spit();
    bagOpen=!bagOpen;
    bagFiles.hidden=!bagOpen;
    if (bagOpen) await refreshBagFiles();
    syncMenuState();
  });
  spitBtn.title='展开查看最近 5 个背包文件并指定取回';
  button(bagRow,'🪟 回侧栏',async()=>{
    menu.hidden=true;
    if (host?.returnToSidecar) await host.returnToSidecar();
    else await rpc('mode',{agyOverlay:false,desktopPet:false});
  }).title='让星米回到 AGY 侧栏';
  const bagFiles=add(menu,'div','menu-files');
  bagFiles.hidden=true;
  async function refreshBagFiles() {
    try {
      const {items=[]}=await rpc('vault/list',data());
      const recent=[...items].sort((a,b)=>(b.created_at||0)-(a.created_at||0)).slice(0,5);
      bagFiles.replaceChildren();
      if (!recent.length) {
        bagFiles.hidden=true;
        bagOpen=false;
        return;
      }
      for (const item of recent) {
        const b=add(bagFiles,'button','','');
        b.type='button';
        b.title='取回「'+item.name+'」';
        add(b,'span','',item.name);
        add(b,'em','',Math.max(1,Math.ceil((item.size||0)/1024))+' KB');
        b.onclick=()=>{ bagOpen=false; bagFiles.hidden=true; void spit(item); };
      }
    } catch {
      bagFiles.replaceChildren();
      const b=button(bagFiles,'取回最新文件',()=>{ bagOpen=false; bagFiles.hidden=true; void spit(); });
      b.style.justifyContent='center';
    }
  }

  add(menu,'div','menu-sep');
  const ACTIVITY_LABELS={quiet:'安静',balanced:'适中',lively:'元气'};
  const ACTIVITY_HINTS={
    quiet:'我就在旁边趴会儿，不打扰你。',balanced:'好呀，陪你坐会儿，偶尔走两步。',lively:'好耶，去桌上多逛几圈！',
  };
  let activityLevel='balanced';
  add(menu,'span','menu-sec','活跃度');
  const activityRow=add(menu,'div','row activity');
  const activityButtons={};
  function paintActivity(level) {
    for (const [key,b] of Object.entries(activityButtons)) b.classList.toggle('selected',key===level);
  }
  async function savePreference(change) {
    try { await rpc('settings',change); }
    catch { say('刚才的设置没存好，下次打开可能会变回去。',4,{force:true}); }
  }
  function setActivity(level,announce=false) {
    if (!Object.hasOwn(ACTIVITY_LABELS,level)) return;
    activityLevel=level;
    paintActivity(level);
    actor?.setActivity(level);
    if (!announce) return;
    say(ACTIVITY_HINTS[level],2.6,{force:true});
    savePreference({activityLevel:level});
  }
  for (const level of ['quiet','balanced','lively']) {
    const b=add(activityRow,'button',level==='balanced'?'selected':'',ACTIVITY_LABELS[level]);
    b.type='button';
    b.onclick=()=>setActivity(level,true);
    activityButtons[level]=b;
  }

  let heightCaption,heightSlider;
  const sizePresetButtons={};
  function applyHeight(nextHeight,persist=false) {
    const clamped=Math.round(clamp(Number(nextHeight)||320,200,520));
    height=clamped;
    if (actor) {
      actor.setHeight(height);
      resizeActor();
      resizeEffects();
    }
    if (heightSlider) heightSlider.value=String(height);
    if (heightCaption) heightCaption.textContent='体型大小 · '+height+' px';
    for (const [px,btn] of Object.entries(sizePresetButtons))
      btn.classList.toggle('selected',Math.abs(height-Number(px))<=15);
    if (persist) {
      clearTimeout(heightSaveTimer);
      heightSaveTimer=setTimeout(()=>{
        savePreference({petHeight:height});
      },220);
    }
  }
  if (host) {
    add(menu,'span','menu-sec','体型大小');
    const sizeRow=add(menu,'div','menu-split');
    for (const [px,label] of [[240,'小'],[320,'中'],[420,'大']]) {
      const b=button(sizeRow,label,()=>applyHeight(px,true));
      sizePresetButtons[px]=b;
    }
    const size=add(menu,'label');
    heightCaption=add(size,'span');
    heightSlider=add(size,'input');
    Object.assign(heightSlider,{type:'range',min:200,max:520,step:1,value:height});
    heightCaption.textContent='体型大小 · '+heightSlider.value+' px';
    heightSlider.oninput=()=>applyHeight(heightSlider.valueAsNumber,true);
    applyHeight(height,false);
  }

  const toggleRow=add(menu,'div','menu-split');
  const muteBtn=button(toggleRow,'🔊 关闭气泡',()=>{
    muted=!muted;
    syncMenuState();
    say(muted?'我先安静会儿，你找我聊天我还会回。':'好啦，有新鲜事我再叫你~',2.4,{force:true});
    savePreference({muted});
  });
  let moveBtn=null,ledgeBtn=null,dndBtn=null;
  if (host) {
    moveBtn=button(toggleRow,'📋 拖入复制',()=>{
      move=!move;
      moveBtn.textContent=move?'✂️ 拖入移动':'📋 拖入复制';
      moveBtn.classList.toggle('selected',move);
    });
    moveBtn.title='按住 Shift 拖入也能移动。文件核对无误后会删除原件。';
    const desktopToggleRow=add(menu,'div','menu-split');
    ledgeBtn=button(desktopToggleRow,'🪟 自主爬窗沿',()=>{
      autoLedge=!autoLedge;
      actor?.setAutoLedge(autoLedge);
      syncMenuState();
      say(autoLedge?'那我偶尔自己跳上窗边坐坐哦~':'好呀，我就乖乖待在任务栏旁边。',2.4,{force:true});
      savePreference({autoLedge});
    });
    ledgeBtn.title='开启后星米偶尔会自己跳到活跃窗口顶边坐着';
    dndBtn=button(desktopToggleRow,'🛡️ 全屏免打扰',()=>{
      dndFullscreen=!dndFullscreen;
      syncMenuState();
      say(dndFullscreen?'开全屏游戏或演示时我会先躲起来~':'好，全屏时我也会乖乖留着。',2.4,{force:true});
      savePreference({dndFullscreen});
    });
    dndBtn.title='全屏游戏、全屏视频或演示时自动暂隐，退出后恢复';
  }

  add(menu,'div','menu-sep');
  const utilRow=add(menu,'div','menu-split');
  button(utilRow,'🏠 回主屏',()=>{
    menu.hidden=true;
    actor.resetHome();
    say('我回主屏啦，在这儿呢~',2.2,{force:true});
  });
  if (host?.hideFor) {
    button(utilRow,'🙈 藏半小时',()=>{
      menu.hidden=true;
      host.hideFor(30);
    }).title='随时按 Ctrl + Alt + N 唤回';
  }
  button(utilRow,'收起',()=>{menu.hidden=true;});

  function syncMenuState() {
    const active=Boolean(latestActivity?.active);
    statusDot.classList.toggle('on',active);
    const n=latestActivity?.runningCount||0;
    const topic=currentTopicTag();
    statusText.textContent=active
      ?(topic?`陪你忙${topic}`:(n>1?`正忙着 ${n} 件事`:'陪你干活'))
      :(topic?`刚聊到${topic}`:'在你旁边');
    menuMeta.textContent=`背包 ${latestVaultCount}`;
    const sleeping=actor && (actor.state==='sleeping' || actor.state==='sleep_enter');
    sleepBtn.textContent=sleeping?'☀️ 叫醒星米':'💤 让星米眯一会儿';
    const curPose=actor?.manualHolding ? (actor.manualPose || actor.state) : (actor?.walking ? 'walk' : actor?.state);
    const curLabel=curPose==='walk'?'散步':(POSES[curPose] || '歇一会儿');
    actionsToggle.textContent=`🎬 选择动作 · ${curLabel}${actor?.manualHolding?' (固定)':''} ${actionsOpen?'▾':'▸'}`;
    for (const [key,b] of Object.entries(actionButtons)) {
      b.classList.toggle('selected',key==='auto' ? !actor?.manualHolding : curPose===key);
    }
    spitBtn.disabled=!latestVaultCount;
    if (!latestVaultCount) { bagOpen=false; bagFiles.hidden=true; }
    spitBtn.textContent=latestVaultCount ? `🎒 背包 (${latestVaultCount}) ${bagOpen?'▾':'▸'}` : '🎒 背包空空的';
    muteBtn.textContent=muted ? '🔇 打开气泡' : '🔊 关闭气泡';
    muteBtn.classList.toggle('selected',muted);
    if (ledgeBtn) {
      ledgeBtn.textContent=autoLedge ? '🪟 自主爬窗沿 ✓' : '🪟 自主爬窗沿';
      ledgeBtn.classList.toggle('selected',autoLedge);
    }
    if (dndBtn) {
      dndBtn.textContent=dndFullscreen ? '🛡️ 全屏免打扰 ✓' : '🛡️ 全屏免打扰';
      dndBtn.classList.toggle('selected',dndFullscreen);
    }
  }
  const offer=add(root,'div','glass offer'),description=add(offer,'span'),choices=add(offer,'div','row');
  button(choices,'收好副本',async()=>{
    try {
      if (host) await host.keep(offerId,partition);
      else await rpc('vault/swallow',data({offer:offerId}));
    } catch {
      return say('没能收好副本，看看文件还在原处吗？',4,{force:true});
    }
    offer.hidden=true;
    say('副本放进背包啦！');
  });
  button(choices,'不用啦',()=>{offer.hidden=true;});
  const zones=[form,menu,bubble,badge,offer];
  for (const el of zones) el.hidden=true;
  // On Windows the window and the view already share physical coordinates.
  // Only the embedded AGY overlay uses a browser backing-store multiplier.
  const pixelRatio=()=>host ? 1 : window.devicePixelRatio||1;
  function resizeActor() {
    if (!actor) return;
    const s=frame.scale;
    const w=Math.min(frame.bounds.width,Math.ceil(Math.max(actor.height*1.25,380)*s)+64);
    const h=Math.min(frame.bounds.height,Math.ceil(Math.max(actor.height*1.6,500)*s)+64);
    actorView={width:w,height:h,scale:actor.view.scale,videoScale:actor.view.videoScale};
    rig.resize(actorView,pixelRatio());
    Object.assign(canvas.style,{width:w+'px',height:h+'px'});
  }
  function resizeEffects() {
    const w=Math.min(frame.bounds.width,Math.ceil(510*frame.scale));
    const h=Math.min(frame.bounds.height,Math.ceil((actor.height+220)*frame.scale));
    fx.resize({width:w,height:h},pixelRatio());
    Object.assign(particles.style,{width:w+'px',height:h+'px'});
  }
  function layout({frame:f,edges=[]}) {
    if (!actor || JSON.stringify(f)!==JSON.stringify(frame)) {
      if (actor) releasePointer();
      frame=f;
      actor=new Patrol(f,rig.manifest,height);
      actor.setActivity(activityLevel);
      actor.setAutoLedge(autoLedge);
      resizeActor();
      resizeEffects();
      for (const el of zones) el.style.transform='scale('+Math.max(1,f.scale)+')';
    }
    actor.platforms(edges);
  }
  layout({frame});
  if (!host) listen(window,'resize',()=>layout({frame:viewport()}));
  function fileAction(pet) {
    if (pet.partition && pet.partition!==partition) return;
    const feed=pet.action==='eating';
    if (!(feed ? actor.drop(pet) : actor.spit(pet))) return;
    if (!feed && pet.restoreHint) say(''); // Effects owns the sanitized receipt.
    else say(pet.bubble || (feed?'收好啦！':'还给你啦！'));
  }
  function receive(state) {
    if (state.partition!==partition || !alive) return;
    latest=state.latest;
    latestMemCount=state.memory?.count ?? 0;
    latestVaultCount=state.vaultCount ?? 0;
    if (state.liveContext) latestLiveContext=state.liveContext;
    badge.hidden=!state.vaultCount;
    badge.textContent='背包 '+(state.vaultCount||0);
    const q=state.quota?.groups?.flatMap(g=>g.buckets).find(b=>Number.isFinite(b.remainingFraction));
    info.textContent='记事 '+latestMemCount+(q?' · 额度 '+Math.round(100*q.remainingFraction)+'%':state.online?' · 在线':' · 离线');
    if (state.settings?.activityLevel && Object.hasOwn(ACTIVITY_LABELS,state.settings.activityLevel))
      setActivity(state.settings.activityLevel,false);
    if (state.petPrefs) {
      if (typeof state.petPrefs.muted==='boolean') muted=state.petPrefs.muted;
      if (host && Number.isInteger(state.petPrefs.height) && state.petPrefs.height!==height)
        applyHeight(state.petPrefs.height,false);
    }
    if (state.desktopPrefs) {
      if (typeof state.desktopPrefs.dndFullscreen==='boolean') dndFullscreen=state.desktopPrefs.dndFullscreen;
      if (typeof state.desktopPrefs.autoLedge==='boolean') {
        autoLedge=state.desktopPrefs.autoLedge;
        actor?.setAutoLedge(autoLedge);
      }
    }
    const wasWorking=actor.agyWorking;
    if (state.activity && typeof state.activity.active==='boolean') {
      latestActivity=state.activity;
      actor.setAgyWorking(state.activity.active);
    }
    syncMenuState();
    const pet=state.pet;
    if (pet && pet.id!==petId && !skipTap(pet,tapSource,openedAt)) {
      petId=pet.id;
      if (pet.action==='eating' || (pet.action==='spit_proud' && pet.eventId)) fileAction(pet);
      else {
        const announcement=actor.isWorkAnnouncement(pet,actor.agyWorking,wasWorking && !actor.agyWorking);
        const justStarted=pet.action===actor.state && actor.age<1.2;
        if (!actor.userBusy && !announcement && !justStarted) {
          if (pet.action==='walk') actor.walk();
          else if (pet.action==='idle' && actor.agyWorking) { /* keep working */ }
          else if (Object.hasOwn(POSES,pet.action)) actor.play(pet.action,pet.action==='idle'?Infinity:2.5);
        }
        if (pet.bubble) say(pet.bubble);
      }
    }
    if (state.offer && state.offer.id!==offerId) {
      offerId=state.offer.id;
      if (host) actor.visit(state.offer.point);
      description.textContent='要把「'+state.offer.name+'」的副本放进背包吗？';
      offer.hidden=false;
      offer.until=Date.now()+45000;
    }
    if (!state.offer) offer.hidden=true;
  }
  function place(el,x,y,d) {
    if (el.hidden) return;
    const scale=Math.max(1,frame.scale);
    el.style.left=Math.round(clamp(x,d.left+5,d.right-el.offsetWidth*scale-5))+'px';
    el.style.top=Math.round(clamp(y,d.top+5,d.bottom-el.offsetHeight*scale-5))+'px';
  }
  function hit(x,y) {
    const r=rig.surface.rect;
    if (!face || !r || hidden || document.hidden || rig.surface.captured) return false;
    const lx=x-actorOrigin.x,ly=y-actorOrigin.y;
    // The committed rectangle includes anchor offsets and signed mirror width.
    return lx>=Math.min(r.left,r.left+r.width) && lx<=Math.max(r.left,r.left+r.width) &&
      ly>=r.top && ly<r.top+r.height && rig.opaqueAt(lx,ly);
  }
  function updatePointer(release=false) {
    const enabled=alive && !hidden && !document.hidden && !release;
    const captured=enabled && captureId!=null;
    const onPet=enabled && (captured || hit(cursorX,cursorY));
    const onUI=enabled && !onPet && zones.some(el=>{
      if (el.hidden) return false;
      const r=el.getBoundingClientRect();
      return cursorX>=r.left && cursorX<=r.right && cursorY>=r.top && cursorY<=r.bottom;
    });
    canvas.style.pointerEvents=onPet?'auto':'none';
    const value=captured?'capture':onPet||onUI?'hit':'pass';
    if (value!==interactive) {
      interactive=value;
      host?.pointer(value!=='pass',captured);
    }
  }
  function cursor({x,y}) { cursorX=x; cursorY=y; updatePointer(); }
  listen(window,'pointermove',e=>{
    if (!face || hidden || (captureId!=null && captureId!==e.pointerId)) return;
    cursor({x:e.clientX,y:e.clientY});
    actor.move(cursorX,cursorY,e.timeStamp/1000,face);
    if (actor.state==='petting' && e.timeStamp-lastTouch>1800) {
      lastTouch=e.timeStamp;
      speak('petting');
    }
  });
  canvas.onpointerdown=e=>{
    if (captureId!=null || e.button!==0 || !hit(e.clientX,e.clientY)) return;
    menu.hidden=true;
    canvas.setPointerCapture(e.pointerId);
    captureId=e.pointerId;
    actor.down(e.clientX,e.clientY,e.timeStamp/1000,face);
    updatePointer();
  };
  function releasePointer(e) {
    if (e && e.pointerId!==captureId) return;
    const id=captureId;
    captureId=undefined;
    if (id!=null && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    updatePointer(true);
    if (!actor.pointer) return;
    const dragged=actor.pointer.dragging;
    if (e?.type==='pointerup') {
      actor.up(e.timeStamp/1000);
      if (!dragged) {
        if (form.hidden && menu.hidden && actor.lastTap) {
          interact(actor.lastTap);
        } else {
          speak(actor.state);
        }
      }
    } else {
      actor.pointer=null;
      if (dragged || !actor.base) actor.fall();
    }
  }
  canvas.onlostpointercapture=canvas.onpointerup=canvas.onpointercancel=releasePointer;
  function stopLoop() {
    if (raf!=null) { cancelAnimationFrame(raf); raf=null; }
  }
  function scheduleTick() {
    if (!alive || hidden || document.hidden || raf!=null) return;
    raf=requestAnimationFrame(tick);
  }
  function visibility(value) {
    hidden=value;
    const paused=hidden || document.hidden;
    if (paused) {
      cursorX=cursorY=-1;
      releasePointer();
      releaseDrop();
      stopLoop();
    }
    rig.setPaused(paused);
    last=performance.now();
    if (!paused) scheduleTick();
  }
  listen(document,'visibilitychange',()=>visibility(document.hidden));
  listen(window,'blur',()=>{ if (captureId!=null) releasePointer(); });
  canvas.ondblclick=quickChat;
  canvas.oncontextmenu=e=>{
    e.preventDefault();
    menu.hidden=!menu.hidden;
    form.hidden=true;
    if (!menu.hidden) syncMenuState();
  };
  listen(root,'keydown',e=>{
    e.stopPropagation();
    if (e.key==='Escape') form.hidden=menu.hidden=true;
  });
  function releaseDrop() {
    clearTimeout(dragTimer);
    canvas.classList.remove('glow');
    if (actor.feeding) actor.play('idle');
  }
  function overPet(e) {
    return hit(e.clientX,e.clientY) || (actor.feeding && face &&
      Math.hypot(e.clientX-face.x,e.clientY-face.y)<face.gap*2.6);
  }
  listen(window,'dragover',e=>{
      cursor({x:e.clientX,y:e.clientY});
      if (!overPet(e) || !e.dataTransfer.types.includes('Files')) {
        if (host) e.preventDefault();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect='copy';
      actor.feeding=true;
      actor.walking=false;
      if (actor.state!=='feed_open') actor.enter('feed_open');
      canvas.classList.add('glow');
      clearTimeout(dragTimer);
      dragTimer=setTimeout(releaseDrop,650);
  },true);
  listen(window,'drop',async e=>{
      const accept=overPet(e);
      if (!host && !accept) return;
      e.preventDefault();
      e.stopPropagation();
      const files=[...e.dataTransfer.files],moving=e.shiftKey||move;
      releaseDrop();
      if (!files.length || !accept) return;
      try {
        const p=partition,operationId=crypto.randomUUID();
        let result;
        if (!host) {
          if (files.length>32 || files.reduce((n,f)=>n+f.size,0)>16*1024*1024)
            return say('一次最多收 32 个文件，合计别超过 16 MB 哦。');
          const payload=await Promise.all(files.map(async file=>({
            name:file.name,data:bytesToBase64(new Uint8Array(await file.arrayBuffer()))
          })));
          result=await rpc('vault/swallow',{partition:p,files:payload,operation_id:operationId});
        } else result=await host.feed(files,moving,p,operationId);
        if (p!==partition) return;
        fileAction({action:'eating',operationId,fileName:result.items[0].name});
        if (host && moving && result.items.some(item=>!item.original_removed)) say('副本收好了，有些原件还留在原处。');
      } catch (err) {
        const msg=typeof err?.message==='string' ? err.message : '';
        const friendly=/账本|文件发生变化|操作冲突|为了保护隐私|为了安全|文件名|系统保留|文件路径|暂不支持/.test(msg)
          ? msg : '文件没收进背包，看看是不是被占用了？';
        say(friendly,5,{force:true});
      }
  },true);
  function render(now) {
    if (hidden || document.hidden) {
      stopLoop();
      return;
    }
    const dt=Math.max(0,Math.min(.1,(now-last)/1000));
    last=now;
    // Hold the feet until the standby slot has actually replaced the old
    // clip. A missing video can still walk using the legacy still poses.
    const waiting=actor.walking && rig.manifest?.clips.walk && !rig.video.failed &&
      rig.surface.stats.activeClip!=='walk';
    actor.paused=!form.hidden || !menu.hidden || waiting;
    const pose=actor.update(dt);
    const aw=actorView.width,ah=actorView.height;
    const focusX=pose.grip ? pose.grip.x : (pose.dock ? (pose.dockX ?? pose.x) : pose.x);
    const focusTop=pose.grip ? pose.grip.y-ah*.25 : (pose.seatY!=null ? pose.seatY-ah*.65 : pose.y-ah*.88);
    const nextX=Math.round(clamp(focusX-aw/2,0,Math.max(0,frame.bounds.width-aw)));
    const nextY=Math.round(clamp(focusTop,0,Math.max(0,frame.bounds.height-ah)));
    if (nextX!==actorOrigin.x || nextY!==actorOrigin.y) {
      const dx=actorOrigin.x-nextX,dy=actorOrigin.y-nextY;
      const tr=rig.surface.transition;
      if (tr) {
        if (tr.prevRect) tr.prevRect={...tr.prevRect,left:tr.prevRect.left+dx,top:tr.prevRect.top+dy};
        tr.prevX+=dx; tr.prevY+=dy;
      }
      if (rig.surface.lastP) {
        rig.surface.lastP={...rig.surface.lastP,x:rig.surface.lastP.x+dx,y:rig.surface.lastP.y+dy};
      }
      actorOrigin={x:nextX,y:nextY};
      canvas.style.transform=`translate3d(${nextX}px,${nextY}px,0)`;
    }
    const localPose={
      ...pose,
      x:pose.x-nextX,
      y:pose.y-nextY,
      ...(pose.grip?{grip:{x:pose.grip.x-nextX,y:pose.grip.y-nextY}}:{}),
      ...(pose.seatY!=null?{seatY:pose.seatY-nextY}:{}),
      ...(pose.dockX!=null?{dockX:pose.dockX-nextX}:{}),
      ...(pose.dockY!=null?{dockY:pose.dockY-nextY}:{}),
    };
    const localFace=rig.render(localPose);
    if (!localFace) { scheduleTick(); return; }
    face={
      ...localFace,
      x:localFace.x+nextX,
      y:localFace.y+nextY,
      top:localFace.top+nextY,
      mouth:{x:localFace.mouth.x+nextX,y:localFace.mouth.y+nextY},
      seat:localFace.seat?{x:localFace.seat.x+nextX,y:localFace.seat.y+nextY}:localFace.seat,
    };
    const d=actor.display,s=frame.scale;
    if (host && (screenId!==d.id || clip!==rig.surface.stats.activeClip || now-sampleStart>=250)) {
      const stats=rig.getStats();
      clip=stats.activeClip;
      sampleStart=now;
      screenId=d.id;
      const {left,top,width,height}=rig.surface.rect;
      host.active(screenId,{...stats,engine:rig.mode,requestId:rig.video?.requestId,
        rect:{left:left+nextX,top:top+nextY,width,height},canvasWidth:canvas.width,canvasHeight:canvas.height,
        logicalHeight:actor.height});
    }
    const left=Math.round(face.x-fx.view.width/2),top=Math.round((face.top+pose.y-fx.view.height)/2);
    particles.style.transform=`translate3d(${left}px,${top}px,0)`;
    fx.render({...pose,y:pose.y-top},{x:face.x-left,y:face.y-top,gap:face.gap,top:face.top-top,
      mouth:{x:face.mouth.x-left,y:face.mouth.y-top}},dt);
    if (Date.now()>care && !actor.paused && !actor.pointer && !actor.feeding) {
      const hour=new Date().getHours();
      const lines=hour>=23||hour<6
        ? ['夜深啦，手头这点忙完就歇歇吧。','我都打哈欠啦，你困不困？']
        : ['陪我伸个懒腰吧，肩膀也松一松~','杯子里还有水吗？一起喝两口吧。','陪我看看窗外吧，让眼睛歇会儿。'];
      if (bubble.hidden && !actor.userBusy) say(lines[careIndex++ % lines.length],7);
      care=Date.now()+45*60000;
    }
    if (Date.now()>expires) bubble.hidden=true;
    if (Date.now()>offer.until) offer.hidden=true;
    const side=face.x+402*s<d.right?face.x+102*s:face.x-397*s;
    place(badge,face.x+43*s,pose.y-48*s,d);
    place(form,side,face.y+8*s,d);
    place(menu,side,face.y-70*s,d);
    place(bubble,side,face.y-(form.hidden?75:165)*s,d);
    place(offer,face.x-93*s,face.top-112*s,d);
    updatePointer();
    scheduleTick();
  }
  function tick(now) {
    raf=null;
    if (!alive) return;
    if (!node.isConnected) return dispose();
    try { render(now); }
    catch {
      dispose();
      host?.failed();
    }
  }
  function dispose(){
    if (!alive) return;
    alive=false;
    releasePointer();
    abort.abort();
    clearTimeout(dragTimer);
    clearTimeout(heightSaveTimer);
    stopLoop();
    node.remove();
    rig.dispose();
  }
  document.documentElement.append(node);
  try { render(performance.now()); }
  catch (error) { dispose(); throw error; }
  return {receive,layout,cursor,visibility,dispose,get alive(){return alive;}};
}
