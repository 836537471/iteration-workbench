import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../lib/store.mjs';
import { SCOPE, summarizeProgress } from '../lib/workflow.mjs';
import { isInIteration, listIterations } from '../lib/iterations.mjs';
import { RequirementRefresh } from '../lib/requirement-refresh.mjs';
import { parseProjectSnapshot, PROJECT_URL } from '../lib/chrome-requirements.mjs';
import { Continuation } from '../lib/continuation.mjs';
import { ConversationDrafts } from '../lib/conversation-drafts.mjs';

const version='20261123',at='2026-11-04T08:00:00Z';
const ax=`tab "全部" selected\nbutton "筛选 · 2"\n设置筛选条件\ntext 且\n后端负责人\ncombobox value="存在选项属于"\ncombobox value="蔡敏"\n规划迭代\ncombobox value="存在选项属于"\ncombobox value="SOM-20261123 SOM-20261109"\ncheckbox 显示已终止数据`;
const row=(id,version='20261123')=>({id,title:`需求${id}`,url:`${PROJECT_URL.replace('/homepage','/detail')}/${id}`,version});
const parse=(links,groups)=>parseProjectSnapshot(ax,{url:PROJECT_URL,links,groups},at);
const item=(id,v=version)=>({id,title:`需求${id}`,version:v,ownerId:SCOPE.ownerId,category:'waiting',
 source:{url:row(id).url,recordedAt:at},threadId:randomUUID(),links:[{name:'文档',url:'https://example.test/doc'}],
 branches:[{repo:'som',name:'feature-retained'}],steps:{sync:{status:'done',evidence:'已读取'},curl:{status:'done',evidence:'已验证'}}});
async function refresh(store,snapshot){const job=new RequirementRefresh(store,{read:async()=>snapshot});job.start();await job.pending;assert.equal(job.state.status,'succeeded');return job.state;}

test('only exact complete groups can establish absence, including a declared zero count',()=>{
 const rows=[row('7151676769'),row('7140739011','20261109')];
 assert.deepEqual(parse(rows,[{version,count:1},{version:'20261109',count:7}]).completeVersions,[version]);
 for(const groups of [[],[{version,count:2}],[{version,count:null}],[{version,count:0}],[{version,count:1},{version,count:1}]])assert.deepEqual(parse(rows,groups).completeVersions,[]);
 assert.deepEqual(parse([],[{version,count:0}]).completeVersions,[version]);
 assert.throws(()=>parse([],[]),/没有读到/);
});

test('complete iteration refresh excludes absent requirements and retains all original work and conversation data',async()=>{
 const store=new Store(':memory:'),removed=item('7153591673'),kept=item('7151676769'),history=item('7128107132','20261109');
 store.import([removed,kept,history]);
 try{
  const state=await refresh(store,parse([row(kept.id),row('7140739011','20261109')],[{version,count:1},{version:'20261109',count:7}]));
  assert.equal(state.lastResult.removed,1);assert.equal(store.list().length,4);
  assert.equal(isInIteration(store.get(removed.id)),false);assert.equal(isInIteration(store.get(history.id)),true,'partial old iteration must remain untouched');
  const {iterationMembership,...retained}=store.get(removed.id);assert.deepEqual(retained,removed);assert.equal(iterationMembership.version,version);
  const total=summarizeProgress(store.list());assert.equal(total.requirements,3);assert.equal(total.linked,2);
  assert.equal(listIterations(store.list()).find(x=>x.version===version).requirements,1);
  const repeat=await refresh(store,parse([row(kept.id)],[{version,count:1}]));assert.equal(repeat.lastResult.removed,0);
 }finally{store.close();}
});

test('partial lists, missing count proof and failed refreshes cannot exclude saved requirements',async()=>{
 const store=new Store(':memory:');store.import([item('7153591673'),item('7151676769')]);
 try{
  for(const groups of [[],[{version,count:3}],[{version,count:null}]]){
   const state=await refresh(store,parse([row('7151676769')],groups));assert.equal(state.lastResult.removed,0);assert.ok(store.list().every(isInIteration));
  }
  const before=store.list();const job=new RequirementRefresh(store,{read:async()=>({...parse([row('7151676769')],[]),completeVersions:['20261209']})});job.start();await job.pending;
  assert.equal(job.state.status,'failed');assert.deepEqual(store.list(),before);
 }finally{store.close();}
});

test('a verified empty group can exclude the last requirement and a positive row restores it without losing evidence',async()=>{
 const store=new Store(':memory:'),original=item('7153591673');store.import([original]);
 try{
  await refresh(store,parse([],[{version,count:0}]));assert.equal(summarizeProgress(store.list()).requirements,0);
  assert.equal(store.get(original.id).threadId,original.threadId);
  const state=await refresh(store,parse([row(original.id)],[]));assert.equal(state.lastResult.restored,1);
  assert.equal(isInIteration(store.get(original.id)),true);assert.deepEqual(store.get(original.id).steps,original.steps);
  assert.equal(store.get(original.id).threadId,original.threadId);
 }finally{store.close();}
});

test('moving a requirement into another SOM iteration keeps its stable conversation and workflow',async()=>{
 const store=new Store(':memory:'),original=item('7153591673');store.import([original]);
 try{
  await refresh(store,parse([row(original.id,'20261109')],[{version,count:0},{version:'20261109',count:1}]));
  const moved=store.get(original.id);assert.equal(moved.version,'20261109');assert.equal(moved.threadId,original.threadId);
  assert.equal(isInIteration(moved),true);assert.deepEqual(moved.branches,original.branches);assert.deepEqual(moved.steps,original.steps);
 }finally{store.close();}
});

test('excluded requirements cannot create conversations or continue, including removal during a client state check',async()=>{
 const store=new Store(':memory:'),original=item('7153591673');store.import([original]);let sends=0,reads=0;
 const exclude=()=>store.import([{...store.get(original.id),iterationMembership:{status:'out_of_scope',version,checkedAt:at}}]);
 const bridge={async readThread(id){reads++;exclude();return{id,status:'idle'};},async send(){sends++;}};
 try{
  const continuation=new Continuation(store,bridge);
  await assert.rejects(continuation.start(original.id,randomUUID()),e=>e.code==='STATE_CHANGED');assert.equal(reads,1);assert.equal(sends,0);
  await assert.rejects(continuation.start(original.id,randomUUID()),e=>e.code==='OUT_OF_ITERATION');assert.equal(reads,1);
  const drafts=new ConversationDrafts(store,bridge,{reader:{find:()=>({})}});
  assert.throws(()=>drafts.prepare(original.id,randomUUID()),e=>e.code==='OUT_OF_ITERATION');assert.equal(sends,0);
 }finally{store.close();}
});

test('a pending draft is cancelled after iteration removal and never binds a subsequently sent marker',async()=>{
 const store=new Store(':memory:'),original={...item('7153591673'),threadId:undefined};store.import([original]);let renames=0;
 const drafts=new ConversationDrafts(store,{async rename(){renames++;}},{reader:{find:()=>({[original.id]:[randomUUID()]})}});
 try{
  drafts.prepare(original.id,randomUUID());store.import([{...original,iterationMembership:{status:'out_of_scope',version}}]);
  await drafts.sync();assert.equal(drafts.get(original.id).status,'cancelled');assert.equal(store.get(original.id).threadId,undefined);assert.equal(renames,0);
 }finally{store.close();}
});
