/** Standalone AGY installer. Only Node built-ins may run before the payload is checked. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs, isDeepStrictEqual } from 'node:util';

const NAME = 'nekogravity';
const SOURCE = path.basename(import.meta.filename) === 'install.mjs'
  ? path.join(import.meta.dirname, NAME) : path.resolve(import.meta.dirname, '..');
const ROOT_FILES = ['plugin.json', 'hooks.json', 'mcp_config.json', 'LICENSE', 'NOTICE.md',
  'tools/ensure_desktop_runtime.mjs'];
const BUNDLE_DIRS = ['assets', 'hooks', 'lib', 'mcp', 'rules', 'skills', 'sidecars/nekogravity', 'skins/gemini-chibi'];
const SKIP_DIRS = new Set(['node_modules', '.preview', '__pycache__', 'data', 'out', '.git']);
const SKIP_EXTS = new Set(['.pyc', '.pyo', '.log']);
const LIMIT = 32 * 1024 * 1024;
const uid = () => randomUUID().replaceAll('-', '');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function check(condition, message = 'invalid path or alias') {
  if (!condition) throw Error(message);
}

function component(name) {
  check(name && !/[\x00-\x1f<>:"/\\|?*]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name));
  check(!/~\d+(?:\.|$)/.test(name));
}

function snapshotId(id) {
  check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id), 'invalid snapshot id');
  component(id);
  return id;
}

// Inspect each existing ancestor too. lstat sees dangling links and Windows junctions.
function inspect(file) {
  const info = fs.lstatSync(file, {throwIfNoEntry:false});
  if (info) check(info.isDirectory() || (info.isFile() && info.nlink === 1), 'link or special file rejected');
  return info;
}

function checkChain(file) {
  const root = path.parse(file).root;
  check(root && !/^[\\/]{2}/.test(root));
  let current = root, existing = root;
  for (const segment of file.slice(root.length).split(path.sep)) {
    component(segment);
    current = path.join(current, segment);
    const info = inspect(current);
    if (!info) continue;
    if (current !== file) check(info.isDirectory());
    existing = current;
  }
  check(path.relative(existing, fs.realpathSync.native(existing)) === '');
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function paths(dir) {
  dir ??= path.join(os.homedir(), '.gemini', 'config', 'plugins');
  check(dir && !/^[\\/]{2}|^[a-z]:(?![\\/])|(?:^|[\\/])\.\.(?:$|[\\/])/i.test(dir));
  const base = path.resolve(dir);
  check(!/(?:^|[\\/])config\.json(?:[\\/]|$)/i.test(base),'unsafe target');
  const target = path.join(base, NAME);
  const history = path.join(base, '.nekogravity-history');
  check(base !== path.parse(base).root && !inside(SOURCE,base) && !inside(target,SOURCE) &&
    !inside(history,SOURCE) && !inside(target,import.meta.filename), 'unsafe target');
  for (const location of [target, history]) {
    checkChain(location);
    const info = inspect(location);
    if (info) check(info.isDirectory());
  }
  return {target, history};
}

function bytes(file) {
  const st = inspect(file);
  check(st?.isFile(), 'missing or invalid file');
  check(st.size <= LIMIT, 'oversized plugin file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const actual = fs.fstatSync(fd);
    check(actual.isFile() && actual.nlink === 1 && actual.dev === st.dev &&
      actual.ino === st.ino && actual.size === st.size, 'file changed during inspection');
    const data = fs.readFileSync(fd);
    check(data.length === st.size, 'file changed during read');
    return data;
  } finally { fs.closeSync(fd); }
}

function payload(file) {
  const data = bytes(file);
  const text = data[0] === 0xff && data[1] === 0xfe ? data.toString('utf16le')
    : data[0] === 0xfe && data[1] === 0xff ? new TextDecoder('utf-16be').decode(data) : data.toString('latin1');
  check(!/(?:csrf[_-]?token|api[_ -]?key)["']?\s*[:=]\s*["']?[\w-]{8,}/i.test(text)
    && !/\b(?:access[_-]?token|refresh[_-]?token|password|secret|token)["']?\s*[:=]\s*(?:["'][^"'\r\n]{8,}["']|[\w-]{20,}(?![\w.(]))/i.test(text)
    && !/(?:^|[^\w-])(?:sk[-_]|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-|glpat-)[\w-]{12,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)
    && !/\b(?:bearer|basic)\s+[a-z0-9_+/=.-]{12,}|https?:\/\/[^\s/:@]+:[^\s/@]+@/i.test(text)
    && !/\bey[JA][A-Za-z0-9_-]{6,}\.[\w-]+\.[\w-]+/.test(text), 'credential-like data in plugin');
  return data;
}

function json(data) {
  const text = new TextDecoder('utf-8', {fatal:true}).decode(data);
  const value = JSON.parse(text);
  // JSON.parse checks syntax but silently accepts duplicate, even escaped, names.
  const stack = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0,-1));
      check(!stack.at(-1).has(key), 'duplicate JSON key');
      stack.at(-1).add(key);
    } else if (token[0] !== '"') check(Number.isFinite(Number(token)), 'invalid JSON number');
  }
  return value;
}

function inventory(root, bundle = false) {
  const files = Object.create(null);
  const dirs = new Set();
  const seen = new Set();
  function visit(rel, optional = false, directory = false) {
    const file = path.join(root, rel);
    const st = inspect(file);
    if (!st && optional) return;
    check(st && (directory ? st.isDirectory() : st.isFile()), 'invalid or missing entry: ' + rel);
    const key = rel.normalize('NFC').toLowerCase();
    check(!seen.has(key), 'ambiguous file name');
    seen.add(key);
    if (!directory) {
      const data = payload(file);
      if (bundle && ROOT_FILES.includes(rel) && rel.endsWith('.json')) {
        const parsed = json(data);
        check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'invalid JSON manifest');
        if (rel === 'plugin.json') check(parsed.name === NAME, 'invalid plugin identity');
      }
      files[rel] = digest(data);
      return;
    }
    if (rel) dirs.add(rel);
    for (const name of fs.readdirSync(file).sort()) {
      component(name);
      const entry = inspect(path.join(file,name));
      check(entry, 'missing entry');
      const dir = entry.isDirectory();
      if (bundle && (dir ? name.startsWith('.') || SKIP_DIRS.has(name) : SKIP_EXTS.has(path.extname(name).toLowerCase()))) continue;
      visit(rel ? rel + '/' + name : name, false, dir);
    }
  }
  const exists = !!inspect(root);
  if (bundle) {
    checkChain(root);
    for (const rel of [...ROOT_FILES, ...BUNDLE_DIRS]) {
      if (rel.includes('/')) dirs.add(path.posix.dirname(rel));
    }
    for (const rel of ROOT_FILES) {
      checkChain(path.join(root,rel));
      visit(rel, rel === 'LICENSE' || rel === 'NOTICE.md');
    }
    for (const rel of BUNDLE_DIRS) {
      checkChain(path.join(root,rel));
      visit(rel, rel === 'assets', true);
    }
  } else if (exists) visit('',false,true);
  return {exists, files, dirs:[...dirs]};
}

const equal = (a,b) => isDeepStrictEqual(a.files,b.files) && a.exists === b.exists;
const count = tree => Object.keys(tree.files).length;
function atomic(file, data) {
  const tmp = path.join(path.dirname(file), '.' + uid() + '.part');
  const fd = fs.openSync(tmp,'wx',0o600);
  try {
    try { fs.writeFileSync(fd,data); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    inspect(file);
    fs.renameSync(tmp,file);
  } finally { fs.rmSync(tmp,{force:true}); }
}

function writeJson(file, value) {
  atomic(file, JSON.stringify(value));
}

function readJson(file) {
  return json(bytes(file));
}

function lock(history, perform) {
  fs.mkdirSync(history,{recursive:true,mode:0o700});
  checkChain(history);
  const file = path.join(history,'writer.lock');
  const stop = Date.now() + 5000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let fd;
  while (fd === undefined) {
    inspect(file);
    try { fd = fs.openSync(file,'wx',0o600); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      check(Date.now() < stop,'lock busy');
      Atomics.wait(wait,0,0,50);
    }
  }
  try { return perform(); }
  finally { fs.closeSync(fd); fs.unlinkSync(file); }
}

// The destination and both inventories are private to the locked operation.
// Only remove files actually seen in the previous inventory, never follow a link.
function syncTree(src, dst, desired, current = inventory(dst)) {
  if (desired.exists) fs.mkdirSync(dst, {recursive:true,mode:0o700});
  for (const rel of Object.keys(current.files)) {
    if (!Object.hasOwn(desired.files,rel)) fs.unlinkSync(path.join(dst,rel));
  }
  const keep = new Set(desired.dirs);
  for (const rel of current.dirs.toReversed()) {
    if (!keep.has(rel)) fs.rmdirSync(path.join(dst,rel));
  }
  if (!desired.exists && current.exists) fs.rmdirSync(dst);
  for (const rel of desired.dirs) fs.mkdirSync(path.join(dst,rel),{recursive:true});
  for (const [rel,hash] of Object.entries(desired.files)) {
    if (current.files[rel] === hash) continue;
    const file = path.join(dst,rel);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    checkChain(file);
    const data = bytes(path.join(src,rel));
    check(digest(data) === hash,'source changed');
    atomic(file,data);
  }
  check(equal(inventory(dst),desired),'write verification failed');
}

function snapshot(history, id) {
  const dir = path.join(history,snapshotId(id));
  checkChain(dir);
  const info = readJson(path.join(dir,'manifest.json'));
  const original = path.join(dir,'original');
  const tree = inventory(original);
  check(info.id === id && info.existed === tree.exists && isDeepStrictEqual({...tree.files}, info.files),
    'snapshot verification failed');
  return {info, original, tree};
}

function recover(history,target) {
  const marker = path.join(history,'pending.json');
  if (!inspect(marker)) return;
  const id = snapshotId(readJson(marker).id);
  const dir = path.join(history,id);
  checkChain(dir);
  const info = readJson(path.join(dir,'manifest.json'));
  check(info.id === id,'invalid pending snapshot');
  const current = inventory(target);
  const before = current.exists === info.existed && isDeepStrictEqual({...current.files},info.files);
  if (!before) {
    const {tree, original} = snapshot(history,id);
    const installed = info.installed ?? (Object.keys(info.after).length > 0);
    if (current.exists === installed && isDeepStrictEqual({...current.files},info.after)) {
      writeJson(path.join(history,'latest.json'),{id});
    } else {
      for (const [rel,hash] of Object.entries(current.files)) {
        check(info.files[rel] === hash || info.after[rel] === hash, 'unknown interrupted installation');
      }
      syncTree(original,target,tree,current);
    }
  }
  fs.unlinkSync(marker);
}

function replace(history,target,before,src,after,action) {
  const id = uid();
  const dir = path.join(history,id);
  const staged = path.join(dir,'staged');
  const original = path.join(dir,'original');
  fs.mkdirSync(dir,{mode:0o700});
  if (after.exists) syncTree(src,staged,after);
  writeJson(path.join(dir,'manifest.json'),{id,action,at:new Date().toISOString(),
    existed:before.exists,files:before.files,installed:after.exists,after:after.files});
  const marker = path.join(history,'pending.json');
  writeJson(marker,{id});
  try {
    let inPlace = false;
    if (before.exists) {
      try { fs.renameSync(target,original); }
      catch (e) {
        if (process.platform !== 'win32' || !['EACCES','EPERM','EBUSY'].includes(e.code)) throw e;
        // AGY may hold a directory handle. Verify the full copy before changing any live file.
        syncTree(target,original,before);
        inPlace = true;
      }
      snapshot(history,id);
    }
    if (inPlace) {
      syncTree(staged,target,after,before);
      if (after.exists) fs.rmSync(staged,{recursive:true});
    } else if (after.exists) fs.renameSync(staged,target);
    check(equal(inventory(target),after),'installation verification failed');
    writeJson(path.join(history,'latest.json'),{id});
    fs.unlinkSync(marker);
    pruneHistory(history,id);
    return id;
  } catch (error) {
    recover(history,target);
    throw error;
  }
}

const HISTORY_PHYSICAL_KEEP = 3;

function pruneHistory(history, latestId) {
  try {
    const physical = [];
    for (const name of fs.readdirSync(history)) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) continue;
      const dir = path.join(history, name);
      const st = inspect(dir);
      if (!st?.isDirectory()) continue;
      const mf = path.join(dir, 'manifest.json');
      if (!inspect(mf)?.isFile()) continue;
      const orig = path.join(dir, 'original');
      if (!inspect(orig)?.isDirectory()) continue;
      let ts = st.mtimeMs;
      try {
        const info = readJson(mf);
        const parsed = Date.parse(info.at || '');
        if (Number.isFinite(parsed)) ts = parsed;
      } catch { /* fallback to mtime */ }
      physical.push({ name, dir, ts });
    }
    physical.sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));
    const keep = new Set([latestId]);
    for (const item of physical) {
      if (keep.size < HISTORY_PHYSICAL_KEEP) keep.add(item.name);
    }
    for (const item of physical) {
      if (!keep.has(item.name)) fs.rmSync(item.dir, { recursive: true, force: true });
    }
  } catch { /* best-effort history rotation */ }
}

function checkNodeRuntime() {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const okVersion = major > 22 || (major === 22 && minor >= 16);
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  check(okVersion && typeof sqlite?.DatabaseSync === 'function' && typeof sqlite?.backup === 'function',
    'Node.js 22.16+ with built-in node:sqlite required');
}

function main() {
  checkNodeRuntime();
  const {values,positionals} = parseArgs({allowPositionals:true,options:{
    'dry-run':{type:'boolean',default:false},'target-dir':{type:'string'},snapshot:{type:'string'}
  }});
  const action = positionals[0] ?? (path.basename(import.meta.filename) === 'install.mjs' ? 'install' : undefined);
  check(positionals.length <= 1 && ['install','status','rollback','uninstall'].includes(action), 'unknown action');
  if (values.snapshot !== undefined) {
    check(action === 'rollback', 'snapshot requires rollback');
    snapshotId(values.snapshot);
  }
  const {target,history} = paths(values['target-dir']);
  const dry_run = values['dry-run'];
  function perform() {
    const before = inventory(target);
    const plan = {action,plugin:NAME,target,installed:before.exists,dry_run,
      interrupted:!!inspect(path.join(history,'pending.json'))};
    let src = SOURCE;
    let after;
    if (action === 'rollback') {
      const previous = snapshot(history,values.snapshot ?? readJson(path.join(history,'latest.json')).id);
      src = previous.original;
      after = previous.tree;
    } else if (action === 'uninstall') after = {exists:false,files:Object.create(null),dirs:[]};
    else after = inventory(src,true);
    const matches = equal(before,after);
    const file_count = count(after);
    if (action === 'status') {
      const backups = inspect(history) ? fs.readdirSync(history).filter(name => {
        component(name);
        const item = path.join(history,name);
        return inspect(item)?.isDirectory() && inspect(path.join(item,'manifest.json'))?.isFile();
      }).length : 0;
      return {...plan,matches,file_count,backups};
    }
    if (dry_run) return {...plan,changed:false,would_change:!matches,file_count,
      files:Object.keys(action === 'uninstall' ? before.files : after.files).sort()};
    if (matches) return {...plan,changed:false,file_count};
    const backup_id = replace(history,target,before,src,after,action);
    return {...plan,installed:after.exists,changed:true,file_count,backup_id};
  }
  if (dry_run || action === 'status') return perform();
  return lock(history,()=>{ recover(history,target); return perform(); });
}

try {
  console.log(JSON.stringify(main()));
} catch (e) {
  console.error(JSON.stringify({error:'操作未完成，请检查插件目录、备份清单和权限', detail:e.code || e.message}));
  process.exitCode = 1;
}
