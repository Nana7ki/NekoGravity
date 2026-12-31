import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { dataDir } from '../../../lib/common.mjs';
import { primaryScale, createLedgeProbe } from './win32_ledges.mjs';

export const desktopDir=path.resolve(import.meta.dirname,'../desktop');
const root=path.resolve(desktopDir,'../../..');
export const setupHint='未找到 Electron。请在项目目录运行 node tools/ensure_desktop_runtime.mjs，或设置 NEKOGRAVITY_ELECTRON_PATH。';

export function sharedRuntimeDir(env=process.env,platform=process.platform) {
  return path.join(dataDir(env,platform),'desktop-runtime');
}

export function findElectron({env=process.env,platform=process.platform,sharedOnly=false,
  exists=p=>fs.statSync(p,{throwIfNoEntry:false})?.isFile()}={}) {
  const executable=platform==='win32'?'electron.exe':platform==='darwin'?'Electron.app/Contents/MacOS/Electron':'electron';
  const resolveBin=p=>{
    // Resolve npm's wrapper to the adjacent binary. Never start a command shell.
    if (path.basename(path.dirname(p))==='.bin' && path.parse(p).name==='electron')
      p=path.resolve(path.dirname(p),'../electron/dist',executable);
    return path.isAbsolute(p) && (platform!=='win32' || path.extname(p).toLowerCase()==='.exe') && exists(p) ? p : null;
  };
  if (env.NEKOGRAVITY_ELECTRON_PATH) return resolveBin(env.NEKOGRAVITY_ELECTRON_PATH);
  const shared=[sharedRuntimeDir(env,platform)];
  // AGY supplies PLUGIN_DATA, but setup in a terminal normally has no host variables.
  if (!sharedOnly && (env.PLUGIN_DATA || env.ANTIGRAVITY_PLUGIN_DATA)) {
    const {LOCALAPPDATA,USERPROFILE,HOME}=env;
    shared.push(sharedRuntimeDir({LOCALAPPDATA,USERPROFILE,HOME},platform));
  }
  for (const dir of shared) {
    const binary=resolveBin(path.join(dir,'node_modules/electron/dist',executable)) ||
      resolveBin(path.join(dir,executable));
    if (binary) return binary;
  }
  if (sharedOnly) return null;
  const paths=[desktopDir,root,path.join(root,'out/desktop-runtime')];
  const cache=env.ELECTRON_CACHE || (platform==='win32'?env.LOCALAPPDATA:path.join(env.HOME || os.homedir(),'.cache'));
  const candidates=[
    ...paths.map(base=>path.join(base,'node_modules/electron/dist',executable)),
    path.join(desktopDir,'runtime',executable),path.join(root,'runtime/electron',executable),
    ...(cache?[path.join(cache,'electron',executable),path.join(cache,'electron/Cache/dist',executable)]:[]),
    ...(env.ELECTRON_CACHE?[path.join(env.ELECTRON_CACHE,executable)]:[]),
    ...(env.ELECTRON_OVERRIDE_DIST_PATH?[path.join(env.ELECTRON_OVERRIDE_DIST_PATH,executable)]:[])
  ];
  for (const file of candidates) {
    const resolved=resolveBin(file);
    if (resolved) return resolved;
  }
  return null;
}
export function launchSpec({binary,url,token,hostPid=process.pid,agyPid,scale=1,profile,env=process.env}) {
  const clean={};
  for (const [key,val] of Object.entries(env)) {
    if (/^(PATH|SystemRoot|windir|ComSpec|PATHEXT|TEMP|TMP|TMPDIR|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|ProgramFiles(\(x86\))?|ProgramData|LANG|LC_\w+|DISPLAY|WAYLAND_DISPLAY|XDG_\w+|DBUS_SESSION_BUS_ADDRESS|XAUTHORITY)$/i.test(key))
      clean[key]=val;
  }
  const args=[desktopDir,'--sidecar-url='+url,'--token='+token,'--host-pid='+hostPid,'--primary-scale='+scale];
  if (agyPid) args.push('--agy-pid='+agyPid);
  if (profile) args.push('--user-data-dir='+profile);
  return {binary,args,options:{cwd:desktopDir,windowsHide:true,shell:false,detached:false,
    env:clean,stdio:[process.platform==='win32'?'ignore':'pipe','ignore','pipe']}};
}

export function launchDesktop({onExit,...config}) {
  const binary=findElectron();
  if (!binary) throw new Error(setupHint);
  const {args,options}=launchSpec({...config,binary,scale:primaryScale()});
  const child=spawn(binary,args,options);
  let probe=child.pid ? createLedgeProbe([child.pid,process.pid]) : null;
  let settled=false, done, reason;
  // Surface actionable errors only. Never forward arbitrary Chromium logs,
  // process arguments or local paths to the panel.
  child.stderr.on('data',chunk=>{
    if (/install_dir_access|Sandboxed processes cannot read/i.test(chunk.toString()))
      reason='Electron 沙箱无法读取运行时目录，请用 NEKOGRAVITY_ELECTRON_PATH 指向可用的 Electron。';
  });
  const ended=new Promise(resolve=>{ done=resolve; });
  function finish() {
    if (settled) return;
    settled=true;
    probe?.close();
    probe=null;
    done();
    onExit(reason);
  }
  child.once('error',finish);
  child.once('close',finish);
  child.stdin?.on('error',()=>{});
  const ensureProbe=()=>{
    if (settled || !child.pid) return null;
    probe??=createLedgeProbe([child.pid,process.pid]);
    return probe;
  };
  return {
    ledges() {
      return ensureProbe()?.read() ?? [];
    },
    fullscreen() {
      return Boolean(ensureProbe()?.isFullscreen?.());
    },
    scale() {
      return ensureProbe()?.getScale?.() ?? primaryScale();
    },
    async stop() {
      if (settled) return;
      // LiveRuntime answers the next Windows pulse with {stop:true}. Keep a
      // bounded fallback for a hung main process or a launch that never pulsed.
      if (process.platform!=='win32') child.stdin.end('quit\n');
      const timeout=setTimeout(()=>{ if (!settled) child.kill(); },2000);
      try { await ended; } finally { clearTimeout(timeout); }
    }
  };
}
