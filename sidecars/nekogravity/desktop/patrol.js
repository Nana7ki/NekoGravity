import { Behavior } from '../renderer/behavior.js';
import { clamp } from '../renderer/springs.js';

export function geometry(displays,primaryId,scale=1) {
  const left=Math.min(...displays.map(d=>d.workArea.x));
  const top=Math.min(...displays.map(d=>d.workArea.y));
  const screens=displays.map(({id,workArea:b})=>({id:String(id),primary:id===primaryId,
    left:b.x-left,top:b.y-top,right:b.x+b.width-left,bottom:b.y+b.height-top}));
  const width=Math.max(...screens.map(d=>d.right)),height=Math.max(...screens.map(d=>d.bottom));
  return {bounds:{x:left,y:top,width,height},screens,scale};
}
export function nearest(screens,x,y) {
  const dist=d=>(clamp(x,d.left,d.right)-x)**2+(clamp(y,d.top,d.bottom)-y)**2;
  return screens.reduce((a,b)=>dist(a)<=dist(b)?a:b);
}
export function usableEdges(frame,ledges) {
  const out=[];
  for (const d of frame.screens) for (const e of ledges) {
    const top=e.top-frame.bounds.y;
    const left=Math.max(d.left,e.left-frame.bounds.x),right=Math.min(d.right,e.right-frame.bounds.x);
    if (top<d.top+185*frame.scale || top>d.bottom-42*frame.scale || right-left<120*frame.scale) continue;
    out.push({left,right,top,id:d.id+'/'+e.id,screen:d.id});
  }
  return out;
}
const floor=d=>({id:'floor/'+d.id,left:d.left,right:d.right,top:d.bottom,screen:d.id});
// Rig anchors the actual seat at e.top. Keep a small virtual drop for physics.
const seat=(a,e)=>a.state==='sit_ledge' && !e.id.startsWith('floor/') ? e.top+80*a.view.scale : e.top;

export const ACTIVITY_PROFILES = {
  quiet: {
    idleMin:45, idleMax:90, walks:1, walkMin:4, walkMax:7, sleepMin:20, sleepMax:30,
    beats:['walk','idle','idle_relaxed','sleeping','idle','idle_relaxed','sleeping','idle'],
  },
  balanced: {
    idleMin:18, idleMax:35, walks:2, walkMin:5, walkMax:8, sleepMin:18, sleepMax:26,
    beats:['walk','curious_peek','walk','idle_relaxed','idle','sleeping','idle_relaxed','curious_peek'],
  },
  lively: {
    idleMin:7, idleMax:14, walks:3, walkMin:6, walkMax:11, sleepMin:18, sleepMax:26,
    beats:['walk','curious_peek','walk','idle_relaxed','walk','sleepy_yawn','sleeping','curious_peek'],
  },
};

export class Patrol extends Behavior {
  constructor(frame,manifest,height=320) {
    const d=frame.screens.find(s=>s.primary) || frame.screens[0];
    super({width:frame.bounds.width,height:frame.bounds.height,floor:d.bottom,scale:1},manifest);
    this.frame=frame;
    this.setHeight(height);
    this.x=d.left+(d.right-d.left)*.77;
    this.base=floor(d);
    this.edges=[];
    this.activity='balanced';
    this.autoLedge=false;
    this.ledgeStayUntil=0;
    this.agyWorking=false;
    this.manualPose=null;
    this.manualHoldUntil=0;
    this.next=this.idleDelay();
    this.turn=0;
  }
  get manualHolding() { return Boolean(this.manualHoldUntil && this.t < this.manualHoldUntil); }
  get userBusy() { return super.userBusy || this.manualHolding; }
  holdAction(name, seconds = 60) {
    if (name === 'auto' || !name) {
      this.manualPose = null;
      this.manualHoldUntil = 0;
      this.manualUntil = 0;
      if (this.agyWorking) this.play('working', Infinity);
      else {
        this.play('idle');
        this.next = this.t + this.idleDelay();
      }
      return true;
    }
    const hold = Math.max(4, Math.min(Number(seconds) || 60, 600));
    this.manualPose = name;
    this.manualHoldUntil = this.t + hold;
    this.target = null;
    if (name === 'walk') {
      this.walk();
      this.next = this.t + hold;
      return true;
    }
    this.play(name, hold);
    this.next = this.t + hold;
    return true;
  }
  resetHome() {
    const d = this.frame.screens.find(s => s.primary) || this.frame.screens[0];
    this.manualPose = null;
    this.manualHoldUntil = 0;
    this.manualUntil = 0;
    this.jump = null;
    this.target = null;
    this.pointer = null;
    this.flying = false;
    this.feeding = false;
    this.dock = 0;
    this.vx = this.vy = 0;
    this.base = floor(d);
    this.x = d.left + (d.right - d.left) * .77;
    this.y = d.bottom;
    this.direction = 1;
    this.walking = false;
    this.enter(this.agyWorking ? 'working' : 'idle', Infinity);
    this.next = this.t + this.idleDelay();
  }
  get profile() { return ACTIVITY_PROFILES[this.activity] || ACTIVITY_PROFILES.balanced; }
  idleDelay() {
    const p=this.profile;
    return p.idleMin + Math.random()*(p.idleMax-p.idleMin);
  }
  setActivity(level) {
    const next=Object.hasOwn(ACTIVITY_PROFILES,level) ? level : 'balanced';
    if (next===this.activity) return false;
    this.activity=next;
    if (this.state==='idle' && !this.walking) this.next=this.t+this.idleDelay();
    return true;
  }
  setAutoLedge(enabled) {
    this.autoLedge=Boolean(enabled);
    return this.autoLedge;
  }
  setAgyWorking(active) {
    this.agyWorking=Boolean(active);
    this.workSyncPending=Boolean(this.userBusy || this.paused || this.jump);
    if (this.workSyncPending) return;
    const pending=this.pendingTransition?.action ?? this.pendingAfterSleep?.action;
    if (this.agyWorking) {
      if (this.state==='working' || this.state==='work_enter' || pending==='working') return;
      // play() retargets an in-flight wake/stand without replaying the clip.
      this.play('working',Infinity);
    } else if (this.state==='working' || this.state==='work_enter' || pending==='working') {
      this.play('idle');
    }
  }
  setManifest(manifest) {
    super.setManifest(manifest);
    if (this.frame) this.setHeight(this.height);
  }
  setHeight(height) {
    this.height=clamp(Number(height)||320,200,520);
    // One conversion from logical height to the physical work-area coordinates.
    // Use one standing silhouette for ALL clips, including crouch and drag.
    const size=this.height*this.frame.scale;
    const reference=this.manifest?.clips?.idle?.bodyBox?.[3] || this.manifest?.canvas?.refHeight || 640;
    this.view.scale=size/640;
    this.view.videoScale=size/reference;
    if (this.target) {
      const d=this.target.d,m=this.margin(d);
      this.target.x=clamp(this.target.x,d.left+m,d.right-m);
    }
  }
  margin(edge) {
    const box=this.manifest?.clips?.walk?.bodyBox,cx=this.manifest?.canvas?.cx;
    const radius=box ? Math.max(cx-box[0],box[0]+box[2]-cx)*this.view.videoScale : 160*this.view.scale;
    return Math.min((edge.right-edge.left)/2,radius);
  }
  get display() { return nearest(this.frame.screens,this.x,this.y-1); }
  platforms(rows) {
    this.edges=usableEdges(this.frame,rows);
    if (!this.base || this.pointer || this.flying || this.jump || this.dock || this.base.id.startsWith('floor/')) return;
    const e=this.edges.find(e=>e.id===this.base.id && this.x>=e.left && this.x<=e.right);
    if (!e) this.fall();
    else this.base=e;
  }
  fall() {
    this.jump=this.base=null;
    this.walking=false;
    this.flying=true;
    this.vy=0;
    this.impactVy=0;
    this.enter('drag');
  }
  play(name,duration,event) {
    if (!this.frame) return super.play(name,duration,event);
    if (typeof duration==='object' || typeof duration==='string') {
      event=duration;
      duration=undefined;
    }
    if (event && !this.acceptEvent(event)) return false;
    if (name==='walk') { this.walk(); return true; }
    if (this.dock) {
      const d=this.docked,margin=188*this.view.scale;
      this.x=clamp(this.x,d.left+margin,d.right-margin);
    }
    this.walking=this.feeding=false;
    this.dock=0;
    if (name==='edge_left_peek') { this.peek(-1); return true; }
    if (name==='eating' || name==='spit_proud')
      duration=this.manifest?.clips[name]?.duration || duration || (name==='eating'?1.65:2.1);
    if (this.clipTransition(name, duration)) {
      this.fileEvent=event;
      return true;
    }
    this.enter(name,duration);
    this.fileEvent=event;
    this.next=this.manualHolding && this.manualPose==='walk' ? this.manualHoldUntil
      : this.t+(name==='idle' ? this.idleDelay() : Math.max(4.5, Number.isFinite(duration) ? duration : 5));
    return true;
  }
  peek(side) {
    const d=this.display;
    this.jump=null;
    this.base=floor(d);
    super.peek(side);
    this.x=side<0?d.left:d.right;
    this.y=d.bottom;
    this.docked=d;
  }
  down(...args) {
    this.jump=null;
    this.target=null;
    this.manualPose=null;
    this.manualHoldUntil=0;
    super.down(...args);
  }
  up(time) {
    const dragged=this.pointer?.dragging;
    const d=this.display;
    super.up(time);
    const s=this.view.scale, vs=this.view.videoScale ?? s;
    if (dragged && this.shake<3 && Math.abs(this.vx)<480 && Math.abs(this.vy)<600) {
      const seatY=this.manifest?.clips?.sit_ledge?.seat?.[1];
      const feetY=this.manifest?.canvas?.feetY;
      const hip=this.y-(Number.isFinite(feetY-seatY) ? feetY-seatY : 266)*vs;
      let best=null,bestD=Infinity;
      for (const e of this.edges) {
        if (this.x < e.left+70*s || this.x > e.right-70*s) continue;
        const dist=Math.min(Math.abs(this.y-e.top),Math.abs(hip-e.top));
        if (dist > 72*s || dist >= bestD) continue;
        bestD=dist; best=e;
      }
      if (best) {
        this.flying=false;
        this.vx=this.vy=0;
        this.base=best;
        this.x=clamp(this.x,best.left+90*s,best.right-90*s);
        this.y=best.top;
        this.springs.bodySquash.impulse(-0.65);
        this.play('sit_ledge',Infinity);
        return;
      }
    }
    if (dragged && !this.dock && this.shake<3 && Math.abs(this.vx)<330 &&
        Math.min(this.x-d.left,d.right-this.x)<65*this.view.scale)
      this.peek(this.x<(d.left+d.right)/2?-1:1);
    if (this.flying) this.base=null;
    if (!dragged && !this.base) this.fall();
  }
  hop(edge,x) {
    this.walking=this.flying=false;
    this.dock=0;
    const s=this.view.scale;
    this.jump={edge,x:this.x,y:this.y,to:clamp(x,edge.left+140*s,edge.right-140*s),start:this.t,
      duration:clamp(.55+Math.abs(this.y-edge.top)/(2200*s),.55,1.35)};
    this.enter('surprised');
  }
  visit(point) {
    const x=point?point.x-this.frame.bounds.x:this.display.left+90*this.frame.scale;
    const d=point?nearest(this.frame.screens,x,point.y-this.frame.bounds.y):this.display;
    const margin=this.margin(d);
    this.target={x:clamp(x,d.left+margin,d.right-margin),d};
    this.play('curious_peek',.8);
  }
  decide() {
    if (this.target) {
      const {x,d}=this.target;
      if (this.base?.id!==floor(d).id) this.hop(floor(d),clamp(this.x,d.left,d.right));
      else { this.walk(); this.direction=Math.sign(x-this.x)||1; }
      return;
    }
    const turn=this.turn++%8;
    if (this.base && !this.base.id.startsWith('floor/')) {
      if (this.autoLedge && this.ledgeStayUntil > 0 && this.t >= this.ledgeStayUntil) {
        this.ledgeStayUntil=0;
        const d=this.display;
        this.hop(floor(d),clamp(this.x,d.left+140*this.view.scale,d.right-140*this.view.scale));
        return;
      }
      this.play('sit_ledge',Infinity);
      return;
    }
    if (this.autoLedge && (turn===2 || turn===6)) {
      const s=this.view.scale, d=this.display;
      const candidates=this.edges.filter(e=>e.screen===d.id && e.right-e.left>=280*s);
      if (candidates.length) {
        const picked=candidates[Math.floor(Math.random()*candidates.length)];
        const span=Math.max(0,(picked.right-picked.left)-280*s);
        const targetX=picked.left+140*s+Math.random()*span;
        this.ledgeStayUntil=this.t+18+Math.random()*14;
        this.hop(picked,targetX);
        return;
      }
    }
    const p=this.profile;
    if (p.beats[turn]==='walk') {
      this.walk();
      this.next=this.t+p.walkMin+Math.random()*(p.walkMax-p.walkMin);
    } else {
      const name=p.beats[turn];
      if (name==='idle') this.play('idle');
      else if (name==='sleeping') this.play(name,p.sleepMin+Math.random()*(p.sleepMax-p.sleepMin));
      else if (name==='sleepy_yawn') this.play(name,4.5);
      else this.play(name,4.5+Math.random()*2.5);
    }
  }
  motion(dt) {
    if (this.pointer || this.dock) return;
    const s=this.view.scale;
    if (this.jump) {
      const j=this.jump,k=clamp((this.t-j.start)/j.duration);
      this.x=j.x+(j.to-j.x)*k;
      this.y=j.y+(j.edge.top-j.y)*k-4*k*(1-k)*(180*s+Math.abs(j.y-j.edge.top)*.22);
      if (k>=1) {
        this.jump=null;
        this.base=j.edge;
        if (j.edge.id.startsWith('floor/')) {
          if (this.target) this.play('curious_peek',.3);
          else this.play('idle');
        } else this.play('sit_ledge',Infinity);
      }
      return;
    }
    if (this.flying) {
      const d=this.display, old=this.y;
      this.view.floor=d.bottom;
      const land=this.edges.find(e=>this.vy>=0 && e.top>=old && e.top<=old+this.vy*dt+2 &&
        this.x>e.left+90*s && this.x<e.right-90*s);
      if (land) {
        const vy=this.vy;
        this.flying=false;
        this.vx=this.vy=0;
        this.y=land.top;
        this.base=land;
        if (this.shake<3) this.springs.bodySquash.impulse(-clamp(vy/420,.35,1.4));
        this.play('sit_ledge',Infinity);
      } else {
        super.motion(dt);
        if ((this.x<d.left+188*s && this.vx<0) || (this.x>d.right-188*s && this.vx>0)) {
          this.vx*=-.57;
          this.springs.bodySquash.impulse(.38);
        }
        this.x=clamp(this.x,d.left+188*s,d.right-188*s);
        this.y=Math.max(this.y,d.top+220*s);
        if (!this.flying) this.base=floor(d);
      }
      return;
    }
    const e=this.base;
    if (!e) return this.fall();
    this.view.floor=e.top;
    this.y+=(seat(this,e)-this.y)*Math.min(1,dt*24);
    if (this.feeding || this.paused) return;
    if (this.manualHoldUntil && this.t >= this.manualHoldUntil) {
      this.manualPose = null;
      this.manualHoldUntil = 0;
    }
    if (this.workSyncPending && !this.userBusy) this.setAgyWorking(this.agyWorking);
    if (this.agyWorking && !this.userBusy && this.state === 'idle') {
      this.play('working',Infinity);
      return;
    }
    if (this.walking) {
      const walk=this.manifest?.clips.walk;
      const fps=walk?.fps||24;
      const cycle=(walk?.cycleFrames||walk?.frames)/fps;
      const measured=cycle>0 && walk?.stridePx>0;
      const speed=measured ? walk.stridePx/cycle*(this.view.videoScale ?? this.view.scale) : s*(this.target?900:205);
      this.phase+=dt*(measured ? 2*Math.PI/cycle : 7.5);
      this.x+=this.direction*dt*speed;
      const margin=this.margin(e);
      if (this.x<e.left+margin || this.x>e.right-margin) {
        this.direction=this.x<e.left+margin?1:-1;
        this.x=clamp(this.x,e.left+margin,e.right-margin);
      }
      // Behavior.update maps the legacy pose to clip='walk'. Never enter a
      // second pose (or issue a new request) midway through a video stride.
      if (!walk) this.state=Math.sin(this.phase)>=0?'walk_a':'walk_b';
      if (this.target && Math.abs(this.x-this.target.x)<=Math.max(dt*speed,1)) {
        this.x=this.target.x;
        this.target=null;
        this.play('curious_peek',3);
      } else if (!this.target && this.t>=this.next) this.play('idle');
    } else if (this.state==='idle' && !this.userBusy && (this.target || this.t>=this.next)) {
      this.decide();
    } else if (this.state==='sit_ledge' && this.autoLedge && !this.userBusy && this.ledgeStayUntil>0 && this.t>=this.ledgeStayUntil) {
      this.decide();
    }
  }
  update(dt) {
    const p=super.update(dt);
    if (this.dock) {
      p.dockX=this.x;
      p.dockY=this.docked.bottom;
    }
    return p;
  }
}
