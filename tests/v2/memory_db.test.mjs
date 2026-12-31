import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openMemory, MemoryCorruptError } from '../../lib/memory_db.mjs';
import { sha256 } from '../../lib/common.mjs';
import { sandbox } from './helpers.mjs';

test('durable pragmas, physical separation, FTS5 and SQL partition checks',async t=>{
  const m=await openMemory(sandbox(t));
  t.after(()=>m.close());
  for (const [p,want] of Object.entries({journal_mode:'wal',synchronous:2,foreign_keys:1,busy_timeout:5000}))
    assert.equal(Object.values(m.db.prepare('PRAGMA '+p).get())[0],want);
  for (const p of ['work','chat']) {
    m.append(p,'不同的'+p);
    m.mood(p,'happy');
    assert.equal(m.recentMoods(p).length,1);
    assert.equal(m.db.prepare(`SELECT count(*) n FROM ${p}_moods`).get().n,0);
    m.db.prepare(`INSERT INTO ${p}_moods(action,created_at) VALUES(?,?)`).run('happy',1);
    m.db.prepare(`INSERT INTO ${p}_watermarks VALUES(?,?,?)`).run('x',p,1);
    for (const suffix of ['memories','personas','watermarks','moods']) {
      assert.throws(()=>m.db.exec(`UPDATE ${p}_${suffix} SET partition='${p==='chat'?'work':'chat'}'`),/CHECK/);
    }
    if (m.fts) assert.equal(m.db.prepare(`SELECT partition FROM ${p}_fts WHERE ${p}_fts MATCH ?`).get(p).partition,p);
    assert.equal(m.timeline(p).length,1);
  }
  assert.throws(()=>m.search('chat; DROP TABLE work_memories',''));
  m.setPersona('work','matcha','工作专用');
  assert.equal(m.persona('chat').id,'xingmi');
  assert.throws(()=>m.setPersona('work','unknown'));
  assert.equal(m.persona('work').description,'工作专用');
});
test('rank exact CJK, short terms, English and tags above recency with and without FTS',async t=>{
  const m=await openMemory(sandbox(t));
  t.after(()=>m.close());
  const first=m.append('work','星米的项目叫 Aurora',['皮肤']);
  m.append('chat','星米的私事');
  for (let i=0;i<45;i++) m.append('work','星空与大米 '+i);
  for (const fts of [m.fts,false]) {
    m.fts=fts;
    for (const q of ['星米','项目','皮肤','AURORA','项']) assert.equal(m.search('work',q,1)[0].id,first.id);
    assert.deepEqual(m.search('chat','Aurora'),[]);
    assert.equal(m.search('work','星米')[0].partition,'work');
  }
});
test('correction chain, rejected double edits, redaction and reopening',async t=>{
  const dir=sandbox(t);
  let m=await openMemory(dir);
  const a=m.append('work','old fact',['password=hidden_tag']);
  const b=m.correct('work',a.id,'new token=hidden_text');
  assert.throws(()=>m.correct('work',a.id,'lost'));
  assert.throws(()=>m.correct('chat',b.id,'leak'));
  m.close();
  m=await openMemory(dir);
  t.after(()=>m.close());
  assert.equal(m.status('work').count,1);
  assert.equal(m.timeline('work')[0].supersedes_id,a.id);
  assert.equal(m.timeline('work')[1].status,'superseded');
  assert.equal(m.search('work','old').length,0);
  assert.doesNotMatch(JSON.stringify(m.timeline('work')),/hidden_/);
});
test('upgrade snapshots preserve prior version, manual backup SHA and downgrade refusal',async t=>{
  const dir=sandbox(t);
  const old=await openMemory(dir,{targetVersion:1});
  old.append('work','升级前');
  old.close();
  const m=await openMemory(dir);
  assert.equal(m.search('work','升级前').length,1);
  const manual=await m.backup();
  m.close();
  const manifests=fs.readdirSync(m.snapshots).filter(n=>n.endsWith('.json'));
  assert.equal(manifests.length,2);
  assert.equal(fs.readdirSync(m.snapshots).length,4);
  for (const name of manifests) {
    const info=JSON.parse(fs.readFileSync(path.join(m.snapshots,name)));
    assert.equal(info.version,info.id===manual.id ? 3 : 1);
    const file=path.join(m.snapshots,info.id+'.sqlite3');
    assert.equal(sha256(fs.readFileSync(file)),info.sha256);
    const snap=new DatabaseSync(file,{readOnly:true});
    assert.equal(snap.prepare('SELECT text FROM work_memories').get().text,'升级前');
    snap.close();
  }
  await assert.rejects(openMemory(dir,{targetVersion:1}),MemoryCorruptError);
  await assert.rejects(openMemory(dir,{targetVersion:2}),MemoryCorruptError);
});
test('v2 to v3 migration preserves correction chains and enforces partitioned chat_turns window',async t=>{
  const dir=sandbox(t);
  const v2=await openMemory(dir,{targetVersion:2});
  const first=v2.append('work','旧架构结论');
  v2.correct('work',first.id,'新架构结论');
  v2.append('chat','陪伴小事');
  v2.close();

  const m=await openMemory(dir);
  t.after(()=>m.close());
  assert.equal(m.version,3);
  assert.equal(m.search('work','新架构').length,1);
  assert.equal(m.timeline('work').length,2);
  assert.equal(m.search('chat','陪伴小事').length,1);

  for (const p of ['work','chat']) {
    m.appendChatTurn(p,'user',`hello ${p} token=hidden_chat_text`);
    m.appendChatTurn(p,'assistant',`reply ${p}`,'happy');
    assert.throws(()=>m.db.exec(`UPDATE ${p}_chat_turns SET partition='${p==='chat'?'work':'chat'}'`),/CHECK/);
  }
  const workHist=m.chatHistory('work');
  assert.equal(workHist.length,2);
  assert.doesNotMatch(workHist[0].text,/hidden_chat_text/);
  assert.match(workHist[0].text,/\[REDACTED\]/);
  assert.equal(workHist[1].action,'happy');

  for (let i=0;i<65;i++) m.appendChatTurn('chat',i%2===0?'user':'assistant','msg-'+i);
  const chatHist=m.chatHistory('chat');
  assert.equal(chatHist.length,60);
  assert.equal(chatHist[0].text,'msg-5');
  assert.equal(chatHist.at(-1).text,'msg-64');

  assert.equal(m.clearChatHistory('work').cleared,2);
  assert.deepEqual(m.chatHistory('work'),[]);
  assert.equal(m.chatHistory('chat').length,60);
});
test('WP3.3: pinned ordering, soft-delete archive, in-memory mood ring, and 5-snapshot rotation',async t=>{
  const dir=sandbox(t);
  const m=await openMemory(dir);
  t.after(()=>m.close());
  const a=m.append('work','早期核心规则');
  const b=m.append('work','较新普通记录');
  const c=m.append('work','临时要删的记录');
  m.setPinned('work',a.id,true);
  const active=m.search('work','',10);
  assert.equal(active[0].id,a.id);
  assert.equal(active[0].pinned,true);
  const archived=m.archive('work',c.id);
  assert.equal(archived.status,'archived');
  assert.equal(m.status('work').count,2);
  assert.ok(!m.search('work','',10).some(r=>r.id===c.id));
  assert.ok(m.timeline('work',10,true).some(r=>r.id===c.id && r.status==='archived'));
  for (let i=0;i<70;i++) m.mood('chat','happy');
  assert.equal(m.recentMoods('chat',64).length,64);
  assert.equal(m.db.prepare('SELECT count(*) n FROM chat_moods').get().n,0);
  for (let i=0;i<7;i++) await m.backup('rot-'+i);
  const manifests=fs.readdirSync(m.snapshots).filter(n=>n.endsWith('.json'));
  assert.equal(manifests.length,5);
  assert.equal(fs.readdirSync(m.snapshots).length,10);
});
test('missing main with WAL, SHM or snapshots never reinitializes',async t=>{
  for (const name of ['memory.sqlite3-wal','memory.sqlite3-shm','snapshots/old.json']) {
    const d=sandbox(t),file=path.join(d,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,'evidence');
    await assert.rejects(openMemory(d),MemoryCorruptError);
    assert.equal(fs.readFileSync(file,'utf8'),'evidence');
    assert.ok(!fs.existsSync(path.join(d,'memory.sqlite3')));
  }
});
test('bad header, broken migrations, future versions, foreign key violations and missing tables stop startup',async t=>{
  for (const sql of ['DELETE FROM schema_migrations WHERE version=1','PRAGMA user_version=99','DROP TABLE work_moods',
    'PRAGMA foreign_keys=OFF; UPDATE work_memories SET supersedes_id=12345',null]) {
    const dir=sandbox(t),m=await openMemory(dir);
    m.append('work','one');
    if (sql) m.db.exec(sql);
    m.close();
    if (!sql) fs.writeFileSync(m.file,'not a database'.repeat(12));
    const bytes=fs.readFileSync(m.file);
    await assert.rejects(openMemory(dir),MemoryCorruptError);
    assert.deepEqual(fs.readFileSync(m.file),bytes);
  }
});
