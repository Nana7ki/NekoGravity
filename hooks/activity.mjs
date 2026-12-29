import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { dataDir, strictJSON } from '../lib/common.mjs';
import { checkChain } from '../lib/redactor.mjs';
import { hook } from './input.mjs';

// Extremely light, best-effort work-state heartbeat. Never throws, never blocks
// longer than the 28ms socket budget, and always emits `{}` on every failure.
const argPhase = (()=>{
  const i = process.argv.indexOf('--phase');
  const value = i >= 0 ? process.argv[i+1] : undefined;
  return value === 'work' || value === 'idle' ? value : null;
})();
const events = argPhase === 'idle' ? ['Stop']
  : argPhase === 'work' ? ['PreInvocation','PostInvocation','PreToolUse','PostToolUse','UserPromptSubmit']
  : ['PreInvocation','PostInvocation','PreToolUse','PostToolUse','UserPromptSubmit','Stop'];

function portFromRuntime() {
  try {
    const file = path.join(dataDir(),'runtime.json');
    const stat = checkChain(file);
    if (!stat || !stat.isFile() || stat.size > 4096) return 0;
    const row = strictJSON(fs.readFileSync(file));
    const port = row?.port;
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  } catch { return 0; }
}

function sendActivity(port,payload) {
  return new Promise(resolve=>{
    let done = false, timer = null;
    const finish = ()=>{
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    let req;
    let bytes;
    try {
      bytes = Buffer.from(JSON.stringify(payload));
      req = http.request({host:'127.0.0.1',port,path:'/api/pet/activity',method:'POST',agent:false,
        headers:{'Content-Type':'application/json','Content-Length':bytes.length}},res=>{
        res.resume();
        res.on('end',finish);
        res.on('error',finish);
      });
    } catch { finish(); return; }
    timer = setTimeout(()=>{
      try { req.destroy(); } catch { /* ignore */ }
      finish();
    },140);
    req.on('error',finish);
    req.on('close',finish);
    try { req.end(bytes); } catch { finish(); }
  });
}

function eventOf(row) {
  return row.hookEventName ?? row.hook_event_name ?? row.event ?? events[0];
}

await hook(events,async row=>{
  const phase = argPhase ?? (eventOf(row) === 'Stop' ? 'idle' : 'work');
  const rawCid = row.conversationId ?? row.conversation_id ?? row.session_id ?? row.conversation?.id;
  const cid = typeof rawCid === 'string' ? rawCid.slice(0,128) : '';
  if (cid && /^__nekogravity_/i.test(cid)) return {};
  const port = portFromRuntime();
  if (!port) return {};
  const rawTool = row.toolCall?.name ?? row.tool_name ?? '';
  const tool = typeof rawTool === 'string' ? rawTool.slice(0,128) : '';
  await sendActivity(port,{phase,cid,tool});
  return {};
},{timeoutMs:220});
