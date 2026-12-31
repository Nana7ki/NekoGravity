import path from 'node:path';

export function hookDataDir(env = process.env, platform = process.platform) {
  const explicit = env.NEKOGRAVITY_DATA_DIR || env.PLUGIN_DATA || env.ANTIGRAVITY_PLUGIN_DATA;
  if (explicit) return path.resolve(explicit);
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(env.USERPROFILE || '', 'AppData', 'Local');
    return path.resolve(base, 'NekoGravity');
  }
  return path.resolve(env.HOME || '', '.nekogravity');
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function strictJSON(input) {
  const text = typeof input === 'string' ? input : input.toString('utf8');
  if (text.includes('\uFFFD')) {
    // Reject invalid UTF-8 sequences when decoded from Buffer.
    new TextDecoder('utf-8', { fatal: true }).decode(typeof input === 'string' ? Buffer.from(input) : input);
  }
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
      let end = match.index;
      for (;;) {
        end = text.indexOf('"', end + 1);
        if (end < 0) throw new SyntaxError('缺少引号');
        let slash = end;
        while (text[slash - 1] === '\\') slash--;
        if ((end - slash) % 2 === 0) break;
      }
      tokenizer.lastIndex = ++end;
      while (' \t\r\n'.includes(text[end])) end++;
      if (text[end] !== ':') continue;
      const key = JSON.parse(text.slice(match.index, tokenizer.lastIndex));
      if (stack.at(-1).has(key)) throw new SyntaxError('字段重复');
      stack.at(-1).add(key);
    } else if (!Number.isFinite(Number(token))) throw new SyntaxError('数字越界');
  }
  return value;
}

function privateSession(row) {
  if (!isObject(row)) return true;
  if (['private','isPrivate','is_private','incognito','ephemeral','stop_hook_active','stopHookActive']
    .some(k => row[k])) return true;
  if (row.partition !== undefined && row.partition !== 'work') return true;
  if (/^(private|incognito|chat)$/i.test(row.visibility) ||
      /^__nekogravity_/i.test(String(row.title ?? '').trim())) return true;
  if ('tags' in row && (!Array.isArray(row.tags) || row.tags.some(tag =>
    typeof tag !== 'string' || /^(nekogravity-soul|private|incognito|chat)$/i.test(tag.trim())))) return true;
  return ['conversation','annotations','metadata'].some(k => k in row && privateSession(row[k]));
}

function readStdin(budgetMs) {
  return new Promise((resolve, reject) => {
    let size = 0, settled = false;
    const chunks = [];
    const done = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onErr);
      if (err) reject(err); else resolve(buf);
    };
    const onData = chunk => {
      if ((size += chunk.length) > 65536) {
        process.stdin.destroy();
        done(new RangeError());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => done(null, Buffer.concat(chunks));
    const onErr = err => done(err);
    const timer = setTimeout(() => {
      process.stdin.destroy();
      done(Object.assign(new Error('timeout'), { expired: true }));
    }, budgetMs);
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onErr);
    process.stdin.resume();
  });
}

export async function hook(event, run, options = {}) {
  const budget = Number.isInteger(options?.timeoutMs) && options.timeoutMs >= 20
    ? Math.min(options.timeoutMs, 2000) : 45;
  let output = {};
  try {
    const raw = await readStdin(budget);
    const row = strictJSON(raw);
    if (!privateSession(row)) {
      // AGY officially sends camelCase hookEventName; event may be a list.
      const actual = row.hookEventName ?? row.hook_event_name ?? row.event ??
        (Array.isArray(event) ? event[0] : event);
      const match = Array.isArray(event) ? event.includes(actual) : actual === event;
      if (match) {
        let result = run(row);
        if (result && typeof result.then === 'function') result = await result;
        output = result ?? {};
      }
    }
  } catch { /* hooks always fail open */ }
  process.stdout.write(JSON.stringify(output) + '\n');
}
