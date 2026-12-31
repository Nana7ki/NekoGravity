import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { privateSession, strictJSON, validId, object } from './common.mjs';
import { checkChain, redact } from './redactor.mjs';

const MAX = 8*1024*1024;
const conversation = '/product.v1.ConversationService/';
const language = '/exa.language_server_pb.LanguageServerService/';
export const CHAT_MODELS = new Set(['flash_lite', 'flash']);
export class AgyError extends Error {
  constructor() { super('暂时无法连接对话服务。'); }
}
function invalid() { throw new AgyError(); }
export function loopback(address) {
  const m = typeof address==='string' &&
    /^(?:(https?):\/\/)?(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/.exec(address);
  if (!m || +m[3]<1 || +m[3]>65535) invalid();
  return {protocol:(m[1] || 'http')+':',hostname:m[2]==='[::1]'?'::1':'127.0.0.1',port:+m[3]};
}
export function transcriptPath(brain,id) {
  return path.join(brain,validId(id),'.system_generated','logs','transcript.jsonl');
}
function extractFirstJsonObject(text) {
  let start = -1, depth = 0, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (start < 0) {
      if (ch === '{') { start = i; depth = 1; }
      continue;
    }
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          const parsed = strictJSON(candidate);
          if (object(parsed) && typeof parsed.reply_text === 'string') return parsed;
        } catch { /* keep scanning or fall back */ }
        start = -1;
      }
    }
  }
  return null;
}
export function readTranscript(brain,id) {
  const file = transcriptPath(brain,id);
  checkChain(file);
  const fd = fs.openSync(file,'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size,MAX));
    if (fs.readSync(fd,buf,0,buf.length,size-buf.length)!==buf.length) invalid();
    const lines = buf.toString('utf8').split('\n');
    if (size>MAX) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      const row = strictJSON(line);
      if (!object(row)) invalid();
      if (row.type!=='PLANNER_RESPONSE' ||
          [row.tool_calls,row.toolCalls].some(v=>Array.isArray(v)?v.length:!!v)) continue;
      if (typeof row.content!=='string' || !row.content.trim()) invalid();
      const raw = row.content.trim();
      const fenced = raw.match(/\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}/i);
      const text = raw.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i,'$1');
      if (text.startsWith('{')) return strictJSON(text);
      const embedded = extractFirstJsonObject(fenced ? fenced[1] : text);
      if (embedded) return embedded;
      return {reply_text:text,action:'happy'};
    }
    invalid();
  } finally { fs.closeSync(fd); }
}

export class AgyRPC {
  #token;
  #endpoint;
  #brain;
  #queue = Promise.resolve();
  #timeout;
  #poll;
  #onInternalCid;
  constructor({address=process.env.ANTIGRAVITY_LS_ADDRESS,token=process.env.ANTIGRAVITY_CSRF_TOKEN,
    brain=path.join(os.homedir(),'.gemini','antigravity','brain'),timeout=45000,poll=200,
    onInternalConversation=null}={}) {
    if (address) this.#endpoint = loopback(address);
    if (token && (typeof token!=='string' || /[^\x21-\x7e]/.test(token))) invalid();
    this.#token = token;
    this.#brain = brain;
    this.#timeout = timeout;
    this.#poll = poll;
    this.#onInternalCid = typeof onInternalConversation === 'function' ? onInternalConversation : null;
  }
  onInternalCid(fn) {
    this.#onInternalCid = typeof fn === 'function' ? fn : null;
  }
  get online() { return !!(this.#endpoint && this.#token); }
  #safe(value) {
    if (!object(value) || Object.hasOwn(value,'error') || JSON.stringify(value).includes(this.#token)) invalid();
    return value;
  }
  async #post(route,payload,timeout=5000) {
    if (!this.online || timeout<=0) invalid();
    const bytes = Buffer.from(JSON.stringify(payload));
    const transport = this.#endpoint.protocol==='https:' ? https : http;
    try {
      return await new Promise((resolve,reject)=>{
        const req = transport.request({...this.#endpoint,path:route,method:'POST',agent:false,
          headers:{'Content-Type':'application/json','Content-Length':bytes.length,
            'Connect-Protocol-Version':'1','X-Codeium-Csrf-Token':this.#token}}, async res=>{
          try {
            if (res.statusCode!==200) invalid();
            let size = 0;
            const chunks = [];
            for await (const chunk of res) {
              if ((size+=chunk.length)>MAX) invalid();
              chunks.push(chunk);
            }
            const raw = Buffer.concat(chunks);
            if (raw.includes(this.#token)) invalid();
            resolve(this.#safe(strictJSON(raw)));
          } catch { res.destroy(); reject(new AgyError()); }
        });
        const timer = setTimeout(()=>req.destroy(new AgyError()),timeout);
        req.once('close',()=>clearTimeout(timer));
        req.once('error',()=>reject(new AgyError()));
        req.end(bytes);
      });
    } catch { invalid(); }
  }
  async listConversations() {
    const {conversations} = await this.#post(conversation+'ListConversations',{pageSize:50,includeArchived:false});
    if (!Array.isArray(conversations) || !conversations.every(object)) invalid();
    return conversations.filter(c=>!privateSession(c));
  }
  async createConversation(text,timeout,model='flash_lite') {
    const chosen = CHAT_MODELS.has(model) ? model : 'flash_lite';
    const data = await this.#post(conversation+'CreateConversation',{
      title:'__nekogravity_'+randomUUID(),model:chosen,tags:['nekogravity-soul'],prompt:[{text}]
    },timeout);
    const id = validId(data.conversation?.id ?? data.id);
    try { this.#onInternalCid?.(id); } catch { /* callback must never break chat */ }
    return id;
  }
  async getConversation(id,timeout) {
    const data = await this.#post(conversation+'GetConversation',{conversationId:validId(id)},timeout);
    const row = data.conversation ?? data;
    if (row.id!==id) invalid();
    return row;
  }
  deleteConversation(id) { return this.#post(conversation+'DeleteConversation',{conversationId:validId(id)},2000); }
  getStatus() { return this.#post(language+'GetStatus',{}); }
  async retrieveUserQuotaSummary() {
    const {response} = await this.#post(language+'RetrieveUserQuotaSummary',{});
    if (!Array.isArray(response?.groups) || !response.groups.every(g=>Array.isArray(g?.buckets))) invalid();
    return {groups:response.groups.map(g=>({
      displayName:redact(String(g.displayName??'')),
      buckets:g.buckets.map(b=>({
        displayName:redact(String(b.displayName??b.bucketId??'')),
        remainingFraction:Number.isFinite(b.remainingFraction)?b.remainingFraction:null,
        resetTime:typeof b.resetTime==='string'?redact(b.resetTime):null
      }))
    }))};
  }
  prompt(text,session={},options={}) {
    if (privateSession(session)) return Promise.resolve({skipped:true});
    if (!this.online) return Promise.resolve({offline:true,action:'idle_relaxed',reply_text:'现在离线，摸摸头、记事和收纳都能用。'});
    const model = CHAT_MODELS.has(options?.model) ? options.model : 'flash_lite';
    const run = this.#queue.then(()=>this.#ask(text,model));
    this.#queue = run.catch(()=>{});
    return run;
  }
  async #ask(text,model='flash_lite') {
    const end = Date.now()+this.#timeout;
    const id = await this.createConversation(text,this.#timeout,model);
    let answer;
    try {
      while (Date.now()<end) {
        const row = await this.getConversation(id,end-Date.now());
        const state = row.state?.runState;
        if (state==='RUN_STATE_IDLE') {
          try { answer = readTranscript(this.#brain,id); }
          catch { /* final transcript flush may follow idle */ }
          if (answer) return this.#safe(answer);
        } else if (!['RUN_STATE_RUNNING','RUN_STATE_CANCELLING'].includes(state)) invalid();
        await delay(this.#poll);
      }
      invalid();
    } finally {
      try { await this.deleteConversation(id); }
      catch { if (answer) answer.cleanup_failed = true; }
    }
  }
}
