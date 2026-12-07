import test from 'node:test';
import assert from 'node:assert/strict';
import { ChromeRequirementReader, parseSelectedProjectSnapshot, PROJECT_URL } from '../lib/chrome-requirements.mjs';
import { listIterations, matchesIteration } from '../lib/iterations.mjs';
import { RequirementRefresh } from '../lib/requirement-refresh.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { Store } from '../lib/store.mjs';

const row=id=>({id,url:`https://project.feishu.cn/xlb/story/detail/${id}`});
const detail=(id,version='20261209')=>({...row(id),title:`完整需求 ${id}`,version,versions:[version]});
const dom={url:PROJECT_URL,currentUserID:SCOPE.ownerId,candidateLinks:[row('7168740165')],groups:[]};
const snapshot='tab "我参与的" selected\n规划版本\n20261123 +2\n状态 不等于 结束';
const json=value=>({content:[{type:'text',text:'```json\n'+JSON.stringify(value)+'\n```'}]});

test('the user-selected view accepts planning-version and status filters and verifies canvas links against their details',()=>{
 const result=parseSelectedProjectSnapshot(snapshot,dom,[detail('7168740165')]);
 assert.equal(result.items[0].version,'20261209');
 assert.equal(result.items[0].source.selectionMode,'current_page');
 assert.equal(result.scope.selectionMode,'current_page');
 assert.deepEqual(result.completeVersions,[],'a filtered list cannot prove that absent work left the iteration');
 for(const changed of [{...dom,currentUserID:'someone-else'},{...dom,url:'https://example.test'},
  {...dom,candidateLinks:[{...row('7168740165'),url:'https://example.test'}]}]) {
  assert.throws(()=>parseSelectedProjectSnapshot(snapshot,changed,[detail('7168740165')]));
 }
 for(const changed of [{...detail('7168740165'),id:'7168006619'},
  {...detail('7168740165'),title:'被截断…'},{...detail('7168740165'),versions:['20260230']}]) {
  assert.throws(()=>parseSelectedProjectSnapshot(snapshot,dom,[changed]));
 }
 assert.throws(()=>parseSelectedProjectSnapshot(snapshot,{...dom,candidateLinks:[]},[]),/没有读到/);
});

test('multiple real iterations are preserved on one requirement so it displays in every linked iteration while sharing one conversation',()=>{
 const multiple={...detail('7168740165'),version:undefined,versions:['20261228','20261123']};
 const parsed=parseSelectedProjectSnapshot(snapshot,dom,[multiple]);
 assert.equal(parsed.items.length,1);
 assert.equal(parsed.items[0].version,'20261228');
 assert.deepEqual(parsed.items[0].versions,['20261123','20261228']);
 assert.deepEqual(parsed.scope.versions,['20261123','20261228']);
 assert.equal(matchesIteration(parsed.items[0],'20261123'),true);
 assert.equal(matchesIteration(parsed.items[0],'20261228'),true);
 const summary=listIterations(parsed.items);
 assert.deepEqual(summary.map(x=>x.version),['20261228','20261123']);
 assert.equal(summary[0].requirements,1);
 assert.equal(summary[1].requirements,1);

 // Retaining existing primary version & single threadId when already known
 const knownRes=parseSelectedProjectSnapshot(snapshot,dom,[multiple],new Date().toISOString(),[{id:'7168740165',version:'20261123'}]);
 assert.equal(knownRes.items[0].version,'20261123');
 assert.deepEqual(knownRes.items[0].versions,['20261123','20261228']);

 // A requirement with zero SOM iterations still reports clearly or skips when valid peers exist
 const missing={...detail('7168740165'),version:undefined,versions:[],rawIteration:'ERP-20261221'};
 assert.throws(()=>parseSelectedProjectSnapshot(snapshot,dom,[missing]),/#7168740165.*未识别到 SOM 规划迭代.*ERP-20261221/);
 const mixedDom={...dom,candidateLinks:[row('7195094458'),row('7195851293')]};
 const mixedResult=parseSelectedProjectSnapshot(snapshot,mixedDom,[
  {...detail('7195094458'),version:undefined,versions:[],rawIteration:'ERP-20261221'},
  detail('7195851293','20261221'),
 ]);
 assert.equal(mixedResult.items.length,1);
 assert.equal(mixedResult.items[0].id,'7195851293');
 assert.equal(mixedResult.skippedItems.length,1);
 assert.equal(mixedResult.skippedItems[0].id,'7195094458');
});

test('default Chrome refresh reads the current page without reloading, opening a list, or editing any filters',async()=>{
 const reader=new ChromeRequirementReader();const calls=[];
 reader.client={callTool:async({name,arguments:args})=>{
  calls.push({name,args});
  if(name==='list_pages')return {content:[{type:'text',text:`12: 研发需求 (${PROJECT_URL}) [selected]\n13: 用户原有详情 (${row('7168740165').url})`}]};
  if(name==='take_snapshot')return {content:[{type:'text',text:snapshot}]};
  if(name==='new_page')return {structuredContent:{pages:[{id:13,url:row('7168740165').url},{id:14,url:row('7168740165').url}]}};
  if(name==='evaluate_script')return json(args.function.includes('readProjectDetailDOM')?detail('7168740165'):dom);
  return {content:[]};
 }};
 const result=await reader.read(()=>{},{knownRequirements:[]});
 assert.equal(result.items.length,1);
 assert.equal(calls.filter(call=>call.name==='new_page').length,1,'only the matching detail is opened');
 assert.ok(calls.some(call=>call.name==='close_page'&&call.args.pageId===14));
 assert.equal(calls.some(call=>call.name==='close_page'&&call.args.pageId===13),false,'a matching pre-existing user tab is never closed');
 assert.ok(calls.every(call=>!['navigate_page','click','fill','press_key'].includes(call.name)));
 assert.ok(calls.filter(call=>call.name==='select_page').every(call=>call.args.bringToFront===false));
 assert.equal(calls.at(-1).args.pageId,12,'the existing user list is retained');
});

test('selected-page imports preserve completed history and never remove work hidden by status or participation filters',async()=>{
 const store=new Store(':memory:');
 const existing=parseSelectedProjectSnapshot(snapshot,dom,[detail('7168740165')]).items[0];
 existing.steps={qa:{status:'done',evidence:'用户确认结束'}};
 existing.category='completed';
 existing.threadId='01a162bf-ed89-7981-a776-b883e2721b85';
 existing.branches=[{name:'kept-branch'}];
 const outside={...existing,...row('7168006619'),source:{...existing.source,url:row('7168006619').url},title:'当前筛选隐藏的旧需求',threadId:undefined};
 store.import([existing,outside]);
 const prior=JSON.stringify(store.get(outside.id));
 const incoming=parseSelectedProjectSnapshot(snapshot,dom,[detail(existing.id,'20261123')]);
 const refresh=new RequirementRefresh(store,{read:async()=>incoming});
 try {
  refresh.start();await refresh.pending;
  assert.equal(refresh.state.status,'succeeded');
  assert.equal(refresh.state.lastResult.removed,0);
  assert.equal(store.get(existing.id).version,'20261123');
  assert.equal(store.get(existing.id).category,'completed');
  assert.deepEqual(store.get(existing.id).steps,existing.steps);
  assert.deepEqual(store.get(existing.id).branches,existing.branches);
  assert.equal(store.get(existing.id).threadId,existing.threadId);
  assert.equal(JSON.stringify(store.get(outside.id)),prior);
 } finally {store.close();}
});

test('colleague profile with empty ownerId imports refreshed requirements and schedules cleanly', async () => {
  const { execFileSync } = await import('node:child_process');
  const script = `
    import assert from 'node:assert/strict';
    import { Store } from './lib/store.mjs';
    import { SCOPE } from './lib/workflow.mjs';
    import { RequirementRefresh } from './lib/requirement-refresh.mjs';
    import { buildIterationSchedulePlan } from './lib/iteration-scheduler.mjs';

    assert.equal(SCOPE.ownerId, '');
    const store = new Store(':memory:');
    try {
      const recordedAt = new Date().toISOString();
      const refresh = new RequirementRefresh(store, {
        async read() {
          return {
            items: [{
              id: '7195851293',
              title: '同事的需求',
              version: '20261221',
              versions: ['20261221'],
              department: 'SOM',
              ownerId: '7599999999999999999',
              source: {
                url: 'https://project.feishu.cn/xlb/story/detail/7195851293',
                recordedAt,
                selectionMode: 'current_page',
                method: '按用户在 Chrome 手动选好的当前需求列表读取',
              },
            }],
            skippedItems: [],
            recordedAt,
            coverage: 'visible_list',
            completeVersions: [],
            scope: { versions: ['20261221'], ownerId: '7599999999999999999', department: 'SOM', selectionMode: 'current_page' },
            discovery: { status: 'user_selected', added: [], message: '' },
          };
        },
        async close() {},
      });
      await refresh.run();
      assert.equal(refresh.state.status, 'succeeded', JSON.stringify(refresh.state));
      assert.equal(store.list().length, 1);
      const plan = buildIterationSchedulePlan({ version: '20261221', items: store.list(), startDate: '2026-12-08', endDate: '2026-12-21' });
      assert.equal(plan.stories.length, 1);
    } finally {
      store.close();
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, WORKBENCH_PROFILE_PATH: '/nonexistent/profile.json', WORKBENCH_OWNER: 'wyb', WORKBENCH_OWNER_ID: '', WORKBENCH_DEPARTMENT: 'SOM' },
    stdio: 'pipe',
  });
});
