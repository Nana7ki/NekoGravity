import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { checkPath, safePath, safeName, redact, isCloudReparseTag, isDangerousReparse } from '../../lib/redactor.mjs';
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
test('WP3.2: OneDrive/Cloud placeholder reparse points are allowed only when realpath is unredirected, and rejection messages explain why',()=>{
  const selfPath=path.resolve('plugin.json');
  // Cloud reparse tags (IO_REPARSE_TAG_CLOUD* / ONEDRIVE) with unredirected realPath are safe
  assert.equal(isCloudReparseTag(0x9000001A),true);
  assert.equal(isCloudReparseTag(0x9000301A),true);
  assert.equal(isCloudReparseTag(0x80000021),true);
  assert.equal(isCloudReparseTag(0xA0000003),false);
  assert.equal(isCloudReparseTag(0xA000000C),false);
  assert.equal(isDangerousReparse(selfPath,0x400,{tag:0x9000001A,realPath:selfPath}),false);
  assert.equal(isDangerousReparse(selfPath,0x400 | 0x00400000,{tag:0,realPath:selfPath}),false);
  // Redirected realPath or junction/symlink reparse tags stay strictly blocked
  assert.equal(isDangerousReparse(selfPath,0x400,{tag:0x9000001A,realPath:path.resolve('README.md')}),true);
  assert.equal(isDangerousReparse(selfPath,0x400,{tag:0xA0000003,realPath:selfPath}),true);
  assert.equal(isDangerousReparse(selfPath,0x400,{tag:0xA000000C,realPath:selfPath}),true);
  assert.equal(isDangerousReparse(selfPath,0x400,{tag:0,realPath:selfPath}),true);
  // Clear Chinese rejection reasons
  assert.throws(()=>safeName('secret.pem'),/隐私|敏感凭证/);
  assert.throws(()=>safeName('doc~1.txt'),/特殊字符|~/);
  assert.throws(()=>safeName('System32'),/受限目录/);
});
