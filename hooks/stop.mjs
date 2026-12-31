import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite, validId } from '../lib/common.mjs';
import { checkChain, prepareDir, redact } from '../lib/redactor.mjs';
import { hook, hookDataDir, strictJSON } from './input.mjs';

function runtimePort(baseDir) {
  try {
    const file = path.join(baseDir, 'runtime.json');
    if (!fs.existsSync(file)) return 0;
    const stat = checkChain(file);
    if (!stat?.isFile() || stat.size > 4096) return 0;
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
    const lastUserInput = typeof rawInput === 'string' && rawInput.length > 0
      ? redact(rawInput.slice(0, 1024)) : undefined;
    const dir = prepareDir(path.join(baseDir, 'tickets'));
    const ticket = {
      cid, time: Date.now(),
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(lastUserInput ? { lastUserInput } : {}),
    };
    atomicWrite(path.join(dir, randomUUID() + '.json'), JSON.stringify(ticket));
  }
  // Single-process Stop hook also notifies sidecar idle without spawning a second Node process.
  await notifyIdle(baseDir, cid);
});
