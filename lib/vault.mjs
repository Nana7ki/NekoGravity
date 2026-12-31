import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { atomicWrite, dataDir, object, sha256, strictJSON, validId } from './common.mjs';
import { checkChain, checkPath, prepareDir, safeName, safePath } from './redactor.mjs';

export class LedgerRecoveryNeededError extends Error {}
export class LedgerCorruptError extends Error {}
export class IntegrityError extends Error {}
export class ConflictError extends Error {}
const fail = () => { throw new IntegrityError('文件发生变化，操作已停止。'); };
const conflict = () => { throw new ConflictError('操作冲突，请核对未完成的收纳或吐回。'); };
function canonical(value) {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  if (object(value)) return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  return JSON.stringify(value);
}
const hash = value => sha256(canonical(value));
const key = name => process.platform==='win32' ? name.toLowerCase() : name;
const empty = () => ({version:1,items:{},operations:{},pending:null});
const isHash = s => typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
function decodeLedger(raw) {
  const {checksum,...book} = strictJSON(raw);
  if (!isHash(checksum) || !timingSafeEqual(Buffer.from(checksum,'hex'),Buffer.from(hash(book),'hex')) ||
      book.version!==1 || !object(book.items) || !object(book.operations)) fail();
  for (const [id,item] of Object.entries(book.items)) {
    if (validId(id)!==item.id || !isHash(item.sha256) || !Number.isSafeInteger(item.size) || item.size<0 ||
        !['stored','returned'].includes(item.status)) fail();
    safeName(item.name);
    if (item.source!==null && safePath(item.source)!==item.source) fail();
  }
  for (const [id,op] of Object.entries(book.operations)) {
    validId(id);
    if (!isHash(op.request_hash) || !['copy','move','spit'].includes(op.mode) || !op.result) fail();
  }
  const pending = book.pending;
  if (pending!==null) {
    if (!object(pending) || !isHash(pending.request_hash) ||
        !Object.hasOwn(book.items,validId(pending.itemId)) || !validId(pending.operation_id) ||
        safePath(pending.dest)!==pending.dest) fail();
  }
  return book;
}

function fingerprint(file) {
  const s = fs.lstatSync(file,{bigint:true});
  if (!s.isFile() || s.nlink!==1n) fail();
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
}
function digest(file) {
  checkChain(file);
  const before = fingerprint(file);
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(256*1024);
  const fd = fs.openSync(file,'r');
  try {
    let n;
    while ((n=fs.readSync(fd,buf))>0) h.update(buf.subarray(0,n));
  } finally { fs.closeSync(fd); }
  if (before!==fingerprint(file)) fail();
  return h.digest('hex');
}
function flush(file) {
  const fd = fs.openSync(file,'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function envelope(opId,mode,request_hash,result) {
  return {operation_id:opId,mode,request_hash,result};
}
function existing(book,id,requestHash) {
  validId(id);
  if (Object.hasOwn(Object.prototype,id)) conflict();
  if (Object.hasOwn(book.operations,id)) {
    const op = book.operations[id];
    if (op.request_hash!==requestHash) conflict();
    return op.result;
  }
  if (book.pending && (book.pending.operation_id!==id || book.pending.request_hash!==requestHash)) conflict();
}

export class Vault {
  constructor(root=path.join(dataDir(),'vault'),desktop=path.join(os.homedir(),'Desktop')) {
    this.root = prepareDir(root);
    this.desktop = desktop;
    this.files = prepareDir(path.join(this.root,'files'));
    this.ledger = path.join(this.root,'ledger.json');
    this.lock = path.join(this.root,'.lock');
  }
  #locked(fn) {
    checkChain(this.files);
    const end = Date.now()+5000;
    // Windows delete-on-close releases a crashed owner's exclusive lock file.
    // Never unlink after CloseHandle there: a new owner may already hold it.
    const c = fs.constants;
    const autoDelete = process.platform==='win32' && c.UV_FS_O_TEMPORARY;
    const flags = c.O_CREAT | c.O_WRONLY | c.O_EXCL | (autoDelete || 0);
    let fd;
    while (fd===undefined) {
      try { fd = fs.openSync(this.lock,flags,0o600); }
      catch (e) {
        if (e.code!=='EEXIST' || Date.now()>=end) conflict();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15);
      }
    }
    try {
      fs.writeFileSync(fd,String(process.pid));
      return fn();
    } finally {
      fs.closeSync(fd);
      if (!autoDelete) fs.unlinkSync(this.lock);
    }
  }
  #read() {
    try {
      checkChain(this.files);
      if (checkChain(this.ledger,true)) return decodeLedger(fs.readFileSync(this.ledger));
      if (fs.readdirSync(this.files).length ||
          fs.readdirSync(this.root).some(n=>!['files','.lock'].includes(n))) {
        throw new LedgerRecoveryNeededError('账本缺失，请先恢复账本。');
      }
      return null;
    } catch (e) {
      if (e instanceof LedgerRecoveryNeededError) throw e;
      throw new LedgerCorruptError('账本校验失败，已停止写入。');
    }
  }
  ledgerState() {
    try { return this.#read() ? 'ok' : 'fresh_empty'; }
    catch (e) { return e instanceof LedgerRecoveryNeededError ? 'missing_with_blobs' : 'corrupt'; }
  }
  commit(book) {
    const old = this.#read();
    if (old) atomicWrite(this.ledger+'.bak',canonical({...old,checksum:hash(old)}));
    const raw = canonical({...book,checksum:hash(book)});
    decodeLedger(raw);
    atomicWrite(this.ledger,raw);
  }
  list() {
    const book = this.#read() ?? empty();
    return Object.values(book.items).filter(x=>x.status==='stored').map(({id,name,size,created_at})=>({
      id,name,size,created_at,pending:book.pending?.itemId===id ? book.pending.operation_id : null
    }));
  }
  #outside(file) {
    const rel = path.relative(this.root,file);
    if (!(rel.startsWith('..'+path.sep) || rel==='..' || path.isAbsolute(rel))) conflict();
    return file;
  }
  swallow(paths,mode='copy',operationId=randomUUID()) {
    if (!Array.isArray(paths) || !paths.length || paths.length>256 || !['copy','move'].includes(mode))
      throw new TypeError('请选择要收纳的文件。');
    const files = paths.map(p=>this.#outside(safePath(p)));
    const norm = files.map(key);
    if (new Set(norm).size!==norm.length) conflict();
    return this.#batch(files.map(source=>({source,name:path.basename(source)})),mode,operationId,hash([mode,norm]));
  }
  // Sandboxed browser File objects expose bytes and names, never trusted local paths.
  upload(files,operationId=randomUUID()) {
    if (!Array.isArray(files) || !files.length || files.length>32) throw new TypeError('文件数量无效。');
    const inputs = files.map(({name,data})=>{
      safeName(name);
      if (typeof data!=='string' || !/^[\w+/]*={0,2}$/.test(data)) fail();
      const bytes = Buffer.from(data,'base64');
      if (bytes.toString('base64')!==data) fail();
      return {source:null,name,bytes};
    });
    return this.#batch(inputs,'copy',operationId,hash(['upload',inputs.map(i=>[i.name,sha256(i.bytes)])]));
  }
  #batch(inputs,mode,opId,requestHash) {
    return this.#locked(()=>{
      const current = this.#read();
      const book = current ?? empty();
      const prior = existing(book,opId,requestHash);
      if (prior) return prior;
      if (book.pending) conflict();
      for (const input of inputs) if (input.source) checkPath(input.source);
      // Publish a valid empty ledger before the first staging file. A crash
      // after that point leaves evidence, never an implicitly recreated book.
      if (!current) this.commit(book);
      const staged = [];
      try {
        for (const input of inputs) {
          const {source,name,bytes} = input;
          const id = randomUUID(), blob = path.join(this.files,id), part = blob+'.part';
          const stamp = source && fingerprint(checkPath(source));
          const sum = source ? digest(source) : sha256(bytes);
          if (source) fs.copyFileSync(source,part,fs.constants.COPYFILE_EXCL);
          else fs.writeFileSync(part,bytes,{flag:'wx',mode:0o600});
          const item = {id,name,source,size:fs.statSync(part).size,sha256:sum,
            status:'stored',created_at:Date.now(),original_removed:false};
          staged.push({part,blob,item,stamp});
          flush(part);
          if (digest(part)!==sum || (source && (fingerprint(checkPath(source))!==stamp || digest(source)!==sum))) fail();
        }
        for (const {item,part,blob,stamp} of staged) {
          if (item.source && fingerprint(checkPath(item.source))!==stamp) fail();
          if (checkChain(blob,true)) fail();
          fs.renameSync(part,blob);
          if (digest(blob)!==item.sha256) fail();
          book.items[item.id] = item;
        }
        const result = staged.map(({item:{id,name,sha256,size,original_removed}})=>({id,name,sha256,size,original_removed}));
        book.operations[opId] = envelope(opId,mode,requestHash,result);
        this.commit(book);
        if (mode==='move') {
          for (const [i,{item,blob,stamp}] of staged.entries()) {
            try {
              if (digest(blob)!==item.sha256 || digest(checkPath(item.source))!==item.sha256 ||
                  stamp!==fingerprint(checkPath(item.source))) continue;
              fs.unlinkSync(item.source);
              result[i].original_removed = item.original_removed = true;
            } catch { /* keep the original on uncertainty; report false in receipt */ }
          }
          this.commit(book);
        }
        return result;
      } finally {
        for (const {part} of staged) fs.rmSync(part,{force:true});
      }
    });
  }
  spitOut(itemId,targetDir=null,operationId=randomUUID()) {
    validId(itemId);
    const requested = targetDir==null ? null : this.#outside(safePath(targetDir));
    const requestHash = hash(['spit',itemId,requested && key(requested)]);
    return this.#locked(()=>{
      const book = this.#read() ?? empty();
      const prior = existing(book,operationId,requestHash);
      if (prior) return prior;
      const item = Object.hasOwn(book.items,itemId) && book.items[itemId];
      if (!item || item.status!=='stored') conflict();
      const blob = path.join(this.files,itemId);
      if (digest(blob)!==item.sha256) fail();
      const replay = !!book.pending;
      if (!replay) {
        const original = item.source && path.dirname(item.source);
        const dir = requested ?? (original && checkChain(original,true) ? original : this.desktop);
        this.#outside(checkPath(dir,true));
        let dest = path.join(dir,item.name);
        const {name,ext} = path.parse(item.name);
        while (fs.lstatSync(dest,{throwIfNoEntry:false})) {
          dest = path.join(dir,name+'_星米取回_'+randomBytes(2).toString('hex')+ext);
        }
        book.pending = {operation_id:operationId,itemId,request_hash:requestHash,dest};
        this.commit(book);
      }
      const {dest} = book.pending;
      this.#outside(checkPath(path.dirname(dest),true));
      if (!replay || !checkChain(dest,true)) {
        fs.copyFileSync(blob,dest,fs.constants.COPYFILE_EXCL);
        flush(dest);
      }
      if (digest(checkPath(dest))!==item.sha256 || digest(blob)!==item.sha256) fail();
      const parent = key(path.dirname(dest));
      const restoreHint = parent===key(path.resolve(this.desktop)) ? '桌面'
        : item.source && parent===key(path.dirname(item.source)) ? '原目录' : '指定目录';
      const result = {id:itemId,name:path.basename(dest),sha256:item.sha256,restoreHint};
      item.status = 'returned';
      item.returned_at = Date.now();
      book.pending = null;
      book.operations[operationId] = envelope(operationId,'spit',requestHash,result);
      this.commit(book);
      return result;
    });
  }
  stats() {
    const book = this.#read() ?? empty();
    let storedCount = 0, storedBytes = 0, returnedCount = 0, returnedBytes = 0;
    for (const item of Object.values(book.items)) {
      if (item.status === 'stored') {
        storedCount++;
        storedBytes += item.size;
      } else if (item.status === 'returned' && !item.purged) {
        const blob = path.join(this.files, item.id);
        const stat = checkChain(blob, true);
        if (stat?.isFile()) {
          returnedCount++;
          returnedBytes += stat.size;
        }
      }
    }
    return { storedCount, storedBytes, returnedCount, returnedBytes, totalBytes: storedBytes + returnedBytes };
  }
  purgeReturned(maxAgeMs = 0) {
    if (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) || maxAgeMs < 0)
      throw new TypeError('清理时间无效。');
    return this.#locked(() => {
      const current = this.#read();
      if (!current) return { purged: 0, freedBytes: 0, remainingReturned: 0 };
      const now = Date.now();
      let purged = 0, freedBytes = 0, remainingReturned = 0;
      let dirty = false;
      for (const item of Object.values(current.items)) {
        if (item.status !== 'returned' || current.pending?.itemId === item.id) continue;
        const blob = path.join(this.files, item.id);
        const stat = checkChain(blob, true);
        if (!stat?.isFile()) {
          if (!item.purged) { item.purged = true; dirty = true; }
          continue;
        }
        const stamp = Number.isSafeInteger(item.returned_at) ? item.returned_at
          : Number.isSafeInteger(item.created_at) ? item.created_at : Math.floor(stat.mtimeMs);
        if (maxAgeMs === 0 || now - stamp >= maxAgeMs) {
          fs.rmSync(blob, { force: true });
          item.purged = true;
          dirty = true;
          purged++;
          freedBytes += stat.size;
        } else {
          remainingReturned++;
        }
      }
      if (dirty) this.commit(current);
      return { purged, freedBytes, remainingReturned };
    });
  }
}
