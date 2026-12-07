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

test('normalizeServiceName converts repo paths and underscores to k8s app names', () => {
  assert.equal(normalizeServiceName('/Users/caimin/workspace/bi_adapter'), 'bi-adapter');
  assert.equal(normalizeServiceName({ repo: 'erp-distribute-som' }), 'erp-distribute-som');
  assert.equal(normalizeServiceName('待核对仓库'), null);
});

test('collectIterationMonitorContext and buildIterationMonitorRules generate gray + prod rules and conditionally include data-verify', async () => {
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
  const plainRules = buildIterationMonitorRules(plainCtx, { chatId: 'oc_plain', mentionOpenIds: ['ou_user1'] });
  assert.deepEqual(plainRules.map((r) => r.ruleId), ['iter-20261209-gray', 'iter-20261209-prod']);
  assert.equal(plainRules[0].rule.notifyOnNormal, false);
  assert.equal(plainRules[0].rule.notifyOnError, true);
  assert.equal(plainRules[0].rule.notifyOnTimeout, true);
  assert.match(plainRules[0].rule.selector, /erp-distribute-som-gray\.\*\|erp-distribute-gray\.\*/);
  assert.match(plainRules[1].rule.selector, /StoreOrderTipService/);
  assert.match(plainRules[1].rule.selector, /-pod:~"gray"/);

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
  const dataRules = buildIterationMonitorRules(dataCtx, { chatId: 'oc_data', mentionOpenIds: ['ou_user1'] });
  assert.deepEqual(dataRules.map((r) => r.ruleId), [
    'iter-20261209-gray',
    'iter-20261209-prod',
    'iter-20261209-data-verify',
  ]);
  assert.match(dataRules[2].rule.selector, /dwd_scm_delivery_in_di/);
  assert.match(dataRules[2].rule.focus, /退货率报表统计/);
});

test('setupIterationReleaseMonitor creates Feishu group once, upserts som-radar rules idempotently, and supports toggle', async () => {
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

    const fakeRadar = createFakeSomRadar();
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

    // First run: creates Feishu group + 3 rules + welcome message
    const first = await setupIterationReleaseMonitor(store, {
      version: '20261209',
      inspectGit: false,
      fetchImpl: fakeRadar.fetchImpl,
      execImpl,
      larkCliBin: 'lark-cli',
      at: '2026-12-07T12:00:00Z',
    });
    assert.equal(first.chatAction, 'created');
    assert.equal(first.monitor.chatId, 'oc_new_group_1209');
    assert.equal(first.monitor.botId, 'som-diagnosis-bot');
    assert.equal(first.rules.length, 3);
    assert.equal(first.welcomeSent, true);
    assert.equal(fakeRadar.state.putCalls.length, 3);
    assert.equal(fakeRadar.state.putCalls[0].payload.version, -1);

    // Second run: reuses Feishu group (no second +chat-create) and updates existing versions
    const second = await setupIterationReleaseMonitor(store, {
      version: '20261209',
      inspectGit: false,
      fetchImpl: fakeRadar.fetchImpl,
      execImpl,
      larkCliBin: 'lark-cli',
      at: '2026-12-07T12:05:00Z',
    });
    assert.equal(second.chatAction, 'reused');
    assert.equal(second.monitor.chatId, 'oc_new_group_1209');
    assert.equal(larkCalls.filter((c) => c.args[1] === '+chat-create').length, 1);
    assert.equal(fakeRadar.state.putCalls[3].payload.version, 1);
    assert.equal(second.rules[0].action, 'updated');

    // Toggle pause -> all rules disabled in som-radar & local state updated
    const paused = await toggleIterationReleaseMonitor(store, {
      version: '20261209',
      enabled: false,
      fetchImpl: fakeRadar.fetchImpl,
      at: '2026-12-07T12:10:00Z',
    });
    assert.equal(paused.enabled, false);
    assert.equal(paused.monitor.status, 'paused');
    assert.equal(paused.monitor.enabled, false);
    assert.equal(fakeRadar.state.rules['iter-20261209-gray'].rule.enabled, false);

    // Summary surfaces releaseMonitor & includes it in copyText
    const summary = buildReleaseSummary(store.list(), null, {
      version: '20261209',
      releaseMonitor: getReleaseMonitor(store, '20261209'),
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
