import { DatabaseSync } from 'node:sqlite';
import { openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CodexActivityReader, ACTIVITY_POLL_MS, ACTIVITY_STALE_MS } from './codex-activity.mjs';
import { CLIENT_IDS, normalizeClientId, resolveRequirementClient } from './client-providers.mjs';

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function parseFlexibleTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const trimmed = value.trim();
  if (trimmed.startsWith('0001-01-01')) return NaN;
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function readTailText(filePath, maxBytes = 64 * 1024) {
  const fd = openSync(filePath, 'r');
  try {
    const info = statSync(filePath);
    const length = Math.min(info.size, maxBytes);
    const start = Math.max(0, info.size - length);
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(fd, buffer, 0, length, start);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), mtimeMs: info.mtimeMs, truncated: start > 0 };
  } finally {
    closeSync(fd);
  }
}

export function describeAntigravityActivity(summary, lastActivityAt, now = Date.now(), { activeSubagentCount = 0 } = {}) {
  if (!summary) return { status: 'unknown', label: '运行状态待确认' };
  if (Number(summary.killed) === 1) return { status: 'interrupted', label: '本轮已中断' };
  const status = String(summary.status || '');
  const running = status === 'CASCADE_RUN_STATUS_RUNNING' || (Number(summary.not_fully_idle) === 1 && status !== 'CASCADE_RUN_STATUS_IDLE');
  if (running) {
    if (!Number.isFinite(lastActivityAt) || lastActivityAt > now + 5000 || now - lastActivityAt > ACTIVITY_STALE_MS) {
      return { status: 'stale', label: '暂未收到新活动' };
    }
    return { status: 'running', label: 'Antigravity 正在执行' };
  }
  if (activeSubagentCount > 0) {
    if (!Number.isFinite(lastActivityAt) || lastActivityAt > now + 5000 || now - lastActivityAt > ACTIVITY_STALE_MS) {
      return { status: 'stale', label: '暂未收到新活动' };
    }
    return {
      status: 'running',
      label: activeSubagentCount > 1 ? `Antigravity 子代理执行中 (${activeSubagentCount})` : 'Antigravity 子代理执行中',
    };
  }
  if (status === 'CASCADE_RUN_STATUS_IDLE') return { status: 'idle', label: '本轮已结束' };
  return { status: 'unknown', label: '运行状态待确认' };
}

export class AntigravityActivityReader {
  constructor({ antigravityHome = join(homedir(), '.gemini/antigravity'), now = () => Date.now(), cacheMs = 2000 } = {}) {
    this.antigravityHome = antigravityHome;
    this.now = now;
    this.cacheMs = cacheMs;
  }

  read(requirements = []) {
    const now = this.now();
    const linked = requirements.filter(
      (item) => uuidPattern.test(item.threadId || '') && resolveRequirementClient(item) === 'antigravity',
    );
    const key = linked.map((item) => `${item.id}:${item.threadId}`).sort().join(',');
    if (this.cached && this.cacheKey === key && now - this.cachedAt < this.cacheMs) return this.cached;
    let db;
    const base = {
      source: 'local_antigravity_activity',
      client: 'antigravity',
      checkedAt: new Date(now).toISOString(),
      pollIntervalMs: ACTIVITY_POLL_MS,
      staleAfterMs: ACTIVITY_STALE_MS,
    };
    try {
      db = new DatabaseSync(join(this.antigravityHome, 'conversation_summaries.db'), { readOnly: true });
      db.exec('PRAGMA busy_timeout=250');
      const activeRows = db.prepare(`
        SELECT conversation_id, title, status, not_fully_idle, killed, last_modified_time, last_user_input_time, parent_conversation_id
        FROM conversation_summaries
        WHERE status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1
        ORDER BY last_modified_time DESC LIMIT 100
      `).all();
      const byId = new Map();
      for (const row of activeRows) {
        if (uuidPattern.test(row.conversation_id || '')) byId.set(row.conversation_id, row);
      }
      const findSummary = db.prepare(`
        SELECT conversation_id, title, status, not_fully_idle, killed, last_modified_time, last_user_input_time, parent_conversation_id
        FROM conversation_summaries WHERE conversation_id = ?
      `);
      const loadSummary = (id) => {
        if (!uuidPattern.test(id || '')) return null;
        if (byId.has(id)) return byId.get(id);
        const row = findSummary.get(id);
        if (row) byId.set(id, row);
        return row || null;
      };
      const rowActivityAt = (row) => {
        let activityAt = Math.max(
          parseFlexibleTimestamp(row.last_modified_time) || 0,
          parseFlexibleTimestamp(row.last_user_input_time) || 0,
        );
        if (row.status === 'CASCADE_RUN_STATUS_RUNNING' || Number(row.not_fully_idle) === 1) {
          try {
            const transcriptPath = join(this.antigravityHome, 'brain', row.conversation_id, '.system_generated/logs/transcript.jsonl');
            activityAt = Math.max(activityAt, statSync(transcriptPath).mtimeMs);
          } catch { /* Transcript may not exist yet for a brand-new conversation. */ }
        }
        return activityAt;
      };
      const resolveRootId = (startRow) => {
        let current = startRow;
        const visited = new Set([startRow.conversation_id]);
        for (let depth = 0; depth < 10; depth += 1) {
          const parentId = String(current.parent_conversation_id || '').trim();
          if (!parentId || !uuidPattern.test(parentId) || visited.has(parentId)) return current.conversation_id;
          visited.add(parentId);
          const parentRow = loadSummary(parentId);
          if (!parentRow) return parentId;
          current = parentRow;
        }
        return current.conversation_id;
      };

      // Roll running child subagents up to their root conversation so parent tasks
      // waiting on a subagent (status=IDLE, not_fully_idle=1) are counted accurately
      // without double-counting nested subagents.
      const activeChildrenByRoot = new Map();
      for (const row of activeRows) {
        const parentId = String(row.parent_conversation_id || '').trim();
        if (!parentId || !uuidPattern.test(row.conversation_id || '')) continue;
        if (Number(row.killed) === 1 || row.status !== 'CASCADE_RUN_STATUS_RUNNING') continue;
        const childAt = rowActivityAt(row);
        const childState = describeAntigravityActivity(row, childAt || NaN, now);
        if (childState.status !== 'running') continue;
        const rootId = resolveRootId(row);
        if (!rootId || rootId === row.conversation_id) continue;
        const existing = activeChildrenByRoot.get(rootId) || { count: 0, latestActivityAt: 0 };
        existing.count += 1;
        existing.latestActivityAt = Math.max(existing.latestActivityAt, childAt);
        activeChildrenByRoot.set(rootId, existing);
      }

      for (const item of linked) loadSummary(item.threadId);
      const topLevelIds = new Set(linked.map((item) => item.threadId));
      for (const [id, row] of byId) {
        if (!String(row.parent_conversation_id || '').trim()) topLevelIds.add(id);
      }
      for (const rootId of activeChildrenByRoot.keys()) topLevelIds.add(rootId);

      const threads = [];
      for (const threadId of topLevelIds) {
        const requirement = linked.find((item) => item.threadId === threadId);
        const row = loadSummary(threadId);
        if (!row) {
          if (requirement) {
            threads.push({
              threadId,
              client: 'antigravity',
              requirementId: requirement.id,
              status: 'unknown',
              label: '会话暂不可读',
              title: requirement.threadTitle || requirement.title || 'Antigravity 会话',
            });
          }
          continue;
        }
        const childInfo = activeChildrenByRoot.get(threadId);
        const activityAt = Math.max(rowActivityAt(row), childInfo?.latestActivityAt || 0);
        const state = describeAntigravityActivity(row, activityAt || NaN, now, {
          activeSubagentCount: childInfo?.count || 0,
        });
        if (!requirement && state.status !== 'running') continue;
        threads.push({
          threadId,
          client: 'antigravity',
          requirementId: requirement?.id || null,
          title: (row.title && row.title.trim()) || requirement?.threadTitle || requirement?.title || 'Antigravity 会话',
          ...state,
          lastActivityAt: activityAt ? new Date(activityAt).toISOString() : null,
          startedAt: parseFlexibleTimestamp(row.last_user_input_time) ? new Date(parseFlexibleTimestamp(row.last_user_input_time)).toISOString() : null,
          completedAt: state.status === 'idle' && activityAt ? new Date(activityAt).toISOString() : null,
        });
      }
      this.cached = { ...base, status: 'available', threads };
    } catch {
      this.cached = {
        ...base,
        status: 'unavailable',
        threads: linked.map((item) => ({
          threadId: item.threadId,
          client: 'antigravity',
          requirementId: item.id,
          title: item.threadTitle || item.title || 'Antigravity 会话',
          status: 'unknown',
          label: '运行状态暂不可读',
        })),
      };
    } finally {
      db?.close();
    }
    this.cachedAt = now;
    this.cacheKey = key;
    return this.cached;
  }
}

export function inspectQoderSessionTail(text, mtimeMs, now = Date.now()) {
  const lines = text.split('\n');
  let lastEvent = null;
  let lastTimestamp = 0;
  let title = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || !line.startsWith('{')) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const ts = parseFlexibleTimestamp(obj.timestamp);
    if (Number.isFinite(ts)) lastTimestamp = Math.max(lastTimestamp, ts);
    if (obj.type === 'last-prompt' && typeof obj.lastPrompt === 'string' && obj.lastPrompt.trim()) {
      title = obj.lastPrompt.trim().split('\n')[0].slice(0, 48);
    }
    if (obj.type === 'user') {
      lastEvent = { type: 'user', stopReason: null, timestamp: ts };
      const humanText = obj.humanInput?.text;
      if (!title && typeof humanText === 'string' && humanText.trim()) {
        title = humanText.trim().split('\n')[0].slice(0, 48);
      }
    } else if (obj.type === 'assistant') {
      const stopReason = obj.message?.stop_reason ?? null;
      lastEvent = { type: 'assistant', stopReason, timestamp: ts };
    }
  }
  const activityAt = Math.max(lastTimestamp || 0, Number.isFinite(mtimeMs) ? mtimeMs : 0);
  if (!lastEvent) {
    return { status: 'unknown', label: '运行状态待确认', activityAt, title };
  }
  if (lastEvent.type === 'assistant' && lastEvent.stopReason === 'end_turn') {
    return { status: 'idle', label: '本轮已结束', activityAt, title };
  }
  if (!Number.isFinite(activityAt) || activityAt > now + 5000 || now - activityAt > ACTIVITY_STALE_MS) {
    return { status: 'stale', label: '暂未收到新活动', activityAt, title };
  }
  return { status: 'running', label: 'Qoder 正在执行', activityAt, title };
}

export class QoderActivityReader {
  constructor({ qoderHome = join(homedir(), '.qoder'), now = () => Date.now(), cacheMs = 2000 } = {}) {
    this.qoderHome = qoderHome;
    this.now = now;
    this.cacheMs = cacheMs;
  }

  discoverSessionFiles() {
    const projectsDir = join(this.qoderHome, 'projects');
    const files = new Map();
    const projectEntries = readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of projectEntries) {
      if (!entry.isDirectory()) continue;
      const folder = join(projectsDir, entry.name);
      let children;
      try { children = readdirSync(folder, { withFileTypes: true }); } catch { continue; }
      for (const child of children) {
        if (!child.isFile() || !child.name.endsWith('.jsonl')) continue;
        const id = child.name.slice(0, -6);
        if (!uuidPattern.test(id)) continue;
        const fullPath = join(folder, child.name);
        try {
          const info = statSync(fullPath);
          const existing = files.get(id);
          if (!existing || info.mtimeMs > existing.mtimeMs) {
            files.set(id, { path: fullPath, mtimeMs: info.mtimeMs });
          }
        } catch { /* File may be removed during scan. */ }
      }
    }
    return files;
  }

  read(requirements = []) {
    const now = this.now();
    const linked = requirements.filter(
      (item) => uuidPattern.test(item.threadId || '') && resolveRequirementClient(item) === 'qoder',
    );
    const key = linked.map((item) => `${item.id}:${item.threadId}`).sort().join(',');
    if (this.cached && this.cacheKey === key && now - this.cachedAt < this.cacheMs) return this.cached;
    const base = {
      source: 'local_qoder_activity',
      client: 'qoder',
      checkedAt: new Date(now).toISOString(),
      pollIntervalMs: ACTIVITY_POLL_MS,
      staleAfterMs: ACTIVITY_STALE_MS,
    };
    try {
      const files = this.discoverSessionFiles();
      const linkedIds = new Set(linked.map((item) => item.threadId));
      const candidateIds = new Set(linkedIds);
      for (const [id, meta] of files) {
        if (now - meta.mtimeMs <= ACTIVITY_STALE_MS * 2) candidateIds.add(id);
      }
      const threads = [];
      for (const threadId of candidateIds) {
        const requirement = linked.find((item) => item.threadId === threadId);
        const file = files.get(threadId);
        if (!file) {
          if (requirement) {
            threads.push({
              threadId,
              client: 'qoder',
              requirementId: requirement.id,
              status: 'unknown',
              label: '会话暂不可读',
              title: requirement.threadTitle || requirement.title || 'Qoder 会话',
            });
          }
          continue;
        }
        let tail;
        try { tail = readTailText(file.path); } catch {
          if (requirement) {
            threads.push({
              threadId,
              client: 'qoder',
              requirementId: requirement.id,
              status: 'unknown',
              label: '会话暂不可读',
              title: requirement.threadTitle || requirement.title || 'Qoder 会话',
            });
          }
          continue;
        }
        const inspected = inspectQoderSessionTail(tail.text, tail.mtimeMs, now);
        if (!requirement && inspected.status !== 'running') continue;
        threads.push({
          threadId,
          client: 'qoder',
          requirementId: requirement?.id || null,
          title: requirement?.threadTitle || inspected.title || requirement?.title || 'Qoder 会话',
          status: inspected.status,
          label: inspected.label,
          lastActivityAt: inspected.activityAt ? new Date(inspected.activityAt).toISOString() : null,
          startedAt: null,
          completedAt: inspected.status === 'idle' && inspected.activityAt ? new Date(inspected.activityAt).toISOString() : null,
        });
      }
      this.cached = { ...base, status: 'available', threads };
    } catch {
      this.cached = {
        ...base,
        status: 'unavailable',
        threads: linked.map((item) => ({
          threadId: item.threadId,
          client: 'qoder',
          requirementId: item.id,
          title: item.threadTitle || item.title || 'Qoder 会话',
          status: 'unknown',
          label: '运行状态暂不可读',
        })),
      };
    }
    this.cachedAt = now;
    this.cacheKey = key;
    return this.cached;
  }
}

export class MultiClientActivityReader {
  constructor({
    codexReader = new CodexActivityReader(),
    antigravityReader = new AntigravityActivityReader(),
    qoderReader = new QoderActivityReader(),
    now = () => Date.now(),
  } = {}) {
    this.readers = {
      codex: codexReader,
      antigravity: antigravityReader,
      qoder: qoderReader,
    };
    this.now = now;
  }

  read(requirements = [], activeClient = 'codex') {
    const active = normalizeClientId(activeClient);
    const byClient = {};
    const threads = [];
    const seen = new Set();
    for (const clientId of CLIENT_IDS) {
      const scoped = requirements.filter((item) => item.threadId && resolveRequirementClient(item) === clientId);
      const result = this.readers[clientId].read(scoped);
      byClient[clientId] = {
        status: result.status,
        checkedAt: result.checkedAt,
        runningCount: (result.threads || []).filter((thread) => thread.status === 'running').length,
      };
      for (const thread of result.threads || []) {
        const key = `${clientId}:${thread.threadId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        threads.push({ ...thread, client: thread.client || clientId });
      }
    }
    const statuses = Object.values(byClient).map((entry) => entry.status);
    const activeStatus = byClient[active]?.status;
    const status = activeStatus === 'available' || statuses.includes('available') ? 'available' : 'unavailable';
    const runningCount = threads.filter((thread) => thread.status === 'running').length;
    return {
      source: 'multi_client_activity',
      activeClient: active,
      checkedAt: new Date(this.now()).toISOString(),
      pollIntervalMs: ACTIVITY_POLL_MS,
      staleAfterMs: ACTIVITY_STALE_MS,
      status,
      runningCount,
      byClient,
      threads,
    };
  }
}
