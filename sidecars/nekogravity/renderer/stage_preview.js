import {Rig} from './rig.js';
import {Behavior,POSES} from './behavior.js';
import {Effects} from './fx.js';
import {paintSky} from './sky.js';

const $=id=>document.getElementById(id);
const stage=$('stage'), menu=$('pose');
let canvas=$('body');
const icons={
  moon:'M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z',
  sun:'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  mount:'M3 19 9 7l4 8 3-5 5 9ZM18 5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z',
  pause:'M8 5v14M16 5v14', play:'M7 4l12 8-12 8Z',
  expand:'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  reset:'M4 5v5h5M4 10a8 8 0 1 1 1.7 7',
  hand:'M8 12V5a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v6q0 8-7 8-4 0-6-3l-4-6q-.5-3 2-2l3 3Z',
  poke:'M9 13V6a1.7 1.7 0 0 1 3.4 0v5q2-1 3.2 1 2-1 3 1 2 0 2 2l-1 5q-.4 2-3 2h-6L5 15q-1-3 2-2l2 2ZM5 9a6 6 0 1 1 11-2',
  walk:'M16 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0ZM5 12l3-4 5-1 3 5h4M12 8l-2 6 5 3 1 5M10 14l-2 4-4 3',
  sit:'M4 4h16v12H4zM2 19h20M12 4v12M4 10h16',
  peek:'M3 3h5v18H3M8 7l3-3 3 3 5-2v6c4 10-9 10-11 8M11 12v1m5-1v1',
  dizzy:'M4 14c-6-6 8-10 14-7 9 4-2 12-10 9-7-3 6-8 7-5q1 2-4 2M19 2v4m-2-2h4M6 17v5m-2.5-2.5h5',
  feed:'M6 3h9l4 4v14H6ZM14 3v5h5m-7 3v7m-3-3 3 3 3-3',
  spit:'M6 3h9l4 4v14H6ZM14 3v5h5m-7 10v-7m-3 3 3-3 3 3',
  quota:'M21 12a9 9 0 1 1-9-9v9ZM16 3v5h5q-1-4-5-5Z',
  file:'M3 6h7l2 3h9v11H3ZM12 17v-5m-2 2 2-2 2 2',
  down:'m6 9 6 6 6-6',
};
function icon(key) {
  return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="'+icons[key]+'"/></svg>';
}
document.querySelectorAll('[data-icon]').forEach(el=>el.insertAdjacentHTML('afterbegin',icon(el.dataset.icon)));

async function boot() {
  let rig;
  try {
    rig=new Rig(canvas,{compact:true,force2D:new URLSearchParams(location.search).has('canvas2d')});
  } catch (error) {
    if(!canvas.getContext('webgl2')?.isContextLost()) throw error;
    console.warn('WebGL2 lost during startup. Switching to Canvas2D.',error);
    const replacement=canvas.cloneNode(false);
    canvas.replaceWith(replacement);
    canvas=replacement;
    rig=new Rig(canvas,{force2D:true});
  }
  const effects=new Effects($('effects'));
  const fixtures=new URLSearchParams(location.search).get('fixtures')==='1';
  const base=new URL('/skins/gemini-chibi/',location.href);
  await rig.load(base,{mediaBase:fixtures?'/fixtures/':base});
  $('source').textContent=(fixtures?'合成夹具':'正式皮肤')+' · '+
    (rig.manifest?Object.keys(rig.manifest.clips).length+' 条视频':'静态原画');
  const ruler=$('ruler').getContext('2d');
  const sample=rig.poses.get(rig.defaultPose);
  const avatar=$('avatar').getContext('2d'), g=sample.gap;
  const y=sample.info.eyes[0][1];
  avatar.drawImage(sample.body.image,sample.cx-1.78*g,y-2.34*g,3.56*g,3.56*g,0,0,132,132);
  $('engine').textContent=rig.mode;
  $('count').textContent=rig.poses.size+' / '+Object.keys(POSES).length+' 原画';
  for(const [key,label] of Object.entries(POSES)) menu.add(new Option(label+'　'+key,key));
  let behavior, paused=false, last, epoch=0, shown='', face, view;
  function rulers(x) {
    const {width,height,scale,floor}=view;
    ruler.clearRect(0,0,width,height);
    if (!$('rulers').checked) return;
    const h=640*scale;
    ruler.strokeStyle=['white','checker'].includes(stage.dataset.bg)?'#5341b9ba':'#a7fbffcc';
    ruler.lineWidth=1;
    ruler.setLineDash([6,5]);
    ruler.font='12px "Microsoft YaHei",sans-serif';
    ruler.textBaseline='middle';
    function line(a,b,c,d,label,lx,ly) {
      ruler.beginPath(); ruler.moveTo(a,b); ruler.lineTo(c,d); ruler.stroke();
      ruler.fillStyle='#181930db'; ruler.beginPath(); ruler.roundRect(lx,ly-11,52,22,5); ruler.fill();
      ruler.fillStyle='#edeeff'; ruler.fillText(label,lx+8,ly);
    }
    const shoulder=sample.info.neckY/sample.info.size[1];
    for (const [text,ratio] of [['头顶线',1],['肩线',1-shoulder],['脚底线',0]]) {
      const y=floor-h*ratio;
      line(0,y,width,y,text,14,y);
    }
    line(x,70,x,height-66,'中轴线',Math.max(8,Math.min(width-60,x+6)),82);
  }
  function hud() {
    const s=rig.getStats(),video=s.activeMode==='video';
    $('fps').textContent=paused?'暂停':s.renderFps+' FPS';
    for (const id of ['activeMode','activeClip','presentedVideoFrames','loopCount','droppedFrames'])
      $(id).textContent=s[id]??'—';
    $('rates').textContent=s.renderFps+' / '+s.decodedVideoFps+' fps';
    for (const id of ['loopGapMs','switchLatencyMs'])
      $(id).textContent=s[id]?s[id].toFixed(1)+' ms':'—';
    $('alphaVerified').textContent=video?String(s.alphaVerified):'—';
    $('alphaVerified').dataset.ok=String(s.alphaVerified);
    const error=rig.video?.error?.message??rig.mediaError;
    $('fallback').hidden=!error;
    $('fallback').textContent=error?(fixtures && !rig.manifest?'夹具未加载，请检查 --fixtures 和测试清单':error+' · 静态回退'):'';
  }
  function resize() {
    const size=Number($('size').value);
    $('sizeValue').value=size+' px';
    const media=rig.manifest?.canvas;
    const reach=media ? Math.max(size,...Object.values(rig.manifest.clips).map(clip=>
      size*(media.feetY-(clip.bodyBox?.[1]??media.feetY-media.refHeight))/media.refHeight)) : size;
    stage.style.setProperty('--size',Math.ceil(reach)+'px');
    const width=stage.clientWidth, height=stage.clientHeight, dpr=Math.min(2,devicePixelRatio||1);
    const scale=size/640,videoScale=size/(rig.manifest?.canvas.refHeight??512);
    view={width,height,scale,videoScale,floor:Math.max(height/2+size/2+6,reach+74),safeTopRight:{width,height:68}};
    rig.resize(view,dpr); effects.resize(view,dpr); paintSky($('sky'),width,height,dpr);
    ruler.canvas.width=canvas.width; ruler.canvas.height=canvas.height;
    ruler.setTransform(dpr,0,0,dpr,0,0);
    if(behavior) behavior.resize(view);
    else behavior=new Behavior(view,rig.manifest);
    $('shadow').style.top=view.floor+'px';
  }
  resize();
  $('size').oninput=()=>{resize();paint(0);};
  $('rulers').onchange=()=>rulers(behavior.x);
  const observer=new ResizeObserver(()=>{resize();paint(0);});
  observer.observe(stage);
  const buttons=[...document.querySelectorAll('[data-action]')];
  function paint(dt) {
    const p=behavior.update(dt);
    face=rig.render(p);
    if(!face) return;
    rulers(p.x);
    if(face.seat) $('ledge').style.top=face.seat.y+'px';
    effects.render(p,face,dt);
    const key=behavior.walking?'walk':p.pose;
    if(key!==shown) {
      shown=key;
      $('state').textContent=key==='walk'?'巡逻中':POSES[p.pose];
      $('ledge').style.display=key==='sit_ledge'?'block':'none';
      buttons.forEach(b=>b.classList.toggle('active',b.dataset.action===key));
    }
    if(menu.value!==p.pose) menu.value=p.pose;
    $('shadow').style.left=p.x+'px';
    $('shadow').hidden=!p.shadow||key==='sit_ledge';
  }
  function loop(now) {
    const dt=last==null?0:Math.min((now-last)*.001,.1);
    last=now;
    if(!paused) {
      paint(dt);
      if(now-epoch>=160) { hud(); epoch=now; }
    }
    requestAnimationFrame(loop);
  }
  function pause(value) {
    paused=value;
    const el=$('pause');
    el.innerHTML=icon(value?'play':'pause');
    el.title=value?'继续':'暂停'; el.setAttribute('aria-label',el.title);
    rig.setPaused(value);
    hud();
    last=null; epoch=0;
  }
  $('pause').onclick=()=>pause(!paused);
  $('expand').onclick=()=>document.fullscreenElement?document.exitFullscreen():stage.requestFullscreen();
  document.addEventListener('fullscreenchange',()=>{
    $('expand').title=document.fullscreenElement?'退出全屏':'全屏';
    $('expand').setAttribute('aria-label',$('expand').title);
  });
  $('reset').onclick=()=>{pause(false);behavior.reset();effects.say('');};
  document.querySelectorAll('button[data-bg]').forEach(el=>el.onclick=()=>{
    stage.dataset.bg=el.dataset.bg;
    rulers(behavior.x);
    document.querySelectorAll('button[data-bg]').forEach(b=>b.setAttribute('aria-pressed',String(el===b)));
  });
  menu.onchange=()=>{pause(false);behavior.play(menu.value);effects.say('');};
  let side=-1;
  const lines={petting:'呼噜呼噜～',annoyed:'哼，摸摸头才原谅你。',feed:'让我尝尝看！',
    dizzy:'有点晕…',quota_sad:'额度快用完啦…',edge_left_peek:'找到我了吗？'};
  buttons.forEach(b=>b.onclick=()=>{
    pause(false);
    const key=b.dataset.action;
    if(key==='walk') behavior.walking?behavior.reset():behavior.walk();
    else if(key==='edge_left_peek') {behavior.peek(side);side*=-1;}
    else if(key==='feed') {
      behavior.drop(false,{operationId:crypto.randomUUID(),fileName:'星空观测手记.pdf'});
      effects.startFeedCard('星空观测手记.pdf');
    }
    else if(key==='spit_proud') {
      behavior.spit({eventId:crypto.randomUUID(),fileName:'星空观测手记.pdf',restoreHint:'原目录'});
      effects.startSpitCard('星空观测手记.pdf','原目录');
      return;
    }
    else behavior.play(key,({dizzy:3.1,petting:3.3,annoyed:6})[key]);
    effects.say(lines[key]||'');
  });
  function at(e) {
    const rect=stage.getBoundingClientRect();
    return [e.clientX-rect.left-stage.clientLeft,e.clientY-rect.top-stage.clientTop];
  }
  canvas.onpointerdown=e=>{
    if(e.button!==0 || paused || !e.isPrimary || !rig.opaqueAt(...at(e))) return;
    canvas.setPointerCapture(e.pointerId);
    behavior.down(...at(e),e.timeStamp*.001,face);
    canvas.style.cursor='grabbing';
  };
  stage.onpointermove=e=>{
    if(paused || !e.isPrimary || e.target.closest('.toolbar')) return;
    behavior.move(...at(e),e.timeStamp*.001,face);
    if(!behavior.pointer) canvas.style.cursor=rig.opaqueAt(...at(e))?'grab':'default';
  };
  canvas.onpointerup=canvas.onpointercancel=canvas.onlostpointercapture=e=>{
    if(!e.isPrimary || !behavior.pointer) return;
    behavior.up(e.timeStamp*.001);
    canvas.style.cursor='grab';
  };
  stage.onpointerleave=()=>{behavior.gaze={x:0,y:0};behavior.last=null;};
  window.addEventListener('dragover',e=>e.preventDefault());
  window.addEventListener('drop',e=>e.preventDefault());
  stage.ondragover=e=>{
    e.preventDefault();
    if(!Array.from(e.dataTransfer.types).includes('Files')) return;
    if(paused) pause(false);
    stage.classList.add('dragover');
    behavior.fileMove(...at(e),face,e.dataTransfer.files[0]?.name);
    $('drop').textContent=behavior.state==='feed_open'?'松开投喂':'把文件送到嘴边';
  };
  stage.ondragleave=e=>{
    if(e.relatedTarget && stage.contains(e.relatedTarget)) return;
    stage.classList.remove('dragover');
    if(behavior.feeding && !behavior.demo) behavior.reset();
  };
  stage.ondrop=e=>{
    e.preventDefault();
    stage.classList.remove('dragover');
    const file=e.dataTransfer.files[0];
    if(file) {
      const [x,y]=at(e);
      behavior.drop(false,{eventId:crypto.randomUUID(),fileName:file.name});
      effects.startFeedCard(file.name,{x,y:y-40});
    }
  };
  document.addEventListener('visibilitychange',()=>{
    last=null;
    if(document.hidden && behavior.pointer) behavior.reset();
  });
  window.addEventListener('pagehide',e=>{if(!e.persisted){observer.disconnect();rig.dispose();}});
  paint(0);
  hud();
  $('loading').hidden=true;
  epoch=performance.now(); requestAnimationFrame(loop);
}
boot().catch(error=>{
  $('loading').textContent='加载失败 · '+error.message;
  console.error(error);
});
