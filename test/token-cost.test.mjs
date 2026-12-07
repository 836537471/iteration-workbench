import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateTokenCost, gatewayCost} from '../lib/token-cost.mjs';

test('6.1-sol USD estimate discounts cached input, includes cache writes once, and never adds reasoning output twice', () => {
  const cost = estimateTokenCost({inputTokens: 1000000, cachedInputTokens: 800000, cacheWriteInputTokens: 100000,
    outputTokens: 100000, reasoningOutputTokens: 80000, totalTokens: 1100000});
  assert.equal(cost.inputUSD, 0.3); assert.equal(cost.cachedInputUSD, 0.24); assert.equal(cost.cacheWriteInputUSD, 0.3);
  assert.equal(cost.outputUSD, 1.5); assert.equal(cost.estimatedUSD, 2.34);
  assert.equal(estimateTokenCost({inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0}).estimatedUSD, 0);
  assert.throws(() => estimateTokenCost({inputTokens: 1, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 0}));
  const invoice = estimateTokenCost({inputTokens: 74765, cachedInputTokens: 71424, cacheWriteInputTokens: 0, outputTokens: 354});
  assert.equal(invoice.estimatedUSD, 0.0367602, 'agrees with a verified real standard-price invoice');
});

test('gateway cost uses actual billed dollars across all history, preserves zero, and reports incomplete coverage honestly', () => {
  const rows = [{actualUSD: 0.12, threadId: 'primary'}, {actualUSD: 0.08, threadId: 'child'}, {actualUSD: 0, threadId: 'child'}, {actualUSD: null}];
  assert.deepEqual(gatewayCost(rows, true), {actualUSD: 0.2, billedRequests: 3, gatewayRequests: 4, actualComplete: false, inferredRequests: 0});
  assert.equal(gatewayCost(rows.slice(0, 3), false).actualComplete, false);
  assert.equal(gatewayCost(rows.slice(0, 3), true).actualComplete, true);
  assert.equal(gatewayCost([{actualUSD: 0}], true).actualUSD, 0);
  assert.equal(gatewayCost([{actualUSD: null}], true).actualUSD, null);
  assert.equal(gatewayCost([], true).actualUSD, null);
  assert.equal(gatewayCost([{actualUSD: 1}], true).inferredRequests, 1);
});
