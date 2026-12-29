import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { atomicWrite, dataDir, partition, sha256, validId } from './common.mjs';
import { checkChain, prepareDir, redact } from './redactor.mjs';

const VERSION = 2;
const PARTS = ['work', 'chat'];
const PERSONAS = [
  ['xingmi','星米','活泼温柔，喜欢发现小小的好消息。'],
  ['matcha','抹茶','沉静细心，先倾听，再给简短的建议。'],
  ['cocoa','可可','直爽俏皮，善于把大事拆成小步骤。']
];
const [defaultPersonaId,,defaultDescription] = PERSONAS[0];
export function isDefaultPersona({id,description}) {
  return id===defaultPersonaId && description===defaultDescription;
}
export class MemoryCorruptError extends Error {}
function refuse() { throw new MemoryCorruptError('记忆库不完整或版本不兼容，已停止写入。'); }
function verify(db) {
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) refuse();
  const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  if (!versions.length || versions.some((r,i) => r.version !== i+1) ||
      db.prepare('PRAGMA user_version').get().user_version !== versions.length ||
      versions.length > VERSION) refuse();
  for (const p of PARTS) {
    for (const suffix of ['memories','personas','moods','watermarks']) {
      const name = p + '_' + suffix;
      const schema = db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?').get('table',name);
      if (!schema?.sql.includes(`CHECK(partition='${p}')`) ||
          db.prepare(`SELECT 1 FROM ${name} WHERE partition != ?`).get(p)) refuse();
    }
    db.prepare(`SELECT id,text,tags,status,supersedes_id,terms FROM ${p}_memories LIMIT 0`);
    if (db.prepare(`SELECT count(*) AS n FROM ${p}_personas WHERE active=1`).get().n !== 1) refuse();
  }
  return versions.length;
}

function clean(text,max=4096) {
  if (typeof text !== 'string' || text.length > max || !text.trim()) throw new TypeError('文字为空或过长。');
  return redact(text.trim());
}
function tokens(text) {
  const words = new Set();
  for (const [word] of text.normalize('NFKC').toLowerCase().matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-z0-9]+/gu)) {
    if (/^[a-z0-9]/.test(word)) words.add(word);
    else {
      const chars = [...word];
      for (let i=0;i<chars.length;i++) {
        words.add(chars[i]);
        if (i) words.add(chars[i-1]+chars[i]);
      }
    }
  }
  return [...words];
}
function rowData({terms, tags, ...row}) { return {...row, tags:JSON.parse(tags)}; }

function createTables(db,p) {
  const part = `partition TEXT NOT NULL DEFAULT '${p}' CHECK(partition='${p}')`;
  db.exec(`
    CREATE TABLE ${p}_memories(
      id INTEGER PRIMARY KEY, ${part}, text TEXT NOT NULL, tags TEXT NOT NULL,
      terms TEXT NOT NULL, created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded')),
      supersedes_id INTEGER UNIQUE REFERENCES ${p}_memories(id));
    CREATE TABLE ${p}_personas(
      id TEXT PRIMARY KEY, ${part}, name TEXT NOT NULL, description TEXT NOT NULL,
      active INTEGER NOT NULL CHECK(active IN (0,1)));
    CREATE UNIQUE INDEX ${p}_one_persona ON ${p}_personas(active) WHERE active=1;
    CREATE TABLE ${p}_moods(id INTEGER PRIMARY KEY, ${part}, action TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE ${p}_watermarks(conversation_id TEXT PRIMARY KEY, ${part}, updated_at INTEGER NOT NULL);
  `);
  for (const [id,name,desc] of PERSONAS) db.prepare(
    `INSERT INTO ${p}_personas(id,name,description,active) VALUES(?,?,?,?)`
  ).run(id,name,desc,Number(id===defaultPersonaId));
}

function indexTables(db,p) {
  db.exec(`CREATE INDEX ${p}_recent ON ${p}_memories(status,id DESC)`);
  // FTS5 virtual tables don't accept CHECK constraints. External content
  // comes exclusively from the CHECK-constrained table of this partition.
  try {
    db.exec(`CREATE VIRTUAL TABLE ${p}_fts USING fts5(terms, partition UNINDEXED,
      content='${p}_memories',content_rowid='id')`);
  } catch (error) {
    if (/no such module: fts5/i.test(error.message)) return;
    throw error;
  }
  db.exec(`INSERT INTO ${p}_fts(${p}_fts) VALUES('rebuild');
    CREATE TRIGGER ${p}_index AFTER INSERT ON ${p}_memories BEGIN
      INSERT INTO ${p}_fts(rowid,terms,partition) VALUES(new.id,new.terms,new.partition);
    END;`);
}

export class MemoryDB {
  static async open(dir=dataDir(), {targetVersion=VERSION}={}) {
    const store = new MemoryDB();
    try {
      store.dir = prepareDir(dir);
      store.file = path.join(store.dir,'memory.sqlite3');
      store.snapshots = path.join(store.dir,'snapshots');
      const main = checkChain(store.file,true);
      const wal = checkChain(store.file+'-wal',true);
      const shm = checkChain(store.file+'-shm',true);
      const snaps = checkChain(store.snapshots,true);
      if ((!main && (wal || shm || (snaps && fs.readdirSync(store.snapshots).length))) ||
          (main && (!main.isFile() || main.size < 100)) || ![1,2].includes(targetVersion)) refuse();
      const db = store.db = new DatabaseSync(store.file);
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      const version = main ? verify(db) : 0;
      if (version > targetVersion) refuse();
      if (version && version < targetVersion) await store.backup('before-upgrade');
      if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') refuse();
      db.exec('PRAGMA synchronous=FULL;');
      if (version < targetVersion) store.transaction(() => {
        if (!version) db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
        for (let v=version+1;v<=targetVersion;v++) {
          for (const p of PARTS) (v===1 ? createTables : indexTables)(db,p);
          db.prepare('INSERT INTO schema_migrations VALUES(?,?)').run(v,Date.now());
          db.exec('PRAGMA user_version='+v);
        }
      });
      store.version = verify(db);
      store.fts = db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('work_fts','chat_fts')").get().n === 2 &&
        !!db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get();
      return store;
    } catch (err) {
      store.db?.close();
      if (err instanceof MemoryCorruptError) throw err;
      throw new MemoryCorruptError('记忆库无法安全打开。',{cause:err});
    }
  }
  close() { this.db.close(); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  async backup(label='manual') {
    prepareDir(this.snapshots);
    const id = Date.now()+'-'+randomUUID();
    const dest = path.join(this.snapshots,id+'.sqlite3');
    const part = dest+'.part';
    await backup(this.db,part);
    const copy = new DatabaseSync(part);
    let version;
    try {
      // Collapse the snapshot's own WAL before publishing a single cold file.
      if (copy.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') refuse();
      version = verify(copy);
    } finally { copy.close(); }
    const manifest = {id,label,version,sha256:sha256(fs.readFileSync(part))};
    fs.renameSync(part,dest);
    atomicWrite(path.join(this.snapshots,id+'.json'),JSON.stringify(manifest));
    return manifest;
  }
  append(p,text,tags=[],supersedes=null) {
    partition(p);
    text = clean(text);
    if (!Array.isArray(tags) || tags.length>16) throw new TypeError('标签太多。');
    tags = tags.map(tag=>clean(tag,80));
    const terms = tokens([text,...tags].join(' ')).join(' ');
    return this.transaction(() => {
      if (supersedes !== null && (!Number.isSafeInteger(supersedes) ||
          !this.db.prepare(`UPDATE ${p}_memories SET status='superseded' WHERE id=? AND status='active'`)
            .run(supersedes).changes)) throw new TypeError('原记忆已经更新或不存在。');
      return rowData(this.db.prepare(`INSERT INTO ${p}_memories(text,tags,terms,created_at,supersedes_id)
        VALUES(?,?,?,?,?) RETURNING *`).get(text,JSON.stringify(tags),terms,Date.now(),supersedes));
    });
  }
  correct(p,id,text,tags) {
    if (!Number.isSafeInteger(id)) throw new TypeError('编号无效。');
    const old = this.db.prepare(`SELECT tags FROM ${partition(p)}_memories WHERE id=?`).get(id);
    return this.append(p,text,tags ?? JSON.parse(old?.tags ?? '[]'),id);
  }
  timeline(p,limit=20,history=true) {
    if (!Number.isInteger(limit) || limit<1 || limit>100) throw new TypeError('条数无效。');
    return this.db.prepare(`SELECT * FROM ${partition(p)}_memories ${history?'':"WHERE status='active'"}
      ORDER BY id DESC LIMIT ?`).all(limit).map(rowData);
  }
  search(p,q='',limit=20) {
    partition(p);
    if (typeof q !== 'string' || q.length>4096 || !Number.isInteger(limit) || limit<1 || limit>100)
      throw new TypeError('搜索条件无效。');
    const query = redact(q).trim().normalize('NFKC').toLowerCase();
    if (!query) return this.timeline(p,limit,false);
    const keys = tokens(query).slice(0,128);
    const fts = this.fts && keys.length;
    const filter = fts ? `AND id IN (SELECT rowid FROM ${p}_fts WHERE ${p}_fts MATCH ?)` : '';
    const rows = this.db.prepare(`SELECT * FROM ${p}_memories WHERE status='active' ${filter} ORDER BY id DESC`)
      .iterate(...(fts ? [keys.map(k=>'"'+k+'"').join(' OR ')] : []));
    const best = [];
    for (const row of rows) {
      const terms = new Set(row.terms.split(' '));
      let score = row.text.normalize('NFKC').toLowerCase().includes(query) ? 10000 : 0;
      for (const key of keys) if (terms.has(key)) score += key.length>1 ? 10 : 1;
      if (!score) continue;
      best.push({...rowData(row),score});
      best.sort((a,b)=>b.score-a.score || b.id-a.id);
      if (best.length>limit) best.pop();
    }
    return best;
  }
  status(p) {
    const {count} = this.db.prepare(`SELECT count(*) count FROM ${partition(p)}_memories WHERE status='active'`).get();
    return {partition:p,count,version:this.version,fts:this.fts};
  }
  personas(p) { return this.db.prepare(`SELECT * FROM ${partition(p)}_personas ORDER BY rowid`).all(); }
  persona(p) { return this.personas(p).find(x=>x.active); }
  setPersona(p,id,description) {
    partition(p);
    return this.transaction(()=>{
      this.db.exec(`UPDATE ${p}_personas SET active=0`);
      if (!this.db.prepare(`UPDATE ${p}_personas SET active=1, description=coalesce(?,description) WHERE id=?`)
        .run(description===undefined ? null : clean(description,500),validId(id)).changes)
        throw new TypeError('没有找到这个伙伴。');
      return this.persona(p);
    });
  }
  mood(p,action) {
    this.db.prepare(`INSERT INTO ${partition(p)}_moods(action,created_at) VALUES(?,?)`).run(clean(action,40),Date.now());
  }
  watermark(cid,time) {
    this.db.prepare(`INSERT INTO work_watermarks VALUES(?,'work',?)
      ON CONFLICT(conversation_id) DO UPDATE SET updated_at=max(updated_at,excluded.updated_at)`)
      .run(validId(cid),time);
  }
}
export const openMemory = (...args)=>MemoryDB.open(...args);
