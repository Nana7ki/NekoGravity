export const HOST_POLL_MS=2000;
export function hostGone(pid,kill=process.kill) {
  if (!Number.isSafeInteger(pid) || pid<=0) return true;
  try { kill(pid,0); return false; }
  catch (error) { return error.code==='ESRCH'; }
}
export function monitorHost({pids,health,quit,kill=process.kill,interval=HOST_POLL_MS}) {
  let checking=false, stopped=false;
  function end() {
    if (stopped) return;
    stop();
    quit();
  }
  async function tick() {
    if (pids.some(pid=>hostGone(pid,kill))) return end();
    if (checking) return;
    checking=true;
    try { if (!await health()) end(); } catch { end(); }
    finally { checking=false; }
  }
  const timer=setInterval(tick,interval);
  function stop() { stopped=true; clearInterval(timer); }
  return stop;
}
