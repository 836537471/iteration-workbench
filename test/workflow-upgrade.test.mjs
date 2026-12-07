import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../lib/store.mjs';
import { SCOPE, STEPS, stepNumber, withProgress, validateRequirement } from '../lib/workflow.mjs';
import { upgradeDesignFormat } from '../lib/workflow-upgrade.mjs';

const at = '2026-11-09T10:00:00Z';
function item(id, steps, extra = {}) {
  return { id, title: '已有需求', version: '20261123', ownerId: SCOPE.ownerId, category: 'waiting',
    threadId: '01a162bf-ed89-7981-a776-b883e2721b85',
    source: { url: `https://project.feishu.cn/xlb/story/detail/${id}`, recordedAt: at }, steps, ...extra };
}
const done = { status: 'done', evidence: '原始依据，不应改写' };

test('the inserted design stage must resolve before a newly confirmed design is fully delivered', () => {
  assert.equal(STEPS.length, 14);
  assert.equal(stepNumber('designFormat'), stepNumber('documents') + 1);
  assert.equal(stepNumber('branch'), stepNumber('designFormat') + 1);
  assert.equal(stepNumber('qa'), 12);
  assert.equal(stepNumber('releasePrep'), 13);
  assert.equal(stepNumber('prodVerify'), 14);
  const steps = Object.fromEntries(STEPS.filter(s => s.key !== 'designFormat').map(s => [s.key, done]));
  assert.equal(withProgress(item('7151676769', steps)).category, 'waiting');
  assert.equal(withProgress(item('7151676769', steps)).progress.completed, 13);
  steps.designFormat = { status: 'waiting' };
  assert.equal(withProgress(item('7151676769', steps)).progress.percent, 93);
  steps.designFormat = done;
  assert.equal(withProgress(item('7151676769', steps)).category, 'completed');
});

test('upgrade previews without mutation, preserves old work and applies a historical exemption only once', () => {
  const store = new Store(':memory:');
  const original = item('7151676769', { documents: done, branch: done, curl: done }, {
    currentStep: '第8步完成 · 等待前端', nextAction: '第9步核对前端',
    links: [{ name: '后端设计', url: 'https://example.test/design' }],
    deliveryContext: { repos: ['erp-mall'], branch: 'existing' },
  });
  store.import([original]);
  try {
    assert.equal(upgradeDesignFormat(store, { at }).changes[0].status, 'exempt');
    assert.deepEqual(store.get(original.id), original);
    assert.equal(store.lastEvent('workflow_design_format_v1'), null);
    upgradeDesignFormat(store, { apply: true, at });
    const updated = store.get(original.id);
    assert.equal(updated.steps.designFormat.status, 'exempt');
    assert.match(updated.steps.designFormat.evidence, /不表示曾由 Qoder/);
    assert.equal(updated.currentStep, '第9步完成 · 等待前端');
    assert.equal(updated.nextAction, '第10步核对前端');
    for (const [key, value] of Object.entries(original.steps)) assert.deepEqual(updated.steps[key], value);
    const { steps, currentStep, nextAction, ...rest } = updated;
    const { steps: oldSteps, currentStep: oldCurrent, nextAction: oldNext, ...oldRest } = original;
    assert.deepEqual(rest, oldRest);
    assert.equal(withProgress(updated).progress.exempt, 1);
    assert.equal(withProgress(updated).progress.completed, 4);
    store.import([{ ...updated, steps: { designFormat: { status: 'done', evidence: '后来实际执行并核对完成' } } }]);
    const beforeRepeat = store.get(original.id);
    assert.equal(upgradeDesignFormat(store, { apply: true, at }).alreadyApplied, true);
    assert.deepEqual(store.get(original.id), beforeRepeat);
  } finally { store.close(); }
});

test('QA alone cannot exempt the new stage; pending designs and newly confirmed designs still need Qoder', () => {
  const store = new Store(':memory:');
  store.import([
    item('7151676769', { documents: { status: 'running' } }),
    item('7151852163', { documents: done, qa: done }, { threadId: undefined }),
  ]);
  try {
    upgradeDesignFormat(store, { apply: true, at });
    assert.equal(store.get('7151676769').steps.designFormat.status, 'pending');
    const confirmed = store.get('7151852163');
    assert.equal(confirmed.steps.designFormat.status, 'pending');
    assert.equal(confirmed.currentStep, '第4步 · Qoder 规范化设计文档待执行');
    assert.deepEqual(confirmed.steps.qa, done);
    assert.deepEqual(confirmed.steps.documents, done);
    assert.throws(() => validateRequirement(item('7151676769', { designFormat: { status: 'exempt' } })), /证据/);
    assert.throws(() => validateRequirement(item('7151676769', { qa: { status: 'exempt', evidence: '跳过' } })), /状态/);
  } finally { store.close(); }
});

test('an upgrade error rolls back all changes and completed legacy deliveries keep their completion', () => {
  const store = new Store(':memory:');
  const original = item('7151676769', Object.fromEntries(STEPS.filter(s => s.key !== 'designFormat').map(s => [s.key, done])));
  store.import([original]);
  try {
    store.db.prepare('INSERT INTO requirements(id,data) VALUES(?,?)').run('broken', 'invalid');
    assert.throws(() => upgradeDesignFormat(store, { apply: true, at }));
    assert.deepEqual(store.get(original.id), original);
    assert.equal(store.lastEvent('workflow_design_format_v1'), null);
    store.db.prepare('DELETE FROM requirements WHERE id=?').run('broken');
    upgradeDesignFormat(store, { apply: true, at });
    const progress = withProgress(store.get(original.id));
    assert.equal(progress.category, 'completed');
    assert.equal(progress.progress.percent, 100);
    assert.equal(progress.steps.find(s => s.key === 'designFormat').status, 'exempt');
  } finally { store.close(); }
});
