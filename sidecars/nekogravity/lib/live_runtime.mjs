import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { launchDesktop, setupHint } from './desktop_launcher.mjs';
import { startOverlay } from './cdp_overlay.mjs';
import { locateIcon } from './win32_ledges.mjs';

export const modes=['sidecar_panel','agy_overlay','desktop_pet'];
export function requestedMode(args) {
  const {agyOverlay,desktopPet}=args;
  if (Object.keys(args).some(k=>!['partition','agyOverlay','desktopPet'].includes(k)) ||
      (agyOverlay===undefined && desktopPet===undefined) ||
      [agyOverlay,desktopPet].some(v=>v!==undefined && typeof v!=='boolean') ||
      (agyOverlay && desktopPet)) throw new TypeError();
  return agyOverlay?modes[1]:desktopPet?modes[2]:modes[0];
}

export class LiveRuntime {
  active=null;
  queue=Promise.resolve();
  state={mode:modes[0],running:true,message:''};
  constructor({publish,snapshot,dispatch,dir,getPrefs=()=>({}),launch=launchDesktop,attach=startOverlay,locate=locateIcon}) {
    Object.assign(this,{publish,snapshot,dispatch,dir,getPrefs,launch,attach,locate});
  }
  status() {
    const {mode}=this.state;
    return {...this.state,agyOverlay:mode===modes[1],desktopPet:mode===modes[2]};
  }
  report(change) {
    const state={...this.state,...change};
    if (JSON.stringify(state)===JSON.stringify(this.state)) return;
    this.state=state;
    this.publish();
  }
  authorized(header) {
    return !!this.active?.token && header==='Bearer '+this.active.token;
  }
  set(mode) {
    const task=this.queue.then(()=>this.switchTo(mode));
    this.queue=task.catch(()=>{});
    return task;
  }
  async switchTo(mode) {
    if (this.state.mode===mode && (this.active || !this.state.message)) return;
    const old=this.active;
    this.active=null;
    if (old) {
      clearTimeout(old.deadline);
      old.abort.abort();
      // Revoke desktop privileges immediately. While the launcher waits for
      // close, only a final pulse can still receive a shutdown instruction.
      this.stoppingToken=old.token;
      try { await old.controller?.stop(); }
      finally { this.stoppingToken=null; }
    }
    this.offer=null;
    this.state={mode,running:mode===modes[0],message:''};
    if (mode===modes[0] || this.closed) return this.publish();
    const active=this.active={abort:new AbortController()};
    const report=change=>{ if (this.active===active) this.report(change); };
    const fail=message=>{
      if (this.active!==active) return;
      this.active=null;
      active.abort.abort();
      clearTimeout(active.deadline);
      this.state={mode:modes[0],running:true,message};
      this.publish();
    };
    try {
      if (mode===modes[1]) {
        active.controller=this.attach({snapshot:p=>this.snapshot(p,true),report,
          dispatch:(route,args)=>{
            if (active!==this.active) throw new TypeError();
            if (route==='/api/vault/swallow' && typeof args.offer==='string')
              return this.dispatch(route,{partition:args.partition,offer:args.offer},false,true);
            return this.dispatch(route,args);
          }});
      } else {
        active.token=randomUUID();
        active.controller=this.launch({url:this.url,token:active.token,agyPid:this.agyPid,
          profile:path.join(this.dir,'electron-profile'),onExit:reason=>fail(reason||'桌宠进程已退出，请检查 Electron 与 WebGL2。')});
        active.deadline=setTimeout(()=>{
          fail('桌宠启动超时，请检查 Electron 与 WebGL2。');
          active.controller.stop().catch(()=>{});
        },30000);
      }
    } catch (e) {
      fail(e.message===setupHint?setupHint:'无法启动，请检查运行环境。');
    }
    this.publish();
  }
  async notice(name,file) {
    const active=this.active;
    if (!active) return;
    const id=randomUUID();
    this.pending=id;
    active.lookup?.abort();
    active.lookup=new AbortController();
    const signal=AbortSignal.any([active.abort.signal,active.lookup.signal]);
    const point=active.token?await this.locate(name,signal).catch(()=>null):null;
    if (this.active!==active || id!==this.pending) return;
    this.offer={id,name,file,point,until:Date.now()+60000};
    this.publish();
  }
  offerInfo() {
    if (!this.offer || Date.now()>this.offer.until) return null;
    const {id,name,point}=this.offer;
    return {id,name,point};
  }
  pulse({display,scale,count,hidden,shortcut,ready,fps=0}) {
    if (!this.active?.token || typeof display!=='string' || display.length>100 ||
        !Number.isFinite(scale) || scale<=0 || !Number.isSafeInteger(count) || count<0 || !Number.isSafeInteger(fps) || fps<0 ||
        [hidden,shortcut,ready].some(v=>typeof v!=='boolean')) throw new TypeError();
    if (ready) clearTimeout(this.active.deadline);
    const prefs=this.getPrefs() || {};
    const dndFullscreen=prefs.dndFullscreen!==false;
    const ledges=this.active.controller.ledges();
    const fullscreen=Boolean(dndFullscreen && this.active.controller.fullscreen?.());
    const probeScale=this.active.controller.scale?.();
    this.report({running:ready,display,scale,ledgeCount:count,hidden,shortcut,fps});
    return {
      ledges,
      fullscreen,
      muted:Boolean(prefs.muted),
      dndFullscreen,
      ...(Number.isFinite(probeScale) && probeScale>0 ? {scale:probeScale} : {}),
    };
  }
  async close() { this.closed=true; await this.set(modes[0]); }
}
