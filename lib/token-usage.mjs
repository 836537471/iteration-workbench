import { DatabaseSync } from 'node:sqlite';
import { createReadStream, readdirSync } from 'node:fs';
import { chmod, mkdir, open, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { GatewayUsageSync } from './gateway-usage.mjs';
import { TOKEN_PRICING, estimateTokenCost, gatewayCost } from './token-cost.mjs';
import { resolveRequirementClient } from './client-providers.mjs';
import {
  DEFAULT_POWERTOOLS_DIR,
  buildAntigravitySignature,
  discoverAntigravityTrees,
  loadPowertools,
  readAntigravityRequirementUsage,
} from './antigravity-usage.mjs';

const threadPattern = /^[a-f0-9-]{36}$/;
const fields = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'];
const emptyUsage = () => Object.fromEntries(fields.map(field => [field, 0]));
const tuple = row => [row.inputTokens - row.cachedInputTokens - row.cacheWriteInputTokens, row.outputTokens, row.cachedInputTokens, row.cacheWriteInputTokens].join(':');
const maxCSVBytes = 8 * 1024 * 1024;

function csvLine(line) {
  const values = []; let value = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (quoted && line[i + 1] === '"') { value += '"'; i++; } else quoted = !quoted; }
    else if (c === ',' && !quoted) { values.push(value); value = ''; }
    else value += c;
  }
  if (quoted) throw new Error('CSV 行格式不完整，请重新导出。');
  values.push(value); return values;
}

// Only usage metrics survive parsing; IPs, prices, keys and other CSV columns are not cached.
export function parseGatewayCSV(contents) {
  const lines = contents.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim());
  if (lines.length < 2) throw new Error('CSV 没有用量记录。');
  const header = csvLine(lines.shift());
  const normalized = header.includes('timestamp_epoch');
  const names = normalized
    ? ['timestamp_epoch', 'uncached_input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'duration_ms', 'first_token_ms']
    : ['Time', 'Input Tokens', 'Output Tokens', 'Cache Read Tokens', 'Cache Creation Tokens', 'Duration (ms)', 'First Token (ms)'];
  if (names.some(name => !header.includes(name))) throw new Error('CSV 缺少 Token 或耗时列，请导入平台使用记录导出的 CSV。');
  const indexes = names.map(name => header.indexOf(name));
  const endpoint = header.indexOf('Inbound Endpoint');
  const seen = new Set(), rows = [];
  for (const line of lines) {
    const values = csvLine(line);
    if (endpoint >= 0 && values[endpoint] !== '/v1/responses') continue;
    const timestamp = normalized ? Number(values[indexes[0]]) * 1000 : Date.parse(values[indexes[0]]);
    const numbers = indexes.slice(1).map(index => values[index]?.trim() ? Number(values[index]) : NaN);
    if (!Number.isFinite(timestamp) || numbers.some(value => !Number.isFinite(value) || value < 0)) throw new Error('CSV 含无法识别的时间、Token 或耗时。');
    if (numbers.slice(0, 4).some(value => !Number.isSafeInteger(value))) throw new Error('CSV Token 计数格式不正确。');
    const [uncached, outputTokens, cachedInputTokens, cacheWriteInputTokens, durationMs, firstTokenMs] = numbers;
    if (!durationMs || firstTokenMs > durationMs) continue;
    const row = {timestamp, inputTokens: uncached + cachedInputTokens + cacheWriteInputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens, durationMs, firstTokenMs};
    const key = JSON.stringify(row);
    if (!seen.has(key)) { rows.push(row); seen.add(key); }
  }
  if (!rows.length) throw new Error('CSV 没有有效的 Responses 用量记录。');
  return rows;
}

export function matchGatewaySample(records, gateway) {
  if (!gateway.length) return {start: null, end: null, matched: new Map(), inWindow: new Map()};
  let start = Infinity, end = -Infinity;
  for (const row of gateway) { start = Math.min(start, row.timestamp); end = Math.max(end, row.timestamp); }
  const groups = new Map(), candidates = new Map(), reverse = new Map(), inWindow = new Map(), matched = new Map();
  for (const row of gateway) {
    const key = tuple(row); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(row);
  }
  // Timestamp may describe response completion or creation. Require a unique match both ways.
  for (const record of records) {
    if (record.timestamp >= start - 5000 && record.timestamp <= end + 5000) inWindow.set(record.responseId, record);
    const choices = (groups.get(tuple(record)) ?? []).filter(row => Math.min(Math.abs(record.timestamp - row.timestamp), Math.abs(record.timestamp - row.timestamp - row.durationMs)) <= 5000);
    if (choices.length) inWindow.set(record.responseId, record);
    candidates.set(record.responseId, choices);
    for (const row of choices) { if (!reverse.has(row)) reverse.set(row, []); reverse.get(row).push(record); }
  }
  for (const record of records) {
    const choices = candidates.get(record.responseId);
    if (choices.length === 1 && reverse.get(choices[0]).length === 1) matched.set(record.responseId, choices[0]);
  }
  return {start, end, matched, inWindow};
}

// Stream bytes, retaining only small JSON lines. Large message/tool lines are skipped,
// and the cursor stops before an incomplete trailing line so it can be retried later.
async function scanUsage(path, start, threadId) {
  const records = []; let pending = Buffer.alloc(0), dropping = false, position = start, complete = start;
  for await (const chunk of createReadStream(path, {start, highWaterMark: 64 * 1024})) {
    let from = 0;
    while (from < chunk.length) {
      const next = chunk.indexOf(10, from), until = next < 0 ? chunk.length : next;
      const part = chunk.subarray(from, until);
      if (!dropping) {
        if (pending.length + part.length > 256 * 1024) { pending = Buffer.alloc(0); dropping = true; }
        else pending = Buffer.concat([pending, part]);
      }
      position += part.length;
      if (next < 0) break;
      position++; complete = position;
      if (!dropping && pending.includes('token_usage_record')) {
        let value; try { value = JSON.parse(pending.toString('utf8')); } catch { throw new Error('用量日志格式不完整。'); }
        const p = value.payload, u = p?.usage;
        if (value.type === 'token_usage_record' && p?.thread_id === threadId && typeof p.response_id === 'string' && u) {
          const usage = {inputTokens: u.input_tokens, cachedInputTokens: u.cached_input_tokens ?? 0, cacheWriteInputTokens: u.cache_write_input_tokens ?? 0,
            outputTokens: u.output_tokens, reasoningOutputTokens: u.reasoning_output_tokens ?? 0, totalTokens: u.total_tokens};
          const timestamp = Date.parse(value.timestamp);
          if (fields.some(field => !Number.isSafeInteger(usage[field]) || usage[field] < 0) || usage.inputTokens + usage.outputTokens !== usage.totalTokens ||
              usage.cachedInputTokens + usage.cacheWriteInputTokens > usage.inputTokens || usage.reasoningOutputTokens > usage.outputTokens || !Number.isFinite(timestamp)) throw new Error('用量日志计数格式无法识别。');
          records.push({responseId: p.response_id, threadId, timestamp, ...usage});
        }
      }
      pending = Buffer.alloc(0); dropping = false; from = next + 1;
    }
  }
  return {records, offset: complete};
}

async function cursorGuard(path, offset) {
  const file = await open(path, 'r');
  try { const buffer = Buffer.alloc(Math.min(64, offset)); await file.read(buffer, 0, buffer.length, offset - buffer.length); return buffer.toString('hex'); }
  finally { await file.close(); }
}

function findQoderSessionPath(qoderHome, threadId) {
  const projectsDir = join(qoderHome, 'projects');
  let entries;
  try { entries = readdirSync(projectsDir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projectsDir, entry.name, `${threadId}.jsonl`);
    try {
      const target = resolve(candidate);
      if (target.startsWith(resolve(projectsDir) + sep)) {
        // statSync avoided here; caller uses async stat to verify existence
        const files = readdirSync(join(projectsDir, entry.name));
        if (files.includes(`${threadId}.jsonl`)) return target;
      }
    } catch { /* Ignore unreadable folders. */ }
  }
  return null;
}

async function scanQoderUsage(filePath, threadId) {
  const usage = emptyUsage();
  const seenRequests = new Set();
  let requests = 0, latest = 0, credits = 0;
  let pending = Buffer.alloc(0), dropping = false;
  for await (const chunk of createReadStream(filePath, { highWaterMark: 64 * 1024 })) {
    let from = 0;
    while (from < chunk.length) {
      const next = chunk.indexOf(10, from), until = next < 0 ? chunk.length : next;
      const part = chunk.subarray(from, until);
      if (!dropping) {
        if (pending.length + part.length > 512 * 1024) { pending = Buffer.alloc(0); dropping = true; }
        else pending = Buffer.concat([pending, part]);
      }
      if (next < 0) break;
      if (!dropping && pending.includes('"usage"')) {
        try {
          const obj = JSON.parse(pending.toString('utf8'));
          const u = obj?.message?.usage;
          if (obj.type === 'assistant' && u && typeof u === 'object') {
            const reqId = typeof u.request_id === 'string' && u.request_id ? u.request_id : obj.uuid;
            if (!reqId || !seenRequests.has(reqId)) {
              if (reqId) seenRequests.add(reqId);
              const input = Number(u.input_tokens) || 0;
              const cached = Number(u.cache_read_input_tokens) || 0;
              const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
              const output = Number(u.output_tokens) || 0;
              const totalInput = input + cached + cacheWrite;
              usage.inputTokens += totalInput;
              usage.cachedInputTokens += cached;
              usage.cacheWriteInputTokens += cacheWrite;
              usage.outputTokens += output;
              usage.totalTokens += totalInput + output;
              if (Number.isFinite(Number(u.credits))) credits += Number(u.credits);
              requests++;
              const ts = Date.parse(obj.timestamp);
              if (Number.isFinite(ts)) latest = Math.max(latest, ts);
            }
          }
        } catch { /* Skip malformed lines cleanly. */ }
      }
      pending = Buffer.alloc(0); dropping = false; from = next + 1;
    }
  }
  return {
    threadId,
    client: 'qoder',
    status: 'ready',
    usage,
    primaryTotalTokens: usage.totalTokens,
    requests,
    descendantThreads: 0,
    credits: credits > 0 ? Number(credits.toFixed(2)) : null,
    note: credits > 0 && usage.totalTokens === 0 ? 'Qoder 本机记录按 Credits 计量，未返回明细 Token' : null,
    lastUsageAt: latest ? new Date(latest).toISOString() : null,
  };
}

export class TokenUsageReader {
  constructor({codexHome = join(homedir(), '.codex'), antigravityHome = join(homedir(), '.gemini/antigravity'), qoderHome = join(homedir(), '.qoder'), powertoolsDir = DEFAULT_POWERTOOLS_DIR, directory, now = () => Date.now(), refreshMs = 15000, gatewayClient} = {}) {
    this.codexHome = resolve(codexHome); this.antigravityHome = resolve(antigravityHome); this.qoderHome = resolve(qoderHome);
    this.powertoolsDir = powertoolsDir ? resolve(powertoolsDir) : null;
    this.directory = directory; this.now = now; this.refreshMs = refreshMs;
    this.cached = {status: 'indexing', indexedAt: null, items: {}}; this.nextAt = 0; this.closed = false;
    this.externalFileCache = new Map();
    this.gatewaySync = gatewayClient ? new GatewayUsageSync({client: gatewayClient, directory, now}) : null;
  }

  start(requirements) {
    const poll = () => {
      try { this.read(requirements()); }
      catch { this.cached = {...this.cached, status: 'unavailable', message: '进度暂不可读，保留上次统计。'}; }
    };
    poll(); this.timer = setInterval(poll, this.refreshMs); this.timer.unref();
  }

  read(requirements = []) {
    if (this.closed) return this.cached;
    const key = requirements.map(item => `${item.id}:${item.threadId ?? ''}:${item.threadClient ?? ''}`).sort().join(',');
    if (!this.pending && (this.key !== key || this.now() >= this.nextAt)) {
      this.key = key; this.nextAt = this.now() + this.refreshMs;
      this.pending = this.refresh(requirements).catch(() => {
        this.cached = {...this.cached, status: 'unavailable', message: '用量暂不可读，保留上次统计。'};
      }).finally(() => { this.pending = null; });
    }
    return this.cached;
  }

  async initialize() {
    if (this.db) return;
    await mkdir(this.directory, {recursive: true, mode: 0o700});
    const filename = join(this.directory, 'token-usage.sqlite');
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=250;
      CREATE TABLE IF NOT EXISTS usage_files(thread_id TEXT PRIMARY KEY, path TEXT, inode TEXT, offset INTEGER, guard TEXT, mtime REAL);
      CREATE TABLE IF NOT EXISTS usage_records(response_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, timestamp REAL NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_thread ON usage_records(thread_id);
      CREATE TABLE IF NOT EXISTS gateway_live_records(id TEXT PRIMARY KEY, timestamp REAL NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_meta(key TEXT PRIMARY KEY, data TEXT NOT NULL);`);
    await chmod(filename, 0o600);
    const saved = this.db.prepare("SELECT data FROM usage_meta WHERE key='snapshot'").get();
    if (saved) { try { this.cached = JSON.parse(saved.data); } catch { /* Rebuild summary from metric records. */ } }
    const sample = this.db.prepare("SELECT data FROM usage_meta WHERE key='gateway'").get();
    if (sample) {
      try { const value = JSON.parse(sample.data); this.gateway = value.rows; this.csvSignature = value.signature; this.sampleUpdatedAt = value.updatedAt; }
      catch { /* A valid CSV can rebuild the sample. */ }
    }
  }

  discover(requirements) {
    const codexItems = requirements.filter(item => threadPattern.test(item.threadId ?? '') && resolveRequirementClient(item) === 'codex');
    if (!codexItems.length) return {trees: new Map(), ownership: new Map(), paths: new Map()};
    const db = new DatabaseSync(join(this.codexHome, 'state_5.sqlite'), {readOnly: true});
    try {
      db.exec('PRAGMA busy_timeout=250');
      const find = db.prepare('SELECT rollout_path FROM threads WHERE id=?');
      const edges = new Map();
      for (const edge of db.prepare('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges').all()) {
        if (!edges.has(edge.parent_thread_id)) edges.set(edge.parent_thread_id, []); edges.get(edge.parent_thread_id).push(edge.child_thread_id);
      }
      const ownership = new Map(), trees = new Map(), paths = new Map();
      for (const item of codexItems) {
        const ids = new Set(), queue = [item.threadId];
        for (let i = 0; i < queue.length; i++) {
          const id = queue[i]; if (!threadPattern.test(id) || ids.has(id)) continue;
          ids.add(id); queue.push(...(edges.get(id) ?? []));
          if (!ownership.has(id)) ownership.set(id, new Set()); ownership.get(id).add(item.id);
          const path = find.get(id)?.rollout_path;
          if (path && ['sessions', 'archived_sessions'].some(folder => resolve(path).startsWith(resolve(this.codexHome, folder) + sep)) && path.endsWith(`${id}.jsonl`)) paths.set(id, resolve(path));
        }
        trees.set(item.id, ids);
      }
      return {trees, ownership, paths};
    } finally { db.close(); }
  }

  async readAntigravityUsage(item, discovery, powertools) {
    const threadId = item.threadId;
    const tree = discovery?.trees?.get(item.id) ?? new Set([threadId]);
    const ownership = discovery?.ownership;
    const cacheKey = `antigravity:${item.id}:${threadId}`;
    try {
      const signature = await buildAntigravitySignature(this.antigravityHome, tree, powertools);
      const cached = this.externalFileCache.get(cacheKey);
      if (cached && cached.signature === signature) return cached.value;
      const value = await readAntigravityRequirementUsage({
        antigravityHome: this.antigravityHome,
        item,
        tree,
        ownership,
        powertools,
        now: this.now,
      });
      this.externalFileCache.set(cacheKey, {signature, value});
      return value;
    } catch {
      return {threadId, client: 'antigravity', status: 'partial', usage: emptyUsage(), primaryTotalTokens: 0, requests: 0, descendantThreads: 0, note: '本机 Antigravity 会话日志暂不可读'};
    }
  }

  async readExternalUsage(item, client, {agyDiscovery, powertools} = {}) {
    if (client === 'antigravity') return this.readAntigravityUsage(item, agyDiscovery, powertools);
    const threadId = item.threadId;
    const filePath = findQoderSessionPath(this.qoderHome, threadId);
    if (!filePath) return {threadId, client, status: 'partial', usage: emptyUsage(), primaryTotalTokens: 0, requests: 0, descendantThreads: 0, note: '暂未找到本机会话日志文件'};
    try {
      const info = await stat(filePath);
      const cacheKey = `${client}:${threadId}`;
      const signature = `${info.ino}:${info.size}:${info.mtimeMs}`;
      const cached = this.externalFileCache.get(cacheKey);
      if (cached && cached.signature === signature) return cached.value;
      const value = await scanQoderUsage(filePath, threadId);
      this.externalFileCache.set(cacheKey, {signature, value});
      return value;
    } catch {
      return {threadId, client, status: 'partial', usage: emptyUsage(), primaryTotalTokens: 0, requests: 0, descendantThreads: 0, note: '本机会话日志暂不可读'};
    }
  }

  async indexThread(threadId, path) {
    const info = await stat(path), saved = this.db.prepare('SELECT * FROM usage_files WHERE thread_id=?').get(threadId);
    if (saved?.path === path && saved.inode === String(info.ino) && saved.offset === info.size && saved.mtime === info.mtimeMs) return 0;
    const append = saved?.inode === String(info.ino) && saved.path === path && saved.offset <= info.size && saved.guard === await cursorGuard(path, saved.offset);
    const result = await scanUsage(path, append ? saved.offset : 0, threadId);
    const guard = await cursorGuard(path, result.offset);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!append) this.db.prepare('DELETE FROM usage_records WHERE thread_id=?').run(threadId);
      const insert = this.db.prepare('INSERT OR IGNORE INTO usage_records VALUES(?,?,?,?)');
      for (const record of result.records) insert.run(record.responseId, threadId, record.timestamp, JSON.stringify(record));
      this.db.prepare('INSERT OR REPLACE INTO usage_files VALUES(?,?,?,?,?,?)').run(threadId, path, String(info.ino), result.offset, guard, info.mtimeMs);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return result.offset - (append ? saved.offset : 0);
  }

  async gatewayRows({records = [], threadIDs = new Set()} = {}) {
    if (this.gatewaySync) {
      if (!this.liveRetryAt || this.now() >= this.liveRetryAt) {
        try {
          let earliest = this.now(); for (const row of records) earliest = Math.min(earliest, row.timestamp);
          this.gatewayState = await this.gatewaySync.sync(this.db, {earliest, threadIDs}); this.liveRetryAt = null;
        } catch (error) {
          const saved = this.db.prepare("SELECT data FROM usage_meta WHERE key='gateway-live'").get();
          this.gatewayState = {...(saved ? JSON.parse(saved.data) : {}), status: 'unavailable', message: error.code ? error.message : '网关连接暂不可用，保留上次统计。'};
          this.liveRetryAt = this.now() + (error.code === 'AUTH_EXPIRED' ? 600000 : 30000);
        }
      }
      const rows = this.db.prepare('SELECT data FROM gateway_live_records').all().map(row => JSON.parse(row.data));
      if (rows.length || this.gatewayState?.status === 'connected') { this.sampleError = null; return rows; }
    }
    const path = join(this.directory, 'gateway-usage.csv');
    try {
      const info = await stat(path), signature = `${info.size}:${info.mtimeMs}`;
      if (signature !== this.csvSignature) {
        if (info.size > maxCSVBytes) throw new Error('CSV 超过 8 MiB，请缩小导出时间范围。');
        const rows = parseGatewayCSV(await readFile(path, 'utf8'));
        this.gateway = rows; this.csvSignature = signature; this.sampleUpdatedAt = new Date(info.mtimeMs).toISOString();
        this.db.prepare("INSERT OR REPLACE INTO usage_meta VALUES('gateway',?)").run(JSON.stringify({rows, signature, updatedAt: this.sampleUpdatedAt}));
      }
      this.sampleError = null;
    } catch (error) {
      this.sampleError = error.code === 'ENOENT' ? null : error.message;
      // A failed import never replaces a previously valid sample.
    }
    return this.gateway ?? [];
  }

  async refresh(requirements) {
    await this.initialize();
    let trees = new Map(), ownership = new Map(), paths = new Map();
    const hasCodex = requirements.some(item => threadPattern.test(item.threadId ?? '') && resolveRequirementClient(item) === 'codex');
    if (hasCodex) {
      ({trees, ownership, paths} = this.discover(requirements));
    }
    const agyItems = requirements.filter(item => threadPattern.test(item.threadId ?? '') && resolveRequirementClient(item) === 'antigravity');
    const agyDiscovery = agyItems.length ? discoverAntigravityTrees(this.antigravityHome, agyItems) : {trees: new Map(), ownership: new Map()};
    const powertools = agyItems.length ? await loadPowertools(this.powertoolsDir) : null;
    const missing = new Set();
    let bytesRead = 0;
    for (const [id, owners] of ownership) {
      if (owners.size !== 1) continue;
      try { if (!paths.has(id)) throw new Error('missing'); bytesRead += await this.indexThread(id, paths.get(id)); }
      catch { missing.add(id); }
    }
    const records = [];
    const find = this.db.prepare('SELECT data FROM usage_records WHERE thread_id=?');
    for (const [id, owners] of ownership) if (owners.size === 1) for (const row of find.all(id)) records.push(JSON.parse(row.data));
    const threadIDs = new Set([...ownership].filter(([, owners]) => owners.size === 1).map(([id]) => id));
    const gateway = hasCodex ? await this.gatewayRows({records, threadIDs}) : [];
    const sample = matchGatewaySample(records, gateway), items = {};
    const indexedAt = new Date(this.now()).toISOString();
    for (const item of requirements) {
      if (!threadPattern.test(item.threadId ?? '')) {
        items[item.id] = {threadId: item.threadId ?? '', status: 'unlinked', usage: emptyUsage(), requests: 0, descendantThreads: 0, primaryTotalTokens: 0};
        continue;
      }
      const client = resolveRequirementClient(item);
      if (client !== 'codex') {
        items[item.id] = await this.readExternalUsage(item, client, {agyDiscovery, powertools});
        continue;
      }
      const tree = trees.get(item.id);
      if (!tree) { items[item.id] = {threadId: item.threadId ?? '', status: 'unlinked', usage: emptyUsage(), requests: 0, descendantThreads: 0, primaryTotalTokens: 0}; continue; }
      const own = records.filter(record => tree.has(record.threadId));
      const usage = emptyUsage(); let primaryTotalTokens = 0, latest = 0;
      for (const record of own) {
        for (const field of fields) usage[field] += record[field];
        if (record.threadId === item.threadId) primaryTotalTokens += record.totalTokens;
        latest = Math.max(latest, record.timestamp);
      }
      const direct = gateway.filter(row => row.threadId && tree.has(row.threadId) && ownership.get(row.threadId)?.size === 1);
      const inferred = own.map(record => sample.matched.get(record.responseId)).filter(row => row && !row.threadId);
      const allSamples = [...new Set([...direct, ...inferred])];
      // Billing survives absent/broken timing. Only speed excludes such entries.
      const timed = allSamples.filter(row => Number.isFinite(row.durationMs) && row.durationMs > 0 && Number.isFinite(row.firstTokenMs) && row.firstTokenMs >= 0 && row.firstTokenMs <= row.durationMs);
      const recent = timed.filter(row => row.timestamp >= this.now() - 86400000);
      const selected = this.gatewaySync && recent.length ? recent : timed;
      const directCount = selected.filter(row => row.threadId).length;
      const start = selected.reduce((n, row) => Math.min(n, row.timestamp), Infinity), end = selected.reduce((n, row) => Math.max(n, row.timestamp), -Infinity);
      const output = selected.reduce((n, row) => n + row.outputTokens, 0), duration = selected.reduce((n, row) => n + row.durationMs, 0);
      const firstToken = selected.reduce((n, row) => n + row.firstTokenMs, 0);
      const inWindow = own.filter(row => row.timestamp >= start - 5000 && row.timestamp <= end + 5000).length;
      const partial = [...tree].some(id => missing.has(id) || ownership.get(id).size !== 1);
      items[item.id] = {threadId: item.threadId, client: 'codex', status: partial ? 'partial' : 'ready', usage, primaryTotalTokens, requests: own.length, descendantThreads: tree.size - 1,
        cost: {...estimateTokenCost(usage), ...gatewayCost(allSamples, this.gatewayState?.backfillComplete === true && !this.gatewayState?.catchingUp)},
        lastUsageAt: latest ? new Date(latest).toISOString() : null,
        sample: {matchedRequests: selected.length, localRequestsInTimeWindow: inWindow, outputTokensPerSecond: duration ? output / (duration / 1000) : null,
          meanFirstTokenMs: selected.length ? firstToken / selected.length : null, directRequests: directCount,
          attribution: directCount === selected.length && directCount ? 'session_id' : directCount ? 'mixed' : 'inferred',
          mode: this.gatewaySync && recent.length ? 'recent' : 'history',
          start: Number.isFinite(start) ? new Date(start).toISOString() : null, end: Number.isFinite(end) ? new Date(end).toISOString() : null}};
    }
    this.cached = {status: missing.size ? 'partial' : 'ready', indexedAt, sampleStart: sample.start ? new Date(sample.start).toISOString() : null,
      sampleEnd: sample.end ? new Date(sample.end).toISOString() : null, sampleUpdatedAt: this.sampleUpdatedAt ?? null, sampleError: this.sampleError,
      gateway: this.gatewayState ?? null, pricing: TOKEN_PRICING, items, bytesRead};
    this.db.prepare("INSERT OR REPLACE INTO usage_meta VALUES('snapshot',?)").run(JSON.stringify(this.cached));
  }

  async close() { this.closed = true; clearInterval(this.timer); this.gatewaySync?.client.close?.(); await this.pending; this.db?.close(); this.db = null; }
}
