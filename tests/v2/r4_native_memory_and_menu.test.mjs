import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  detectAgyActivity,
  getNativeMemoryStatus,
  listConversationArtifacts,
  listNativeConversations,
  parseTimestamp,
  readLiveAgyContext,
  readRecentTranscriptTurns,
  searchNativeMemory,
} from '../../lib/agy_native.mjs';
import { consolidateFromNativeSessions } from '../../lib/consolidator.mjs';
import { openMemory } from '../../lib/memory_db.mjs';
import { buildPrompt, craftLiveReaction } from '../../lib/soul_chat.mjs';
import { startSidecar } from '../../sidecars/nekogravity/server.mjs';
import { Patrol, geometry } from '../../sidecars/nekogravity/desktop/patrol.js';

const root = path.resolve(import.meta.dirname, '../..');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-r4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeAgyHome(baseDir, { now = Date.now(), running = true } = {}) {
  const geminiRoot = path.join(baseDir, '.gemini');
  const agyRoot = path.join(geminiRoot, 'antigravity');
  fs.mkdirSync(path.join(agyRoot, 'brain', 'conv-active', '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(agyRoot, 'brain', 'conv-old', '.system_generated', 'logs'), { recursive: true });
  fs.writeFileSync(path.join(geminiRoot, 'GEMINI.md'), '# Global Rules\n## Prefer TypeScript\nAlways test first.\n');
  fs.writeFileSync(
    path.join(agyRoot, 'brain', 'conv-active', 'walkthrough.md'),
    '# Walkthrough\nImplemented native memory bridge safely without sk-1234567890abcdefghijklmnop.\n'
  );
  fs.writeFileSync(
    path.join(agyRoot, 'brain', 'conv-active', '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '请记住这个项目默认用端口 18799 运行桌宠。', ts: now - 3000 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '好的，我记住了。', ts: now - 2000 }),
    ].join('\n') + '\n'
  );

  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT "",
      status TEXT NOT NULL DEFAULT "",
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED,
      chunk_index UNINDEXED,
      chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED,
      last_modified_time UNINDEXED,
      step_count UNINDEXED,
      last_step_created_at UNINDEXED,
      archived UNINDEXED,
      user_step_byte_offsets UNINDEXED,
      agent_step_byte_offsets UNINDEXED,
      title, workspace, project, user_body, agent_body
    );
  `);

  const freshIso = new Date(now - 5000).toISOString().replace('T', ' ').replace('Z', '1234+00:00');
  const staleIso = new Date(now - 600000).toISOString();
  const ins = db.prepare(`
    INSERT INTO conversation_summaries
    (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, not_fully_idle, killed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  ins.run('conv-active', 'NekoGravity R4 开发', '接入 AGY 原生记忆与右键动作选择', 42, freshIso,
    '["file:///F:/demo/NekoGravity"]', running ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', running ? 1 : 0, 0);
  ins.run('conv-stale', 'Stale Running Session', 'old task', 10, staleIso,
    '["file:///F:/demo/Old"]', 'CASCADE_RUN_STATUS_RUNNING', 1, 0);
  ins.run('conv-idle-bg', 'Idle With Daemon', 'background task', 20, freshIso,
    '["file:///F:/demo/Bg"]', 'CASCADE_RUN_STATUS_IDLE', 1, 0);
  ins.run('conv-internal', '__nekogravity_soul_1', 'internal soul chat', 2, freshIso,
    '', 'CASCADE_RUN_STATUS_RUNNING', 1, 0);
  ins.run('conv-old', '前端配色方案', '选定了暖紫星空玻璃风', 15, staleIso,
    '["file:///F:/demo/UI"]', 'CASCADE_RUN_STATUS_IDLE', 0, 0);

  const fts = db.prepare(`
    INSERT INTO conversations_fts
    (conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time, step_count,
     last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets,
     title, workspace, project, user_body, agent_body)
    VALUES (?, 0, 0, 10, ?, 42, ?, 0, '', '', ?, ?, ?, ?, ?)
  `);
  fts.run('conv-active', freshIso, freshIso, 'NekoGravity R4 开发', 'NekoGravity', 'NekoGravity',
    '我们需要接入 AGY 原生记忆和右键选择动作，token=sk-1234567890abcdefghijklmnop', '已完成原生 SQLite FTS5 只读检索模块');
  fts.run('conv-old', staleIso, staleIso, '前端配色方案', 'UI', 'UI',
    '桌面毛玻璃卡片用柔和淡紫色', '已按星夜风格调整按钮和圆角');
  db.close();
  return { geminiRoot, agyRoot, dbPath };
}

function child(args, dir, stdin) {
  return new Promise((resolve, reject) => {
    const p = execFile(process.execPath, args, {
      cwd: root,
      env: { ...process.env, NEKOGRAVITY_DATA_DIR: dir, PLUGIN_DATA: dir },
      timeout: 5000,
    }, (err, out) => (err ? reject(err) : resolve(out)));
    p.stdin.end(stdin);
  });
}

test('lib/agy_native reads AGY summaries, FTS5, artifacts, rules, redacts secrets, and ignores stale/idle/internal activity', t => {
  const base = sandbox(t);
  const now = Date.now();
  const { agyRoot } = createFakeAgyHome(base, { now, running: true });

  assert.ok(parseTimestamp('2026-12-29 07:57:43.5565786+00:00') > 0);

  const act = detectAgyActivity({ agyRoot, now, staleMs: 180000 });
  assert.equal(act.available, true);
  assert.equal(act.active, true);
  assert.equal(act.runningCount, 1);
  assert.equal(act.sessions[0].id, 'conv-active');

  const st = getNativeMemoryStatus({ agyRoot, now });
  assert.equal(st.available, true);
  assert.equal(st.conversationCount, 4); // excludes __nekogravity_
  assert.equal(st.ftsChunkCount, 2);
  assert.equal(st.runningCount, 1);
  const geminiRule = st.rulesFiles.find(r => r.file === 'GEMINI.md');
  assert.equal(geminiRule?.exists, true);
  assert.deepEqual(geminiRule?.headings, ['Global Rules', 'Prefer TypeScript']);

  const listed = listNativeConversations({ agyRoot, limit: 10 });
  assert.ok(listed.every(r => !r.title.startsWith('__nekogravity_')));
  assert.equal(listed.find(r => r.id === 'conv-active')?.hasArtifacts, true);

  const hits = searchNativeMemory('NekoGravity 原生记忆', { agyRoot });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].id, 'conv-active');
  assert.equal(hits[0].source, 'agy_fts');
  assert.ok(!hits[0].snippet.includes('sk-1234567890'));
  assert.deepEqual(hits[0].artifacts, ['walkthrough.md']);

  const arts = listConversationArtifacts('conv-active', { agyRoot });
  assert.equal(arts.length, 1);
  assert.equal(arts[0].name, 'walkthrough.md');
  assert.ok(!arts[0].excerpt.includes('sk-1234567890'));

  // Missing AGY directory degrades cleanly
  const missing = getNativeMemoryStatus({ agyRoot: path.join(base, 'missing') });
  assert.equal(missing.available, false);
  assert.equal(detectAgyActivity({ agyRoot: path.join(base, 'missing') }).active, false);

  // WP1.4: statSync signature cache reuses unchanged DB snapshot and still enforces staleMs, then invalidates on DB update
  const cachedStillActive = detectAgyActivity({ agyRoot, now, staleMs: 180000 });
  assert.equal(cachedStillActive.active, true);
  const cachedStale = detectAgyActivity({ agyRoot, now: now + 300000, staleMs: 180000 });
  assert.equal(cachedStale.active, false);
  const dbMut = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'));
  try {
    dbMut.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE' WHERE conversation_id='conv-active'");
  } finally { dbMut.close(); }
  const afterUpdate = detectAgyActivity({ agyRoot, now, staleMs: 180000 });
  assert.equal(afterUpdate.active, false);
});

test('consolidateFromNativeSessions extracts redacted facts incrementally and soul_chat enriches work prompts', async t => {
  const base = sandbox(t);
  const { agyRoot } = createFakeAgyHome(base, { running: false });
  const store = await openMemory(path.join(base, 'mem'));
  try {
    const first = consolidateFromNativeSessions(store, { agyRoot, maxSessions: 10 });
    assert.ok(first.scanned >= 1);
    assert.equal(first.added, 1);
    assert.match(first.facts[0].text, /18799/);

    const second = consolidateFromNativeSessions(store, { agyRoot, maxSessions: 10 });
    assert.equal(second.added, 0);

    const workPrompt = buildPrompt(store, 'work', 'NekoGravity 原生记忆进展如何', null, { agyRoot });
    assert.match(workPrompt, /native_memory/);
    assert.match(workPrompt, /live_context/);
    assert.match(workPrompt, /NekoGravity R4/);
    const chatPrompt = buildPrompt(store, 'chat', '刚在忙什么呀', null, { agyRoot });
    assert.match(chatPrompt, /live_context/);
    assert.match(chatPrompt, /NekoGravity R4/);
    assert.ok(!chatPrompt.includes('native_memory'));

    const liveCtx = readLiveAgyContext({ agyRoot });
    assert.equal(liveCtx.available, true);
    assert.equal(liveCtx.currentTask?.id, 'conv-active');
    assert.ok(liveCtx.recentTurns.length >= 2);
    assert.ok(liveCtx.rulesSummary.includes('Global Rules'));
    assert.ok(readRecentTranscriptTurns('conv-active', { agyRoot }).length >= 2);

    const head = { liveContext: { ...liveCtx, active: true }, zone: 'head' };
    const headHit = craftLiveReaction({ ...head, seed: 1 });
    assert.equal(headHit.action, 'petting');
    assert.doesNotMatch(headHit.bubble, /NekoGravity/);
    assert.match(craftLiveReaction({ ...head, seed: 5 }).bubble, /NekoGravity/);
    assert.match(craftLiveReaction({ ...head, seed: 1, mentionWork: true }).bubble, /NekoGravity/);
    const doneHit = craftLiveReaction({ liveContext: liveCtx, event: 'work_done' });
    assert.equal(doneHit.action, 'happy');
    assert.match(doneHit.bubble, /NekoGravity/);
  } finally {
    store.close();
  }
});

test('server syncs AGY working state from native DB automatically, exposes native memory APIs, and persists petPrefs', async t => {
  const base = sandbox(t);
  const dir = path.join(base, 'data');
  const desktop = path.join(base, 'desktop');
  fs.mkdirSync(desktop);
  const { agyRoot, dbPath } = createFakeAgyHome(base, { running: true });

  const app = await startSidecar({
    dir,
    desktop,
    watch: false,
    native: false,
    agyRoot,
    pollNative: true,
    rpc: { online: false },
  });
  try {
    const post = async (route, body = {}, expected = 200) => {
      const res = await fetch(`http://127.0.0.1:${app.port}/api/${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, expected, route);
      return res.json();
    };

    // Native DB running session syncs active=true and liveContext immediately on startup
    const st1 = await post('status');
    assert.equal(st1.activity.active, true);
    assert.equal(st1.activity.source, 'native_db');
    assert.equal(st1.activity.runningCount, 1);
    assert.equal(st1.liveContext.currentTask?.id, 'conv-active');

    // A work announcement or an explicit pat must not consume a tap slot.
    const source = crypto.randomUUID();
    for (let i = 1; i <= 10; i++) {
      if (i === 3) await post('pet/interact', { partition: 'chat', event: 'pet' });
      const pose = i === 2 ? 'spit_proud' : 'petting';
      const tap = await post('pet/interact', { partition: 'chat', zone: 'head', pose, event: 'tap', source });
      assert.equal(tap.action, pose);
      assert.equal(tap.bubble.includes('NekoGravity'), i % 5 === 0);
      assert.equal(tap.active, true);
      const { pet } = await post('status', { partition: 'chat' });
      assert.equal(pet.id, tap.petId);
      assert.equal(pet.source, source);
      assert.ok(Number.isSafeInteger(pet.tapAt));
      assert.equal(pet.action, pose);
      assert.equal(pet.bubble, tap.bubble);
    }

    // Native memory endpoints work end-to-end
    const nativeStatus = await post('agy/memory/status');
    assert.equal(nativeStatus.available, true);
    assert.equal(nativeStatus.ftsChunkCount, 2);

    const searchRes = await post('agy/memory/search', { query: 'NekoGravity' });
    assert.ok(searchRes.length >= 1);
    assert.equal(searchRes[0].id, 'conv-active');

    const artRes = await post('agy/memory/artifacts', { conversation_id: 'conv-active' });
    assert.equal(artRes.length, 1);

    const syncRes = await post('agy/memory/sync', { max_sessions: 5 });
    assert.equal(syncRes.added, 1);

    const imported = await post('agy/memory/import', { partition: 'work', text: '手工收藏的 AGY 重要决策' });
    assert.equal(imported.text, '手工收藏的 AGY 重要决策');

    // petPrefs persist without breaking settings contract
    const settingsOut = await post('settings', { activityLevel: 'lively', petHeight: 380, muted: true });
    assert.deepEqual(settingsOut, { activityLevel: 'lively', autoMemory: true });
    const st2 = await post('status');
    assert.deepEqual(st2.petPrefs, { height: 380, muted: true });

    // Hook keepalive event works smoothly
    const hookOut = await child(
      ['hooks/activity.mjs', '--phase', 'work'],
      dir,
      JSON.stringify({ hookEventName: 'PostToolUse', conversation_id: 'conv-hook' })
    );
    assert.deepEqual(JSON.parse(hookOut), {});
    const stHook = await post('status');
    assert.equal(stHook.activity.active, true);
    assert.equal(stHook.activity.source, 'hook');

    // Stop running session in DB -> transitions back when idle hook fires
    const db = new DatabaseSync(dbPath);
    db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0");
    db.close();
    await post('pet/activity', { phase: 'idle' });
    await new Promise(r => setTimeout(r, 1200));
    const stIdle = await post('status');
    assert.equal(stIdle.activity.active, false);
  } finally {
    await app.close();
  }
});

test('Patrol holdAction locks manual pose against AGY working, releases on auto, and resetHome returns to primary floor', () => {
  const frame = geometry([{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }], 1, 1);
  const manifest = {
    canvas: { width: 512, height: 768, cx: 256, feetY: 716, refHeight: 540 },
    clips: {
      idle: { frames: 48, fps: 24, duration: 2, loop: true, bodyBox: [64, 176, 384, 540] },
      working: { frames: 48, fps: 24, duration: 2, loop: true, bodyBox: [64, 176, 384, 540] },
      happy: { frames: 48, fps: 24, duration: 2, loop: true, bodyBox: [64, 176, 384, 540] },
      sleeping: { frames: 48, fps: 24, duration: 2, loop: true, bodyBox: [64, 176, 384, 540] },
      sleep_enter: { frames: 96, fps: 24, duration: 4, loop: false, bodyBox: [64, 176, 384, 540] },
      sleep_wake: { frames: 96, fps: 24, duration: 4, loop: false, bodyBox: [64, 176, 384, 540] },
      walk: { frames: 48, fps: 24, duration: 2, loop: true, stridePx: 200, bodyBox: [64, 176, 384, 540] },
    },
  };
  const actor = new Patrol(frame, manifest, 320);

  // Manual pose holds even when AGY working arrives
  actor.holdAction('happy', 60);
  assert.equal(actor.state, 'happy');
  assert.equal(actor.manualHolding, true);
  actor.setAgyWorking(true);
  assert.equal(actor.state, 'happy');

  // Releasing lock to auto immediately syncs back to working
  actor.holdAction('auto');
  assert.equal(actor.manualHolding, false);
  assert.equal(actor.state, 'working');

  // Sleeping action plays sleep_enter transition first
  actor.holdAction('sleeping', 180);
  assert.equal(actor.state, 'sleep_enter');

  // Move off home and resetHome brings pet back to primary floor working pose
  actor.x = 120;
  actor.dock = -1;
  actor.resetHome();
  assert.equal(actor.dock, 0);
  assert.ok(Math.abs(actor.x - 1920 * 0.77) < 2);
  assert.equal(actor.state, 'working');
});

test('desktop preload/main allow pet/interact & mode, forbid external browser popups, and all UI copy uses 背包 instead of 肚兜', () => {
  const preload = fs.readFileSync(path.join(root, 'sidecars/nekogravity/desktop/preload.cjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'sidecars/nekogravity/desktop/main.mjs'), 'utf8');
  const companion = fs.readFileSync(path.join(root, 'sidecars/nekogravity/desktop/companion.js'), 'utf8');
  const panelHtml = fs.readFileSync(path.join(root, 'sidecars/nekogravity/panel/index.html'), 'utf8');
  const panelJs = fs.readFileSync(path.join(root, 'sidecars/nekogravity/panel/panel.js'), 'utf8');

  for (const token of ["'settings'", "'pet/interact'", "'mode'", "'hide-for'"]) {
    assert.ok(preload.includes(token), `preload missing ${token}`);
    assert.ok(main.includes(token), `main missing ${token}`);
  }
  assert.ok(!main.includes('openExternal'), 'desktop pet must not pop open external browser');
  assert.ok(!preload.includes('open-panel'), 'preload should return to AGY sidecar instead of opening browser');
  assert.ok(preload.includes('returnToSidecar'));

  for (const [name, content] of [['companion.js', companion], ['panel/index.html', panelHtml], ['panel/panel.js', panelJs]]) {
    assert.ok(!content.includes('肚兜'), `${name} still contains 肚兜`);
    assert.ok(content.includes('背包'), `${name} should use 背包`);
  }
  assert.ok(!panelHtml.includes('memory-native'), 'panel should not expose raw AGY memory search admin console');
});

test('WP2: sidecar ignores internal chat CID activity, persists chat history/model, and emits panel-only proactive bubbles by activityLevel', async t => {
  const base = sandbox(t);
  const dir = path.join(base, 'data');
  const desktop = path.join(base, 'desktop');
  fs.mkdirSync(desktop);
  const { agyRoot } = createFakeAgyHome(base, { running: false });

  let registeredCidHook = null;
  let nextInternalCid = 'soul-cid-001';
  const fakeRpc = {
    online: true,
    onInternalCid(fn) { registeredCidHook = fn; },
    async getStatus() { return {}; },
    async retrieveUserQuotaSummary() { return { groups: [] }; },
    async listConversations() { return []; },
    async prompt(_text, _session, opts) {
      registeredCidHook?.(nextInternalCid);
      return { reply_text: `收到(${opts?.model || 'flash_lite'})`, action: 'happy' };
    },
  };

  let app = await startSidecar({
    dir, desktop, watch: false, native: false, agyRoot, pollNative: true, rpc: fakeRpc,
    longWorkMs: 80, minWorkMs: 25, announceCooldownMs: 0, doneCooldownMs: 0,
  });
  const sseAbort = new AbortController();
  let reader = null;
  try {
    const post = async (route, body = {}, expected = 200) => {
      const res = await fetch(`http://127.0.0.1:${app.port}/api/${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, expected, route);
      return res.json();
    };

    // Chat persists history and registers internal CID
    await post('settings', { chatModel: 'flash' });
    const r1 = await post('chat', { partition: 'chat', text: '今天天气不错' });
    assert.equal(r1.reply_text, '收到(flash)');
    const hist1 = await post('chat/history', { partition: 'chat' });
    assert.equal(hist1.items.length, 2);
    assert.equal(hist1.items[0].text, '今天天气不错');
    assert.equal(hist1.items[1].text, '收到(flash)');

    // Activity hook with the internal chat CID must be ignored (no false working state)
    const ignored = await post('pet/activity', { phase: 'work', cid: nextInternalCid });
    assert.equal(ignored.ignored, true);
    assert.equal(ignored.active, false);

    // Clear history works per partition
    const cleared = await post('chat/clear', { partition: 'chat' });
    assert.equal(cleared.cleared, 2);
    assert.deepEqual((await post('chat/history', { partition: 'chat' })).items, []);

    // Connect a panel-only SSE client (live.active is false) to test proactive work bubbles
    const sse = await fetch(`http://127.0.0.1:${app.port}/api/events?partition=chat`, { signal: sseAbort.signal });
    reader = sse.body.getReader();
    await reader.read(); // initial snapshot

    // quiet: silent on both work_start and work_done
    await post('settings', { activityLevel: 'quiet' });
    const quietPetId = (await post('status', { partition: 'chat' })).pet.id;
    await post('pet/activity', { phase: 'work', cid: 'user-work-1' });
    await new Promise(r => setTimeout(r, 100));
    await post('pet/activity', { phase: 'idle', cid: 'user-work-1' });
    assert.equal((await post('status', { partition: 'chat' })).pet.id, quietPetId);

    // balanced: silent on work_start, silent on short work_done, speaks on long work_done
    await post('settings', { activityLevel: 'balanced' });
    const balPetId = (await post('status', { partition: 'chat' })).pet.id;
    await post('pet/activity', { phase: 'work', cid: 'user-work-2' });
    assert.equal((await post('status', { partition: 'chat' })).pet.id, balPetId);
    await new Promise(r => setTimeout(r, 100));
    await post('pet/activity', { phase: 'idle', cid: 'user-work-2' });
    const afterBalDone = await post('status', { partition: 'chat' });
    assert.notEqual(afterBalDone.pet.id, balPetId);
    assert.equal(afterBalDone.pet.workAnnouncement, true);
    assert.ok(afterBalDone.pet.bubble.length > 0);

    // lively: speaks on both work_start and work_done
    await post('settings', { activityLevel: 'lively' });
    const livPetId = (await post('status', { partition: 'chat' })).pet.id;
    await post('pet/activity', { phase: 'work', cid: 'user-work-3' });
    const afterLivStart = await post('status', { partition: 'chat' });
    assert.notEqual(afterLivStart.pet.id, livPetId);
    assert.equal(afterLivStart.pet.action, 'working');
    assert.ok(afterLivStart.pet.bubble.length > 0);
    await new Promise(r => setTimeout(r, 40));
    await post('pet/activity', { phase: 'idle', cid: 'user-work-3' });
    const afterLivDone = await post('status', { partition: 'chat' });
    assert.notEqual(afterLivDone.pet.id, afterLivStart.pet.id);
    assert.equal(afterLivDone.pet.action, 'happy');
    assert.ok(afterLivDone.pet.bubble.length > 0);
  } finally {
    sseAbort.abort();
    await reader?.cancel().catch(() => {});
    await app.close();
  }
});
