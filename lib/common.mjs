import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

export const dataDir = (env = process.env, platform = process.platform) => {
  const explicit = env.NEKOGRAVITY_DATA_DIR || env.PLUGIN_DATA || env.ANTIGRAVITY_PLUGIN_DATA;
  if (explicit) return path.resolve(explicit);
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), 'AppData', 'Local');
    return path.resolve(base, 'NekoGravity');
  }
  return path.resolve(env.HOME || os.homedir(), '.nekogravity');
};
export const sha256 = input => createHash('sha256').update(input).digest('hex');
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function partition(p) {
  if (p !== 'work' && p !== 'chat') throw new TypeError('请选择工作或陪伴。');
  return p;
}

export function validId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
      /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(id)) throw new TypeError('编号无效。');
  return id;
}

// JSON.parse validates syntax. Scan the original key tokens too, before any
// consumer can act on a duplicate (including escaped spellings of a key).
export function strictJSON(input) {
  const text = typeof input === 'string' ? input : new TextDecoder('utf-8', {fatal:true}).decode(input);
  const value = JSON.parse(text);
  const stack = [];
  const tokenizer = /["{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let match;
  while ((match = tokenizer.exec(text))) {
    const token = match[0];
    if (token === '{' || token === '[') {
      if (stack.length >= 64) throw new SyntaxError('结构过深');
      stack.push(new Set());
    } else if (token === '}' || token === ']') stack.pop();
    else if (token[0] === '"') {
      // Never capture an entire Base64 upload in a repeated regexp group.
      let end = match.index;
      for (;;) {
        end = text.indexOf('"',end+1);
        if (end<0) throw new SyntaxError('缺少引号');
        let slash = end;
        while (text[slash-1]==='\\') slash--;
        if ((end-slash)%2===0) break;
      }
      tokenizer.lastIndex = ++end;
      while (' \t\r\n'.includes(text[end])) end++;
      if (text[end] !== ':') continue;
      const key = JSON.parse(text.slice(match.index,tokenizer.lastIndex));
      if (stack.at(-1).has(key)) throw new SyntaxError('字段重复');
      stack.at(-1).add(key);
    } else if (!Number.isFinite(Number(token))) throw new SyntaxError('数字越界');
  }
  return value;
}

export function privateSession(row) {
  if (!object(row)) return true;
  if (['private','isPrivate','is_private','incognito','ephemeral','stop_hook_active','stopHookActive']
    .some(k => row[k])) return true;
  if (row.partition !== undefined && row.partition !== 'work') return true;
  if (/^(private|incognito|chat)$/i.test(row.visibility) ||
      /^__nekogravity_/i.test(String(row.title ?? '').trim())) return true;
  if ('tags' in row && (!Array.isArray(row.tags) || row.tags.some(tag =>
    typeof tag !== 'string' || /^(nekogravity-soul|private|incognito|chat)$/i.test(tag.trim())))) return true;
  return ['conversation','annotations','metadata'].some(k => k in row && privateSession(row[k]));
}

export function atomicWrite(dest, bytes) {
  const part = dest + '.' + randomUUID() + '.part';
  const fd = fs.openSync(part, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(part, dest);
  } finally { fs.rmSync(part, {force:true}); }
}
