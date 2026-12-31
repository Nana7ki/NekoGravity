import { app, BrowserWindow, globalShortcut, ipcMain, screen } from 'electron';
import path from 'node:path';
import { geometry, usableEdges } from './patrol.js';
import { monitorHost } from './host_liveness.mjs';

const arg=name=>process.argv.find(v=>v.startsWith('--'+name+'='))?.slice(name.length+3);
const url=arg('sidecar-url'),token=arg('token'),pids=[Number(arg('host-pid'))];
if (arg('agy-pid')) pids.push(Number(arg('agy-pid')));
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) || !/^[\da-f-]{36}$/.test(token||'') ||
    pids.some(n=>!Number.isSafeInteger(n)||n<=0)) app.exit(1);
const windows=process.platform==='win32';
const scale=windows?Math.max(1,Math.min(5,Number(arg('primary-scale'))||1)):1;
if (windows) app.commandLine.appendSwitch('force-device-scale-factor','1');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
const fixtures=arg('fixtures')==='1' || process.env.NEKOGRAVITY_FIXTURES==='1';
const height=Math.min(520,Math.max(200,Number(arg('pet-height')??process.env.NEKOGRAVITY_PET_HEIGHT)||320));
const entry=url+'/desktop/desktop_pet.html?height='+height+(fixtures?'&fixtures=1':'');
let win,frame,ignore,hidden=false,shortcut=false,ready=false,display,edges=[],busy=false,closing=false;
let last,stats,captured=false,wakeTimer=null,pulseTimer=null,cursorTimer=null;
const timers=[];
const displayEvents=['display-added','display-removed','display-metrics-changed'];
function stopCursorPoll() {
  if (cursorTimer) { clearInterval(cursorTimer); cursorTimer=null; }
}
function startCursorPoll() {
  if (cursorTimer || closing || hidden || !win || win.isDestroyed()) return;
  const wc=win.webContents;
  cursorTimer=setInterval(()=>{
    if (!ready || hidden || closing) return;
    // OS drag sessions can suppress forwarded DOM mousemove events.
    const {x,y}=screen.getCursorScreenPoint();
    if (last?.x===x && last?.y===y) return;
    last={x,y};
    wc.send('cursor',{x:x-frame.bounds.x,y:y-frame.bounds.y});
  },32);
}
function schedulePulse() {
  if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer=null; }
  if (closing) return;
  pulseTimer=setTimeout(async()=>{
    pulseTimer=null;
    await pulse();
    schedulePulse();
  },hidden ? 5000 : 550);
}
function cleanup() {
  if (closing) return;
  closing=true;
  if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer=null; }
  if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer=null; }
  stopCursorPoll();
  for (const timer of timers) clearInterval(timer);
  stopMonitor();
  if (app.isReady()) {
    globalShortcut.unregisterAll();
    for (const ev of displayEvents) screen.off(ev,refreshGeometry);
  }
  if (win && !win.isDestroyed()) pass(true);
}
function quit() {
  if (closing) return;
  cleanup();
  // Let Chromium close the renderer, media, network and GPU processes.
  app.quit();
}
async function request(route,data={},timeout=90000) {
  const res=await fetch(url+'/api/'+route,{method:'POST',redirect:'error',signal:AbortSignal.timeout(timeout),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(data)});
  const result=await res.json();
  if (!res.ok || result.error) throw Error(result.error||'侧车连接失败。');
  return result;
}
const stopMonitor=monitorHost({pids,quit,health:async()=> (await request('desktop/health',{stats},1500)).ok});
// Windows GUI Electron can report EOF before the first window even exists.
if (!windows) {
  process.stdin.on('data',quit);
  process.stdin.on('end',quit);
  process.stdin.on('error',quit);
}
process.on('SIGTERM',quit);
process.on('SIGINT',quit);
process.on('uncaughtException',quit);
process.on('unhandledRejection',quit);
app.on('before-quit',cleanup);
app.on('window-all-closed',quit);
function pass(value) {
  if (value) captured=false;
  if (ignore===value) return;
  win.setIgnoreMouseEvents(value,{forward:true});
  ignore=value;
}
function visibility(value) {
  if (closing || hidden===value) return;
  hidden=value;
  last=null;
  if (hidden) {
    pass(true);
    stopCursorPoll();
  } else {
    startCursorPoll();
  }
  win.webContents.send('visibility',hidden);
  void pulse().then(schedulePulse);
}
function refreshGeometry() {
  const next=geometry(screen.getAllDisplays(),screen.getPrimaryDisplay().id,scale);
  if (JSON.stringify(next)===JSON.stringify(frame)) return;
  frame=next;
  display=frame.screens.find(d=>d.primary)??frame.screens[0];
  if (win) {
    last=null;
    pass(true);
    win.setBounds(frame.bounds);
    win.webContents.send('frame',{frame,edges});
  }
}
async function pulse() {
  if (busy || closing) return;
  busy=true;
  try {
    const info={ready,shortcut,hidden,scale,fps:stats?.renderFps??0,stats,
      ignoreMouseEvents:ignore,captured,count:usableEdges(frame,edges).length,
      display:display.id+' · '+(display.right-display.left)+'×'+(display.bottom-display.top)};
    if (fixtures) {
      info.electron=process.versions.electron;
      info.pids=app.getAppMetrics().map(p=>p.pid);
      info.bounds=win.getContentBounds();
    }
    const result=await request('desktop/pulse',info,3000);
    if (closing) return;
    if (result.stop===true) return quit();
    edges=result.ledges;
    if (!hidden) win.webContents.send('frame',{frame,edges});
  } catch { /* the independent host monitor handles disconnects */ }
  finally { busy=false; }
}
function own(event) {
  return !closing && event.sender===win.webContents && event.senderFrame===win.webContents.mainFrame &&
    event.senderFrame.url===entry;
}
app.whenReady().then(async()=>{
  if (closing) return;
  refreshGeometry();
  win=new BrowserWindow({...frame.bounds,title:'星米',show:false,transparent:true,frame:false,
    alwaysOnTop:true,skipTaskbar:true,hasShadow:false,resizable:false,movable:false,
    fullscreenable:false,backgroundColor:'#00000000',opacity:254/255,
    webPreferences:{preload:path.join(import.meta.dirname,'preload.cjs'),contextIsolation:true,
      sandbox:true,nodeIntegration:false,backgroundThrottling:false,webSecurity:true}});
  win.setAlwaysOnTop(true,'screen-saver');
  pass(true);
  const wc=win.webContents;
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  wc.on('will-navigate',event=>event.preventDefault());
  wc.on('render-process-gone',quit);
  wc.session.setPermissionRequestHandler((_wc,_permission,respond)=>respond(false));
  ipcMain.on('pointer',(event,interactive,drag)=>{
    if (!own(event)) return;
    captured=!hidden && drag===true;
    pass(hidden || !(captured || interactive===true));
  });
  ipcMain.on('active',(event,id,sample)=>{
    if (!own(event) || !Number.isSafeInteger(sample?.renderFps) || sample.renderFps<0) return;
    display=frame.screens.find(d=>d.id===id)??display;
    stats=sample;
  });
  ipcMain.on('ready',event=>{
    if (!own(event)) return;
    ready=true;
    if (!hidden) win.showInactive();
    void pulse();
  });
  ipcMain.on('failed',event=>{ if (own(event)) quit(); });
  ipcMain.handle('geometry',event=>own(event)?frame:null);
  ipcMain.handle('call',async(event,route,data)=>{
    if (!own(event) || ![
      'chat','memory/append','pet/express','pet/interact','vault/list','vault/spit','vault/swallow','events-ticket','settings','mode',
      'agy/memory/status','agy/memory/search','agy/memory/sync','agy/memory/import'
    ].includes(route))
      throw Error('拒绝访问');
    return request(route,data);
  });
  ipcMain.on('hide-for',(event,minutes)=>{
    if (!own(event)) return;
    const ms=Math.max(1,Math.min(Number(minutes)||30,240))*60000;
    if (wakeTimer) clearTimeout(wakeTimer);
    if (!hidden) { visibility(true); win.hide(); }
    wakeTimer=setTimeout(()=>{
      wakeTimer=null;
      if (!closing && hidden && ready) { visibility(false); win.showInactive(); }
    },ms);
  });
  win.on('hide',()=>visibility(true));
  win.on('show',()=>visibility(false));
  win.on('minimize',()=>visibility(true));
  win.on('restore',()=>visibility(false));
  shortcut=globalShortcut.register('Control+Alt+N',()=>{
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer=null; }
    if (!hidden) { visibility(true); win.hide(); }
    else if (ready) { visibility(false); win.showInactive(); }
  });
  for (const ev of displayEvents) screen.on(ev,refreshGeometry);
  if (windows) timers.push(setInterval(()=>{ if (!hidden && win && !win.isDestroyed()) win.setSkipTaskbar(true); },3000));
  schedulePulse();
  if (!hidden) startCursorPoll();
  await win.loadURL(entry);
}).catch(quit);
