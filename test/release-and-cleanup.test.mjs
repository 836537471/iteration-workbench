import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { Store } from '../lib/store.mjs';
import { SCOPE, STEPS, validateRequirement, withProgress } from '../lib/workflow.mjs';
import { upgradeReleaseStages } from '../lib/workflow-upgrade.mjs';
import {
  completeRequirementManually,
  reopenRequirementManually,
  updateReleaseMeta,
  buildReleaseSummary,
} from '../lib/release-ops.mjs';
import { scanCleanupCandidates, executeWorktreeCleanup } from '../lib/worktree-cleanup.mjs';
import { analyzeAndApplyReleasePrep } from '../lib/release-analyzer.mjs';
import { getReleaseDoc, syncIterationReleaseDoc } from '../lib/release-doc.mjs';
import { createMenuBridge } from '../lib/menubar-bridge.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';

const execFileAsync = promisify(execFile);
const done = { status: 'done', evidence: '核对完成', completedAt: '2026-11-28T10:00:00Z' };

function makeReq(id, overrides = {}) {
  return {
    id,
    title: `测试需求 ${id}`,
    version: '20261209',
    ownerId: SCOPE.ownerId,
    category: 'testing',
    threadId: randomUUID(),
    threadClient: 'antigravity',
    source: { url: `https://project.feishu.cn/xlb/story/detail/${id}`, recordedAt: '2026-11-25T00:00:00Z' },
    repos: ['/Users/caimin/workspace/erp-mall-read'],
    branches: [{ repo: '/Users/caimin/workspace/erp-mall-read', name: 'feat/test-1', base: 'prod' }],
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

test('upgradeReleaseStages safely migrates legacy 12-step completed deliveries to 14-step completed without altering incomplete ones', () => {
  const store = new Store(':memory:');
  try {
    const legacyCompleted = makeReq('7100000001', { category: 'completed' });
    const legacyWaiting = makeReq('7100000002', {
      category: 'waiting',
      steps: { sync: done, confirm: { status: 'waiting', note: '待确认' } },
    });
    store.import([legacyCompleted, legacyWaiting]);

    const dry = upgradeReleaseStages(store, { apply: false, at: '2026-12-03T00:00:00Z' });
    assert.equal(dry.changes.length, 1);
    assert.equal(dry.changes[0].id, '7100000001');
    assert.equal(store.get('7100000001').steps.releasePrep, undefined);

    const applied = upgradeReleaseStages(store, { apply: true, at: '2026-12-03T00:00:00Z' });
    assert.equal(applied.applied, true);
    const updatedDone = withProgress(store.get('7100000001'));
    assert.equal(updatedDone.category, 'completed');
    assert.equal(updatedDone.progress.completed, 14);
    assert.equal(updatedDone.progress.exempt, 2);
    assert.equal(store.get('7100000002').steps.releasePrep, undefined);

    const repeat = upgradeReleaseStages(store, { apply: true, at: '2026-12-03T00:00:00Z' });
    assert.equal(repeat.alreadyApplied, true);
  } finally {
    store.close();
  }
});

test('manual completion marks requirement complete without fabricating steps, survives Feishu import, and reopens losslessly', () => {
  const store = new Store(':memory:');
  try {
    const req = makeReq('7100000003', {
      category: 'waiting',
      statusLabel: '等前端',
      currentStep: '第10步 · 等待前端',
      nextAction: '等待前端节点完成',
      steps: { sync: done, confirm: done, ready: { status: 'waiting', note: '等待前端' } },
    });
    store.import([req]);

    const completed = completeRequirementManually(store, '7100000003', {
      reason: '飞书节点滞后，实际已结束',
      note: '线上已验证完毕',
      at: '2026-12-03T09:00:00Z',
    });
    assert.equal(completed.category, 'completed');
    assert.equal(completed.manualCompletion.reason, '飞书节点滞后，实际已结束');
    assert.equal(completed.steps.find((s) => s.key === 'qa').status, 'unknown');

    // Simulating a Feishu refresh overwrite keeps manualCompletion intact
    store.import([{ ...store.get('7100000003'), statusLabel: '测试中' }]);
    assert.equal(withProgress(store.get('7100000003')).category, 'completed');

    const reopened = reopenRequirementManually(store, '7100000003', { at: '2026-12-03T09:05:00Z' });
    assert.equal(reopened.manualCompletion, undefined);
    assert.equal(reopened.category, 'waiting');
    assert.equal(store.get('7100000003').statusLabel, '等前端');
  } finally {
    store.close();
  }
});

test('updateReleaseMeta manages Step 13 checklist, prod release record, Step 14 verify toggle/exempt, and auto-completes at 14/14', () => {
  const store = new Store(':memory:');
  try {
    store.import([makeReq('7100000004')]);
    // qa is never exemptable
    assert.throws(() => validateRequirement(makeReq('7100000004', { steps: { qa: { status: 'exempt', evidence: 'skip' } } })), /状态/);

    // Partial checklist sets releasePrep running
    let res = updateReleaseMeta(store, '7100000004', { sqlCheck: 'done', sqlNote: 'DMS#888' }, { at: '2026-12-03T08:00:00Z' });
    assert.equal(res.steps.find((s) => s.key === 'releasePrep').status, 'running');
    assert.equal(res.category, 'testing');

    // Finish remaining 3 checklist items + record prod release + enable prod verify reminder in the past
    res = updateReleaseMeta(store, '7100000004', {
      configCheck: 'na',
      orderCheck: 'done',
      orderNote: '先发 erp-mall-read',
      rollbackCheck: 'done',
      rollbackNote: '轻舟回滚上一版本',
      prodVersion: 'v20261203.1',
      prodReleasedAt: '2026-12-03 10:00',
      needsProdVerify: true,
      prodVerifyRemindAt: '2026-12-02T10:00:00Z',
      prodVerifyNote: 'DMS 抽检订单表',
    }, { at: '2026-12-03T08:10:00Z' });
    assert.equal(res.steps.find((s) => s.key === 'releasePrep').status, 'done');
    assert.equal(res.releaseMeta.prodVersion, 'v20261203.1');
    assert.equal(res.derived.stagnation.prodVerifyDue, true);

    // Mark prod verify done -> all 14 steps resolved -> category becomes completed
    res = updateReleaseMeta(store, '7100000004', {
      markProdVerifyDone: true,
      prodVerifyEvidence: 'DMS 与 Grafana 巡检通过',
    }, { at: '2026-12-03T09:00:00Z' });
    assert.equal(res.steps.find((s) => s.key === 'prodVerify').status, 'done');
    assert.equal(res.category, 'completed');
    assert.equal(res.progress.completed, 14);
  } finally {
    store.close();
  }
});

test('buildReleaseSummary aggregates services, SQL/config checklists, prod-verify queue, and combined Codex + Antigravity cost', () => {
  const store = new Store(':memory:');
  try {
    const t1 = randomUUID();
    const t2 = randomUUID();
    store.import([
      makeReq('7100000010', {
        threadId: t1,
        threadClient: 'antigravity',
        releaseMeta: {
          sqlCheck: 'done', sqlNote: 'DMS#1001',
          configCheck: 'done', configNote: 'nacos.key=1',
          orderCheck: 'na', rollbackCheck: 'done',
          needsProdVerify: true, prodVerifyRemindAt: '2026-12-01T10:00:00Z', prodVerifyNote: '检查回写',
        },
        steps: { ...makeReq('7100000010').steps, releasePrep: done },
      }),
      makeReq('7100000011', {
        threadId: t2,
        threadClient: 'codex',
        category: 'completed',
        steps: { ...makeReq('7100000011').steps, releasePrep: done, prodVerify: { status: 'exempt', evidence: '无需核验' } },
      }),
    ]);
    const usage = {
      items: {
        '7100000010': { threadId: t1, client: 'antigravity', status: 'ready', usage: { totalTokens: 2000000 }, cost: { estimatedUSD: 8.5, actualUSD: null } },
        '7100000011': { threadId: t2, client: 'codex', status: 'ready', usage: { totalTokens: 1000000 }, cost: { estimatedUSD: 4.0, actualUSD: 3.1 } },
      },
    };
    const summary = buildReleaseSummary(store.list(), usage, { version: '20261209' });
    assert.equal(summary.totalRequirements, 2);
    assert.equal(summary.completedCount, 1);
    assert.equal(summary.prodVerifyPendingCount, 1);
    assert.equal(summary.sqlItems.length, 1);
    assert.equal(summary.configItems.length, 1);
    assert.equal(summary.services.length, 1);
    assert.equal(summary.services[0].service, 'erp-mall-read');
    assert.equal(summary.costSummary.totalTokens, 3000000);
    assert.equal(summary.costSummary.estimatedUSD, 12.5);
    assert.equal(summary.costSummary.codexActualUSD, 3.1);
    assert.ok(summary.copyText.includes('DMS#1001'));
    assert.ok(summary.copyText.includes('erp-mall-read'));
  } finally {
    store.close();
  }
});

test('scanCleanupCandidates and executeWorktreeCleanup safely remove clean merged worktrees/branches and refuse dirty ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-cleanup-'));
  const repoDir = join(dir, 'demo-service');
  const cleanWtDir = join(dir, 'wt-clean');
  const dirtyWtDir = join(dir, 'wt-dirty');
  const git = (cwd, args) => execFileAsync('git', args, { cwd });

  try {
    await git(dir, ['init', '-b', 'prod', repoDir]);
    await git(repoDir, ['config', 'user.email', 'test@example.com']);
    await git(repoDir, ['config', 'user.name', 'Test User']);
    await writeFile(join(repoDir, 'README.md'), 'init\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);

    // Create merged clean worktree
    await git(repoDir, ['branch', 'feat/clean-merged']);
    await git(repoDir, ['worktree', 'add', cleanWtDir, 'feat/clean-merged']);

    // Create dirty worktree (even though base commit is merged, dirty files MUST block cleanup)
    await git(repoDir, ['branch', 'feat/dirty-wt']);
    await git(repoDir, ['worktree', 'add', dirtyWtDir, 'feat/dirty-wt']);
    await writeFile(join(dirtyWtDir, 'untracked.txt'), 'dirty\n');

    // Create standalone merged local branch
    await git(repoDir, ['branch', 'feat/standalone-merged']);

    const item = {
      id: '7100000099',
      repos: [repoDir],
      branches: [
        { repo: repoDir, name: 'feat/clean-merged', base: 'prod', worktree: cleanWtDir },
        { repo: repoDir, name: 'feat/dirty-wt', base: 'prod', worktree: dirtyWtDir },
        { repo: repoDir, name: 'feat/standalone-merged', base: 'prod' },
      ],
    };

    const scan = await scanCleanupCandidates(item, { workspaceRoot: dir });
    assert.equal(scan.worktrees.length, 2);
    const cleanEntry = scan.worktrees.find((w) => w.branch === 'feat/clean-merged');
    const dirtyEntry = scan.worktrees.find((w) => w.branch === 'feat/dirty-wt');
    assert.equal(cleanEntry.safeToClean, true);
    assert.equal(dirtyEntry.safeToClean, false);
    assert.equal(scan.branches.length, 1);
    assert.equal(scan.branches[0].safeToClean, true);
    assert.equal(scan.safeCount, 2);

    // Attempt to clean all including the dirty one -> dirty one MUST be rejected, clean ones removed
    const result = await executeWorktreeCleanup(item, {
      worktrees: [cleanWtDir, dirtyWtDir],
      branches: ['feat/standalone-merged'],
      workspaceRoot: dir,
    });
    assert.equal(result.cleanedWorktrees.length, 1);
    assert.equal(result.cleanedWorktrees[0].branch, 'feat/clean-merged');
    assert.equal(result.cleanedBranches.length, 2);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /未提交改动/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('menubar-bridge IPC and wb-cli expose manualComplete, reopenRequirement, updateReleaseMeta, releaseSummary and cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-bridge-rel-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const sockPath = join(dir, 'control.sock');
  const store = new Store(dbPath);
  let bridge;
  try {
    store.import([makeReq('7100000020')]);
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
      s.on('connect', () => s.write(JSON.stringify({ token: bridge.token, ...payload }) + '\n'));
      s.on('data', (c) => { buf += c.toString('utf8'); });
      s.on('end', () => resolve(JSON.parse(buf)));
      s.on('error', reject);
    });

    const metaRes = await callIpc({ action: 'updateReleaseMeta', id: '7100000020', patch: { skipReleasePrep: true, markProdVerifyExempt: true } });
    assert.equal(metaRes.ok, true);
    assert.equal(metaRes.result.item.category, 'completed');

    const sumRes = await callIpc({ action: 'releaseSummary', version: '20261209' });
    assert.equal(sumRes.ok, true);
    assert.equal(sumRes.result.completedCount, 1);

    const mcRes = await callIpc({ action: 'manualComplete', id: '7100000020', reason: '已上线收尾', note: 'test' });
    assert.equal(mcRes.ok, true);
    assert.equal(mcRes.result.item.manualCompletion.reason, '已上线收尾');

    const reopenRes = await callIpc({ action: 'reopenRequirement', id: '7100000020' });
    assert.equal(reopenRes.ok, true);
    assert.equal(reopenRes.result.item.manualCompletion, undefined);

    // Verify wb-cli subcommands work against the same SQLite DB
    const cliSummary = await runWbCommand(['release-summary', '--version', '20261209'], { rootDir: dir, dbPath });
    assert.equal(cliSummary.result.totalRequirements, 1);

    const cliComplete = await runWbCommand(['complete', '7100000020', '--reason', '已上线收尾'], { rootDir: dir, dbPath });
    assert.equal(cliComplete.result.manualCompletion.reason, '已上线收尾');

    const cliReopen = await runWbCommand(['reopen', '7100000020'], { rootDir: dir, dbPath });
    assert.equal(cliReopen.result.manualCompletion, null);
  } finally {
    await bridge?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('analyzeAndApplyReleasePrep detects SQL DDL, optional/required env vars, cross-requirement DDL conflicts, and preserves user done state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-rel-analyzer-'));
  const repoDir = join(dir, 'som-mall');
  const git = (cwd, args) => execFileAsync('git', args, { cwd });
  const store = new Store(':memory:');
  try {
    await git(dir, ['init', '-b', 'prod', repoDir]);
    await git(repoDir, ['config', 'user.email', 'test@example.com']);
    await git(repoDir, ['config', 'user.name', 'Test User']);
    await writeFile(join(repoDir, 'application.yml'), 'som:\n  base: 1\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'base']);

    // Feature A: adds DDL on store_order_item_query_task + index uk_company_active_scope + optional env var
    await git(repoDir, ['checkout', '-b', 'feature-som-som-mall-R7200000001-1203']);
    await writeFile(join(repoDir, 'patch_a.sql'), 'ALTER TABLE store_order_item_query_task ADD COLUMN scope_hash CHAR(64), ADD UNIQUE KEY uk_company_active_scope (company_id, active_scope_key);\n');
    await writeFile(join(repoDir, 'application.yml'), 'som:\n  base: 1\n  max-stores: ${SOM_MAX_STORES:1000}\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'feat a']);

    // Feature B: modifies the SAME table and SAME index + required env var
    await git(repoDir, ['checkout', 'prod']);
    await git(repoDir, ['checkout', '-b', 'feature-som-som-mall-R7200000002-1203']);
    await writeFile(join(repoDir, 'patch_b.sql'), 'ALTER TABLE store_order_item_query_task DROP INDEX uk_company_active_scope, ADD UNIQUE KEY uk_company_active_scope (company_id, user_id, active_scope_key);\n');
    await writeFile(join(repoDir, 'application.yml'), 'som:\n  base: 1\n  bi-url: ${BI_ADAPTER_URL}\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'feat b']);

    // Feature C: already merged into prod (empty diff)
    await git(repoDir, ['checkout', 'prod']);
    await git(repoDir, ['branch', 'feature-som-som-mall-R7200000003-1203']);

    store.import([
      makeReq('7200000001', {
        title: '切仓模拟优化',
        version: '20261221',
        repos: [repoDir],
        branches: [{ repo: repoDir, name: 'feature-som-som-mall-R7200000001-1203', base: 'prod' }],
      }),
      makeReq('7200000002', {
        title: '账号隔离优化',
        version: '20261221',
        repos: [repoDir],
        branches: [{ repo: repoDir, name: 'feature-som-som-mall-R7200000002-1203', base: 'prod' }],
      }),
      makeReq('7200000003', {
        title: '已合入需求',
        version: '20261221',
        repos: [repoDir],
        branches: [{ repo: repoDir, name: 'feature-som-som-mall-R7200000003-1203', base: 'prod' }],
      }),
    ]);

    const res = await analyzeAndApplyReleasePrep(store, { version: '20261221', apply: true, workspaceRoot: dir });
    assert.equal(res.count, 3);
    assert.equal(res.conflicts.length, 1);
    assert.match(res.conflicts[0].message, /store_order_item_query_task/);
    assert.match(res.conflicts[0].message, /uk_company_active_scope/);

    const itemA = store.get('7200000001');
    assert.equal(itemA.releaseMeta.sqlCheck, 'pending');
    assert.equal(itemA.releaseMeta.configCheck, 'done');
    assert.match(itemA.releaseMeta.configNote, /SOM_MAX_STORES/);
    assert.equal(itemA.releaseMeta.needsProdVerify, true);
    assert.equal(itemA.releaseMeta.analysis.conflicts.length, 1);

    const itemB = store.get('7200000002');
    assert.equal(itemB.releaseMeta.sqlCheck, 'pending');
    assert.equal(itemB.releaseMeta.configCheck, 'pending');
    assert.match(itemB.releaseMeta.configNote, /BI_ADAPTER_URL/);

    const itemC = store.get('7200000003');
    assert.equal(itemC.releaseMeta.analysis.mergedToProd, true);
    assert.equal(itemC.releaseMeta.sqlCheck, 'na');

    const summary = buildReleaseSummary(store.list(), null, { version: '20261221' });
    assert.equal(summary.conflicts.length, 1);
    assert.ok(summary.copyText.includes('跨需求 DDL / 索引冲突'));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncIterationReleaseDoc creates once and updates in-place on repeated clicks, and surfaces in releaseSummary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-rel-doc-'));
  const store = new Store(':memory:');
  try {
    const archivePath = join(dir, 'document-archive.json');
    await writeFile(archivePath, JSON.stringify({
      root: { name: '日常需求', token: 'fldRoot', url: 'https://gaor4awyz1u.feishu.cn/drive/folder/fldRoot' },
      iterations: {
        '20261221': { token: 'fld1221', url: 'https://gaor4awyz1u.feishu.cn/drive/folder/fld1221', requirements: {} },
      },
    }));
    store.import([
      makeReq('7185355257', {
        title: '仓店品关系-切仓模拟优化',
        version: '20261221',
        repos: [],
        branches: [],
        releaseMeta: {
          sqlCheck: 'pending',
          sqlNote: '合并单条 DMS 工单',
          analysis: {
            repos: [{ repo: 'som-mall', branch: 'feature-som-som-mall-R7185355257-1202' }],
            tables: ['store_order_item_query_task'],
            indexes: ['uk_company_active_scope'],
            sqlFiles: [
              {
                repo: 'som-mall',
                path: 'docs/domain/storeorder/ddl/store_order_item_query_task.sql',
                name: 'store_order_item_query_task.sql',
                content: 'CREATE TABLE IF NOT EXISTS store_order_item_query_task (task_id VARCHAR(36) NOT NULL);',
              },
              {
                repo: 'som-mall',
                path: 'docs/domain/storeorder/ddl/store_order_item_query_task_multi_store_patch.sql',
                name: 'store_order_item_query_task_multi_store_patch.sql',
                content: 'ALTER TABLE store_order_item_query_task ADD COLUMN scope_hash CHAR(64) NULL;',
              },
              {
                repo: 'som-mall',
                path: 'docs/domain/storeorder/ddl/store_order_item_query_task_user_scope_patch.sql',
                name: 'store_order_item_query_task_user_scope_patch.sql',
                content: '-- 本索引升级已合并进同迭代单条生产增量补丁 store_order_item_query_task_multi_store_patch.sql\nALTER TABLE store_order_item_query_task DROP INDEX uk_company_active_scope;',
              },
            ],
          },
        },
      }),
    ]);

    const calls = [];
    const mockRunner = async (args, opts) => {
      calls.push({ args, stdin: opts.stdin });
      if (args.includes('+create')) {
        return {
          ok: true,
          data: {
            document: {
              document_id: 'docxRelease1221',
              revision_id: 1,
              url: 'https://gaor4awyz1u.feishu.cn/docx/docxRelease1221',
            },
          },
        };
      }
      if (args.includes('+update')) {
        return {
          ok: true,
          data: {
            document: {
              revision_id: 2,
            },
          },
        };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    };

    // 1st click: creates new Feishu doc in iteration folder
    const first = await syncIterationReleaseDoc(store, {
      version: '20261221',
      archivePath,
      runner: mockRunner,
      at: '2026-12-07T02:45:00.000Z',
    });
    assert.equal(first.action, 'created');
    assert.equal(first.doc.token, 'docxRelease1221');
    assert.equal(first.doc.url, 'https://gaor4awyz1u.feishu.cn/docx/docxRelease1221');
    assert.equal(first.doc.revisionId, 1);
    assert.ok(calls[0].args.includes('--parent-token'));
    assert.ok(calls[0].args.includes('fld1221'));
    assert.match(calls[0].stdin, /som-mall/);
    assert.match(calls[0].stdin, /store_order_item_query_task/);
    assert.match(calls[0].stdin, /```sql\n-- =+\n-- 服务：som-mall \| 脚本：docs\/domain\/storeorder\/ddl\/store_order_item_query_task_multi_store_patch\.sql/);
    assert.match(calls[0].stdin, /ALTER TABLE store_order_item_query_task ADD COLUMN scope_hash CHAR\(64\) NULL;/);
    assert.ok(!calls[0].stdin.includes('CREATE TABLE IF NOT EXISTS store_order_item_query_task'), 'full schema baseline should not be duplicated in release SQL code block');
    assert.ok(!calls[0].stdin.includes('DROP INDEX uk_company_active_scope;'), 'merged redundant patch should be excluded from release SQL code block');
    assert.match(calls[0].stdin, /已并入 `store_order_item_query_task_multi_store_patch\.sql`/);

    // 2nd click: updates the SAME Feishu doc in-place (no duplicate doc created)
    const second = await syncIterationReleaseDoc(store, {
      version: '20261221',
      archivePath,
      runner: mockRunner,
      at: '2026-12-07T02:50:00.000Z',
    });
    assert.equal(second.action, 'updated');
    assert.equal(second.doc.token, 'docxRelease1221');
    assert.equal(second.doc.url, 'https://gaor4awyz1u.feishu.cn/docx/docxRelease1221');
    assert.equal(second.doc.revisionId, 2);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes('+update'));
    assert.ok(calls[1].args.includes('--command'));
    assert.ok(calls[1].args.includes('overwrite'));

    // Temporary network error keeps existing doc link intact
    await assert.rejects(
      syncIterationReleaseDoc(store, {
        version: '20261221',
        archivePath,
        runner: async () => { throw new Error('network timeout'); },
      }),
      /network timeout/,
    );
    const preserved = getReleaseDoc(store, '20261221', { archivePath });
    assert.equal(preserved.token, 'docxRelease1221');

    // Summary includes releaseDoc and fallback repo/branch from analysis
    const summary = buildReleaseSummary(store.list(), null, { version: '20261221', releaseDoc: preserved });
    assert.equal(summary.releaseDoc.url, 'https://gaor4awyz1u.feishu.cn/docx/docxRelease1221');
    assert.equal(summary.services[0].service, 'som-mall');
    assert.equal(summary.services[0].items[0].branch, 'feature-som-som-mall-R7185355257-1202');
    assert.ok(summary.copyText.includes('https://gaor4awyz1u.feishu.cn/docx/docxRelease1221'));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('analyzeAndApplyReleasePrep ignores colleague DDL and env vars pulled in via back-merge from iteration branch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-rel-backmerge-'));
  const repoDir = join(dir, 'erp-mall');
  const git = (cwd, args) => execFileAsync('git', args, { cwd });
  const store = new Store(':memory:');
  try {
    await git(dir, ['init', '-b', 'prod', repoDir]);
    await git(repoDir, ['config', 'user.email', 'caimin@example.com']);
    await git(repoDir, ['config', 'user.name', 'caimin']);
    await writeFile(join(repoDir, 'application.yml'), 'erp:\n  base: 1\n');
    await writeFile(join(repoDir, 'CartService.java'), 'class CartService { int v = 1; }\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'base']);

    // Colleague branch merged into iter-20261209 adds DDL + env var
    await git(repoDir, ['checkout', '-b', 'iter-erp-mall-I20261209']);
    await writeFile(join(repoDir, 'colleague_index.sql'), 'ALTER TABLE store_order_auto_allocation_item ADD INDEX idx_colleague (item_id);\n');
    await writeFile(join(repoDir, 'application.yml'), 'erp:\n  base: 1\n  colleague-flag: ${COLLEAGUE_ONLY_FLAG}\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'colleague feature DDL & config']);

    // Own feature branch from prod: only edits CartService.java, then back-merges iter-20261209
    await git(repoDir, ['checkout', 'prod']);
    await git(repoDir, ['checkout', '-b', 'feature-erp-erp-mall-R7156184254-1119']);
    await writeFile(join(repoDir, 'CartService.java'), 'class CartService { int v = 2; }\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'own cart reminder change']);
    await git(repoDir, ['merge', '--no-ff', 'iter-erp-mall-I20261209', '-m', 'Merge iter-erp-mall-I20261209 into feature']);

    store.import([
      makeReq('7156184254', {
        title: '【加购提醒优化】商品加购时提醒配送规格的变更',
        version: '20261209',
        repos: [repoDir],
        branches: [{ repo: repoDir, name: 'feature-erp-erp-mall-R7156184254-1119', base: 'prod' }],
      }),
    ]);

    const res = await analyzeAndApplyReleasePrep(store, { version: '20261209', apply: true, overwrite: true, workspaceRoot: dir });
    assert.equal(res.count, 1);
    const analysis = res.results[0].analysis;
    assert.equal(analysis.hasImplementedCode, true);
    assert.equal(analysis.changedFileCount, 1);
    assert.equal(analysis.sql.needed, false);
    assert.deepEqual(analysis.sql.files, []);
    assert.equal(analysis.config.needed, false);
    const saved = store.get('7156184254');
    assert.equal(saved.releaseMeta.sqlCheck, 'na');
    assert.deepEqual(saved.releaseMeta.analysis.sqlFiles, []);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
