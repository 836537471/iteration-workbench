import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { RequirementRefresh } from '../lib/requirement-refresh.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';
import {
  CompositeRequirementReader,
  EfficiencyMcpClient,
  EfficiencyRequirementReader,
  addQingzhouCodeTaskViaMcp,
  deployQingzhouTestViaMcp,
  parseCodeTasksText,
  parseMcpResponseText,
  prepareQingzhouBranchViaMcp,
  queryQingzhouDeployStatusViaMcp,
  resolveCanonicalIterationDate,
  readEfficiencyPat,
  sanitizeSecretError,
  syncQingzhouContext,
  waitQingzhouWorkflowViaMcp,
} from '../lib/efficiency-mcp.mjs';

function makeMockFetch(toolHandlers = {}, { sse = false, requireSession = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    calls.push({ url, headers: init.headers, body });
    const sid = init.headers?.['Mcp-Session-Id'];
    const wrap = (payload) => {
      if (sse) {
        return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-123' },
        });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-123' },
      });
    };
    if (body.method === 'initialize') {
      return wrap({ jsonrpc: '2.0', id: body.id, result: { serverInfo: { name: 'efficiency-mcp', version: '0.1.0' } } });
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202, headers: { 'mcp-session-id': 'sess-123' } });
    }
    if (requireSession && sid !== 'sess-123') {
      return new Response('missing session', { status: 400 });
    }
    if (body.method === 'tools/list') {
      return wrap({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools: Object.keys(toolHandlers).map((name) => ({ name, description: name })) },
      });
    }
    if (body.method === 'tools/call') {
      const { name, arguments: args } = body.params;
      const handler = toolHandlers[name];
      if (!handler) {
        return wrap({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: `unknown tool ${name}` }] } });
      }
      const out = await handler(args || {});
      const text = typeof out === 'string' ? out : JSON.stringify(out);
      return wrap({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }] } });
    }
    return wrap({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
  };
  return { fetchImpl, calls };
}

test('readEfficiencyPat follows precedence and sanitizeSecretError redacts tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eff-pat-'));
  const patPath = join(dir, 'pat');
  const credPath = join(dir, 'credentials.json');
  await writeFile(patPath, 'pat_from_file_secret\n');
  await writeFile(credPath, JSON.stringify({ pat: 'pat_from_cred_secret' }));
  try {
    assert.equal(readEfficiencyPat({ pat: 'pat_direct', patPath, credentialsPath: credPath, env: { EFFICIENCY_MCP_PAT: 'pat_env' } }), 'pat_direct');
    assert.equal(readEfficiencyPat({ patPath, credentialsPath: credPath, env: { EFFICIENCY_MCP_PAT: 'pat_env' } }), 'pat_env');
    assert.equal(readEfficiencyPat({ patPath, credentialsPath: credPath, env: {} }), 'pat_from_file_secret');
    assert.equal(readEfficiencyPat({ patPath: join(dir, 'missing'), credentialsPath: credPath, env: {} }), 'pat_from_cred_secret');
    const redacted = sanitizeSecretError('Authorization: Bearer pat_from_file_secret failed with pat_from_file_secret', 'pat_from_file_secret');
    assert.ok(!redacted.includes('pat_from_file_secret'));
    assert.ok(redacted.includes('<REDACTED>'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('EfficiencyMcpClient handles SSE responses, session propagation, and parseCodeTasksText', async () => {
  const { fetchImpl } = makeMockFetch({
    query_code_tasks: () => [
      'Code Tasks — Page 1, showing 1 of 1 total',
      '',
      '--- Task 1 ---',
      '- TaskID: 6b2235d1d6c2a41f19b9f2de',
      '- WorkItemID: 7195094458',
      '- WorkItemTitle: 权限改造',
      '- Type: story',
      '- Application: som-mall',
      '- OwnerSide: BACKEND',
      '- BranchID: 18167',
      '- BranchName: feature-som-som-mall-R7195094458-1216',
      '- ServiceID: 6306',
      '- iterationBranches: [{"iterationBranchId":18168,"iterationBranchName":"iter-som-mall-6306-I20261228","iterationCode":"I20261228","currentEnvironment":"test","isArchived":false}]',
    ].join('\n'),
  }, { sse: true });

  const client = new EfficiencyMcpClient({ pat: 'secret_pat_123456', fetchImpl });
  const tools = await client.listTools();
  assert.equal(tools.length, 1);
  const res = await client.callTool('query_code_tasks', { work_item_id: '7195094458' });
  const parsed = parseCodeTasksText(res.text);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].taskId, '6b2235d1d6c2a41f19b9f2de');
  assert.equal(parsed[0].application, 'som-mall');
  assert.equal(parsed[0].branchId, '18167');
  assert.equal(parsed[0].iterationBranches[0].iterationBranchId, 18168);

  const sseParsed = parseMcpResponseText('data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":2}}\n', 'text/event-stream', 2);
  assert.equal(sseParsed.result.ok, 2);
});

test('EfficiencyRequirementReader syncs active iterations via MCP, caches iteration map, and imports into RequirementRefresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eff-refresh-'));
  const cachePath = join(dir, 'iter-map.json');
  const dbPath = join(dir, 'wb.sqlite');
  let detailCalls = 0;

  const { fetchImpl } = makeMockFetch({
    query_my_requirements: () => ({
      total: 4,
      page: 1,
      page_size: 100,
      items: [
        { work_item_id: '7195094458', title: '权限改造', plan_iteration_id: '["7199184998","7196659045"]', status: 'fOYu3kKoH' },
        { work_item_id: '7198880002', title: '跨年远期需求', plan_iteration_id: '["7182089664"]', status: 'started' },
        { work_item_id: '7199990001', title: '已关闭需求', plan_iteration_id: '["7196659045"]', status: 'closed' },
        { work_item_id: '7064824021', title: '历史老需求', plan_iteration_id: '[7068361623]', status: '5emr_z-Gl' },
      ],
    }),
    get_my_requirement_detail: ({ work_item_id }) => {
      detailCalls += 1;
      if (work_item_id === '7195094458') {
        return {
          id: '7195094458',
          title: '权限改造',
          participants: { backendOwner: SCOPE.owner === '本人' ? '蔡敏' : SCOPE.owner },
          milestone: { planIteration: '["SOM-20261225","SOM-20261228"]', planIterationId: '["7199184998","7196659045"]' },
          documents: { techDoc: 'https://gaor4awyz1u.feishu.cn/docx/DOC123' },
        };
      }
      if (work_item_id === '7198880002') {
        return {
          id: '7198880002',
          title: '跨年远期需求',
          participants: { backendOwner: `徐浩明,${SCOPE.owner === '本人' ? '蔡敏' : SCOPE.owner}` },
          milestone: { planIteration: '["SOM-20270111"]', planIterationId: '["7182089664"]' },
        };
      }
      return {
        id: '7064824021',
        title: '历史老需求',
        participants: { backendOwner: SCOPE.owner === '本人' ? '蔡敏' : SCOPE.owner },
        milestone: { planIteration: '["SOM-20260401"]', planIterationId: '[7068361623]' },
      };
    },
  });

  const store = new Store(dbPath);
  try {
    const client = new EfficiencyMcpClient({ pat: 'secret_pat_123456', fetchImpl });
    const reader = new EfficiencyRequirementReader({
      client,
      cachePath,
      now: () => Date.parse('2026-12-16T08:00:00Z'),
    });
    const refresh = new RequirementRefresh(store, reader);
    await refresh.run();
    assert.equal(refresh.state.status, 'succeeded', refresh.state.message);
    assert.equal(refresh.state.lastResult.added, 2);
    assert.deepEqual(refresh.state.lastResult.versions, ['20261225', '20261228', '20270111']);

    const saved = store.get('7195094458');
    assert.ok(saved);
    assert.equal(saved.version, '20261228');
    assert.deepEqual(saved.versions, ['20261225', '20261228']);
    assert.equal(saved.links?.[0]?.url, 'https://gaor4awyz1u.feishu.cn/docx/DOC123');
    assert.equal(store.get('7198880002')?.version, '20270111', 'all future iterations including cross-year 20270111 must be included');
    assert.equal(store.get('7199990001'), undefined, 'closed requirement must be skipped');
    assert.equal(store.get('7064824021'), undefined, 'old historical iteration must not be imported');
    assert.equal(detailCalls, 3);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('CompositeRequirementReader prefers Efficiency MCP when PAT is available and falls back to Chrome otherwise', async () => {
  const used = [];
  const compositeWithPat = new CompositeRequirementReader({
    efficiencyReader: { read: async () => { used.push('mcp'); return { ok: 'mcp' }; } },
    chromeReader: { read: async () => { used.push('chrome'); return { ok: 'chrome' }; } },
    canUseEfficiency: () => true,
  });
  assert.deepEqual(await compositeWithPat.read(), { ok: 'mcp' });

  const compositeWithoutPat = new CompositeRequirementReader({
    efficiencyReader: { read: async () => { used.push('mcp'); return { ok: 'mcp' }; } },
    chromeReader: { read: async () => { used.push('chrome'); return { ok: 'chrome' }; } },
    canUseEfficiency: () => false,
  });
  assert.deepEqual(await compositeWithoutPat.read(), { ok: 'chrome' });
  assert.deepEqual(used, ['mcp', 'chrome']);
});

test('MCP delivery helpers support sync, add-task, branch+bind preserving existing scope, deploy, and prod guard', async () => {
  const executed = [];
  let hasTask = false;
  let hasBranch = false;
  let iterEnv = 'test';

  const { fetchImpl } = makeMockFetch({
    get_my_requirement_detail: () => ({
      id: '7195094458',
      title: '权限改造',
      milestone: { planIteration: '["SOM-20261228"]' },
      documents: { techDoc: 'https://gaor4awyz1u.feishu.cn/docx/DOC123' },
      codeTasks: hasTask ? [{ id: 'task-1', application: 'som-mall', ownerSide: 'BACKEND', codeRepository: 'xlb_som_mall', codeRepositoryId: '99', applicationId: 6306 }] : [],
    }),
    query_code_tasks: () => {
      if (!hasTask) return 'No code tasks found. (total: 0)';
      return [
        '--- Task 1 ---',
        '- TaskID: task-1',
        '- WorkItemID: 7195094458',
        '- Application: som-mall',
        '- OwnerSide: BACKEND',
        `- BranchID: ${hasBranch ? '18167' : '0'}`,
        `- BranchName: ${hasBranch ? 'feature-som-som-mall-R7195094458-1216' : ''}`,
        '- ServiceID: 6306',
        `- iterationBranches: ${hasBranch ? JSON.stringify([{ iterationBranchId: 18168, iterationBranchName: 'iter-som-mall-6306-I20261228', iterationCode: 'I20261228', currentEnvironment: iterEnv, isArchived: false }]) : '[]'}`,
      ].join('\n');
    },
    query_app_services: () => ({ items: [{ id: 10, app_code: 'som-mall', namespace: 'som', applicationCiId: 6306 }] }),
    create_code_tasks: (args) => { executed.push(['create_code_tasks', args]); return { action_id: 'act_task_1', preview: 'ok' }; },
    query_workitem_repository_branches: () => ({ base_branch: 'prod', repository_id: '99' }),
    create_branch: (args) => { executed.push(['create_branch', args]); return { action_id: 'act_branch_1' }; },
    get_iteration_branch_create_context: () => ({ existingBranch: { id: 18168, name: 'iter-som-mall-6306-I20261228' }, repository_id: '99' }),
    get_iteration_branch_scope: () => ({ scope_token: 'tok_999', requirement_branch_ids: [18100], defect_branch_ids: [18101] }),
    update_iteration_branch_scope: (args) => { executed.push(['update_iteration_branch_scope', args]); return { action_id: 'act_scope_1' }; },
    merge_branch: (args) => { executed.push(['merge_branch', args]); return { action_id: 'act_merge_1' }; },
    query_workflow_status: () => ({ status: 'suspended', currentNode: 'release_test' }),
    resume_workflow: (args) => { executed.push(['resume_workflow', args]); return { action_id: 'act_resume_1' }; },
    query_deployment_status: () => ({ environment: 'test', imageTag: 'v1216-abc', ready: true }),
    get_e2e_context: () => ({ lanes: [{ lane: 'i20261228', ready_replicas: 1 }] }),
    confirm_action: ({ action_id }) => {
      executed.push(['confirm_action', action_id]);
      if (action_id === 'act_task_1') hasTask = true;
      if (action_id === 'act_branch_1') hasBranch = true;
      return { ok: true, action_id };
    },
  });

  const client = new EfficiencyMcpClient({ pat: 'secret_pat_123456', fetchImpl });

  // 1. add task
  const added = await addQingzhouCodeTaskViaMcp(client, { requirementId: '7195094458', service: 'som-mall（som）' });
  assert.equal(added.action, 'created');
  assert.equal(added.applicationCiId, 6306);

  // 2. idempotent add task reuse
  const reused = await addQingzhouCodeTaskViaMcp(client, { requirementId: '7195094458', service: 'som-mall' });
  assert.equal(reused.action, 'reused');

  // 3. create branch + bind existing iteration (preserves existing member 18100 & defect 18101)
  const br = await prepareQingzhouBranchViaMcp(client, {
    requirementId: '7195094458',
    service: 'som-mall',
    iterationDate: '20261228',
  });
  assert.equal(br.branchAction, 'created');
  assert.equal(br.branchId, '18167');
  assert.equal(br.iteration.action, 'bound_existing');
  const scopeCall = executed.find(([n]) => n === 'update_iteration_branch_scope')?.[1];
  assert.deepEqual(scopeCall.desired_requirement_branch_ids, [18100, 18167]);
  assert.deepEqual(scopeCall.desired_defect_branch_ids, [18101]);
  assert.equal(scopeCall.scope_token, 'tok_999');

  // 4. deploy merges + resumes release_test
  const dep = await deployQingzhouTestViaMcp(client, { requirementId: '7195094458', service: 'som-mall', mergeMessage: 'feat: test' });
  assert.equal(dep.steps.merge.action, 'merged');
  assert.equal(dep.steps.pipeline.action, 'resumed_test');

  // 5. deploy status with lanes
  const st = await queryQingzhouDeployStatusViaMcp(client, { requirementId: '7195094458', service: 'som-mall', includeLanes: true });
  assert.equal(st.serviceCount, 1);
  assert.equal(st.services[0].deployment.imageTag, 'v1216-abc');
  assert.equal(st.services[0].lanes.lanes[0].lane, 'i20261228');

  // 6. sync context persists deliveryContext into SQLite
  const dir = await mkdtemp(join(tmpdir(), 'eff-sync-'));
  const dbPath = join(dir, 'wb.sqlite');
  const store = new Store(dbPath);
  try {
    store.import([{
      id: '7195094458',
      title: '权限改造',
      version: '20261228',
      ownerId: SCOPE.ownerId,
      category: 'waiting',
      source: { url: 'https://project.feishu.cn/xlb/story/detail/7195094458', recordedAt: '2026-12-16T00:00:00Z' },
      steps: { sync: { status: 'done', evidence: 'ok' } },
    }]);
    const synced = await syncQingzhouContext(client, { requirementId: '7195094458', store, apply: true });
    assert.equal(synced.persisted, true);
    assert.equal(store.get('7195094458').deliveryContext.tasks[0].branchName, 'feature-som-som-mall-R7195094458-1216');

    // wb-cli routing test
    const cliStatus = await runWbCommand(['qingzhou-deploy-status', '7195094458', '--service', 'som-mall'], {
      rootDir: dir,
      dbPath,
      efficiencyClientFactory: () => client,
    });
    assert.equal(cliStatus.ok, true);
    assert.equal(cliStatus.result.serviceCount, 1);

    // Safety guard: refuse prod environment deploy
    iterEnv = 'prod';
    await assert.rejects(
      deployQingzhouTestViaMcp(client, { requirementId: '7195094458', service: 'som-mall' }),
      /安全拦截/,
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('deployQingzhouTestViaMcp supports --skip-dev and auto-bypasses failed dev workflow via trigger_app_service_pipeline', async () => {
  const calls = [];
  const { fetchImpl } = makeMockFetch({
    query_code_tasks: () => [
      '--- Task 1 ---',
      '- TaskID: 55001',
      '- WorkItemID: 7201712139',
      '- Application: erp-mall',
      '- OwnerSide: BACKEND',
      '- BranchID: 18380',
      '- BranchName: feature-erp-erp-mall-R7201712139-1216',
      '- ServiceID: 2312',
      `- iterationBranches: ${JSON.stringify([{ iterationBranchId: 17845, iterationBranchName: 'iter-erp-mall-2312-I20270111', iterationCode: 'I20270111', currentEnvironment: 'dev', isArchived: false }])}`,
    ].join('\n'),
    query_workflow_status: () => ({
      branch: { branch_id: 17845, current_environment: 'dev', node_status: 'failed' },
      workflow: { environment: 'dev', phase: 'Failed' },
    }),
    query_app_services: (args) => {
      calls.push(['query_app_services', args]);
      return { items: [{ service: { id: 127, appCode: 'erp-mall', name: 'erp-mall', lifecycle: 'active' } }] };
    },
    trigger_app_service_pipeline: (args) => {
      calls.push(['trigger_app_service_pipeline', args]);
      return { text: 'Pending action created.\nAction ID: act_skip_dev_test_1' };
    },
    confirm_action: ({ action_id }) => {
      calls.push(['confirm_action', action_id]);
      return { ok: true, action_id };
    },
  });
  const client = new EfficiencyMcpClient({ pat: 'secret_pat_123456', fetchImpl });

  // 1) Auto-skip when dev workflow is Failed
  const autoRes = await deployQingzhouTestViaMcp(client, {
    requirementId: '7201712139',
    service: 'erp-mall',
    skipMerge: true,
  });
  assert.equal(autoRes.steps.pipeline.action, 'triggered_test_skip_dev');
  assert.equal(autoRes.steps.pipeline.reason, 'dev_workflow_failed_auto_skip');
  assert.equal(autoRes.steps.pipeline.serviceId, '127');
  assert.equal(autoRes.steps.pipeline.branchId, '17845');
  assert.deepEqual(calls.find(([n]) => n === 'trigger_app_service_pipeline')?.[1], {
    service_id: '127',
    branch_id: '17845',
    environment: 'test',
  });

  // 2) Explicit --skip-dev dry-run returns actionId without confirming
  const dryRes = await deployQingzhouTestViaMcp(client, {
    requirementId: '7201712139',
    service: 'erp-mall',
    skipMerge: true,
    skipDev: true,
    dryRun: true,
  });
  assert.equal(dryRes.steps.pipeline.action, 'dry_run_trigger_test_skip_dev');
  assert.equal(dryRes.steps.pipeline.reason, 'explicit_skip_dev');
  assert.equal(dryRes.steps.pipeline.actionId, 'act_skip_dev_test_1');
});

test('waitQingzhouWorkflowViaMcp polls locally with zero LLM loops until succeeded', async () => {
  let poll = 0;
  const { fetchImpl } = makeMockFetch({
    query_workflow_status: () => {
      poll += 1;
      if (poll < 3) return { phase: 'Running', status: 'in_progress' };
      return { phase: 'Succeeded', status: 'succeeded' };
    },
    query_deployment_status: () => ({ pods: [{ name: 'erp-mall-test-1', ready: true }] }),
  });
  const client = new EfficiencyMcpClient({ pat: 'secret_pat_123456', fetchImpl });
  const waited = await waitQingzhouWorkflowViaMcp(client, {
    branchId: 17845,
    environment: 'test',
    timeoutSec: 60,
    intervalSec: 1,
    sleepFn: async () => {},
  });
  assert.equal(waited.ready, true);
  assert.equal(waited.finalStatus, 'succeeded');
  assert.equal(waited.pollCount, 3);
  assert.ok(waited.deployment);
});

test('resolveCanonicalIterationDate and prepareQingzhouBranchViaMcp auto-correct 0112 offset back to planVersion 0111 and support autoAddTask', async () => {
  // 1) Pure unit check: SOM-20270111 vs release_date 2027-01-12 -> forced back to 2027-01-11
  const corr = resolveCanonicalIterationDate('2027-01-12', 'SOM-20270111');
  assert.equal(corr.date, '2027-01-11');
  assert.equal(corr.correctedFrom, '2027-01-12');
  const explicitOverride = resolveCanonicalIterationDate('2027-01-12', 'SOM-20270111', { allowDateMismatch: true });
  assert.equal(explicitOverride.date, '2027-01-12');
  assert.equal(explicitOverride.correctedFrom, null);

  // 2) Full MCP flow with autoAddTask=true & off-by-1 iterationDate
  let hasTask = false;
  let hasBranch = false;
  const seenDates = [];
  const { fetchImpl } = makeMockFetch({
    query_code_tasks: () => {
      if (!hasTask) return '';
      return [
        '--- Task 1 ---',
        '- TaskID: 99001',
        '- WorkItemID: 7209706644',
        '- Application: som-mall',
        '- OwnerSide: BACKEND',
        hasBranch ? '- BranchID: 31001' : '',
        hasBranch ? '- BranchName: feature-som-som-mall-R7209706644-1218' : '',
      ].filter(Boolean).join('\n');
    },
    query_app_services: () => ({ items: [{ service: { id: 101, applicationCiId: 8801, appCode: 'som-mall', name: 'som-mall', namespace: 'som', lifecycle: 'active' } }] }),
    search_application: () => ({ items: [{ applicationCiId: 8801, name: 'som-mall', namespace: 'som' }] }),
    create_code_tasks: () => ({ action_id: 'act_add_99001' }),
    query_workitem_repository_branches: () => ({ branches: [] }),
    create_branch: () => ({ action_id: 'act_br_31001' }),
    get_iteration_branch_create_context: (args) => {
      seenDates.push(['context', args.expected_release_date]);
      return { repository_id: 'repo_8801' };
    },
    create_iteration_branch: (args) => {
      seenDates.push(['create', args.expected_release_date]);
      return { action_id: 'act_iter_20270111' };
    },
    confirm_action: ({ action_id }) => {
      if (action_id === 'act_add_99001') hasTask = true;
      if (action_id === 'act_br_31001') hasBranch = true;
      return { ok: true, action_id };
    },
  });
  const client = new EfficiencyMcpClient({ pat: 'secret_pat_123456', fetchImpl });
  const res = await prepareQingzhouBranchViaMcp(client, {
    requirementId: '7209706644',
    service: 'som-mall',
    ownerSide: 'BACKEND',
    iterationDate: '2027-01-12',
    planVersion: '20270111',
    autoAddTask: true,
    bindIteration: true,
  });
  assert.equal(res.taskAction, 'created');
  assert.equal(res.branchAction, 'created');
  assert.equal(res.expectedReleaseDate, '2027-01-11');
  assert.equal(res.dateCorrectedFrom, '2027-01-12');
  assert.deepEqual(seenDates, [['context', '2027-01-11'], ['create', '2027-01-11']]);
});
