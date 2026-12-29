import path from 'node:path';
import fs from 'node:fs';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { after } from 'node:test';

export const root = path.resolve(import.meta.dirname,'../..');
const fixtures=[];
after(()=>{ for (const cleanup of fixtures) cleanup(); });
export function sandbox(t) {
  const parent = path.join(root,'out');
  fs.mkdirSync(parent,{recursive:true});
  const dir = fs.mkdtempSync(path.join(parent,'test-v2-'));
  fixtures.push(()=>{
    assert.equal(path.dirname(dir),parent);
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});
  });
  return dir;
}
export function env(dir) {
  const e = {PLUGIN_DATA:dir};
  for (const k of ['SystemRoot','PATH','ComSpec','LANG']) if (process.env[k]) e[k]=process.env[k];
  return e;
}
export async function child(args,dir,input='') {
  const proc=spawn(process.execPath,args,{cwd:root,env:env(dir),windowsHide:true});
  let out='',err='';
  // Pipe chunks can split a UTF-8 character in a bundled MCP resource.
  proc.stdout.setEncoding('utf8').on('data',d=>out+=d);
  proc.stderr.setEncoding('utf8').on('data',d=>err+=d);
  proc.stdin.on('error',()=>{});
  proc.stdin.end(input);
  const [code]=await once(proc,'close');
  assert.equal(code,0,err);
  return out;
}
