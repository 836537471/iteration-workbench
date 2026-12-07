import { getProfile } from './profile.mjs';

const gatewayOrigin = getProfile().gatewayOrigin;
// Standard USD rates used for local token cost estimation.
export const TOKEN_PRICING = Object.freeze({
  model: 'gpt-6.1-sol', currency: 'USD', inputPerMillion: 3,
  cachedInputPerMillion: 0.3, cacheWriteInputPerMillion: 3, outputPerMillion: 15,
  source: 'gateway-invoices', sourceURL: gatewayOrigin ? `${gatewayOrigin}/usage` : 'local-estimate', verifiedAt: '2026-11-03',
  basis: 'standard',
});

const money = value => Math.round(value * 1e9) / 1e9;

export function estimateTokenCost(usage, pricing = TOKEN_PRICING) {
  const {inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens} = usage;
  if ([inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens].some(n => !Number.isSafeInteger(n) || n < 0) ||
      cachedInputTokens + cacheWriteInputTokens > inputTokens) throw new Error('Invalid usage for cost estimate');
  // Cache writes have no verified separate tariff here: value them as standard input.
  const inputUSD = money((inputTokens - cachedInputTokens - cacheWriteInputTokens) * pricing.inputPerMillion / 1e6);
  const cachedInputUSD = money(cachedInputTokens * pricing.cachedInputPerMillion / 1e6);
  const cacheWriteInputUSD = money(cacheWriteInputTokens * pricing.cacheWriteInputPerMillion / 1e6);
  const outputUSD = money(outputTokens * pricing.outputPerMillion / 1e6);
  return {model: pricing.model, currency: pricing.currency, estimatedUSD: money(inputUSD + cachedInputUSD + cacheWriteInputUSD + outputUSD),
    inputUSD, cachedInputUSD, cacheWriteInputUSD, outputUSD};
}

export function gatewayCost(rows, historyComplete = false) {
  const billed = rows.filter(row => Number.isFinite(row.actualUSD) && row.actualUSD >= 0);
  return {actualUSD: billed.length ? money(billed.reduce((total, row) => total + row.actualUSD, 0)) : null,
    billedRequests: billed.length, gatewayRequests: rows.length,
    actualComplete: historyComplete && billed.length === rows.length,
    inferredRequests: billed.filter(row => !row.threadId).length};
}
