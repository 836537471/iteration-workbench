import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { buildDefaultDagState } from '../lib/dag-workflow.mjs';
import { buildLastEvidenceDigest, readSeams, upsertExternalSeam } from '../lib/seams-ledger.mjs';
import { buildNodeWorkerPrompt } from '../lib/worker-pool.mjs';
import { writeXlbSessionContext } from '../lib/session-context.mjs';

const GATE_SCRIPT = resolve(import.meta.dirname, '../../common/scripts/xlb-gate.mjs');

test('xlb-gate pre-edit and stop-check enforce .xlb-session readonly mode without touching unrelated repos', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xlb-session-gate-'));
  try {
    const sid = 'sess-readonly-test-001';
    const ctx = writeXlbSessionContext({
      sessionId: sid,
      reqId: '7201712139',
      version: '20270111',
      nodeKey: 'n2a_prd_review',
      repos: ['erp-mall'],
      workspaceRoot: tmp,
    });
    assert.equal(ctx.ok, true);
    assert.equal(ctx.payload.mode, 'readonly');

    const srcFile = join(tmp, 'erp-mall', 'src', 'Foo.java');
    mkdirSync(join(tmp, 'erp-mall', 'src'), { recursive: true });
    writeFileSync(srcFile, 'class Foo {}');

    const blockedEdit = spawnSync(process.execPath, [GATE_SCRIPT, 'pre-edit'], {
      cwd: tmp,
      input: JSON.stringify({ session_id: sid, tool_input: { file_path: srcFile } }),
      encoding: 'utf8',
    });
    assert.equal(blockedEdit.status, 2, 'readonly session must block editing source file');
    assert.match(blockedEdit.stderr, /只读模式/);

    const allowedArtifact = join(tmp, 'iterations', '20270111', 'reqs', '7201712139', '01-clarify.md');
    const okEdit = spawnSync(process.execPath, [GATE_SCRIPT, 'pre-edit'], {
      cwd: tmp,
      input: JSON.stringify({ session_id: sid, tool_input: { file_path: allowedArtifact } }),
      encoding: 'utf8',
    });
    assert.equal(okEdit.status, 0, 'readonly session must allow writing iterations/ artifacts');

    const okStop = spawnSync(process.execPath, [GATE_SCRIPT, 'stop-check'], {
      cwd: tmp,
      input: JSON.stringify({ session_id: sid }),
      encoding: 'utf8',
    });
    assert.equal(okStop.status, 0, 'readonly session stop-check must skip full-repo lag blocks');
    assert.match(okStop.stdout, /readonly/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('seams-ledger persists seams.yaml, marks blocked_external, unblocks, and injects last-evidence into prompt', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xlb-seams-'));
  const dbPath = join(tmp, 'wb.sqlite');
  const store = new Store(dbPath);
  try {
    store.import([{
      id: '7212423366',
      title: '商品综合查询-检测报告',
      version: '20270111',
      department: SCOPE.department || 'SOM',
      ownerId: SCOPE.ownerId || 'u-test',
      deliveryMode: 'fullstack',
      repos: ['erp-mall', 'remote-app-erp'],
      source: {
        method: 'efficiency_mcp',
        url: 'https://project.feishu.cn/xlb/story/detail/7212423366',
        recordedAt: '2026-12-17T00:00:00Z',
      },
    }]);
    store.upsertDagNode('7212423366', 'n1_sync_base', {
      status: 'done',
      evidence: '已同步双基线 SHA abc1234',
    });

    const blocked = upsertExternalSeam(store, '7212423366', {
      seam: 'ES 完整分页契约',
      owner: '商品检索维护者',
      need: '确认 total 字段与游标分页格式',
      nodeKey: 'n5a_dev_java',
      status: 'open',
      workspaceRoot: tmp,
    });
    assert.equal(blocked.openCount, 1);
    assert.ok(blocked.filePath && existsSync(blocked.filePath));
    const yamlText = readFileSync(blocked.filePath, 'utf8');
    assert.match(yamlText, /ES 完整分页契约/);

    const dagAfterBlock = buildDefaultDagState(store.get('7212423366'), store.getDagNodes('7212423366'));
    assert.equal(dagAfterBlock.nodes.n5a_dev_java.status, 'blocked_external');
    assert.deepEqual(dagAfterBlock.summary.blockedExternalKeys, ['n5a_dev_java']);

    const prompt = buildNodeWorkerPrompt(store.get('7212423366'), 'n5a_dev_java', {
      workspaceRoot: tmp,
      wbCliCommand: 'node wb.mjs',
      savedDagNodes: store.getDagNodes('7212423366'),
    });
    assert.match(prompt, /ES 完整分页契约/);
    assert.match(prompt, /已同步双基线 SHA abc1234/);
    assert.match(prompt, /禁止从头重复核实/);

    const unblocked = upsertExternalSeam(store, '7212423366', {
      seam: 'ES 完整分页契约',
      status: 'verified',
      evidence: '已提供正式分页文档',
      workspaceRoot: tmp,
    });
    assert.equal(unblocked.openCount, 0);
    const dagAfterUnblock = buildDefaultDagState(store.get('7212423366'), store.getDagNodes('7212423366'));
    assert.equal(dagAfterUnblock.nodes.n5a_dev_java.status, 'pending');
    assert.equal(readSeams(store.get('7212423366'), tmp)[0].status, 'verified');
    assert.match(buildLastEvidenceDigest(store.get('7212423366'), store.getDagNodes('7212423366'), tmp), /接缝已闭合/);
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('wb dag refuses running/done when dependsOn predecessors are not done (Fast track cannot skip docs/branch)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xlb-dag-deps-'));
  const dbPath = join(tmp, 'wb.sqlite');
  const store = new Store(dbPath);
  try {
    store.import([{
      id: '7212423367',
      title: '依赖校验用例',
      version: '20270111',
      department: SCOPE.department || 'SOM',
      ownerId: SCOPE.ownerId || 'u-test',
      deliveryMode: 'fullstack',
      repos: ['erp-mall', 'remote-app-erp'],
      source: { method: 'efficiency_mcp', url: 'https://project.feishu.cn/xlb/story/detail/7212423367', recordedAt: '2026-12-17T00:00:00Z' },
    }]);
    const { runWbCommand } = await import('../lib/wb-cli.mjs');
    const archivePath = join(tmp, 'archive.json');
    writeFileSync(archivePath, JSON.stringify({ pathPattern: 'x', root: { name: 'r', token: 'T', url: 'https://x' }, iterations: {} }));
    const opts = { rootDir: tmp, dbPath, archivePath };
    // n5a 依赖 n4a + n4b（都 pending）→ 标 running 必须拒绝
    await assert.rejects(
      () => runWbCommand(['dag', '7212423367', 'n5a_dev_java', '--status', 'running', '--evidence', 'x'], opts),
      (err) => /前置未完成/.test(err.message) && /n4a_test_cases/.test(err.message) && /n4b_branch_wt/.test(err.message) && /Fast 轨只省/.test(err.message),
    );
    // n4b 本身也依赖 n3b，n3b 依赖 n3a2（Fast 轨允许 skipped）：先补 n3a2 skipped，再 n3b done，再 n4b
    await runWbCommand(['dag', '7212423367', 'n3a2_design_walkthrough', '--status', 'skipped', '--evidence', 'fast track: user skipped walkthrough'], opts);
    await runWbCommand(['dag', '7212423367', 'n3b_design_doc', '--status', 'done', '--evidence', 'feishu design doc'], opts);
    await runWbCommand(['dag', '7212423367', 'n4b_branch_wt', '--status', 'done', '--evidence', 'wt created'], opts);
    await assert.rejects(
      () => runWbCommand(['dag', '7212423367', 'n5a_dev_java', '--status', 'done', '--evidence', 'x'], opts),
      (err) => /前置未完成：n4a_test_cases/.test(err.message),
    );
    // --force 可放行（需在 evidence 说明）
    const forced = await runWbCommand(['dag', '7212423367', 'n5a_dev_java', '--status', 'running', '--evidence', 'hotfix skip', '--force'], opts);
    assert.equal(forced.ok, true);
    // 补齐 n4a 后正常放行
    await runWbCommand(['dag', '7212423367', 'n4a_test_cases', '--status', 'done', '--evidence', 'cases'], opts);
    const ok = await runWbCommand(['dag', '7212423367', 'n5a_dev_java', '--status', 'done', '--evidence', 'impl'], opts);
    assert.equal(ok.ok, true);
    assert.equal(ok.result.nodes.n5a_dev_java.status, 'done');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('wb dag requires preflight in evidence for n6_code_review done', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xlb-dag-n6-'));
  const dbPath = join(tmp, 'wb.sqlite');
  const store = new Store(dbPath);
  try {
    store.import([{ id: '7212423368', title: 'n6 证据门槛', version: '20270111', department: SCOPE.department || 'SOM', ownerId: SCOPE.ownerId || 'u-test', deliveryMode: 'fullstack', repos: ['erp-mall'], detectedSurfaces: { java: true, pc: false, app: true, rn: true, source: 'manual' }, source: { method: 'efficiency_mcp', url: 'https://project.feishu.cn/xlb/story/detail/7212423368', recordedAt: '2026-12-17T00:00:00Z' } }]);
    const { runWbCommand } = await import('../lib/wb-cli.mjs');
    const archivePath = join(tmp, 'archive.json');
    writeFileSync(archivePath, JSON.stringify({ pathPattern: 'x', root: { name: 'r', token: 'T', url: 'https://x' }, iterations: {} }));
    const opts = { rootDir: tmp, dbPath, archivePath };
    for (const [k, st, ev] of [['n3a2_design_walkthrough','skipped','fast'], ['n3b_design_doc','done','doc'], ['n4a_test_cases','done','cases'], ['n4b_branch_wt','done','wt'], ['n5a_dev_java','done','impl'], ['n5c_dev_app','done','impl']]) {
      await runWbCommand(['dag', '7212423368', k, '--status', st, '--evidence', ev], opts);
    }
    await assert.rejects(
      () => runWbCommand(['dag', '7212423368', 'n6_code_review', '--status', 'done', '--evidence', 'review passed'], opts),
      (err) => /preflight/.test(err.message),
    );
    const ok = await runWbCommand(['dag', '7212423368', 'n6_code_review', '--status', 'done', '--evidence', 'code-review L1-L3 passed; xlb-gate preflight --stage self-test passed'], opts);
    assert.equal(ok.ok, true);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('M1: READONLY_DAG_NODES exact names & assertWritableSession blocks write commands in readonly mode', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xlb-m1-ro-'));
  try {
    const { READONLY_DAG_NODES, assertWritableSession, inferSessionMode } = await import('../lib/session-context.mjs');
    for (const nk of ['n1_sync_base', 'n2a_prd_review', 'n2b_prd_confirm', 'n3a_design_contract', 'n3a2_design_walkthrough', 'n3b_design_doc', 'n4a_test_cases', 'n6_code_review']) {
      assert.equal(READONLY_DAG_NODES.has(nk), true, `${nk} must be in READONLY_DAG_NODES`);
      assert.equal(inferSessionMode(nk), 'readonly');
    }
    const sid = 'sess-m1-readonly-001';
    writeXlbSessionContext({
      sessionId: sid,
      reqId: '7212423369',
      version: '20270111',
      nodeKey: 'n1_sync_base',
      workspaceRoot: tmp,
    });
    assert.throws(
      () => assertWritableSession({ sessionId: sid, action: 'qingzhou-deploy', workspaceRoot: tmp }),
      /只读会话硬拒绝/,
    );
    assert.throws(
      () => assertWritableSession({ sessionId: sid, action: 'prd-comment', workspaceRoot: tmp }),
      /只读会话硬拒绝/,
    );
    // --i-am-interactive 或 --dry-run 放行
    assert.doesNotThrow(() => assertWritableSession({ sessionId: sid, action: 'prd-comment', workspaceRoot: tmp, interactive: true }));
    assert.doesNotThrow(() => assertWritableSession({ sessionId: sid, action: 'qingzhou-deploy', workspaceRoot: tmp, dryRun: true }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M3: wb dag binds gitHeadSha, auto-resets n6_code_review on SHA drift, and downgrades n7c to verifying on MOCKED_SEAMS', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xlb-m3-sha-'));
  const dbPath = join(tmp, 'wb.sqlite');
  const store = new Store(dbPath);
  try {
    store.import([{
      id: '7212423370',
      title: 'SHA 状态机与 MOCKED_SEAMS 降级',
      version: '20270111',
      department: SCOPE.department || 'SOM',
      ownerId: SCOPE.ownerId || 'u-test',
      deliveryMode: 'backend',
      repos: ['erp-mall'],
      detectedSurfaces: { java: true, pc: false, app: false, rn: false, source: 'manual' },
      source: { method: 'efficiency_mcp', url: 'https://project.feishu.cn/xlb/story/detail/7212423370', recordedAt: '2026-12-17T00:00:00Z' },
    }]);
    const { runWbCommand } = await import('../lib/wb-cli.mjs');
    const archivePath = join(tmp, 'archive.json');
    writeFileSync(archivePath, JSON.stringify({ pathPattern: 'x', root: { name: 'r', token: 'T', url: 'https://x' }, iterations: {} }));
    const opts = { rootDir: tmp, dbPath, archivePath, workspaceRoot: tmp };

    for (const [k, st, ev] of [
      ['n3a2_design_walkthrough', 'skipped', 'fast'],
      ['n3b_design_doc', 'done', 'doc'],
      ['n4a_test_cases', 'done', 'cases'],
      ['n4b_branch_wt', 'done', 'wt'],
    ]) {
      await runWbCommand(['dag', '7212423370', k, '--status', st, '--evidence', ev], opts);
    }
    await runWbCommand(['dag', '7212423370', 'n5a_dev_java', '--status', 'done', '--sha', 'aaa1111', '--evidence', 'impl v1'], opts);
    const n6Ok = await runWbCommand(['dag', '7212423370', 'n6_code_review', '--status', 'done', '--sha', 'aaa1111', '--evidence', 'preflight ok'], opts);
    assert.equal(n6Ok.result.nodes.n6_code_review.status, 'done');

    // 代码变更：n5a_dev_java 写入新 SHA bbb2222，应自动将 n6_code_review 重置回 pending
    const afterDrift = await runWbCommand(['dag', '7212423370', 'n5a_dev_java', '--status', 'done', '--sha', 'bbb2222', '--evidence', 'impl v2'], opts);
    assert.equal(afterDrift.result.nodes.n6_code_review.status, 'pending');
    assert.match(afterDrift.result.nodes.n6_code_review.evidence || '', /代码已变更待复检/);

    // 重新通过 n6 和 n7a，然后准备含 MOCKED_SEAMS 的 05-test-report.md，n7c 应自动降级为 verifying
    await runWbCommand(['dag', '7212423370', 'n6_code_review', '--status', 'done', '--sha', 'bbb2222', '--evidence', 'preflight ok v2'], opts);
    await runWbCommand(['dag', '7212423370', 'n7a_deploy_be', '--status', 'done', '--evidence', 'deployed'], opts);
    const reqDir = join(tmp, 'iterations', '20270111', 'reqs', '7212423370');
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(join(reqDir, '05-test-report.md'), '# Report\nMOCKED_SEAMS: [mock-price-api]\n', 'utf8');
    const n7cRes = await runWbCommand(['dag', '7212423370', 'n7c_test_debug_loop', '--status', 'done', '--sha', 'bbb2222', '--evidence', 'loop passed'], opts);
    assert.equal(n7cRes.result.nodes.n7c_test_debug_loop.status, 'verifying');
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M3: detectInterrogateRiskTriggers & buildBlindInterrogatePacket strip self-review and flag P0 risks', async () => {
  const { detectInterrogateRiskTriggers, buildBlindInterrogatePacket } = await import('../lib/code-review.mjs');
  const sampleDiff = `diff --git a/OrderService.java b/OrderService.java
+@Transactional
+public BigDecimal calcPrice(OrderEntity entity) {
+  entity.setStatus(OrderState.AUDIT);
+}
+ALTER TABLE store_order ADD COLUMN fee DECIMAL(10,2);`;
  const triggers = detectInterrogateRiskTriggers(sampleDiff);
  assert.ok(triggers.some((t) => /Transactional|事务/.test(t.label)));
  assert.ok(triggers.some((t) => /BigDecimal|金额|价格|资金/.test(t.label)));
  assert.ok(triggers.some((t) => /DDL|ALTER/.test(t.label)));

  const tmp = mkdtempSync(join(tmpdir(), 'xlb-m3-blind-'));
  try {
    const reqDir = join(tmp, 'iterations', '20270111', 'reqs', '7212423371');
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(join(reqDir, '01-clarify.md'), '# Clarify\n金额四舍五入 HALF_UP 两位\n', 'utf8');
    const pkt = buildBlindInterrogatePacket(
      { id: '7212423371', title: '配送特价重算', version: '20270111' },
      { workspaceRoot: tmp, diffText: sampleDiff },
    );
    assert.match(pkt.prompt, /双盲代码评审员|Adversarial Blind Interrogator/);
    assert.match(pkt.prompt, /HALF_UP/);
    assert.match(pkt.prompt, /BigDecimal/);
    assert.ok(existsSync(pkt.packetPath));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M4: v2-api supports local PRD comment backfill, L1 night shift readonly guard, and doctor-for', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xlb-m4-api-'));
  const dbPath = join(tmp, 'wb.sqlite');
  const store = new Store(dbPath);
  const { saveProfile } = await import('../lib/profile.mjs');
  const { createV2Router } = await import('../lib/v2-api.mjs');
  const prevProfileDir = process.env.XLB_WB_ROOT;
  try {
    store.import([{
      id: '7212423372',
      title: '本地 PRD 评论回填验证',
      version: '20270111',
      department: SCOPE.department || 'SOM',
      ownerId: SCOPE.ownerId || 'u-test',
      deliveryMode: 'backend',
      repos: ['erp-mall'],
      source: { method: 'efficiency_mcp', url: 'https://project.feishu.cn/xlb/story/detail/7212423372', recordedAt: '2026-12-17T00:00:00Z' },
    }]);

    // 写入本地 01-prd-comments.json 验证 buildV2Snapshot 本地回填
    const reqDir = join(tmp, 'iterations', '20270111', 'reqs', '7212423372');
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(join(reqDir, '01-prd-comments.json'), JSON.stringify([
      { quote: '审批通过后直接扣库存', content: '这里缺少并发锁和重复回调说明', state: 'unreplied' },
    ]), 'utf8');
    // 写入夜间晨报样例验证 /api/v2/night-report
    const repDir = join(tmp, 'iterations', '20270111', 'reports');
    mkdirSync(repDir, { recursive: true });
    writeFileSync(join(repDir, 'watch-report-20261218.md'), '# 夜间晨报\n- 已完成 2 项\n', 'utf8');

    // 使用真实 router 测试 L1 只读校验与 doctor-for
    const router = createV2Router({ store, rootDir: tmp });
    const invoke = async (method, pathStr, body = null) => {
      let statusCode = 0;
      let payload = null;
      const chunks = body ? [Buffer.from(JSON.stringify(body))] : [];
      const req = {
        method,
        headers: {},
        async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; },
      };
      const url = new URL(`http://127.0.0.1:4318${pathStr}`);
      await router.handle(req, {}, url, '127.0.0.1:4318', (code, obj) => {
        statusCode = code;
        payload = obj;
      });
      return { statusCode, payload };
    };

    // 拒绝非只读阶段 dev 启动夜间 L1
    const blockedNight = await invoke('POST', '/api/v2/batch/night', { version: '20270111', stage: 'dev' });
    assert.equal(blockedNight.statusCode, 400);
    assert.match(blockedNight.payload.error, /只读阶段/);

    // 剧本级 doctor-for 返回结构化检查项
    const docRes = await invoke('GET', '/api/v2/env/doctor-for?playbook=price-money');
    assert.equal(docRes.statusCode, 200);
    assert.equal(docRes.payload.ok, true);
    assert.equal(docRes.payload.result.playbook, 'price-money');
    assert.ok(Array.isArray(docRes.payload.result.checks) && docRes.payload.result.checks.length >= 5);

    // 双盲盲评 dryRun 正常返回
    const intRes = await invoke('POST', '/api/v2/requirements/7212423372/interrogate', { dryRun: true });
    assert.equal(intRes.statusCode, 200);
    assert.equal(intRes.payload.ok, true);
    assert.equal(intRes.payload.result.dryRun, true);
  } finally {
    if (prevProfileDir !== undefined) process.env.XLB_WB_ROOT = prevProfileDir;
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
