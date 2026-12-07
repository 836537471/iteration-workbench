import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../lib/store.mjs';
import { SCOPE, validateRequirement } from '../lib/workflow.mjs';
import { listIterations } from '../lib/iterations.mjs';
import { RequirementRefresh } from '../lib/requirement-refresh.mjs';
import { ChromeRequirementReader } from '../lib/chrome-requirements.mjs';
import { buildContinuePrompt } from '../lib/continuation.mjs';
import { buildDraftPrompt } from '../lib/conversation-drafts.mjs';

const at='2026-11-19T06:00:00.000Z';
const members=Array.from({length:7},(_,i)=>({id:String(7172418472+i),title:`商城跨域解耦子项 ${i+1}`,
  url:`https://project.feishu.cn/xlb/story/detail/${7172418472+i}`,versions:i===6?['20261209']:['20261209','20261221']}));
const group=version=>({id:`group-${version}-mall-decoupling`,kind:'requirement_group',title:`商城跨域解耦 ${version}`,
  version,department:'SOM',ownerId:SCOPE.ownerId,members:structuredClone(members.slice(0,version==='20261209'?7:6)),
  source:{url:'https://project.feishu.cn/xlb/story/homepage',recordedAt:at},category:'unverified',
  steps:{sync:{status:'done',evidence:'逐项核对编号、名称和实际迭代'},qa:{status:'waiting',evidence:'等待整组 QA 完成'}}});
const row=(member,version)=>({id:member.id,title:member.title,version,ownerId:SCOPE.ownerId,source:{url:member.url,recordedAt:at}});
const snapshot=(items,extra={})=>({items,recordedAt:at,scope:{ownerId:SCOPE.ownerId,versions:['20261209','20261221']},...extra});

test('a local group keeps real member links and an iteration-scoped identity',()=>{
  const store=new Store(':memory:');
  try {
    store.import([group('20261209'),group('20261221')]);
    assert.deepEqual(listIterations(store.list()).map(item=>[item.version,item.requirements]),[['20261221',1],['20261209',1]]);
    for(const change of [
      {kind:undefined},{id:'7172418472'},{source:{url:members[0].url,recordedAt:at}},
      {members:[members[0],members[0]]},{members:members.slice(0,2).map(m=>({...m,versions:['20261123']}))},
      {members:members.slice(0,2).map(m=>({...m,url:'https://example.com'}))},
    ])assert.throws(()=>validateRequirement({...group('20261209'),...change}));
  }finally{store.close();}
});

test('refresh preserves both shared groups and cannot recreate their cards or finish a group from one member',async()=>{
  const store=new Store(':memory:');
  try {
    const first={...group('20261209'),threadId:'01a162bf-ed89-7981-a776-b883e2721b85',links:[{name:'设计',url:'https://docs.example.com'}]};
    store.import([first,group('20261221')]);
    const before=store.list(); let known;
    const items=members.map(member=>row(member,'20261209')).concat(members.slice(0,6).map(member=>row(member,'20261221')));
    const job=new RequirementRefresh(store,{read:async(_progress,opts)=>{
      known=opts.knownRequirements;
      return snapshot(items,{completeVersions:['20261209','20261221'],qaChecks:[{
        id:members[0].id,version:'20261209',url:members[0].url,node:'QA测试',status:'已完成',method:'feishu_qa_node_detail',recordedAt:at,
      }]});
    }});
    job.start();await job.pending;
    assert.equal(job.state.status,'succeeded');
    assert.equal(job.state.lastResult.grouped,13);assert.equal(job.state.lastResult.added,0);
    assert.deepEqual(job.state.lastResult.qaCompleted,[]);assert.deepEqual(store.list(),before);
    assert.equal(known.length,13);assert.ok(known.every(m=>/^\d+$/.test(m.id) && m.skipQa===true && !m.qaDone));
    const reader=new ChromeRequirementReader();
    reader.client={callTool:async()=>assert.fail('group member QA must not be queried as an independent task')};
    assert.deepEqual(await reader.readQAStatuses(1,snapshot(items),known),{qaChecks:[],qaWarnings:[]});
    const empty=new RequirementRefresh(store,{read:async()=>snapshot([],{completeVersions:['20261209','20261221']})});
    empty.start();await empty.pending;
    assert.equal(empty.state.status,'succeeded');assert.deepEqual(store.list(),before);
  }finally{store.close();}
});

test('grouping one iteration does not suppress the same real requirement in an ungrouped iteration',async()=>{
  const store=new Store(':memory:');
  try {
    store.import([group('20261209')]);
    const job=new RequirementRefresh(store,{read:async()=>snapshot([row(members[0],'20261221')])});
    job.start();await job.pending;
    assert.equal(job.state.status,'succeeded');assert.equal(job.state.lastResult.added,1);
    assert.equal(store.get(members[0].id).version,'20261221');assert.equal(store.list().length,2);
  }finally{store.close();}
});

test('draft and continuation prompts carry the entire group while keeping iteration scope separate',()=>{
  for(const version of ['20261209','20261221']) {
    const item=group(version);
    for(const prompt of [buildDraftPrompt(item,'test-marker'),buildContinuePrompt(item),buildContinuePrompt({...item,category:'completed'})]) {
      assert.ok(prompt.includes(item.id));assert.ok(prompt.includes(`SOM-${version}`));
      assert.ok(prompt.includes('单个子需求完成不代表本任务完成'));
      for(const member of item.members)assert.ok(prompt.includes(member.url));
      if(version==='20261221')assert.ok(!prompt.includes(members[6].url));
    }
  }
});
