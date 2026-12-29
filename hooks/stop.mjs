import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite, dataDir, validId } from '../lib/common.mjs';
import { prepareDir } from '../lib/redactor.mjs';
import { hook } from './input.mjs';

await hook('Stop',row=>{
  const cid = validId(row.conversationId ?? row.conversation_id ?? row.session_id ?? row.conversation?.id);
  if (/^__nekogravity_/i.test(cid)) return;
  const rawTranscript = row.transcriptPath ?? row.transcript_path;
  const transcriptPath = typeof rawTranscript === 'string' && rawTranscript.length > 0 &&
    rawTranscript.length <= 1024 ? rawTranscript : undefined;
  const rawInput = row.lastUserInput ?? row.last_user_input;
  const lastUserInput = typeof rawInput === 'string' && rawInput.length > 0
    ? rawInput.slice(0,1024) : undefined;
  const dir = prepareDir(path.join(dataDir(),'tickets'));
  const ticket = {cid,time:Date.now(),
    ...(transcriptPath ? {transcriptPath} : {}),
    ...(lastUserInput ? {lastUserInput} : {})};
  atomicWrite(path.join(dir,randomUUID()+'.json'),JSON.stringify(ticket));
});
