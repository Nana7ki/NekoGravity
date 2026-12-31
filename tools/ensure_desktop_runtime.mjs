import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findElectron, desktopDir, sharedRuntimeDir, setupHint } from '../sidecars/nekogravity/lib/desktop_launcher.mjs';

export const CN_ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
export const CN_NPM_REGISTRY = 'https://registry.npmmirror.com';
const GITHUB_PROBE_URL = 'https://github.com/electron/electron/releases';

export function parseMirrorArg(argv = process.argv.slice(2), env = process.env) {
  const flag = argv.find(a => a.startsWith('--mirror='));
  const raw = (flag ? flag.slice('--mirror='.length) : env.NEKOGRAVITY_ELECTRON_MIRROR || 'auto').toLowerCase();
  if (raw === 'cn' || raw === 'official' || raw === 'auto') return raw;
  return 'auto';
}

export async function probeConnectivity(url = GITHUB_PROBE_URL, timeoutMs = 2500, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') return true;
  try {
    const res = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return res.status >= 200 && res.status < 500;
  } catch {
    return false;
  }
}

export function resolveInstallEnv(baseEnv = process.env, { mirrorMode = 'auto', githubReachable = true } = {}) {
  const env = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;
  delete env.ELECTRON_OVERRIDE_DIST_PATH;
  if (env.HTTP_PROXY || env.HTTPS_PROXY) env.NODE_USE_ENV_PROXY = '1';
  const explicitMirror = Boolean(env.ELECTRON_MIRROR);
  const useCnMirror = !explicitMirror && (mirrorMode === 'cn' || (mirrorMode === 'auto' && !githubReachable));
  if (useCnMirror) {
    env.ELECTRON_MIRROR = CN_ELECTRON_MIRROR;
    if (!env.npm_config_registry) env.npm_config_registry = CN_NPM_REGISTRY;
  }
  return { env, useCnMirror };
}

export async function installDesktopRuntime({ argv = process.argv.slice(2), baseEnv = process.env, log = console.log } = {}) {
  // A working checkout may have its own Electron. The installed plugin cannot see it.
  const installed = () => findElectron({ sharedOnly: true, env: baseEnv });
  if (installed()) {
    log('[完成] 共享 Electron 运行时已存在。');
    return { installed: true, mirror: false };
  }
  if (baseEnv.NEKOGRAVITY_ELECTRON_PATH) throw Error('请修正 NEKOGRAVITY_ELECTRON_PATH 或取消它再运行。');
  const runtime = sharedRuntimeDir(baseEnv);
  const { electron } = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8')).dependencies;
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ private: true, dependencies: { electron } }, null, 2) + '\n');

  // Reuse a matching unpacked distribution on upgrades, without linking back to the checkout.
  const local = findElectron({ env: baseEnv });
  if (local) {
    const dist = path.resolve(local, process.platform === 'darwin' ? '../../../..' : '..');
    const version = path.join(dist, 'version');
    const target = path.join(runtime, 'node_modules/electron/dist');
    if (path.basename(dist) === 'dist' && fs.existsSync(version) &&
        fs.readFileSync(version, 'utf8').trim() === electron && !fs.existsSync(target)) {
      log('[1/1] 发现本机同版本 Electron，正在复制到共享运行时目录…');
      const stage = fs.mkdtempSync(path.join(runtime, '.install-'));
      try {
        fs.cpSync(dist, stage, { recursive: true, verbatimSymlinks: true });
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(stage, target);
      } finally { fs.rmSync(stage, { recursive: true, force: true }); }
      if (installed()) {
        log('[完成] 已复用本机 Electron 运行时。');
        return { installed: true, mirror: false };
      }
    }
  }

  const npm = baseEnv.npm_execpath || path.resolve(path.dirname(process.execPath),
    process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
  const nodeNpm = fs.existsSync(npm);
  if (process.platform === 'win32' && !nodeNpm) throw Error('请用带 npm 的 Node.js 运行此脚本。');

  const mirrorMode = parseMirrorArg(argv, baseEnv);
  let githubReachable = true;
  if (mirrorMode === 'auto' && !baseEnv.ELECTRON_MIRROR) {
    log('[1/3] 正在检测 Electron 下载线路…');
    githubReachable = await probeConnectivity();
  }
  const { env, useCnMirror } = resolveInstallEnv(baseEnv, { mirrorMode, githubReachable });
  log(useCnMirror
    ? '[2/3] 使用国内镜像（npmmirror）下载桌面运行时，仅首次需要下载…'
    : '[2/3] 使用官方源下载桌面运行时，仅首次需要下载…');

  const runCmd = (cmd, args, runEnv) => {
    const r = spawnSync(cmd, args, { cwd: runtime, env: runEnv, windowsHide: true, stdio: 'inherit', shell: false });
    return r.status === 0;
  };
  const npmArgs = ['install', '--no-audit', '--no-fund', '--no-package-lock', '--ignore-scripts'];
  const attempt = (runEnv) => {
    if (!runCmd(nodeNpm ? process.execPath : 'npm', nodeNpm ? [npm, ...npmArgs] : npmArgs, runEnv)) return false;
    log('[3/3] 正在校验并下载 Electron 二进制文件…');
    if (!installed() && !runCmd(process.execPath, ['node_modules/electron/install.js'], runEnv)) return false;
    return Boolean(installed());
  };

  let ok = attempt(env);
  let usedMirror = useCnMirror;
  if (!ok && !useCnMirror && mirrorMode !== 'official' && !baseEnv.ELECTRON_MIRROR) {
    log('[重试] 官方源下载失败，自动切换国内镜像（npmmirror）重试…');
    const fallback = resolveInstallEnv(baseEnv, { mirrorMode: 'cn', githubReachable: false });
    usedMirror = fallback.useCnMirror;
    ok = attempt(fallback.env);
  }
  if (!ok) throw Error(setupHint);
  return { installed: true, mirror: usedMirror };
}

if (import.meta.main) {
  try {
    await installDesktopRuntime();
    console.log('Electron 已就绪，可在星米偏好中选择「全桌面悬浮」。');
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
