import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { createMenuBridge } from '../lib/menubar-bridge.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';
import {
  analyzeChangedFiles,
  checkWorkbenchUpdate,
  readSelfUpdateStatus,
  startSelfUpdate,
} from '../lib/self-update.mjs';

test('analyzeChangedFiles distinguishes hot backend reload vs native App rebuild', () => {
  const hot = analyzeChangedFiles(['lib/release-monitor.mjs', 'test/release-monitor.test.mjs']);
  assert.equal(hot.needsRebuildApp, false);
  assert.equal(hot.needsNpmInstall, false);

  const ui = analyzeChangedFiles(['native/MenuBar/App.swift', 'lib/menubar-bridge.mjs']);
  assert.equal(ui.needsRebuildApp, true);

  const wf = analyzeChangedFiles(['lib/workflow.mjs']);
  assert.equal(wf.needsRebuildApp, true);

  const deps = analyzeChangedFiles(['package.json', 'package-lock.json']);
  assert.equal(deps.needsNpmInstall, true);
  assert.equal(deps.needsRebuildApp, false);

  // Monorepo (xlb-ai-kit/workbench/) prefix compatibility
  const monoUi = analyzeChangedFiles(['workbench/native/MenuBar/App.swift', 'workbench/lib/menubar-bridge.mjs'], { platform: 'darwin' });
  assert.equal(monoUi.needsRebuildApp, true);
  const monoDeps = analyzeChangedFiles(['workbench/package.json'], { platform: 'darwin' });
  assert.equal(monoDeps.needsNpmInstall, true);
});

test('checkWorkbenchUpdate & startSelfUpdate guard dirty worktrees and launch detached updater', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-update-'));
  await mkdir(join(dir, 'scripts'), { recursive: true });
  await writeFile(join(dir, 'scripts/self-update.sh'), '#!/bin/zsh\nexit 0\n');

  let dirtyText = '';
  let behindCount = '2';
  const execFn = async (file, args) => {
    assert.equal(file, 'git');
    if (args[0] === 'fetch') return { stdout: '', stderr: '' };
    if (args[0] === 'symbolic-ref') return { stdout: 'main\n', stderr: '' };
    if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { stdout: '1111111\n', stderr: '' };
    if (args[0] === 'rev-parse') return { stdout: '2222222\n', stderr: '' };
    if (args[0] === 'rev-list' && args[2].startsWith('HEAD..')) return { stdout: `${behindCount}\n`, stderr: '' };
    if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
    if (args[0] === 'status') return { stdout: dirtyText, stderr: '' };
    if (args[0] === 'log') return { stdout: '2222222 feat: new UI\n1aaaa11 fix: bug\n', stderr: '' };
    if (args[0] === 'diff') return { stdout: 'native/MenuBar/App.swift\nlib/self-update.mjs\n', stderr: '' };
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  };

  try {
    const check = await checkWorkbenchUpdate({ rootDir: dir, execFn });
    assert.equal(check.updateAvailable, true);
    assert.equal(check.behindCount, 2);
    assert.equal(check.needsRebuildApp, true);
    assert.equal(check.canFastForward, true);
    assert.equal(check.commits.length, 2);

    // Dirty tree must be rejected before launching updater
    dirtyText = ' M lib/wb-cli.mjs\n';
    await assert.rejects(
      startSelfUpdate({ rootDir: dir, execFn }),
      /未提交修改/,
    );
    dirtyText = '';

    let spawned = null;
    let unrefCalled = false;
    const started = await startSelfUpdate({
      rootDir: dir,
      execFn,
      spawnFn: (cmd, args, opts) => {
        spawned = { cmd, args, opts };
        return { pid: 43210, unref() { unrefCalled = true; } };
      },
      pidCheck: () => false,
    });
    assert.equal(started.accepted, true);
    assert.equal(spawned.cmd, 'zsh');
    assert.equal(spawned.opts.detached, true);
    assert.equal(unrefCalled, true);

    // Concurrent click while PID is alive returns alreadyRunning instead of spawning a second updater
    const statusLive = readSelfUpdateStatus(dir, { pidCheck: (pid) => pid === 43210 });
    assert.equal(statusLive.status, 'running');
    const second = await startSelfUpdate({
      rootDir: dir,
      execFn,
      pidCheck: (pid) => pid === 43210,
    });
    assert.equal(second.accepted, false);
    assert.equal(second.alreadyRunning, true);

    // Dead PID transitions stale running status into interrupted failure
    const statusDead = readSelfUpdateStatus(dir, { pidCheck: () => false });
    assert.equal(statusDead.status, 'failed');
    assert.equal(statusDead.step, 'interrupted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wb self-update CLI and menubar bridge checkUpdate/runSelfUpdate route cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-update-ipc-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const store = new Store(dbPath);
  const sockPath = join(dir, 'bridge.sock');

  const fakeCheck = {
    checkedAt: '2026-12-09T06:00:00Z',
    branch: 'main',
    currentBranch: 'main',
    currentCommit: '8dbafe4',
    remoteCommit: '9abcdef',
    behindCount: 1,
    aheadCount: 0,
    updateAvailable: true,
    dirty: false,
    dirtySample: [],
    canFastForward: true,
    needsRebuildApp: false,
    needsNpmInstall: false,
    commits: ['9abcdef feat: one-click self-update'],
    summary: '发现 1 个新提交（8dbafe4 → 9abcdef）',
  };

  const app = createMenuBridge({
    store,
    token: 'test-token',
    activityReader: { read: () => ({ status: 'available', threads: [] }) },
    draftReader: { find: () => ({}) },
    updateChecker: async () => fakeCheck,
    updateStarter: async ({ force }) => ({ accepted: true, message: force ? 'forced' : 'started', status: { status: 'running', step: 'starting', message: 'updating' } }),
    updateStatusReader: () => ({ status: 'succeeded', step: 'done', message: '已升级至最新版', fromCommit: '8dbafe4', toCommit: '9abcdef' }),
  });
  await new Promise((resolve) => app.server.listen(sockPath, resolve));

  const ipc = (payload) => new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let out = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => { out += chunk; });
    socket.on('end', () => {
      try { resolve(JSON.parse(out)); } catch (err) { reject(err); }
    });
    socket.on('connect', () => socket.write(`${JSON.stringify({ token: 'test-token', ...payload })}\n`));
  });

  try {
    const cliCheck = await runWbCommand(['self-update', '--check'], { rootDir: dir, dbPath, updateCheckFn: async () => fakeCheck });
    assert.equal(cliCheck.ok, true);
    assert.equal(cliCheck.result.behindCount, 1);

    const snap = await ipc({ action: 'snapshot' });
    assert.equal(snap.ok, true);
    assert.equal(snap.result.selfUpdate.status, 'succeeded');

    const checkRes = await ipc({ action: 'checkUpdate' });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.result.remoteCommit, '9abcdef');

    const runRes = await ipc({ action: 'runSelfUpdate', force: true });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.result.accepted, true);
    assert.equal(runRes.result.message, 'forced');
  } finally {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
