import { Spring, FixedClock, clamp, smooth } from './springs.js';

export const POSES = {
  idle:'歇一会儿', idle_relaxed:'放松', happy:'开心', petting:'摸摸头', annoyed:'鼓脸',
  coaxed:'哄好了', shy:'害羞', surprised:'惊讶', working:'工作', thinking:'思考',
  error_sweat:'出错冒汗', sleepy_yawn:'打哈欠', sleeping:'睡觉', walk_a:'迈左脚',
  walk_b:'迈右脚', sit_ledge:'坐在窗沿', drag:'被拎起', dizzy:'晕乎乎',
  curious_peek:'好奇探头', feed_open:'张嘴', eating:'咀嚼', spit_proud:'得意吐回',
  edge_left_peek:'贴边偷瞄', quota_sad:'额度不足',
};
// Transition poses are real poses, but kept non-enumerable so the
// legacy "24 original poses" contract of Object.keys(POSES) stays intact.
Object.defineProperties(POSES, {
  sleep_enter:{value:'准备睡觉', enumerable:false},
  sleep_wake:{value:'慢慢醒来', enumerable:false},
  work_enter:{value:'准备干活', enumerable:false},
  work_exit:{value:'收尾休息', enumerable:false},
  sit_enter:{value:'坐上窗沿', enumerable:false},
  sit_exit:{value:'起身落地', enumerable:false},
});

const emergencyPoses = new Set(['drag','feed_open','eating','spit_proud','dizzy']);
const sleepPoses = new Set(['sleeping','sleep_enter','sleep_wake','sleepy_yawn']);
const transitionTargets = {work_enter:'working', work_exit:'idle', sit_enter:'sit_ledge', sit_exit:'idle'};

const nextBlink = () => 2.2 + Math.random()*4;
class Blink {
  wait = nextBlink();
  elapsed = 0;
  second = false;
  step(dt) {
    if ((this.wait -= dt) > 0) return 0;
    const t = this.elapsed += dt;
    if (t < .205) return smooth(0, .046, t) * (1-smooth(.081, .205, t));
    this.elapsed = 0;
    this.second = !this.second && Math.random() < .16;
    this.wait = this.second ? .105 : nextBlink();
    return 0;
  }
}

const makeSprings = () => ({
  lookX:new Spring(4.6), lookY:new Spring(4.6), head:new Spring(3.3),
  shoulder:new Spring(2.6), torso:new Spring(2.05), posZ:new Spring(1.7, .04),
  hairL:new Spring(1.8, 18, .59), hairR:new Spring(1.95, 18, .61),
  earL:new Spring(3.4, .24, .62), earR:new Spring(3.6, .24, .64),
  ahoge:new Spring(2.5, .3, .49), tail:new Spring(1.35, .32, .64),
  skirt:new Spring(2.4, 10, .68), bodySquash:new Spring(2.4, .22, .4),
  lean:new Spring(2, .07, .8), blush:new Spring(1.25), lift:new Spring(2.7),
});

// The MCP video stage and the interactive rig use the same hit-zone rotation.
export class TapPicker {
  taps = [];
  tapCursor = Object.create(null);
  lastTapClip = null;
  bodyTaps = [];
  tapClip(name) {
    return ({shy:'petting', coaxed:'petting', petting:'petting',
      surprised:'curious_peek', curious_peek:'curious_peek',
      thinking:'working', working:'working'})[name] || name;
  }
  // Per-zone rotation that prefers not to replay the previous tap's real clip;
  // poses that share a clip (coaxed/shy) still alternate in order.
  tapPick(key, pool) {
    const start = this.tapCursor[key] || 0;
    let pick = start % pool.length;
    for (let i = 0; i < pool.length; i++) {
      const idx = (start + i) % pool.length;
      if (this.tapClip(pool[idx][0]) !== this.lastTapClip) { pick = idx; break; }
    }
    this.tapCursor[key] = (pick + 1) % pool.length;
    this.lastTapClip = this.tapClip(pool[pick][0]);
    return pool[pick];
  }
  tapSet(pose, seconds) {
    this.lastTapClip = this.tapClip(pose);
    return [pose, seconds];
  }
  pick({zone, wasSleeping, wasAnnoyed, event}, time) {
    if (event === 'pet') return this.tapSet('petting', 2.4);
    if (wasSleeping)
      return this.tapPick('wake', [['surprised', 1.8], ['dizzy', 2.0], ['curious_peek', 2.1], ['annoyed', 2.6]]);
    if (wasAnnoyed) {
      if (zone === 'head') return this.tapSet('coaxed', 2.4);
      if (zone === 'face') return this.tapSet('annoyed', 4.5);
      return this.tapPick('coaxBody', [['coaxed', 2.2], ['annoyed', 2.2]]);
    }
    if (zone === 'face') {
      this.taps = this.taps.filter(t => time - t < 1.15);
      this.taps.push(time);
      if (this.taps.length >= 3) return this.tapSet('annoyed', 5);
      return this.tapPick('face', [['surprised', 1.5], ['shy', 2.2], ['spit_proud', 2.2], ['happy', 2.0]]);
    }
    if (zone === 'head')
      return this.tapPick('head', [['petting', 2.4], ['happy', 2.2], ['curious_peek', 2.0], ['spit_proud', 2.2]]);
    this.bodyTaps = this.bodyTaps.filter(t => time - t < 1.35);
    this.bodyTaps.push(time);
    if (this.bodyTaps.length >= 4) {
      this.bodyTaps = [];
      return this.tapSet('dizzy', 2.2);
    }
    return this.tapPick('body', [['happy', 2.1], ['spit_proud', 2.3], ['curious_peek', 2.0], ['petting', 2.3], ['working', 2.3]]);
  }
}

export class Behavior {
  clock = new FixedClock();
  springs = makeSprings();
  lids = new Blink();
  state = 'idle';
  t = 0;
  age = 0;
  ttl = Infinity;
  x = 0; y = 0; vx = 0; vy = 0;
  direction = 1;
  dock = 0;
  walking = false;
  flying = false;
  gaze = {x:0, y:0};
  rub = 0;
  lastTap = null;
  shake = 0;
  blink = 0;
  phase = 0;
  revision = 0;
  impactVy = 0;
  pointer = null;
  feeding = false;
  pendingAfterSleep = null;
  pendingTransition = null;
  sleepDuration = 0;
  manualUntil = 0;
  seenEvents = new Set();
  get remaining() { return this.ttl - this.age; }
  // True while the user owns the interaction: pointer/drag/feed/fall or a
  // manual tap reaction. AGY work state must never steal these.
  get userBusy() {
    const fileAction = this.fileEvent && (this.state === 'eating' || this.state === 'spit_proud');
    return Boolean(this.pointer || this.feeding || this.flying || fileAction ||
      (this.manualUntil && this.t < this.manualUntil));
  }
  // AGY can publish an activity change and a matching expression together.
  // The expression may speak, but must not override the motion it announces.
  isWorkAnnouncement(pet, active, ended) {
    if (pet.partition !== 'work') return false;
    if (active) return pet.action === 'working';
    return pet.action === 'happy' && (ended || this.state === 'work_exit');
  }
  constructor(view,manifest=view.manifest) {
    this.setManifest(manifest);
    this.resize(view);
    this.reset();
  }
  setManifest(manifest) {
    this.manifest=manifest?.manifest ?? manifest;
  }
  resize({width, height, floor, scale, videoScale}) {
    const old = this.view;
    this.view = {width, height, floor, scale, videoScale};
    if (old) {
      this.x *= width/old.width;
      this.y = floor + (this.y-old.floor)*scale/old.scale;
    }
  }
  reset() {
    this.x = this.view.width/2;
    this.y = this.view.floor;
    this.direction = 1;
    this.pointer = null;
    this.tapPicker = new TapPicker();
    this.lastTap = null;
    this.shake = this.rub = 0;
    this.impactVy = 0;
    this.sleepDuration = 0;
    this.manualUntil = 0;
    this.walking = this.flying = this.feeding = this.demoSpit = false;
    this.dock = this.vx = this.vy = 0;
    this.enter('idle');
  }
  enter(name, duration = Infinity) {
    if (!Object.hasOwn(POSES,name)) throw new Error('Unknown pose: '+name);
    // Direct entries (including pointer grabs, falls and file hover) supersede
    // any previous destination. Only the transition starter sets a new one.
    this.pendingTransition = this.pendingAfterSleep = null;
    if (name !== this.state || name==='eating' || name==='spit_proud') {
      this.revision++;
      if (!this.manifest?.clips) this.springs.bodySquash.impulse(-.14);
    }
    this.state = name;
    this.fileEvent = null;
    this.age = 0;
    this.ttl = duration;
  }
  // Receipts can arrive in either order (local response / SSE). Remember both
  // identifiers even if a duplicate is the first packet containing both.
  acceptEvent(event) {
    const ids=typeof event==='object' && event
      ? [event.eventId??event.id,event.operationId,event.operation_id] : [event];
    const keys=ids.filter(id=>typeof id==='string' && id.length);
    const duplicate=keys.some(id=>this.seenEvents.has(id));
    for (const id of keys) this.seenEvents.add(id);
    while (this.seenEvents.size>256) this.seenEvents.delete(this.seenEvents.values().next().value);
    return !duplicate;
  }
  // Sleep <-> standing transition orchestration. Returns true when the request
  // was turned into sleep_enter/sleep_wake and must not enter the raw pose.
  sleepTransition(name, duration) {
    const clips = this.manifest?.clips;
    const cur = this.state;
    if (emergencyPoses.has(name)) {
      this.pendingTransition = this.pendingAfterSleep = null;
      return false;
    }
    if (name === 'sleeping' && cur === 'sleep_enter' && this.pendingAfterSleep?.sleep) {
      this.sleepDuration = duration;
      return true;
    }
    if (name === 'sleeping' && cur !== 'sleeping' && cur !== 'sleep_enter' && clips?.sleep_enter) {
      this.sleepDuration = duration;
      this.walking = false;
      this.enter('sleep_enter', clips.sleep_enter.duration || 3.2);
      this.pendingAfterSleep = {sleep:true};
      return true;
    }
    if (clips?.sleep_wake && (cur === 'sleeping' || cur === 'sleep_enter') &&
        !sleepPoses.has(name)) {
      const walkAfter = name === 'walk';
      this.walking = false;
      this.enter('sleep_wake', clips.sleep_wake.duration || 3.2);
      this.pendingAfterSleep = {action:name, duration, walkAfter};
      return true;
    }
    if (clips?.sleep_wake && cur === 'sleep_wake' && this.pendingAfterSleep &&
        !sleepPoses.has(name)) {
      // Already rising: retarget the follow-up, never restart the wake clip.
      this.walking = false;
      this.pendingAfterSleep = {action:name, duration, walkAfter: name === 'walk'};
      return true;
    }
    if (name !== 'sleep_enter' && name !== 'sleep_wake') this.pendingAfterSleep = null;
    return false;
  }
  clipTransition(name, duration) {
    if (this.sleepTransition(name, duration)) return true;
    if (emergencyPoses.has(name)) return false;
    const cur = this.state, clips = this.manifest?.clips;
    const resting = name === 'idle' || name === 'idle_relaxed';
    const stand = resting || name === 'walk';
    const exiting = cur === 'work_exit' || cur === 'sit_exit';
    if (this.pendingTransition && (name === this.pendingTransition.action ||
        (exiting && (stand || name === 'working')))) {
      this.pendingTransition = {action:name, duration};
      return true;
    }

    let via;
    if (name === 'working' && (cur === 'idle' || cur === 'idle_relaxed')) via = 'work_enter';
    else if (stand && (cur === 'working' || cur === 'thinking')) via = 'work_exit';
    else if (name === 'sit_ledge' && cur !== 'sit_ledge' && cur !== 'sit_enter') via = 'sit_enter';
    else if (cur === 'sit_ledge' && (stand || name === 'working')) via = 'sit_exit';
    if (!via || !clips?.[via]) return false;
    this.walking = false;
    this.enter(via, clips[via].duration || .7);
    this.pendingTransition = {action:name, duration};
    return true;
  }
  play(name, duration, event) {
    if (typeof duration==='object' || typeof duration==='string') {
      event=duration;
      duration=undefined;
    }
    if (event && !this.acceptEvent(event)) return false;
    if (name==='walk') return this.walk();
    this.demoSpit=false;
    this.impactVy = 0;
    this.walking = this.flying = this.feeding = false;
    this.dock = 0;
    this.vx = this.vy = 0;
    this.y = this.view.floor;
    const margin = Math.min(this.view.width/2, 205*this.view.scale);
    this.x = clamp(this.x, margin, this.view.width-margin);
    if (name === 'edge_left_peek') { this.pendingAfterSleep = null; return this.peek(-1); }
    if (name === 'sit_ledge') this.x = this.view.width/2;
    if (name==='eating' || name==='spit_proud')
      duration=this.manifest?.clips?.[name]?.duration || duration || (name==='eating'?1.65:2.1);
    if (!this.clipTransition(name, duration)) this.enter(name, duration);
    this.fileEvent=event;
    return true;
  }
  walk() {
    if (this.clipTransition('walk')) return;
    this.play('walk_a');
    this.walking = true;
    this.phase = 0;
  }
  peek(side) {
    this.walking = this.flying = this.feeding = false;
    this.dock = side;
    this.x = side < 0 ? 0 : this.view.width;
    this.y = this.view.floor;
    this.enter('edge_left_peek');
  }
  feed(demo = false) {
    this.filePointer=null;
    this.play('curious_peek');
    this.feeding = true;
    this.demo = demo;
    this.manualUntil = Math.max(this.manualUntil, this.t + 2.5);
  }
  fileMove(x, y, face, name) {
    if (!this.feeding || this.demo) this.feed();
    this.filePointer={x,y,name};
    const close = Math.hypot(x-face.mouth.x, y-face.mouth.y) < Math.max(48, face.gap*2.6);
    const pose = close ? 'feed_open' : 'curious_peek';
    if (this.state !== pose) this.enter(pose);
  }
  drop(demo=false,event) {
    if (typeof demo!=='boolean') { event=demo; demo=false; }
    if (!this.acceptEvent(event) || (!event && !demo && this.state==='eating')) return false;
    this.play('eating', this.manifest?.clips?.eating?.duration || 1.65);
    this.fileEvent=event;
    this.demoSpit=demo;
    return true;
  }
  spit(event) {
    if (!this.acceptEvent(event)) return false;
    this.play('spit_proud', this.manifest?.clips?.spit_proud?.duration || 2.1);
    this.fileEvent=event;
    this.springs.ahoge.impulse(3);
    return true;
  }
  down(x, y, time, face) {
    const g = Math.max(8, face?.gap || 30);
    const head = !!face && Math.abs(x - face.x) < g * 1.95 && y < face.y - g * 0.45 &&
      y >= (face.top ?? face.y - g * 2.5) - g * 0.4;
    const cheek = !head && !!face && Math.hypot((x - face.x) * .82, y - face.y) < g * 1.05;
    const zone = head ? 'head' : cheek ? 'face' : 'body';
    this.pointer = {x, y, time, sx:x, sy:y, ox:this.x-x, oy:this.y-y,
      face:zone === 'face' || zone === 'head', zone,
      wasSleeping: sleepPoses.has(this.state),
      wasAnnoyed: this.state === 'annoyed', dragging:false};
    // Keep the current pixels until up/move decides between a tap and a grab.
    this.pendingTransition = null;
    this.shake = 0;
    this.impactVy = 0;
    this.flying = this.walking = false;
    this.vx = this.vy = 0;
  }
  move(x, y, time, face) {
    const {scale, width, height} = this.view;
    const p = this.pointer;
    const g = Math.max(8, face.gap);
    this.gaze.x = clamp((x-face.x)/(g*3), -1, 1);
    this.gaze.y = clamp((y-face.y)/(g*3), -1, 1);
    if (p) {
      if (!p.dragging && Math.hypot(x-p.sx,y-p.sy) > 6) {
        p.dragging = true;
        if (this.dock) p.ox = face.x-x;
        this.dock = 0;
        this.enter('drag');
      }
      if (p.dragging) {
        const dt = clamp(time-p.time, 1/240, .1);
        const vx = clamp((x-p.x)/dt, -2400, 2400);
        const vy = clamp((y-p.y)/dt, -2400, 2400);
        if (vx*this.vx < 0 && Math.abs(vx-this.vx) > 680) this.shake++;
        this.vx += (vx-this.vx)*.48;
        this.vy += (vy-this.vy)*.48;
        this.x = clamp(x+p.ox, 0, width);
        this.y = clamp(y+p.oy, 230*scale, height+120*scale);
        if (this.shake >= 3 && this.state !== 'dizzy') this.enter('dizzy');
      }
      Object.assign(p, {x, y, time});
      return;
    }
    const crown = Math.abs(x-face.x) < 1.95*g && y < face.y-.52*g && y >= face.top-.35*g;
    if (crown && this.last && time-this.last.time < .18 && !this.flying && !this.feeding) {
      const dx = x-this.last.x, dy = y-this.last.y;
      if (Math.abs(dx) > Math.abs(dy)*1.3) this.rub += Math.min(.46, Math.abs(dx)/g);
      if (this.rub > (this.state==='annoyed' ? .62 : 1.32)) {
        const forgive = ['annoyed','coaxed'].includes(this.state);
        this.play(forgive ? 'coaxed' : 'petting', 1.85);
        this.rub = .64;
      }
    }
    this.last = {x, y, time};
  }
  up(time) {
    const p = this.pointer;
    this.pointer = null;
    if (!p) return;
    if (!p.dragging) {
      const [pose, seconds] = this.tapPicker.pick(p, time);
      if (p.zone === 'head' && !p.wasSleeping && !p.wasAnnoyed) this.springs.ahoge.impulse(1.8);
      this.play(pose, seconds);
      const extra = this.pendingTransition || this.state === 'sleep_wake' ? this.ttl : 0;
      this.manualUntil = Math.max(this.manualUntil, this.t + seconds + extra);
      // Report the destination, not a transient sleep_wake or work_enter clip.
      this.lastTap = {zone: p.zone, pose, wasSleeping: p.wasSleeping, wasAnnoyed: p.wasAnnoyed, time};
      return;
    }
    const decay = Math.exp(-Math.max(0, time-p.time)*16);
    this.vx *= decay; this.vy *= decay;
    this.manualUntil = Math.max(this.manualUntil, this.t + 1.5);
    // The held drawing is anchored at its grip. Re-anchor at the real feet so
    // switching back to a feet-anchored clip cannot teleport the body.
    const grip = this.manifest?.clips?.drag?.grip;
    if (grip && this.manifest?.canvas?.feetY != null) {
      const vs = this.view.videoScale ?? this.view.scale;
      this.x = clamp(p.x, 0, this.view.width);
      this.y = p.y + (this.manifest.canvas.feetY - grip[1]) * vs;
    }
    if (this.shake >= 3) this.enter('dizzy', 3.2);
    else if (Math.abs(this.vx) < 330 && Math.min(this.x, this.view.width-this.x) < 65*this.view.scale)
      return this.peek(this.x < this.view.width/2 ? -1 : 1);
    // Keep flailing in the air instead of snapping to attention mid-fall.
    else this.enter('drag');
    this.flying = true;
  }
  motion(dt) {
    const {width, floor, scale} = this.view;
    const margin = Math.min(width*.48, 188*scale);
    if (this.walking) {
      this.phase += dt*7.5;
      const walk=this.manifest?.clips?.walk;
      const fps=walk?.fps||24;
      const cycle=(walk?.cycleFrames||walk?.frames)/fps;
      const speed=walk?.stridePx>0 && cycle>0
        ? walk.stridePx/cycle*(this.view.videoScale??scale) : 109*scale;
      this.x += this.direction*dt*speed;
      if (this.x < margin || this.x > width-margin) {
        this.direction = this.x < margin ? 1 : -1;
        this.x = clamp(this.x, margin, width-margin);
      }
      this.state = Math.sin(this.phase) >= 0 ? 'walk_a' : 'walk_b';
    }
    if (!this.flying) return;
    this.vx *= Math.exp(-dt*2.1);
    this.vy = this.vy*Math.exp(-dt*.85) + 1980*scale*dt;
    this.x += this.vx*dt;
    this.y += this.vy*dt;
    if (this.x < margin || this.x > width-margin) {
      const sign = this.x < margin ? 1 : -1;
      this.x = clamp(this.x, margin, width-margin);
      if (this.vx*sign < 0) {
        this.vx *= -.57;
        this.springs.bodySquash.impulse(.38);
      }
    }
    if (this.y < scale*355 && this.vy < 0) this.vy *= -.48;
    if (this.y >= floor && this.vy > 0) {
      this.y = floor;
      this.impactVy = Math.max(this.impactVy, this.vy);
      this.springs.bodySquash.impulse(-clamp(this.vy/520, .22, 1.35));
      this.vy *= -.31;
      if (Math.abs(this.vy) < 72) {
        this.vx = this.vy = 0;
        this.flying = false;
        if (this.state !== 'dizzy') {
          if (this.impactVy > 1100*scale) this.enter('dizzy', 1.85);
          else this.enter('idle');
        }
        this.impactVy = 0;
      }
    }
  }
  tick(dt) {
    const t = this.t += dt;
    this.age += dt;
    if (this.pendingTransition && this.remaining <= 1e-9) {
      const {action, duration} = this.pendingTransition;
      this.pendingTransition = null;
      this.play(action, duration);
    } else if (this.pendingAfterSleep && this.remaining <= 1e-9) {
      const next = this.pendingAfterSleep;
      this.pendingAfterSleep = null;
      if (next.sleep) this.enter('sleeping', this.sleepDuration);
      else if (next.walkAfter) this.walk();
      else this.play(next.action, next.duration);
    }
    if (this.feeding && this.demo) {
      if (this.state === 'curious_peek' && this.age > .75) this.enter('feed_open');
      if (this.state === 'feed_open' && this.age > .82) this.drop(true);
    }
    if (this.age >= this.ttl && !this.flying) {
      if (this.state === 'eating' && this.demoSpit) this.spit({demo:true});
      else this.play('idle');
    }
    this.motion(dt);
    this.rub = Math.max(0, this.rub-dt*1.12);
    const s = this.springs;
    if (this.manifest?.clips) {
      // Video clips drive their own secondary motion; skip the 16 legacy v1 mesh springs.
      s.bodySquash.step(0);
      return;
    }
    this.blink = this.lids.step(dt);
    const st = this.state;
    const happy = ['petting','coaxed','happy','spit_proud'].includes(st);
    const sleep = st === 'sleeping';
    const walk = this.walking ? this.direction : 0;
    const lift = s.lift.step(this.pointer?.dragging || (st === 'drag' && !this.flying) ? 1 : 0);
    const speed = clamp(this.vx/950, -1, 1);
    const wind = -speed*13 - walk*(4+Math.sin(this.phase)*2);
    s.lookX.step(sleep ? 0 : this.gaze.x + (st === 'thinking' ? .45 : 0));
    s.lookY.step(sleep ? .2 : this.gaze.y + (st === 'working' ? .45 : 0));
    s.head.step(s.lookX.x*.91 + (st === 'shy' ? -.4 : 0));
    s.shoulder.step(s.head.x);
    s.torso.step(s.shoulder.x);
    s.posZ.step(.005*Math.sin(t*1.73) + (happy || st==='feed_open' ? .022 : 0));
    s.blush.step(happy || st === 'shy' || st === 'eating' ? 1 : this.rub*.45);
    s.hairL.step(wind + Math.sin(t*1.37)*2.1 - lift*5);
    s.hairR.step(wind + Math.sin(t*1.61+.58)*2.5 + lift*5);
    const twitch = Math.pow(Math.max(0, Math.sin(t*1.13+.2)), 62);
    const droop = st === 'petting' || sleep ? .165 : 0;
    s.earL.step(-droop + .14*twitch + Math.sin(2.17*t)*.024);
    s.earR.step(droop - .11*twitch + Math.cos(1.97*t)*.029);
    s.ahoge.step(.082*Math.sin(t*2.41) + speed*.19 + .045*walk);
    s.tail.step(.085*Math.sin(t*1.19)+walk*.065*Math.sin(this.phase)+speed*.14);
    s.skirt.step(wind*.53 + Math.cos(t*1.51)*1.35);
    s.lean.step(walk*.024 + speed*.055 + Math.sin(t*1.03)*.006 + s.torso.x*.009);
    const idleSquash = this.manifest?.clips ? 0 : -.012*Math.cos(2*this.phase)*Math.abs(walk)+.024*lift;
    s.bodySquash.step(idleSquash);
  }
  clipFor(state) {
    if (this.walking || state === 'walk_a' || state === 'walk_b') return 'walk';
    const clips = this.manifest?.clips;
    if (Object.hasOwn(transitionTargets, state)) {
      const target = transitionTargets[state];
      return clips?.[state] ? state : clips?.[target] ? target : 'idle';
    }
    if (state === 'sleep_enter') {
      if (clips?.sleep_enter) return 'sleep_enter';
      return clips?.sleepy_yawn ? 'sleepy_yawn' : 'sleeping';
    }
    if (state === 'sleep_wake') {
      return clips?.sleep_wake ? 'sleep_wake' : 'idle';
    }
    return state;
  }
  update(dt) {
    this.clock.advance(dt, step => this.tick(step));
    const {t, state, x, y, dock, phase, view} = this;
    const p = {};
    for (const [name, spring] of Object.entries(this.springs)) p[name] = spring.x;
    const gait = this.walking ? Math.sin(phase) : 0;
    const chewing = state === 'eating' ? Math.sin(t*17) : 0;
    const dizzy = state === 'dizzy' ? .093*Math.sin(t*7) : 0;
    const breath = Math.sin(t*1.73) + .36*Math.sin(t*2.03+.4);
    return Object.assign(p, {
      t, pose:state, revision:this.revision, x, dock, scale:view.scale, age:this.age,
      y, clip:this.clipFor(state),
      fileEvent:this.fileEvent, filePointer:this.feeding?this.filePointer:null, captured:!!this.pointer,
      grip:this.pointer?.dragging ? {x:this.pointer.x,y:this.pointer.y} : undefined,
      seatY:this.base && !this.base.id.startsWith('floor/') ? this.base.top : undefined,
      mirror:dock > 0 || (this.walking && this.direction < 0),
      blink:this.blink, gait, breath:breath*(state==='sleeping'? 3.6:2.35),
      roll:p.head*.047 + dizzy + .011*Math.sin(t*1.31) + chewing*.01,
      kick:14*p.lift*Math.sin(t*10) + 8*gait, tailPhase:2.29*t+.43*Math.sin(1.07*t),
      sparkle:.42+.38*Math.sin(3.67*t), shadow:!this.flying && !this.pointer?.dragging && !dock,
    });
  }
}
