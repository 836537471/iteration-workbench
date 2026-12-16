import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';
import { buildQoderDelegatePrompt, prepareRequirementReview } from '../lib/code-review.mjs';
import { createMenuBridge } from '../lib/menubar-bridge.mjs';

const demoReq = () => ({
  id: '7177913749',
  title: '门店可订商品接口优化',
  version: '20261209',
  ownerId: SCOPE.ownerId,
  category: 'running',
  repos: ['som-mall'],
  branches: [{ repo: 'som-mall', name: 'feature/R7177913749' }],
  source: { url: 'https://project.feishu.cn/xlb/story/detail/7177913749', recordedAt: '2026-12-07T00:00:00Z' },
  links: [{ name: '后端设计文档', url: 'https://gaor4awyz1u.feishu.cn/docx/DEMO' }],
});

test('prepareRequirementReview invokes ocr delegate preview & rule and persists Qoder GLM-5.4 packet', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-ocr-'));
  const commands = [];
  const execFn = async (file, args) => {
    commands.push([file, ...args]);
    if (file === 'git' && args[0] === 'rev-parse') return { stdout: 'abc123\n', stderr: '' };
    if (file === 'git' && args[0] === 'rev-list') return { stdout: '2\n', stderr: '' };
    if (args[0] === 'delegate' && args[1] === 'preview') {
      return {
        stdout: JSON.stringify({
          schema_version: '1',
          mode: 'range',
          from: 'origin/master',
          to: 'HEAD',
          merge_base: '11223344556677889900',
          total_files: 2,
          reviewable_count: 1,
          excluded_count: 1,
          total_insertions: 42,
          total_deletions: 8,
          reviewable_files: [{ path: 'src/OrderService.java', status: 'modified', insertions: 42, deletions: 8 }],
          excluded_files: [{ path: 'README.md', reason: 'extension' }],
        }),
        stderr: '',
      };
    }
    if (args[0] === 'delegate' && args[1] === 'rule') {
      return {
        stdout: JSON.stringify({
          schema_version: '1',
          groups: [{
            group_id: 1,
            source: 'system',
            pattern: '**/*.java',
            files: ['src/OrderService.java'],
            rule: '#### Null Safety\n- Check NPE on nullable collections',
          }],
        }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };

  try {
    const result = await prepareRequirementReview(demoReq(), {
      rootDir: dir,
      ocrBin: '/mock/bin/ocr',
      preflightFn: async () => ({
        repos: [{ repo: 'som-mall', path: '/workspace/som-mall', exists: true, isGitRepo: true, currentBranch: 'feature/R7177913749', trackedDirty: 0, untracked: 0 }],
      }),
      execFn,
    });

    assert.equal(result.engine, 'qoder-ocr-delegate');
    assert.equal(result.model, 'GLM-5.4');
    assert.equal(result.totalReviewable, 1);
    assert.equal(result.totalExcluded, 1);
    assert.equal(result.totalInsertions, 42);
    assert.deepEqual(result.rulePatterns, ['**/*.java']);
    assert.ok(result.prompt.includes('open-code-review-delegate'));
    assert.ok(result.prompt.includes('GLM-5.4'));
    assert.ok(result.prompt.includes('src/OrderService.java'));
    assert.ok(result.prompt.includes('Null Safety'));
    assert.ok(result.prompt.includes('JPA 脏检查误写主表'));

    const savedPrompt = await readFile(result.promptPath, 'utf8');
    assert.equal(savedPrompt, result.prompt);
    const savedPacket = JSON.parse(await readFile(result.packetPath, 'utf8'));
    assert.equal(savedPacket.requirementId, '7177913749');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wb review CLI and menubar bridge prepareReview route cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-ocr-cli-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const store = new Store(dbPath);
  const req = demoReq();
  store.import([req]);

  const fakeResult = {
    requirementId: req.id,
    title: req.title,
    version: req.version,
    engine: 'qoder-ocr-delegate',
    model: 'GLM-5.4',
    generatedAt: '2026-12-07T13:00:00Z',
    totalReviewable: 3,
    totalExcluded: 1,
    totalInsertions: 90,
    totalDeletions: 12,
    rulePatterns: ['**/*.java', '**/*mapper*.xml'],
    primaryRepoPath: '/workspace/som-mall',
    packetPath: join(dir, 'packet.json'),
    promptPath: join(dir, 'prompt.md'),
    qoderCommand: 'qodercli --model GLM-5.4',
    prompt: buildQoderDelegatePrompt(req, []),
    repos: [],
    summary: 'OCR 已锁定 1 个仓库共 3 个待审文件',
  };

  try {
    const cliRes = await runWbCommand(['review', req.id], {
      rootDir: dir,
      dbPath,
      reviewPrepareFn: async (item) => ({ ...fakeResult, requirementId: item.id }),
    });
    assert.equal(cliRes.ok, true);
    assert.equal(cliRes.result.totalReviewable, 3);

    const sockPath = join(dir, 'bridge.sock');
    const app = createMenuBridge({
      store,
      token: 'secret-token',
      activityReader: { read: () => ({ status: 'available', threads: [] }) },
      draftReader: { find: () => ({}) },
      reviewPreparer: async () => fakeResult,
      ocrProber: () => ({ installed: true, qoderSkillInstalled: true, readyForQoderDelegate: true }),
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
      socket.on('connect', () => socket.write(`${JSON.stringify({ token: 'secret-token', ...payload })}\n`));
    });
    try {
      const snap = await ipc({ action: 'snapshot' });
      assert.equal(snap.ok, true);
      assert.equal(snap.result.ocr.readyForQoderDelegate, true);

      const prep = await ipc({ action: 'prepareReview', id: req.id });
      assert.equal(prep.ok, true);
      assert.equal(prep.result.totalReviewable, 3);
      assert.equal(prep.result.engine, 'qoder-ocr-delegate');
    } finally {
      await app.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
