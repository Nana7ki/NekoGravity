import { Rig } from '../renderer/rig.js';
import { Behavior, POSES } from '../renderer/behavior.js';
import { skipTap, taskTitle } from '../renderer/tap_lines.js';
import { Effects } from '../renderer/fx.js';
import { paintSky, resolveSkyTheme, SKY_THEME_LABELS } from '../renderer/sky.js';

const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
const icons = {
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5M4 4l6 6m4 4 6 6',
  collapse: 'M9 4v5H4m16 0h-5V4M4 15h5v5m6 0v-5h5',
  bag: 'M5 8h14l1.5 12h-17ZM9 8V6a3 3 0 0 1 6 0v2M9 13q3 2.5 6 0',
  sliders: 'M4 6h16M4 12h16M4 18h16M9 4v4M15 10v4M11 16v4',
  send: 'M2 10 22 2l-7 20-4-9ZM11 13 22 2',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  save: 'M4 4h12l4 4v12H4ZM8 20v-7h8v7M9 4v5h6V4',
};

function setIcon(el, name) {
  const pathData = icons[name];
  if (!pathData) return;
  const old = el.querySelector(':scope > svg');
  if (old) old.remove();
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(svg.namespaceURI, 'path');
  line.setAttribute('d', pathData);
  svg.append(line);
  el.prepend(svg);
}
for (const el of all('[data-icon]')) setIcon(el, el.dataset.icon);

const stage = $('stage'), body = $('body'), desktop = $('desktop');
const zoom = document.createElement('select');
zoom.id = 'zoom';
zoom.title = '调节星米的大小';
zoom.setAttribute('aria-label', '角色缩放');
for (const n of [80, 84, 88]) zoom.add(new Option(n + '%', String(n), false, n === 84));
stage.append(zoom);

// On the narrow side panel a long bubble can cover the eyes. Place the
// speech below the face, leaving the particle and file anchors untouched.
class PanelEffects extends Effects {
  bubble(face, dt) {
    super.bubble({ ...face, top: face.y + face.gap }, dt);
  }
}
const fx = new PanelEffects($('overlay'));
const origins = new Map();
const fixtures = new URLSearchParams(location.search).get('fixtures') === '1';

let actor, rig, view, face, pendingPet, rafId = null, syncLoop = () => {};
let part = 'chat', activeView = 'chat', mode = 'sidecar_panel', lastPet, vaultCount = 0;
let timer, correctId = null, online = false, workActive, chipMode, tapSeq = 0;
const tapSource = crypto.randomUUID();
let liveContext = { available: false, active: false, currentTask: null, lastUser: '' };
const logs = { chat: [], work: [] }, drafts = { chat: '', work: '' };
const loadedHistory = { chat: false, work: false };
let historySeq = 0;
let heightSaveTimer = null;
let skyTheme = 'auto', renderedSkySlot = '';
let runtimePrompted = false, wasInstallingRuntime = false;
const native = !!window.sidecar?.fetch;

function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
  return Math.max(0, Math.ceil(n / 1024)) + ' KB';
}

function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => { $('notice').hidden = true; }, 3400);
}
function bind(node, event, fn) {
  if (!node) return;
  node.addEventListener(event, async e => {
    e.preventDefault();
    try { await fn(e); }
    catch (error) { notice(error.friendly || '刚才没连上，再试一次看看？'); }
  });
}
function errorText(route, detail) {
  // Keep recovery, integrity and explicit safety explanations actionable.
  if (typeof detail === 'string' && /账本|文件发生变化|操作冲突|为了保护隐私|为了安全|文件名|系统保留|文件路径|暂不支持|这条记事/.test(detail))
    return detail;
  if (route === 'vault/swallow') return '文件没收进背包，看看是不是被占用了？';
  if (route === 'vault/spit') return '文件还没放回去，先看看背包里的状态吧。';
  if (route === 'vault/list') return '背包没打开，等一会儿再看看吧。';
  if (route === 'vault/purge') return '缓存没清理成功，稍后再试一次吧。';
  if (route === 'memory/search') return '暂时读不到记事，稍后再看看吧。';
  if (route === 'memory/backup') return '记事没备份好，看看还有多少磁盘空间吧。';
  if (route.startsWith('memory/')) return '这条没记好，保留着原文再试一次吧。';
  if (route.startsWith('agy/memory/')) return '暂时没读到 AGY 历史记录，稍后再试试吧。';
  if (route === 'settings') return '刚才的设置没存好，再试一次吧。';
  if (route === 'chat') return '刚才那句没传过来，再发一次好吗？';
  if (route === 'chat/history') return '暂时没读到历史对话，稍后再看看吧。';
  if (route === 'chat/clear') return '当前对话还没清空，再试一次吧。';
  return '刚刚断了一下，再试一次看看？';
}
async function api(route, data = {}) {
  const opts = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ partition: part, ...data }),
  };
  try {
    const response = native ? await window.sidecar.fetch('/api/' + route, opts) : await fetch('/api/' + route, opts);
    const result = await response.json();
    if (!response.ok || result.error) throw new Error(result.error);
    return result;
  } catch (cause) {
    const friendly = errorText(route, cause.message);
    throw Object.assign(new Error(friendly, { cause }), { friendly });
  }
}
function mark(key, value) {
  for (const b of all('[data-' + key + ']')) b.setAttribute('aria-pressed', String(b.getAttribute('data-' + key) === value));
}
function say(text) {
  // Allow 2 wrapped lines in Effects.bubble without compressing glyphs.
  const limit = Math.max(18, Math.min(48, Math.floor((view.width - 56) / 14) * 2));
  const chars = [...text];
  if (chars.length <= limit) return fx.say(text, 3.4);
  const head = chars.slice(0, limit - 1).join('');
  const end = head.lastIndexOf('「') > head.lastIndexOf('」') ? '…」' : '…';
  fx.say(head + end, 3.4);
}
function play(action, bubble, event) {
  if (!actor || (action !== 'walk' && !Object.hasOwn(POSES, action))) return;
  const file = action === 'eating' || (action === 'spit_proud' && event?.fileName);
  if (file && event?.partition && event.partition !== part) return;
  const duration = file ? undefined : action === 'idle' ? Infinity : 2.3;
  if (actor.play(action, duration, file ? event : undefined) === false) return;
  if (action === 'eating') {
    const from = origins.get(event?.operationId);
    if (from) fx.previewCard(...from, event.fileName);
  }
  if (action === 'spit_proud' && event?.restoreHint) fx.say('');
  else if (bubble) say(bubble);
}

function paintStageSky() {
  if (!view) return;
  const dpr = Math.min(2, devicePixelRatio || 1);
  const resolved = paintSky($('sky'), view.width, view.height, dpr, skyTheme);
  renderedSkySlot = skyTheme + ':' + resolved;
  const label = SKY_THEME_LABELS[resolved] || '星夜';
  $('skin').textContent = skyTheme === 'auto'
    ? `外观 · 双子星 · 昼夜自动（${label}）`
    : `外观 · 双子星 · ${label}`;
}

function resize() {
  const width = stage.clientWidth, height = stage.clientHeight, dpr = Math.min(2, devicePixelRatio || 1);
  if (!width || !height) return;
  const size = height * Number(zoom.value) / 100;
  const reference = rig.manifest?.clips.idle?.bodyBox?.[3] || rig.manifest?.canvas.refHeight || 640;
  const safeTopRight = {
    left: zoom.offsetLeft || (width - 70),
    bottom: (zoom.offsetTop + zoom.offsetHeight) || 40,
  };
  view = { width, height, scale: size / 640, videoScale: size / reference, floor: height * .94, safeTopRight };
  if (!actor) actor = new Behavior(view, rig.manifest);
  else actor.resize(view);
  rig.resize(view, dpr);
  fx.resize(view, dpr);
  paintStageSky();
}

async function mount() {
  rig = new Rig(body);
  const base = new URL('/skins/gemini-chibi/', location.href);
  await rig.load(base, { mediaBase: fixtures ? '/fixtures/art_webm/' : base });
  if (fixtures && !rig.manifest) throw Error(rig.mediaError);
  resize();
  zoom.onchange = resize;
  const observer = new ResizeObserver(resize);
  for (const el of [stage, zoom]) observer.observe(el);
  let last = performance.now();
  const shouldAnimate = () => Boolean(actor && !stage.hidden && activeView === 'chat' && !document.hidden);
  function stopLoop() {
    if (rafId != null) { cancelAnimationFrame(rafId); rafId = null; }
  }
  syncLoop = () => {
    const active = shouldAnimate();
    rig?.setPaused(!active);
    if (!active) { stopLoop(); return; }
    if (rafId == null) {
      last = performance.now();
      rafId = requestAnimationFrame(frame);
    }
  };
  document.addEventListener('visibilitychange', syncLoop);
  window.addEventListener('pagehide', e => {
    if (!e.persisted) { stopLoop(); observer.disconnect(); rig.dispose(); }
  });

  function frame(now) {
    rafId = null;
    if (!shouldAnimate()) return;
    const dt = Math.min(.1, Math.max(0, (now - last) / 1000));
    last = now;
    if (pendingPet) receivePet(pendingPet.pet, pendingPet.workEnded);
    syncWork();
    const pose = actor.update(dt);
    const box = rig.manifest?.clips[pose.clip]?.bodyBox;
    if (box && !pose.captured && !pose.dock) {
      const cx = rig.manifest.canvas.cx;
      const margin = Math.min(view.width / 2, Math.max(cx - box[0], box[0] + box[2] - cx) * view.videoScale);
      if (pose.x < margin || pose.x > view.width - margin) {
        if (actor.walking) actor.direction = pose.x < margin ? 1 : -1;
        actor.x = pose.x = Math.max(margin, Math.min(view.width - margin, pose.x));
      }
    }
    face = rig.render(pose);
    if (!face) { syncLoop(); return; }
    fx.render(pose, face, dt);
    const { activeMode, activeClip } = rig.getStats();
    if (stage.dataset.mode !== activeMode) stage.dataset.mode = activeMode;
    if (stage.dataset.clip !== activeClip) stage.dataset.clip = activeClip;
    const proud = pose.pose === 'spit_proud' && !pose.fileEvent;
    const label = (actor.walking ? '散步' : proud ? '得意' : POSES[pose.pose] || '歇一会儿') +
      (activeMode === 'static_fallback' ? ' · 静态' : '');
    if ($('pose').textContent !== label) $('pose').textContent = label;
    $('shadow').style.left = pose.x + 'px';
    $('shadow').style.top = pose.y + 'px';
    $('shadow').hidden = !pose.shadow;
    if (shouldAnimate()) rafId = requestAnimationFrame(frame);
  }
  syncLoop();

  const xy = e => {
    const rect = body.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };
  body.onpointerdown = e => {
    const [x, y] = xy(e);
    if (actor.pointer || e.button !== 0 || !face || !rig.opaqueAt(x, y)) return;
    body.setPointerCapture(e.pointerId);
    actor.down(x, y, e.timeStamp / 1000, face);
  };
  body.onpointermove = e => {
    if (!face) return;
    actor.move(...xy(e), e.timeStamp / 1000, face);
  };
  const endPointer = e => {
    if (!actor.pointer) return;
    const dragged = actor.pointer.dragging;
    actor.up(e.timeStamp / 1000);
    if (e.type === 'pointerup' && !dragged && actor.lastTap) {
      interact(actor.lastTap).catch(disconnected);
    }
  };
  body.onpointerup = body.onpointercancel = body.onlostpointercapture = endPointer;

  stage.ondragover = e => {
    e.preventDefault();
    if (!face || !e.dataTransfer.types.includes('Files')) return;
    stage.classList.add('drag');
    actor.fileMove(...xy(e), face);
  };
  stage.ondragleave = e => {
    if (!stage.contains(e.relatedTarget)) {
      stage.classList.remove('drag');
      if (actor.feeding) actor.play('idle');
    }
  };
  bind(stage, 'drop', async e => {
    stage.classList.remove('drag');
    if (actor.feeding) actor.play('idle');
    await upload([...e.dataTransfer.files], xy(e));
  });
}
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => e.preventDefault());

async function interact({ zone, pose, wasSleeping, wasAnnoyed, event = 'tap' }) {
  const p = part, seq = ++tapSeq;
  const res = await api('pet/interact', { zone, pose, wasSleeping, wasAnnoyed, event, source: tapSource });
  if (p !== part || seq !== tapSeq || !res?.bubble) return;
  if (event === 'pet') play(res.action, res.bubble);
  else say(res.bubble);
  logs[p].push({ text: res.bubble, mine: false });
  if (logs[p].length > 60) logs[p].shift();
  renderLog();
}

function renderContextHints() {
  const title = taskTitle(liveContext?.currentTask);
  const working = workActive ?? liveContext.active;
  $('context-bar').hidden = !working || !title;
  $('context-text').textContent = working && title ? `进行中 · ${title}` : '';

  const prompts = $('quick-prompts');
  if (chipMode === working) return;
  chipMode = working;
  const chips = [working ? '陪我歇会儿' : '聊聊今天', '摸摸头', '记件小事'];
  prompts.replaceChildren(...chips.map(label => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = label;
    bind(b, 'click', async () => {
      if (label === '摸摸头') {
        await interact({ zone: 'head', pose: 'petting', event: 'pet' });
      } else if (label === '记件小事') {
        await selectView('prefs');
        $('note').focus();
      } else {
        $('message').value = label;
        $('ask').requestSubmit();
      }
    });
    return b;
  }));
}

function renderStatusHeader() {
  const hb = $('heartbeat');
  hb.classList.add('live');
  hb.classList.toggle('working', Boolean(workActive));
  $('status-line').textContent = workActive
    ? (online ? '陪你忙着呢' : '陪你忙 · 聊天离线')
    : (online ? '在呢，随时聊' : '聊天离线 · 记事和背包可用');
}

function renderQuota(quota) {
  const groups = quota?.groups || [];
  const rows = [];
  const seen = new Set();
  for (const g of groups) {
    for (const b of (g.buckets || [])) {
      if (!Number.isFinite(b.remainingFraction)) continue;
      const raw = String(b.displayName || '').trim();
      const label = /weekly/i.test(raw) ? '本周期额度'
        : /five\s*hour|5\s*h/i.test(raw) ? '5小时额度'
          : (raw || '对话额度');
      const key = label + ':' + Math.round(b.remainingFraction * 100);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ label: g.displayName ? `${g.displayName} · ${label}` : label, value: b.remainingFraction });
    }
  }
  const card = $('quota-card');
  const box = $('quota');
  box.replaceChildren();
  if (!rows.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  for (const row of rows.slice(0, 4)) {
    const line = document.createElement('div');
    line.className = 'quota-line';
    const label = document.createElement('span');
    label.textContent = row.label;
    const bar = document.createElement('progress');
    bar.max = 1;
    bar.value = row.value;
    const pct = document.createElement('strong');
    pct.textContent = Math.round(row.value * 100) + '%';
    line.append(label, bar, pct);
    box.append(line);
  }
}

function syncWork() {
  if (!actor || actor.userBusy || stage.hidden || workActive == null) return;
  const state = actor.state;
  if (workActive && ['idle', 'idle_relaxed', 'work_exit'].includes(state)) {
    if (actor.pendingTransition?.action !== 'working') actor.play('working', Infinity);
  } else if (!workActive && (state === 'working' && actor.ttl === Infinity ||
      actor.pendingTransition?.action === 'working' && actor.pendingTransition.duration === Infinity ||
      actor.pendingAfterSleep?.action === 'working' && actor.pendingAfterSleep.duration === Infinity)) {
    actor.play('idle');
  }
}

function receivePet(pet, workEnded) {
  pendingPet = null;
  if (pet.id === lastPet || skipTap(pet, tapSource)) return;
  if (!actor) { pendingPet = { pet, workEnded }; return; }
  lastPet = pet.id;
  const bubble = (pet.partition === part || pet.workAnnouncement) ? pet.bubble : '';
  const announcement = actor.isWorkAnnouncement(pet, workActive, workEnded);
  if (pet.action !== 'eating' && !(pet.action === 'spit_proud' && pet.eventId) &&
      (actor.userBusy || announcement || workActive && pet.action === 'idle')) {
    if (bubble) say(bubble);
    return;
  }
  play(pet.action, bubble, pet);
}

async function appearance(state) {
  if (state.partition !== part) return;
  mode = state.mode;
  if (state.liveContext) liveContext = state.liveContext;
  if (typeof state.online === 'boolean') online = state.online;
  const wasWorking = workActive;
  workActive = state.activity?.active ?? liveContext.active;

  const detached = mode !== 'sidecar_panel' && state.running;
  document.body.dataset.detached = String(detached);
  stage.hidden = detached;
  $('detached-banner').hidden = !detached;
  if (detached) {
    $('detached-text').textContent = state.desktopPet
      ? '星米在桌面上陪你'
      : '星米在 AGY 窗口里陪你';
  }
  syncLoop();

  mark('mode', mode);
  setIcon(desktop, mode === 'desktop_pet' ? 'collapse' : 'expand');
  desktop.title = mode === 'desktop_pet' ? '叫回 AGY 侧栏' : '让星米到桌面上陪你';
  desktop.setAttribute('aria-label', desktop.title);

  const nextVault = state.vaultCount ?? 0;
  $('vault-badge').textContent = String(nextVault);
  $('vault-badge').hidden = !nextVault;
  if (nextVault !== vaultCount && activeView === 'vault') list().catch(disconnected);
  vaultCount = nextVault;

  $('auto-memory').checked = state.settings?.autoMemory !== false;
  mark('activity', state.settings?.activityLevel || 'balanced');
  mark('chat-model', state.chatModel || 'flash_lite');
  if (state.petPrefs) {
    if (Number.isInteger(state.petPrefs.height) && $('pet-height')) {
      $('pet-height').value = String(state.petPrefs.height);
      $('pet-height-val').textContent = state.petPrefs.height + ' px';
    }
    if (typeof state.petPrefs.muted === 'boolean' && $('mute-bubbles')) {
      $('mute-bubbles').checked = state.petPrefs.muted;
    }
  }
  if (state.desktopPrefs) {
    if (typeof state.desktopPrefs.dndFullscreen === 'boolean' && $('dnd-fullscreen')) {
      $('dnd-fullscreen').checked = state.desktopPrefs.dndFullscreen;
    }
    if (typeof state.desktopPrefs.autoLedge === 'boolean' && $('auto-ledge')) {
      $('auto-ledge').checked = state.desktopPrefs.autoLedge;
    }
    if (typeof state.desktopPrefs.skyTheme === 'string' && state.desktopPrefs.skyTheme !== skyTheme) {
      skyTheme = state.desktopPrefs.skyTheme;
      mark('sky-theme', skyTheme);
      paintStageSky();
    }
  }
  const memCount = state.memory?.count ?? 0;
  $('memory-summary').textContent = `这里有 ${memCount} 条记事。打开自动记事后，星米也会从 AGY 对话里记下你的偏好。`;

  if (state.desktopRuntime) renderRuntimeState(state.desktopRuntime);
  renderStatusHeader();
  renderContextHints();
  renderQuota(state.quota);
  syncWork();
  if (state.pet) receivePet(state.pet, wasWorking && !workActive);
  if (!logs[part].length) renderLog();
}

function renderLog() {
  const log = $('log');
  log.replaceChildren();
  const messages = logs[part];
  if (!messages.length) {
    const intro = document.createElement('div');
    intro.className = 'msg';
    intro.textContent = workActive
      ? '你慢慢忙，累了就靠过来歇一会儿~'
      : '来啦？我给你挪了个位置，挨着坐吧~';
    log.append(intro);
  }
  for (const { text, mine, system } of messages) {
    const node = document.createElement('div');
    node.className = system ? 'msg system' : mine ? 'msg mine' : 'msg';
    node.textContent = text;
    log.append(node);
  }
  log.scrollTop = log.scrollHeight;
}

async function loadChatHistory(p = part, force = false) {
  if (!force && loadedHistory[p]) return;
  const seq = ++historySeq;
  const res = await api('chat/history', { partition: p, limit: 60 });
  if (seq !== historySeq) return;
  const items = Array.isArray(res?.items) ? res.items : [];
  loadedHistory[p] = true;
  logs[p] = items.map(item => ({ text: item.text, mine: item.role === 'user' }));
  if (p === part) renderLog();
}

async function refresh(full = true) {
  const p = part;
  const state = await api('status');
  if (part !== p) return;
  online = Boolean(state.online);
  await appearance(state);
  if (part !== p) return;
  if (full && logs[p].length) renderLog();
}

function disconnected() {
  $('heartbeat').classList.remove('live', 'working');
  $('status-line').textContent = '重新连接中…';
  online = false;
}

function entry(label, caption, action, callback) {
  const row = document.createElement('div');
  row.className = 'entry';
  const info = document.createElement('div');
  const small = document.createElement('small');
  small.textContent = caption;
  info.append(label, small);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = action;
  bind(btn, 'click', async () => {
    btn.disabled = true;
    try { await callback(); } finally { btn.disabled = false; }
  });
  row.append(info, btn);
  return row;
}

let searchVersion = 0;
function noteEntry(r) {
  const row = document.createElement('div');
  row.className = 'entry';
  const info = document.createElement('div');
  if (r.pinned) {
    const badge = document.createElement('span');
    badge.className = 'pin-badge';
    badge.textContent = '置顶';
    info.append(badge);
  }
  info.append(document.createTextNode(r.text));
  const small = document.createElement('small');
  small.textContent = new Date(r.created_at).toLocaleString('zh-CN');
  info.append(small);
  const actions = document.createElement('div');
  actions.className = 'entry-actions';
  const makeBtn = (label, cls, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    if (cls) b.className = cls;
    b.textContent = label;
    bind(b, 'click', async () => {
      b.disabled = true;
      try { await fn(); } finally { b.disabled = false; }
    });
    return b;
  };
  actions.append(
    makeBtn(r.pinned ? '取消置顶' : '置顶', '', async () => {
      await api('memory/pin', { id: r.id, pinned: !r.pinned });
      notice(r.pinned ? '已取消置顶。' : '已置顶这条记事。');
      await search();
    }),
    makeBtn('更正', '', () => {
      correctId = r.id;
      $('note').value = r.text;
      $('cancel').hidden = false;
      $('save').textContent = '保存更正';
      $('note').focus();
    }),
    makeBtn('删除', 'danger', async () => {
      await api('memory/delete', { id: r.id });
      if (correctId === r.id) resetEdit();
      notice('已移出当前记事列表。');
      await Promise.all([search(), refresh(false)]);
    })
  );
  row.append(info, actions);
  return row;
}

async function search() {
  const request = ++searchVersion, p = part;
  const rows = await api('memory/search', { query: $('query').value });
  if (part !== p || request !== searchVersion) return;
  $('notes').replaceChildren(...rows.map(noteEntry));
  if (!rows.length) $('notes').textContent = $('query').value ? '没找到这条，换个词试试？' : '还没有记事，写下第一件小事吧。';
}

let agySearchVersion = 0;
async function loadAgyHistoryStatus() {
  const st = await api('agy/memory/status', {});
  $('agy-history-meta').textContent = st?.available
    ? `${st.conversationCount || 0} 条会话 · ${st.ftsChunkCount || 0} 段索引`
    : '本机暂无 AGY 历史索引';
}
async function searchAgyHistory() {
  const seq = ++agySearchVersion;
  const query = $('agy-query').value.trim();
  const hits = await api('agy/memory/search', { query, limit: 8 });
  if (seq !== agySearchVersion) return;
  const list = Array.isArray(hits) ? hits : [];
  if (!list.length) {
    $('agy-results').textContent = query ? '没找到相关历史会话，换个词试试？' : '暂无可展示的 AGY 历史会话。';
    return;
  }
  $('agy-results').replaceChildren(...list.map(item => {
    const row = document.createElement('div');
    row.className = 'entry';
    const info = document.createElement('div');
    const title = item.title || item.id || '未命名会话';
    info.append(document.createTextNode(title));
    const small = document.createElement('small');
    small.textContent = [item.workspace, item.snippet].filter(Boolean).join(' · ').slice(0, 140) || '历史对话';
    info.append(small);
    const artBox = document.createElement('div');
    artBox.className = 'agy-artifacts';
    artBox.hidden = true;
    info.append(artBox);
    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    const artBtn = document.createElement('button');
    artBtn.type = 'button';
    artBtn.textContent = '产物';
    bind(artBtn, 'click', async () => {
      if (!artBox.hidden) { artBox.hidden = true; return; }
      artBtn.disabled = true;
      try {
        const arts = await api('agy/memory/artifacts', { conversation_id: item.id });
        const arr = Array.isArray(arts) ? arts : [];
        artBox.textContent = arr.length
          ? arr.map(a => `• ${a.name}\n${(a.excerpt || '').slice(0, 160)}`).join('\n\n')
          : '该会话没有可预览的 Markdown 产物。';
        artBox.hidden = false;
      } finally { artBtn.disabled = false; }
    });
    const impBtn = document.createElement('button');
    impBtn.type = 'button';
    impBtn.textContent = '收入记事';
    bind(impBtn, 'click', async () => {
      impBtn.disabled = true;
      try {
        const summary = [title, item.snippet].filter(Boolean).join('：').slice(0, 480);
        await api('agy/memory/import', { text: summary, tags: ['agy-native'] });
        notice('已把这条历史收入当前记事。');
        await Promise.all([search(), refresh(false)]);
      } finally { impBtn.disabled = false; }
    });
    actions.append(artBtn, impBtn);
    row.append(info, actions);
    return row;
  }));
}

function resetEdit() {
  correctId = null;
  $('note').value = '';
  $('cancel').hidden = true;
  $('save').textContent = '记住这件事';
}

async function list() {
  const { items, stats } = await api('vault/list');
  if (stats && $('vault-usage')) {
    const returned = stats.returnedCount > 0
      ? `（含 ${stats.returnedCount} 个已取回缓存 ${formatBytes(stats.returnedBytes)}）`
      : '';
    $('vault-usage').textContent = `背包空间：${formatBytes(stats.totalBytes)}${returned}`;
    $('vault-purge').hidden = !(stats.returnedCount > 0);
  }
  $('items').replaceChildren(...items.map(r => entry(r.name, Math.ceil(r.size / 1024) + ' KB', r.pending ? '继续取回' : '取回文件', async () => {
    const p = part, operationId = r.pending || crypto.randomUUID();
    const result = await api('vault/spit', { partition: p, id: r.id, operation_id: operationId });
    if (p !== part) return;
    play('spit_proud', '喏，还给你啦！', { partition: p, operationId, fileName: result.name, restoreHint: result.restoreHint });
    notice(`「${result.name}」已放回${result.restoreHint || '桌面'}。`);
    await list();
  })));
  if (!items.length) $('items').textContent = '背包还是空的，拖文件到星米身上就能收起来~';
}

async function upload(files, from) {
  if (!files.length) return;
  if (files.length > 32 || files.reduce((sum, f) => sum + f.size, 0) > 16 * 1024 * 1024)
    return notice('每次最多收 32 个文件，合计不超过 16 MB。');
  const p = part, operationId = crypto.randomUUID();
  const payload = await Promise.all(files.map(async file => ({
    name: file.name,
    data: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
  }))).catch(() => { throw Object.assign(new Error(), { friendly: '读不到这个文件，看看它还在原处吗？' }); });
  if (from) origins.set(operationId, from);
  try {
    const { items } = await api('vault/swallow', { partition: p, files: payload, operation_id: operationId });
    if (p !== part) return;
    play('eating', '放进背包啦！', { partition: p, operationId, fileName: items[0].name });
  } finally { origins.delete(operationId); }
  notice('已放进背包，共 ' + files.length + ' 个文件。');
  await list();
}

async function selectView(name) {
  const next = name === activeView && name !== 'chat' ? 'chat' : name;
  activeView = next;
  document.body.dataset.view = activeView;
  $('view-chat').hidden = activeView !== 'chat';
  $('vault').hidden = activeView !== 'vault';
  $('view-prefs').hidden = activeView !== 'prefs';
  $('btn-vault').setAttribute('aria-pressed', String(activeView === 'vault'));
  $('btn-prefs').setAttribute('aria-pressed', String(activeView === 'prefs'));
  syncLoop();
  if (activeView === 'chat') resize();
  if (activeView === 'vault') await list();
  if (activeView === 'prefs') await search();
}

function renderRuntimeState(rt) {
  const installed = Boolean(rt?.installed);
  const installing = Boolean(rt?.installing);
  const progress = rt?.error || rt?.progress || '仅首次使用需要自动下载，零终端操作。';
  if ($('pref-runtime-box')) {
    $('pref-runtime-box').hidden = installed && !installing;
    $('pref-runtime-text').textContent = installing ? progress : (rt?.error || '尚未安装可选的桌面运行时（支持国内镜像）');
    $('pref-runtime-install').disabled = installing;
    $('pref-runtime-install').textContent = installing ? '安装中…' : '一键安装桌面运行时';
  }
  if ($('runtime-setup')) {
    const show = (runtimePrompted || installing) && !installed;
    $('runtime-setup').hidden = !show;
    $('runtime-progress').textContent = progress;
    $('runtime-install-auto').disabled = installing;
    $('runtime-install-cn').disabled = installing;
    $('runtime-install-auto').textContent = installing ? '正在安装…' : '一键安装（自动选源）';
  }
  if (wasInstallingRuntime && !installing && installed) {
    runtimePrompted = false;
    notice('桌面运行时已就绪，正在召唤星米到桌面…');
    setMode('desktop_pet').catch(disconnected);
  }
  wasInstallingRuntime = installing;
}

async function triggerRuntimeInstall(mirror = 'auto') {
  runtimePrompted = true;
  const rt = await api('runtime/install', { mirror });
  renderRuntimeState(rt);
}

async function setMode(next) {
  const state = await api('mode', { desktopPet: next === 'desktop_pet' });
  await appearance(state);
  if (state.message) {
    if (next === 'desktop_pet' && /未找到 Electron|ensure_desktop_runtime/.test(state.message)) {
      runtimePrompted = true;
      renderRuntimeState(state.desktopRuntime || { installed: false, installing: false });
      notice('还没安装桌面运行时，点一下「一键安装」就能自动装好~');
      return;
    }
    notice(state.message.includes('NEKOGRAVITY_ELECTRON_PATH')
      ? state.message : '星米先留在侧栏陪你。' + state.message);
  }
}

for (const b of all('[data-nav]')) bind(b, 'click', () => selectView(b.dataset.nav));
for (const b of all('[data-mode]')) bind(b, 'click', () => setMode(b.dataset.mode));
bind($('desktop'), 'click', () => setMode(mode === 'desktop_pet' ? 'sidecar_panel' : 'desktop_pet'));
bind($('btn-recall'), 'click', () => setMode('sidecar_panel'));
bind($('runtime-close'), 'click', () => { runtimePrompted = false; $('runtime-setup').hidden = true; });
bind($('runtime-install-auto'), 'click', () => triggerRuntimeInstall('auto'));
bind($('runtime-install-cn'), 'click', () => triggerRuntimeInstall('cn'));
bind($('pref-runtime-install'), 'click', () => triggerRuntimeInstall('auto'));

for (const b of all('[data-part]')) bind(b, 'click', async () => {
  if (part === b.dataset.part) return;
  drafts[part] = $('message').value;
  part = b.dataset.part;
  ++tapSeq;
  pendingPet = null;
  if (actor?.fileEvent || actor?.feeding) actor.play('idle');
  fx.card = fx.hover = null;
  $('notice').hidden = true;
  fx.say('');
  connectEvents();
  mark('part', part);
  resetEdit();
  $('query').value = '';
  $('notes').replaceChildren();
  $('message').value = drafts[part];
  renderLog();
  await Promise.all([refresh(), loadChatHistory(part), activeView === 'prefs' ? search() : Promise.resolve()]);
});

bind($('clear-chat'), 'click', async () => {
  const p = part;
  await api('chat/clear', { partition: p });
  logs[p] = [];
  loadedHistory[p] = true;
  if (p === part) renderLog();
  notice('已清空当前对话。');
});

bind($('ask'), 'submit', async () => {
  const p = part, text = $('message').value.trim();
  if (!text) return;
  const btn = $('ask').querySelector('button[type=submit]');
  btn.disabled = true;
  logs[p].push({ text, mine: true });
  $('message').value = '';
  drafts[p] = '';
  renderLog();
  play('thinking');
  try {
    const reply = await api('chat', { text });
    logs[p].push({ text: reply.reply_text, mine: false });
    if (p === part) renderLog();
  } catch (err) {
    logs[p].push({ text: err.friendly || '刚才没连上，再发一次好吗？', system: true });
    if (p === part) renderLog();
  } finally { btn.disabled = false; }
});

bind($('search'), 'submit', search);
bind($('cancel'), 'click', resetEdit);
bind($('edit'), 'submit', async () => {
  const p = part, text = $('note').value;
  if (correctId) await api('memory/correct', { id: correctId, text });
  else await api('memory/append', { text });
  if (part !== p) return;
  resetEdit();
  $('query').value = '';
  notice('星米记住啦！');
  await search();
});
bind($('backup'), 'click', async () => { await api('memory/backup'); notice('记事备份好啦。'); });
bind($('vault-purge'), 'click', async () => {
  const res = await api('vault/purge', { maxAgeMs: 0 });
  notice(res.purged > 0 ? `已清理 ${res.purged} 个缓存副本，释放 ${formatBytes(res.freedBytes)}。` : '当前没有可清理的已取回缓存。');
  await list();
});
bind($('agy-search-form'), 'submit', searchAgyHistory);
bind($('agy-sync'), 'click', async () => {
  const res = await api('agy/memory/sync', { max_sessions: 10 });
  notice(res.added > 0 ? `从 AGY 历史提炼了 ${res.added} 条新要点。` : '近期 AGY 历史已经同步过啦。');
  await Promise.all([loadAgyHistoryStatus(), search(), refresh(false)]);
});
$('agy-history')?.addEventListener('toggle', () => {
  if ($('agy-history').open) {
    loadAgyHistoryStatus().catch(() => {});
    searchAgyHistory().catch(() => {});
  }
});
bind($('choose'), 'click', () => $('files').click());
bind($('files'), 'change', async () => {
  const files = [...$('files').files];
  $('files').value = '';
  await upload(files);
});
bind($('auto-memory'), 'change', async () => {
  const autoMemory = $('auto-memory').checked;
  try { await api('settings', { autoMemory }); }
  catch (error) { $('auto-memory').checked = !autoMemory; throw error; }
});
bind($('mute-bubbles'), 'change', async () => {
  const muted = $('mute-bubbles').checked;
  try { await api('settings', { muted }); }
  catch (error) { $('mute-bubbles').checked = !muted; throw error; }
});
bind($('dnd-fullscreen'), 'change', async () => {
  const dndFullscreen = $('dnd-fullscreen').checked;
  try { await api('settings', { dndFullscreen }); }
  catch (error) { $('dnd-fullscreen').checked = !dndFullscreen; throw error; }
});
bind($('auto-ledge'), 'change', async () => {
  const autoLedge = $('auto-ledge').checked;
  try { await api('settings', { autoLedge }); }
  catch (error) { $('auto-ledge').checked = !autoLedge; throw error; }
});
for (const b of all('[data-sky-theme]')) bind(b, 'click', async () => {
  const next = b.dataset.skyTheme;
  await api('settings', { skyTheme: next });
  skyTheme = next;
  mark('sky-theme', next);
  paintStageSky();
});
$('pet-height')?.addEventListener('input', () => {
  const petHeight = Number($('pet-height').value);
  $('pet-height-val').textContent = petHeight + ' px';
  clearTimeout(heightSaveTimer);
  heightSaveTimer = setTimeout(() => {
    api('settings', { petHeight }).catch(error => notice(error.friendly || '体型设置没存好，再试一次吧。'));
  }, 220);
});
for (const b of all('[data-activity]')) bind(b, 'click', async () => {
  const { activityLevel } = await api('settings', { activityLevel: b.dataset.activity });
  mark('activity', activityLevel || b.dataset.activity);
});
for (const b of all('[data-chat-model]')) bind(b, 'click', async () => {
  const next = b.dataset.chatModel;
  await api('settings', { chatModel: next });
  mark('chat-model', next);
  notice(next === 'flash' ? '已切到 Flash 细腻模式。' : '已切回 Flash Lite 轻快省额模式。');
});

mount().catch(() => { $('pose').textContent = '没能显示星米'; notice('星米的外观没加载好，检查一下皮肤文件吧。'); });
refresh().catch(disconnected);
loadChatHistory(part).catch(() => {});
setInterval(() => refresh(false).catch(disconnected), 15000);
setInterval(() => {
  if (skyTheme === 'auto' && view) {
    const slot = 'auto:' + resolveSkyTheme('auto');
    if (slot !== renderedSkySlot) paintStageSky();
  }
}, 60000);

let events, retry, subscription = 0;
async function connectEvents() {
  const p = part;
  const seq = ++subscription;
  clearTimeout(retry);
  events?.close();
  function reconnect() {
    if (seq !== subscription) return;
    events?.close();
    disconnected();
    retry = setTimeout(connectEvents, 1500);
  }
  try {
    const query = native ? 'ticket=' + (await api('events-ticket')).ticket : 'partition=' + p;
    if (seq !== subscription) return;
    events = new EventSource('/api/events?' + query);
    events.onmessage = e => { if (seq === subscription) appearance(JSON.parse(e.data)).catch(disconnected); };
    events.onerror = reconnect;
    events.onopen = () => refresh(false).catch(disconnected);
  } catch { reconnect(); }
}
connectEvents();
