import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DAG_NODES, DAG_NODE_MAP, resolveNodeKey } from './dag-workflow.mjs';

const STAGES = [
  { id: 1, name: '需求预审' },
  { id: 2, name: '全栈设计' },
  { id: 3, name: '用例与分支' },
  { id: 4, name: '多端编码' },
  { id: 5, name: '审查与发测' },
  { id: 6, name: 'QA与发版' },
];

const qoderFileCache = new Map(); // threadId -> { path, checkedAt }
const workTelemetryCache = new Map(); // key -> { sig, value, at }

function findQoderSessionJsonl(qoderHome, threadId) {
  if (!threadId) return null;
  const cached = qoderFileCache.get(threadId);
  const now = Date.now();
  if (cached && (now - cached.checkedAt) < 30000) {
    if (!cached.path || existsSync(cached.path)) return cached.path;
  }
  const projectsDir = join(qoderHome, 'projects');
  if (!existsSync(projectsDir)) return null;
  const target = `${threadId}.jsonl`;
  let found = null;
  try {
    for (const dir of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const candidate = join(projectsDir, dir.name, target);
      if (existsSync(candidate)) {
        found = candidate;
        break;
      }
    }
  } catch { /* ignore */ }
  qoderFileCache.set(threadId, { path: found, checkedAt: now });
  return found;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 1e9) return num > 1e12 ? num : num * 1000;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function extractDagTransitionFromText(text, reqId) {
  if (!text || typeof text !== 'string') return null;
  // 1. Explicit wb dag command: wb.mjs dag <id> <nodeKey> --status <status>
  const dagCmdRe = new RegExp(`\\bdag\\s+${reqId ? String(reqId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '\\d+'}\\s+([a-z0-9_]+)(?:\\s+--status\\s+([a-z_]+))?`, 'i');
  const m1 = text.match(dagCmdRe);
  if (m1) {
    const key = resolveNodeKey(m1[1]);
    if (DAG_NODE_MAP[key]) {
      return { nodeKey: key, status: (m1[2] || 'done').toLowerCase(), source: 'wb_dag_cmd' };
    }
  }
  // 2. Explicit workbench dispatch prompt header: 当前阶段：xxx（FAST / ...）
  const stageHeader = text.match(/当前阶段：([^\n（(]+)/);
  if (stageHeader) {
    const title = stageHeader[1].trim();
    const hit = DAG_NODES.find((n) => n.name === title || n.shortName === title || title.includes(n.shortName));
    if (hit) return { nodeKey: hit.key, status: 'running', source: 'dispatch_prompt' };
  }
  // 3. Explicit wb prd-comment / prd-pass / qingzhou-deploy / review commands
  if (/\bwb(?:\.mjs)?\s+(?:prd-comment|prd-pass|surfaces)\b/.test(text)) {
    return { nodeKey: 'n2a_prd_review', status: 'running', source: 'wb_cmd' };
  }
  if (/\bwb(?:\.mjs)?\s+prd-resolve\b/.test(text)) {
    return { nodeKey: 'n2b_prd_confirm', status: 'running', source: 'wb_cmd' };
  }
  if (/\bwb(?:\.mjs)?\s+review\b/.test(text)) {
    return { nodeKey: 'n6_code_review', status: 'running', source: 'wb_cmd' };
  }
  if (/\bwb(?:\.mjs)?\s+qingzhou-deploy\b/.test(text)) {
    return { nodeKey: 'n7a_deploy_be', status: 'running', source: 'wb_cmd' };
  }
  if (/\bwb(?:\.mjs)?\s+verify-curl\b/.test(text)) {
    return { nodeKey: 'n7c_test_debug_loop', status: 'running', source: 'wb_cmd' };
  }
  if (/\bwb(?:\.mjs)?\s+copy-image\b/.test(text)) {
    return { nodeKey: 'n7d_smoke_cases', status: 'running', source: 'wb_cmd' };
  }
  return null;
}

function emptyBucket() {
  return {
    requests: 0,
    tokens: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    credits: 0,
    durationMs: 0,
    firstAt: 0,
    lastAt: 0,
    peakContextRatio: 0,
    models: new Set(),
    attribution: 'none', // 'exact' | 'window' | 'none'
  };
}

function mergeEventIntoBucket(bucket, ev, attribution) {
  bucket.requests += 1;
  bucket.tokens += ev.tokens;
  bucket.inputTokens += ev.inputTokens;
  bucket.cachedTokens += ev.cachedTokens;
  bucket.outputTokens += ev.outputTokens;
  bucket.credits += ev.credits;
  if (ev.contextRatio > bucket.peakContextRatio) bucket.peakContextRatio = ev.contextRatio;
  if (ev.model) bucket.models.add(ev.model);
  if (ev.ts > 0) {
    if (!bucket.firstAt || ev.ts < bucket.firstAt) bucket.firstAt = ev.ts;
    if (ev.ts > bucket.lastAt) bucket.lastAt = ev.ts;
  }
  if (bucket.attribution === 'none' || attribution === 'exact') {
    bucket.attribution = attribution;
  }
}

function extractMessageTextForMarkers(obj) {
  const parts = [];
  const msg = obj?.message || obj;
  if (typeof msg?.content === 'string') {
    parts.push(msg.content.slice(0, 1200));
  } else if (Array.isArray(msg?.content)) {
    for (const block of msg.content) {
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text.slice(0, 1200));
      } else if (block.type === 'tool_use') {
        const cmd = block.input?.command || block.input?.CommandLine || block.input?.file_path || '';
        if (typeof cmd === 'string' && cmd) parts.push(cmd.slice(0, 600));
      }
    }
  }
  return parts.join('\n');
}

function parseQoderJsonlEvents(filePath, reqId) {
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const events = []; // { ts, tokens, inputTokens, cachedTokens, outputTokens, credits, contextRatio, model, inlineNodeKey }
  const transitions = []; // { ts, nodeKey, status, source }
  let compactions = 0;
  let lastRatio = 0;
  let peakRatio = 0;
  let activeInlineNode = null;
  const seenRequestIds = new Set();

  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const msg = obj.message || obj;
    const ts = parseTimestampMs(obj.timestamp || msg?.timestamp || obj.createdAt || obj.at);

    // Check inline wb dag / prompt transitions
    const textSnippet = extractMessageTextForMarkers(obj);
    if (textSnippet) {
      const tr = extractDagTransitionFromText(textSnippet, reqId);
      if (tr) {
        transitions.push({ ts, ...tr });
        if (tr.status === 'running') {
          activeInlineNode = tr.nodeKey;
        } else if (tr.status === 'done' || tr.status === 'skipped' || tr.status === 'waiting_human') {
          // Retroactively tag recent un-tagged events since previous transition? Handled in attribution pass
          activeInlineNode = tr.nodeKey;
        }
      }
    }

    const u = msg?.usage || obj.usage;
    if (!u || typeof u !== 'object') continue;
    const reqKey = u.request_id || obj.requestId || msg?.id || '';
    if (reqKey && seenRequestIds.has(reqKey)) continue;
    if (reqKey) seenRequestIds.add(reqKey);

    const input = Number(u.input_tokens) || 0;
    const cacheRead = Number(u.cache_read_input_tokens) || 0;
    const cacheCreate = Number(u.cache_creation_input_tokens) || 0;
    const output = Number(u.output_tokens) || 0;
    const total = Number(u.total_tokens) || (input + cacheRead + cacheCreate + output);
    const credits = Number.isFinite(Number(u.credits)) ? Number(u.credits) : 0;
    const contextRatio = Number.isFinite(Number(u.context_usage_ratio)) ? Number(u.context_usage_ratio) : 0;
    const model = String(msg?.model || obj.model || '').trim();

    if (contextRatio > peakRatio) peakRatio = contextRatio;
    if (lastRatio >= 0.45 && contextRatio > 0 && (lastRatio - contextRatio) >= 0.25) {
      compactions += 1;
    }
    if (contextRatio > 0) lastRatio = contextRatio;

    if (total === 0 && credits === 0 && contextRatio === 0) continue;
    events.push({
      ts,
      tokens: total,
      inputTokens: input,
      cachedTokens: cacheRead + cacheCreate,
      outputTokens: output,
      credits,
      contextRatio,
      model,
      inlineNodeKey: activeInlineNode,
    });
  }

  return { events, transitions, compactions, peakContextRatio: peakRatio, latestContextRatio: lastRatio };
}

function readSqliteUsageEvents(tokenUsageDbPath, threadId) {
  if (!tokenUsageDbPath || !existsSync(tokenUsageDbPath) || !threadId) return [];
  let db = null;
  try {
    db = new DatabaseSync(tokenUsageDbPath, { readOnly: true });
    const rows = db.prepare('SELECT timestamp, data FROM usage_records WHERE thread_id = ? ORDER BY timestamp ASC').all(threadId);
    const events = [];
    for (const row of rows) {
      let data;
      try { data = JSON.parse(row.data); } catch { continue; }
      const u = data?.usage || data || {};
      const input = Number(u.inputTokens ?? u.input_tokens ?? 0) || 0;
      const cached = Number(u.cachedInputTokens ?? u.cached_input_tokens ?? 0) + Number(u.cacheWriteInputTokens ?? u.cache_write_input_tokens ?? 0);
      const output = Number(u.outputTokens ?? u.output_tokens ?? 0) || 0;
      const total = Number(u.totalTokens ?? u.total_tokens ?? (input + cached + output)) || 0;
      const credits = Number(data?.credits ?? u.credits ?? 0) || 0;
      const ts = parseTimestampMs(row.timestamp || data?.timestamp);
      events.push({
        ts,
        tokens: total,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: output,
        credits,
        contextRatio: 0,
        model: String(data?.model || '').trim(),
        inlineNodeKey: null,
      });
    }
    return events;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * Attribute chronological request events to DAG nodes:
 * 1. Build chronological milestones from savedDagNodes (updatedAt) + inline transitions
 * 2. Each event is assigned to:
 *    - Inline transition boundary when available (events between prev-done and node-done belong to node)
 *    - Otherwise chronological DAG node window (first node whose updatedAt >= event.ts, or active/last node)
 */
export function buildRequirementWorkTelemetry(item, dag, savedDagNodes = {}, {
  qoderHome = join(homedir(), '.qoder'),
  tokenUsageDbPath = '',
  sessions = [],
  nowMs = Date.now(),
} = {}) {
  const threadIds = [...new Set([
    item?.threadId,
    ...(Array.isArray(sessions) ? sessions.map((s) => s.sessionId || s.threadId) : []),
  ].filter(Boolean))];

  // Build cache key from file mtimes + savedDagNodes updatedAt
  const primaryThread = item?.threadId || '';
  const qoderFile = primaryThread ? findQoderSessionJsonl(qoderHome, primaryThread) : null;
  let fileSig = 'none';
  if (qoderFile) {
    try {
      const st = statSync(qoderFile);
      fileSig = `${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch { /* ignore */ }
  }
  const dagSig = Object.entries(savedDagNodes || {})
    .map(([k, v]) => `${k}:${v?.status}:${v?.updatedAt || ''}`)
    .sort()
    .join('|');
  const cacheKey = `${item?.id || ''}:${primaryThread}`;
  const fullSig = `${fileSig}::${dagSig}`;
  const cached = workTelemetryCache.get(cacheKey);
  if (cached && cached.sig === fullSig && (nowMs - cached.at) < 12000) {
    return cached.value;
  }

  let events = [];
  let transitions = [];
  let compactions = 0;
  let peakContextRatio = 0;
  let latestContextRatio = 0;
  let metricUnit = 'tokens'; // 'credits' | 'tokens' | 'both'
  let dataSource = 'none';

  if (qoderFile) {
    const parsed = parseQoderJsonlEvents(qoderFile, item?.id);
    events = parsed.events;
    transitions = parsed.transitions;
    compactions = parsed.compactions;
    peakContextRatio = parsed.peakContextRatio;
    latestContextRatio = parsed.latestContextRatio;
    dataSource = 'qoder_jsonl';
  } else if (tokenUsageDbPath && threadIds.length > 0) {
    for (const tid of threadIds) {
      events.push(...readSqliteUsageEvents(tokenUsageDbPath, tid));
    }
    events.sort((a, b) => a.ts - b.ts);
    if (events.length > 0) dataSource = 'token_usage_sqlite';
  }

  // Chronological node windows from savedDagNodes + transitions
  const nodeFinishEvents = [];
  for (const [k, rec] of Object.entries(savedDagNodes || {})) {
    if (!DAG_NODE_MAP[k] || !rec?.updatedAt) continue;
    const ms = parseTimestampMs(rec.updatedAt);
    if (ms > 0) {
      nodeFinishEvents.push({ nodeKey: k, ts: ms, status: rec.status || 'done', order: DAG_NODES.findIndex((d) => d.key === k) });
    }
  }
  nodeFinishEvents.sort((a, b) => (a.ts - b.ts) || (a.order - b.order));

  // Build ordered inline completion checkpoints from JSONL transitions
  const inlineCheckpoints = transitions
    .filter((t) => t.ts > 0 && DAG_NODE_MAP[t.nodeKey])
    .sort((a, b) => a.ts - b.ts);

  // Active fallback node for trailing events after last completed node
  const visibleNodes = DAG_NODES
    .map((meta) => dag?.nodes?.[meta.key])
    .filter((n) => n && !n.surfaceSkipped);
  const currentActiveNode = visibleNodes.find((n) => n.status === 'blocked_external')
    || visibleNodes.find((n) => n.status === 'running')
    || visibleNodes.find((n) => n.status === 'waiting_human')
    || visibleNodes.find((n) => n.status !== 'done' && n.status !== 'skipped')
    || visibleNodes[visibleNodes.length - 1]
    || null;

  const nodeBuckets = new Map();
  for (const meta of DAG_NODES) nodeBuckets.set(meta.key, emptyBucket());

  const totals = emptyBucket();
  const rawTimeline = [];
  let lastInlineRunningNode = null;
  let trIdx = 0;
  let cumCredits = 0;
  let cumTokens = 0;
  let prevCtx = 0;

  for (const ev of events) {
    mergeEventIntoBucket(totals, ev, 'exact');
    cumCredits += ev.credits;
    cumTokens += ev.tokens;

    // Advance inline transitions up to ev.ts
    while (trIdx < inlineCheckpoints.length && inlineCheckpoints[trIdx].ts <= ev.ts) {
      const tr = inlineCheckpoints[trIdx];
      if (tr.status === 'running') {
        lastInlineRunningNode = tr.nodeKey;
      } else if (tr.status === 'done' || tr.status === 'skipped') {
        // After a node finishes, clear running marker so next checkpoint/window takes over
        if (lastInlineRunningNode === tr.nodeKey) lastInlineRunningNode = null;
      }
      trIdx += 1;
    }

    let targetKey = null;
    let attribution = 'window';

    if (lastInlineRunningNode && DAG_NODE_MAP[lastInlineRunningNode]) {
      targetKey = lastInlineRunningNode;
      attribution = 'exact';
    } else {
      // Look ahead to the next inline completion transition within 30 minutes
      const nextDone = inlineCheckpoints.slice(trIdx).find((t) => t.status === 'done' || t.status === 'waiting_human' || t.status === 'skipped');
      if (nextDone && ev.ts > 0 && (nextDone.ts - ev.ts) <= 4 * 3600 * 1000) {
        targetKey = nextDone.nodeKey;
        attribution = 'exact';
      } else if (ev.ts > 0 && nodeFinishEvents.length > 0) {
        // Fallback: earliest DAG node updatedAt >= ev.ts
        const hit = nodeFinishEvents.find((n) => n.ts >= ev.ts - 60_000);
        if (hit) {
          targetKey = hit.nodeKey;
          attribution = 'window';
        }
      }
    }

    if (!targetKey) {
      targetKey = currentActiveNode?.key || nodeFinishEvents[nodeFinishEvents.length - 1]?.nodeKey || 'n1_sync_base';
      attribution = 'window';
    }

    const bucket = nodeBuckets.get(targetKey);
    if (bucket) mergeEventIntoBucket(bucket, ev, attribution);

    const compacted = prevCtx >= 0.45 && ev.contextRatio > 0 && (prevCtx - ev.contextRatio) >= 0.25;
    if (ev.contextRatio > 0) prevCtx = ev.contextRatio;
    rawTimeline.push({
      ts: ev.ts,
      ctxPct: Math.round(ev.contextRatio * 100),
      cumCredits: Math.round(cumCredits * 100) / 100,
      cumTokens,
      nodeKey: targetKey,
      stage: DAG_NODE_MAP[targetKey]?.stage || 1,
      compacted,
    });
  }

  // Downsample timeline to at most 48 points while preserving compaction drops and endpoints
  let timeline = rawTimeline;
  if (rawTimeline.length > 48) {
    const step = rawTimeline.length / 48;
    const picked = new Set([0, rawTimeline.length - 1]);
    for (let i = 0; i < 48; i += 1) picked.add(Math.min(rawTimeline.length - 1, Math.floor(i * step)));
    for (let i = 0; i < rawTimeline.length; i += 1) {
      if (rawTimeline[i].compacted) {
        if (i > 0) picked.add(i - 1);
        picked.add(i);
      }
    }
    timeline = [...picked].sort((a, b) => a - b).map((idx) => rawTimeline[idx]);
  }

  if (totals.tokens > 0 && totals.credits > 0) metricUnit = 'both';
  else if (totals.credits > 0) metricUnit = 'credits';
  else metricUnit = 'tokens';

  const primaryTotal = metricUnit === 'credits' ? totals.credits : (totals.tokens || totals.credits);

  // Build per-node output
  const byNode = {};
  for (const meta of DAG_NODES) {
    const b = nodeBuckets.get(meta.key);
    const val = metricUnit === 'credits' ? b.credits : (b.tokens || b.credits);
    const sharePct = primaryTotal > 0 ? Math.round((val / primaryTotal) * 1000) / 10 : 0;
    const durationMs = (b.firstAt && b.lastAt && b.lastAt >= b.firstAt) ? (b.lastAt - b.firstAt) : 0;
    byNode[meta.key] = {
      key: meta.key,
      stage: meta.stage,
      name: meta.name,
      shortName: meta.shortName,
      requests: b.requests,
      tokens: b.tokens,
      inputTokens: b.inputTokens,
      cachedTokens: b.cachedTokens,
      outputTokens: b.outputTokens,
      credits: Math.round(b.credits * 100) / 100,
      sharePct,
      durationMs,
      peakContextPct: Math.round(b.peakContextRatio * 100),
      attribution: b.attribution,
    };
  }

  // Build per-stage summary
  const byStage = STAGES.map((st) => {
    const stageNodes = DAG_NODES
      .filter((m) => m.stage === st.id)
      .map((m) => ({ meta: m, dagNode: dag?.nodes?.[m.key], usage: byNode[m.key] }))
      .filter((x) => x.dagNode && !x.dagNode.surfaceSkipped);
    const requests = stageNodes.reduce((s, x) => s + (x.usage?.requests || 0), 0);
    const tokens = stageNodes.reduce((s, x) => s + (x.usage?.tokens || 0), 0);
    const credits = Math.round(stageNodes.reduce((s, x) => s + (x.usage?.credits || 0), 0) * 100) / 100;
    const durationMs = stageNodes.reduce((s, x) => s + (x.usage?.durationMs || 0), 0);
    const val = metricUnit === 'credits' ? credits : (tokens || credits);
    const sharePct = primaryTotal > 0 ? Math.round((val / primaryTotal) * 1000) / 10 : 0;
    const effective = stageNodes.filter((x) => x.dagNode.status !== 'skipped' && (!x.dagNode.optional || x.dagNode.status !== 'pending'));
    const done = effective.filter((x) => x.dagNode.status === 'done').length;
    const blocked = effective.some((x) => x.dagNode.status === 'blocked_external');
    const running = effective.some((x) => x.dagNode.status === 'running');
    const waiting = effective.some((x) => x.dagNode.status === 'waiting_human');
    const status = blocked
      ? 'blocked_external'
      : running
        ? 'running'
        : waiting
          ? 'waiting_human'
          : (effective.length > 0 && done === effective.length ? 'done' : 'pending');
    return {
      id: st.id,
      name: st.name,
      status,
      done,
      total: effective.length,
      requests,
      tokens,
      credits,
      sharePct,
      durationMs,
    };
  });

  // Top hotspot step
  const rankedNodes = Object.values(byNode)
    .filter((n) => n.requests > 0)
    .sort((a, b) => (metricUnit === 'credits' ? (b.credits - a.credits) : (b.tokens - a.tokens)) || (b.requests - a.requests));
  const hotspot = rankedNodes[0] || null;

  const spanMs = (totals.firstAt && totals.lastAt && totals.lastAt >= totals.firstAt)
    ? (totals.lastAt - totals.firstAt)
    : 0;

  const value = {
    dataSource,
    metricUnit,
    hasData: totals.requests > 0,
    totals: {
      requests: totals.requests,
      tokens: totals.tokens,
      inputTokens: totals.inputTokens,
      cachedTokens: totals.cachedTokens,
      outputTokens: totals.outputTokens,
      credits: Math.round(totals.credits * 100) / 100,
      compactions,
      peakContextPct: Math.round(peakContextRatio * 100),
      latestContextPct: Math.round(latestContextRatio * 100),
      spanMs,
      firstAt: totals.firstAt ? new Date(totals.firstAt).toISOString() : null,
      lastAt: totals.lastAt ? new Date(totals.lastAt).toISOString() : null,
      models: [...totals.models],
    },
    hotspot: hotspot ? {
      key: hotspot.key,
      shortName: hotspot.shortName,
      credits: hotspot.credits,
      tokens: hotspot.tokens,
      requests: hotspot.requests,
      sharePct: hotspot.sharePct,
    } : null,
    byStage,
    byNode,
    timeline,
  };

  workTelemetryCache.set(cacheKey, { sig: fullSig, value, at: nowMs });
  return value;
}

export function clearWorkTelemetryCache() {
  workTelemetryCache.clear();
  qoderFileCache.clear();
}
