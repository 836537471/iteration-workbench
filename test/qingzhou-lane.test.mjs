import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_LANE_SERVICES,
  applyQingzhouLane,
  buildWhistleRule,
  disableQingzhouLane,
  readQingzhouLaneSummary,
  resolveLaneInput,
} from '../lib/qingzhou-lane.mjs';
import { Store } from '../lib/store.mjs';
import { createMenuBridge } from '../lib/menubar-bridge.mjs';

test('resolveLaneInput expands iteration-only codes across default frontend/backend services', () => {
  const fromDigits = resolveLaneInput('20261221');
  assert.equal(fromDigits.mode, 'iteration');
  assert.equal(fromDigits.iteration, 'i20261221');
  assert.equal(fromDigits.serviceCount, DEFAULT_LANE_SERVICES.length);
  assert.ok(fromDigits.baggage.includes('som-web.som=i20261221'));
  assert.ok(fromDigits.baggage.includes('erp-web.erp=i20261221'));
  assert.ok(fromDigits.baggage.includes('som.som=i20261221'));
  assert.ok(fromDigits.baggage.includes('erp-mall.erp=i20261221'));

  const fromUpper = resolveLaneInput('baggage: I20261221');
  assert.equal(fromUpper.iteration, 'i20261221');
  assert.equal(fromUpper.baggage, fromDigits.baggage);
});

test('resolveLaneInput preserves explicit custom baggage pairs and rejects invalid inputs', () => {
  const custom = resolveLaneInput('baggage: som-web.som=i20261221， som.som=i20261209');
  assert.equal(custom.mode, 'custom');
  assert.equal(custom.iteration, null);
  assert.equal(custom.serviceCount, 2);
  assert.equal(custom.baggage, 'som-web.som=i20261221, som.som=i20261209');

  assert.throws(() => resolveLaneInput(''), /请先输入/);
  assert.throws(() => resolveLaneInput('som.som=i20261221\nevil'), /换行符/);
  assert.throws(() => resolveLaneInput('not-a-valid-lane'), /格式无效/);
});

test('buildWhistleRule strictly scopes capture to ali-test and ali-dev domains', () => {
  const rule = buildWhistleRule('som-web.som=i20261221');
  assert.match(rule, /\*\*\.ali-test\.xlbsoft\.com enable:\/\/capture reqHeaders:\/\/\{lane-headers\.json\}/);
  assert.match(rule, /\*\*\.ali-dev\.xlbsoft\.com enable:\/\/capture reqHeaders:\/\/\{lane-headers\.json\}/);
  assert.doesNotMatch(rule, /ali-prod|ali-staging|\*\.xlbsoft\.com/);
});

test('applyQingzhouLane, disableQingzhouLane and menubar bridge persist state and sync whistle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-lane-'));
  const lanePath = join(dir, 'qingzhou-lane.json');
  const dbPath = join(dir, 'workbench.sqlite');
  const calls = [];
  const fakeWhistle = {
    async applyRule(baggage) { calls.push({ op: 'apply', baggage }); },
    async disableRule(baggage) { calls.push({ op: 'disable', baggage }); },
  };
  const store = new Store(dbPath);
  const bridge = createMenuBridge({
    store,
    qingzhouLanePath: lanePath,
    qingzhouLaneWhistle: fakeWhistle,
  });
  try {
    assert.equal(readQingzhouLaneSummary(lanePath).enabled, false);
    const enabled = await bridge.dispatch({
      token: bridge.token,
      action: 'setQingzhouLane',
      input: 'i20261221',
      enabled: true,
    });
    assert.equal(enabled.ok, true);
    assert.equal(enabled.result.qingzhouLane.enabled, true);
    assert.equal(enabled.result.qingzhouLane.iteration, 'i20261221');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].op, 'apply');
    assert.ok(calls[0].baggage.includes('som-web.som=i20261221'));

    const snap = bridge.snapshot();
    assert.equal(snap.qingzhouLane.enabled, true);
    assert.equal(snap.qingzhouLane.iteration, 'i20261221');

    const disabled = await bridge.dispatch({
      token: bridge.token,
      action: 'setQingzhouLane',
      input: '',
      enabled: false,
    });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.result.qingzhouLane.enabled, false);
    assert.equal(disabled.result.qingzhouLane.input, 'i20261221');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].op, 'disable');

    // Direct module helpers stay consistent
    const custom = await applyQingzhouLane(lanePath, 'som.som=i20261221', { whistle: fakeWhistle });
    assert.equal(custom.mode, 'custom');
    const off = await disableQingzhouLane(lanePath, { whistle: fakeWhistle });
    assert.equal(off.enabled, false);
  } finally {
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
