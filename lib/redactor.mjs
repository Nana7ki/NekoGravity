import path from 'node:path';
import fs from 'node:fs';
import { redact } from './redact_text.mjs';

export { redact };

const forbidden = new Set(('windows|system32|syswow64|program files|program files (x86)|programdata|system volume information|$recycle.bin|boot|recovery|.ssh|.aws|.azure|.gnupg|.kube|.config|.git|.codex|.gemini|secrets|local state|keychains|browser|user data|profiles|local storage|session storage|.mozilla|.pki|.password-store|.netrc|.npmrc|.docker|private keys|ntuser.dat|sam|shadow|passwd|known_hosts|bravesoftware|chromium|opera software|vivaldi|webcache|indexeddb|extension state|local extension settings|passwords|cert9.db|wallet.dat|keyrings|token cache|auth tokens|autofill').split('|'));
const sensitive = /^(?:\.env|id_(?:rsa|dsa|ecdsa|ed25519)|credential|secret\.|service-account|(?:cookies|login data|web data|history|key4\.db|logins\.json)(?:$|[-. ]))|\.(?:pem|key|ppk|pfx|p12|jks|kdbx|keystore|der|crt|jwk|pkcs12|gpg)(?:\.|$)/i;
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;
function deny(reason = '不能使用这个位置或文件。') { throw new TypeError(reason); }

const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const CLOUD_ATTR_MASK = 0x00040000 | 0x00080000 | 0x00100000 | 0x00400000;
const IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003;
const IO_REPARSE_TAG_SYMLINK = 0xA000000C;
const IO_REPARSE_TAG_ONEDRIVE = 0x80000021;

export function isCloudReparseTag(tag) {
  if (typeof tag !== 'number' || !Number.isFinite(tag)) return false;
  const u = tag >>> 0;
  return u === IO_REPARSE_TAG_ONEDRIVE || (((u & 0xFFFF0000) >>> 0) === 0x90000000 && (u & 0x0000FFFF) === 0x001A) ||
    (((u & 0xFFFF0FFF) >>> 0) === 0x9000001A);
}

// lstat alone cannot identify every Windows reparse tag or hidden file.
let kernel, ffiChecked = false;
function loadKernel() {
  if (!ffiChecked) {
    ffiChecked = true;
    try {
      const ffi = process.getBuiltinModule?.('node:ffi');
      if (ffi?.dlopen) {
        kernel = ffi.dlopen('kernel32.dll', {
          GetFileAttributesW: {arguments:['pointer'], return:'uint32'},
          FindFirstFileW: {arguments:['pointer','pointer'], return:'pointer'},
          FindClose: {arguments:['pointer'], return:'int32'},
        });
      }
    } catch { kernel = null; }
  }
  return kernel;
}

export function attributes(file) {
  if (process.platform !== 'win32') return 0;
  const k = loadKernel();
  if (!k) {
    // Fallback when running under runtimes without experimental node:ffi (e.g. Electron / agy-node):
    // verify realpath matches resolved path to reject junctions and reparse points.
    try {
      const expected = path.resolve(file);
      const real = fs.realpathSync.native(expected);
      if (real.toLowerCase() !== expected.toLowerCase()) return FILE_ATTRIBUTE_REPARSE_POINT;
      return 0;
    } catch { deny(); }
  }
  const bits = k.functions.GetFileAttributesW(Buffer.from(path.toNamespacedPath(file) + '\0','utf16le'));
  if (bits === 0xffffffff) deny();
  return bits;
}

export function reparseTag(file) {
  if (process.platform !== 'win32') return 0;
  const k = loadKernel();
  if (!k?.functions?.FindFirstFileW) return 0;
  const findData = Buffer.alloc(600);
  const handle = k.functions.FindFirstFileW(Buffer.from(path.toNamespacedPath(file) + '\0','utf16le'), findData);
  if (!handle || handle === -1n || handle === 0xffffffffffffffffn) return 0;
  try {
    return findData.readUInt32LE(36);
  } finally {
    try { k.functions.FindClose(handle); } catch { /* ignore */ }
  }
}

export function isDangerousReparse(file, attrs, opts = {}) {
  if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) === 0) return false;
  const tag = opts.tag !== undefined ? opts.tag : reparseTag(file);
  if (tag === IO_REPARSE_TAG_MOUNT_POINT || tag === IO_REPARSE_TAG_SYMLINK) return true;
  if (isCloudReparseTag(tag) || (attrs & CLOUD_ATTR_MASK) !== 0) {
    try {
      const expected = path.resolve(file);
      const real = opts.realPath !== undefined ? opts.realPath : fs.realpathSync.native(expected);
      return real.toLowerCase() !== expected.toLowerCase();
    } catch { return true; }
  }
  return true;
}

export function safeName(name) {
  if (typeof name !== 'string' || !name) deny('文件名无效，暂时不能放进背包。');
  if (/[\x00-\x1f<>:"|?*\\/~]|[ .]$/.test(name)) deny('文件名包含特殊字符（如 ~ 或路径符号），暂时不能放进背包。');
  if (device.test(name)) deny('系统保留文件名暂时不能放进背包。');
  if (forbidden.has(name.toLowerCase())) deny('为了安全，系统或浏览器受限目录里的文件不能放进背包。');
  if (sensitive.test(name)) deny('为了保护隐私，星米不能收纳敏感凭证或配置文件。');
  return name;
}

// Validate the unnormalised input before path.resolve can remove traversal.
export function safePath(raw) {
  if (typeof raw !== 'string' || !raw || /^[\\/]{2}|^[a-z]:(?![\\/])/i.test(raw) ||
      (process.platform === 'win32' ? /^[\\/]/.test(raw) : /\\|^[A-Za-z]:/.test(raw)))
    deny('文件路径格式不受支持，暂时不能放进背包。');
  const parts = raw.replace(/^[a-z]:/i,'').split(/[\\/]+/).filter(Boolean);
  for (const part of parts) safeName(part);
  const file = path.resolve(raw);
  const root = path.parse(file).root;
  if (file === root || /^\\\\/.test(root) ||
    /^\/(?:etc|proc|sys|dev|boot|usr|root|var|bin|sbin|lib|opt|System|Library)(?:\/|$)/.test(file))
    deny('为了安全，系统或浏览器受限目录里的文件不能放进背包。');
  const rest = file.slice(root.length);
  for (const part of rest.split(path.sep)) safeName(part);
  if (/(?:^|[\\/])(?:google[\\/]chrome|microsoft[\\/](?:edge|protect|vault)|mozilla[\\/]firefox)/i.test(rest))
    deny('为了安全，系统或浏览器受限目录里的文件不能放进背包。');
  return file;
}

// Application-owned storage and the AGY brain can live under .gemini.
// They still require a real, non-redirected path with no multi-link files.
export function checkChain(file, missing = false) {
  const full = path.resolve(file);
  let current = path.parse(full).root, stat;
  for (const part of full.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    stat = fs.lstatSync(current, {throwIfNoEntry:!missing});
    if (!stat) return undefined;
    if (stat.isSymbolicLink() || isDangerousReparse(current, attributes(current)) ||
        (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1 || current !== full)))
      deny('暂不支持符号链接、快捷方式或特殊重定向路径里的文件。');
  }
  return stat;
}

export function checkPath(raw, directory = false) {
  const full = safePath(raw);
  const stat = checkChain(full);
  if (directory ? !stat.isDirectory() : !stat.isFile()) deny();
  return full;
}

export function prepareDir(raw) {
  const dir = path.resolve(raw);
  checkChain(dir, true);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if (!checkChain(dir).isDirectory()) deny();
  return dir;
}
