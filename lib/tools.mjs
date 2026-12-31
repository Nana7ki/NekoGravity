import { object } from './common.mjs';
import { actions } from './soul_chat.mjs';
import {
  getNativeMemoryStatus,
  listConversationArtifacts,
  searchNativeMemory,
} from './agy_native.mjs';
import { consolidateFromNativeSessions } from './consolidator.mjs';

const choice = values=>({type:'string',enum:values});
const text = {type:'string',minLength:1,maxLength:4096};
const limit = {type:'integer',minimum:1,maximum:100};
const tags = {type:'array',maxItems:16,items:{...text,maxLength:80}};
function tool(name,description,properties,required=[]) {
  return {name,description,inputSchema:{type:'object',additionalProperties:false,
    properties:{partition:choice(['work','chat']),...properties},required:['partition',...required]}};
}
export const tools = [
  tool('memory_search','按关键词查找记忆。',{query:{type:'string',maxLength:4096},limit},['query']),
  tool('memory_append','记下一件事。',{text,tags},['text']),
  tool('memory_correct','更正一条记忆，保留旧记录。',{id:{type:'integer',minimum:1},text,tags},['id','text']),
  tool('memory_pin','置顶或取消置顶一条记忆。',{id:{type:'integer',minimum:1},pinned:{type:'boolean'}},['id','pinned']),
  tool('memory_delete','软删除（归档）一条记忆，保留溯源记录。',{id:{type:'integer',minimum:1}},['id']),
  tool('memory_timeline','按时间查看记忆与修订。',{limit}),
  tool('memory_status','查看当前分区的记忆数量。',{}),
  tool('persona_get','了解现在的性格。',{}),
  tool('pet_express','让伙伴做动作、说一句话。',{action:choice(actions),bubble:{type:'string',maxLength:120}},['action']),
  tool('agy_memory_status','查看当前用户 AGY 原生记忆库（历史会话索引与全局规则）状态。',{}),
  tool('agy_memory_search','按关键词搜索当前用户 AGY 原生历史对话与产物记忆（只读脱敏）。',{query:{type:'string',maxLength:512},limit}),
  tool('agy_memory_artifacts','查看指定 AGY 会话产出的原生 Markdown 产物摘要（只读脱敏）。',{conversation_id:{type:'string',minLength:1,maxLength:128}},['conversation_id']),
  tool('agy_memory_sync','从近期 AGY 原生会话增量提炼工作记忆到当前记忆库。',{max_sessions:{type:'integer',minimum:1,maximum:50}})
];
function matches(v,s) {
  if (s.enum) return s.enum.includes(v);
  if (s.type==='boolean') return typeof v==='boolean';
  if (s.type==='integer') return Number.isSafeInteger(v) && v>=s.minimum && v<=(s.maximum??Number.MAX_SAFE_INTEGER);
  if (s.type==='string') return typeof v==='string' && v.trim().length>=(s.minLength??0) && v.length<=s.maxLength;
  if (s.type==='array') return Array.isArray(v) && v.length<=s.maxItems && v.every(x=>matches(x,s.items));
  return object(v) && s.required.every(k=>Object.hasOwn(v,k)) &&
    Object.keys(v).every(k=>Object.hasOwn(s.properties,k) && matches(v[k],s.properties[k]));
}
export function validate(name,args) {
  const def = tools.find(t=>t.name===name);
  if (!def || !matches(args,def.inputSchema)) throw new TypeError('参数不正确。');
}
export function invoke({store,express,agyRoot},name,args) {
  validate(name,args);
  const {partition:p,text,id,tags,query,limit,action,bubble,conversation_id,max_sessions,pinned} = args;
  switch (name) {
    case 'memory_search': return store.search(p,query,limit);
    case 'memory_append': return store.append(p,text,tags);
    case 'memory_correct': return store.correct(p,id,text,tags);
    case 'memory_pin': return store.setPinned(p,id,pinned);
    case 'memory_delete': return store.archive(p,id);
    case 'memory_timeline': return store.timeline(p,limit);
    case 'memory_status': return store.status(p);
    case 'persona_get': return store.persona(p);
    case 'pet_express': return express(p,action,bubble);
    case 'agy_memory_status': return getNativeMemoryStatus({agyRoot});
    case 'agy_memory_search': return searchNativeMemory(query ?? '',{agyRoot,limit});
    case 'agy_memory_artifacts': return listConversationArtifacts(conversation_id,{agyRoot});
    case 'agy_memory_sync': return consolidateFromNativeSessions(store,{agyRoot,maxSessions:max_sessions});
  }
}
