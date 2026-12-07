import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,utimesSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexActivityReader,describeActivity,ACTIVITY_STALE_MS } from '../lib/codex-activity.mjs';
import { createWorkbench } from '../server.mjs';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';

const thread='01a162bf-ed89-7981-a776-b883e2721b85';
const other='01a1870b-6c30-7423-9218-8e7513d50e23';
const req={id:'7128107132',threadId:thread,threadTitle:'原会话',title:'需求',version:SCOPE.version,ownerId:SCOPE.ownerId,
 source:{url:'https://project.feishu.cn/xlb/story/detail/7128107132',recordedAt:'2026-10-29T10:00:00Z'},steps:{sync:{status:'done',evidence:'已读取'}}};

test('only a recent in-progress turn animates; completion, interruption and stale records stay distinct',()=>{
 const now=1800000000000;
 assert.equal(describeActivity({status:'inProgress'},now-1000,now).status,'running');
 assert.equal(describeActivity({status:'inProgress'},now-ACTIVITY_STALE_MS-1,now).status,'stale');
 assert.equal(describeActivity({status:'inProgress'},now+6000,now).status,'stale');
 assert.equal(describeActivity({status:'completed'},now,now).status,'idle');
 assert.equal(describeActivity({status:'interrupted'},now,now).status,'interrupted');
 assert.equal(describeActivity({status:'failed'},now,now).status,'failed');
 assert.equal(describeActivity({status:'futureStatus'},now,now).status,'unknown');
});

function fixture(directory,now) {
 const meta=new DatabaseSync(join(directory,'state_5.sqlite'));
 const history=new DatabaseSync(join(directory,'thread_history_1.sqlite'));
 meta.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT,name TEXT,rollout_path TEXT,archived INTEGER)');
 history.exec(`CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,status TEXT,started_at INTEGER,completed_at INTEGER,rollout_ordinal INTEGER);
 CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_type TEXT,created_at_ms INTEGER,started_at_ms INTEGER,completed_at_ms INTEGER,rollout_ordinal INTEGER,updated_at_ordinal INTEGER,item_json TEXT)`);
 mkdirSync(join(directory,'sessions'));
 const rollout=join(directory,'sessions',`rollout-${thread}.jsonl`);
 writeFileSync(rollout,'secret tool arguments and hidden reasoning must never be read');
 utimesSync(rollout,new Date(now),new Date(now));
 for(const id of [thread,other]) {
  meta.prepare('INSERT INTO threads VALUES(?,?,?,?,0)').run(id,id===thread?'原会话':'其他执行会话',null,id===thread?rollout:null);
  history.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?)').run(id,'turn-1','inProgress',(now-300000)/1000,null,1);
  history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?,?)').run(id,'turn-1','commandExecution',id===thread?now-300000:now,null,null,3,3,'sensitive content');
 }
 return {meta,history};
}

test('desktop monitoring uses latest turns, follows completion, keeps progress untouched and exposes only metadata',()=>{
 const dir=mkdtempSync(join(tmpdir(),'workbench-activity-'));let now=1800000000000;
 const {meta,history}=fixture(dir,now);const reader=new CodexActivityReader({codexHome:dir,now:()=>now,cacheMs:0});
 const before=JSON.stringify(req);
 try {
  const first=reader.read([req]);
  assert.equal(first.status,'available');assert.equal(first.threads.filter(t=>t.status==='running').length,2);
  assert.equal(first.threads.find(t=>t.threadId===other).requirementId,null);
  assert.ok(!/sensitive|secret|arguments|reasoning|rollout_path|item_json/.test(JSON.stringify(first)));
  assert.equal(JSON.stringify(req),before);
  // A stale persisted turn is not advertised as executing forever, even if its status is still inProgress.
  now+=ACTIVITY_STALE_MS+1;
  assert.equal(reader.read([req]).threads.find(t=>t.threadId===thread).status,'stale');
  assert.equal(reader.read([req]).threads.some(t=>t.threadId===other),false);
  // New completed turn supersedes an old unfinished one.
  history.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?)').run(thread,'turn-2','completed',now/1000,now/1000,10);
  assert.equal(reader.read([req]).threads.find(t=>t.threadId===thread).status,'idle');
  assert.equal(JSON.stringify(req),before);
 } finally {meta.close();history.close();rmSync(dir,{recursive:true,force:true});}
});

test('missing or incompatible client storage reports unavailable without creating or repairing client databases',()=>{
 const dir=mkdtempSync(join(tmpdir(),'workbench-activity-missing-'));
 try {
  const reader=new CodexActivityReader({codexHome:dir,cacheMs:0});
  assert.equal(reader.read([req]).status,'unavailable');
  assert.equal(existsSync(join(dir,'thread_history_1.sqlite')),false);
  const db=new DatabaseSync(join(dir,'thread_history_1.sqlite'));db.close();
  assert.equal(reader.read([req]).status,'unavailable');
  assert.equal(existsSync(join(dir,'state_5.sqlite')),false);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('a late update to an older item and a newly created item both advance activity',()=>{
 const dir=mkdtempSync(join(tmpdir(),'workbench-activity-order-'));const now=1800000000000;
 const {meta,history}=fixture(dir,now);
 const reader=new CodexActivityReader({codexHome:dir,now:()=>now,cacheMs:0});
 try {
  history.exec(`CREATE INDEX items_created ON thread_items(thread_id,turn_id,rollout_ordinal);
   CREATE INDEX items_updated ON thread_items(thread_id,turn_id,updated_at_ordinal)`);
  meta.prepare('UPDATE threads SET rollout_path=NULL WHERE id=?').run(thread);
  const insert=history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?,?)');
  insert.run(thread,'turn-1','commandExecution',now-1000,null,now,10,99,'private updated result');
  insert.run(thread,'turn-1','message',now-300000,null,null,50,50,'private newer message');
  assert.equal(reader.read([req]).threads.find(t=>t.threadId===thread).lastActivityAt,new Date(now).toISOString());
  insert.run(thread,'turn-1','message',now+1000,null,null,100,100,'private newest message');
  const latest=reader.read([req]).threads.find(t=>t.threadId===thread);
  assert.equal(latest.lastActivityAt,new Date(now+1000).toISOString());
  assert.equal(latest.status,'running');
  assert.ok(!JSON.stringify(latest).includes('private'));
 } finally {meta.close();history.close();rmSync(dir,{recursive:true,force:true});}
});

test('activity API is read-only, independent of external probes and does not modify completed steps',async()=>{
 const store=new Store(':memory:');store.import([req]);const before=store.list();let reads=0;
 const app=createWorkbench({store,probe:async()=>{throw new Error('must not probe external connectors');},activityReader:{read(items){reads++;return {status:'available',threads:items.map(i=>({threadId:i.threadId,status:'running'}))};}}});
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${app.server.address().port}`;
 try {
  const result=await fetch(`${base}/api/activity`).then(r=>r.json());
  assert.equal(result.threads[0].status,'running');assert.equal(reads,1);
  assert.deepEqual(store.list(),before);
  assert.equal((await fetch(`${base}/api/activity`,{method:'POST'})).status,404);
 }finally{await new Promise(resolve=>app.server.close(resolve));store.close();}
});

test('CodexActivityReader rolls active subagent turns up to root thread via thread_spawn_edges without double counting',()=>{
 const dir=mkdtempSync(join(tmpdir(),'workbench-activity-subagent-'));const now=1800000000000;
 const {meta,history}=fixture(dir,now);
 const childId='01a17bdf-e059-7de0-acdc-17a786623a99';
 const reader=new CodexActivityReader({codexHome:dir,now:()=>now,cacheMs:0});
 try {
  meta.exec('CREATE TABLE thread_spawn_edges(parent_thread_id TEXT NOT NULL,child_thread_id TEXT NOT NULL PRIMARY KEY,status TEXT NOT NULL)');
  meta.prepare('INSERT INTO threads VALUES(?,?,?,?,0)').run(childId,'子代理','Subagent',null);
  meta.prepare('INSERT INTO thread_spawn_edges VALUES(?,?,?)').run(thread,childId,'running');
  // Complete unrelated fixture thread so only parent+child remain under test.
  history.prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=?').run('completed',Math.floor(now/1000)-30,other);
  // Parent turn completed while child subagent turn is actively inProgress.
  history.prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=?').run('completed',Math.floor(now/1000)-30,thread);
  history.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?)').run(childId,'turn-c1','inProgress',Math.floor(now/1000)-10,null,1);
  history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?,?)').run(childId,'turn-c1','commandExecution',now-3000,now-3000,now-2000,1,1,'subagent work');
  const first=reader.read([req]);
  const running1=first.threads.filter(t=>t.status==='running');
  assert.equal(running1.length,1);
  assert.equal(running1[0].threadId,thread);
  assert.ok(running1[0].label.includes('子代理执行中'));
  // When both parent and child are inProgress, still count as 1 root task (no duplicate).
  history.prepare('UPDATE thread_turns SET status=?,completed_at=NULL WHERE thread_id=?').run('inProgress',thread);
  const second=reader.read([req]);
  const running2=second.threads.filter(t=>t.status==='running');
  assert.equal(running2.length,1);
  assert.equal(running2[0].threadId,thread);
  assert.ok(!second.threads.some(t=>t.threadId===childId));
 } finally {meta.close();history.close();rmSync(dir,{recursive:true,force:true});}
});
