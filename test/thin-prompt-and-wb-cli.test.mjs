import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../lib/store.mjs';
import { STEPS, SCOPE, EXECUTION_TIERS } from '../lib/workflow.mjs';
import { buildContinuePrompt } from '../lib/continuation.mjs';
import { buildDraftPrompt } from '../lib/conversation-drafts.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';

const sampleReq = (overrides = {}) => ({
  id: '7171152641',
  title: '统配售后：近一年补货关系逻辑调整',
  version: '20261209',
  ownerId: SCOPE.ownerId,
  category: 'waiting',
  threadId: randomUUID(),
  threadClient: 'antigravity',
  source: { url: 'https://project.feishu.cn/xlb/story/detail/7171152641', recordedAt: '2026-11-24T00:00:00Z' },
  steps: {
    sync: { status: 'done', evidence: 'ok' },
    confirm: { status: 'done', evidence: 'ok' },
    documents: { status: 'done', evidence: 'ok' },
    designFormat: { status: 'done', evidence: 'ok' },
    branch: { status: 'done', evidence: 'ok' },
    implement: { status: 'done', evidence: 'ok' },
    review: { status: 'done', evidence: 'ok' },
    deploy: { status: 'done', evidence: 'ok' },
    curl: { status: 'waiting', note: '测试 Token 401 尚未通过，需更新有效 Token' },
  },
  ...overrides,
});

test('workflow steps carry L0/L1/L2 execution tiers, reference pointers and verification gates', () => {
  assert.equal(STEPS.length, 14);
  for (const step of STEPS) {
    assert.ok(['L0', 'L1', 'L2'].includes(step.tier), `${step.key} has valid tier`);
    assert.ok(step.reference.startsWith('references/') && step.reference.endsWith('.md'));
    assert.ok(step.verificationGate.length > 5);
    assert.ok(EXECUTION_TIERS[step.tier]);
  }
  assert.equal(STEPS.find((s) => s.key === 'curl').tier, 'L0');
  assert.equal(STEPS.find((s) => s.key === 'deploy').tier, 'L1');
  assert.equal(STEPS.find((s) => s.key === 'implement').tier, 'L2');
});

test('thin continue and draft prompts stay concise, point to the exact step reference, and preserve safety guards', () => {
  const item = sampleReq();
  const cont = buildContinuePrompt(item);
  assert.ok(cont.length < 650, `Expected concise continue prompt (<650 chars), got ${cont.length}`);
  assert.ok(cont.includes('iteration-delivery/references/08-curl.md'));
  assert.ok(cont.includes('L0 脚本'));
  assert.ok(cont.includes('阻塞状态：等测试 Token'));
  assert.ok(cont.includes('不代表用户确认'));
  assert.ok(!cont.includes('奥卡姆剃刀'), 'Step 9 prompt must not bloat with Step 3 rules');
  assert.ok(!cont.includes('缩略图拖入正文'), 'Step 9 prompt must not bloat with Step 11 rules');

  const draftItem = sampleReq({ threadId: undefined, threadClient: undefined, steps: { sync: { status: 'done', evidence: 'ok' } } });
  const marker = randomUUID();
  const draft = buildDraftPrompt(draftItem, marker, 'antigravity');
  assert.ok(draft.length < 650, `Expected concise draft prompt (<650 chars), got ${draft.length}`);
  assert.ok(draft.includes(`工作台关联码：${marker}`));
  assert.ok(draft.includes(draftItem.source.url));
  assert.ok(draft.includes('iteration-delivery/references/01-sync.md'));
  assert.ok(draft.includes('尽量用图解释'));
  assert.ok(draft.includes('scripts/wb.mjs'));

  const confirmCont = buildContinuePrompt(sampleReq({
    steps: { sync: { status: 'done', evidence: 'ok' }, confirm: { status: 'running' } },
  }));
  assert.ok(confirmCont.includes('尽量先用图解释'));
  assert.ok(confirmCont.includes('Mermaid'));
});

test('wb CLI executes status, list, step validation, preflight, archive lookup/record, and redacted verify-curl', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-cli-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const archivePath = join(dir, 'document-archive.json');
  const store = new Store(dbPath);
  const req = sampleReq();
  store.import([req]);
  store.close();

  await writeFile(archivePath, JSON.stringify({
    pathPattern: '云盘/我的文件夹/日常需求/{iterationDate}/{requirementTitle}',
    root: { name: '日常需求', token: 'ROOT_TOK', url: 'https://gaor4awyz1u.feishu.cn/drive/folder/ROOT_TOK' },
    iterations: {
      '20261209': {
        token: 'ITER_TOK',
        url: 'https://gaor4awyz1u.feishu.cn/drive/folder/ITER_TOK',
        requirements: {},
      },
    },
  }));

  try {
    const statusRes = await runWbCommand(['status', req.id], { rootDir: dir, dbPath, archivePath });
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.result.focusStep.key, 'curl');
    assert.equal(statusRes.result.focusStep.tier, 'L0');
    assert.equal(statusRes.result.focusStep.reference, 'iteration-delivery/references/08-curl.md');

    const listRes = await runWbCommand(['list', '--version', '20261209', '--pending'], { rootDir: dir, dbPath, archivePath });
    assert.equal(listRes.count, 1);
    assert.equal(listRes.items[0].client, 'antigravity');

    // Step update rejects done without evidence
    await assert.rejects(
      runWbCommand(['step', req.id, 'curl', '--status', 'done'], { rootDir: dir, dbPath, archivePath }),
      /必须提供 --evidence/,
    );
    const updated = await runWbCommand(
      ['step', req.id, 'curl', '--status', 'done', '--evidence', 'wb verify-curl 200 code=0 通过'],
      { rootDir: dir, dbPath, archivePath },
    );
    assert.equal(updated.result.steps.curl.status, 'done');
    assert.equal(updated.result.focusStep.key, 'ready');
    assert.equal(updated.result.focusStep.tier, 'L1');

    // Archive record & lookup
    const recorded = await runWbCommand(
      ['archive-record', '20261209', req.id, '--title', req.title, '--folder-token', 'REQ_TOK', '--doc-title', `${req.title}-后端设计`, '--doc-token', 'DOC_TOK', '--revision', '3'],
      { rootDir: dir, dbPath, archivePath },
    );
    assert.equal(recorded.ok, true);
    const looked = await runWbCommand(['archive-lookup', '20261209', req.title], { rootDir: dir, dbPath, archivePath });
    assert.equal(looked.result.iterationFound, true);
    assert.equal(looked.result.requirementFound, true);
    assert.equal(looked.result.requirement.token, 'REQ_TOK');
    assert.equal(looked.result.requirement.documents[0].token, 'DOC_TOK');

    // Preflight delegation
    const pf = await runWbCommand(['preflight', req.id], {
      rootDir: dir, dbPath, archivePath,
      preflightFn: async (item) => ({ requirementId: item.id, status: 'ok', repos: [] }),
    });
    assert.equal(pf.result.status, 'ok');

    // verify-curl redacts token and asserts JSON paths
    const verifyOk = await runWbCommand(
      ['verify-curl', '--url', 'https://api.test.local/v1/demo', '--token', 'secret-token-xyz', '--expect-status', '200', '--expect-json', 'code=0', '--expect-json', 'data.ok=true'],
      {
        rootDir: dir, dbPath, archivePath,
        fetchImpl: async (_url, init) => {
          assert.equal(init.headers.Authorization, 'secret-token-xyz');
          return new Response(JSON.stringify({ code: 0, data: { ok: true } }), { status: 200 });
        },
      },
    );
    assert.equal(verifyOk.ok, true);
    assert.equal(verifyOk.result.request.headers.Authorization, '<REDACTED>');
    assert.equal(JSON.stringify(verifyOk).includes('secret-token-xyz'), false);

    const verifyFail = await runWbCommand(
      ['verify-curl', '--url', 'https://api.test.local/v1/demo', '--expect-json', 'code=0'],
      {
        rootDir: dir, dbPath, archivePath,
        fetchImpl: async () => new Response(JSON.stringify({ code: 500 }), { status: 200 }),
      },
    );
    assert.equal(verifyFail.ok, false);
    assert.equal(verifyFail.result.passed, false);

    // test-token set/status/get/clear and verify-curl --use-test-token
    const tokenPath = join(dir, '.local', 'test-token.json');
    const emptyStatus = await runWbCommand(['test-token', 'status'], { rootDir: dir, dbPath, archivePath, testTokenPath: tokenPath });
    assert.equal(emptyStatus.result.configured, false);
    const saved = await runWbCommand(['test-token', 'set', '9343b77686064adfb63cb22c721c9dfd'], { rootDir: dir, dbPath, archivePath, testTokenPath: tokenPath });
    assert.equal(saved.result.configured, true);
    assert.equal(saved.result.last4, '9dfd');
    assert.equal(saved.result.isToday, true);
    assert.equal(JSON.stringify(saved).includes('9343b77686064adfb63cb22c721c9dfd'), false);

    const fetched = await runWbCommand(['test-token', 'get'], { rootDir: dir, dbPath, archivePath, testTokenPath: tokenPath });
    assert.equal(fetched.result.token, '9343b77686064adfb63cb22c721c9dfd');

    const verifyWithSaved = await runWbCommand(
      ['verify-curl', '--url', 'https://api.test.local/v1/demo', '--use-test-token', '--expect-status', '200', '--expect-json', 'code=0'],
      {
        rootDir: dir, dbPath, archivePath, testTokenPath: tokenPath,
        fetchImpl: async (_url, init) => {
          assert.equal(init.headers['Access-Token'], '9343b77686064adfb63cb22c721c9dfd');
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        },
      },
    );
    assert.equal(verifyWithSaved.ok, true);
    assert.equal(verifyWithSaved.result.request.headers['Access-Token'], '<REDACTED>');
    assert.equal(JSON.stringify(verifyWithSaved).includes('9343b77686064adfb63cb22c721c9dfd'), false);

    const cleared = await runWbCommand(['test-token', 'clear'], { rootDir: dir, dbPath, archivePath, testTokenPath: tokenPath });
    assert.equal(cleared.result.configured, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
