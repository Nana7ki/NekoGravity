import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findElectron, desktopDir, sharedRuntimeDir, setupHint } from '../sidecars/nekogravity/lib/desktop_launcher.mjs';

function install() {
  // A working checkout may have its own Electron. The installed plugin cannot see it.
  const installed=()=>findElectron({sharedOnly:true});
  if (installed()) return;
  if (process.env.NEKOGRAVITY_ELECTRON_PATH) throw Error('请修正 NEKOGRAVITY_ELECTRON_PATH 或取消它再运行。');
  const runtime=sharedRuntimeDir();
  const {electron}=JSON.parse(fs.readFileSync(path.join(desktopDir,'package.json'),'utf8')).dependencies;
  fs.mkdirSync(runtime,{recursive:true});
  fs.writeFileSync(path.join(runtime,'package.json'),JSON.stringify({private:true,dependencies:{electron}},null,2)+'\n');

  // Reuse a matching unpacked distribution on upgrades, without linking back to the checkout.
  const local=findElectron();
  if (local) {
    const dist=path.resolve(local,process.platform==='darwin'?'../../../..':'..');
    const version=path.join(dist,'version');
    const target=path.join(runtime,'node_modules/electron/dist');
    if (path.basename(dist)==='dist' && fs.existsSync(version) &&
        fs.readFileSync(version,'utf8').trim()===electron && !fs.existsSync(target)) {
      const stage=fs.mkdtempSync(path.join(runtime,'.install-'));
      try {
        fs.cpSync(dist,stage,{recursive:true,verbatimSymlinks:true});
        fs.mkdirSync(path.dirname(target),{recursive:true});
        fs.renameSync(stage,target);
      } finally { fs.rmSync(stage,{recursive:true,force:true}); }
      if (installed()) return;
    }
  }
  const npm=process.env.npm_execpath || path.resolve(path.dirname(process.execPath),
    process.platform==='win32'?'node_modules/npm/bin/npm-cli.js':'../lib/node_modules/npm/bin/npm-cli.js');
  const env={...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;
  delete env.ELECTRON_OVERRIDE_DIST_PATH;
  if (env.HTTP_PROXY || env.HTTPS_PROXY) env.NODE_USE_ENV_PROXY='1';
  console.log('正在安装可选桌面运行时，仅首次使用需要下载。');
  const nodeNpm=fs.existsSync(npm);
  if (process.platform==='win32' && !nodeNpm) throw Error('请用带 npm 的 Node.js 运行此脚本。');
  const run=(cmd,args)=>{
    const r=spawnSync(cmd,args,{cwd:runtime,env,windowsHide:true,stdio:'inherit',shell:false});
    if (r.status!==0) throw Error('安装未完成，请检查 npm 和 Electron 下载连接。');
  };
  const args=['install','--no-audit','--no-fund','--no-package-lock','--ignore-scripts'];
  run(nodeNpm?process.execPath:'npm',nodeNpm?[npm,...args]:args);
  if (!installed()) run(process.execPath,['node_modules/electron/install.js']);
  if (!installed()) throw Error(setupHint);
}
try {
  install();
  console.log('Electron 已就绪，可在星米偏好中选择「全桌面悬浮」。');
} catch (e) { console.error(e.message); process.exitCode=1; }
