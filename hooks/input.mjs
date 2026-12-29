import { privateSession, strictJSON } from '../lib/common.mjs';

export async function hook(event,run,options={}) {
  const budget = Number.isInteger(options?.timeoutMs) && options.timeoutMs >= 20
    ? Math.min(options.timeoutMs, 2000) : 45;
  let expired = false;
  const timeout = setTimeout(()=>{
    expired = true;
    process.stdin.destroy();
    process.stdout.write('{}\n');
  },budget);
  let output = {};
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
      if ((size+=chunk.length)>65536) throw new RangeError();
      chunks.push(chunk);
    }
    if (expired) return;
    const row = strictJSON(Buffer.concat(chunks));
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
  clearTimeout(timeout);
  if (!expired) process.stdout.write(JSON.stringify(output)+'\n');
}
