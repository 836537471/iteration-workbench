import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayUsageClient, GatewayUsageSync, normalizeGatewayRecord, GATEWAY_ORIGIN } from '../lib/gateway-usage.mjs';

const response = (data, status = 200) => new Response(JSON.stringify({code: 0, data}), {status});
const thread = '11111111-1111-1111-1111-111111111111';
const row = (id, timestamp = '2026-11-03T10:00:00.4284+08:00', session_id = thread) => ({id, api_key_id: 25, created_at: timestamp, session_id,
  input_tokens: 20, cache_read_tokens: 80, output_tokens: 10, cache_creation_tokens: 0, first_token_ms: 1000, duration_ms: 2000,
  inbound_endpoint: '/v1/responses', ip_address: 'must-not-persist', actual_cost: 99, api_key: {name: 'coding', key: 'must-not-persist'}});

test('gateway login and refresh keep passwords out of persisted credentials, enforce fixed origin, and rotate once for concurrent readers', async () => {
  let refreshes = 0, saved, calls = [];
  const credentials = {async read() { return {refreshToken: 'saved-refresh', userID: 3}; }, async write(value) { saved = value; }};
  const client = new GatewayUsageClient({credentials, fetchImpl: async (url, options) => {
    assert.equal(url.origin, GATEWAY_ORIGIN); assert.equal(options.redirect, 'error');
    calls.push({path: url.pathname, body: options.body});
    if (url.pathname.endsWith('/auth/login')) return response({access_token: 'login-access', refresh_token: 'login-refresh', expires_in: 3600, user: {id: 3}});
    if (url.pathname.endsWith('/auth/refresh')) { refreshes++; await new Promise(resolve => setImmediate(resolve)); return response({access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600}); }
    return response({items: [row(1)], page_size: 100, total: 1});
  }});
  await Promise.all([client.page(), client.page()]); assert.equal(refreshes, 1);
  assert.deepEqual(saved, {refreshToken: 'rotated-refresh', userID: 3});
  await client.login({email: 'example@example.com', password: 'temporary-password'}); await client.persistSession();
  assert.ok(!JSON.stringify(saved).includes('temporary-password') && !JSON.stringify(saved).includes('accessToken'));
  assert.equal(JSON.parse(calls.find(call => call.path.endsWith('/auth/login')).body).password, 'temporary-password');
});

test('gateway renews a rejected access token once, stops on rejected refresh, and sanitizes upstream errors', async () => {
  let refreshes = 0;
  const client = new GatewayUsageClient({credentials: {async read() { return {refreshToken: 'refresh', userID: 3}; }, async write() {}}, fetchImpl: async (url, options) => {
    if (url.pathname.endsWith('/auth/refresh')) { refreshes++; return response({access_token: 'new-' + refreshes, refresh_token: 'next', expires_in: 3600}); }
    if (options.headers.Authorization === 'Bearer new-1') return response({secret: 'never-echo'}, 401);
    return response({items: [], total: 0, page_size: 100});
  }});
  await client.page(); assert.equal(refreshes, 2);
  const rejected = new GatewayUsageClient({credentials: {async read() { return {refreshToken: 'invalid', userID: 3}; }}, fetchImpl: async () => new Response('secret-error-body', {status: 401})});
  await assert.rejects(() => rejected.page(), error => error.code === 'AUTH_EXPIRED' && !error.message.includes('secret'));
  const mismatch = new GatewayUsageClient({credentials: {async read() { return {refreshToken: 'refresh', userID: 3}; }, async write() { assert.fail('Must not store another account'); }},
    fetchImpl: async () => response({access_token: 'token', refresh_token: 'refresh', expires_in: 3600, user: {id: 4}})});
  await assert.rejects(() => mismatch.page(), error => error.code === 'ACCOUNT_MISMATCH');
});

test('gateway history backfill resumes with deduplicated metrics, ignores other sessions, and adds the next historical day after midnight', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-gateway-'));
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE usage_meta(key TEXT PRIMARY KEY,data TEXT); CREATE TABLE gateway_live_records(id TEXT PRIMARY KEY,timestamp REAL,data TEXT);');
  await writeFile(join(directory, 'gateway-settings.json'), JSON.stringify({origin: GATEWAY_ORIGIN, keyID: 25, keyName: 'coding'}));
  let now = Date.parse('2026-11-03T04:00:00Z'); const calls = [];
  const sync = new GatewayUsageSync({directory, now: () => now, client: {async page(parameters) {
    calls.push(parameters);
    if (parameters.end_date === '2026-11-02') {
      const items = parameters.page === 1 ? Array.from({length: 1000}, (_, i) => row(i + 100, '2026-11-02T10:00:00+08:00')) : [row(1100, '2026-11-02T09:00:00+08:00')];
      return {items, total: 1001, page_size: 1000};
    }
    return {items: [row(1), row(2, undefined, '22222222-2222-2222-2222-222222222222')], total: 2, page_size: 1000};
  }}});
  try {
    const options = {earliest: Date.parse('2026-11-01T00:00:00Z'), threadIDs: new Set([thread])};
    const first = await sync.sync(db, options); assert.equal(first.backfillComplete, true); assert.equal(first.backfillLoaded, 1001);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gateway_live_records').get().n, 1002);
    await sync.sync(db, options); assert.equal(calls.length, 4, 'warm sync only polls newest page');
    const raw = db.prepare('SELECT data FROM gateway_live_records LIMIT 1').get().data;
    assert.ok(!raw.includes('must-not-persist') && !raw.includes('actual_cost'));
    assert.equal(JSON.parse(raw).actualUSD, 99);
    now += 86400000; await sync.sync(db, options);
    assert.ok(calls.some(call => call.start_date === '2026-11-03' && call.end_date === '2026-11-03'), 'newly historical day is filled after midnight');
  } finally { db.close(); await rm(directory, {recursive: true, force: true}); }
});

test('gateway metric normalization preserves billed costs with missing timing and excludes unsupported endpoints and unsafe costs', () => {
  const value = normalizeGatewayRecord(row(1));
  assert.equal(value.threadId, thread); assert.equal(value.inputTokens, 100);
  assert.equal(value.timestamp, Date.parse('2026-11-03T02:00:00.428Z'));
  assert.equal(normalizeGatewayRecord({...row(1), inbound_endpoint: '/v1/images/generations'}), null);
  const untimed = normalizeGatewayRecord({...row(1), duration_ms: 0});
  assert.equal(untimed.durationMs, null); assert.equal(untimed.actualUSD, 99);
  for (const actual_cost of [undefined, null, '1.2', -1, Infinity]) assert.equal(normalizeGatewayRecord({...row(1), actual_cost}).actualUSD, null);
  assert.equal(normalizeGatewayRecord({...row(1), actual_cost: 0}).actualUSD, 0);
});

test('upgrading the cost cache refetches old history once and resumes after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-cost-upgrade-'));
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE usage_meta(key TEXT PRIMARY KEY,data TEXT); CREATE TABLE gateway_live_records(id TEXT PRIMARY KEY,timestamp REAL,data TEXT);');
  db.prepare('INSERT INTO usage_meta VALUES(?,?)').run('gateway-live', JSON.stringify({keyID: 25, startDate: '2026-11-01', backfillEnd: '2026-11-02', backfillPage: 23, backfillComplete: true}));
  await writeFile(join(directory, 'gateway-settings.json'), JSON.stringify({origin: GATEWAY_ORIGIN, keyID: 25}));
  const pages = [], client = {async page(p) { pages.push(p); return {items: [row(1)], total: 1, page_size: 1000}; }};
  const options = {earliest: Date.parse('2026-11-01T01:00:00Z'), threadIDs: new Set([thread])};
  try {
    const sync = () => new GatewayUsageSync({directory, now: () => Date.parse('2026-11-03T04:00:00Z'), client}).sync(db, options);
    const first = await sync(); assert.equal(first.schemaVersion, 2); assert.equal(first.backfillComplete, true);
    assert.equal(pages.filter(p => p.start_date === '2026-11-01').length, 1);
    await sync(); assert.equal(pages.length, 3, 'only newest page is requested after completed migration');
  } finally { db.close(); await rm(directory, {recursive: true, force: true}); }
});

test('closing the gateway client cancels an outstanding request without waiting for its timeout', async () => {
  const client = new GatewayUsageClient({credentials: {async read() { return {refreshToken: 'refresh', userID: 3}; }},
    fetchImpl: async (_url, {signal}) => await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), {once: true}))});
  const pending = client.page(); await new Promise(resolve => setImmediate(resolve)); client.close();
  await assert.rejects(() => pending, error => error.code === 'NETWORK_UNAVAILABLE');
});
