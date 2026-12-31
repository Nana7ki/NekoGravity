import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Vault,LedgerRecoveryNeededError,LedgerCorruptError,ConflictError,IntegrityError } from '../../lib/vault.mjs';
import { sha256 } from '../../lib/common.mjs';
import { sandbox,child } from './helpers.mjs';

function setup(t) {
  const dir=sandbox(t), source=path.join(dir,'报告.txt'), desktop=path.join(dir,'desktop');
  fs.mkdirSync(desktop);
  fs.writeFileSync(source,'original');
  const v=new Vault(path.join(dir,'vault'),desktop);
  return {v,dir,desktop,source};
}
test('four ledger states and refusal to recreate a missing or damaged ledger',t=>{
  const {v,source}=setup(t);
  assert.equal(v.ledgerState(),'fresh_empty');
  const [a]=v.swallow([source]);
  assert.equal(v.ledgerState(),'ok');
  const book=JSON.parse(fs.readFileSync(v.ledger));
  assert.ok(fs.existsSync(v.ledger+'.bak'));
  book.items[a.id].name='tampered';
  for (const bytes of [JSON.stringify(book),'{}','{','{"a":1,"a":2}']) {
    fs.writeFileSync(v.ledger,bytes);
    assert.equal(v.ledgerState(),'corrupt');
    assert.throws(()=>v.swallow([source],'move'),LedgerCorruptError);
    assert.throws(()=>v.spitOut(a.id),LedgerCorruptError);
    assert.equal(fs.readFileSync(v.ledger,'utf8'),bytes);
  }
  fs.unlinkSync(v.ledger);
  assert.equal(v.ledgerState(),'missing_with_blobs');
  assert.throws(()=>v.swallow([source]),LedgerRecoveryNeededError);
  assert.ok(!fs.existsSync(v.ledger));
  assert.ok(fs.existsSync(source));
});
test('copy and move requests bind operation IDs to the normalized ordered paths and mode',t=>{
  const {v,source,desktop}=setup(t);
  const receipt=v.swallow([source],'copy','op');
  assert.deepEqual(v.swallow([source],'copy','op'),receipt);
  const book=JSON.parse(fs.readFileSync(v.ledger));
  assert.equal(book.operations.op.request_hash,sha256(JSON.stringify(['copy',[process.platform==='win32'?source.toLowerCase():source]])));
  assert.equal(receipt[0].sha256,sha256('original'));
  assert.throws(()=>v.swallow([source],'move','op'),ConflictError);
  assert.throws(()=>v.swallow([desktop],'copy','op'),ConflictError);
  assert.throws(()=>v.swallow([source,source]));
  assert.throws(()=>v.swallow([source],'copy','__proto__'));
  assert.ok(fs.existsSync(source));
  const moved=v.swallow([source],'move','op2');
  assert.ok(moved[0].original_removed);
  assert.ok(!fs.existsSync(source));
  assert.deepEqual(v.swallow([source],'move','op2'),moved);
  assert.equal(v.list().length,2);
});
test('reject entire bad batch, retain source on commit interruption or post-commit tamper',t=>{
  const {v,dir,source}=setup(t);
  assert.throws(()=>v.swallow([source,path.join(dir,'missing')],'move'));
  assert.deepEqual(fs.readdirSync(v.files),[]);
  const commit=v.commit.bind(v);
  v.commit=b=>{
    if (b.operations.move) throw new Error('crash');
    commit(b);
  };
  assert.throws(()=>v.swallow([source],'move','move'),/crash/);
  assert.equal(fs.readFileSync(source,'utf8'),'original');
  assert.equal(v.list().length,0);
  assert.ok(fs.readdirSync(v.files).every(f=>!f.endsWith('.part')));
  v.commit=b=>{commit(b); fs.writeFileSync(source,'modified');};
  assert.equal(v.swallow([source],'move','move2')[0].original_removed,false);
  assert.equal(fs.readFileSync(source,'utf8'),'modified');
});
test('spit records pending first, guards unrelated calls, recovers after final commit crash without overwriting',t=>{
  const {v,dir,source,desktop}=setup(t);
  const [{id}]=v.swallow([source]);
  const commit=v.commit.bind(v);
  v.commit=b=>{if (b.operations.restore) throw new Error('crash');commit(b);};
  assert.throws(()=>v.spitOut(id,dir,'restore'),/crash/);
  const again=new Vault(v.root,desktop);
  assert.equal(again.list()[0].pending,'restore');
  assert.throws(()=>again.spitOut(id,desktop,'restore'),ConflictError);
  assert.throws(()=>again.swallow([source]),ConflictError);
  assert.throws(()=>again.spitOut(id,dir,'another'),ConflictError);
  const receipt=again.spitOut(id,dir,'restore');
  assert.match(receipt.name,/^报告_星米取回_[a-f0-9]{4}\.txt$/);
  assert.deepEqual(again.spitOut(id,dir,'restore'),receipt);
  assert.equal(fs.readdirSync(dir).filter(n=>n.endsWith('.txt')).length,2);
  assert.equal(fs.readFileSync(source,'utf8'),'original');
  assert.equal(fs.readFileSync(path.join(dir,receipt.name),'utf8'),'original');
  assert.deepEqual(again.list(),[]);
});
test('tampered blob cannot be returned and vanished origin falls back to desktop',t=>{
  const {v,dir,source,desktop}=setup(t);
  const [{id}]=v.swallow([source]);
  fs.writeFileSync(path.join(v.files,id),'tampered');
  assert.throws(()=>v.spitOut(id),IntegrityError);
  const gone=path.join(dir,'gone');
  fs.mkdirSync(gone);
  const other=path.join(gone,'test.txt');
  fs.writeFileSync(other,'copy');
  const [b]=v.swallow([other],'move');
  fs.rmdirSync(gone);
  const receipt=v.spitOut(b.id);
  assert.equal(fs.readFileSync(path.join(desktop,receipt.name),'utf8'),'copy');
});
test('ancestor symlinks/junctions, hardlinks, traversal, vault self-ingestion and sensitive upload names refused',t=>{
  const {v,dir,desktop,source}=setup(t);
  const [{id}]=v.swallow([source]);
  const alias=path.join(dir,'junction');
  fs.symlinkSync(desktop,alias,process.platform==='win32'?'junction':'dir');
  fs.writeFileSync(path.join(desktop,'x'),'data');
  assert.throws(()=>v.swallow([path.join(alias,'x')]));
  assert.throws(()=>v.spitOut(id,alias));
  assert.throws(()=>v.swallow([desktop+'/../报告.txt']));
  assert.throws(()=>v.swallow([v.ledger]));
  assert.throws(()=>v.spitOut('../outside'));
  for (const name of ['../../key','C:\\a','Login Data','file.pem','NUL.txt','a:stream'])
    assert.throws(()=>v.upload([{name,data:'eA=='}]));
  fs.linkSync(source,path.join(dir,'link'));
  assert.throws(()=>v.swallow([source],'move'));
  assert.equal(fs.readFileSync(source,'utf8'),'original');
});
test('abrupt Windows process exit after intent releases the OS lock and permits exact replay',async t=>{
  const {dir,desktop,source,v}=setup(t);
  const [{id}]=v.swallow([source]);
  if (process.platform!=='win32') {
    assert.equal(v.spitOut(id,desktop,'return').name,'报告.txt');
    return;
  }
  const code=`import {Vault} from './lib/vault.mjs';
    const [root,dir,id]=process.argv.slice(1);
    const v=new Vault(root,dir),save=v.commit.bind(v);
    v.commit=b=>{save(b);if(b.pending)process.exit(0);};
    v.spitOut(id,dir,'return');`;
  await child(['--input-type=module','-e',code,v.root,desktop,id],dir);
  assert.equal(v.list()[0].pending,'return');
  assert.ok(!fs.existsSync(v.lock));
  assert.equal(v.spitOut(id,desktop,'return').name,'报告.txt');
  assert.equal(fs.readFileSync(path.join(desktop,'报告.txt'),'utf8'),'original');
});
test('parallel processes serialize a repeated operation under .lock',async t=>{
  const {v,source,dir}=setup(t);
  const code="import {Vault} from './lib/vault.mjs';console.log(JSON.stringify(new Vault(process.argv[1]).swallow([process.argv[2]],'copy','repeat')))";
  const results=await Promise.all(Array.from({length:4},()=>child(['--input-type=module','-e',code,v.root,source],dir)));
  assert.equal(new Set(results.map(s=>JSON.parse(s)[0].id)).size,1);
  assert.equal(v.list().length,1);
  assert.equal(fs.readdirSync(v.files).length,1);
  assert.ok(!fs.existsSync(v.lock));
});
test('WP3.4: vault stats and purgeReturned reclaim returned blobs while keeping ledger idempotency',t=>{
  const {v,source,desktop}=setup(t);
  const [{id:id1}]=v.swallow([source],'copy','op-1');
  const [{id:id2}]=v.swallow([source],'copy','op-2');
  const spitRes=v.spitOut(id1,desktop,'spit-1');
  let st=v.stats();
  assert.equal(st.storedCount,1);
  assert.equal(st.returnedCount,1);
  assert.ok(st.returnedBytes>0 && st.totalBytes===st.storedBytes+st.returnedBytes);
  // Age filter skips fresh returned blob
  const skipped=v.purgeReturned(60*60*1000);
  assert.equal(skipped.purged,0);
  assert.equal(skipped.remainingReturned,1);
  // Zero-age purge reclaims returned blob only, keeps stored blob and idempotent spit receipt
  const cleaned=v.purgeReturned(0);
  assert.equal(cleaned.purged,1);
  assert.ok(cleaned.freedBytes>0);
  assert.equal(fs.existsSync(path.join(v.files,id1)),false);
  assert.equal(fs.existsSync(path.join(v.files,id2)),true);
  assert.deepEqual(v.spitOut(id1,desktop,'spit-1'),spitRes);
  assert.equal(v.ledgerState(),'ok');
  st=v.stats();
  assert.equal(st.returnedCount,0);
  assert.equal(st.storedCount,1);
});
