import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { atomicWrite, dataDir, partition, sha256, validId } from './common.mjs';
import { checkChain, prepareDir, redact } from './redactor.mjs';

const VERSION = 3;
const CHAT_HISTORY_LIMIT = 60;
const MAX_SNAPSHOTS = 5;
const MOOD_RING_LIMIT = 64;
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
    const tables = versions.length >= 3
      ? ['memories','personas','moods','watermarks','chat_turns']
      : ['memories','personas','moods','watermarks'];
    for (const suffix of tables) {
      const name = p + '_' + suffix;
      const schema = db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?').get('table',name);
      if (!schema?.sql.includes(`CHECK(partition='${p}')`) ||
          db.prepare(`SELECT 1 FROM ${name} WHERE partition != ?`).get(p)) refuse();
    }
    db.prepare(`SELECT id,text,tags,status,supersedes_id,terms${versions.length >= 3 ? ',pinned' : ''} FROM ${p}_memories LIMIT 0`);
    if (versions.length >= 3) db.prepare(`SELECT id,role,text,action,created_at FROM ${p}_chat_turns LIMIT 0`);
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
function rowData({terms, tags, pinned, ...row}) {
  return {...row, tags:JSON.parse(tags), ...(pinned!==undefined ? {pinned:Boolean(pinned)} : {})};
}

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

function upgradeV3(db,p) {
  const part = `partition TEXT NOT NULL DEFAULT '${p}' CHECK(partition='${p}')`;
  const hasFts = !!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(p + '_fts');
  db.exec(`
    CREATE TABLE ${p}_chat_turns(
      id INTEGER PRIMARY KEY, ${part},
      role TEXT NOT NULL CHECK(role IN ('user','assistant')),
      text TEXT NOT NULL,
      action TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX ${p}_chat_turns_recent ON ${p}_chat_turns(id DESC);
    DROP TRIGGER IF EXISTS ${p}_index;
    DROP INDEX IF EXISTS ${p}_recent;
    CREATE TABLE ${p}_memories_v3(
      id INTEGER PRIMARY KEY, ${part}, text TEXT NOT NULL, tags TEXT NOT NULL,
      terms TEXT NOT NULL, created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','archived')),
      supersedes_id INTEGER UNIQUE REFERENCES ${p}_memories(id),
      pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1))
    );
    INSERT INTO ${p}_memories_v3(id,partition,text,tags,terms,created_at,status,supersedes_id,pinned)
      SELECT id,partition,text,tags,terms,created_at,status,supersedes_id,0 FROM ${p}_memories;
    DROP TABLE ${p}_memories;
    ALTER TABLE ${p}_memories_v3 RENAME TO ${p}_memories;
    CREATE INDEX ${p}_recent ON ${p}_memories(status,pinned DESC,id DESC);
  `);
  if (hasFts) {
    db.exec(`INSERT INTO ${p}_fts(${p}_fts) VALUES('rebuild');
      CREATE TRIGGER ${p}_index AFTER INSERT ON ${p}_memories BEGIN
        INSERT INTO ${p}_fts(rowid,terms,partition) VALUES(new.id,new.terms,new.partition);
      END;`);
  }
}

export class MemoryDB {
  #moods = { work: [], chat: [] };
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
          (main && (!main.isFile() || main.size < 100)) || ![1,2,3].includes(targetVersion)) refuse();
      const db = store.db = new DatabaseSync(store.file);
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      const version = main ? verify(db) : 0;
      if (version > targetVersion) refuse();
      if (version && version < targetVersion) await store.backup('before-upgrade');
      if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') refuse();
      db.exec('PRAGMA synchronous=FULL;');
      if (version < targetVersion) {
        const needsTableRebuild = version < 3 && targetVersion >= 3;
        if (needsTableRebuild) db.exec('PRAGMA foreign_keys=OFF;');
        try {
          store.transaction(() => {
            if (!version) db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
            for (let v=version+1;v<=targetVersion;v++) {
              const step = v===1 ? createTables : v===2 ? indexTables : upgradeV3;
              for (const p of PARTS) step(db,p);
              db.prepare('INSERT INTO schema_migrations VALUES(?,?)').run(v,Date.now());
              db.exec('PRAGMA user_version='+v);
            }
          });
        } finally {
          if (needsTableRebuild) db.exec('PRAGMA foreign_keys=ON;');
        }
      }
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
    this.#pruneSnapshots();
    return manifest;
  }
  #pruneSnapshots() {
    try {
      const manifests = fs.readdirSync(this.snapshots)
        .filter(n => n.endsWith('.json'))
        .map(n => ({ name: n, id: n.slice(0, -5), ts: Number(n.split('-')[0]) || 0 }))
        .sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));
      for (const stale of manifests.slice(MAX_SNAPSHOTS)) {
        fs.rmSync(path.join(this.snapshots, stale.name), { force: true });
        fs.rmSync(path.join(this.snapshots, stale.id + '.sqlite3'), { force: true });
      }
    } catch { /* snapshot pruning is best-effort */ }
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
  setPinned(p,id,pinned) {
    partition(p);
    if (!Number.isSafeInteger(id) || id < 1 || typeof pinned !== 'boolean') throw new TypeError('参数无效。');
    const row = this.db.prepare(`UPDATE ${p}_memories SET pinned=? WHERE id=? AND status='active' RETURNING *`)
      .get(Number(pinned), id);
    if (!row) throw new TypeError('这条记事不存在或已经失效。');
    return rowData(row);
  }
  archive(p,id) {
    partition(p);
    if (!Number.isSafeInteger(id) || id < 1) throw new TypeError('编号无效。');
    const row = this.db.prepare(`UPDATE ${p}_memories SET status='archived', pinned=0 WHERE id=? AND status='active' RETURNING *`)
      .get(id);
    if (!row) throw new TypeError('这条记事不存在或已经删除。');
    return rowData(row);
  }
  timeline(p,limit=20,history=true) {
    if (!Number.isInteger(limit) || limit<1 || limit>100) throw new TypeError('条数无效。');
    const order = !history && this.version >= 3 ? 'pinned DESC, id DESC' : 'id DESC';
    return this.db.prepare(`SELECT * FROM ${partition(p)}_memories ${history?'':"WHERE status='active'"}
      ORDER BY ${order} LIMIT ?`).all(limit).map(rowData);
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
      best.sort((a,b)=>b.score-a.score || Number(Boolean(b.pinned))-Number(Boolean(a.pinned)) || b.id-a.id);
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
    const part = partition(p);
    const entry = { partition: part, action: clean(action,40), created_at: Date.now() };
    const ring = this.#moods[part];
    ring.push(entry);
    if (ring.length > MOOD_RING_LIMIT) ring.shift();
    return entry;
  }
  recentMoods(p,limit=16) {
    const part = partition(p);
    if (!Number.isInteger(limit) || limit < 1 || limit > MOOD_RING_LIMIT) throw new TypeError('条数无效。');
    return this.#moods[part].slice(-limit);
  }
  watermark(cid,time) {
    this.db.prepare(`INSERT INTO work_watermarks VALUES(?,'work',?)
      ON CONFLICT(conversation_id) DO UPDATE SET updated_at=max(updated_at,excluded.updated_at)`)
      .run(validId(cid),time);
  }
  appendChatTurn(p,role,text,action='') {
    partition(p);
    if (role!=='user' && role!=='assistant') throw new TypeError('无效的角色。');
    text = clean(text,4096);
    if (typeof action!=='string' || action.length>40) throw new TypeError('动作无效。');
    const cleanAction = action.trim() ? redact(action.trim()).slice(0,40) : '';
    return this.transaction(() => {
      const row = this.db.prepare(`INSERT INTO ${p}_chat_turns(role,text,action,created_at)
        VALUES(?,?,?,?) RETURNING id,partition,role,text,action,created_at`).get(role,text,cleanAction,Date.now());
      this.db.prepare(`DELETE FROM ${p}_chat_turns WHERE id NOT IN (
        SELECT id FROM ${p}_chat_turns ORDER BY id DESC LIMIT ?)`).run(CHAT_HISTORY_LIMIT);
      return row;
    });
  }
  chatHistory(p,limit=CHAT_HISTORY_LIMIT) {
    partition(p);
    if (!Number.isInteger(limit) || limit<1 || limit>CHAT_HISTORY_LIMIT) throw new TypeError('条数无效。');
    return this.db.prepare(`SELECT id,partition,role,text,action,created_at FROM (
      SELECT id,partition,role,text,action,created_at FROM ${p}_chat_turns ORDER BY id DESC LIMIT ?
    ) ORDER BY id ASC`).all(limit);
  }
  clearChatHistory(p) {
    partition(p);
    const {changes} = this.db.prepare(`DELETE FROM ${p}_chat_turns`).run();
    return {partition:p,cleared:changes};
  }
}
export const openMemory = (...args)=>MemoryDB.open(...args);
