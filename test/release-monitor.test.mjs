import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import {
  buildIterationMonitorRules,
  collectIterationMonitorContext,
  getReleaseMonitor,
  normalizeServiceName,
  parseJavaMethods,
  setupIterationReleaseMonitor,
  toggleIterationReleaseMonitor,
} from '../lib/release-monitor.mjs';
import { buildReleaseSummary } from '../lib/release-ops.mjs';
import { createMenuBridge } from '../lib/menubar-bridge.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';

const done = { status: 'done', evidence: '核对完成', completedAt: '2026-12-06T10:00:00Z' };

function makeReq(id, overrides = {}) {
  return {
    id,
    title: `测试需求 ${id}`,
    version: '20261209',
    ownerId: SCOPE.ownerId,
    category: 'testing',
    threadId: randomUUID(),
    threadClient: 'antigravity',
    source: { url: `https://project.feishu.cn/xlb/story/detail/${id}`, recordedAt: '2026-12-01T00:00:00Z' },
    repos: ['erp-distribute-som'],
    branches: [],
    steps: {
      sync: done,
      confirm: done,
      documents: done,
      designFormat: done,
      branch: done,
      implement: done,
      review: done,
      deploy: done,
      curl: done,
      ready: done,
      cases: done,
      qa: done,
    },
    ...overrides,
  };
}

function createFakeSomRadar(initialRules = {}) {
  const state = {
    bots: [
      { botId: '', name: '系统默认机器人（som-radar）', appId: 'cli_default', hasSecret: true, isDefault: true },
      { botId: 'som-diagnosis-bot', name: 'som 数据诊断助手', appId: 'cli_diag', hasSecret: true, isDefault: false },
    ],
    sources: { prod: 'prod', 'prod-136': 'prod', test: 'test' },
    rules: { ...initialRules },
    putCalls: [],
  };

  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const path = new URL(url).pathname;
    if (method === 'GET' && path === '/api/log-monitors/status') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ enabled: true, storageAvailable: true, mcpConfigured: true, feishuEnabled: true }) };
    }
    if (method === 'GET' && path === '/api/log-monitors/bots') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ bots: state.bots }) };
    }
    if (method === 'GET' && path === '/api/log-monitors') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ sources: state.sources, rules: state.rules }) };
    }
    const putMatch = path.match(/^\/api\/log-monitors\/([^/]+)$/);
    if (method === 'PUT' && putMatch) {
      const id = decodeURIComponent(putMatch[1]);
      const payload = JSON.parse(init.body);
      state.putCalls.push({ id, payload });
      const prev = state.rules[id];
      const nextVersion = prev ? prev.version + 1 : 1;
      state.rules[id] = { version: nextVersion, rule: payload.rule, status: {}, builtIn: false };
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: nextVersion, rule: payload.rule }) };
    }
    if (method === 'DELETE' && putMatch) {
      const id = decodeURIComponent(putMatch[1]);
      delete state.rules[id];
      state.deletedIds = [...(state.deletedIds || []), id];
      return { ok: true, status: 200, text: async () => JSON.stringify({ deleted: id }) };
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: `not found: ${method} ${path}` }) };
  };

  return { state, fetchImpl };
}

function sendIpc(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath, () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    let data = '';
    client.on('data', (chunk) => { data += chunk.toString('utf8'); });
    client.on('end', () => resolve(JSON.parse(data)));
    client.on('error', reject);
  });
}

test('parseJavaMethods extracts exact Spring mapping endpoints with class prefix and method line ranges', () => {
  const src = [
    '@RestController',
    '@RequestMapping("/server")',
    'public class ServerController {',
    '    @PostMapping(value = "/erp/delivery/return/rate/find")',
    '    public Resp findRate() {',
    '        return ok();',
    '    }',
    '    @PostMapping("hxl.erp.delivery.returnorder.report")',
    '    public Resp report() {',
    '        return ok();',
    '    }',
    '}',
  ].join('\n');
  const parsed = parseJavaMethods(src);
  assert.equal(parsed.classPrefix, '/server');
  assert.equal(parsed.methods.length, 2);
  assert.deepEqual(parsed.methods[0].apis, ['/server/erp/delivery/return/rate/find']);
  assert.equal(parsed.methods[0].startLine, 4);
  assert.equal(parsed.methods[0].endLine, 7);

  const bareSrc = [
    '@RestController',
    'public class ReportController {',
    '    @PostMapping(value = "hxl.erp.delivery.returnorder.report")',
    '    public Resp report() {',
    '        return ok();',
    '    }',
    '}',
  ].join('\n');
  const bareParsed = parseJavaMethods(bareSrc);
  assert.deepEqual(bareParsed.methods[0].apis, ['hxl.erp.delivery.returnorder.report']);
});

test('buildIterationMonitorRules enters strict per-API monitor mode when modified APIs are detected', async () => {
  const items = [
    makeReq('7200000099', {
      title: '统配单提示优化',
      repos: ['erp-distribute-som'],
      steps: {
        ...makeReq('x').steps,
        curl: { status: 'done', evidence: '接口 hxl.erp.forcedeliveryorder.item.page 验证通过' },
      },
      releaseMeta: { sqlCheck: 'na', needsProdVerify: false },
    }),
  ];
  const ctx = await collectIterationMonitorContext(items, { version: '20261209', inspectGit: false });
  assert.deepEqual(ctx.apis, ['hxl.erp.forcedeliveryorder.item.page']);
  const [ruleEntry] = buildIterationMonitorRules(ctx, { chatId: 'oc_api', ownerName: '蔡敏', stage: 'full' });
  assert.equal(ruleEntry.ruleId, 'caimin-iter-monitor');
  assert.equal(ruleEntry.rule.title, 'SOM-20261209 接口监控·蔡敏（1个接口｜灰度+生产）');
  assert.match(ruleEntry.rule.selector, /_msg:"hxl\.erp\.forcedeliveryorder\.item\.page"/);
  assert.match(ruleEntry.rule.selector, /LogAspect/);
  assert.equal(ruleEntry.rule.sections.some((s) => s.title.includes('按修改接口聚合')), true);
});

test('normalizeServiceName converts repo paths and underscores to k8s app names', () => {
  assert.equal(normalizeServiceName('/Users/caimin/workspace/bi_adapter'), 'bi-adapter');
  assert.equal(normalizeServiceName({ repo: 'erp-distribute-som' }), 'erp-distribute-som');
  assert.equal(normalizeServiceName('待核对仓库'), null);
});

test('collectIterationMonitorContext and buildIterationMonitorRules generate 1 unified rule with gray/prod/data-verify sections and owner label', async () => {
  const plainItems = [
    makeReq('7200000001', {
      title: '门店统配单提示文案调整',
      repos: ['erp-distribute-som'],
      steps: {
        ...makeReq('x').steps,
        implement: { status: 'done', evidence: '调整 StoreOrderTipService 提示文案' },
      },
      releaseMeta: { sqlCheck: 'na', needsProdVerify: false },
    }),
  ];
  const plainCtx = await collectIterationMonitorContext(plainItems, { version: '20261209', inspectGit: false });
  assert.deepEqual(plainCtx.services, ['erp-distribute-som']);
  assert.equal(plainCtx.needsDataVerify, false);
  const plainRules = buildIterationMonitorRules(plainCtx, {
    chatId: 'oc_plain',
    mentionOpenIds: ['ou_user1'],
    ownerName: '蔡敏',
    stage: 'full',
  });
  assert.deepEqual(plainRules.map((r) => r.ruleId), ['caimin-iter-monitor']);
  assert.equal(plainRules[0].rule.title, 'SOM-20261209 发布监控·蔡敏（灰度+生产）');
  assert.equal(plainRules[0].rule.notifyOnNormal, false);
  assert.equal(plainRules[0].rule.notifyOnError, true);
  assert.equal(plainRules[0].rule.notifyOnTimeout, true);
  assert.match(plainRules[0].rule.selector, /erp-distribute-som\.\*/);
  assert.match(plainRules[0].rule.selector, /StoreOrderTipService/);
  assert.match(plainRules[0].rule.selector, /-_msg:"ScheduleTaskHandler"/);
  assert.equal(plainRules[0].rule.sections.some((s) => s.title.includes('数据核对')), false);

  const grayRules = buildIterationMonitorRules(plainCtx, {
    chatId: 'oc_plain',
    mentionOpenIds: ['ou_user1'],
    ownerName: '蔡敏',
    stage: 'gray',
  });
  assert.equal(grayRules[0].rule.title, 'SOM-20261209 发布监控·蔡敏（仅灰度）');
  assert.match(grayRules[0].rule.selector, /erp-distribute-som-gray\.\*/);
  assert.doesNotMatch(grayRules[0].rule.selector, /erp-distribute-gray\.\*/);

  const dataItems = [
    ...plainItems,
    makeReq('7200000002', {
      title: '退货率报表统计：列表字段调整',
      repos: ['erp-distribute-som', 'bi_adapter'],
      releaseMeta: {
        sqlCheck: 'done',
        sqlNote: '生产StarRocks som库视图 dwd_scm_delivery_in_di 已落地',
        needsProdVerify: true,
        prodVerifyNote: '上线后在生产验证 StarRocks / BI 查询无 Unknown table 或 500，核对汇总数据一致',
      },
    }),
  ];
  const dataCtx = await collectIterationMonitorContext(dataItems, { version: '20261209', inspectGit: false });
  assert.deepEqual(dataCtx.services, ['bi-adapter', 'erp-distribute-som']);
  assert.equal(dataCtx.needsDataVerify, true);
  assert.equal(dataCtx.dataVerifyItems.length, 1);
  const dataRules = buildIterationMonitorRules(dataCtx, {
    chatId: 'oc_data',
    mentionOpenIds: ['ou_user1'],
    ownerName: '蔡敏',
    stage: 'full',
  });
  assert.deepEqual(dataRules.map((r) => r.ruleId), ['caimin-iter-monitor']);
  assert.equal(dataRules[0].rule.title, 'SOM-20261209 发布监控·蔡敏（灰度+生产+核数）');
  assert.match(dataRules[0].rule.selector, /dwd_scm_delivery_in_di/);
  assert.equal(dataRules[0].rule.sections.some((s) => s.title.includes('数据核对')), true);
  assert.match(dataRules[0].rule.focus, /退货率报表统计/);
});

test('setupIterationReleaseMonitor creates 1 unified rule, cleans up legacy split rules, and switches stages in-place', async () => {
  const store = new Store(':memory:');
  try {
    store.import([
      makeReq('7200000010', {
        title: '到货率分析报表优化',
        repos: ['erp-distribute-som'],
        releaseMeta: {
          sqlCheck: 'done',
          sqlNote: 'StarRocks ods_erp_request_order_detail 视图核对',
          needsProdVerify: true,
          prodVerifyNote: '核对到货率汇总与原报表一致',
        },
      }),
    ]);

    const fakeRadar = createFakeSomRadar({
      'iter-20261209': { version: 3, rule: { enabled: false }, builtIn: false },
      'iter-20261209-gray': { version: 2, rule: { enabled: false }, builtIn: false },
      'iter-20261209-prod': { version: 2, rule: { enabled: false }, builtIn: false },
      'iter-20261209-data-verify': { version: 2, rule: { enabled: false }, builtIn: false },
    });
    const larkCalls = [];
    const execImpl = async (bin, args) => {
      larkCalls.push({ bin, args });
      if (args[0] === 'auth' && args[1] === 'status') {
        return {
          stdout: JSON.stringify({
            appId: 'cli_lark',
            identities: {
              user: { openId: 'ou_caimin', userName: '蔡敏', scope: 'im:message im:chat:read' },
              bot: { available: true, openId: 'ou_cli_bot' },
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'im' && args[1] === '+chat-create') {
        assert.ok(args.includes('--bots'));
        assert.ok(args.includes('cli_diag'));
        assert.ok(args.includes('ou_caimin'));
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { chat_id: 'oc_new_group_1209', name: 'SOM-20261209 发布监控告警' },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'im' && args[1] === '+messages-send') {
        return { stdout: JSON.stringify({ ok: true, data: { message_id: 'om_welcome_1' } }), stderr: '' };
      }
      throw new Error(`unexpected lark-cli args: ${args.join(' ')}`);
    };

    // First run BEFORE release date (2026-12-07 < 2026-12-09): creates 1 unified rule in standby + deletes 3 legacy split rules
    const first = await setupIterationReleaseMonitor(store, {
      version: '20261209',
      inspectGit: false,
      fetchImpl: fakeRadar.fetchImpl,
      execImpl,
      larkCliBin: 'lark-cli',
      at: '2026-12-07T12:00:00Z',
    });
    assert.equal(first.chatAction, 'created');
    assert.equal(first.isPreRelease, true);
    assert.equal(first.monitor.status, 'standby');
    assert.equal(first.monitor.stage, 'standby');
    assert.equal(first.monitor.enabled, false);
    assert.equal(first.monitor.chatId, 'oc_new_group_1209');
    assert.equal(first.monitor.botId, 'som-diagnosis-bot');
    assert.equal(first.rules.length, 1);
    assert.equal(first.rules[0].ruleId, 'caimin-iter-monitor');
    assert.match(first.rules[0].title, /蔡敏/);
    assert.equal(first.rules[0].enabled, false);
    assert.deepEqual(first.cleanedLegacyRuleIds.sort(), [
      'iter-20261209',
      'iter-20261209-data-verify',
      'iter-20261209-gray',
      'iter-20261209-prod',
    ]);
    assert.equal(first.welcomeSent, true);
    assert.equal(fakeRadar.state.putCalls.length, 1);
    assert.equal(fakeRadar.state.putCalls[0].payload.version, -1);

    // Switch stage to gray-only when gray rollout starts
    const grayOn = await toggleIterationReleaseMonitor(store, {
      version: '20261209',
      stage: 'gray',
      inspectGit: false,
      fetchImpl: fakeRadar.fetchImpl,
      at: '2026-12-08T12:00:00Z',
    });
    assert.equal(grayOn.updatedCount, 1);
    assert.equal(grayOn.stage, 'gray');
    assert.equal(grayOn.monitor.enabled, true);
    assert.equal(fakeRadar.state.rules['caimin-iter-monitor'].rule.enabled, true);
    assert.equal(fakeRadar.state.rules['caimin-iter-monitor'].rule.sendInterval, 'PT15M');
    assert.match(fakeRadar.state.rules['caimin-iter-monitor'].rule.selector, /erp-distribute-som-gray\.\*/);

    // Switch stage to full (gray+prod+data-verify) on release day
    const fullOn = await toggleIterationReleaseMonitor(store, {
      version: '20261209',
      stage: 'full',
      inspectGit: false,
      fetchImpl: fakeRadar.fetchImpl,
      at: '2026-12-09T02:00:00Z',
    });
    assert.equal(fullOn.stage, 'full');
    assert.equal(fakeRadar.state.rules['caimin-iter-monitor'].rule.sendInterval, 'PT30M');
    assert.match(fakeRadar.state.rules['caimin-iter-monitor'].rule.selector, /pod:~"gray" OR/);

    // Re-run setup on release date: reuses group, updates existing single rule
    const second = await setupIterationReleaseMonitor(store, {
      version: '20261209',
      inspectGit: false,
      fetchImpl: fakeRadar.fetchImpl,
      execImpl,
      larkCliBin: 'lark-cli',
      at: '2026-12-09T02:05:00Z',
    });
    assert.equal(second.chatAction, 'reused');
    assert.equal(second.isPreRelease, false);
    assert.equal(second.monitor.chatId, 'oc_new_group_1209');
    assert.equal(larkCalls.filter((c) => c.args[1] === '+chat-create').length, 1);
    assert.equal(second.rules[0].action, 'updated');

    // Switch to a NEW iteration (20261221): overwrites the SAME caimin-iter-monitor rule in-place & reuses the SAME Feishu group
    store.import([
      makeReq('7200000098', {
        version: '20261221',
        title: '切仓模拟优化',
        repos: ['som-dataproc'],
        releaseMeta: { sqlCheck: 'na', needsProdVerify: false },
      }),
    ]);
    assert.equal(getReleaseMonitor(store, '20261221').status, 'other_version');
    assert.equal(getReleaseMonitor(store, '20261221').activeVersion, '20261209');

    const switched = await setupIterationReleaseMonitor(store, {
      version: '20261221',
      inspectGit: false,
      fetchImpl: fakeRadar.fetchImpl,
      execImpl,
      larkCliBin: 'lark-cli',
      at: '2026-12-18T10:00:00Z',
    });
    assert.equal(switched.chatAction, 'reused');
    assert.equal(switched.switchedFromVersion, '20261209');
    assert.equal(switched.ruleId, 'caimin-iter-monitor');
    assert.equal(switched.rules[0].action, 'updated');
    assert.match(switched.rules[0].title, /SOM-20261221/);
    assert.equal(Object.keys(fakeRadar.state.rules).length, 1);
    assert.equal(larkCalls.filter((c) => c.args[1] === '+chat-create').length, 1);

    // Toggle pause -> single rule disabled in som-radar & local state updated
    const paused = await toggleIterationReleaseMonitor(store, {
      version: '20261221',
      stage: 'paused',
      inspectGit: false,
      fetchImpl: fakeRadar.fetchImpl,
      at: '2026-12-21T12:10:00Z',
    });
    assert.equal(paused.enabled, false);
    assert.equal(paused.monitor.status, 'paused');
    assert.equal(paused.monitor.enabled, false);
    assert.equal(fakeRadar.state.rules['caimin-iter-monitor'].rule.enabled, false);

    // Summary surfaces releaseMonitor & includes it in copyText
    const summary = buildReleaseSummary(store.list(), null, {
      version: '20261221',
      releaseMonitor: getReleaseMonitor(store, '20261221'),
    });
    assert.equal(summary.releaseMonitor.chatId, 'oc_new_group_1209');
    assert.match(summary.copyText, /oc_new_group_1209/);
  } finally {
    store.close();
  }
});

test('menubar bridge and wb CLI expose setupReleaseMonitor, toggleReleaseMonitor, and monitor-status', async () => {
  const store = new Store(':memory:');
  const socketPath = `/tmp/wb-mon-test-${process.pid}-${Date.now()}.sock`;
  const bridge = createMenuBridge({
    store,
    token: 'tok-mon',
    releaseMonitorSetup: async (s, opts) => {
      s.setSetting(`release_monitor:${opts.version}`, {
        version: opts.version,
        status: 'active',
        chatId: 'oc_bridge_1',
        chatName: `SOM-${opts.version} 发布监控告警`,
        botId: 'som-diagnosis-bot',
        botName: 'som 数据诊断助手',
        services: ['erp-mall'],
        rules: [{ ruleId: `iter-${opts.version}-gray`, kind: 'gray', kindLabel: '灰度日志', enabled: true, interval: 'PT15M' }],
        dataVerifyCount: 0,
        monitorUrl: 'https://som-radar--som.ali-test.xlbsoft.com/#/log-monitor',
        updatedAt: '2026-12-07T12:00:00Z',
      });
      return {
        monitor: getReleaseMonitor(s, opts.version),
        chatAction: 'created',
        rules: [{ ruleId: `iter-${opts.version}-gray` }],
        dataVerifyCount: 0,
      };
    },
    releaseMonitorToggle: async (s, opts) => {
      const prev = getReleaseMonitor(s, opts.version);
      s.setSetting(`release_monitor:${opts.version}`, {
        ...prev,
        status: opts.enabled ? 'active' : 'paused',
        rules: prev.rules.map((r) => ({ ...r, enabled: opts.enabled })),
      });
      return { monitor: getReleaseMonitor(s, opts.version), enabled: opts.enabled, updatedCount: 1 };
    },
  });

  try {
    store.import([makeReq('7200000020', { repos: ['erp-mall'] })]);
    await new Promise((resolve) => bridge.server.listen(socketPath, resolve));

    const setupRes = await sendIpc(socketPath, {
      token: 'tok-mon',
      action: 'setupReleaseMonitor',
      version: '20261209',
    });
    assert.equal(setupRes.ok, true);
    assert.equal(setupRes.result.monitor.chatId, 'oc_bridge_1');

    const summaryRes = await sendIpc(socketPath, {
      token: 'tok-mon',
      action: 'releaseSummary',
      version: '20261209',
    });
    assert.equal(summaryRes.ok, true);
    assert.equal(summaryRes.result.releaseMonitor.chatId, 'oc_bridge_1');
    assert.equal(summaryRes.result.releaseMonitor.enabled, true);

    const toggleRes = await sendIpc(socketPath, {
      token: 'tok-mon',
      action: 'toggleReleaseMonitor',
      version: '20261209',
      enabled: false,
    });
    assert.equal(toggleRes.ok, true);
    assert.equal(toggleRes.result.monitor.enabled, false);
  } finally {
    await bridge.close();
    store.close();
  }
});

test('wb CLI monitor-setup supports dry-run and forwards flags', async () => {
  const captured = [];
  const res = await runWbCommand(['monitor-setup', '20261209', '--dry-run', '--no-data-verify', '--interval', '20'], {
    rootDir: '/Users/caimin/workspace/iteration-workbench',
    dbPath: ':memory:',
    releaseMonitorSetupFn: async (_store, opts) => {
      captured.push(opts);
      return { dryRun: true, version: opts.version, rules: [] };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(captured[0].version, '20261209');
  assert.equal(captured[0].dryRun, true);
  assert.equal(captured[0].includeDataVerify, false);
  assert.equal(captured[0].intervalMinutes, 20);
});
