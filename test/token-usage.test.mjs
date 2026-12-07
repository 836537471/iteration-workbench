import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TokenUsageReader, parseGatewayCSV, matchGatewaySample } from '../lib/token-usage.mjs';

const parent = '11111111-1111-1111-1111-111111111111', child = '22222222-2222-2222-2222-222222222222';
const timestamp = Date.parse('2026-11-03T02:00:00Z');
const usage = {input_tokens: 100, cached_input_tokens: 80, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 3, total_tokens: 110};
const record = (thread, id, extra = {}) => JSON.stringify({type: 'token_usage_record', timestamp: new Date(timestamp).toISOString(), payload: {thread_id: thread, response_id: id, usage, ...extra}}) + '\n';
const csv = 'Time,Inbound Endpoint,Input Tokens,Output Tokens,Cache Read Tokens,Cache Creation Tokens,Duration (ms),First Token (ms),IP Address\n2026-11-03T02:00:00Z,/v1/responses,20,10,80,0,2000,1000,private-ip\n';

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-usage-')), codexHome = join(root, 'codex'), directory = join(root, 'cache');
  await mkdir(join(codexHome, 'sessions'), {recursive: true}); await mkdir(directory);
  const metadata = new DatabaseSync(join(codexHome, 'state_5.sqlite'));
  metadata.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT PRIMARY KEY,status TEXT);');
  const paths = {};
  for (const id of [parent, child]) { paths[id] = join(codexHome, 'sessions', `${id}.jsonl`); metadata.prepare('INSERT INTO threads VALUES(?,?)').run(id, paths[id]); await writeFile(paths[id], ''); }
  metadata.prepare('INSERT INTO thread_spawn_edges VALUES(?,?,?)').run(parent, child, 'done'); metadata.close();
  const options = {codexHome, directory, refreshMs: 0}, readers = [];
  const reader = (extra = {}) => { const value = new TokenUsageReader({...options, ...extra}); readers.push(value); return value; };
  const items = [{id: 'requirement', threadId: parent}];
  const refresh = async value => { value.read(items); await value.pending; return value.cached; };
  try { await run({root, paths, directory, codexHome, reader, items, refresh}); }
  finally { for (const value of readers) await value.close(); await rm(root, {recursive: true, force: true}); }
}

test('usage ledger excludes inherited history, deduplicates responses, and resumes incomplete appended lines after restart', () => fixture(async ({paths, directory, reader, items, refresh, codexHome}) => {
  await writeFile(paths[parent], record(parent, 'p') + record(parent, 'p'));
  await writeFile(paths[child], record(parent, 'inherited') + record(child, 'c'));
  const metadataBefore = await readFile(join(codexHome, 'state_5.sqlite'));
  const first = reader(); assert.equal(first.read(items).status, 'indexing'); await first.pending;
  assert.equal(first.cached.items.requirement.usage.totalTokens, 220);
  assert.equal(first.cached.items.requirement.primaryTotalTokens, 110);
  assert.equal(first.cached.items.requirement.requests, 2);
  assert.equal(first.cached.items.requirement.descendantThreads, 1);
  assert.equal(first.cached.items.requirement.cost.estimatedUSD, 0.000468, 'main and child usage are valued once');
  assert.equal((await refresh(first)).bytesRead, 0, 'unchanged logs must not be rescanned');
  const extra = record(parent, 'next');
  await appendFile(paths[parent], extra.slice(0, -2));
  assert.equal((await refresh(first)).items.requirement.requests, 2, 'partial line is not counted');
  await first.close();
  const resumed = reader();
  await appendFile(paths[parent], extra.slice(-2));
  const result = await refresh(resumed);
  assert.equal(result.items.requirement.usage.totalTokens, 330);
  assert.ok(result.bytesRead < extra.length + 2, 'restart uses the persisted cursor');
  assert.deepEqual(await readFile(join(codexHome, 'state_5.sqlite')), metadataBefore, 'Codex metadata stays read-only');
  await writeFile(paths[parent], record(parent, 'replacement'));
  assert.equal((await refresh(resumed)).items.requirement.requests, 2, 'rewritten log replaces that thread rather than adding to it');
  const cache = new DatabaseSync(join(directory, 'token-usage.sqlite'), {readOnly: true});
  assert.equal(cache.prepare('SELECT COUNT(*) AS n FROM usage_records').get().n, 2); cache.close();
}));

test('usage scans large tool messages with bounded lines and preserves the last valid gateway sample on bad import and restart', () => fixture(async ({paths, directory, reader, refresh}) => {
  await writeFile(paths[parent], JSON.stringify({type: 'tool_output', text: 'x'.repeat(800000)}) + '\n' + record(parent, 'p'));
  await writeFile(join(directory, 'gateway-usage.csv'), csv);
  const first = reader(); const result = await refresh(first);
  assert.equal(result.items.requirement.sample.outputTokensPerSecond, 5);
  assert.equal(result.items.requirement.sample.meanFirstTokenMs, 1000);
  assert.equal(result.items.requirement.sample.matchedRequests, 1);
  await writeFile(join(directory, 'gateway-usage.csv'), 'bad csv');
  const failed = await refresh(first); assert.ok(failed.sampleError); assert.equal(failed.items.requirement.sample.outputTokensPerSecond, 5);
  await first.close(); const restarted = await refresh(reader());
  assert.ok(restarted.sampleError); assert.equal(restarted.items.requirement.sample.outputTokensPerSecond, 5);
  const cache = new DatabaseSync(join(directory, 'token-usage.sqlite'), {readOnly: true});
  const saved = cache.prepare('SELECT data FROM usage_meta WHERE key=?').get('gateway').data;
  assert.ok(!saved.includes('private-ip') && !saved.includes('IP Address')); cache.close();
}));

test('ambiguous gateway matches are excluded and speed uses summed request duration including first token wait', () => {
  const gateway = parseGatewayCSV(csv + '2026-11-03T02:00:20Z,/v1/responses,21,30,80,0,3000,1000,private-ip\n');
  const first = {responseId: 'p', timestamp, inputTokens: 100, outputTokens: 10, cachedInputTokens: 80, cacheWriteInputTokens: 0};
  assert.equal(matchGatewaySample([first, {...first, responseId: 'collision'}], gateway).matched.size, 0);
  const second = {...first, responseId: 'second', timestamp: timestamp + 23000, inputTokens: 101, outputTokens: 30};
  const sample = matchGatewaySample([first, second], gateway);
  assert.equal(sample.matched.size, 2); assert.equal(sample.inWindow.size, 2);
  const rows = [...sample.matched.values()];
  assert.equal(rows.reduce((n, row) => n + row.outputTokens, 0) / (rows.reduce((n, row) => n + row.durationMs, 0) / 1000), 8);
  assert.throws(() => parseGatewayCSV('Time,Output Tokens\n2026-11-03,10'), /缺少/);
  const fractional = parseGatewayCSV(csv.replace('2026-11-03T02:00:00Z', '2026-11-03T10:03:05.4284+08:00'));
  assert.equal(fractional[0].timestamp, Date.parse('2026-11-03T02:03:05.428Z'), 'variable fractional-second timestamps from the real export are retained');
});

test('shared descendants are excluded from both requirements and missing logs keep cached totals marked partial', () => fixture(async ({paths, reader, items, refresh}) => {
  await writeFile(paths[parent], record(parent, 'p')); await writeFile(paths[child], record(child, 'c'));
  const value = reader(); await refresh(value); await rm(paths[child]);
  const missing = await refresh(value);
  assert.equal(missing.items.requirement.status, 'partial'); assert.equal(missing.items.requirement.usage.totalTokens, 220);
  items.push({id: 'other', threadId: child});
  const shared = await refresh(value);
  assert.equal(shared.items.requirement.usage.totalTokens, 110);
  assert.equal(shared.items.other.usage.totalTokens, 0);
  assert.equal(shared.items.other.status, 'partial');
}));

test('live session IDs attribute ambiguous token tuples directly, ignore other chats, and preserve speed through gateway auth failure', () => fixture(async ({paths, directory, reader, refresh}) => {
  await writeFile(paths[parent], record(parent, 'p'));
  await writeFile(join(directory, 'gateway-settings.json'), JSON.stringify({origin: 'http://api.cubeboot.com:8080', keyID: 25, keyName: 'coding'}));
  let fail = false;
  const value = reader({now: () => timestamp + 30000, gatewayClient: {async page() {
    if (fail) throw Object.assign(new Error('网关登录已失效，需要重新连接。'), {code: 'AUTH_EXPIRED'});
    const base = {api_key_id: 25, session_id: parent, inbound_endpoint: '/v1/responses', input_tokens: 20, cache_read_tokens: 80,
      output_tokens: 10, duration_ms: 2000, first_token_ms: 1000, created_at: new Date(timestamp).toISOString()};
    return {total: 3, page_size: 1000, items: [{...base, id: 1}, {...base, id: 2, duration_ms: 4000}, {...base, id: 3, session_id: '33333333-3333-3333-3333-333333333333'}]};
  }}});
  const result = await refresh(value), sample = result.items.requirement.sample;
  assert.equal(sample.attribution, 'session_id'); assert.equal(sample.directRequests, 2); assert.equal(sample.matchedRequests, 2);
  assert.equal(sample.outputTokensPerSecond, 20 / 6); assert.equal(sample.mode, 'recent');
  assert.equal(result.items.requirement.usage.totalTokens, 110, 'gateway totals do not replace local requirement totals');
  fail = true; const offline = await refresh(value);
  assert.equal(offline.gateway.status, 'unavailable'); assert.equal(offline.items.requirement.sample.outputTokensPerSecond, 20 / 6);
}));

test('requirement billing includes historical and untimed child requests while recent speed keeps its own time window', () => fixture(async ({paths, directory, reader, refresh}) => {
  await writeFile(paths[parent], record(parent, 'p')); await writeFile(paths[child], record(child, 'c'));
  await writeFile(join(directory, 'gateway-settings.json'), JSON.stringify({origin: 'http://api.cubeboot.com:8080', keyID: 25}));
  const now = timestamp + 2 * 86400000;
  const value = reader({now: () => now, gatewayClient: {async page(p) {
    const base = {api_key_id: 25, session_id: parent, inbound_endpoint: '/v1/responses', input_tokens: 20, cache_read_tokens: 80,
      output_tokens: 10, duration_ms: 2000, first_token_ms: 1000, created_at: new Date(now - 1000).toISOString()};
    const historical = p.end_date === '2026-11-04';
    const items = historical ? [{...base, id: 1, created_at: new Date(timestamp).toISOString(), actual_cost: 0.4},
      {...base, id: 2, session_id: child, created_at: new Date(timestamp).toISOString(), duration_ms: null, first_token_ms: null, actual_cost: 0.6}] :
      [{...base, id: 3, actual_cost: 0.1}, {...base, id: 4, session_id: '33333333-3333-3333-3333-333333333333', actual_cost: 999}];
    return {items, total: items.length, page_size: 1000};
  }}});
  const result = await refresh(value), item = result.items.requirement;
  assert.equal(result.gateway.backfillComplete, true); assert.equal(item.cost.actualUSD, 1.1);
  assert.equal(item.cost.billedRequests, 3); assert.equal(item.cost.actualComplete, true);
  assert.equal(item.sample.mode, 'recent'); assert.equal(item.sample.matchedRequests, 1); assert.equal(item.sample.outputTokensPerSecond, 5);
}));
