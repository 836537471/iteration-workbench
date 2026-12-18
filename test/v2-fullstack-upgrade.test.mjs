import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { buildDefaultDagState, detectSurfacesFromItem, inferSurfacesFromAnalysisText } from '../lib/dag-workflow.mjs';
import { buildNodeWorkerPrompt } from '../lib/worker-pool.mjs';
import { createV2Router } from '../lib/v2-api.mjs';
import { extractMetadataFromEfficiencyDetail } from '../lib/efficiency-mcp.mjs';
import { autoDiscoverQoderDesktopSessions, buildQoderDeepLinkChatUrl, extractExplicitBindReqId, resolveBackendWorkspaceForItem, resolveQoderAppDbPath } from '../lib/qoder-desktop.mjs';

function makeRequirement(overrides = {}) {
  return {
    id: '7390001001',
    title: '门店补货规则支持 PC 配置与接口联调',
    version: '20270111',
    department: SCOPE.department || 'SOM',
    ownerId: SCOPE.ownerId || 'u-test',
    category: 'active',
    statusLabel: '开发中',
    source: {
      method: 'efficiency_mcp',
      url: 'https://project.feishu.cn/xlb/story/detail/7390001001',
      recordedAt: '2026-12-16T10:00:00.000Z',
    },
    iterationMembership: {
      status: 'active',
      version: '20270111',
      checkedAt: '2026-12-16T10:00:00.000Z',
    },
    steps: {
      sync: { status: 'done', evidence: '已同步' },
      confirm: { status: 'done', evidence: '已确认' },
      documents: { status: 'done', evidence: '已写方案' },
      designFormat: { status: 'done', evidence: '已规范' },
      branch: { status: 'done', evidence: '已建分支' },
      implement: { status: 'done', evidence: '已完成 Java 开发' },
    },
    ...overrides,
  };
}

function createFakeEfficiencyClient() {
  return {
    async callTool(name) {
      if (name === 'get_my_requirement_detail') {
        return {
          json: {
            title: '门店补货规则支持 PC 配置与接口联调',
            milestone: { planIteration: '["SOM-20270111"]' },
            documents: { techDoc: 'https://gaor4awyz1u.feishu.cn/docx/mock' },
            codeTasks: [
              { id: '101', application: 'som-mall', ownerSide: 'BACKEND', codeRepository: 'som-mall', applicationId: 501 },
              { id: '102', application: 'som-web', ownerSide: 'PC', codeRepository: 'xlb_som_web', applicationId: 502 },
            ],
          },
          text: '',
        };
      }
      if (name === 'query_code_tasks') {
        return {
          json: null,
          text: [
            '--- Task 1 ---',
            '- TaskID: 101',
            '- WorkItemID: 7390001001',
            '- Application: som-mall',
            '- OwnerSide: BACKEND',
            '- BranchID: 201',
            '- BranchName: feature-som-som-mall-R7390001001',
            '- iterationBranches: [{"iterationBranchId":301,"iterationBranchName":"iter-20270111","iterationCode":"SOM-20270111","currentEnvironment":"test","isArchived":false}]',
            '--- Task 2 ---',
            '- TaskID: 102',
            '- WorkItemID: 7390001001',
            '- Application: som-web',
            '- OwnerSide: PC',
            '- BranchID: 202',
            '- BranchName: feature-som-som-web-R7390001001',
            '- iterationBranches: [{"iterationBranchId":302,"iterationBranchName":"iter-20270111","iterationCode":"SOM-20270111","currentEnvironment":"test","isArchived":false}]',
          ].join('\n'),
        };
      }
      return { json: {}, text: '' };
    },
  };
}

async function startTestServer(v2Router) {
  const server = http.createServer(async (req, res) => {
    const host = req.headers.host || '127.0.0.1';
    const url = new URL(req.url, `http://${host}`);
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    const handled = await v2Router.handle(req, res, url, host, send);
    if (!handled) send(404, { ok: false, error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const reqJson = async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Origin: baseUrl,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  return { server, baseUrl, reqJson };
}

test('full-stack 17-node DAG enforces Feishu design doc gate, removes local integ, and models test debug loop', () => {
  const item = makeRequirement();
  const dag = buildDefaultDagState(item, {});

  assert.equal(dag.deliveryMode, 'fullstack');
  assert.equal(dag.nodes.n1_sync_base.status, 'done');
  assert.equal(dag.nodes.n2a_prd_review.status, 'done');
  assert.equal(dag.nodes.n2b_prd_confirm.status, 'done');
  assert.equal(dag.nodes.n3a_design_contract.status, 'done');
  assert.equal(dag.nodes.n3b_design_doc.status, 'done');
  assert.equal(dag.nodes.n4b_branch_wt.status, 'done');
  assert.equal(dag.nodes.n5a_dev_java.status, 'done');
  assert.equal(dag.nodes.n5b_dev_pc.status, 'pending');
  assert.equal(dag.nodes.n5d_local_integ, undefined);
  // 下游开发准备节点必须依赖飞书设计文档生成节点 n3b_design_doc，且 n3b 依赖可跳过的方案逐项讲解节点 n3a2_design_walkthrough
  assert.deepEqual(dag.nodes.n3b_design_doc.dependsOn, ['n3a2_design_walkthrough']);
  assert.equal(dag.nodes.n3a2_design_walkthrough.skippable, true);
  assert.deepEqual(dag.nodes.n4a_test_cases.dependsOn, ['n3b_design_doc']);
  assert.deepEqual(dag.nodes.n4b_branch_wt.dependsOn, ['n3b_design_doc']);
  // 方案逐项讲解节点未完成且未跳过时，n3b_design_doc 未就绪；跳过后立即解锁
  const freshItem = makeRequirement({ steps: { sync: { status: 'done' }, confirm: { status: 'done' }, documents: { status: 'done' } } });
  const beforeSkip = buildDefaultDagState(freshItem, {});
  assert.equal(beforeSkip.nodes.n3a2_design_walkthrough.status, 'pending');
  assert.equal(beforeSkip.nodes.n3b_design_doc.ready, false);
  const afterSkip = buildDefaultDagState(freshItem, { n3a2_design_walkthrough: { status: 'skipped', evidence: '研发跳过讲解' } });
  assert.equal(afterSkip.nodes.n3b_design_doc.ready, true);
  // 全栈模式下 PC 前端未完成前，联合审查不应就绪
  assert.equal(dag.nodes.n6_code_review.ready, false);

  // PC 前端完成后，无需本地启动项目联调，联合审查直接解锁
  const dagAfterPc = buildDefaultDagState(item, {
    n5b_dev_pc: { status: 'done', evidence: 'PC 完成' },
  });
  assert.equal(dagAfterPc.nodes.n6_code_review.ready, true);

  // 发测后进入测试环境自测调试与修复循环 n7c_test_debug_loop（旧键 n7c_curl_verify 向下兼容）
  const dagAfterDeploy = buildDefaultDagState(item, {
    n5b_dev_pc: { status: 'done' },
    n6_code_review: { status: 'done' },
    n7a_deploy_be: { status: 'done' },
    n7b_deploy_fe: { status: 'done' },
  });
  assert.equal(dagAfterDeploy.nodes.n7c_test_debug_loop.ready, true);
  assert.equal(dagAfterDeploy.nodes.n7d_smoke_cases.ready, false);

  // 纯后端模式下 PC/APP 自动 skipped，Java 完成后联合审查立即就绪
  const backendDag = buildDefaultDagState({ ...item, deliveryMode: 'backend' }, {});
  assert.equal(backendDag.nodes.n5b_dev_pc.status, 'skipped');
  assert.equal(backendDag.nodes.n7b_deploy_fe.status, 'skipped');
  assert.equal(backendDag.nodes.n6_code_review.ready, true);
});

test('detectSurfacesFromItem prioritizes prd_analysis, manual override, and efficiency_mcp deliveryContext', () => {
  const fromQz = detectSurfacesFromItem({
    title: '【技术需求】后台归档',
    deliveryContext: {
      tasks: [
        { application: 'som-mall', ownerSide: 'BACKEND' },
        { application: 'som-web', ownerSide: 'PC' },
      ],
    },
  });
  assert.deepEqual(fromQz, { java: true, pc: true, rn: false, app: false, source: 'efficiency_mcp' });

  const manual = detectSurfacesFromItem({
    title: '普通需求',
    detectedSurfaces: { java: false, pc: true, app: true, source: 'manual' },
  });
  assert.deepEqual(manual, { java: false, pc: true, rn: true, app: true, source: 'manual' });

  const analyzed = inferSurfacesFromAnalysisText('新增 som-mall 接口并在掌柜 APP 展示审批弹窗，PC 端列表新增筛选项');
  assert.equal(analyzed.java, true);
  assert.equal(analyzed.pc, true);
  assert.equal(analyzed.app, true);
  assert.equal(analyzed.source, 'prd_analysis');

  const meta = extractMetadataFromEfficiencyDetail(
    {
      priority: 'P1',
      documents: { productDoc: 'https://gaor4awyz1u.feishu.cn/wiki/prd123' },
      participants: { productManager: '马正安', qaOwner: '叶璠' },
    },
    {
      fields: [{ field_key: 'field_29543d', field_value: 'https://gaor4awyz1u.feishu.cn/minutes/obcn123' }],
    },
  );
  assert.equal(meta.productDoc, 'https://gaor4awyz1u.feishu.cn/wiki/prd123');
  assert.equal(meta.productManager, '马正安');
  assert.equal(meta.qaOwner, '叶璠');
  assert.equal(meta.minutesUrl, 'https://gaor4awyz1u.feishu.cn/minutes/obcn123');
  assert.equal(meta.priority, 'P1');

  const deepLink = buildQoderDeepLinkChatUrl('执行 PRD 预审', { mode: 'agent', isNewChat: true });
  assert.match(deepLink, /^qoder:\/\/aicoding\.aicoding-deeplink\/chat\?/);
  assert.match(deepLink, /mode=agent/);
  assert.match(deepLink, /isNewChat=true/);
  assert.equal(resolveQoderAppDbPath({ platform: 'win32', home: '/nonexistent-win', env: { APPDATA: '/nonexistent-win' } }), null);

  const mockWs = [
    { workspaceId: 'w1', name: 'erp-mall', rootPaths: ['/Users/caimin/workspace/erp-mall'] },
    { workspaceId: 'w2', name: 'bi_adapter', rootPaths: ['/Users/caimin/workspace/bi_adapter'] },
  ];
  assert.equal(
    resolveBackendWorkspaceForItem({ title: '测试', repos: ['xlb_som_web', 'erp-mall'] }, { workspaces: mockWs })?.name,
    'erp-mall',
  );
  assert.equal(
    resolveBackendWorkspaceForItem({ title: '测试', repos: ['bi-adapter'] }, { workspaces: mockWs })?.name,
    'bi_adapter',
  );
  assert.equal(
    resolveBackendWorkspaceForItem({ title: '测试', repos: ['unknown-svc'] }, { workspaces: mockWs }),
    null,
  );

  // Explicit binding phrase in any Qoder session rebinds by immutable session UUID regardless of session title
  const bindStore = new Store(':memory:');
  bindStore.import([makeRequirement()]);
  const sid1 = '11111111-1111-4111-8111-111111111111';
  const sid2 = '22222222-2222-4222-8222-222222222222';
  bindStore.rebindRequirementThread('7390001001', { threadId: sid1, threadClient: 'qoder', threadSurface: 'desktop', threadTitle: '旧标题' });
  const activeMap = new Map([['7390001001', bindStore.get('7390001001')]]);
  assert.equal(extractExplicitBindReqId('绑定工作台 #7390001001（无需回复）', activeMap), '7390001001');
  assert.equal(extractExplicitBindReqId('[WB-BIND:#7390001001]', activeMap), '7390001001');
  const discovered = autoDiscoverQoderDesktopSessions(bindStore, {
    force: true,
    sessions: [{ sessionId: sid2, title: '随便改过的新标题', updatedAt: 2000 }],
    userMessages: [{ sessionId: sid2, sequence: 3, text: '绑定工作台 #7390001001（无需回复）', messageAt: 2000, sessionTitle: '随便改过的新标题', sessionUpdatedAt: 2000 }],
  });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].by, 'explicit_bind_message');
  assert.equal(bindStore.get('7390001001').threadId, sid2);
  bindStore.close();
});

test('buildNodeWorkerPrompt includes shared API contract, JPA dirty-check rule, APP naming and pass-no-issues option', () => {
  const item = makeRequirement({
    deliveryContext: {
      tasks: [
        { application: 'som-mall', ownerSide: 'BACKEND', branchName: 'feature-som-mall' },
        { application: 'som-web', ownerSide: 'PC', branchName: 'feature-som-web' },
      ],
    },
  });
  const opts = { workspaceRoot: '/tmp/ws', wbCliCommand: 'wb', track: 'fast', deliveryMode: 'fullstack' };

  const pPrd = buildNodeWorkerPrompt(item, 'n2a_prd_review', opts);
  assert.match(pPrd, /wb prd-pass/);
  assert.match(pPrd, /wb surfaces/);

  const pDesign = buildNodeWorkerPrompt(item, 'n3_design', opts);
  assert.match(pDesign, /全栈共享 API 契约/);
  assert.match(pDesign, /som-mall\(BACKEND \/ feature-som-mall\)/);

  const pWalk = buildNodeWorkerPrompt(item, 'n3a2_design_walkthrough', opts);
  assert.match(pWalk, /只讲本次新增或修改到的逻辑/);
  assert.match(pWalk, /一次只讲 1 个小节/);
  assert.match(pWalk, /wb dag 7390001001 n3a2_design_walkthrough --status done/);
  assert.match(pWalk, /--status skipped/);

  const pDesignDoc = buildNodeWorkerPrompt(item, 'n3b_design_doc', opts);
  assert.match(pDesignDoc, /xlb-design-doc/);
  assert.match(pDesignDoc, /wb dag 7390001001 n3b_design_doc --status done/);

  const pPc = buildNodeWorkerPrompt(item, 'n5b_dev_pc', opts);
  assert.match(pPc, /严禁启动本地 dev server/);
  assert.match(pPc, /wb dag 7390001001 n5b_dev_pc --status done/);

  const pReview = buildNodeWorkerPrompt(item, 'n6_code_review', opts);
  assert.match(pReview, /JPA `@Entity` 脏检查 CRITICAL/);
  assert.match(pReview, /PC\/APP/);
  assert.match(pReview, /wb dag 7390001001 n6_code_review --status done/);

  const pDeploy = buildNodeWorkerPrompt(item, 'n7a_deploy_be', opts);
  assert.match(pDeploy, /qingzhou-deploy/);
  assert.match(pDeploy, /wb dag 7390001001 n7a_deploy_be --status done/);

  const pDebugLoop = buildNodeWorkerPrompt(item, 'n7c_test_debug_loop', opts);
  assert.match(pDebugLoop, /重发 test/);
  assert.match(pDebugLoop, /verify-curl --url \.\.\. --use-test-token/);
  assert.match(pDebugLoop, /wb dag 7390001001 n7c_test_debug_loop --status done/);
});

test('V2.4 API supports full-stack sync fallback, manual surfaces, prompt preview, test env, Qingzhou sync and release summary', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v2-fullstack-'));
  const store = new Store(':memory:');
  store.import([makeRequirement()]);

  const whistleCalls = [];
  const fakeWhistle = {
    async applyRule(baggage) { whistleCalls.push({ op: 'apply', baggage }); },
    async disableRule(baggage) { whistleCalls.push({ op: 'disable', baggage }); },
  };
  const fakeRefresh = {
    state: { status: 'idle', lastResult: null },
    async run() {
      this.state = {
        status: 'idle',
        lastResult: { read: 1, added: 0, updated: 1, versions: ['20270111'], selectionMode: 'efficiency_mcp' },
      };
    },
  };

  const v2Router = createV2Router({
    store,
    rootDir: tmpDir,
    requirementRefresh: fakeRefresh,
    testTokenPath: join(tmpDir, 'test-token.json'),
    qingzhouLanePath: join(tmpDir, 'qingzhou-lane.json'),
    qingzhouLaneWhistle: fakeWhistle,
    efficiencyClientFactory: createFakeEfficiencyClient,
    meegleSyncFn: async () => { throw new Error('meegle 未登录'); },
    meegleFetchFn: async () => { throw new Error('meegle 未安装'); },
  });

  const { server, reqJson } = await startTestServer(v2Router);
  try {
    // 1. /api/v2/sync fails over from Meegle to Qingzhou MCP refresher
    const syncRes = await reqJson('/api/v2/sync', { method: 'POST', body: {} });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.data.result.source, 'efficiency_mcp');
    assert.equal(syncRes.data.result.count, 1);

    // 2. Test token & Qingzhou test lane endpoints
    const tokRes = await reqJson('/api/v2/test-token', { method: 'POST', body: { token: 'secret-token-9876' } });
    assert.equal(tokRes.status, 200);
    assert.equal(tokRes.data.result.testToken.configured, true);
    assert.equal(tokRes.data.result.testToken.last4, '9876');

    const laneRes = await reqJson('/api/v2/qingzhou-lane', { method: 'POST', body: { input: 'i20270111', enabled: true } });
    assert.equal(laneRes.status, 200);
    assert.equal(laneRes.data.result.qingzhouLane.enabled, true);
    assert.equal(laneRes.data.result.qingzhouLane.iteration, 'i20270111');
    assert.equal(whistleCalls[0].op, 'apply');

    // 3. Qingzhou MCP sync persists BACKEND + PC tasks and detects surfaces
    const qzSync = await reqJson('/api/v2/requirements/7390001001/qingzhou/sync', { method: 'POST', body: {} });
    assert.equal(qzSync.status, 200);
    assert.equal(qzSync.data.result.backendTaskCount, 1);
    assert.equal(qzSync.data.result.frontendTaskCount, 1);
    assert.deepEqual(qzSync.data.result.detectedSurfaces, { java: true, pc: true, rn: false, app: false, source: 'efficiency_mcp' });

    // 4. Manual surface toggle overrides auto-detection
    const surfRes = await reqJson('/api/v2/requirements/7390001001/detect-surfaces', {
      method: 'POST',
      body: { surfaces: { java: true, pc: true, app: true } },
    });
    assert.equal(surfRes.status, 200);
    assert.deepEqual(surfRes.data.result.detectedSurfaces, { java: true, pc: true, rn: true, app: true, source: 'manual' });

    // 5. Real prompt preview endpoint & Antigravity interactive dispatch
    const promptRes = await reqJson('/api/v2/requirements/7390001001/prompt?nodeKey=n3_design');
    assert.equal(promptRes.status, 200);
    assert.match(promptRes.data.result.prompt, /全栈共享 API 契约/);

    const dispRes = await reqJson('/api/v2/requirements/7390001001/dispatch', {
      method: 'POST',
      body: { nodeKeys: ['n5b_dev_pc'], client: 'antigravity' },
    });
    assert.equal(dispRes.status, 200);
    assert.equal(dispRes.data.result.sessions[0].client, 'antigravity');
    assert.equal(dispRes.data.result.sessions[0].status, 'waiting_human');

    // 6. Release summary endpoint
    const relRes = await reqJson('/api/v2/release/summary?version=20270111');
    assert.equal(relRes.status, 200);
    assert.equal(relRes.data.result.items.length, 1);

    // 7. Automation config persists in SQLite settings
    await reqJson('/api/v2/automation/config', { method: 'POST', body: { nutPollEnabled: true, dailyReportEnabled: false } });
    const v2RouterReloaded = createV2Router({
      store,
      rootDir: tmpDir,
      testTokenPath: join(tmpDir, 'test-token.json'),
      qingzhouLanePath: join(tmpDir, 'qingzhou-lane.json'),
    });
    const snap = v2RouterReloaded.buildV2Snapshot();
    assert.equal(snap.automation.nutPollEnabled, true);
    assert.equal(snap.automation.dailyReportEnabled, false);
    assert.equal(snap.testToken.configured, true);
    assert.equal(snap.qingzhouLane.enabled, true);

    // 8. One-click auto_continue detects current step and sends directly into bound Codex thread
    const sentToCodex = [];
    store.import([makeRequirement({
      id: '7390001002',
      title: '测试一键续推直发原会话',
      threadId: '11111111-2222-3333-4444-555555555555',
      threadClient: 'codex',
      source: {
        method: 'efficiency_mcp',
        url: 'https://project.feishu.cn/xlb/story/detail/7390001002',
        recordedAt: '2026-12-16T10:00:00.000Z',
      },
      steps: { sync: { status: 'done', evidence: 'ok' } },
    })]);
    const v2WithBridge = createV2Router({
      store,
      rootDir: tmpDir,
      bridge: {
        async send(threadId, prompt) { sentToCodex.push({ threadId, prompt }); return { threadId, status: 'ok' }; },
      },
      testTokenPath: join(tmpDir, 'test-token.json'),
      qingzhouLanePath: join(tmpDir, 'qingzhou-lane.json'),
    });
    const srv2 = await startTestServer(v2WithBridge);
    try {
      const batchRes = await srv2.reqJson('/api/v2/batch/dispatch', {
        method: 'POST',
        body: { requirementIds: ['7390001002'], action: 'auto_continue' },
      });
      assert.equal(batchRes.status, 200);
      assert.equal(batchRes.data.result.count, 1);
      assert.equal(batchRes.data.result.dispatched[0].via, 'codex_thread');
      assert.deepEqual(batchRes.data.result.dispatched[0].nodeKeys, ['n2a_prd_review']);
      assert.equal(sentToCodex.length, 1);
      assert.equal(sentToCodex[0].threadId, '11111111-2222-3333-4444-555555555555');
      assert.match(sentToCodex[0].prompt, /store-ops-prd-review/);

      // 9. copy_prompt mode returns exact prompts without launching external processes, and manual Qoder desktop chat auto-binds back
      store.import([makeRequirement({
        id: '7390001003',
        title: '手工粘贴提示词自动关联测试',
        source: {
          method: 'efficiency_mcp',
          url: 'https://project.feishu.cn/xlb/story/detail/7390001003',
          recordedAt: '2026-12-16T10:00:00.000Z',
        },
        steps: { sync: { status: 'done', evidence: 'ok' } },
      })]);
      const copyRes = await srv2.reqJson('/api/v2/batch/dispatch', {
        method: 'POST',
        body: { requirementIds: ['7390001003'], action: 'auto_continue', executor: 'copy_prompt' },
      });
      assert.equal(copyRes.status, 200);
      assert.equal(copyRes.data.result.prompts.length, 1);
      assert.match(copyRes.data.result.prompts[0].prompt, /^手工粘贴提示词自动关联测试（#7390001003/);

      const discovered = autoDiscoverQoderDesktopSessions(store, {
        force: true,
        sessions: [
          { sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', title: '手工粘贴提示词自动关联测试（#7390001003 · SOM-20270111）' },
        ],
      });
      assert.equal(discovered.length, 1);
      assert.equal(store.get('7390001003').threadId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
      assert.equal(store.get('7390001003').threadSurface, 'desktop');
    } finally {
      await new Promise((resolve) => srv2.server.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
