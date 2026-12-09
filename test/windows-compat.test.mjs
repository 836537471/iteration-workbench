import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { createWorkbench } from '../server.mjs';
import {
  buildCrossPlatformEnv,
  execOptionsForBinary,
  needsWindowsShell,
  resolveCliBinary,
} from '../lib/platform.mjs';
import { analyzeChangedFiles, startSelfUpdate } from '../lib/self-update.mjs';

test('lib/platform handles Windows PATH semicolon delimiter, drive colons, and .cmd/.exe lookup', () => {
  const winEnv = buildCrossPlatformEnv(
    { Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs', APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
    { platform: 'win32', home: 'C:\\Users\\Alice' },
  );
  assert.ok(winEnv.PATH.includes(';'));
  assert.ok(winEnv.PATH.includes('C:\\Windows\\System32'));
  assert.ok(winEnv.PATH.includes('C:\\Program Files\\nodejs'));
  assert.ok(winEnv.PATH.includes('AppData'));
  assert.ok(!winEnv.PATH.split(';').includes('C'), 'Drive letter C: must not be split on colon');

  const existing = new Set([
    join('C:\\Users\\Alice\\AppData\\Roaming', 'npm', 'ocr.cmd'),
    join('C:\\Users\\Alice', '.local', 'bin', 'qodercli.exe'),
  ]);
  const ocr = resolveCliBinary('ocr', {
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming', PATH: '' },
    exists: (p) => existing.has(p),
  });
  assert.equal(ocr, join('C:\\Users\\Alice\\AppData\\Roaming', 'npm', 'ocr.cmd'));
  assert.equal(needsWindowsShell(ocr, 'win32'), true);
  assert.equal(execOptionsForBinary(ocr, {}, { platform: 'win32' }).shell, true);

  const qoder = resolveCliBinary('qodercli', {
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming', PATH: '' },
    exists: (p) => existing.has(p),
  });
  assert.equal(qoder, join('C:\\Users\\Alice', '.local', 'bin', 'qodercli.exe'));
  assert.equal(needsWindowsShell(qoder, 'win32'), false);
  assert.equal(needsWindowsShell('/usr/local/bin/ocr', 'darwin'), false);
});

test('startSelfUpdate on win32 skips Swift rebuild and dispatches powershell.exe self-update.ps1', async () => {
  const impact = analyzeChangedFiles(['native/MenuBar/App.swift', 'lib/workflow.mjs'], { platform: 'win32' });
  assert.equal(impact.needsRebuildApp, false);

  const dir = await mkdtemp(join(tmpdir(), 'wb-win-update-'));
  await mkdir(join(dir, 'scripts'), { recursive: true });
  await writeFile(join(dir, 'scripts/self-update.ps1'), 'Write-Output "ok"\n');

  const execFn = async (_file, args) => {
    if (args[0] === 'fetch') return { stdout: '', stderr: '' };
    if (args[0] === 'symbolic-ref') return { stdout: 'main\n', stderr: '' };
    if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { stdout: 'aaaa111\n', stderr: '' };
    if (args[0] === 'rev-parse') return { stdout: 'bbbb222\n', stderr: '' };
    if (args[0] === 'rev-list' && args[2].startsWith('HEAD..')) return { stdout: '1\n', stderr: '' };
    if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
    if (args[0] === 'status') return { stdout: '', stderr: '' };
    if (args[0] === 'log') return { stdout: 'bbbb222 feat: win\n', stderr: '' };
    if (args[0] === 'diff') return { stdout: 'server.mjs\n', stderr: '' };
    throw new Error(`unexpected git: ${args.join(' ')}`);
  };

  try {
    let spawned = null;
    const res = await startSelfUpdate({
      rootDir: dir,
      platform: 'win32',
      execFn,
      pidCheck: () => false,
      spawnFn: (cmd, args, opts) => {
        spawned = { cmd, args, opts };
        return { pid: 9876, unref() {} };
      },
    });
    assert.equal(res.accepted, true);
    assert.equal(spawned.cmd, 'powershell.exe');
    assert.ok(spawned.args.includes('-File'));
    assert.ok(spawned.args.some((a) => a.endsWith('self-update.ps1')));
    assert.equal(spawned.opts.windowsHide, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cross-platform web server exposes self-update, release-summary, and OCR review with origin guard', async () => {
  const store = new Store(':memory:');
  const reqItem = {
    id: '7177913749',
    title: 'Windows 兼容测试需求',
    version: SCOPE.version,
    ownerId: SCOPE.ownerId,
    category: 'waiting',
    source: { url: 'https://project.feishu.cn/xlb/story/detail/7177913749', recordedAt: '2026-12-09T00:00:00Z' },
  };
  store.import([reqItem]);

  const app = createWorkbench({
    store,
    activityReader: { read: () => ({ status: 'available', threads: [] }) },
    ocrProber: () => ({ installed: true, readyForQoderDelegate: true }),
    updateStatusReader: () => ({ status: 'succeeded', message: 'ok' }),
    updateStarter: async () => ({ accepted: true, message: 'started' }),
    reviewPreparer: async (item) => ({ requirementId: item.id, totalReviewable: 2, engine: 'qoder-ocr-delegate' }),
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const ov = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.equal(ov.platform, process.platform);
    assert.equal(ov.ocr.readyForQoderDelegate, true);
    assert.equal(ov.selfUpdate.status, 'succeeded');

    // Cross-origin POST must be blocked
    const blocked = await fetch(`${base}/api/self-update`, { method: 'POST', headers: { Origin: 'http://evil.example' } });
    assert.equal(blocked.status, 403);

    const upd = await fetch(`${base}/api/self-update`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(upd.status, 200);
    assert.equal((await upd.json()).accepted, true);

    const rev = await fetch(`${base}/api/requirements/${reqItem.id}/review`, { method: 'POST', headers: { Origin: base } });
    assert.equal(rev.status, 200);
    assert.equal((await rev.json()).totalReviewable, 2);

    const rel = await fetch(`${base}/api/release-summary?version=all`);
    assert.equal(rel.status, 200);
    assert.equal((await rel.json()).totalRequirements, 1);

    // Plugin-style dual-pane panel assets & bridge API (/panel, /api/panel/*)
    const panelHtml = await fetch(`${base}/panel`);
    assert.equal(panelHtml.status, 200);
    assert.match(panelHtml.headers.get('content-type') || '', /text\/html/);
    assert.match(panelHtml.headers.get('content-security-policy') || '', /style-src 'self'/);
    const htmlBody = await panelHtml.text();
    assert.ok(htmlBody.includes('panel.css') && htmlBody.includes('panel.js'));

    const panelCss = await fetch(`${base}/panel.css`);
    assert.equal(panelCss.status, 200);
    assert.match(panelCss.headers.get('content-type') || '', /text\/css/);

    const panelJs = await fetch(`${base}/panel.js`);
    assert.equal(panelJs.status, 200);
    const jsBody = await panelJs.text();
    assert.equal(/style="/.test(jsBody), false, 'panel.js must not embed inline style="..." under strict CSP');

    const snap = await fetch(`${base}/api/panel/snapshot`).then((r) => r.json());
    assert.equal(snap.ok, true);
    assert.equal(snap.result.platform, process.platform);
    assert.ok(Array.isArray(snap.result.steps) && snap.result.steps.length >= 14);
    assert.equal(snap.result.items.length, 1);

    const panelBlocked = await fetch(`${base}/api/panel/action`, {
      method: 'POST',
      headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'setClient', client: 'qoder' }),
    });
    assert.equal(panelBlocked.status, 403);

    const panelClient = await fetch(`${base}/api/panel/action`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'setClient', client: 'qoder' }),
    }).then((r) => r.json());
    assert.equal(panelClient.ok, true);
    assert.equal(panelClient.result.activeClient, 'qoder');

    const panelRelease = await fetch(`${base}/api/panel/action`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'releaseSummary', version: 'all' }),
    }).then((r) => r.json());
    assert.equal(panelRelease.ok, true);
    assert.equal(panelRelease.result.totalRequirements, 1);

    const panelUpdate = await fetch(`${base}/api/panel/action`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'runSelfUpdate', force: false }),
    }).then((r) => r.json());
    assert.equal(panelUpdate.ok, true);
    assert.equal(panelUpdate.result.accepted, true);
  } finally {
    app.server.close();
    store.close();
  }
});
