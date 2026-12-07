import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { ConversationDrafts, DraftThreadReader } from '../lib/conversation-drafts.mjs';
import { SCOPE } from '../lib/workflow.mjs';

const item={id:'7153591673',title:'公司制单的标记传给OMS',version:'20261123',ownerId:SCOPE.ownerId,
  category:'unverified',currentStep:'等待关联原会话',repos:['som'],branches:[{repo:'som',name:'feature-oms'}],
  source:{url:'https://project.feishu.cn/xlb/story/detail/7153591673',recordedAt:'2026-11-04T00:00:00Z'},
  steps:{sync:{status:'done',evidence:'已读取需求'}},links:[{name:'需求文档',url:'https://example.test/doc'}]};

async function fixture(run) {
  const store=new Store(':memory:');store.import([item]);const calls=[];let matches={};let fail=false;
  const service=new ConversationDrafts(store,{async rename(...args){calls.push(['rename',...args]);if(fail)throw Error('Disconnected');}},
    {reader:{find:()=>matches},now:()=> '2026-11-04T03:00:00Z'});
  try { await run({store,service,calls,setMatches:value=>matches=value,setFail:value=>fail=value}); }
  finally { store.close(); }
}

test('create prepares a draft URL without sending, assigning a project or inventing a thread ID',()=>fixture(async({store,service,calls})=>{
  const before=store.get(item.id);const requestId=randomUUID();
  const draft=service.prepare(item.id,requestId);const url=new URL(draft.url);
  assert.equal(url.protocol,'codex:');assert.equal(url.host,'threads');assert.equal(url.pathname,'/new');
  assert.equal(url.searchParams.get('mode'),'codex');assert.equal(url.searchParams.get('prompt'),draft.prompt);
  assert.deepEqual([...url.searchParams.keys()].sort(),['mode','prompt']);
  assert.ok(draft.prompt.includes(item.source.url));assert.ok(draft.prompt.includes('一次只解释一个步骤'));
  assert.ok(draft.prompt.includes('工作台关联码：'+draft.marker));assert.ok(draft.prompt.includes('蔡敏'));
  assert.equal(draft.threadId,undefined);assert.deepEqual(store.get(item.id),before);assert.deepEqual(calls,[]);
  assert.equal(service.prepare(item.id,randomUUID()).marker,draft.marker);
  assert.throws(()=>service.opened(item.id,randomUUID()),/草稿编号不匹配/);
  service.opened(item.id,requestId);
  const reopen=service.prepare(item.id,randomUUID());
  assert.equal(new URL(reopen.url).searchParams.has('prompt'),false,'Do not overwrite edited composer text on repeat');
  assert.equal(reopen.status,'waiting');assert.deepEqual(calls,[]);
  assert.equal(JSON.stringify(service.snapshot()).includes(draft.marker),false);
}));

test('only one unsent draft can be prepared; cancellation retains requirements and lets the next one start',()=>fixture(async({store,service})=>{
  store.import([{...item,id:'7151676769',title:'采购车支持一键清空',source:{...item.source,url:'https://project.feishu.cn/xlb/story/detail/7151676769'}}]);
  service.prepare(item.id,randomUUID());
  assert.throws(()=>service.prepare('7151676769',randomUUID()),/避免覆盖输入框/);
  service.cancel(item.id);assert.equal(store.get(item.id).threadId,undefined);
  assert.equal(service.prepare('7151676769',randomUUID()).status,'prepared');
}));

test('an established binding clears a stale waiting draft even when the client catalog reports no sent message',()=>fixture(async({store,service,calls})=>{
  const requestId=randomUUID();service.prepare(item.id,requestId);service.opened(item.id,requestId);
  const threadId=randomUUID();store.import([{...store.get(item.id),threadId,threadTitle:'用户确认的标题'}]);
  const before=store.get(item.id);
  await service.sync();
  assert.equal(service.get(item.id).status,'bound');assert.equal(service.get(item.id).threadId,threadId);
  assert.equal(service.get(item.id).renamedAt,undefined,'Do not claim a title change');
  assert.deepEqual(store.get(item.id),before);assert.deepEqual(calls,[]);
  store.import([{...item,id:'7151676769',title:'采购车支持一键清空',source:{...item.source,url:'https://project.feishu.cn/xlb/story/detail/7151676769'}}]);
  assert.equal(service.prepare('7151676769',randomUUID()).status,'prepared');
  assert.equal(store.events().filter(event=>event.kind==='conversation_draft_reconciled').length,1);
  await service.sync();
  assert.equal(store.events().filter(event=>event.kind==='conversation_draft_reconciled').length,1);
}));

test('create reconciles existing bindings immediately and does not depend on the client catalog being readable',()=>fixture(async({store,service,calls})=>{
  service.prepare(item.id,randomUUID());
  const threadId=randomUUID();store.import([{...store.get(item.id),threadId}]);
  store.import([{...item,id:'7151676769',title:'采购车支持一键清空',source:{...item.source,url:'https://project.feishu.cn/xlb/story/detail/7151676769'}}]);
  const restarted=new ConversationDrafts(store,{async rename(){throw Error('Must preserve current title');}},
    {reader:{find(){throw Error('Client catalog unavailable');}}});
  assert.equal(restarted.prepare('7151676769',randomUUID()).status,'prepared');
  await restarted.sync();
  assert.equal(restarted.get(item.id).status,'bound');assert.equal(restarted.get('7151676769').status,'prepared');
  assert.equal(store.get(item.id).threadId,threadId);assert.deepEqual(calls,[]);
  assert.throws(()=>restarted.prepare('7151852163',randomUUID()),error=>error.code==='NOT_FOUND');
}));

test('first manual send binds the exact marker, preserves workflow, and renames without sending any message',()=>fixture(async({store,service,calls,setMatches})=>{
  const before=store.get(item.id);const threadId=randomUUID();
  service.prepare(item.id,randomUUID());await service.sync();assert.equal(store.get(item.id).threadId,undefined);
  setMatches({[item.id]:[threadId]});await service.sync();
  assert.deepEqual(store.get(item.id),{...before,threadId,threadTitle:item.title,currentStep:'原会话已关联 · 交付进度待核对'});
  assert.deepEqual(calls,[['rename',threadId,item.title]]);assert.equal(service.get(item.id).status,'bound');
  assert.equal(service.prepare(item.id,randomUUID()).url,`codex://threads/${threadId}`);
  await service.sync();assert.equal(calls.length,1);
}));

test('ambiguous markers and another requirement’s thread never change a binding',()=>fixture(async({store,service,calls,setMatches})=>{
  const threadId=randomUUID();service.prepare(item.id,randomUUID());
  setMatches({[item.id]:[threadId,randomUUID()]});await service.sync();
  assert.equal(service.get(item.id).status,'conflict');assert.equal(store.get(item.id).threadId,undefined);
  store.import([{...item,id:'7151676769',threadId,source:{...item.source,url:'https://project.feishu.cn/xlb/story/detail/7151676769'}}]);
  setMatches({[item.id]:[threadId]});await service.sync();
  assert.equal(store.get(item.id).threadId,undefined);assert.equal(calls.length,0);
}));

test('rename failure retains the binding and retries safely after reconnect or service restart',()=>fixture(async({store,service,calls,setMatches,setFail})=>{
  const threadId=randomUUID();service.prepare(item.id,randomUUID());setMatches({[item.id]:[threadId]});setFail(true);
  await service.sync();assert.equal(store.get(item.id).threadId,threadId);assert.equal(service.get(item.id).status,'renaming');
  store.import([{...item,id:'7151676769',title:'采购车支持一键清空',source:{...item.source,url:'https://project.feishu.cn/xlb/story/detail/7151676769'}}]);
  assert.equal(service.prepare('7151676769',randomUUID()).status,'prepared','A pending rename is not an unsent draft');
  const restarted=new ConversationDrafts(store,{async rename(...args){calls.push(['rename',...args]);}},{reader:{find:()=>({})}});
  await restarted.sync();assert.equal(restarted.get(item.id).status,'bound');assert.equal(calls.length,2);
}));

test('a title applied by the manually started conversation is recognized without desktop write access',()=>fixture(async({service,calls,setMatches,setFail,store})=>{
  const threadId=randomUUID();const draft=service.prepare(item.id,randomUUID());
  assert.ok(draft.prompt.includes(`开始后先把当前会话标题设为「${item.title}」`));
  setMatches({[item.id]:[threadId]});setFail(true);await service.sync();
  const resumed=new ConversationDrafts(store,{async rename(){throw Error('Must not call desktop');}},
    {reader:{find:()=>({}),hasTitle:(id,title)=>id===threadId && title===item.title}});
  await resumed.sync();assert.equal(resumed.get(item.id).status,'bound');assert.equal(calls.length,1);
}));

test('local draft discovery requires an exact marker in a new first user message and uses read-only storage',()=>{
  const dir=mkdtempSync(join(tmpdir(),'wb-draft-reader-'));const path=join(dir,'state_5.sqlite');const reader=new DraftThreadReader({codexHome:dir});
  const draft={requirementId:item.id,marker:randomUUID(),at:'2026-11-04T03:00:00Z'};
  try {
    assert.deepEqual(reader.find([]),{});assert.throws(()=>reader.find([draft]));assert.equal(existsSync(path),false);
    const db=new DatabaseSync(path);db.exec('CREATE TABLE threads(id TEXT, archived INTEGER, has_user_event INTEGER, created_at INTEGER, first_user_message TEXT, name TEXT, title TEXT)');
    const insert=db.prepare('INSERT INTO threads(id,archived,has_user_event,created_at,first_user_message) VALUES(?,?,?,?,?)');const id=randomUUID(),at=Date.parse(draft.at)/1000;
    insert.run(randomUUID(),0,1,at,item.title);insert.run(randomUUID(),0,1,at-100,`工作台关联码：${draft.marker}`);
    insert.run(randomUUID(),1,1,at,`工作台关联码：${draft.marker}`);insert.run(randomUUID(),0,0,at,`工作台关联码：${draft.marker}`);
    insert.run(id,0,1,at,`需求：${item.title}\n工作台关联码：${draft.marker}`);
    assert.deepEqual(reader.find([draft]),{[item.id]:[id]});assert.equal(db.prepare('SELECT COUNT(*) AS n FROM threads').get().n,5);
    assert.equal(reader.hasTitle(id,item.title),false);db.prepare('UPDATE threads SET name=? WHERE id=?').run(item.title,id);
    assert.equal(reader.hasTitle(id,item.title),true);db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
