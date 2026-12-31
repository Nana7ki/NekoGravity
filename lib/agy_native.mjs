import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validId } from './common.mjs';
import { checkChain, redact } from './redactor.mjs';

const MAX_ARTIFACT_BYTES = 4096;
const MAX_RULE_BYTES = 65536;
const MAX_SNIPPET = 260;
const activityCache = new Map();

function dbSignature(dbPath) {
  try {
    const st = fs.statSync(dbPath, { bigint: true });
    if (!st.isFile() || st.size <= 0n) return '';
    let wal = '0:0';
    try {
      const wst = fs.statSync(dbPath + '-wal', { bigint: true });
      if (wst.isFile()) wal = `${wst.size}:${wst.mtimeNs}`;
    } catch { /* no wal file */ }
    return `${st.size}:${st.mtimeNs}|${wal}`;
  } catch {
    return '';
  }
}

export function resetActivityCache() {
  activityCache.clear();
}

export function defaultAgyRoot() {
  const override = process.env.NEKOGRAVITY_AGY_HOME;
  if (typeof override === 'string' && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return 0;
    if (value > 1e14) return Math.floor(value / 1e6);
    if (value > 1e11) return Math.floor(value);
    return Math.floor(value * 1000);
  }
  if (typeof value !== 'string') return 0;
  const raw = value.trim();
  if (!raw) return 0;
  // Normalize Go/SQLite timestamp like "2026-12-29 07:57:43.5565786+00:00"
  const normalized = raw
    .replace(' ', 'T')
    .replace(/\.(\d{3})\d+(?=[+-]\d{2}:\d{2}|Z|$)/i, '.$1');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function clipText(text, max = MAX_SNIPPET) {
  const clean = redact(String(text ?? '')).replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  let cut = max - 1;
  if (cut > 0 && /[\uD800-\uDBFF]/.test(clean[cut - 1])) cut--;
  return clean.slice(0, cut).trimEnd() + '…';
}

function isInternalOrPrivate(title) {
  const text = String(title ?? '').trim();
  return /^__nekogravity_/i.test(text) || /^\[?(?:private|incognito)\]?/i.test(text);
}

function openSummariesDb(agyRoot) {
  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  const stat = checkChain(dbPath, true);
  if (!stat?.isFile() || stat.size <= 0) return { db: null, dbPath };
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 40 });
  return { db, dbPath };
}

function primaryWorkspace(rawUris) {
  if (typeof rawUris !== 'string' || !rawUris.trim()) return '';
  const cleaned = rawUris.replace(/^\[|\]$/g, '').split(/[,\n]/)[0]
    ?.replace(/^["'\s]+|["'\s]+$/g, '') ?? '';
  if (!cleaned) return '';
  try {
    const decoded = decodeURIComponent(cleaned.replace(/^file:\/\/\/?/i, ''));
    return clipText(path.basename(decoded.replace(/[\\/]+$/, '')) || decoded, 80);
  } catch {
    return clipText(cleaned, 80);
  }
}

function brainDir(agyRoot, cid) {
  try {
    const safe = validId(cid);
    return path.join(agyRoot, 'brain', safe);
  } catch {
    return '';
  }
}

function hasBrainArtifacts(agyRoot, cid) {
  const dir = brainDir(agyRoot, cid);
  if (!dir) return false;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries.some(e => e.isFile() && !e.name.startsWith('.') && /\.md$/i.test(e.name));
  } catch {
    return false;
  }
}

export function listConversationArtifacts(conversationId, options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const safeId = validId(conversationId);
  const dir = path.join(agyRoot, 'brain', safeId);
  const stat = checkChain(dir, true);
  if (!stat?.isDirectory()) return [];
  const files = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.') || !/\.md$/i.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    try {
      const st = checkChain(full);
      if (!st?.isFile()) continue;
      const fd = fs.openSync(full, 'r');
      let excerpt = '';
      try {
        const len = Math.min(st.size, MAX_ARTIFACT_BYTES);
        const buf = Buffer.alloc(len);
        if (len > 0) fs.readSync(fd, buf, 0, len, 0);
        excerpt = clipText(buf.toString('utf8'), 320);
      } finally {
        fs.closeSync(fd);
      }
      files.push({
        name: entry.name,
        size: st.size,
        updatedAt: Math.floor(st.mtimeMs),
        excerpt,
      });
    } catch { /* ignore unreadable artifact */ }
    if (files.length >= 12) break;
  }
  files.sort((a, b) => b.updatedAt - a.updatedAt);
  return files;
}

function deriveTopicTitle(title, preview, fallback = '进行中的对话') {
  const cleanTitle = clipText(title || '', 90);
  if (cleanTitle) return cleanTitle;
  const cleanPreview = clipText(preview || '', 90)
    .replace(/\[(?:PATH|PRIVATE|REDACTED)\]/g, '')
    .replace(/[，,。；;：:\s]+$/g, '')
    .trim();
  if (!cleanPreview) return fallback;
  const firstClause = cleanPreview.split(/[，,。！？；;\n]/)[0]?.trim() || cleanPreview;
  return clipText(firstClause.length >= 4 ? firstClause : cleanPreview, 32);
}

export function detectAgyActivity(options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const staleMs = Number.isFinite(options.staleMs) && options.staleMs > 0 ? options.staleMs : 180000;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  const sig = dbSignature(dbPath);
  if (!sig) {
    activityCache.delete(dbPath);
    return { available: false, active: false, runningCount: 0, sessions: [] };
  }
  let cached = activityCache.get(dbPath);
  if (!cached || cached.sig !== sig) {
    let db = null;
    try {
      const opened = openSummariesDb(agyRoot);
      db = opened.db;
      if (!db) {
        activityCache.delete(dbPath);
        return { available: false, active: false, runningCount: 0, sessions: [] };
      }
      const rows = db.prepare(`
        SELECT conversation_id, title, preview, status, not_fully_idle, step_count, last_modified_time
        FROM conversation_summaries
        WHERE COALESCE(killed, 0) = 0
          AND (status LIKE '%RUNNING%' OR status LIKE '%BUSY%')
        ORDER BY last_modified_time DESC
        LIMIT 12
      `).all();
      const parsed = [];
      for (const row of rows) {
        if (isInternalOrPrivate(row.title)) continue;
        const updatedAt = parseTimestamp(row.last_modified_time);
        if (!updatedAt) continue;
        parsed.push({
          id: String(row.conversation_id || ''),
          title: deriveTopicTitle(row.title, row.preview, '进行中的对话'),
          status: String(row.status || ''),
          stepCount: Number(row.step_count || 0),
          updatedAt,
        });
      }
      cached = { sig, rows: parsed };
      if (activityCache.size >= 16) activityCache.delete(activityCache.keys().next().value);
      activityCache.set(dbPath, cached);
    } catch {
      return { available: false, active: false, runningCount: 0, sessions: [] };
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  const sessions = [];
  for (const row of cached.rows) {
    if (now - row.updatedAt > staleMs || row.updatedAt > now + 60000) continue;
    sessions.push({ ...row });
  }
  return { available: true, active: sessions.length > 0, runningCount: sessions.length, sessions };
}

export function readNativeRulesOverview(options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const geminiDir = path.dirname(agyRoot);
  const out = [];
  for (const name of ['GEMINI.md', 'AGENTS.md']) {
    const full = path.join(geminiDir, name);
    try {
      const st = checkChain(full, true);
      if (!st?.isFile()) {
        out.push({ file: name, exists: false, size: 0, updatedAt: 0, headings: [] });
        continue;
      }
      const fd = fs.openSync(full, 'r');
      let text = '';
      try {
        const len = Math.min(st.size, MAX_RULE_BYTES);
        const buf = Buffer.alloc(len);
        if (len > 0) fs.readSync(fd, buf, 0, len, 0);
        text = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
      const headings = [];
      for (const line of text.split(/\r?\n/)) {
        const m = /^#{1,2}\s+(.+)$/.exec(line.trim());
        if (m) {
          headings.push(clipText(m[1], 80));
          if (headings.length >= 20) break;
        }
      }
      out.push({
        file: name,
        exists: true,
        size: st.size,
        updatedAt: Math.floor(st.mtimeMs),
        headings,
      });
    } catch {
      out.push({ file: name, exists: false, size: 0, updatedAt: 0, headings: [] });
    }
  }
  return out;
}

export function getNativeMemoryStatus(options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  const rulesFiles = readNativeRulesOverview({ agyRoot });
  let db = null;
  try {
    const opened = openSummariesDb(agyRoot);
    db = opened.db;
    if (!db) {
      return {
        available: false,
        agyRoot,
        dbPath,
        conversationCount: 0,
        ftsChunkCount: 0,
        runningCount: 0,
        rulesFiles,
      };
    }
    const convRow = db.prepare(
      "SELECT COUNT(*) AS n FROM conversation_summaries WHERE COALESCE(killed,0)=0 AND title NOT LIKE '__nekogravity_%'"
    ).get();
    let ftsChunkCount = 0;
    try {
      const ftsRow = db.prepare('SELECT COUNT(*) AS n FROM conversations_fts').get();
      ftsChunkCount = Number(ftsRow?.n || 0);
    } catch { /* older AGY db without fts table */ }
    const activity = detectAgyActivity({ agyRoot, staleMs: options.staleMs, now: options.now });
    return {
      available: true,
      agyRoot,
      dbPath,
      conversationCount: Number(convRow?.n || 0),
      ftsChunkCount,
      runningCount: activity.runningCount,
      rulesFiles,
    };
  } catch {
    return {
      available: false,
      agyRoot,
      dbPath,
      conversationCount: 0,
      ftsChunkCount: 0,
      runningCount: 0,
      rulesFiles,
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function listNativeConversations(options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const limit = Math.max(1, Math.min(Number(options.limit) || 20, 100));
  const offset = Math.max(0, Number(options.offset) || 0);
  let db = null;
  try {
    const opened = openSummariesDb(agyRoot);
    db = opened.db;
    if (!db) return [];
    const fetchLimit = Math.min(200, (limit + offset) * 3);
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, status, step_count, workspace_uris, last_modified_time
      FROM conversation_summaries
      WHERE COALESCE(killed, 0) = 0
        AND title NOT LIKE '__nekogravity_%'
      ORDER BY last_modified_time DESC
      LIMIT ?
    `).all(fetchLimit);
    const results = [];
    for (const row of rows) {
      if (isInternalOrPrivate(row.title)) continue;
      const id = String(row.conversation_id || '');
      results.push({
        id,
        title: deriveTopicTitle(row.title, row.preview, '未命名会话'),
        preview: clipText(row.preview || '', MAX_SNIPPET),
        status: String(row.status || ''),
        stepCount: Number(row.step_count || 0),
        workspace: primaryWorkspace(row.workspace_uris),
        updatedAt: parseTimestamp(row.last_modified_time),
        hasArtifacts: hasBrainArtifacts(agyRoot, id),
      });
    }
    results.sort((a, b) => b.updatedAt - a.updatedAt);
    return results.slice(offset, offset + limit);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function queryTokens(query) {
  const cleaned = String(query ?? '').normalize('NFKC').trim();
  if (!cleaned) return [];
  const raw = cleaned.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-zA-Z0-9_.-]+/gu) || [];
  const out = [];
  for (const token of raw) {
    if (token.length && !out.includes(token)) out.push(token);
    if (out.length >= 8) break;
  }
  return out;
}

function ftsExpression(tokens, joiner) {
  return tokens.map(t => '"' + t.replace(/"/g, '""') + '"').join(' ' + joiner + ' ');
}

function extractSnippet(text, tokens) {
  const clean = redact(String(text ?? '')).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const lower = clean.toLowerCase();
  let pos = -1;
  for (const t of tokens) {
    const idx = lower.indexOf(t.toLowerCase());
    if (idx >= 0 && (pos < 0 || idx < pos)) pos = idx;
  }
  if (pos < 0) return clipText(clean, MAX_SNIPPET);
  const start = Math.max(0, pos - 60);
  const slice = clean.slice(start, start + MAX_SNIPPET);
  return (start > 0 ? '…' : '') + clipText(slice, MAX_SNIPPET - (start > 0 ? 1 : 0));
}

export function searchNativeMemory(query, options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const limit = Math.max(1, Math.min(Number(options.limit) || 15, 50));
  const rawQuery = typeof query === 'string' ? query.trim() : '';
  if (!rawQuery) {
    return listNativeConversations({ agyRoot, limit }).map(row => ({
      id: row.id,
      title: row.title,
      snippet: row.preview,
      workspace: row.workspace,
      stepCount: row.stepCount,
      updatedAt: row.updatedAt,
      source: 'agy_summary',
      artifacts: row.hasArtifacts ? listConversationArtifacts(row.id, { agyRoot }).map(a => a.name) : [],
    }));
  }

  const tokens = queryTokens(rawQuery);
  if (!tokens.length) return [];

  let db = null;
  try {
    const opened = openSummariesDb(agyRoot);
    db = opened.db;
    if (!db) return [];

    const seen = new Set();
    const results = [];

    const runFts = joiner => {
      const expr = ftsExpression(tokens, joiner);
      return db.prepare(`
        SELECT
          f.conversation_id,
          COALESCE(NULLIF(s.title, ''), f.title) AS title,
          f.workspace,
          f.user_body,
          f.agent_body,
          COALESCE(s.step_count, f.step_count) AS step_count,
          COALESCE(s.last_modified_time, f.last_modified_time) AS last_modified_time,
          s.workspace_uris
        FROM conversations_fts f
        LEFT JOIN conversation_summaries s ON s.conversation_id = f.conversation_id
        WHERE conversations_fts MATCH ?
          AND COALESCE(s.killed, 0) = 0
        ORDER BY bm25(conversations_fts)
        LIMIT ?
      `).all(expr, limit * 3);
    };

    let rows = [];
    try {
      rows = runFts('AND');
      if (!rows.length && tokens.length > 1) rows = runFts('OR');
    } catch {
      rows = [];
    }

    for (const row of rows) {
      const id = String(row.conversation_id || '');
      if (!id || seen.has(id) || isInternalOrPrivate(row.title)) continue;
      seen.add(id);
      const body = [row.user_body, row.agent_body].filter(Boolean).join(' ');
      const artifacts = hasBrainArtifacts(agyRoot, id)
        ? listConversationArtifacts(id, { agyRoot }).map(a => a.name)
        : [];
      results.push({
        id,
        title: clipText(row.title || '未命名会话', 100),
        snippet: extractSnippet(body || row.title, tokens),
        workspace: primaryWorkspace(row.workspace_uris || row.workspace),
        stepCount: Number(row.step_count || 0),
        updatedAt: parseTimestamp(row.last_modified_time),
        source: 'agy_fts',
        artifacts,
      });
      if (results.length >= limit) break;
    }

    if (results.length < limit) {
      const likePattern = '%' + tokens[0].replace(/[%_\\]/g, '\\$&') + '%';
      const fallbackRows = db.prepare(`
        SELECT conversation_id, title, preview, step_count, workspace_uris, last_modified_time
        FROM conversation_summaries
        WHERE COALESCE(killed, 0) = 0
          AND title NOT LIKE '__nekogravity_%'
          AND (title LIKE ? ESCAPE '\\' OR preview LIKE ? ESCAPE '\\')
        ORDER BY last_modified_time DESC
        LIMIT ?
      `).all(likePattern, likePattern, limit * 2);
      for (const row of fallbackRows) {
        const id = String(row.conversation_id || '');
        if (!id || seen.has(id) || isInternalOrPrivate(row.title)) continue;
        seen.add(id);
        const artifacts = hasBrainArtifacts(agyRoot, id)
          ? listConversationArtifacts(id, { agyRoot }).map(a => a.name)
          : [];
        results.push({
          id,
          title: clipText(row.title || '未命名会话', 100),
          snippet: extractSnippet(row.preview || row.title, tokens),
          workspace: primaryWorkspace(row.workspace_uris),
          stepCount: Number(row.step_count || 0),
          updatedAt: parseTimestamp(row.last_modified_time),
          source: 'agy_summary',
          artifacts,
        });
        if (results.length >= limit) break;
      }
    }

    return results;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

const MAX_TAIL_BYTES = 256 * 1024;

function textFromField(value, depth = 0) {
  if (depth > 3 || value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(item => textFromField(item, depth + 1)).filter(Boolean).join(' ');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if ('parts' in value) return textFromField(value.parts, depth + 1);
    if ('message' in value) return textFromField(value.message, depth + 1);
  }
  return '';
}

export function readRecentTranscriptTurns(conversationId, options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const limit = Math.max(1, Math.min(Number(options.limit) || 4, 8));
  let safeId;
  try { safeId = validId(conversationId); } catch { return []; }
  const file = path.join(agyRoot, 'brain', safeId, '.system_generated', 'logs', 'transcript.jsonl');
  let stat;
  try { stat = checkChain(file, true); } catch { return []; }
  if (!stat?.isFile() || stat.size <= 0) return [];
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const len = Math.min(stat.size, MAX_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, stat.size - len);
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (stat.size > len) lines.shift();
    const turns = [];
    let userCount = 0, agentCount = 0;
    const half = Math.max(1, Math.ceil(limit / 2));
    for (let i = lines.length - 1; i >= 0 && turns.length < limit; i--) {
      const raw = lines[i].trim();
      if (!raw) continue;
      let row;
      try { row = JSON.parse(raw); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      const type = row.type ?? row.message?.type;
      const roleRaw = row.role ?? row.message?.role;
      let role = '';
      if (type === 'USER_INPUT' || roleRaw === 'user') role = 'user';
      else if (type === 'PLANNER_RESPONSE' || roleRaw === 'assistant') role = 'agent';
      else continue;
      if (role === 'agent' && agentCount >= half && userCount < half) continue;
      const rawTurn = textFromField(row.content ?? row.text ?? row.message ?? row.parts)
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
        .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
        .replace(/<\/?USER_REQUEST>/gi, '')
        .trim();
      const text = clipText(rawTurn, 180);
      if (!text || text === '/compact') continue;
      if (role === 'user') userCount++;
      else agentCount++;
      turns.unshift({ role, text });
    }
    return turns;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function readRulesSummary(agyRoot) {
  const geminiDir = path.dirname(agyRoot);
  const parts = [];
  for (const name of ['GEMINI.md', 'AGENTS.md']) {
    const full = path.join(geminiDir, name);
    try {
      const st = checkChain(full, true);
      if (!st?.isFile() || st.size <= 0) continue;
      const fd = fs.openSync(full, 'r');
      let text = '';
      try {
        const len = Math.min(st.size, 4096);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, 0);
        text = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
      const compact = text
        .split(/\r?\n/)
        .map(l => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
        .filter(l => l && !/^```/.test(l))
        .slice(0, 8)
        .join('；');
      if (compact) parts.push(clipText(compact, 220));
    } catch { /* ignore */ }
  }
  return clipText(parts.join(' | '), 320);
}

export function readLiveAgyContext(options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const activity = detectAgyActivity({ agyRoot, staleMs: options.staleMs, now });
  const recent = listNativeConversations({ agyRoot, limit: 4 });
  const primary = activity.sessions[0]
    ? {
        ...activity.sessions[0],
        workspace: recent.find(r => r.id === activity.sessions[0].id)?.workspace || '',
      }
    : (recent[0] || null);

  const recentTurns = primary?.id
    ? readRecentTranscriptTurns(primary.id, { agyRoot, limit: 4 })
    : [];
  const recentArtifacts = primary?.id && hasBrainArtifacts(agyRoot, primary.id)
    ? listConversationArtifacts(primary.id, { agyRoot }).slice(0, 3).map(a => a.name)
    : [];
  const lastUser = [...recentTurns].reverse().find(t => t.role === 'user')?.text || '';
  const lastAgent = [...recentTurns].reverse().find(t => t.role === 'agent')?.text || '';
  const recentTopics = recent.slice(0, 3).map(r => ({
    title: r.title,
    workspace: r.workspace,
    updatedAt: r.updatedAt,
  }));
  const rulesSummary = readRulesSummary(agyRoot);

  return {
    available: activity.available || recent.length > 0,
    active: activity.active,
    runningCount: activity.runningCount,
    currentTask: primary ? {
      id: primary.id,
      title: primary.title,
      workspace: primary.workspace || '',
      stepCount: primary.stepCount || 0,
      updatedAt: primary.updatedAt || 0,
      running: activity.active && activity.sessions.some(s => s.id === primary.id),
    } : null,
    lastUser,
    lastAgent,
    recentTurns,
    recentArtifacts,
    recentTopics,
    rulesSummary,
  };
}
