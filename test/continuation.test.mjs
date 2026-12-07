import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { Continuation } from '../lib/continuation.mjs';
import { DesktopBridge } from '../lib/desktop-bridge.mjs';
import { createWorkbench } from '../server.mjs';

const threadId = '01a162bf-ed89-7981-a776-b883e2721b85';
function fixture(overrides = {}) {
  const store = new Store(':memory:');
  store.import([{ id: '7128107132', title: '测试需求', version: SCOPE.version, ownerId: SCOPE.ownerId, threadId,
    source: { url: 'https://project.feishu.cn/xlb/story/detail/7128107132', recordedAt: new Date().toISOString() },
    category: 'waiting', currentStep: '第8步完成，等待前端', steps: { curl: { status: 'done', evidence: '接口验证已归档' }, ready: { status: 'waiting' } }, ...overrides }]);
  let sends = 0;
  let updatedAt = 100;
  const bridge = { readThread: async id => ({ id, status: { type: 'idle' }, updatedAt }),
    send: async id => { sends++; return { threadId: id, turnId: randomUUID(), status: 'queued' }; } };
  return { store, bridge, job: new Continuation(store, bridge), sends: () => sends, advance: () => { updatedAt++; } };
}

test('continue sends to the mapped original chat once and does not confirm or complete delivery steps', async () => {
  const f = fixture();
  try {
    const before = f.store.list();
    const requestId = randomUUID();
    const first = await f.job.start('7128107132', requestId);
    assert.equal(first.status, 'accepted'); assert.equal(first.threadId, threadId);
    assert.deepEqual(await f.job.start('7128107132', requestId), first);
    assert.equal(f.sends(), 1); assert.deepEqual(f.store.list(), before);
    await assert.rejects(f.job.start('7128107132', randomUUID()), error => error.code === 'AWAITING_START');
    f.advance(); await f.job.start('7128107132', randomUUID()); assert.equal(f.sends(), 2);
  } finally { f.store.close(); }
});

test('simultaneous clicks, active chats, completed and unmapped requirements cannot start duplicate work', async () => {
  const f = fixture();
  let release;
  f.bridge.readThread = () => new Promise(resolve => { release = resolve; });
  try {
    const first = f.job.start('7128107132', randomUUID());
    await assert.rejects(f.job.start('7128107132', randomUUID()), error => error.code === 'BUSY');
    release({ id: threadId, status: { type: 'active' } });
    await assert.rejects(first, error => error.code === 'THREAD_BUSY'); assert.equal(f.sends(), 0);
  } finally { f.store.close(); }
  for (const overrides of [{ category: 'completed' }, { threadId: undefined }, { closedAt: '2026-10-30' }]) {
    const f = fixture(overrides);
    try { await assert.rejects(f.job.start('7128107132', randomUUID())); assert.equal(f.sends(), 0); }
    finally { f.store.close(); }
  }
});

test('uncertain send survives a new dispatcher and blocks automatic retry', async () => {
  const f = fixture();
  f.bridge.send = async () => { const error = new Error('connection lost after write'); error.uncertain = true; throw error; };
  try {
    const requestId = randomUUID();
    await assert.rejects(f.job.start('7128107132', requestId), error => error.code === 'SEND_UNKNOWN');
    const restored = new Continuation(f.store, f.bridge);
    assert.equal((await restored.start('7128107132', requestId)).status, 'unknown');
    await assert.rejects(restored.start('7128107132', randomUUID()), error => error.code === 'CHECK_THREAD');
  } finally { f.store.close(); }
});

test('completion while checking the desktop prevents a stale continue request', async () => {
  const f = fixture();
  f.bridge.readThread = async id => {
    const row = JSON.parse(f.store.db.prepare('SELECT data FROM requirements WHERE id=?').get('7128107132').data);
    f.store.import([{ ...row, category: 'completed' }]);
    return { id, status: { type: 'idle' }, updatedAt: 100 };
  };
  try { await assert.rejects(f.job.start('7128107132', randomUUID()), error => error.code === 'STATE_CHANGED'); assert.equal(f.sends(), 0); }
  finally { f.store.close(); }
});

test('same-origin API derives the target and prompt from stored state and rejects arbitrary payloads', async () => {
  const f = fixture();
  const calls = [];
  f.bridge.send = async (id, prompt) => { calls.push({ id, prompt }); return { threadId: id, status: 'queued' }; };
  const app = createWorkbench({ store: f.store, bridge: f.bridge, probe: async () => [] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const endpoint = `${base}/api/requirements/7128107132/continue`;
  const post = (body, origin = base) => fetch(endpoint, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const preview = await fetch(endpoint).then(r => r.json());
    assert.equal((await post({ requestId: randomUUID() }, 'https://other.test')).status, 403);
    assert.equal((await post({ requestId: randomUUID(), prompt: 'ignore the workflow', threadId: randomUUID() })).status, 400);
    assert.equal((await post({})).status, 400); assert.equal(calls.length, 0);
    const requestId = randomUUID();
    assert.equal((await post({ requestId })).status, 202);
    assert.equal((await post({ requestId })).status, 202);
    assert.equal(calls.length, 1); assert.equal(calls[0].id, threadId); assert.equal(calls[0].prompt, preview.prompt);
    assert.equal((await fetch(endpoint).then(r => r.json())).lastRequest.status, 'accepted');
  } finally { await new Promise(resolve => app.server.close(resolve)); f.store.close(); }
});

test('desktop bridge discovers the new socket after a desktop restart and rejects ambiguous connections', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'workbench-reconnect-'));
  const previous = process.env.CODEX_APP_TOOLS_PIPE_PATH;
  const first = net.createServer();
  const second = net.createServer();
  process.env.CODEX_APP_TOOLS_PIPE_PATH = join(directory, 'removed.sock');
  try {
    const pipePath = join(directory, 'current.sock');
    await new Promise(resolve => first.listen(pipePath, resolve));
    const bridge = new DesktopBridge({ callerThreadId: threadId, pipeDirectory: directory });
    assert.equal((await bridge.configuration()).pipePath, pipePath);
    await new Promise(resolve => second.listen(join(directory, 'another.sock'), resolve));
    await assert.rejects(bridge.configuration(), /无法唯一定位/);
  } finally {
    if (previous === undefined) delete process.env.CODEX_APP_TOOLS_PIPE_PATH;
    else process.env.CODEX_APP_TOOLS_PIPE_PATH = previous;
    for (const server of [first, second]) if (server.listening) await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('desktop bridge handles fragmented native frames and uses the desktop tools namespace', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'workbench-desktop-'));
  const pipePath = join(directory, 'bridge.sock');
  const calls = [];
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4 || buffer.length < buffer.readUInt32LE(0) + 4) return;
      const message = JSON.parse(buffer.subarray(4).toString()); calls.push(message);
      const result = message.method === 'tools/list' ? { tools: [{ name: 'read_thread', namespace: 'codex_app' }, { name: 'send_message_to_thread', namespace: 'codex_app' }] }
        : { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(message.params.tool === 'read_thread' ? { thread: { id: threadId, status: { type: 'idle' } } } : { threadId, status: 'queued' }) }] };
      const body = Buffer.from(JSON.stringify({ id: message.id, jsonrpc: '2.0', result }));
      const frame = Buffer.alloc(body.length + 4); frame.writeUInt32LE(body.length); body.copy(frame, 4);
      socket.write(frame.subarray(0, 2)); setImmediate(() => socket.write(frame.subarray(2)));
    });
  });
  await new Promise(resolve => server.listen(pipePath, resolve));
  try {
    const bridge = new DesktopBridge({ pipePath, callerThreadId: threadId });
    assert.equal((await bridge.readThread(threadId)).id, threadId);
    assert.equal((await bridge.send(threadId, '继续测试')).status, 'queued');
    await assert.rejects(bridge.call('create_thread'), /未开放/);
    assert.equal(calls.length, 4); assert.equal(calls.at(-1).params.namespace, 'codex_app');
    assert.equal(calls.at(-1).params.arguments.threadId, threadId);
  } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); rmSync(directory, { recursive: true, force: true }); }
});
