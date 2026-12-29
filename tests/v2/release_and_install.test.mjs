import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { root, sandbox } from './helpers.mjs';

const python = process.platform === 'win32' ? 'python' : 'python3';
function run(cmd,args,options={}) {
  const reply = spawnSync(cmd,args,{encoding:'utf8',windowsHide:true,timeout:20000,...options});
  if (reply.error) throw reply.error;
  return reply;
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,data);
}

function fixture(t, extracted = false) {
  const dir = sandbox(t);
  const checkout = path.join(dir,'public bundle');
  const source = extracted ? path.join(checkout,'nekogravity') : checkout;
  const script = path.join(checkout,extracted ? 'install.mjs' : 'tools/install_plugin.mjs');
  write(script,fs.readFileSync(path.join(root,'tools/install_plugin.mjs')));
  const files = {
    'plugin.json':JSON.stringify({name:'nekogravity',version:'2.0.0'}),
    'hooks.json':'{}', 'mcp_config.json':'{}', 'tools/ensure_desktop_runtime.mjs':'// setup',
    'hooks/activity.mjs':'// hook', 'lib/a.mjs':'// initial', 'mcp/server.mjs':'// mcp',
    'rules/AGENTS.md':'rules', 'skills/pet/SKILL.md':'pet', 'sidecars/nekogravity/sidecar.json':'{}',
    'skins/gemini-chibi/skin.json':'{}', 'LICENSE':'MIT', 'NOTICE.md':'credits', 'assets/a.png':'image'
  };
  for (const [rel,data] of Object.entries(files)) write(path.join(source,rel),data);
  write(path.join(source,'lib/node_modules/other/a.js'),'ignored');
  write(path.join(source,'lib/.preview/draft'),'ignored');
  write(path.join(source,'lib/debug.log'),'ignored');
  const home = path.join(dir,'home');
  const config = path.join(home,'.gemini/config/config.json');
  const plugins = path.join(path.dirname(config),'plugins');
  const target = path.join(plugins,'nekogravity');
  const history = path.join(plugins,'.nekogravity-history');
  const sentinel = randomUUID();
  write(config,sentinel);
  const stamp = fs.statSync(config).mtimeMs;
  function invoke(args, {fail,defaults,cwd=dir}={}) {
    const r = run(process.execPath,[script,...args,...(defaults ? [] : ['--target-dir',plugins])],
      {cwd,env:{...process.env,HOME:home,USERPROFILE:home}});
    assert.equal(fs.readFileSync(config,'utf8'),sentinel);
    assert.equal(fs.statSync(config).mtimeMs,stamp);
    assert.equal(r.status,fail ? 1 : 0,r.stdout+r.stderr);
    assert.equal(fail ? r.stdout : r.stderr,'');
    const result = JSON.parse(fail ? r.stderr : r.stdout);
    if (fail) assert.ok(result.error);
    else {
      assert.equal(result.plugin,'nekogravity');
      assert.equal(result.target,target);
      assert.equal(typeof result.file_count,'number');
    }
    return result;
  }
  return {dir,source,plugins,target,files,history,invoke};
}

test('Node installer plans without writes, matches Python inventory and preserves config and old snapshots', t=>{
  const {source,plugins,target,history,files,invoke} = fixture(t);
  const list = Object.keys(files).sort();
  const plan = invoke(['install','--dry-run']);
  assert.deepEqual(plan.files,list);
  assert.equal(plan.would_change,true);
  assert.equal(invoke(['status']).matches,false);
  assert.equal(fs.existsSync(plugins),false);
  // Compare the collectors against the same isolated payload.
  const parity = run(python,['-B','-X','utf8','-c',
    'import sys,json,pathlib; from tools.install_plugin import collect_files; print(json.dumps(collect_files(pathlib.Path(sys.argv[1]))))',
    source],{cwd:root});
  assert.equal(parity.status,0,parity.stderr);
  assert.deepEqual(JSON.parse(parity.stdout),list);
  const first = invoke(['install']);
  assert.equal(first.installed,true);
  assert.equal(first.file_count,list.length);
  assert.equal(invoke(['status']).matches,true);
  assert.equal(invoke(['install']).changed,false);
  assert.equal(invoke(['status']).backups,1);
  write(path.join(target,'obsolete.txt'),'preserve');
  write(path.join(source,'lib/a.mjs'),'// upgrade');
  assert.equal(invoke(['status']).matches,false);
  const upgrade = invoke(['install']);
  assert.equal(fs.existsSync(path.join(target,'obsolete.txt')),false);
  assert.equal(invoke(['rollback','--dry-run']).changed,false);
  assert.equal(fs.readFileSync(path.join(target,'lib/a.mjs'),'utf8'),'// upgrade');
  invoke(['rollback','--snapshot',upgrade.backup_id]);
  assert.equal(fs.readFileSync(path.join(target,'obsolete.txt'),'utf8'),'preserve');
  assert.equal(fs.readFileSync(path.join(target,'lib/a.mjs'),'utf8'),'// initial');
  assert.equal(invoke(['uninstall']).installed,false);
  assert.equal(invoke(['uninstall']).changed,false);
  assert.equal(invoke(['rollback']).installed,true);
  assert.equal(fs.readFileSync(path.join(target,'obsolete.txt'),'utf8'),'preserve');
  invoke(['rollback','--snapshot',first.backup_id]);
  assert.equal(fs.existsSync(target),false);
  assert.equal(fs.existsSync(path.join(history,'pending.json')),false);
});

test('standalone install.mjs selects sibling plugin, accepts optional omissions and uses isolated default home',t=>{
  const {source,target,invoke} = fixture(t,true);
  for (const name of ['LICENSE','NOTICE.md','assets']) fs.rmSync(path.join(source,name),{recursive:true});
  assert.equal(invoke([],{defaults:true}).installed,true);
  assert.ok(fs.existsSync(path.join(target,'lib/a.mjs')));
  assert.equal(invoke(['status'],{defaults:true}).matches,true);
  fs.unlinkSync(path.join(source,'hooks.json'));
  invoke(['install'],{fail:true});
  assert.ok(fs.existsSync(path.join(target,'hooks.json')));
});

test('invalid credentials, oversized input, aliases and forged rollback are rejected before replacing files',t=>{
  const {source,target,history,invoke} = fixture(t);
  invoke(['install']);
  const bad = path.join(source,'lib/bad.txt');
  write(bad,'api_'+'key='+randomUUID());
  assert.match(invoke(['install'],{fail:true}).detail,/credential/);
  fs.truncateSync(bad,32*1024*1024+1);
  assert.match(invoke(['install','--dry-run'],{fail:true}).detail,/oversized/);
  fs.unlinkSync(bad);
  fs.linkSync(path.join(source,'lib/a.mjs'),bad);
  invoke(['install'],{fail:true});
  fs.unlinkSync(bad);
  write(path.join(source,'plugin.json'),'{"name":"wrong","na\\u006de":"nekogravity"}');
  assert.match(invoke(['install'],{fail:true}).detail,/duplicate/);
  assert.equal(fs.readFileSync(path.join(target,'lib/a.mjs'),'utf8'),'// initial');
  const id = invoke(['uninstall']).backup_id;
  write(path.join(history,id,'original/lib/a.mjs'),'tampered');
  assert.match(invoke(['rollback'],{fail:true}).detail,/verification/);
  invoke(['rollback','--snapshot','../escape'],{fail:true});
  assert.equal(fs.existsSync(target),false);
});

test('installer and audit refuse directory links including Windows junctions and target ancestors',t=>{
  const {dir,source,plugins,invoke} = fixture(t);
  const outside = path.join(dir,'outside');
  const link = path.join(source,'lib/link');
  write(path.join(outside,'keep'),'untouched');
  fs.symlinkSync(outside,link,process.platform==='win32'?'junction':'dir');
  invoke(['install','--dry-run'],{fail:true});
  assert.equal(audit(source,'--strict').status,1);
  fs.unlinkSync(link);
  fs.symlinkSync(outside,plugins,process.platform==='win32'?'junction':'dir');
  invoke(['install'],{fail:true});
  assert.deepEqual(fs.readdirSync(outside),['keep']);
});

test('Python and Node share verified snapshots, including interrupted directory replacement', t=>{
  const {source,plugins,target,history,invoke} = fixture(t);
  const script = 'tools/install_plugin.py';
  write(path.join(source,script),fs.readFileSync(path.join(root,script)));
  function pythonAction(action) {
    const reply = run(python,['-B','-X','utf8',script,action,'--target-dir',plugins],{cwd:source});
    assert.equal(reply.status,0,reply.stderr);
    return JSON.parse(reply.stdout);
  }
  assert.equal(pythonAction('install').installed,true);
  assert.equal(invoke(['status']).matches,true);
  const removed = invoke(['uninstall']);
  assert.equal(pythonAction('rollback').installed,true);
  assert.equal(invoke(['status']).matches,true);
  assert.equal(pythonAction('uninstall').installed,false);
  assert.equal(invoke(['rollback']).installed,true);
  const key = randomUUID();
  const arch = path.join(history,key);
  const before = JSON.parse(fs.readFileSync(path.join(history,removed.backup_id,'manifest.json')));
  write(path.join(arch,'manifest.json'),JSON.stringify({...before,id:key,action:'install',installed:true,
    after:{...before.files,'new.txt':'0'.repeat(64)}}));
  write(path.join(history,'pending.json'),JSON.stringify({id:key}));
  fs.renameSync(target,path.join(arch,'original'));
  assert.equal(invoke(['status']).interrupted,true);
  assert.equal(invoke(['install']).changed,false);
  assert.equal(invoke(['status']).interrupted,false);
  assert.equal(fs.readFileSync(path.join(target,'lib/a.mjs'),'utf8'),'// initial');
});

test('Windows open directory handle keeps a verified backup and removes stale files on upgrade',
  {skip:process.platform!=='win32'},t=>{
    const {source,target,history,invoke} = fixture(t);
    invoke(['install']);
    write(path.join(target,'old.txt'),'old');
    write(path.join(source,'lib/a.mjs'),'// new');
    const {backup_id} = invoke(['install'],{cwd:target});
    assert.equal(fs.readFileSync(path.join(history,backup_id,'original/old.txt'),'utf8'),'old');
    assert.equal(fs.existsSync(path.join(target,'old.txt')),false);
    assert.equal(invoke(['status']).matches,true);
    invoke(['rollback']);
    assert.equal(fs.readFileSync(path.join(target,'old.txt'),'utf8'),'old');
  });

function audit(dir,...args) {
  return run(python,['-B','-X','utf8',path.join(root,'tools/audit_public.py'),dir,...args],
    {env:{...process.env,USERNAME:'local-test-account'}});
}

test('audit distinguishes HTTP profiles, isolated synthetic fixtures, real paths, accounts and keys',t=>{
  const dir = sandbox(t);
  const file = path.join(dir,'tests/v2/hooks_and_mcp.test.mjs');
  write(file,"'https://www.pixiv.net/users/18604994' 'file:///" + ['C:','Users','SyntheticName','Sketch'].join('/')+"'");
  assert.equal(audit(dir).status,0);
  assert.match(audit(dir,'--include-tests').stdout,/\[profile\]/);
  assert.equal(audit(dir,'--strict').status,1);
  fs.appendFileSync(file,[
    '', 'local-test-account', ['D:','用户','工作区'].join('/'), ['C:','Users','Someone'].join('/'),
    'api_'+'key='+randomUUID()
  ].join('\n'));
  const result = audit(dir);
  assert.equal(result.status,1);
  for (const rule of ['local account','drive path','profile','credential']) assert.ok(result.stdout.includes('['+rule+']'),result.stdout);
  assert.doesNotMatch(result.stdout,/Someone|local-test-account/);
  fs.unlinkSync(file);
  write(path.join(dir,'data/private'),'local-test-account');
  assert.equal(audit(dir).status,0);
  assert.equal(audit(dir,'--strict').status,1);
});

test('PNG text chunks are inspected even under compression', t=>{
  const dir = sandbox(t);
  function chunk(type,body) {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(body.length);
    return Buffer.concat([n,Buffer.from(type),body,Buffer.alloc(4)]);
  }
  const text = Buffer.from('local-test-account');
  for (const [type,body] of [['tEXt',text],['zTXt',Buffer.concat([Buffer.alloc(1),deflateSync(text)])],
    ['iTXt',Buffer.concat([Buffer.from([1,0,0,0]),deflateSync(text)])]]) {
    write(path.join(dir,type+'.png'), Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
      chunk(type,Buffer.concat([Buffer.from('key\0'),body])),chunk('IEND',Buffer.alloc(0))]));
  }
  const result = audit(dir,'--strict');
  assert.equal(result.status,1);
  assert.match(result.stdout,/3 findings/);
});
