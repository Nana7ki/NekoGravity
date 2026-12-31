import fs from 'node:fs';
import path from 'node:path';
import { hook, hookDataDir, strictJSON } from './input.mjs';

function validId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(value) || value === '.' || value === '..')
    throw new TypeError();
  return value;
}

function verifyExisting(file, wantDir) {
  const full = path.resolve(file);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) throw new TypeError();
  if (wantDir ? !stat.isDirectory() : (!stat.isFile() || stat.nlink !== 1)) throw new TypeError();
  const real = fs.realpathSync.native(full);
  if (process.platform === 'win32' ? real.toLowerCase() !== full.toLowerCase() : real !== full)
    throw new TypeError();
  return stat;
}

function prepareTicketsDir(dir) {
  const full = path.resolve(dir);
  fs.mkdirSync(full, { recursive: true, mode: 0o700 });
  verifyExisting(full, true);
  return full;
}

function fastUuid() {
  const hex = (n, len) => (n >>> 0).toString(16).padStart(len, '0').slice(-len);
  const now = Date.now();
  const hi = Math.floor(now / 0x100000000);
  const lo = now >>> 0;
  const r1 = (Math.random() * 0x100000000) >>> 0;
  const r2 = (Math.random() * 0x100000000) >>> 0;
  const r3 = ((Math.random() * 0x100000000) ^ (process.pid << 16)) >>> 0;
  return `${hex(lo, 8)}-${hex(hi, 4)}-4${hex(r1, 3)}-${hex((r2 & 0x3fff) | 0x8000, 4)}-${hex(r2 >>> 16, 4)}${hex(r3, 8)}`;
}

function atomicWrite(file, content) {
  const tmp = `${file}.${process.pid}.${fastUuid()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function runtimePort(baseDir) {
  try {
    const file = path.join(baseDir, 'runtime.json');
    const stat = verifyExisting(file, false);
    if (!stat || stat.size > 4096) return 0;
    const row = strictJSON(fs.readFileSync(file));
    const port = row?.port;
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  } catch { return 0; }
}

async function notifyIdle(baseDir, cid) {
  const port = runtimePort(baseDir);
  if (!port) return;
  try {
    const { default: http } = await import('node:http');
    const bytes = Buffer.from(JSON.stringify({ phase: 'idle', cid: cid || '', tool: '' }));
    await new Promise(resolve => {
      let done = false, timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      let req;
      try {
        req = http.request({
          host: '127.0.0.1', port, path: '/api/pet/activity', method: 'POST', agent: false,
          headers: { 'Content-Type': 'application/json', 'Content-Length': bytes.length },
        }, res => {
          res.resume();
          res.on('end', finish);
          res.on('error', finish);
        });
      } catch { finish(); return; }
      timer = setTimeout(() => { try { req.destroy(); } catch { /* ignore */ } finish(); }, 110);
      req.on('error', finish);
      req.on('close', finish);
      try { req.end(bytes); } catch { finish(); }
    });
  } catch { /* fail open */ }
}

await hook('Stop', async row => {
  const baseDir = hookDataDir();
  const rawCid = row.conversationId ?? row.conversation_id ?? row.session_id ?? row.conversation?.id;
  let cid = '';
  let writeTicket = false;
  if (rawCid !== undefined) {
    cid = validId(rawCid);
    if (/^__nekogravity_/i.test(cid)) return;
    writeTicket = true;
  }
  if (writeTicket) {
    const rawTranscript = row.transcriptPath ?? row.transcript_path;
    const transcriptPath = typeof rawTranscript === 'string' && rawTranscript.length > 0 &&
      rawTranscript.length <= 1024 ? rawTranscript : undefined;
    const rawInput = row.lastUserInput ?? row.last_user_input;
    let lastUserInput;
    if (typeof rawInput === 'string' && rawInput.length > 0) {
      const { redact } = await import('../lib/redact_text.mjs');
      lastUserInput = redact(rawInput.slice(0, 1024));
    }
    const dir = prepareTicketsDir(path.join(baseDir, 'tickets'));
    const ticket = {
      cid, time: Date.now(),
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(lastUserInput ? { lastUserInput } : {}),
    };
    atomicWrite(path.join(dir, fastUuid() + '.json'), JSON.stringify(ticket));
  }
  // Single-process Stop hook also notifies sidecar idle without spawning a second Node process.
  await notifyIdle(baseDir, cid);
});
