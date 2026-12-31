import { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeImage, screen, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { geometry, usableEdges } from './patrol.js';
import { monitorHost } from './host_liveness.mjs';

const arg=name=>process.argv.find(v=>v.startsWith('--'+name+'='))?.slice(name.length+3);
const url=arg('sidecar-url'),token=arg('token'),pids=[Number(arg('host-pid'))];
if (arg('agy-pid')) pids.push(Number(arg('agy-pid')));
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) || !/^[\da-f-]{36}$/.test(token||'') ||
    pids.some(n=>!Number.isSafeInteger(n)||n<=0)) app.exit(1);
const windows=process.platform==='win32';
let scale=windows?Math.max(1,Math.min(5,Number(arg('primary-scale'))||1)):1;
if (windows) app.commandLine.appendSwitch('force-device-scale-factor','1');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
const fixtures=arg('fixtures')==='1' || process.env.NEKOGRAVITY_FIXTURES==='1';
const height=Math.min(520,Math.max(200,Number(arg('pet-height')??process.env.NEKOGRAVITY_PET_HEIGHT)||320));
const entry=url+'/desktop/desktop_pet.html?height='+height+(fixtures?'&fixtures=1':'');
const trayIconPath=path.resolve(import.meta.dirname,'../../../assets/tray-icon.png');
let win,tray=null,frame,ignore,hidden=false,userHidden=false,dndHidden=false;
let trayMuted=false,trayDnd=true;
let shortcut=false,ready=false,display,edges=[],busy=false,closing=false;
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
  const delayMs=userHidden ? 5000 : dndHidden ? 1500 : 550;
  pulseTimer=setTimeout(async()=>{
    pulseTimer=null;
    await pulse();
    schedulePulse();
  },delayMs);
}
function destroyTray() {
  if (!tray) return;
  try { tray.destroy(); } catch {}
  tray=null;
}
function cleanup() {
  if (closing) return;
  closing=true;
  if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer=null; }
  if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer=null; }
  stopCursorPoll();
  destroyTray();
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
function applyVisibility(value) {
  if (closing || hidden===value) return;
  hidden=value;
  last=null;
  if (hidden) {
    pass(true);
    stopCursorPoll();
  } else {
    startCursorPoll();
  }
  if (win && !win.isDestroyed()) win.webContents.send('visibility',hidden);
  updateTrayMenu();
  void pulse().then(schedulePulse);
}
function syncWindowVisibility() {
  if (closing || !win || win.isDestroyed()) return;
  const shouldHide=userHidden || dndHidden;
  if (shouldHide) {
    applyVisibility(true);
    if (win.isVisible()) win.hide();
  } else {
    applyVisibility(false);
    if (ready && !win.isVisible()) win.showInactive();
  }
}
function toggleUserHidden() {
  if (closing) return;
  if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer=null; }
  userHidden=!userHidden;
  if (!userHidden) dndHidden=false;
  syncWindowVisibility();
}
function hideForMinutes(minutes) {
  if (closing) return;
  const ms=Math.max(1,Math.min(Number(minutes)||30,240))*60000;
  if (wakeTimer) clearTimeout(wakeTimer);
  userHidden=true;
  syncWindowVisibility();
  wakeTimer=setTimeout(()=>{
    wakeTimer=null;
    if (!closing && userHidden) {
      userHidden=false;
      syncWindowVisibility();
    }
  },ms);
}
function returnToSidecar() {
  request('mode',{agyOverlay:false,desktopPet:false},4000).catch(()=>quit());
}
function updateTrayMenu() {
  if (!tray || closing) return;
  const toggleLabel=userHidden ? '显示星米' : dndHidden ? '显示星米（全屏暂隐中）' : '隐藏星米';
  const menu=Menu.buildFromTemplate([
    {label:toggleLabel,click:()=>toggleUserHidden()},
    {label:'回到 AGY 侧栏',click:()=>returnToSidecar()},
    {type:'separator'},
    {label:'静音气泡',type:'checkbox',checked:trayMuted,click:item=>{
      trayMuted=Boolean(item.checked);
      request('settings',{muted:trayMuted},3000).catch(()=>{});
      updateTrayMenu();
    }},
    {label:'全屏应用免打扰',type:'checkbox',checked:trayDnd,click:item=>{
      trayDnd=Boolean(item.checked);
      if (!trayDnd && dndHidden) { dndHidden=false; syncWindowVisibility(); }
      request('settings',{dndFullscreen:trayDnd},3000).catch(()=>{});
      updateTrayMenu();
    }},
    {label:'藏半小时',click:()=>hideForMinutes(30)},
    {type:'separator'},
    {label:'退出桌宠',click:()=>returnToSidecar()},
  ]);
  tray.setContextMenu(menu);
}
function setupTray() {
  if (tray || closing) return;
  try {
    const icon=fs.existsSync(trayIconPath) ? nativeImage.createFromPath(trayIconPath) : nativeImage.createEmpty();
    tray=new Tray(icon);
    tray.setToolTip('星米 · NekoGravity（左键显隐，右键菜单）');
    tray.on('click',()=>toggleUserHidden());
    updateTrayMenu();
  } catch {
    destroyTray();
  }
}
function refreshGeometry() {
  const next=geometry(screen.getAllDisplays(),screen.getPrimaryDisplay().id,scale);
  if (JSON.stringify(next)===JSON.stringify(frame)) return;
  frame=next;
  display=frame.screens.find(d=>d.primary)??frame.screens[0];
  if (win && !win.isDestroyed()) {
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
    if (windows && Number.isFinite(result.scale)) {
      const nextScale=Math.max(1,Math.min(5,Number(result.scale)));
      if (Math.abs(nextScale-scale)>0.01) {
        scale=nextScale;
        refreshGeometry();
      }
    }
    let menuDirty=false;
    if (typeof result.muted==='boolean' && result.muted!==trayMuted) {
      trayMuted=result.muted;
      menuDirty=true;
    }
    if (typeof result.dndFullscreen==='boolean' && result.dndFullscreen!==trayDnd) {
      trayDnd=result.dndFullscreen;
      menuDirty=true;
    }
    if (menuDirty) updateTrayMenu();
    if (!fixtures && typeof result.fullscreen==='boolean') {
      const nextDnd=Boolean(result.fullscreen && trayDnd);
      if (nextDnd!==dndHidden) {
        dndHidden=nextDnd;
        syncWindowVisibility();
      }
    }
    edges=result.ledges;
    if (!hidden && win && !win.isDestroyed()) win.webContents.send('frame',{frame,edges});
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
  setupTray();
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
    if (!userHidden && !dndHidden) win.showInactive();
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
    hideForMinutes(minutes);
  });
  win.on('hide',()=>applyVisibility(true));
  win.on('show',()=>applyVisibility(false));
  win.on('minimize',()=>applyVisibility(true));
  win.on('restore',()=>applyVisibility(false));
  shortcut=globalShortcut.register('Control+Alt+N',()=>toggleUserHidden());
  for (const ev of displayEvents) screen.on(ev,refreshGeometry);
  if (windows) timers.push(setInterval(()=>{ if (!hidden && win && !win.isDestroyed()) win.setSkipTaskbar(true); },3000));
  schedulePulse();
  if (!hidden) startCursorPoll();
  await win.loadURL(entry);
}).catch(quit);
