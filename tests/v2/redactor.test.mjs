import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { checkPath, safePath, redact } from '../../lib/redactor.mjs';
import { strictJSON } from '../../lib/common.mjs';

test('credentials, cookies, PEM, username and local paths are scrubbed',()=>{
  const secret=randomUUID().replaceAll('-','');
  for (const s of ['api key = ','api_key=','Authorization: Bearer ','Basic ','csrf_token=','password=',
    'username: ','X-Codeium-Csrf-Token: ','sk-proj-','ghp_','github_pat_','AIza','AKIA','xoxp-',
    'Cookie: secret=xxx; second=','D:\\private\\','/private/','/home/','\\\\host\\folder\\',
    'C:\\Users\\','~/.ssh/','~/.gemini/','refresh_token=']) {
    assert.ok(!redact(s+secret).includes(secret),s);
  }
  for (const s of [`eyJ${secret}.data.signature`,`"secret": "${secret}"`,
    `https://name:${secret}@localhost`,`-----BEGIN RSA PRIVATE KEY-----\n${secret}\n-----END RSA PRIVATE KEY-----`,
    `-----BEGIN PRIVATE KEY-----\n${secret}`]) assert.ok(!redact(s).includes(secret));
  assert.equal(redact('C:\\Users\\'+secret+'\\file'),'C:\\Users\\<USER>\\file');
  assert.equal(redact('星米在看星星。'),'星米在看星星。');
});
test('raw traversal, device namespace, ADS, credentials, browser and OS aliases denied',()=>{
  for (const s of ['../x','a/../b','C:etc','C:\\a\\..\\b','file.txt:data','//remote/share',
    '\\\\?\\C:\\file','nul','LPT1.txt','COM¹.txt','con .txt','conout$','aux.log','a.','foo /x',
    'source/.ssh/id','a/.git/index','a/.aws/config','a/.gemini/app','.env.local','profile.key.bak',
    'Windows/a','Program Files/a','PROGRA~1/foo','Google/Chrome/Default/db','Microsoft/Edge/Default/DB',
    'Login Data-journal','key4.db','id_ed25519','id_rsa.pub','credentials.json','a/.kube/config',
    'n.pem','user data/account','a\u0000b']) assert.throws(()=>safePath(s),TypeError,s);
  assert.ok(checkPath('plugin.json').endsWith('plugin.json'));
});
test('duplicate keys including escaped names, infinity, invalid UTF-8 and deep nesting rejected',()=>{
  for (const raw of ['{"x":1,"x":2}','{"a":{"x":1,"\\u0078":0}}','[1e999]',Buffer.from([34,255,34]),
    '['.repeat(80)+']'.repeat(80)]) assert.throws(()=>strictJSON(raw));
  assert.deepEqual(strictJSON('[{"x":"x:5"},{"x":1}]'),[{x:'x:5'},{x:1}]);
});
