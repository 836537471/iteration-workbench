import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import {
  buildIterationSchedulePlan,
  saveIterationSchedule,
  prepareIterationScheduleLaunch,
  reconcileIterationSchedules,
  bindIterationScheduleThread,
  updateIterationScheduleStatus,
  getIterationSchedule,
} from '../lib/iteration-scheduler.mjs';
import { createMenuBridge } from '../lib/menubar-bridge.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';

function makeStory(id, overrides = {}) {
  return {
    id,
    title: `测试需求 ${id}`,
    version: '20261221',
    ownerId: SCOPE.ownerId,
    priority: 'P1',
    category: 'testing',
    source: { url: `https://project.feishu.cn/xlb/story/detail/${id}`, recordedAt: '2026-12-01T00:00:00Z' },
    steps: { sync: { status: 'done', evidence: 'ok' } },
    ...overrides,
  };
}

test('buildIterationSchedulePlan allocates exact 90 hours across stories and locks integration & smoke test to the final 2-3 working days', () => {
  const items = [
    makeStory('7185355257', { title: '切仓模拟优化', priority: 'P0', repos: ['som-mall'] }),
    makeStory('7177913749', { title: '仓店品关系优化', priority: 'P0', repos: ['som-mall'] }),
    makeStory('7186431356', { title: '缺货订购池导出优化', priority: 'P1', repos: ['erp-mall'] }),
    makeStory('7183037867', { title: '门店统配单导出明细', priority: 'P2', repos: ['erp-distribute-som'] }),
    // Merged local group should expand to its individual Feishu stories
    makeStory('group-20261221-mall-decoupling', {
      title: '商城跨域解耦合并任务',
      priority: 'P1',
      members: [
        { id: '7190000001', title: '解耦子项A', url: 'https://project.feishu.cn/xlb/story/detail/7190000001', versions: ['20261221'] },
        { id: '7190000002', title: '解耦子项B', url: 'https://project.feishu.cn/xlb/story/detail/7190000002', versions: ['20261221'] },
      ],
    }),
    // Different iteration should be ignored
    makeStory('7128487876', { version: '20261209', title: '旧迭代需求' }),
  ];

  // 2026-12-03 (Thu) to 2026-12-18 (Fri) -> 12 working days; last 3 working days = 12-16, 12-17, 12-18
  const plan = buildIterationSchedulePlan({
    version: '20261221',
    items,
    startDate: '2026-12-03',
    endDate: '2026-12-18',
    totalHours: 90,
    tailDays: 3,
  });

  assert.equal(plan.storyCount, 6);
  assert.equal(plan.workingDayCount, 12);
  assert.equal(plan.allocatedDays, 11.25);
  assert.equal(plan.allocatedHours, 90);
  assert.equal(plan.devWindow.startDate, '2026-12-03');
  assert.equal(plan.devWindow.endDate, '2026-12-15');
  assert.equal(plan.tailWindow.integrationStart, '2026-12-16');
  assert.equal(plan.tailWindow.integrationEnd, '2026-12-17');
  assert.equal(plan.tailWindow.smokeStart, '2026-12-17');
  assert.equal(plan.tailWindow.smokeEnd, '2026-12-18');

  let nodeDaysSum = 0;
  for (const story of plan.stories) {
    assert.equal(story.nodes.length, 4);
    assert.deepEqual(story.nodes.map((n) => n.name), ['后端设计', '后端开发', '前后端接口联调', '冒烟测试']);
    assert.equal(story.nodes[2].multiOwner, true);
    assert.equal(story.nodes[3].multiOwner, true);
    assert.ok(story.nodes.every((n) => n.owner === SCOPE.owner));
    const [design, dev, integration, smoke] = story.nodes;
    assert.ok(design.endDate <= '2026-12-15', 'Design finishes before tail window');
    assert.ok(dev.endDate <= '2026-12-15', 'Dev finishes before tail window');
    assert.equal(integration.startDate, '2026-12-16');
    assert.equal(integration.endDate, '2026-12-17');
    assert.equal(smoke.startDate, '2026-12-17');
    assert.equal(smoke.endDate, '2026-12-18');
    const storyNodeDays = Math.round(story.nodes.reduce((a, n) => a + n.days, 0) * 100) / 100;
    assert.equal(storyNodeDays, story.totalDays);
    nodeDaysSum += storyNodeDays;
  }
  assert.equal(Math.round(nodeDaysSum * 100) / 100, 11.25);
  assert.ok(plan.markdown.includes('**11.25 人天**'));
  assert.ok(plan.markdown.includes('前后端接口联调'));
});

test('dedicated schedule session supports draft launch, automatic marker binding, reuse, IPC, and wb-cli', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-sched-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const sockPath = join(dir, 'control.sock');
  const store = new Store(dbPath);
  const discoveredThreadId = randomUUID();
  let bridge;
  try {
    store.import([
      makeStory('7185355257', { title: '切仓模拟优化', priority: 'P0' }),
      makeStory('7177913749', { title: '仓店品关系优化', priority: 'P0' }),
    ]);

    const saved = saveIterationSchedule(store, {
      version: '20261221',
      startDate: '2026-12-03',
      endDate: '2026-12-18',
      totalHours: 90,
      tailDays: 3,
    });
    assert.equal(saved.plan.allocatedHours, 90);
    assert.equal(saved.threadId, null);

    // First launch prepares a dedicated schedule session draft with unique marker
    const launch1 = prepareIterationScheduleLaunch(store, '20261221', { client: 'antigravity' });
    assert.equal(launch1.mode, 'new_draft');
    assert.ok(launch1.marker.startsWith('sched-20261221-'));
    assert.ok(launch1.prompt.includes(`工作台关联码：${launch1.marker}`));
    assert.ok(launch1.prompt.includes('专属排期会话'));
    assert.ok(launch1.prompt.includes('11.25 人天'));
    assert.ok(launch1.prompt.includes('展开全部'));

    // Auto-binding via DraftThreadReader reconciles the dedicated schedule session
    const fakeDraftReader = {
      find(drafts) {
        const entry = drafts.find((d) => d.requirementId === 'schedule:20261221');
        assert.ok(entry && entry.marker === launch1.marker);
        return { 'schedule:20261221': [discoveredThreadId] };
      },
    };
    const reconciled = reconcileIterationSchedules(store, fakeDraftReader);
    assert.equal(reconciled['20261221'].threadId, discoveredThreadId);
    assert.equal(reconciled['20261221'].threadClient, 'antigravity');
    assert.equal(reconciled['20261221'].draftStatus, 'bound');

    // Second launch reuses the bound dedicated schedule session
    const launch2 = prepareIterationScheduleLaunch(store, '20261221');
    assert.equal(launch2.mode, 'existing');
    assert.equal(launch2.threadId, discoveredThreadId);

    // Status update + manual unbind/rebind
    const doneRec = updateIterationScheduleStatus(store, '20261221', { status: 'done', note: '已同步飞书' });
    assert.equal(doneRec.executionStatus, 'done');
    const unbound = bindIterationScheduleThread(store, '20261221', null);
    assert.equal(unbound.threadId, null);
    assert.equal(getIterationSchedule(store, '20261221').threadId, null);

    // Verify IPC endpoints
    bridge = createMenuBridge({
      store,
      token: 'test-token',
      activityReader: { read: () => ({ status: 'available', threads: [] }) },
      draftReader: { find: () => ({}) },
      bridge: { async readThread(id) { return { id, status: 'idle', updatedAt: 1 }; }, async send(id) { return { threadId: id, turnId: 't', status: 'queued' }; } },
      requirementReader: { async read() { return { items: [], scope: {}, coverage: 'current_list' }; }, async close() {} },
      usageReader: { read: () => ({ status: 'ready', items: {} }), close: async () => {} },
    });
    await new Promise((resolve) => bridge.server.listen(sockPath, resolve));
    const callIpc = (payload) => new Promise((resolve, reject) => {
      const s = net.createConnection(sockPath);
      let buf = '';
      s.on('connect', () => s.write(JSON.stringify({ token: 'test-token', ...payload }) + '\n'));
      s.on('data', (c) => { buf += c.toString('utf8'); });
      s.on('end', () => resolve(JSON.parse(buf)));
      s.on('error', reject);
    });

    const ipcSave = await callIpc({
      action: 'saveIterationSchedule',
      version: '20261221',
      startDate: '2026-12-03',
      endDate: '2026-12-18',
      totalHours: 90,
      tailDays: 3,
    });
    assert.equal(ipcSave.ok, true);
    assert.equal(ipcSave.result.schedule.plan.allocatedHours, 90);

    const ipcBind = await callIpc({
      action: 'bindIterationSchedule',
      version: '20261221',
      threadId: discoveredThreadId,
      client: 'antigravity',
    });
    assert.equal(ipcBind.ok, true);
    assert.equal(ipcBind.result.schedule.threadId, discoveredThreadId);

    const ipcSnap = await callIpc({ action: 'snapshot' });
    assert.equal(ipcSnap.result.schedules['20261221'].threadId, discoveredThreadId);

    // Verify wb-cli commands
    const cliGet = await runWbCommand(['schedule', '20261221'], { rootDir: dir, dbPath });
    assert.equal(cliGet.result.plan.allocatedHours, 90);
    const cliStatus = await runWbCommand(['schedule-status', '20261221', '--status', 'done', '--note', 'CLI核验通过'], { rootDir: dir, dbPath });
    assert.equal(cliStatus.result.executionStatus, 'done');
  } finally {
    await bridge?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('excludedDates skips rest days and ranges cleanly while keeping exact 90h total and shifting tail window', () => {
  const items = [
    makeStory('7185355257', { title: '切仓模拟优化', priority: 'P0' }),
    makeStory('7177913749', { title: '仓店品关系优化', priority: 'P1' }),
    makeStory('7186431356', { title: '缺货订购池导出优化', priority: 'P2' }),
  ];

  // Exclude 12-08, range 12-10~12-11, and end date 12-18 itself (rest day)
  const plan = buildIterationSchedulePlan({
    version: '20261221',
    items,
    startDate: '2026-12-03',
    endDate: '2026-12-18',
    excludedDates: '12-08, 12-10~12-11, 2026-12-18',
    totalHours: 90,
    tailDays: 3,
  });

  assert.deepEqual(plan.excludedDates, ['2026-12-08', '2026-12-10', '2026-12-11', '2026-12-18']);
  // Original 12 working days minus 4 excluded weekdays = 8 working days
  // Remaining working days: 12-03, 12-04, 12-07, 12-09, 12-14, 12-15, 12-16, 12-17
  assert.equal(plan.workingDayCount, 8);
  assert.equal(plan.allocatedHours, 90);
  // Last 3 effective working days shift cleanly to 12-15, 12-16, 12-17 (skipping 12-18!)
  assert.equal(plan.tailWindow.integrationStart, '2026-12-15');
  assert.equal(plan.tailWindow.integrationEnd, '2026-12-16');
  assert.equal(plan.tailWindow.smokeStart, '2026-12-16');
  assert.equal(plan.tailWindow.smokeEnd, '2026-12-17');

  const excludedSet = new Set(plan.excludedDates);
  for (const story of plan.stories) {
    for (const node of story.nodes) {
      assert.equal(excludedSet.has(node.startDate), false, `${node.startDate} must not be an excluded rest day`);
      assert.equal(excludedSet.has(node.endDate), false, `${node.endDate} must not be an excluded rest day`);
    }
  }
  assert.ok(plan.markdown.includes('额外排除休息日：2026-12-08、2026-12-10、2026-12-11、2026-12-18'));
});
