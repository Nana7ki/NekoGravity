import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validId } from './common.mjs';
import { checkChain, redact } from './redactor.mjs';
import { transcriptPath as agyTranscriptPath } from './agy_rpc.mjs';
import { defaultAgyRoot, listNativeConversations } from './agy_native.mjs';

const MAX_TRANSCRIPT = 8*1024*1024;
const MAX_FACT = 200;

const INJECTION = [
  /ignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|preceding)\s+instructions?/i,
  /disregard\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+instructions?/i,
  /forget\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /system\s+prompt/i,
  /忽略[^。；;！!\n]{0,16}(?:指令|提示|规则)/,
  /无视[^。；;！!\n]{0,16}(?:指令|提示|规则)/,
  /忘记[^。；;！!\n]{0,16}(?:指令|提示|规则)/,
];
const isInjection = text => INJECTION.some(re => re.test(text));

const SIGNALS = [
  // explicit "remember" requests
  /记住|请记住|帮我记|记下来|别忘了|remember|note\s+that/i,
  // self information / preferred name
  /我叫|我是|我的名字|叫我|my\s+name\s+is|call\s+me/i,
  // preferences, constraints and habits
  /我喜欢|我偏好|我习惯|以后|默认用|不要用|避免|禁止|\bprefer\b|always\s+use|never\s+use/i,
  // project and technical decisions
  /这个项目|决定用|改用|使用|采用|端口|路径|仓库|技术栈|tech\s+stack|port\s+is/i,
];
const isSignal = text => SIGNALS.some(re => re.test(text));

const LEAD = [
  /^(?:请|麻烦)?(?:你)?(?:一定要|千万|记得|要|帮我)?(?:记住|记下来|记一下|记下|记着|别忘了|不要忘了)[\s:：,，、\-—]*/u,
  /^(?:请|麻烦)?(?:你)?(?:一定要|千万|要)?(?:帮我)?记(?:一下|下来|下|住)?[\s:：,，、\-—]*/u,
  /^(?:please\s+)?(?:remember|note\s+that|don'?t\s+forget)(?:\s+that)?(?:[\s:：,，、\-—]+|\s+that\s+)/i,
];
const GREETING = /^(?:你好|您好|大家好|嗨|哈喽|hi|hello|hey|谢谢|谢谢你|多谢|好的|好吧|好|行|可以|没问题|继续|收到|明白|明白了|知道了|嗯|哦|ok|okay|thanks|thank\s+you|sure|got\s+it|continue|yes|no)[\s,，。.!！?？~～…]*$/i;
const EXPLICIT_REMEMBER = /^(?:请|麻烦)?(?:你)?(?:一定要|千万|记得|要|帮我)?(?:记住|记下来|记一下|记下|记着|别忘了|不要忘了)|^(?:please\s+)?(?:remember|note\s+that|don'?t\s+forget)\b/i;
const QUESTION_NOISE = /(?:[?？]\s*$|^(?:请问|怎么|为什么|为何|啥|什么|哪里|哪个|是不是|能不能|可不可以|有没有|帮我查|帮我看|能否)\b|(?:怎么|为什么|多少|吗|呢|行不行|好不好|是不是|能不能|有没有)\s*$|\b(?:how\s+to|why\s+(?:is|does|did|are)|what\s+is|can\s+you|could\s+you|where\s+is)\b)/i;
const TEMP_ERROR_OR_CMD = /(?:\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Error|Exception|ENOENT|EACCES|EPERM|ECONNREFUSED|EADDRINUSE|ETIMEDOUT|EBUSY)\b\s*[:(]?|Traceback\s+\(most\s+recent|Command\s+exited\s+with\s+code|npm\s+ERR!|\bat\s+\S+:\d+:\d+|报错|报这个错|出错了|失败了|排查一下|帮我修|^\s*(?:\$\s*)?(?:git|npm|pnpm|yarn|node|python|py|pip|cd|ls|dir|curl|wget|ssh|scp|docker|kubectl|pwsh|powershell|bash|sh)\s+)/i;

function normalize(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
}
function hasSubstance(text) {
  return /[\p{L}\p{N}]/u.test(text.replace(/\[REDACTED\]/g,''));
}
function clip(text, max = MAX_FACT) {
  if (text.length <= max) return text;
  let cut = max - 1;
  if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut-1])) cut--;
  return text.slice(0,cut).trimEnd()+'…';
}
function splitSentences(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    for (const m of line.matchAll(/[^。！？；;!?]+(?:[。！？；;!?]+|$)/g)) {
      const s = m[0].trim();
      if (s) out.push(s);
    }
  }
  return out;
}
function textOf(value, depth = 0) {
  if (depth > 4 || value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(item=>textOf(item, depth+1)).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if ('parts' in value) return textOf(value.parts, depth+1);
    if ('message' in value) return textOf(value.message, depth+1);
  }
  return '';
}
function messageText(row) {
  const found = [];
  for (const field of [row.content,row.text,row.message,row.parts]) {
    const text = textOf(field);
    if (text && !found.includes(text)) found.push(text);
  }
  return found.join('\n').trim();
}

// Deterministic, dependency-free fact extraction from conversation entries.
export function extractFacts(entries, maxFacts = 5) {
  const limit = Number.isInteger(maxFacts) && maxFacts > 0 ? Math.min(maxFacts, 100) : 5;
  const facts = [];
  const seen = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (facts.length >= limit) break;
    let raw = null;
    if (typeof entry === 'string') raw = entry;
    else if (entry && typeof entry === 'object') {
      const role = entry.role ?? entry.type;
      if (role === 'assistant' || role === 'PLANNER_RESPONSE' || role === 'model') continue;
      raw = typeof entry.text === 'string' ? entry.text : messageText(entry);
    }
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let masked;
    try { masked = redact(raw); } catch { continue; }
    for (const rawPiece of splitSentences(masked)) {
      if (facts.length >= limit) break;
      const explicit = EXPLICIT_REMEMBER.test(rawPiece);
      const isQ = /[?？]\s*$/.test(rawPiece);
      const piece = rawPiece.replace(/[。！？；;!?]+$/g, '').trim();
      if (!piece) continue;
      if (isInjection(piece)) continue;
      if (!explicit && (isQ || QUESTION_NOISE.test(piece) || TEMP_ERROR_OR_CMD.test(piece))) continue;
      if (!isSignal(piece)) continue;
      let fact = piece;
      for (let i = 0; i < 4; i++) {
        let next = fact;
        for (const re of LEAD) next = next.replace(re,'').trim();
        if (next === fact) break;
        fact = next;
      }
      fact = fact.replace(/\s+/g,' ').replace(/^[，,、:：;；\-—\s]+|[，,、:：;；\-—\s]+$/g,'').trim();
      if (fact.length < 6) continue;
      if (GREETING.test(fact)) continue;
      if (!hasSubstance(fact)) continue;
      fact = clip(fact);
      const key = normalize(fact);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      facts.push(fact);
    }
  }
  return facts;
}

function readJsonl(file) {
  try {
    if (typeof file !== 'string' || !file || !path.isAbsolute(file) ||
        !file.toLowerCase().endsWith('.jsonl')) return '';
    const stat = checkChain(file);
    if (!stat?.isFile() || stat.size > MAX_TRANSCRIPT) return '';
    return fs.readFileSync(file,'utf8');
  } catch { return ''; }
}
function roleOf(row) {
  const message = row.message && typeof row.message === 'object' ? row.message : null;
  const type = row.type ?? message?.type;
  const role = row.role ?? message?.role;
  if (type === 'USER_INPUT' || role === 'user') return 'user';
  if (type === 'PLANNER_RESPONSE' || role === 'assistant') return 'assistant';
  return '';
}
function timestampOf(row) {
  for (const key of ['ts','timestamp','time','createdAt','created_at']) {
    const value = row[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}
function parseEntries(text, prevWatermark) {
  const entries = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const role = roleOf(row);
    if (!role) continue;
    const content = messageText(row);
    if (!content) continue;
    const ts = timestampOf(row);
    if (prevWatermark > 0 && ts !== null && ts <= prevWatermark) continue;
    entries.push({role,text:content,...(ts !== null ? {ts} : {})});
  }
  return entries;
}
function previousWatermark(store, cid) {
  try {
    const row = store.db?.prepare('SELECT updated_at FROM work_watermarks WHERE conversation_id=?').get(cid);
    return Number.isFinite(row?.updated_at) ? row.updated_at : 0;
  } catch { return 0; }
}

export function consolidateTicket(ticket, store, options = {}) {
  const { autoMemory = true, brain = path.join(os.homedir(),'.gemini','antigravity','brain') } = options ?? {};
  if (!ticket || typeof ticket !== 'object') throw new TypeError('票据无效。');
  const cid = validId(ticket.cid);
  const time = ticket.time;
  if (!Number.isSafeInteger(time)) throw new TypeError('时间无效。');
  if (autoMemory === false) {
    store.watermark(cid, time);
    return { added: 0, skipped: true, facts: [] };
  }
  const prev = previousWatermark(store, cid);
  let text = readJsonl(ticket.transcriptPath);
  if (!text) {
    try { text = readJsonl(agyTranscriptPath(brain, cid)); } catch { /* no default brain transcript */ }
  }
  let entries = text ? parseEntries(text, prev) : [];
  let facts = extractFacts(entries, 5);
  if (!facts.length) {
    const fallback = typeof ticket.lastUserInput === 'string' ? ticket.lastUserInput.trim() : '';
    if (fallback) facts = extractFacts([{role:'user',text:fallback.slice(0,4096)}], 5);
  }
  const existing = store.timeline('work', 100)
    .filter(row=>row.status === 'active').map(row=>normalize(row.text));
  const added = [];
  for (const fact of facts) {
    const key = normalize(fact);
    if (!key || existing.some(old=>old === key || old.includes(key))) continue;
    store.append('work', fact);
    existing.push(key);
    added.push(fact);
  }
  store.watermark(cid, time);
  return { added: added.length, facts: added };
}

export function consolidateFromNativeSessions(store, options = {}) {
  const agyRoot = options.agyRoot || defaultAgyRoot();
  const maxSessions = Math.max(1, Math.min(Number(options.maxSessions) || 12, 50));
  const maxTotalFacts = Math.max(1, Math.min(Number(options.maxTotalFacts) || 20, 60));
  const brain = path.join(agyRoot, 'brain');
  const sessions = listNativeConversations({ agyRoot, limit: maxSessions });
  const existing = store.timeline('work', 100)
    .filter(row => row.status === 'active')
    .map(row => normalize(row.text));
  let scanned = 0;
  const added = [];
  for (const session of sessions) {
    if (added.length >= maxTotalFacts) break;
    let cid;
    try { cid = validId(session.id); } catch { continue; }
    scanned++;
    const prev = previousWatermark(store, cid);
    const updatedAt = Number.isSafeInteger(session.updatedAt) && session.updatedAt > 0
      ? session.updatedAt : Date.now();
    if (prev > 0 && updatedAt <= prev) continue;
    let text = '';
    try { text = readJsonl(agyTranscriptPath(brain, cid)); } catch { /* ignore */ }
    const entries = text ? parseEntries(text, prev) : [];
    const remaining = maxTotalFacts - added.length;
    let facts = extractFacts(entries, Math.min(5, remaining));
    if (!facts.length && session.preview) {
      facts = extractFacts([{ role: 'user', text: session.preview }], Math.min(2, remaining));
    }
    for (const fact of facts) {
      const key = normalize(fact);
      if (!key || existing.some(old => old === key || old.includes(key))) continue;
      store.append('work', fact, ['agy-native']);
      existing.push(key);
      added.push({ conversationId: cid, title: session.title, text: fact });
      if (added.length >= maxTotalFacts) break;
    }
    store.watermark(cid, updatedAt);
  }
  return { scanned, added: added.length, facts: added };
}
