import { parentPort, workerData, Worker } from 'node:worker_threads';
import { Vault, ConflictError, IntegrityError, LedgerCorruptError, LedgerRecoveryNeededError } from '../../../lib/vault.mjs';

// Hashing and copying a large file must not block the 2s desktop watchdog,
// CDP keepalives or SSE. Reuse the existing ledger/lock and recovery protocol.
const errors={ConflictError,IntegrityError,LedgerCorruptError,LedgerRecoveryNeededError,TypeError,RangeError};
if (parentPort && workerData?.job==='neko-vault') {
  const {root,desktop,operation,args}=workerData;
  try {
    const vault=new Vault(root,desktop);
    parentPort.postMessage({value:vault[operation](...args)});
  } catch (e) {
    const kind=Object.keys(errors).find(k=>e instanceof errors[k]);
    parentPort.postMessage({error:kind||'unknown',message:kind?e.message:''});
  }
}

export function fileOperation(vault,operation,args) {
  if (!['swallow','spitOut'].includes(operation)) throw new TypeError();
  return new Promise((resolve,reject)=>{
    const worker=new Worker(import.meta.filename,{execArgv:[],workerData:{
      job:'neko-vault',root:vault.root,desktop:vault.desktop,operation,args
    }});
    worker.once('error',reject);
    worker.once('message',msg=>{
      if (!msg.error) return resolve(msg.value);
      const ErrorType=errors[msg.error]??Error;
      reject(new ErrorType(msg.message));
    });
    worker.once('exit',()=>reject(Error('文件操作意外结束。')));
  });
}
