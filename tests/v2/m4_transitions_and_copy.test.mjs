import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Behavior, POSES, TapPicker } from '../../sidecars/nekogravity/renderer/behavior.js';
import { createTapReactor, skipTap } from '../../sidecars/nekogravity/renderer/tap_lines.js';
import { Patrol, geometry } from '../../sidecars/nekogravity/desktop/patrol.js';
import { RigidSurface } from '../../sidecars/nekogravity/renderer/rig.js';
import { VideoRig } from '../../sidecars/nekogravity/renderer/video_rig.js';
import { craftLiveReaction } from '../../lib/soul_chat.mjs';

const transitions = {
  work_enter: ['idle', 'working', '准备干活'],
  work_exit: ['working', 'idle', '收尾休息'],
  sit_enter: ['idle', 'sit_ledge', '坐上窗沿'],
  sit_exit: ['sit_ledge', 'idle', '起身落地'],
};
const view = { width: 1200, height: 800, floor: 800, scale: 1, videoScale: .5 };
const canvas = { width: 640, height: 960, cx: 320, feetY: 900, refHeight: 700 };
const clip = (name, loop) => ({
  file: name + '.webm', fps: loop ? 24 : 30, frames: loop ? 48 : 12,
  duration: loop ? 2 : .4, loop, anchor: 'feet',
});
const loops = Object.fromEntries(['idle', 'working', 'sit_ledge', 'walk', 'drag', 'sleeping']
  .map(name => [name, clip(name, true)]));
const manifest = { version: 1, canvas, clips: {
  ...loops, ...Object.fromEntries(Object.keys(transitions).map(name => [name, clip(name, false)])),
  sleep_enter: clip('sleep_enter', false), sleep_wake: clip('sleep_wake', false),
} };
const face = { x: 600, y: 300, top: 220, gap: 30 };
const patrol = () => new Patrol(geometry([{ id: 1, workArea: { x: 0, y: 0, width: 1200, height: 800 } }], 1), manifest);
function run(actor, seconds) {
  for (let i = 0; i < Math.round(seconds * 60); i++) actor.update(1 / 60);
}
function start(name) {
  const a = new Behavior(view, manifest);
  const [from, to] = transitions[name];
  a.enter(from);
  a.play(to, 9);
  assert.equal(a.state, name);
  return a;
}

test('the 24 public actions exclude transition poses, with readable labels and safe legacy clips', () => {
  assert.equal(Object.keys(POSES).length, 24);
  const old = new Behavior(view, { canvas, clips: loops });
  for (const [name, [from, to, label]] of Object.entries(transitions)) {
    assert.equal(POSES[name], label);
    assert.equal(Object.getOwnPropertyDescriptor(POSES, name).enumerable, false);
    assert.equal(old.clipFor(name), to);
    old.enter(from);
    old.play(to, 7);
    assert.equal(old.state, to);
    assert.equal(old.ttl, 7);
    assert.equal(old.pendingTransition, null);
  }
});

for (const name of Object.keys(transitions)) {
  test(name + ' plays once, then starts the full requested duration', () => {
    const a = start(name);
    const [, to] = transitions[name];
    assert.equal(a.update(0).clip, name);
    assert.equal(a.ttl, .4);
    run(a, .2);
    const age = a.age;
    a.play(to, 8);
    assert.equal(a.age, age);
    assert.equal(a.pendingTransition.action, to);
    run(a, .2);
    assert.equal(a.state, to);
    assert.equal(a.ttl, 8);
    assert.equal(a.pendingTransition, null);
  });

  test(name + ' yields immediately to grabs, taps, file actions, dizziness and reset', () => {
    for (const action of ['drag', 'feed_open', 'eating', 'spit_proud', 'dizzy']) {
      const a = start(name);
      a.play(action);
      assert.equal(a.state, action);
      assert.equal(a.pendingTransition, null);
      assert.equal(a.pendingAfterSleep, null);
      run(a, .6);
      assert.equal(a.state, action);
    }
    const a = start(name);
    a.down(600, 300, 0, face);
    assert.equal(a.pointer.wasSleeping, false);
    a.move(620, 300, .1, face);
    assert.equal(a.state, 'drag');
    assert.equal(a.pendingTransition, null);
    a.reset();
    assert.equal(a.state, 'idle');
    assert.equal(a.pointer, null);
    const b = start(name);
    b.down(600, 260, 1, face);
    b.up(1.1);
    run(b, .6);
    assert.equal(b.state, 'petting');
    assert.equal(b.pendingTransition, null);
    const c = start(name);
    c.reset();
    run(c, .6);
    assert.equal(c.state, 'idle');
    assert.equal(c.pendingTransition, null);
  });
}

test('relaxed idle, missing duration, thinking, and walk retargets share one path', () => {
  const a = new Behavior(view, { ...manifest, clips: { ...manifest.clips, work_enter: {} } });
  a.play('idle_relaxed');
  a.play('working');
  assert.equal(a.state, 'work_enter');
  assert.equal(a.ttl, .7);
  run(a, .7);
  assert.equal(a.state, 'working');
  a.play('idle_relaxed');
  run(a, .2);
  const rev = a.revision;
  a.play('walk');
  assert.equal(a.revision, rev);
  assert.equal(a.state, 'work_exit');
  assert.equal(a.walking, false);
  run(a, .2);
  assert.equal(a.update(0).clip, 'walk');
  assert.ok(a.walking);
  a.play('thinking');
  a.walk();
  assert.equal(a.state, 'work_exit');
  run(a, .4);
  assert.ok(a.walking);
});

test('AGY activity is idempotent, reversible, and yields to taps, manual holds and sleep', () => {
  const a = patrol();
  a.setAgyWorking(true);
  run(a, .2);
  a.setAgyWorking(true);
  assert.equal(a.state, 'work_enter');
  run(a, .2);
  assert.equal(a.state, 'working');
  assert.equal(a.ttl, Infinity);
  a.setAgyWorking(false);
  run(a, .2);
  a.setAgyWorking(false);
  assert.equal(a.state, 'work_exit');
  run(a, .2);
  assert.equal(a.state, 'idle');
  a.setAgyWorking(true);
  a.setAgyWorking(false);
  run(a, .6);
  assert.equal(a.state, 'idle');
  a.holdAction('sit_ledge');
  run(a, .4);
  a.setAgyWorking(true);
  assert.equal(a.state, 'sit_ledge');
  a.holdAction('auto');
  assert.equal(a.state, 'sit_exit');
  a.setAgyWorking(false);
  run(a, .4);
  assert.equal(a.state, 'idle');
  a.down(600, 260, 1, face);
  a.up(1.1);
  a.setAgyWorking(true);
  run(a, 1);
  assert.equal(a.state, 'petting');
  run(a, 2);
  assert.equal(a.state, 'working');
  a.setAgyWorking(false);
  a.play('sleeping');
  run(a, .5);
  a.setAgyWorking(true);
  run(a, .2);
  a.setAgyWorking(false);
  assert.equal(a.state, 'sleep_wake');
  run(a, .2);
  assert.equal(a.state, 'idle');
  a.setAgyWorking(true);
  a.resetHome();
  assert.equal(a.state, 'working');
  assert.equal(a.pendingTransition, null);
});

test('a work announcement speaks without interrupting a rapid stop or a manual walk', () => {
  const a = patrol();
  const done = { partition: 'work', action: 'happy' };
  a.setAgyWorking(true);
  assert.equal(a.isWorkAnnouncement({ ...done, action: 'working' }, true, false), true);
  a.setAgyWorking(false);
  assert.equal(a.state, 'idle');
  assert.equal(a.isWorkAnnouncement(done, false, true), true);
  assert.equal(a.isWorkAnnouncement({ ...done, partition: 'chat' }, false, true), false);
  assert.equal(a.isWorkAnnouncement(done, false, false), false);
  a.setAgyWorking(true);
  run(a, .5);
  a.holdAction('walk', 15);
  assert.equal(a.state, 'work_exit');
  assert.equal(a.isWorkAnnouncement(done, false, false), true);
  run(a, 7);
  assert.equal(a.walking, true);
  assert.equal(a.manualHolding, true);
});

test('deferred AGY updates are applied once the menu closes or a file action ends', () => {
  const a = patrol();
  a.setAgyWorking(true);
  run(a, .5);
  a.paused = true;
  a.setAgyWorking(false);
  assert.equal(a.state, 'working');
  a.paused = false;
  run(a, .1);
  assert.equal(a.state, 'work_exit');
  a.drop({ operationId: 'file-1' });
  a.setAgyWorking(true);
  run(a, 1);
  assert.equal(a.state, 'eating');
  run(a, 1.2);
  assert.equal(a.state, 'working');
  a.setAgyWorking(false);
  run(a, .2);
  a.setAgyWorking(true);
  assert.equal(a.state, 'work_exit');
  assert.equal(a.pendingTransition.action, 'working');
  run(a, .2);
  assert.equal(a.state, 'working');
});

test('manual ledge landing settles, stands to walk or work, and loses support without waiting', () => {
  const a = patrol();
  a.platforms([{ id: 'win', top: 400, left: 200, right: 900 }]);
  a.x = 600;
  a.y = 400;
  a.down(600, 300, 1, face);
  a.move(610, 300, 1.1, face);
  a.up(1.3);
  assert.equal(a.state, 'sit_enter');
  run(a, 2);
  assert.equal(a.state, 'sit_ledge');
  assert.equal(a.base.id, '1/win');
  a.walk();
  assert.equal(a.state, 'sit_exit');
  run(a, .4);
  assert.ok(a.walking);
  a.play('sit_ledge');
  run(a, .4);
  a.setAgyWorking(true);
  assert.equal(a.state, 'sit_exit');
  run(a, .4);
  assert.equal(a.state, 'working');
  a.play('sit_ledge');
  a.platforms([]);
  assert.equal(a.state, 'drag');
  assert.equal(a.pendingTransition, null);
  assert.ok(a.flying);
});

function mockMedia(t, useRaf = false) {
  const doc = new EventTarget(), callbacks = new Map();
  let serial = 0, reads = 0;
  const schedule = fn => { callbacks.set(++serial, fn); return serial; };
  const cancel = id => callbacks.delete(id);
  const ctx = {
    setTransform() {}, clearRect() {}, drawImage() {},
    getImageData(x, y, w, h) {
      reads++;
      const data = new Uint8ClampedArray(w * h * 4);
      data[3] = 255;
      return { data };
    },
  };
  const makeCanvas = () => Object.assign(new EventTarget(), { getContext: () => ctx });
  Object.assign(doc, { baseURI: 'http://localhost/', hidden: false, createElement(tag) {
    if (tag === 'canvas') return makeCanvas();
    assert.equal(tag, 'video');
    return {
      videoWidth: canvas.width, videoHeight: canvas.height, currentTime: 0, readyState: 3,
      play: async () => {}, pause() {}, load() { this.ended = false; }, removeAttribute() {},
      ...useRaf ? {} : { requestVideoFrameCallback: schedule, cancelVideoFrameCallback: cancel },
    };
  } });
  for (const [key, value] of Object.entries({ document: doc, requestAnimationFrame: schedule, cancelAnimationFrame: cancel })) {
    const old = globalThis[key];
    globalThis[key] = value;
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
  }
  return { makeCanvas, reads: () => reads, decode(job, time) {
    job.slot.v.currentTime = time;
    const id = useRaf ? job.raf : job.callback;
    const fn = callbacks.get(id);
    callbacks.delete(id);
    fn(performance.now(), { mediaTime: time });
  } };
}

test('surface blends both sides of transitions for 60 ms, normal poses for 180 and sleep for 360', t => {
  const { makeCanvas } = mockMedia(t);
  const surface = new RigidSurface(makeCanvas(), { force2D: true, dpr: 1 });
  t.after(() => surface.dispose());
  surface.resize(view);
  for (const size of [512, 640]) {
    const h = size * 1.5;
    const draw = name => surface.draw({
      name, video: true, cx: size / 2, feetY: h - 40, gap: 40, eyeY: 160, top: 50,
      anchor: 'feet', mouth: [size / 2, 180], mask: { width: size, height: h },
      image: { width: size, height: h },
    }, { x: 450, y: 600, scale: 1 });
    draw('idle');
    assert.equal(surface.rect.width, size / 2);
    assert.equal(surface.rect.face.x, 450);
    assert.equal(surface.rect.top + (h - 40) * surface.rect.sy, 600);
    for (const name of Object.keys(transitions)) {
      draw(name);
      assert.equal(surface.transition.duration, 60);
      draw('idle');
      assert.equal(surface.transition.duration, 60);
    }
    draw('working');
    assert.equal(surface.transition.duration, 180);
    draw('sleep_enter');
    assert.equal(surface.transition.duration, 360);
    draw('work_enter');
    assert.equal(surface.transition.duration, 360);
  }
});

test('the first and last seated transition frames match their neighbors at a real ledge', t => {
  const { makeCanvas } = mockMedia(t);
  const surface = new RigidSurface(makeCanvas(), { force2D: true, dpr: 1 });
  t.after(() => surface.dispose());
  surface.resize(view);
  const draw = (name, anchor, frame) => {
    surface.draw({
      ...canvas, name, anchor, video: true, eyeY: 240, gap: 50, top: 60, mouth: [320, 270],
      seat: [324, 560], mask: canvas, image: canvas, time: frame / 30, frames: 21, fps: 30,
    }, { x: 600, y: 440, seatY: 440, scale: 1 });
    return [surface.rect.left, surface.rect.top];
  };
  const standing = draw('idle', 'feet', 0);
  const seated = draw('sit_ledge', 'seat', 0);
  assert.notDeepEqual(standing, seated);
  assert.deepEqual(draw('sit_enter', 'seat', 0), standing);
  const midway = draw('sit_enter', 'seat', 10);
  assert.ok(standing[1] < midway[1] && midway[1] < seated[1]);
  assert.deepEqual(draw('sit_enter', 'seat', 20), seated);
  assert.deepEqual(draw('sit_exit', 'seat', 0), seated);
  assert.deepEqual(draw('sit_exit', 'seat', 20), standing);
});

for (const useRaf of [true, false]) {
  test('640×960 mixed 24/30 fps holds the last frame via ' + (useRaf ? 'rAF' : 'video callbacks'), async t => {
    let rig;
    t.after(() => rig?.dispose());
    const b = mockMedia(t, useRaf);
    rig = new VideoRig(b.makeCanvas(), { force2D: true }).load('/media/', manifest);
    rig.resize(view, 1);
    const render = pose => rig.render({ ...view, pose, x: 400, y: 700, revision: 1 });
    render('idle');
    await Promise.resolve();
    b.decode(rig.pending, 0);
    render('idle');
    b.decode(rig.front, useRaf ? .036 : 0);
    assert.equal(b.reads(), 1);
    b.decode(rig.front, 1 / 24);
    render('idle');
    assert.equal(rig.surface.frame.time, 1 / 24);
    render('work_enter');
    await Promise.resolve();
    b.decode(rig.pending, 0);
    render('work_enter');
    b.decode(rig.front, useRaf ? .036 : 1 / 30);
    render('work_enter');
    assert.equal(rig.surface.frame.time, 1 / 30);
    assert.equal(rig.surface.rect.height, 480);
    assert.equal(rig.surface.transition.duration, 60);
    const last = rig.front;
    b.decode(last, 10 / 30);
    render('work_enter');
    render('working');
    await Promise.resolve();
    b.decode(rig.pending, 0);
    last.slot.v.ended = true;
    last.slot.v.currentTime = .4;
    last.slot.v.onended();
    render('working');
    assert.equal(rig.surface.frame.time, 11 / 30);
    assert.equal(rig.surface.frame.name, 'work_enter');
    render('working');
    assert.equal(rig.front.name, 'working');
    assert.equal(rig.surface.transition.duration, 60);
    assert.equal(rig.getStats().loopCount, 0);
    assert.equal(rig.getStats().activeMode, 'video');
  });
}

test('both preference views offer only sidebar and desktop, with AGY identity and three activity levels', () => {
  for (const file of ['mcp/app.html', 'sidecars/nekogravity/panel/index.html']) {
    const html = readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
    const buttons = attr => [...html.matchAll(new RegExp('<button[^>]*data-' + attr + '="([^"]+)"[^>]*>([^<]+)</button>', 'g'))]
      .map(([, value, label]) => [value, label]);
    assert.deepEqual(buttons('mode'), [['sidecar_panel', '侧栏'], ['desktop_pet', '全桌面悬浮']], file);
    assert.doesNotMatch(html, /data-mode=["']agy_overlay["']|id=["'](?:persona|description|apply)["']|保存性格/, file);
    assert.match(html, /互动与活跃度/, file);
    assert.match(html, /对话风格与称呼已自动连通你当前的 AGY，无需单独设定人设。/, file);
    assert.deepEqual(buttons('(?:activity|level)'), [['quiet', '安静'], ['balanced', '适中'], ['lively', '元气']], file);
  }
});

test('bubbles use the live topic, avoid private locations, and keep each control in plain Chinese', () => {
  for (const file of ['lib/soul_chat.mjs', 'sidecars/nekogravity/panel/panel.js',
    'sidecars/nekogravity/panel/index.html', 'sidecars/nekogravity/desktop/companion.js']) {
    const source = readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /点我就是点我|点她就是点你|点我就等于叫我|点我就找到我|点我随时应你|肚兜|操作未完成，请检查连接或文件|这次没成功，请检查连接后再试|我在呢，双击就能直接和我说话|本地陪伴 · 同步|恢复自由活动啦|作为AI助手|根据你的记录|有什么我可以帮你的/, file);
    assert.match(source, /背包/, file);
  }
  for (const active of [true, false]) {
    const liveContext = { active, currentTask: { title: '星空壁纸' } };
    for (const zone of ['head', 'face', 'body']) {
      const lines = new Set();
      for (let seed = 0; seed < 10; seed++) {
        const { bubble } = craftLiveReaction({ liveContext, zone, seed });
        assert.equal(bubble.includes('「星空壁纸」'), seed % 5 === 0);
        lines.add(bubble);
      }
      assert.ok(lines.size >= 5);
    }
    for (const event of ['work_start', 'work_done']) {
      assert.match(craftLiveReaction({ liveContext, event }).bubble, /「星空壁纸」/);
    }
  }
  const liveContext = { currentTask: { workspace: 'C:/Users/example/private' } };
  assert.doesNotMatch(craftLiveReaction({ liveContext, mentionWork: true }).bubble, /example|private|USER|PATH/);
});

const busy = { active: true, currentTask: { title: '星空壁纸' } };
test('local taps rotate lines by action independently of work mentions and explicit pats', () => {
  const picker = new TapPicker(), local = createTapReactor();
  const lines = new Set();
  for (let i = 1; i <= 10; i++) {
    const [pose] = picker.pick({ zone: 'body' }, i * 2);
    const tap = { zone: 'body', pose };
    const response = local(tap, '「星空壁纸」', true);
    assert.equal(response.action, pose);
    assert.equal(response.bubble.includes('星空壁纸'), i % 5 === 0);
    assert.ok(!lines.has(response.bubble), response.bubble);
    lines.add(response.bubble);
    if (i === 5) {
      const pat = { zone: 'head', event: 'pet' };
      assert.equal(picker.pick(pat, i * 2 + .1)[0], 'petting');
      assert.doesNotMatch(local(pat, '「星空壁纸」', true).bubble, /星空壁纸/);
    }
  }
});

test('a tap reports the destination pose during wake and work entry clips', () => {
  const a = new Behavior(view, manifest);
  a.enter('sleeping');
  a.down(600, 500, 1, face);
  a.up(1.1);
  assert.equal(a.state, 'sleep_wake');
  assert.equal(a.lastTap.pose, 'surprised');
  assert.equal(craftLiveReaction(a.lastTap).action, a.pendingAfterSleep.action);
  a.reset();
  for (let i = 1; i <= 5; i++) {
    a.enter('idle');
    a.down(600, 500, i * 3, face);
    a.up(i * 3 + .1);
  }
  assert.equal(a.state, 'work_enter');
  assert.equal(a.lastTap.pose, 'working');
  assert.equal(craftLiveReaction(a.lastTap).action, a.pendingTransition.action);
});

test('a tap echo is suppressed on its originating surface and on newly opened views only', () => {
  const pet = { tapAt: 500, source: 'desktop' };
  assert.equal(skipTap(pet, 'desktop', 100), true);
  assert.equal(skipTap(pet, 'panel', 100), false);
  assert.equal(skipTap(pet, 'panel', 600), true);
  assert.equal(skipTap({ tapAt: 500 }, undefined, 100), false);
  assert.equal(skipTap({ action: 'working' }, 'desktop', 600), false);
  assert.equal(skipTap({ action: 'spit_proud', eventId: 'file' }, 'desktop', 600), false);
});

test('ten consecutive taps keep eight companion lines and two spaced work mentions', () => {
  const poses = ['happy', 'spit_proud', 'curious_peek', 'petting', 'working'];
  const mentions = [];
  for (let seed = 1; seed <= 10; seed++) {
    const pose = poses[(seed - 1) % poses.length];
    const { action, bubble } = craftLiveReaction({ liveContext: busy, pose, seed });
    assert.equal(action, pose);
    if (bubble.includes('星空壁纸')) mentions.push(seed);
  }
  assert.deepEqual(mentions, [5, 10]);
});

test('tap bubbles follow the chosen pose even when the zone and the running task suggest another pose', () => {
  const tones = {
    petting: /摸|蹭|手心|呼噜/, happy: /开心|笑|高兴|好心情/,
    curious_peek: /瞧|好奇|探|偷看|凑/, surprised: /呀|吓|偷袭|突然/,
    shy: /害羞|热|脸红|躲/, spit_proud: /夸|得意|厉害|棒/,
    coaxed: /和好|原谅|消气|不气/, annoyed: /哼|气|哄|别/,
    dizzy: /晕|转|星星|北/, working: /敲|忙|认真|哒哒/,
    thinking: /想|灵感|主意|思路/,
  };
  const seen = new Set();
  for (const [pose, tone] of Object.entries(tones)) {
    const args = { liveContext: busy, pose, zone: pose === 'petting' ? 'body' : 'head' };
    for (let seed = 1; seed <= 4; seed++) {
      const { action, bubble } = craftLiveReaction({ ...args, seed });
      assert.equal(action, pose);
      assert.match(bubble, tone);
      assert.doesNotMatch(bubble, /星空壁纸/);
      assert.ok(!seen.has(bubble), bubble);
      seen.add(bubble);
    }
    const forced = craftLiveReaction({ ...args, seed: 1, mentionWork: true });
    assert.equal(forced.action, pose);
    assert.equal(forced.bubble.includes('星空壁纸'), !['annoyed', 'dizzy', 'shy'].includes(pose));
    assert.doesNotMatch(craftLiveReaction({ ...args, seed: 5, mentionWork: false }).bubble, /星空壁纸/);
  }
});

test('waking, coaxing, sulking and the explicit pat take priority over normal tap choices', () => {
  const hit = args => craftLiveReaction({ liveContext: busy, seed: 5, ...args });
  for (const pose of ['surprised', 'dizzy', 'curious_peek', 'annoyed']) {
    const wake = hit({ wasSleeping: true, pose });
    assert.equal(wake.action, pose);
    assert.match(wake.bubble, /醒|梦|懒腰|眼睛/);
    assert.doesNotMatch(wake.bubble, /星空壁纸/);
  }
  assert.equal(hit({ wasSleeping: true }).action, 'curious_peek');
  assert.equal(hit({ wasAnnoyed: true, zone: 'head' }).action, 'coaxed');
  assert.equal(hit({ wasAnnoyed: true, pose: 'coaxed' }).action, 'coaxed');
  assert.equal(hit({ wasAnnoyed: true, pose: 'happy' }).action, 'annoyed');
  const pat = hit({ event: 'pet', pose: 'working' });
  assert.equal(pat.action, 'petting');
  assert.match(pat.bubble, /摸|蹭|手心|呼噜/);
  assert.doesNotMatch(pat.bubble, /星空壁纸/);
  assert.equal(hit({ pose: '__proto__', zone: 'head' }).action, 'petting');
});
