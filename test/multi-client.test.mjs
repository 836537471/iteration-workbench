import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { resolveRequirementClient } from '../lib/client-providers.mjs';
import {
  AntigravityActivityReader,
  QoderActivityReader,
  MultiClientActivityReader,
  inspectQoderSessionTail,
} from '../lib/client-activity.mjs';
import { ConversationDrafts, DraftThreadReader } from '../lib/conversation-drafts.mjs';
import { Continuation } from '../lib/continuation.mjs';
import { TokenUsageReader } from '../lib/token-usage.mjs';
import { createMenuBridge } from '../lib/menubar-bridge.mjs';
import { createWorkbench } from '../server.mjs';

const baseReq = (id, overrides = {}) => ({
  id,
  title: `需求-${id}`,
  version: '20261123',
  ownerId: SCOPE.ownerId,
  category: 'waiting',
  currentStep: '等待关联原会话',
  source: { url: `https://project.feishu.cn/xlb/story/detail/${id}`, recordedAt: '2026-11-23T00:00:00Z' },
  steps: { sync: { status: 'done', evidence: '已读取需求' } },
  ...overrides,
});

test('Store persists activeClient setting and preserves per-requirement threadClient across re-imports', () => {
  const store = new Store(':memory:');
  try {
    assert.equal(store.getClient(), 'codex');
    assert.equal(store.setClient('antigravity'), 'antigravity');
    assert.equal(store.getClient(), 'antigravity');
    assert.equal(store.setClient('qoder'), 'qoder');
    assert.throws(() => store.setClient('unknown'), /不支持/);

    const codexThread = randomUUID();
    const agyThread = randomUUID();
    const qoderThread = randomUUID();
    store.import([
      baseReq('7100000001', { threadId: codexThread }),
      baseReq('7100000002', { threadId: agyThread, threadClient: 'antigravity' }),
      baseReq('7100000003', { threadId: qoderThread, threadClient: 'qoder' }),
    ]);
    assert.equal(resolveRequirementClient(store.get('7100000001')), 'codex');
    assert.equal(resolveRequirementClient(store.get('7100000002')), 'antigravity');
    assert.equal(resolveRequirementClient(store.get('7100000003')), 'qoder');

    // Re-importing without threadClient preserves existing per-requirement client attribution.
    store.import([baseReq('7100000002', { title: '需求更新标题' })]);
    assert.equal(store.get('7100000002').threadClient, 'antigravity');
    assert.equal(store.get('7100000002').threadId, agyThread);
  } finally {
    store.close();
  }
});

test('Antigravity and Qoder activity readers monitor running/idle/stale states read-only and merge in MultiClientActivityReader', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-multi-act-'));
  const agyHome = join(root, 'antigravity');
  const qoderHome = join(root, 'qoder');
  const now = Date.parse('2026-11-23T06:20:00Z');
  const agyId = randomUUID();
  const qoderId = randomUUID();
  try {
    await mkdir(join(agyHome, 'brain', agyId, '.system_generated/logs'), { recursive: true });
    const agyDb = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
    agyDb.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, not_fully_idle INTEGER,
      killed INTEGER, last_modified_time TEXT, last_user_input_time TEXT, parent_conversation_id TEXT
    )`);
    agyDb.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?)')
      .run(agyId, 'AGY 需求会话', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, '2026-11-23 06:19:45+00:00', '2026-11-23 06:19:00+00:00', '');
    agyDb.close();

    const qoderProj = join(qoderHome, 'projects', '-Users-test-workspace-erp');
    await mkdir(qoderProj, { recursive: true });
    const qoderFile = join(qoderProj, `${qoderId}.jsonl`);
    await writeFile(qoderFile, [
      JSON.stringify({ type: 'user', sessionId: qoderId, timestamp: '2026-11-23T06:19:30Z', humanInput: { text: '开始处理需求' } }),
      JSON.stringify({ type: 'assistant', sessionId: qoderId, timestamp: '2026-11-23T06:19:50Z', message: { stop_reason: 'tool_use' } }),
    ].join('\n') + '\n');
    await utimes(qoderFile, new Date(now - 5000), new Date(now - 5000));

    const agyReq = baseReq('7100000010', { threadId: agyId, threadClient: 'antigravity' });
    const qoderReq = baseReq('7100000011', { threadId: qoderId, threadClient: 'qoder' });

    const agyReader = new AntigravityActivityReader({ antigravityHome: agyHome, now: () => now, cacheMs: 0 });
    const qoderReader = new QoderActivityReader({ qoderHome, now: () => now, cacheMs: 0 });
    const multi = new MultiClientActivityReader({
      codexReader: { read: () => ({ status: 'unavailable', threads: [], checkedAt: new Date(now).toISOString() }) },
      antigravityReader: agyReader,
      qoderReader,
      now: () => now,
    });

    const snapshot = multi.read([agyReq, qoderReq], 'antigravity');
    assert.equal(snapshot.status, 'available');
    assert.equal(snapshot.activeClient, 'antigravity');
    assert.equal(snapshot.runningCount, 2);
    const agyThread = snapshot.threads.find((t) => t.threadId === agyId);
    const qoderThread = snapshot.threads.find((t) => t.threadId === qoderId);
    assert.equal(agyThread.status, 'running');
    assert.equal(agyThread.client, 'antigravity');
    assert.equal(agyThread.label, 'Antigravity 正在执行');
    assert.equal(qoderThread.status, 'running');
    assert.equal(qoderThread.client, 'qoder');
    assert.equal(qoderThread.label, 'Qoder 正在执行');

    // Even when Qoder has no bound requirement and is not the activeClient, its unlinked running session is still counted.
    const unlinkedSnapshot = multi.read([agyReq], 'antigravity');
    assert.equal(unlinkedSnapshot.runningCount, 2);
    assert.ok(unlinkedSnapshot.threads.some((t) => t.threadId === qoderId && t.status === 'running' && t.requirementId === null));

    const idleCheck = inspectQoderSessionTail(
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-23T06:19:55Z', message: { stop_reason: 'end_turn' } }),
      now - 5000,
      now,
    );
    assert.equal(idleCheck.status, 'idle');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('AntigravityActivityReader rolls active child/grandchild subagents up to root without double counting or false-positive stale not_fully_idle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-agy-subagent-'));
  const agyHome = join(root, 'antigravity');
  const now = Date.parse('2026-11-30T02:05:00Z');
  const waitingParentId = randomUUID();
  const activeChildId = randomUUID();
  const activeGrandchildId = randomUUID();
  const bothRunningParentId = randomUUID();
  const bothRunningChildId = randomUUID();
  const staleNotFullyIdleId = randomUUID();
  try {
    await mkdir(join(agyHome, 'brain', activeGrandchildId, '.system_generated/logs'), { recursive: true });
    const gcTranscript = join(agyHome, 'brain', activeGrandchildId, '.system_generated/logs/transcript.jsonl');
    await writeFile(gcTranscript, '{"step_index":1}\n');
    await utimes(gcTranscript, new Date(now - 5000), new Date(now - 5000));

    const agyDb = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
    agyDb.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, not_fully_idle INTEGER,
      killed INTEGER, last_modified_time TEXT, last_user_input_time TEXT, parent_conversation_id TEXT
    )`);
    const ins = agyDb.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?)');
    // 1. Parent is IDLE (not_fully_idle=1) while grandchild subagent is actively RUNNING (fresh transcript mtime).
    ins.run(waitingParentId, '父任务等子代理', 'CASCADE_RUN_STATUS_IDLE', 1, 0, '2026-11-30 01:45:00+00:00', '2026-11-30 01:25:00+00:00', '');
    ins.run(activeChildId, '', 'CASCADE_RUN_STATUS_IDLE', 1, 0, '2026-11-30 01:55:00+00:00', '0001-01-01 00:00:00+00:00', waitingParentId);
    ins.run(activeGrandchildId, '', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, '2026-11-30 01:57:00+00:00', '0001-01-01 00:00:00+00:00', activeChildId);
    // 2. Both parent and child are RUNNING: should only count once (as the root parent).
    ins.run(bothRunningParentId, '父子同时运行', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, '2026-11-30 02:04:50+00:00', '2026-11-30 02:00:00+00:00', '');
    ins.run(bothRunningChildId, '', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, '2026-11-30 02:04:55+00:00', '0001-01-01 00:00:00+00:00', bothRunningParentId);
    // 3. Stale not_fully_idle=1 with NO running child: must NOT false-positive as running.
    ins.run(staleNotFullyIdleId, '历史遗留非空闲', 'CASCADE_RUN_STATUS_IDLE', 1, 0, '2026-11-30 01:30:00+00:00', '2026-11-30 01:20:00+00:00', '');
    agyDb.close();

    const reader = new AntigravityActivityReader({ antigravityHome: agyHome, now: () => now, cacheMs: 0 });
    const req = baseReq('7100000099', { threadId: staleNotFullyIdleId, threadClient: 'antigravity' });
    const res = reader.read([req]);
    const running = res.threads.filter((t) => t.status === 'running');
    assert.equal(running.length, 2);
    const parentThread = running.find((t) => t.threadId === waitingParentId);
    assert.ok(parentThread, 'Parent waiting on running grandchild must be marked running');
    assert.equal(parentThread.title, '父任务等子代理');
    assert.ok(parentThread.label.includes('子代理执行中'));
    assert.ok(running.some((t) => t.threadId === bothRunningParentId), 'Both-running parent counted once');
    assert.ok(!running.some((t) => t.threadId === bothRunningChildId || t.threadId === activeGrandchildId), 'Child subagents never emitted as duplicate top-level tasks');
    const staleThread = res.threads.find((t) => t.threadId === staleNotFullyIdleId);
    assert.equal(staleThread.status, 'idle');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Drafts prepare and auto-bind Antigravity and Qoder sessions by exact marker without calling Codex rename', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-multi-draft-'));
  const agyHome = join(root, 'antigravity');
  const qoderHome = join(root, 'qoder');
  const store = new Store(':memory:');
  try {
    store.import([baseReq('7100000020'), baseReq('7100000021')]);
    const renameCalls = [];
    const reader = new DraftThreadReader({ codexHome: join(root, 'codex'), antigravityHome: agyHome, qoderHome });
    const drafts = new ConversationDrafts(store, { async rename(...args) { renameCalls.push(args); } }, {
      reader,
      now: () => '2026-11-23T06:00:00Z',
    });

    // Antigravity draft + binding
    store.setClient('antigravity');
    const agyDraft = drafts.prepare('7100000020', randomUUID());
    assert.equal(agyDraft.client, 'antigravity');
    assert.equal(agyDraft.url, 'antigravity://');
    const agyConvId = randomUUID();
    await mkdir(join(agyHome, 'brain', agyConvId, '.system_generated/logs'), { recursive: true });
    await writeFile(
      join(agyHome, 'brain', agyConvId, '.system_generated/logs/transcript.jsonl'),
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T06:00:10Z', content: agyDraft.prompt }) + '\n',
    );
    const agyDb = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
    agyDb.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, last_modified_time TEXT, last_user_input_time TEXT, parent_conversation_id TEXT
    )`);
    agyDb.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?)')
      .run(agyConvId, '需求-7100000020', 'CASCADE_RUN_STATUS_IDLE', '2026-11-23 06:00:12+00:00', '2026-11-23 06:00:10+00:00', '');
    agyDb.close();

    await drafts.sync();
    assert.equal(store.get('7100000020').threadId, agyConvId);
    assert.equal(store.get('7100000020').threadClient, 'antigravity');
    assert.equal(drafts.get('7100000020').status, 'bound');
    assert.equal(renameCalls.length, 0);

    // Antigravity draft binding also works directly from brain transcript.jsonl before conversation_summaries.db catches up
    store.import([baseReq('7100000022')]);
    const agyDraftDirect = drafts.prepare('7100000022', randomUUID());
    const agyDirectId = randomUUID();
    const directFile = join(agyHome, 'brain', agyDirectId, '.system_generated/logs/transcript.jsonl');
    await mkdir(join(agyHome, 'brain', agyDirectId, '.system_generated/logs'), { recursive: true });
    await writeFile(
      directFile,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T06:00:20Z', content: agyDraftDirect.prompt }) + '\n',
    );
    await utimes(directFile, new Date('2026-11-23T06:00:20Z'), new Date('2026-11-23T06:00:20Z'));
    await drafts.sync();
    assert.equal(store.get('7100000022').threadId, agyDirectId);
    assert.equal(store.get('7100000022').threadClient, 'antigravity');
    assert.equal(drafts.get('7100000022').status, 'bound');

    // Qoder draft + binding
    store.setClient('qoder');
    const qoderDraft = drafts.prepare('7100000021', randomUUID());
    assert.equal(qoderDraft.client, 'qoder');
    assert.equal(qoderDraft.url, 'qoder-app://');
    const qoderSessionId = randomUUID();
    const qoderProj = join(qoderHome, 'projects', '-Users-test-workspace-som');
    await mkdir(qoderProj, { recursive: true });
    const qoderFile = join(qoderProj, `${qoderSessionId}.jsonl`);
    await writeFile(qoderFile, JSON.stringify({
      type: 'user',
      sessionId: qoderSessionId,
      timestamp: '2026-11-23T06:01:00Z',
      humanInput: { text: qoderDraft.prompt },
    }) + '\n');
    await utimes(qoderFile, new Date('2026-11-23T06:01:05Z'), new Date('2026-11-23T06:01:05Z'));

    await drafts.sync();
    assert.equal(store.get('7100000021').threadId, qoderSessionId);
    assert.equal(store.get('7100000021').threadClient, 'qoder');
    assert.equal(drafts.get('7100000021').status, 'bound');
    assert.equal(renameCalls.length, 0);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Continuation routes Antigravity and Qoder to manual_open while checking busy state, without touching Codex bridge', async () => {
  const store = new Store(':memory:');
  const agyId = randomUUID();
  let codexCalls = 0;
  let running = false;
  try {
    store.import([baseReq('7100000030', { threadId: agyId, threadClient: 'antigravity', threadTitle: 'AGY原会话' })]);
    const continuation = new Continuation(
      store,
      { readThread: async () => { codexCalls++; return {}; }, send: async () => { codexCalls++; return {}; } },
      { activityReader: { read: () => ({ status: 'available', threads: [{ threadId: agyId, client: 'antigravity', status: running ? 'running' : 'idle', title: 'AGY原会话' }] }) } },
    );
    running = true;
    await assert.rejects(continuation.start('7100000030', randomUUID()), (err) => err.code === 'THREAD_BUSY');
    running = false;
    const receipt = await continuation.start('7100000030', randomUUID());
    assert.equal(receipt.status, 'manual_open');
    assert.equal(receipt.client, 'antigravity');
    assert.equal(receipt.url, 'antigravity://');
    assert.ok(receipt.prompt.includes('7100000030'));
    assert.equal(codexCalls, 0);
  } finally {
    store.close();
  }
});

test('TokenUsageReader aggregates Antigravity transcript tokens, subagents, USD cost and Qoder credits without requiring Codex SQLite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-multi-usage-'));
  const agyHome = join(root, 'antigravity');
  const qoderHome = join(root, 'qoder');
  const cacheDir = join(root, 'cache');
  const agyId = randomUUID();
  const agyChildId = randomUUID();
  const qoderId = randomUUID();
  const reader = new TokenUsageReader({
    codexHome: join(root, 'missing-codex'),
    antigravityHome: agyHome,
    qoderHome,
    powertoolsDir: join(root, 'missing-powertools'),
    directory: cacheDir,
    refreshMs: 0,
  });
  try {
    await mkdir(join(agyHome, 'brain', agyId, '.system_generated/logs'), { recursive: true });
    await writeFile(join(agyHome, 'brain', agyId, '.system_generated/logs/transcript.jsonl'), [
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-23T06:00:00Z', model: 'Gemini 4 Neon (High)', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 200 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-23T06:01:00Z', model: 'Gemini 4 Neon (High)', input_tokens: 500, cache_read_tokens: 1000, output_tokens: 50 }),
    ].join('\n') + '\n');

    await mkdir(join(agyHome, 'brain', agyChildId, '.system_generated/logs'), { recursive: true });
    await writeFile(join(agyHome, 'brain', agyChildId, '.system_generated/logs/transcript.jsonl'), [
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-23T06:02:00Z', model: 'Gemini 4 Hydrogen (High)', input_tokens: 2000, cache_read_tokens: 10000, output_tokens: 400 }),
    ].join('\n') + '\n');

    const summaryDb = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
    summaryDb.exec(`CREATE TABLE conversation_summaries(
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT
    )`);
    summaryDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(agyId, null);
    summaryDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(agyChildId, agyId);
    summaryDb.close();

    await mkdir(join(qoderHome, 'projects', '-Users-test-workspace-app'), { recursive: true });
    await writeFile(join(qoderHome, 'projects', '-Users-test-workspace-app', `${qoderId}.jsonl`), [
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-23T06:05:00Z', message: { usage: { request_id: 'r1', input_tokens: 0, output_tokens: 0, credits: 12.5 } } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-23T06:05:01Z', message: { usage: { request_id: 'r1', input_tokens: 0, output_tokens: 0, credits: 12.5 } } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-23T06:06:00Z', message: { usage: { request_id: 'r2', input_tokens: 0, output_tokens: 0, credits: 7.5 } } }),
    ].join('\n') + '\n');

    const items = [
      baseReq('7100000040', { threadId: agyId, threadClient: 'antigravity' }),
      baseReq('7100000041', { threadId: qoderId, threadClient: 'qoder' }),
    ];
    reader.read(items);
    await reader.pending;
    const agyUsage = reader.cached.items['7100000040'];
    assert.equal(agyUsage.client, 'antigravity');
    // Root: uncached 1500 + cacheRead 5000 + output 250 = 6750; Child: uncached 2000 + cacheRead 10000 + output 400 = 12400
    assert.equal(agyUsage.usage.inputTokens, 18500);
    assert.equal(agyUsage.usage.cachedInputTokens, 15000);
    assert.equal(agyUsage.usage.outputTokens, 650);
    assert.equal(agyUsage.usage.totalTokens, 19150);
    assert.equal(agyUsage.primaryTotalTokens, 6750);
    assert.equal(agyUsage.descendantThreads, 1);
    assert.equal(agyUsage.requests, 3);
    // Cost: Neon (1500*3 + 5000*0.15 + 250*15)/1e6 = 0.009; Hydrogen (2000*1.5 + 10000*0.075 + 400*7.5)/1e6 = 0.00675; Total = 0.01575
    assert.ok(agyUsage.cost);
    assert.equal(agyUsage.cost.pricedRequests, 3);
    assert.equal(agyUsage.cost.unpricedRequests, 0);
    assert.equal(agyUsage.cost.estimatedUSD, 0.01575);
    assert.equal(agyUsage.cost.inputUSD, 0.0075);
    assert.equal(agyUsage.cost.cachedInputUSD, 0.0015);
    assert.equal(agyUsage.cost.outputUSD, 0.00675);
    assert.equal(agyUsage.cost.model, 'Gemini 4 Neon / Gemini 4 Hydrogen');

    const qoderUsage = reader.cached.items['7100000041'];
    assert.equal(qoderUsage.client, 'qoder');
    assert.equal(qoderUsage.credits, 20);
    assert.equal(qoderUsage.requests, 2);
  } finally {
    await reader.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('MenuBridge IPC and Web API support switching activeClient between codex, antigravity and qoder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-multi-ipc-'));
  const sockPath = join(dir, 'bridge.sock');
  const store = new Store(':memory:');
  store.import([baseReq('7100000050')]);
  const prober = () => [
    { id: 'codex', name: 'Codex', shortName: 'Codex', appName: 'ChatGPT', appPath: null, installed: true, dataAvailable: true, capabilities: {}, detail: 'ok' },
    { id: 'antigravity', name: 'Antigravity', shortName: 'AGY', appName: 'Antigravity', appPath: '/Applications/Antigravity.app', installed: true, dataAvailable: true, capabilities: {}, detail: 'ok' },
    { id: 'qoder', name: 'Qoder', shortName: 'Qoder', appName: 'Qoder', appPath: '/Applications/Qoder.app', installed: true, dataAvailable: true, capabilities: {}, detail: 'ok' },
  ];
  const bridgeApp = createMenuBridge({
    store,
    token: 'tok',
    activityReader: { read: (_items, active) => ({ status: 'available', activeClient: active, threads: [] }) },
    draftReader: { find: () => ({}) },
    clientProber: prober,
  });
  const webApp = createWorkbench({ store, probe: async () => [], activityReader: { read: (_items, active) => ({ status: 'available', activeClient: active, threads: [] }) }, clientProber: prober });
  await new Promise((resolve) => bridgeApp.server.listen(sockPath, resolve));
  await new Promise((resolve) => webApp.server.listen(0, '127.0.0.1', resolve));
  const webBase = `http://127.0.0.1:${webApp.server.address().port}`;
  const ipc = (payload) => new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let out = '';
    socket.on('error', reject);
    socket.on('data', (c) => { out += c; });
    socket.on('end', () => resolve(JSON.parse(out)));
    socket.on('connect', () => socket.write(JSON.stringify({ token: 'tok', ...payload }) + '\n'));
  });
  try {
    assert.equal((await ipc({ action: 'setClient', client: 'antigravity' })).result.activeClient, 'antigravity');
    assert.equal((await ipc({ action: 'snapshot' })).result.activeClient, 'antigravity');
    assert.equal((await ipc({ action: 'checkClient', client: 'antigravity' })).result.available, true);
    assert.equal((await ipc({ action: 'setClient', client: 'invalid' })).code, 'INVALID_REQUEST');

    const webSwitch = await fetch(`${webBase}/api/client`, {
      method: 'POST',
      headers: { Origin: webBase, 'Content-Type': 'application/json' },
      body: JSON.stringify({ client: 'qoder' }),
    });
    assert.equal(webSwitch.status, 200);
    assert.equal((await webSwitch.json()).activeClient, 'qoder');
    const overview = await fetch(`${webBase}/api/overview`).then((r) => r.json());
    assert.equal(overview.activeClient, 'qoder');
  } finally {
    await bridgeApp.close();
    await new Promise((resolve) => webApp.server.close(resolve));
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
