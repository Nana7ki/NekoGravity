import path from 'node:path';
import fs from 'node:fs';

const mask = '[REDACTED]';
const fields = /(?<![\w-])[\w-]{0,96}(?:api[-_ ]?key|csrf(?:[-_]?token)?|auth(?:orization)?|password|passwd|cookie|secret|token|username|user_name|private_key)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:bearer|basic)\s+)?[^\s,;}\]]+)/gi;
const secrets = /\b(?:bearer|basic)\s+[^\s,;"']+|\b(?:sk[-_]|gh[pousr]_|github_pat_|A[KS]IA|AIza|xox[baprs]-|glpat-|ya29\.)[\w.-]{8,}|\bey[JA][\w-]*\.[\w-]+\.[\w-]+|https?:\/\/[^/\s@]+:[^/\s@]+@/gi;
export function redact(s) {
  if (typeof s !== 'string') throw new TypeError('需要文字。');
  return s.replace(/-----BEGIN [\w -]+-----[\s\S]*?(?:-----END [\w -]+-----|$)/g, mask)
    .replace(/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]*/gi, mask)
    .replace(fields, mask).replace(secrets, mask)
    .replace(/((?:[a-z]:)?[\\/]+(?:users|home|documents and settings)[\\/]+)[^/\\\r\n"<>]+/gi,'$1<USER>')
    .replace(/(?:[a-z]:[\\/](?![\\/]*users[\\/])|\\\\[^\\\s]+\\|(?<!\S)\/(?:root|etc|var|mnt|opt|private)\/)[^\r\n"<>]*/gi,'[PATH]')
    .replace(/(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.gemini|\.env\S*|credentials?|id_rsa|cookies|login data)[^\r\n"]*/gi,'[PRIVATE]');
}

const forbidden = new Set(('windows|system32|syswow64|program files|program files (x86)|programdata|system volume information|$recycle.bin|boot|recovery|.ssh|.aws|.azure|.gnupg|.kube|.config|.git|.codex|.gemini|secrets|local state|keychains|browser|user data|profiles|local storage|session storage|.mozilla|.pki|.password-store|.netrc|.npmrc|.docker|private keys|ntuser.dat|sam|shadow|passwd|known_hosts|bravesoftware|chromium|opera software|vivaldi|webcache|indexeddb|extension state|local extension settings|passwords|cert9.db|wallet.dat|keyrings|token cache|auth tokens|autofill').split('|'));
const sensitive = /^(?:\.env|id_(?:rsa|dsa|ecdsa|ed25519)|credential|secret\.|service-account|(?:cookies|login data|web data|history|key4\.db|logins\.json)(?:$|[-. ]))|\.(?:pem|key|ppk|pfx|p12|jks|kdbx|keystore|der|crt|jwk|pkcs12|gpg)(?:\.|$)/i;
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;
function deny() { throw new TypeError('不能使用这个位置或文件。'); }

// lstat alone cannot identify every Windows reparse tag or hidden file.
let kernel, ffiChecked = false;
export function attributes(file) {
  if (process.platform !== 'win32') return 0;
  if (!ffiChecked) {
    ffiChecked = true;
    try {
      const ffi = process.getBuiltinModule?.('node:ffi');
      if (ffi?.dlopen) {
        kernel = ffi.dlopen('kernel32.dll', {
          GetFileAttributesW: {arguments:['pointer'], return:'uint32'}
        });
      }
    } catch { kernel = null; }
  }
  if (!kernel) {
    // Fallback when running under runtimes without experimental node:ffi (e.g. Electron / agy-node):
    // verify realpath matches resolved path to reject junctions and reparse points.
    try {
      const expected = path.resolve(file);
      const real = fs.realpathSync.native(expected);
      if (real.toLowerCase() !== expected.toLowerCase()) return 0x400;
      return 0;
    } catch { deny(); }
  }
  const bits = kernel.functions.GetFileAttributesW(Buffer.from(path.toNamespacedPath(file) + '\0','utf16le'));
  if (bits === 0xffffffff) deny();
  return bits;
}

export function safeName(name) {
  if (typeof name !== 'string' || !name || /[\x00-\x1f<>:"|?*\\/~]|[ .]$/.test(name) ||
      device.test(name) || forbidden.has(name.toLowerCase()) || sensitive.test(name)) deny();
  return name;
}

// Validate the unnormalised input before path.resolve can remove traversal.
export function safePath(raw) {
  if (typeof raw !== 'string' || !raw || /^[\\/]{2}|^[a-z]:(?![\\/])/i.test(raw) ||
      (process.platform === 'win32' ? /^[\\/]/.test(raw) : /\\|^[A-Za-z]:/.test(raw))) deny();
  const parts = raw.replace(/^[a-z]:/i,'').split(/[\\/]+/).filter(Boolean);
  for (const part of parts) safeName(part);
  const file = path.resolve(raw);
  const root = path.parse(file).root;
  if (file === root || /^\\\\/.test(root) ||
    /^\/(?:etc|proc|sys|dev|boot|usr|root|var|bin|sbin|lib|opt|System|Library)(?:\/|$)/.test(file)) deny();
  const rest = file.slice(root.length);
  for (const part of rest.split(path.sep)) safeName(part);
  if (/(?:^|[\\/])(?:google[\\/]chrome|microsoft[\\/](?:edge|protect|vault)|mozilla[\\/]firefox)/i.test(rest)) deny();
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
    if (stat.isSymbolicLink() || (attributes(current) & 0x400) ||
        (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1 || current !== full))) deny();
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
