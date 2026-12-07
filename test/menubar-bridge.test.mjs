import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createMenuBridge} from '../lib/menubar-bridge.mjs';
import {Store} from '../lib/store.mjs';
import {SCOPE,STEPS} from '../lib/workflow.mjs';

const thread='01a17bdf-e059-7de0-acdc-17a786623a09';
const requirement={id:'7140739011',title:'Redis 优化',version:SCOPE.version,ownerId:SCOPE.ownerId,threadId:thread,
 category:'waiting',currentStep:'第8步后等待前端',source:{url:'https://project.feishu.cn/xlb/story/detail/7140739011',recordedAt:'2026-11-02T08:00:00Z'},steps:{sync:{status:'done',evidence:'已核对来源'}}};

async function fixture(run) {
 const directory=await mkdtemp(join(tmpdir(),'wb-menu-'));const path=join(directory,'bridge.sock');
 const store=new Store(':memory:');store.import([requirement]);const counts={reads:0,sends:0,refreshes:0,closes:0};
 const app=createMenuBridge({store,token:'test-token',activityReader:{read:()=>({status:'available',threads:[]})},
  draftReader:{find:()=>({})},
  bridge:{async readThread(id){counts.reads++;return {id,status:'idle',updatedAt:1};},async send(id){counts.sends++;return {threadId:id,turnId:'turn',status:'queued'};}},
  requirementReader:{async read(){counts.refreshes++;return {items:[requirement],scope:{version:SCOPE.version,ownerId:SCOPE.ownerId},coverage:'current_list',recordedAt:new Date().toISOString()};},async close(){counts.closes++;}},
 });
 await new Promise(resolve=>app.server.listen(path,resolve));
 function request(input,{raw,fragmented=false}={}) {
  return new Promise((resolve,reject)=>{
   const socket=net.createConnection(path);let output='';socket.setTimeout(2000,()=>socket.destroy(new Error('test timeout')));
   socket.on('error',reject);socket.on('data',chunk=>{output+=chunk;});socket.on('end',()=>{try{resolve(JSON.parse(output));}catch(error){reject(error);}});
   socket.on('connect',()=>{const message=raw ?? JSON.stringify({token:'test-token',...input})+'\n';if(fragmented){socket.write(message.slice(0,7));setImmediate(()=>socket.write(message.slice(7)));}else socket.write(message);});
  });
 }
 try {await run({app,store,counts,request});}
 finally {await app.close();store.close();await rm(directory,{recursive:true,force:true});}
}

test('menu IPC authenticates requests, rejects arbitrary commands and does not probe or change data when opened',()=>fixture(async({store,counts,request})=>{
 const before=store.list();
 assert.equal((await request({action:'continue',id:requirement.id,requestId:randomUUID(),token:'wrong'})).code,'UNAUTHORIZED');
 assert.equal((await request({action:'continue',id:requirement.id,requestId:randomUUID(),prompt:'arbitrary'})).code,'INVALID_REQUEST');
 assert.equal((await request({action:'execute',command:'anything'})).code,'INVALID_REQUEST');
 assert.equal((await request({}, {raw:'{not json}\n'})).code,'INVALID_JSON');
 assert.equal((await request({}, {raw:'a'.repeat(16385)})).code,'TOO_LARGE');
 const snapshot=await request({action:'snapshot'},{fragmented:true});assert.equal(snapshot.ok,true);assert.equal(snapshot.result.items[0].id,requirement.id);
 assert.deepEqual(store.list(),before);assert.deepEqual(counts,{reads:0,sends:0,refreshes:0,closes:0});
}));

test('native continue uses the same fixed original-thread guard and persists click receipts',()=>fixture(async({counts,request,store})=>{
 const requestId=randomUUID();
 const first=await request({action:'continue',id:requirement.id,requestId});assert.equal(first.result.status,'accepted');
 const repeat=await request({action:'continue',id:requirement.id,requestId});assert.deepEqual(repeat,first);
 assert.equal(counts.reads,1);assert.equal(counts.sends,1);assert.equal(store.list()[0].progress.completed,1);
 const prompt=await request({action:'prompt',id:requirement.id});assert.ok(prompt.result.prompt.includes('不代表用户确认'));
 store.import([{...requirement,steps:Object.fromEntries(STEPS.map(step=>[step.key,{status:'done',evidence:'已验收'}]))}]);
 assert.equal((await request({action:'continue',id:requirement.id,requestId:randomUUID()})).code,'COMPLETED');assert.equal(counts.sends,1);
}));

test('menu connection checks only read and requirement sync is explicit and releases its worker',()=>fixture(async({request,counts,app})=>{
 assert.equal((await request({action:'health'})).result.transport,'local-unix');assert.equal(counts.refreshes,0);
 assert.equal((await request({action:'checkClient'})).result.available,true);assert.equal(counts.reads,1);assert.equal(counts.sends,0);
 assert.equal((await request({action:'refreshRequirements'})).ok,true);if(app.refresh.pending)await app.refresh.pending;
 assert.equal(counts.refreshes,1);assert.equal(counts.closes,1);assert.equal(app.refresh.state.status,'succeeded');assert.equal(counts.sends,0);
}));

test('draft IPC permits only stored requirements, preserves the unsent prompt, and never calls send',()=>fixture(async({request,counts,store})=>{
 const item={...requirement,id:'7153591673',title:'公司制单的标记传给OMS',threadId:undefined,version:'20261123',source:{...requirement.source,url:'https://project.feishu.cn/xlb/story/detail/7153591673'}};
 store.import([item]);const requestId=randomUUID();
 assert.equal((await request({action:'createDraft',id:item.id,requestId,url:'https://other.test'})).code,'INVALID_REQUEST');
 const result=await request({action:'createDraft',id:item.id,requestId});assert.equal(result.ok,true);
 assert.equal(new URL(result.result.url).searchParams.get('prompt'),result.result.prompt);
 assert.equal((await request({action:'draftOpened',id:item.id,requestId})).result.status,'waiting');
 const reopened=await request({action:'createDraft',id:item.id,requestId:randomUUID()});
 assert.equal(new URL(reopened.result.url).searchParams.has('prompt'),false);
 assert.equal((await request({action:'snapshot'})).result.drafts[item.id].status,'waiting');
 assert.equal(store.get(item.id).threadId,undefined);assert.equal(counts.reads,0);assert.equal(counts.sends,0);
 assert.equal((await request({action:'cancelDraft',id:item.id})).result.status,'cancelled');
}));
