import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../lib/store.mjs';
import { SCOPE, STEPS } from '../lib/workflow.mjs';
import { PROJECT_URL,parseProjectSnapshot,RefreshError,ChromeRequirementReader } from '../lib/chrome-requirements.mjs';
import { RequirementRefresh } from '../lib/requirement-refresh.mjs';
import { createWorkbench } from '../server.mjs';
import { readProjectListDOM } from '../lib/project-list-dom.mjs';
import vm from 'node:vm';

const snapshot=`uid=1 tab "全部" selectable selected
uid=2 button "筛选 · 2"
uid=3 "设置筛选条件"
uid=4 "且"
uid=5 "后端负责人"
uid=6 combobox "selected" value="存在选项属于"
uid=7 combobox "TreeSelect" value="蔡敏"
uid=8 "规划迭代"
uid=9 combobox "selected" value="存在选项属于"
uid=10 combobox "selected" value="Closable Tag: SOM-20261109"
uid=11 checkbox "显示已终止数据"`;
const row=id=>({id,title:`需求 ${id}`,url:`https://project.feishu.cn/xlb/story/detail/${id}`});
const read=(rows=[row('7128107132')])=>parseProjectSnapshot(snapshot,{url:PROJECT_URL,links:rows});

test('project parsing rejects other filters, truncated titles and unsafe links without inventing scope',()=>{
 assert.equal(read().items[0].ownerId,SCOPE.ownerId);
 for(const change of [snapshot.replace('蔡敏','蔡敏、其他人'),snapshot.replace('SOM-20261109','SCM-20261109'),snapshot.replace('SOM-20261109','SOM-20260230'),snapshot.replace('筛选 · 2','筛选 · 3'),snapshot.replace(' selected',''),snapshot+' checked',snapshot.replace('且','或'),snapshot.replace('存在选项属于','不存在选项属于')]) {
  assert.throws(()=>parseProjectSnapshot(change,{url:PROJECT_URL,links:[row('7128107132')]}),RefreshError);
 }
 assert.throws(()=>read([{...row('7128107132'),title:'截断…'}]),/截断/);
 assert.throws(()=>read([{...row('7128107132'),url:'https://evil.invalid/story/detail/7128107132'}]),/链接/);
 assert.throws(()=>read([]),/没有读到/);
});

test('canvas recycling cannot turn empty or hidden anchors into duplicate requirement rows',()=>{
 const element=(text,x,y,extra={})=>({textContent:text,innerText:text,childElementCount:1,
  getBoundingClientRect:()=>({x,y,width:160,height:20}),checkVisibility:()=>true,getAttribute:()=>null,...extra});
 const links=[element('真实需求',400,120,{href:'https://project.feishu.cn/xlb/story/detail/7144189034'}),
  element('',400,220,{href:'https://project.feishu.cn/xlb/story/detail/7144189034'}),
  element('已隐藏旧行',400,240,{href:'https://project.feishu.cn/xlb/story/detail/7132657641',checkVisibility:()=>false})];
 const cells=[element('SOM-20261123',380,100),element('共 1 个',560,100),element('SOM-20261109',380,200),element('共 9 个',560,200)];
 const result=vm.runInNewContext(`(${readProjectListDOM.toString()})()`,{
  URL,location:new URL(PROJECT_URL),innerHeight:900,
  document:{querySelectorAll:selector=>selector==='a[href]'?links:selector==='.rdk-a11y-element-block'?cells:[],getElementById:()=>null},
 });
 assert.equal(result.links.length,1);assert.equal(result.links[0].version,'20261123');
 assert.equal(result.groups.find(g=>g.version==='20261109').count,9,'missing canvas rows remain partial instead of deleting saved work');
});

test('RDK ParkTable canvas fallback extracts visible story links and groups when DOM anchors are absent',()=>{
 const fk='__reactFiber$test';
 const relations={
  '9/10':{work_item_id:7171152641,work_item_type_key:'story',uuidMap:{name:'n1'},uiDataMap:{n1:{uiType:'nameWithComment',uiValue:{nameWithComment:{value:'统配售后：近一年补货关系逻辑调整',projectSimpleName:'xlb'}}}}},
  '9/11':{work_item_id:7171152642,work_item_type_key:'story',uuidMap:{name:'n1'},uiDataMap:{n1:{uiType:'nameWithComment',uiValue:{nameWithComment:{value:'其他空间需求',projectSimpleName:'other'}}}}},
  '9/12':{work_item_id:7171152643,work_item_type_key:'issue',uuidMap:{name:'n1'},uiDataMap:{n1:{uiType:'nameWithComment',uiValue:{nameWithComment:{value:'非需求类型',projectSimpleName:'xlb'}}}}},
  // Collapsed group 16 child 16/17 exists in relation store but is NOT in rendered RDK instances
  '16/17':{work_item_id:7140739011,work_item_type_key:'story',uuidMap:{name:'n1'},uiDataMap:{n1:{uiType:'nameWithComment',uiValue:{nameWithComment:{value:'折叠分组需求',projectSimpleName:'xlb'}}}}},
 };
 const rdkInstances=new Map([
  [1,{props:{data:{rowKey:'9'}}}],
  [2,{props:{data:{rowKey:'9/10'}}}],
  [3,{props:{data:{rowKey:'9/11'}}}],
  [4,{props:{data:{rowKey:'9/12'}}}],
  [5,{props:{data:{rowKey:'16'}}}],
 ]);
 const probeNode={[fk]:{memoizedProps:{},return:{memoizedProps:{fiber:{instances:rdkInstances}}}}};
 const overlay={querySelector:()=>probeNode,children:[{firstElementChild:probeNode}]};
 const stage={
  getBoundingClientRect:()=>({x:300,y:280,width:1200,height:500}),
  checkVisibility:()=>true,
  querySelector:selector=>selector==='.rdk-web-bindings--stage-overlay-container'?overlay:null,
  [fk]:{
   memoizedProps:{},
   return:{
    memoizedProps:{getRelationInfo:({rowKey})=>relations[rowKey] ?? null},
    return:{
     memoizedProps:{
      originGroupInfo:[
       {group_info:[{display_name:'SOM-20261209',struct_node_id:9}],work_item_count:1},
       {group_info:[{display_name:'SOM-20261109',struct_node_id:16}],work_item_count:1},
      ],
     },
    },
   },
  },
 };
 const result=vm.runInNewContext(`(${readProjectListDOM.toString()})()`,{
  URL,location:new URL(PROJECT_URL),innerHeight:900,
  document:{querySelectorAll:selector=>selector==='.rdk-web-bindings--stage'?[stage]:[],getElementById:()=>null},
 });
 const normalized=JSON.parse(JSON.stringify(result));
 assert.deepEqual(normalized.candidateLinks,[{id:'7171152641',url:'https://project.feishu.cn/xlb/story/detail/7171152641'}]);
 assert.equal(normalized.links.length,1);
 assert.equal(normalized.links[0].title,'统配售后：近一年补货关系逻辑调整');
 assert.equal(normalized.links[0].version,'20261209');
 assert.deepEqual(normalized.groups,[{name:'SOM-20261209',version:'20261209',count:1},{name:'SOM-20261109',version:'20261109',count:1}]);
});

test('Chrome reader accepts both MCP page formats and waits for filter content before importing',async()=>{
 for(const delayed of [false,true]) for(const pageResult of [
  {structuredContent:{pages:[{id:12,url:PROJECT_URL}]},content:[]},
  {content:[{type:'text',text:`## Pages\n12: 研发需求 (${PROJECT_URL}) [selected]`}]},
 ]) {
  const reader=new ChromeRequirementReader({mode:'automatic_scope',now:()=>Date.parse('2026-11-03T02:00:00Z')});const calls=[];let snapshots=0,dropdown=false,added=false,catalogReady=!delayed,catalogPolls=0;
  const mixed=snapshot.replace('Closable Tag: SOM-20261109','Closable Tag: SOM-20261109 Closable Tag: SOM-20261123');
  const options=snapshot+'\nuid=20 textbox ""\nuid=21 StaticText "SOM-20261109 ID： 1"\nuid=22 StaticText "SOM-20261123 工作项id: 2"\nuid=23 StaticText "SOM-20261209 工作项id: 3"\nuid=24 StaticText "SOM-20261221 工作项id: 4"';
  reader.client={callTool:async({name,arguments:args})=>{
   calls.push({name,args});
   if(name==='list_pages')return pageResult;
   if(name==='click' && args.uid==='10')dropdown=true;
   if(name==='click' && args.uid==='22')added=true;
   if(name==='press_key')dropdown=false;
   if(name==='take_snapshot') {
    if(args.verbose && dropdown && ++catalogPolls>2)catalogReady=true;
    return {content:[{type:'text',text:++snapshots===1?'uid=1_62 button "筛选 · 2"':dropdown?(catalogReady?options:snapshot+'\nuid=20 textbox "搜索"\nuid=21 listbox'):added?mixed:snapshot}]};
   }
   if(name==='evaluate_script')return {content:[{type:'text',text:'```json\n'+JSON.stringify({url:PROJECT_URL,links:[{...row('7128107132'),version:'20261109'},...(added?[{...row('7153591673'),version:'20261123'}]:[])]})+'\n```'}]};
   return {content:[]};
  }};
  const result=await reader.read();
  assert.equal(result.items.length,2);
  assert.equal(calls.some(c=>c.name==='new_page'),false);
  assert.deepEqual(result.discovery.added,['20261123']);
  assert.deepEqual(result.discovery.recommended,['20261109','20261123']);
  assert.equal(calls.some(c=>c.name==='click' && ['23','24'].includes(c.args.uid)),false,'precreated far-future iterations are not selected');
  assert.equal(calls.some(c=>c.name==='fill' && c.args.value==='SOM-'),true);
  assert.equal(calls.at(-1).args.pageId,12);
  assert.deepEqual(calls.find(c=>c.name==='select_page').args,{pageId:12,bringToFront:false});
  assert.ok(calls.findIndex(c=>c.name==='select_page') < calls.findIndex(c=>c.name==='navigate_page'));
  assert.ok(calls.some(c=>c.name==='wait_for' && c.args.text[0]==='设置筛选条件'));
  assert.equal(calls.some(c=>c.name==='take_snapshot' && c.args.verbose),true,'full accessibility options must expose the real catalog');
 }
});

function emptyIterationReader({owner='蔡敏',applied=true,selectedProof={labels:[],complete:true}}={}) {
 const reader=new ChromeRequirementReader({mode:'automatic_scope',now:()=>Date.parse('2026-11-09T02:00:00Z')});
 const calls=[],selected=new Set();let dropdown=false,filterOpen=true,committed=false;
 const labels=['SOM-20261109','SOM-20261113','SOM-20261123'];
 const current=()=>snapshot.replace('value="蔡敏"',`value="${owner}"`).replace('Closable Tag: SOM-20261109',selected.size?[...selected].join(' '):'请选择目标值');
 reader.client={callTool:async({name,arguments:args})=>{
  calls.push({name,args});
  const json=data=>({content:[{type:'text',text:'```json\n'+JSON.stringify(data)+'\n```'}]});
  if(name==='list_pages')return {structuredContent:{pages:[{id:12,url:PROJECT_URL}]}};
  if(name==='click' && args.uid==='10')dropdown=true;
  if(name==='click' && args.uid==='2'){filterOpen=!filterOpen;dropdown=false;if(!filterOpen)committed=true;}
  if(name==='click' && ['21','22','23'].includes(args.uid) && applied)selected.add(labels[Number(args.uid)-21]);
  if(name==='press_key')dropdown=false;
  if(name==='take_snapshot')return {content:[{type:'text',text:current()+(dropdown?'\nuid=20 textbox "搜索"\n'+labels.map((label,i)=>`uid=${21+i} StaticText "${label} 工作项id: ${i+1}"`).join('\n'):'')}]};
  if(name==='evaluate_script') {
   if(args.function.includes('clickVisibleProjectControl'))return json(false);
   return json({url:PROJECT_URL,filterOpen,currentUserID:SCOPE.ownerId,
    links:[{...row('7151676769'),version:committed?'20261123':'20261016'}],iterationLabels:dropdown?labels:[],
    iterationSelection:selected.size?{labels:[...selected],complete:true}:selectedProof});
  }
  return {content:[]};
 }};
 return {reader,calls};
}

test('an empty iteration filter restores verified SOM versions from actual options without foregrounding Chrome',async()=>{
 const {reader,calls}=emptyIterationReader();
 const result=await reader.read(()=>{},{knownRequirements:[
  {version:'20261123',ownerId:SCOPE.ownerId},{version:'20261209',ownerId:'someone-else'},
 ]});
 assert.deepEqual(result.scope.versions,['20261109','20261113','20261123']);
 assert.equal(result.discovery.restoredEmptySelection,true);
 assert.equal(calls.filter(c=>c.name==='click' && c.args.uid==='2').length,2,'new selection is committed by closing and reopening the filter before import');
 assert.equal(result.items[0].version,'20261123');
 assert.deepEqual(calls.filter(c=>c.name==='click' && ['21','22','23'].includes(c.args.uid)).map(c=>c.args.uid),['23','21','22']);
 assert.ok(calls.filter(c=>c.name==='select_page').every(c=>c.args.bringToFront===false));
});

test('empty-filter recovery never overrides another owner, hidden selections or failed selection updates',async()=>{
 for(const options of [{owner:'蔡敏、其他人'},{owner:'当前登录用户、其他人'},{selectedProof:{labels:['SCM-20261113'],complete:true}},{selectedProof:{labels:[],complete:false}},{applied:false}]) {
  const {reader,calls}=emptyIterationReader(options);
  await assert.rejects(reader.read(),e=>['SCOPE_NOT_CONFIRMED','ITERATION_SELECTION_INCOMPLETE'].includes(e.code));
  if(options.applied!==false)assert.equal(calls.some(c=>c.name==='click' && ['21','22','23'].includes(c.args.uid)),false);
  if(!options.owner)assert.ok(calls.some(c=>c.name==='press_key' && c.args.key==='Escape'),'dropdown closes after recovery failure');
 }
});

test('multi-iteration parsing verifies per-row grouping and resolves current-user ownership only against the visible signed-in identity',()=>{
 assert.equal(parseProjectSnapshot(snapshot.replace('value="蔡敏"','value="Closable Tag: 蔡敏"'),{url:PROJECT_URL,links:[row('7128107132')]}).scope.ownerId,SCOPE.ownerId);
 const tagChildren=snapshot.replace('value="蔡敏"','value="搜索人员或团队"\n  uid=7_1 button "当前登录用户"').replace('value="Closable Tag: SOM-20261109"','value="Closable Tag:"\n  uid=10_1 button "Closable Tag: SOM-20261109"');
 assert.equal(parseProjectSnapshot(tagChildren,{url:PROJECT_URL,currentUserID:SCOPE.ownerId,links:[row('7128107132')]}).items[0].version,'20261109');
 assert.throws(()=>parseProjectSnapshot(tagChildren.replace('uid=7_1 button "当前登录用户"','uid=7_1 button "当前登录用户"\n  uid=7_2 button "其他人"'),{url:PROJECT_URL,currentUserID:SCOPE.ownerId,links:[row('7128107132')]}),/本人/);
 const mixed=snapshot.replace('Closable Tag: SOM-20261109','Closable Tag: SOM-20261109 Closable Tag: SOM-20261123').replace('value="蔡敏"','value="当前登录用户"');
 const dom={url:PROJECT_URL,currentUserID:SCOPE.ownerId,groups:[{version:'20261123',count:4},{version:'20261109',count:7}],
  links:[{...row('7153591673'),version:'20261123'},{...row('7128107132'),version:'20261109'}]};
 const result=parseProjectSnapshot(mixed,dom);
 assert.deepEqual(result.scope.versions,['20261109','20261123']);assert.equal(result.coverage,'visible_list');
 assert.deepEqual(result.items.map(r=>r.version),['20261123','20261109']);
 assert.throws(()=>parseProjectSnapshot(mixed,{...dom,currentUserID:'someone-else'}),/本人/);
 const nav=`uid=0_1 image "${SCOPE.ownerId}"\nuid=0_2 button "收起导航（⌘+/）"\n`;
 assert.equal(parseProjectSnapshot(nav+mixed,{...dom,currentUserID:null}).scope.ownerId,SCOPE.ownerId);
 assert.equal(parseProjectSnapshot(nav.replace(`image "${SCOPE.ownerId}"`,`image ${SCOPE.ownerId}`)+mixed,{...dom,currentUserID:null}).scope.ownerId,SCOPE.ownerId,'the in-app browser also exposes unquoted avatar labels');
 assert.throws(()=>parseProjectSnapshot(nav+mixed,{...dom,currentUserID:'someone-else'}),/本人/,'conflicting visible identities must fail');
 assert.throws(()=>parseProjectSnapshot(mixed+nav,{...dom,currentUserID:null}),/本人/,'a row avatar after the filter panel cannot establish navigation identity');
 assert.throws(()=>parseProjectSnapshot(mixed,{...dom,links:[row('7153591673')]}),/归属/);
 assert.throws(()=>parseProjectSnapshot(mixed.replace('Closable Tag: SOM-20261123','Closable Tag: SCM-20261123'),dom),/部门/);
 assert.throws(()=>parseProjectSnapshot(mixed,{...dom,links:[{...row('7153591673'),version:'20261209'}]}),/归属/);
});

test('folded +1 iteration selection requires all selected labels and includes the intermediate SOM iteration',()=>{
 const folded=snapshot.replace('Closable Tag: SOM-20261109','Closable Tag: SOM-20261123 Closable Tag: SOM-20261109 +1');
 const selected=['SOM-20261123','SOM-20261109','SOM-20261113'];
 const dom={url:PROJECT_URL,links:[{...row('7160383042'),version:'20261113'}],iterationSelection:{labels:selected,complete:true}};
 assert.deepEqual(parseProjectSnapshot(folded,dom).scope.versions,['20261109','20261113','20261123']);
 for(const selection of [undefined,{labels:selected,complete:false},{labels:selected.slice(0,2),complete:true},{labels:[...selected,'SOM-20261209'],complete:true}]) {
  assert.throws(()=>parseProjectSnapshot(folded,{...dom,iterationSelection:selection}),e=>e.code==='ITERATION_SELECTION_INCOMPLETE');
 }
 assert.throws(()=>parseProjectSnapshot(folded,{...dom,iterationSelection:{labels:['SOM-20261123','SOM-20261109','SCM-20261113'],complete:true}}),e=>e.code==='SCOPE_MISMATCH');
 const children=folded.replace('uid=10 combobox "selected" value="Closable Tag: SOM-20261123 Closable Tag: SOM-20261109 +1"','uid=10 combobox "selected" value="Closable Tag: SOM-20261123 Closable Tag: SOM-20261109 +1"\n  uid=10_1 button "Closable Tag: SOM-20261123"\n  uid=10_2 button "Closable Tag: SOM-20261109"');
 assert.deepEqual(parseProjectSnapshot(children,dom).scope.versions,['20261109','20261113','20261123']);
});

test('refresh resolves folded selections and truncated titles from the matching detail, then closes only its detail tab',async()=>{
 for(const matching of [true,false]) {
  const reader=new ChromeRequirementReader({mode:'automatic_scope',now:()=>Date.parse('2026-11-07T02:00:00Z')});const calls=[];let dropdown=false;
  const folded=snapshot.replace('Closable Tag: SOM-20261109','Closable Tag: SOM-20261123 Closable Tag: SOM-20261109 +1');
  const selected=['SOM-20261123','SOM-20261109','SOM-20261113'];
  const truncated={...row('7160383042'),title:'【技术需求】erp-mall服务bi接口切换营运...',version:'20261113'};
  const title='【技术需求】erp-mall服务bi接口切换营运的bi接口';
  reader.client={callTool:async({name,arguments:args})=>{
   calls.push({name,args});
   const json=data=>({content:[{type:'text',text:'```json\n'+JSON.stringify(data)+'\n```'}]});
   if(name==='list_pages')return {structuredContent:{pages:[{id:12,url:PROJECT_URL}]}};
   if(name==='new_page')return {content:[{type:'text',text:`## Pages\n13: 研发需求 (${truncated.url}) [selected]`}]};
   if(name==='click' && args.uid==='10')dropdown=true;
   if(name==='press_key')dropdown=false;
   if(name==='take_snapshot')return {content:[{type:'text',text:folded}]};
   if(name==='evaluate_script') {
    if(args.function.includes('clickVisibleProjectControl'))return json(false);
    if(args.function.includes('readProjectDetailDOM'))return json({id:truncated.id,url:truncated.url,title,version:matching?'20261113':'20261123'});
    return json({url:PROJECT_URL,filterOpen:true,links:[truncated],groups:[{version:'20261113',count:1}],iterationLabels:dropdown?selected:[],iterationSelection:{labels:dropdown?selected:selected.slice(0,2),complete:dropdown}});
   }
   return {content:[]};
  }};
  if(matching) {
   const result=await reader.read();assert.deepEqual(result.scope.versions,['20261109','20261113','20261123']);assert.equal(result.items[0].title,title);assert.deepEqual(result.completeVersions,['20261113']);
  } else await assert.rejects(reader.read(),e=>e.code==='INCOMPLETE_TITLE');
  assert.equal(calls.filter(c=>c.name==='new_page').length,1);assert.equal(calls.find(c=>c.name==='new_page').args.background,true);
  assert.deepEqual(calls.filter(c=>c.name==='close_page').map(c=>c.args.pageId),[13]);
  assert.deepEqual(calls.at(-1).args,{pageId:12,bringToFront:false});
 }
});

test('a hidden filter and unresolved numeric labels cannot cause import before the visible scope finishes loading',async()=>{
 const reader=new ChromeRequirementReader({mode:'automatic_scope',now:()=>Date.parse('2026-11-03T02:00:00Z')});let opened=false,ready=false;
 const unresolved=snapshot.replace('value="蔡敏"','value="[]"').replace('value="Closable Tag: SOM-20261109"','value="7074740812"');
 reader.client={callTool:async({name,arguments:args})=>{
  if(name==='list_pages')return {structuredContent:{pages:[{id:12,url:PROJECT_URL}]}};
  if(name==='click' && args.uid==='2')opened=true;
  if(name==='wait_for' && args.text.includes('蔡敏')) {assert.equal(opened,true);ready=true;}
  if(name==='take_snapshot')return {content:[{type:'text',text:ready?snapshot:unresolved}]};
  if(name==='evaluate_script')return {content:[{type:'text',text:'```json\n'+JSON.stringify({url:PROJECT_URL,filterOpen:opened,links:[row('7128107132')]})+'\n```'}]};
  return {content:[]};
 }};
 const result=await reader.read();
 assert.equal(ready,true);assert.equal(result.items[0].version,'20261109');
 assert.equal(result.discovery.status,'unavailable','selected scope alone is not proof of a readable iteration catalog');
});

test('visible dropdown text can discover a missing iteration, but an unconfirmed selection is never imported',async()=>{
 for(const applied of [true,false]) {
  const reader=new ChromeRequirementReader({mode:'automatic_scope',now:()=>Date.parse('2026-11-03T02:00:00Z')});let dropdown=false,added=false,clicks=0,filterOpen=true;
  reader.client={callTool:async({name,arguments:args})=>{
   if(name==='list_pages')return {structuredContent:{pages:[{id:12,url:PROJECT_URL}]}};
   if(name==='click' && args.uid==='10')dropdown=true;
   if(name==='click' && args.uid==='2'){filterOpen=!filterOpen;dropdown=false;}
   if(name==='press_key')dropdown=false;
   if(name==='take_snapshot')return {content:[{type:'text',text:added?snapshot.replace('Closable Tag: SOM-20261109','Closable Tag: SOM-20261109 Closable Tag: SOM-20261123'):snapshot}]};
   if(name==='evaluate_script') {
    if(args.function.includes('clickVisibleProjectControl'))return {content:[{type:'text',text:'```json\nfalse\n```'}]};
    if(args.function.includes('clickVisibleIterationOption')) {
     clicks++;assert.match(args.function,/SOM-20261123/);assert.doesNotMatch(args.function,/SOM-20261209/);added=applied;
     return {content:[{type:'text',text:'```json\ntrue\n```'}]};
    }
    return {content:[{type:'text',text:'```json\n'+JSON.stringify({url:PROJECT_URL,filterOpen,iterationLabels:dropdown?['SOM-20261109','SOM-20261123','SOM-20261209']:[],links:[{...row('7128107132'),version:'20261109'},...(added?[{...row('7153591673'),version:'20261123'}]:[])]})+'\n```'}]};
   }
   return {content:[]};
  }};
  if(applied){const result=await reader.read();assert.deepEqual(result.discovery.added,['20261123']);assert.equal(result.items.length,2);}
  else await assert.rejects(reader.read(),error=>error.code==='ITERATION_SELECTION_NOT_APPLIED');
  assert.equal(clicks,1);
 }
});

test('refresh imports the new iteration while retaining all historic delivery evidence, conversations and token attribution IDs',async()=>{
 const store=new Store(':memory:');
 const existing={...read().items[0],threadId:'01a162bf-ed89-7981-a776-b883e2721b85',category:'completed',steps:{qa:{status:'done',evidence:'用户确认完成'}},branches:[{name:'kept'}]};
 store.import([existing]);
 const newer=parseProjectSnapshot(snapshot.replaceAll('SOM-20261109','SOM-20261123'),{url:PROJECT_URL,links:[{...row('7153591673'),version:'20261123'}]});
 const job=new RequirementRefresh(store,{read:async()=>newer});
 try {
  job.start();await job.pending;assert.equal(job.state.status,'succeeded');assert.equal(store.list().length,2);
  const old=store.list().find(i=>i.id===existing.id), fresh=store.list().find(i=>i.id==='7153591673');
  assert.equal(old.version,'20261109');assert.equal(old.threadId,existing.threadId);assert.equal(old.category,'completed');assert.deepEqual(old.branches,existing.branches);
  assert.equal(fresh.version,'20261123');assert.equal(fresh.threadId,undefined);assert.equal(fresh.progress.completed,1);
  job.start();await job.pending;assert.equal(job.state.lastResult.added,0);assert.equal(store.list().length,2);
 }finally{store.close();}
});

test('refresh adds new requirements but cannot rewrite completion, conversation or artifacts',async()=>{
 const store=new Store(':memory:');
 const existing={...read().items[0],threadId:'01a162bf-ed89-7981-a776-b883e2721b85',links:[{name:'设计',url:'https://example.test'}],branches:[{name:'feature/kept'}],steps:{review:{status:'done',evidence:'原始审查记录'}},category:'waiting'};
 store.import([existing]);
 const incoming=read([row(existing.id),row('7148334151')]);
 incoming.items[0].steps={review:{status:'pending'}};incoming.items[0].threadId='01a158ae-6df0-7a91-b0aa-7d2be3d14ed9';
 incoming.items[0].links=[];
 const job=new RequirementRefresh(store,{read:async()=>incoming});
 try {
  job.start();await job.pending;
  assert.equal(job.state.status,'succeeded');assert.equal(job.state.lastResult.added,1);
  const retained=store.list().find(i=>i.id===existing.id);
  assert.equal(retained.threadId,existing.threadId);assert.deepEqual(retained.links,existing.links);assert.deepEqual(retained.branches,existing.branches);
  assert.equal(retained.steps.find(s=>s.key==='review').status,'done');
  assert.equal(store.list().find(i=>i.id==='7148334151').progress.completed,1);
  for(let i=0;i<40;i++)store.event('unrelated',{});
  assert.equal(new RequirementRefresh(store,{}).state.lastResult.read,2);
 } finally{store.close();}
});

test('explicit matching QA completion closes step 12, honors the historical exemption and retains delivery evidence',async()=>{
 const store=new Store(':memory:');
 const existing={...read().items[0],threadId:'01a162bf-ed89-7981-a776-b883e2721b85',category:'waiting',links:[{name:'测试记录',url:'https://example.test'}],
  steps:Object.fromEntries(STEPS.map(s=>[s.key,{status:s.key==='qa'?'waiting':s.key==='designFormat'?'exempt':'done',evidence:`原始${s.name}依据`}])),nextAction:'等待QA反馈'};
 store.import([existing]);
 const incoming=read();
 incoming.qaChecks=[{id:existing.id,version:existing.version,url:existing.source.url,node:'QA测试',status:'已完成',recordedAt:incoming.recordedAt,method:'feishu_qa_node_detail'}];
 let options;
 const job=new RequirementRefresh(store,{read:async(_progress,opts)=>{options=opts;return incoming;}});
 try {
  job.start();await job.pending;
  assert.equal(job.state.status,'succeeded');assert.deepEqual(job.state.lastResult.qaCompleted,[existing.id]);
  assert.deepEqual(options.knownRequirements,[{id:existing.id,version:existing.version,ownerId:SCOPE.ownerId,qaDone:false,completed:false}]);
  const saved=store.get(existing.id);
  assert.equal(saved.steps.qa.status,'done');assert.match(saved.steps.qa.evidence,/QA测试.*已完成/);
  assert.equal(saved.qaCompletion.url,existing.source.url);assert.equal(saved.qaCompletion.recordedAt,incoming.recordedAt);
  assert.deepEqual(saved.qaCompletion.previousStep,existing.steps.qa);
  assert.deepEqual(saved.links,existing.links);assert.equal(saved.threadId,existing.threadId);
  for(const step of STEPS.filter(s=>s.key!=='qa'))assert.deepEqual(saved.steps[step.key],existing.steps[step.key]);
  assert.equal(saved.category,'completed');assert.match(saved.nextAction,/等待用户发起正式上线/);assert.equal(store.list()[0].progress.completed,STEPS.length);
  assert.match(saved.steps.qa.evidence,/第12步/);
  job.start();await job.pending;assert.deepEqual(job.state.lastResult.qaCompleted,[]);assert.deepEqual(store.get(existing.id).qaCompletion,saved.qaCompletion);
 }finally{store.close();}
});

test('QA completion cannot fill earlier gaps, use another node, cross requirements/iterations or reverse existing completion',async()=>{
 const store=new Store(':memory:');
 const existing={...read().items[0],category:'waiting',steps:{sync:{status:'done',evidence:'原始同步'},qa:{status:'waiting',evidence:'等待 QA'}}};store.import([existing]);
 const base=read();
 const valid={id:existing.id,version:existing.version,url:existing.source.url,node:'QA测试',status:'已完成',recordedAt:base.recordedAt,method:'feishu_qa_node_detail'};
 try {
  for(const change of [{node:'UI验收'},{status:'进行中'},{version:'20261113'},{url:row('7148334151').url},{id:'7148334151'},{recordedAt:'2026-11-01T00:00:00Z'},{method:'list_status'}]) {
   const job=new RequirementRefresh(store,{read:async()=>({...base,qaChecks:[{...valid,...change}]})});job.start();await job.pending;
   assert.equal(job.state.status,'succeeded');assert.equal(store.get(existing.id).steps.qa.status,'waiting');
  }
  const job=new RequirementRefresh(store,{read:async()=>({...base,qaChecks:[valid]})});job.start();await job.pending;
  const saved=store.get(existing.id);assert.equal(saved.steps.qa.status,'done');assert.equal(saved.category,'waiting');
  assert.equal(saved.steps.confirm,undefined);assert.equal(store.list()[0].progress.completed,2);
  const unfinished=new RequirementRefresh(store,{read:async()=>({...base,qaChecks:[{...valid,status:'进行中'}]})});unfinished.start();await unfinished.pending;
  assert.deepEqual(store.get(existing.id).steps,saved.steps);
 }finally{store.close();}
});

test('QA proof for a saved requirement below the visible list is accepted, but removal from a complete group wins',async()=>{
 const store=new Store(':memory:');const existing={...read().items[0],steps:{qa:{status:'waiting',evidence:'等待 QA'}}};store.import([existing]);
 const visible=read([row('7148334151')]);
 visible.qaChecks=[{id:existing.id,version:existing.version,url:existing.source.url,node:'QA测试',status:'已完成',recordedAt:visible.recordedAt,method:'feishu_qa_node_detail'}];
 try {
  const partial=new RequirementRefresh(store,{read:async()=>visible});partial.start();await partial.pending;
  assert.equal(store.get(existing.id).steps.qa.status,'done');
  store.import([{...existing,steps:{qa:{status:'waiting',evidence:'已重新打开，待核对'}}}]);
  const complete=new RequirementRefresh(store,{read:async()=>({...visible,completeVersions:[existing.version]})});complete.start();await complete.pending;
  assert.equal(store.get(existing.id).steps.qa.status,'waiting');assert.equal(store.get(existing.id).iterationMembership.status,'out_of_scope');
 }finally{store.close();}
});

test('QA reader checks pending saved and visible requirements one at a time, closes owned pages, and retains unverified status',async()=>{
 const reader=new ChromeRequirementReader({mode:'automatic_scope'});const calls=[];let activePages=0,maxPages=0;
 const parsed=read([row('7148334151')]);
 reader.client={callTool:async({name,arguments:args})=>{
  calls.push({name,...args});
  const json=data=>({content:[{type:'text',text:'```json\n'+JSON.stringify(data)+'\n```'}]});
  if(name==='new_page'){activePages++;maxPages=Math.max(maxPages,activePages);return {structuredContent:{pages:[{id:13,url:args.url}]}};}
  if(name==='close_page')activePages--;
  if(name==='evaluate_script' && args.function.includes('clickVisibleQANode'))return json(true);
  if(name==='evaluate_script' && args.function.includes('readProjectQANodeDOM')) {
   const id=args.function.includes('7128107132')?'7128107132':'7148334151';
   return json({id,url:row(id).url,version:id==='7128107132'?'20261109':'20261113',node:'QA测试',status:'已完成'});
  }
  return {content:[{type:'text',text:'ok'}]};
 }};
 const qa=await reader.readQAStatuses(4,parsed,[
  {id:'7128107132',version:'20261109',ownerId:SCOPE.ownerId},
  {id:'7161865639',version:'20261113',ownerId:SCOPE.ownerId},
  {id:'7135847002',version:'20261109',ownerId:SCOPE.ownerId,qaDone:true},
 ]);
 assert.deepEqual(qa.qaChecks.map(item=>item.id),['7128107132']);assert.deepEqual(qa.qaWarnings.map(item=>item.id),['7148334151']);
 assert.equal(qa.qaChecks[0].recordedAt,parsed.recordedAt);assert.equal(maxPages,1);assert.equal(activePages,0);
 assert.equal(calls.filter(c=>c.name==='close_page').length,2);
 assert.deepEqual(calls.at(-1),{name:'select_page',pageId:4,bringToFront:false});
});

test('repeated clicks share one running refresh; failed or empty reads preserve the previous snapshot',async()=>{
 const store=new Store(':memory:');store.import(read().items);const before=store.list();let rejectRead;let calls=0;
 const job=new RequirementRefresh(store,{read:()=>{calls++;return new Promise((resolve,reject)=>{rejectRead=reject;});}});
 try{
  job.start();const pending=job.pending;job.start();assert.equal(calls,1);assert.equal(job.pending,pending);
  rejectRead(new RefreshError('CHROME_UNAVAILABLE','Chrome 尚未允许连接'));await pending;
  assert.equal(job.state.status,'failed');assert.deepEqual(store.list(),before);
  const empty=new RequirementRefresh(store,{read:async()=>({...read(),items:[]})});empty.start();await empty.pending;
  assert.equal(empty.state.status,'failed');assert.deepEqual(store.list(),before);
 }finally{store.close();}
});

test('only a same-origin button request can start Chrome refresh, and it does not start a conversation',async()=>{
 const store=new Store(':memory:');let reads=0;
 const app=createWorkbench({store,probe:async()=>[],requirementReader:{read:async()=>{reads++;return read();}}});
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${app.server.address().port}`;
 try{
  assert.equal((await fetch(`${base}/api/requirements/refresh`,{method:'POST',headers:{Origin:'https://foreign.test'}})).status,403);assert.equal(reads,0);
  assert.equal((await fetch(`${base}/api/requirements/refresh`,{method:'POST',headers:{Origin:base}})).status,202);
  if(app.requirementRefresh.pending)await app.requirementRefresh.pending;
  const result=await fetch(`${base}/api/overview`).then(r=>r.json());assert.equal(reads,1);assert.equal(result.items.length,1);assert.equal(result.requirementRefresh.status,'succeeded');
  assert.equal((await fetch(`${base}/api/execute`,{method:'POST',headers:{Origin:base}})).status,404);
 }finally{await new Promise(resolve=>app.server.close(resolve));store.close();}
});

test('refresh releases its browser worker on success and failure, waiting for cleanup before another run',async()=>{
 for(const failure of [false,true]) {
  const store=new Store(':memory:');let reads=0,closes=0,finishClose;
  const job=new RequirementRefresh(store,{
   async read(){reads++;if(failure)throw new RefreshError('CHROME_UNAVAILABLE','unavailable');return read();},
   close(){closes++;return new Promise(resolve=>{finishClose=resolve;});},
  });
  try {
   job.start();const pending=job.pending;
   await new Promise(resolve=>setImmediate(resolve));
   assert.equal(closes,1);job.start();assert.equal(job.pending,pending);assert.equal(reads,1);
   finishClose();await pending;
   assert.equal(job.pending,null);assert.equal(job.state.status,failure?'failed':'succeeded');
  } finally {finishClose?.();store.close();}
 }
 const reader=new ChromeRequirementReader({mode:'automatic_scope'});let clientCloses=0,transportCloses=0;
 reader.client={async close(){clientCloses++;throw new Error('disconnected');}};
 reader.transport={async close(){transportCloses++;}};
 await reader.close();await reader.close();
 assert.equal(clientCloses,1);assert.equal(transportCloses,1);assert.equal(reader.client,null);
});
