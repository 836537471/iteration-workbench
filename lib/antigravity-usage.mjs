import { DatabaseSync } from 'node:sqlite';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const uuidPattern = /^[a-f0-9-]{36}$/;
const fields = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'];
const emptyUsage = () => Object.fromEntries(fields.map((field) => [field, 0]));
const money = (value) => Math.round(value * 1e9) / 1e9;

export const DEFAULT_POWERTOOLS_DIR = join(homedir(), '.gemini', 'config', 'plugins', 'agy-powertools');

// Verified fallback rates mirroring agy-powertools/lib/pricing.mjs (USD per million tokens).
const FALLBACK_VERIFIED_AT = '2026-11-19';
const FALLBACK_RATES = Object.freeze([
  { model: 'gemini-4-carbon', input: 2, cache: 0.1, output: 10, until: '2026-12-01', next: { input: 4, cache: 0.2, output: 20 } },
  { model: 'gemini-4-argon', input: 2, cache: 0.1, output: 10, until: '2026-12-01', next: { input: 4, cache: 0.2, output: 20 } },
  { model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 },
  { model: 'gemini-4-hydrogen', input: 1.5, cache: 0.075, output: 7.5 },
  { model: 'claude-opus-5-5', input: 4, cache: 0.2, output: 20, cacheWrite: 5, cacheWriteTtl: '5m' },
  { model: 'claude-sonnet-5-5', input: 2, cache: 0.1, output: 10, cacheWrite: 2.5, cacheWriteTtl: '5m' },
]);

const pluginCache = new Map();

export async function loadPowertools(pluginDir = DEFAULT_POWERTOOLS_DIR) {
  if (!pluginDir) return null;
  const resolved = resolve(pluginDir);
  if (pluginCache.has(resolved)) return pluginCache.get(resolved);
  const libDir = join(resolved, 'lib');
  if (!existsSync(join(libDir, 'database.mjs')) || !existsSync(join(libDir, 'analytics.mjs')) || !existsSync(join(libDir, 'pricing.mjs'))) {
    pluginCache.set(resolved, null);
    return null;
  }
  try {
    const [databaseMod, analyticsMod, pricingMod] = await Promise.all([
      import(pathToFileURL(join(libDir, 'database.mjs')).href),
      import(pathToFileURL(join(libDir, 'analytics.mjs')).href),
      import(pathToFileURL(join(libDir, 'pricing.mjs')).href),
    ]);
    if (typeof databaseMod.readDatabase !== 'function' || typeof analyticsMod.requestEvents !== 'function' || typeof pricingMod.createPricingStore !== 'function') {
      pluginCache.set(resolved, null);
      return null;
    }
    const loaded = {
      dir: resolved,
      readDatabase: databaseMod.readDatabase,
      requestEvents: analyticsMod.requestEvents,
      createPricingStore: pricingMod.createPricingStore,
      resolveRate: typeof pricingMod.resolveRate === 'function' ? pricingMod.resolveRate : null,
      modelKey: typeof pricingMod.modelKey === 'function' ? pricingMod.modelKey : null,
    };
    pluginCache.set(resolved, loaded);
    return loaded;
  } catch {
    pluginCache.set(resolved, null);
    return null;
  }
}

export function normalizeModelKey(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
}

function pricingKey(request, externalModelKey) {
  const raw = String(request?.model || '').trim();
  if (!raw) return '';
  if (/orchestrator/i.test(raw)) {
    if (request?.role === 'execution' && /^orchestrator\b/i.test(raw)) return 'gemini-4-hydrogen';
    const claude = raw.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    const gFlash = raw.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*flash/i);
    if (gFlash) return `gemini-${gFlash[1]}-flash`;
    if (/hydrogen/i.test(raw)) return 'gemini-4-hydrogen';
    if (/neon/i.test(raw)) return 'gemini-4-neon';
    if (/argon/i.test(raw)) return 'gemini-4-argon';
    if (/carbon/i.test(raw)) return 'gemini-4-carbon';
    if (request?.role === 'execution') return 'gemini-4-hydrogen';
    return 'gemini-4-carbon';
  }
  return (externalModelKey || normalizeModelKey)(raw);
}

function fallbackResolveRate(rate, { pricingMode = 'promo', date } = {}) {
  if (!rate) return null;
  const day = date || new Date().toISOString().slice(0, 10);
  const hasScheduled = Boolean(rate.until && rate.next);
  const standard = hasScheduled ? rate.next : rate;
  const active = pricingMode === 'standard' ? standard : (hasScheduled && day >= rate.until ? rate.next : rate);
  return { active, standard };
}

function readPricingSnapshot(antigravityHome, powertools) {
  const pluginDataPath = join(antigravityHome, 'plugin_data', 'agy-powertools');
  if (powertools?.createPricingStore) {
    try {
      const data = powertools.createPricingStore(pluginDataPath).get();
      if (Array.isArray(data?.rates) && data.rates.length > 0) {
        return {
          rates: data.rates,
          checkedAt: data.checkedAt || FALLBACK_VERIFIED_AT,
          status: data.status || 'snapshot',
          pricingSource: data.status === 'live' ? 'powertools_live' : 'powertools_snapshot',
        };
      }
    } catch { /* Fall through to local pricing.json or built-in rates. */ }
  }
  try {
    const raw = JSON.parse(readFileSync(join(pluginDataPath, 'pricing.json'), 'utf8'));
    if (Array.isArray(raw?.rates) && raw.rates.length > 0) {
      const merged = [...raw.rates, ...FALLBACK_RATES.filter((r) => !raw.rates.some((p) => p.model === r.model))];
      return {
        rates: merged,
        checkedAt: raw.checkedAt || FALLBACK_VERIFIED_AT,
        status: raw.status || 'live',
        pricingSource: 'powertools_live',
      };
    }
  } catch { /* No local pricing.json yet. */ }
  return {
    rates: [...FALLBACK_RATES],
    checkedAt: FALLBACK_VERIFIED_AT,
    status: 'snapshot',
    pricingSource: 'builtin_snapshot',
  };
}

export function estimateAntigravityRequestCost(request, rates, { resolveRate = null, modelKey = null, pricingMode = 'promo' } = {}) {
  const key = pricingKey(request, modelKey);
  if (!key) return null;
  const rate = rates.find((r) => key === r.model || key.startsWith(`${r.model}-`));
  if (!rate) return null;
  const date = Number.isFinite(request.timestampMs)
    ? new Date(request.timestampMs).toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const resolved = (resolveRate || fallbackResolveRate)(rate, { pricingMode, date });
  const active = resolved?.active;
  if (!active || !Number.isFinite(active.input) || !Number.isFinite(active.cache) || !Number.isFinite(active.output)) return null;
  const inputUSD = (request.inputTokens * active.input) / 1e6;
  const cachedInputUSD = (request.cacheReadTokens * active.cache) / 1e6;
  const outputUSD = (request.outputTokens * active.output) / 1e6;
  return {
    rateModel: rate.model,
    inputUSD,
    cachedInputUSD,
    outputUSD,
    estimatedUSD: inputUSD + cachedInputUSD + outputUSD,
  };
}

function cleanModelFamily(label) {
  const cleaned = String(label || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || String(label || '').trim();
}

export function discoverAntigravityTrees(antigravityHome, requirements) {
  const agyItems = requirements.filter((item) => uuidPattern.test(item.threadId ?? ''));
  const trees = new Map();
  const ownership = new Map();
  if (!agyItems.length) return { trees, ownership };

  const edges = new Map();
  const summaryDbPath = join(antigravityHome, 'conversation_summaries.db');
  if (existsSync(summaryDbPath)) {
    let db;
    try {
      db = new DatabaseSync(summaryDbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout=250');
      const rows = db.prepare(`
        SELECT conversation_id, parent_conversation_id
        FROM conversation_summaries
        WHERE parent_conversation_id IS NOT NULL AND parent_conversation_id != ''
      `).all();
      for (const row of rows) {
        if (!uuidPattern.test(row.conversation_id || '') || !uuidPattern.test(row.parent_conversation_id || '')) continue;
        if (!edges.has(row.parent_conversation_id)) edges.set(row.parent_conversation_id, []);
        edges.get(row.parent_conversation_id).push(row.conversation_id);
      }
    } catch { /* Fall back to single-root trees when conversation_summaries.db is unavailable. */ }
    finally { db?.close(); }
  }

  for (const item of agyItems) {
    const ids = new Set();
    const queue = [item.threadId];
    for (let i = 0; i < queue.length; i += 1) {
      const id = queue[i];
      if (!uuidPattern.test(id) || ids.has(id)) continue;
      ids.add(id);
      if (!ownership.has(id)) ownership.set(id, new Set());
      ownership.get(id).add(item.id);
      queue.push(...(edges.get(id) ?? []));
    }
    trees.set(item.id, ids);
  }
  return { trees, ownership };
}

async function scanTranscriptEvents(filePath, conversationId) {
  const events = [];
  let pending = Buffer.alloc(0);
  let dropping = false;
  for await (const chunk of createReadStream(filePath, { highWaterMark: 64 * 1024 })) {
    let from = 0;
    while (from < chunk.length) {
      const next = chunk.indexOf(10, from);
      const until = next < 0 ? chunk.length : next;
      const part = chunk.subarray(from, until);
      if (!dropping) {
        if (pending.length + part.length > 512 * 1024) {
          pending = Buffer.alloc(0);
          dropping = true;
        } else {
          pending = Buffer.concat([pending, part]);
        }
      }
      if (next < 0) break;
      if (!dropping && pending.includes('PLANNER_RESPONSE')) {
        try {
          const obj = JSON.parse(pending.toString('utf8'));
          if (obj.type === 'PLANNER_RESPONSE') {
            const inputTokens = Math.max(0, Number(obj.input_tokens) || 0);
            const cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens) || 0);
            const outputTokens = Math.max(0, Number(obj.output_tokens) || 0);
            const thinkingTokens = Math.max(0, Number(obj.thinking_tokens) || 0);
            if (inputTokens > 0 || cacheReadTokens > 0 || outputTokens > 0) {
              const ts = Date.parse(obj.created_at);
              events.push({
                conversationId,
                model: typeof obj.model === 'string' ? obj.model : '',
                role: typeof obj.role === 'string' ? obj.role : '',
                inputTokens,
                cacheReadTokens,
                outputTokens,
                thinkingTokens: Math.min(thinkingTokens, outputTokens),
                timestampMs: Number.isFinite(ts) ? ts : null,
                ttftMs: null,
                durationMs: null,
                tpsDurationMs: null,
              });
            }
          }
        } catch { /* Skip malformed/partial lines cleanly. */ }
      }
      pending = Buffer.alloc(0);
      dropping = false;
      from = next + 1;
    }
  }
  return events;
}

async function safeStatSig(filePath) {
  try {
    const info = await stat(filePath);
    return `${info.ino}:${info.size}:${info.mtimeMs}`;
  } catch {
    return '-';
  }
}

export async function buildAntigravitySignature(antigravityHome, conversationIds, powertools) {
  const parts = [powertools ? `pt:${powertools.dir}` : 'pt:none'];
  parts.push(`pricing:${await safeStatSig(join(antigravityHome, 'plugin_data', 'agy-powertools', 'pricing.json'))}`);
  for (const cid of [...conversationIds].sort()) {
    const dbPath = join(antigravityHome, 'conversations', `${cid}.db`);
    const walPath = `${dbPath}-wal`;
    const transcriptPath = join(antigravityHome, 'brain', cid, '.system_generated/logs/transcript.jsonl');
    const [dbSig, walSig, trSig] = await Promise.all([safeStatSig(dbPath), safeStatSig(walPath), safeStatSig(transcriptPath)]);
    parts.push(`${cid}|${dbSig}|${walSig}|${trSig}`);
  }
  return parts.join(';');
}

async function readConversationEvents(antigravityHome, conversationId, powertools) {
  const dbPath = join(antigravityHome, 'conversations', `${conversationId}.db`);
  if (powertools && existsSync(dbPath)) {
    try {
      const db = powertools.readDatabase(antigravityHome, conversationId);
      if (db) {
        const rawEvents = powertools.requestEvents(db, conversationId);
        const events = [];
        for (const ev of rawEvents) {
          const inputTokens = Math.max(0, Number(ev.inputTokens) || 0);
          const cacheReadTokens = Math.max(0, Number(ev.cacheReadTokens) || 0);
          const outputTokens = Math.max(0, Number(ev.outputTokens) || 0);
          const thinkingTokens = Math.max(0, Number(ev.thinkingTokens) || 0);
          if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) continue;
          events.push({
            conversationId,
            model: typeof ev.model === 'string' ? ev.model : '',
            role: typeof ev.role === 'string' ? ev.role : '',
            inputTokens,
            cacheReadTokens,
            outputTokens,
            thinkingTokens: Math.min(thinkingTokens, outputTokens),
            timestampMs: Number.isFinite(ev.timestampMs) ? ev.timestampMs : null,
            ttftMs: Number.isFinite(ev.ttftMs) && ev.ttftMs >= 0 ? ev.ttftMs : null,
            durationMs: Number.isFinite(ev.durationMs) && ev.durationMs > 0 ? ev.durationMs : null,
            tpsDurationMs: Number.isFinite(ev.tpsDurationMs) && ev.tpsDurationMs > 0 ? ev.tpsDurationMs : null,
          });
        }
        if (events.length > 0) return { events, source: 'powertools_db', readable: true };
      }
    } catch { /* Fall back to transcript.jsonl below. */ }
  }

  const transcriptPath = join(antigravityHome, 'brain', conversationId, '.system_generated/logs/transcript.jsonl');
  if (existsSync(transcriptPath)) {
    try {
      const events = await scanTranscriptEvents(transcriptPath, conversationId);
      return { events, source: 'transcript', readable: true };
    } catch {
      return { events: [], source: 'missing', readable: false };
    }
  }
  return { events: [], source: 'missing', readable: false };
}

export async function readAntigravityRequirementUsage({
  antigravityHome,
  item,
  tree,
  ownership,
  powertools,
  now = () => Date.now(),
}) {
  const rootId = item.threadId;
  const ids = tree && tree.size ? [...tree] : [rootId];
  const ownedIds = ids.filter((id) => !ownership || (ownership.get(id)?.size ?? 1) === 1);
  const sharedAny = ownedIds.length < ids.length;
  const pricing = readPricingSnapshot(antigravityHome, powertools);

  const usage = emptyUsage();
  let primaryTotalTokens = 0;
  let requests = 0;
  let latest = 0;
  let readableCount = 0;
  let missingCount = 0;
  let usedDb = false;
  let usedTranscript = false;

  let pricedRequests = 0;
  let unpricedRequests = 0;
  let inputUSD = 0;
  let cachedInputUSD = 0;
  let outputUSD = 0;
  const familyCounts = new Map();
  const timedEvents = [];

  for (const cid of ownedIds) {
    const result = await readConversationEvents(antigravityHome, cid, powertools);
    if (!result.readable) {
      missingCount += 1;
      continue;
    }
    readableCount += 1;
    if (result.source === 'powertools_db') usedDb = true;
    if (result.source === 'transcript') usedTranscript = true;

    for (const ev of result.events) {
      const totalInput = ev.inputTokens + ev.cacheReadTokens;
      const total = totalInput + ev.outputTokens;
      usage.inputTokens += totalInput;
      usage.cachedInputTokens += ev.cacheReadTokens;
      usage.outputTokens += ev.outputTokens;
      usage.reasoningOutputTokens += ev.thinkingTokens;
      usage.totalTokens += total;
      if (cid === rootId) primaryTotalTokens += total;
      requests += 1;
      if (Number.isFinite(ev.timestampMs)) latest = Math.max(latest, ev.timestampMs);

      const family = cleanModelFamily(ev.model);
      if (family) familyCounts.set(family, (familyCounts.get(family) || 0) + 1);

      const costPiece = estimateAntigravityRequestCost(ev, pricing.rates, {
        resolveRate: powertools?.resolveRate || null,
        modelKey: powertools?.modelKey || null,
      });
      if (costPiece) {
        pricedRequests += 1;
        inputUSD += costPiece.inputUSD;
        cachedInputUSD += costPiece.cachedInputUSD;
        outputUSD += costPiece.outputUSD;
      } else {
        unpricedRequests += 1;
      }

      const speedDuration = ev.tpsDurationMs ?? ev.durationMs;
      if (ev.outputTokens > 0 && Number.isFinite(speedDuration) && speedDuration > 0) {
        timedEvents.push({
          outputTokens: ev.outputTokens,
          durationMs: speedDuration,
          ttftMs: ev.ttftMs,
          timestampMs: ev.timestampMs,
        });
      }
    }
  }

  if (readableCount === 0) {
    return {
      threadId: rootId,
      client: 'antigravity',
      status: 'partial',
      usage: emptyUsage(),
      primaryTotalTokens: 0,
      requests: 0,
      descendantThreads: Math.max(0, ids.length - 1),
      note: '本机 Antigravity 会话日志暂不可读',
      lastUsageAt: null,
    };
  }

  const sortedFamilies = [...familyCounts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  const modelLabel = sortedFamilies.length === 0
    ? 'Antigravity'
    : sortedFamilies.length <= 2
      ? sortedFamilies.join(' / ')
      : `${sortedFamilies.slice(0, 2).join(' / ')} +${sortedFamilies.length - 2}`;

  const cost = pricedRequests > 0
    ? {
        model: modelLabel,
        currency: 'USD',
        estimatedUSD: money(inputUSD + cachedInputUSD + outputUSD),
        inputUSD: money(inputUSD),
        cachedInputUSD: money(cachedInputUSD),
        cacheWriteInputUSD: 0,
        outputUSD: money(outputUSD),
        actualUSD: null,
        billedRequests: 0,
        gatewayRequests: 0,
        actualComplete: false,
        inferredRequests: 0,
        pricedRequests,
        unpricedRequests,
        pricingSource: pricing.pricingSource,
        pricingVerifiedAt: pricing.checkedAt,
        models: sortedFamilies,
      }
    : null;

  let sample = null;
  if (timedEvents.length > 0) {
    const cutoff = now() - 86400000;
    const recent = timedEvents.filter((ev) => Number.isFinite(ev.timestampMs) && ev.timestampMs >= cutoff);
    const selected = recent.length > 0 ? recent : timedEvents;
    let totalOutput = 0;
    let totalDurationMs = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let start = Infinity;
    let end = -Infinity;
    for (const ev of selected) {
      totalOutput += ev.outputTokens;
      totalDurationMs += ev.durationMs;
      if (Number.isFinite(ev.ttftMs)) {
        ttftSum += ev.ttftMs;
        ttftCount += 1;
      }
      if (Number.isFinite(ev.timestampMs)) {
        start = Math.min(start, ev.timestampMs);
        end = Math.max(end, ev.timestampMs);
      }
    }
    sample = {
      matchedRequests: selected.length,
      localRequestsInTimeWindow: requests,
      outputTokensPerSecond: totalDurationMs > 0 ? totalOutput / (totalDurationMs / 1000) : null,
      meanFirstTokenMs: ttftCount > 0 ? ttftSum / ttftCount : null,
      attribution: 'local_db',
      directRequests: selected.length,
      mode: recent.length > 0 ? 'recent' : 'history',
      start: Number.isFinite(start) ? new Date(start).toISOString() : null,
      end: Number.isFinite(end) ? new Date(end).toISOString() : null,
    };
  }

  const noteParts = [];
  if (usedDb) noteParts.push('按 Powertools 解析本机 Antigravity 会话库与官方 API 单价估算');
  else if (usedTranscript) noteParts.push('按本机 Antigravity transcript 日志统计');
  if (unpricedRequests > 0 && pricedRequests > 0) noteParts.push(`另有 ${unpricedRequests} 条请求暂无对应模型单价`);
  if (sharedAny) noteParts.push('部分共享子代理会话已跳过避免重复计入');

  return {
    threadId: rootId,
    client: 'antigravity',
    status: (missingCount > 0 || sharedAny) ? 'partial' : 'ready',
    usage,
    primaryTotalTokens,
    requests,
    descendantThreads: Math.max(0, ownedIds.length - 1),
    cost,
    sample,
    note: noteParts.length ? noteParts.join('；') : null,
    lastUsageAt: latest ? new Date(latest).toISOString() : null,
  };
}
