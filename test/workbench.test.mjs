import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { Store } from '../lib/store.mjs';
import { SCOPE, STEPS, validateRequirement, isReadyForCases, withProgress, summarizeProgress } from '../lib/workflow.mjs';
import { CodexReader } from '../lib/codex.mjs';
import { createWorkbench } from '../server.mjs';

const existingThread = '01a162bf-ed89-7981-a776-b883e2721b85';
function requirement(overrides = {}) {
  return { id: '7128107132', title: '需求', version: SCOPE.version, ownerId: SCOPE.ownerId, threadId: existingThread,
    source: { url: 'https://project.feishu.cn/xlb/story/detail/7128107132', recordedAt: new Date().toISOString() },
    steps: { sync: { status: 'done', evidence: '已从项目列表核对编号及负责人' } }, ...overrides };
}

test('reimport preserves the original conversation and completed evidence across process restarts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'workbench-store-'));
  let store = new Store(join(directory, 'progress.sqlite'));
  try {
    const item = requirement(); store.import([item]); store.import([item]);
    assert.equal(store.events().length, 1);
    store.close(); store = new Store(join(directory, 'progress.sqlite'));
    const { threadId, steps, ...metadata } = item;
    store.import([{ ...metadata, title: '需求名称已更新' }]);
    assert.equal(store.list()[0].threadId, existingThread);
    assert.equal(store.list()[0].progress.completed, 1);
    assert.equal(store.list()[0].title, '需求名称已更新');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('conflicting thread mapping rolls back the entire import batch', () => {
  const store = new Store(':memory:');
  try {
    const item = requirement(); store.import([item]);
    assert.throws(() => store.import([
      requirement({ id: '7138767309', threadId: undefined, source: { ...item.source, url: 'https://project.feishu.cn/xlb/story/detail/7138767309' } }),
      { ...item, threadId: '01a158ae-6df0-7a91-b0aa-7d2be3d14ed9' },
    ]), /其他会话/);
    assert.equal(store.list().length, 1);
    assert.equal(store.events().length, 1);
  } finally { store.close(); }
});

test('foreign scope, mismatched sources and unsupported completion claims cannot enter the read model', () => {
  if (SCOPE.ownerId) assert.throws(() => validateRequirement(requirement({ ownerId: 'someone-else' })), /负责人/);
  assert.throws(() => validateRequirement(requirement({ version: '20260230' })), /版本/);
  assert.throws(() => validateRequirement(requirement({ department: 'SCM', version: '20261123' })), /版本/);
  assert.doesNotThrow(() => validateRequirement(requirement({ version: '20261123' })));
  assert.throws(() => validateRequirement(requirement({ source: { recordedAt: '2026-10-29', url: 'https://project.feishu.cn.attacker.test/xlb/story/detail/7128107132' } })), /来源/);
  assert.throws(() => validateRequirement(requirement({ steps: { deploy: { status: 'done' } } })), /证据/);
});

test('the current iteration frontend node implies test deployment while case scope remains required', () => {
  assert.equal(isReadyForCases({ node: 'QA 测试', casesPublished: true }), false);
  assert.equal(isReadyForCases({ frontendVersion: SCOPE.version, frontendUrl: 'https://example.test', casesPublished: true, caseAssigneeId: 'other' }), false);
  const ready = { frontendVersion: SCOPE.version, frontendUrl: 'https://example.test', casesPublished: true, caseAssigneeId: SCOPE.ownerId, frontendNodeCompleted: true };
  assert.equal(isReadyForCases(ready), true);
  assert.equal(isReadyForCases({ ...ready, frontendNodeCompleted: false }), false);
  assert.equal(isReadyForCases({ ...ready, frontendDeployedToTest: false }), true, 'legacy deployment evidence does not add a separate frontend gate');
  assert.equal(isReadyForCases({ ...ready, casesPublished: false }), false);
  if (SCOPE.ownerId) assert.equal(isReadyForCases({ ...ready, caseAssigneeId: 'other' }), false);
  assert.equal(isReadyForCases({ ...ready, frontendUrl: '' }), false);
  assert.equal(isReadyForCases({ ...ready, frontendVersion: '20261026' }), false);
  assert.equal(isReadyForCases({...ready,frontendVersion:'20261123'},'20261123'),true);
  assert.equal(isReadyForCases(ready,'20261123'),false,'a new iteration cannot reuse the previous frontend node');
});

test('progress keeps review gaps and partial PC work visible, while confirmed completion counts all steps', () => {
  const partial = withProgress(requirement({ category: 'testing', steps: {
    sync: { status: 'done', evidence: '项目已核对' },
    deploy: { status: 'done', evidence: '已有部署记录' },
    review: { status: 'pending' }, cases: { status: 'running' },
  } }));
  assert.equal(partial.progress.completed, 2);
  assert.equal(partial.steps.find(step => step.key === 'review').status, 'pending');
  const complete = withProgress(requirement({ category: 'waiting', completionSource: 'user_confirmation',
    steps: Object.fromEntries(STEPS.map(step => [step.key, { status: 'done', evidence: '用户确认全部完成' }])) }));
  assert.equal(complete.category, 'completed');
  assert.equal(complete.progress.percent, 100);
  const summary = summarizeProgress([partial, complete]);
  assert.equal(summary.completedSteps, STEPS.length + 2);
  assert.equal(summary.totalSteps, STEPS.length * 2);
  assert.equal(summary.percent, Math.round(((STEPS.length + 2) / (STEPS.length * 2)) * 100));
  assert.equal(summary.testing, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.waiting, 0);
  assert.equal(summarizeProgress([]).percent, 0);
});

test('Codex integration reads through the actual WebSocket protocol and rejects execution methods', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'workbench-ws-'));
  const socket = join(directory, 'control.sock');
  const server = http.createServer();
  const websocket = new WebSocketServer({ server });
  const methods = [];
  websocket.on('connection', ws => ws.on('message', raw => {
    const message = JSON.parse(raw);
    assert.ok(message.params && typeof message.params === 'object');
    methods.push(message.method);
    if (!message.id) return;
    ws.send(JSON.stringify({ id: message.id, result: message.method === 'thread/read' ? { thread: { id: existingThread, name: '原会话' } } : { data: [] } }));
  }));
  await new Promise(resolve => server.listen(socket, resolve));
  const reader = new CodexReader(socket);
  try {
    await reader.connect();
    const result = await reader.request('thread/read', { threadId: existingThread, includeTurns: false });
    assert.equal(result.thread.id, existingThread);
    await assert.rejects(reader.request('turn/start', { threadId: existingThread }), /仅开放读取/);
    assert.deepEqual(methods, ['initialize', 'initialized', 'thread/read']);
  } finally {
    reader.close();
    for (const client of websocket.clients) client.terminate();
    await new Promise(resolve => websocket.close(resolve));
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('local API exposes persisted progress and never forwards arbitrary execution requests', async () => {
  const store = new Store(':memory:'); store.import([requirement()]);
  let probes = 0;
  const app = createWorkbench({ store, probe: async () => { probes++; return [{ id: 'codex', status: 'partial' }]; } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const initial = await fetch(`${base}/api/overview`).then(response => response.json());
    assert.equal(initial.items[0].progress.completed, 1);
    assert.equal(initial.mode, 'manual_client_continuation');
    assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers: { Origin: 'https://foreign.test' } })).status, 403);
    assert.equal(probes, 0);
    const refreshed = await fetch(`${base}/api/refresh`, { method: 'POST', headers: { Origin: base } }).then(response => response.json());
    assert.equal(refreshed.connections[0].status, 'partial'); assert.equal(probes, 1);
    assert.equal((await fetch(`${base}/api/execute`, { method: 'POST', headers: { Origin: base } })).status, 404);
    assert.equal((await fetch(`${base}/.local/workbench.sqlite`)).status, 404);
    const page = await fetch(base);
    assert.ok(page.headers.get('content-security-policy').includes("script-src 'self'"));
  } finally { await new Promise(resolve => app.server.close(resolve)); store.close(); }
});
