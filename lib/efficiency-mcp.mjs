import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { SCOPE } from './workflow.mjs';
import { RefreshError } from './chrome-requirements.mjs';
import { isIterationVersion, iterationVersion, upcomingIterations } from './iterations.mjs';

export const DEFAULT_EFFICIENCY_MCP_URL = 'https://efficiency--efficiency.ali-prod.xlbsoft.com/efficiency/mcp';
export const EFFICIENCY_PROTOCOL_VERSION = '2025-03-26';

export function defaultEfficiencyPatPath(home = homedir()) {
  return join(home, '.config', 'efficiency-mcp', 'pat');
}

export function defaultEfficiencyCredentialsPath(home = homedir(), platform = process.platform) {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'efficiency-mcp', 'credentials.json');
  }
  if (platform === 'win32') {
    return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'efficiency-mcp', 'credentials.json');
  }
  return join(home, '.config', 'efficiency-mcp', 'credentials.json');
}

export function readEfficiencyPat({
  pat = null,
  patPath = null,
  credentialsPath = null,
  env = process.env,
  home = homedir(),
  platform = process.platform,
} = {}) {
  const direct = typeof pat === 'string' ? pat.trim() : '';
  if (direct) return direct;

  const envPat = String(env?.EFFICIENCY_MCP_PAT || env?.EFFICIENCY_MCP_TOKEN || '').trim();
  if (envPat) return envPat;

  const resolvedPatPath = patPath || env?.EFFICIENCY_MCP_PAT_PATH || defaultEfficiencyPatPath(home);
  if (resolvedPatPath && existsSync(resolvedPatPath)) {
    try {
      const value = readFileSync(resolvedPatPath, 'utf8').trim();
      if (value) return value;
    } catch {
      // Ignore unreadable file and try next source.
    }
  }

  const resolvedCredPath = credentialsPath || defaultEfficiencyCredentialsPath(home, platform);
  if (resolvedCredPath && existsSync(resolvedCredPath)) {
    try {
      const parsed = JSON.parse(readFileSync(resolvedCredPath, 'utf8'));
      const candidate = String(
        parsed?.pat || parsed?.token || parsed?.access_token || parsed?.accessToken || '',
      ).trim();
      if (candidate) return candidate;
    } catch {
      // Ignore malformed credentials file.
    }
  }
  return '';
}

export function hasEfficiencyPat(options = {}) {
  return Boolean(readEfficiencyPat(options));
}

export function sanitizeSecretError(message, secret = '') {
  let out = String(message || '');
  if (secret && secret.length >= 6) {
    out = out.split(secret).join('<REDACTED>');
  }
  return out.replace(/Bearer\s+[^\s"']+/gi, 'Bearer <REDACTED>');
}

export function parseMcpResponseText(text, contentType = '', expectedId = undefined) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (String(contentType || '').toLowerCase().includes('text/event-stream') || raw.startsWith('event:') || raw.startsWith('data:')) {
    const messages = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        messages.push(JSON.parse(payload));
      } catch {
        // Ignore non-JSON SSE heartbeat frames.
      }
    }
    if (expectedId !== undefined) {
      const exact = messages.find((item) => item && item.id === expectedId);
      if (exact) return exact;
    }
    return messages[messages.length - 1] || null;
  }
  return JSON.parse(raw);
}

export function extractToolText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
}

export function tryParseJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function extractActionId(rawTextOrObj) {
  if (rawTextOrObj && typeof rawTextOrObj === 'object') {
    const direct = rawTextOrObj.action_id || rawTextOrObj.actionId || rawTextOrObj.data?.action_id || rawTextOrObj.data?.actionId;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
  }
  const text = typeof rawTextOrObj === 'string' ? rawTextOrObj : JSON.stringify(rawTextOrObj || '');
  const match = text.match(/action_id["']?\s*[:=]\s*["']?([a-zA-Z0-9._-]+)/i)
    || text.match(/actionId["']?\s*[:=]\s*["']?([a-zA-Z0-9._-]+)/i);
  return match ? match[1] : null;
}

export function parseCodeTasksText(rawText) {
  const parsed = tryParseJson(rawText);
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed.items)) return parsed.items;
    if (Array.isArray(parsed.tasks)) return parsed.tasks;
    if (Array.isArray(parsed.data)) return parsed.data;
  }
  const text = String(rawText || '');
  if (!text.trim() || /No code tasks found/i.test(text)) return [];
  const blocks = text.split(/^---\s*Task\s+\d+\s*---$/m).slice(1);
  const tasks = [];
  for (const block of blocks) {
    const task = { iterationBranches: [] };
    const iterMatch = block.match(/-\s*iterationBranches:\s*(\[[\s\S]*?\])(?:\n-\s|\n*$)/);
    if (iterMatch) {
      const parsedBranches = tryParseJson(iterMatch[1]);
      if (Array.isArray(parsedBranches)) task.iterationBranches = parsedBranches;
    }
    const stripped = iterMatch ? block.replace(iterMatch[0], '') : block;
    for (const line of stripped.split(/\r?\n/)) {
      const m = line.match(/^\s*-\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const [, key, valRaw] = m;
      const val = valRaw.trim();
      switch (key) {
        case 'TaskID': task.taskId = val; break;
        case 'WorkItemID': task.workItemId = val; break;
        case 'WorkItemTitle': task.workItemTitle = val; break;
        case 'Type': task.type = val; break;
        case 'Application': task.application = val; break;
        case 'OwnerSide': task.ownerSide = val; break;
        case 'PlanIteration': task.planIteration = val; break;
        case 'BranchID': task.branchId = val && val !== '0' ? val : null; break;
        case 'BranchName': task.branchName = val || null; break;
        case 'Environment': task.environment = val || null; break;
        case 'CurrentNode': task.currentNode = val || null; break;
        case 'NodeStatus': task.nodeStatus = val || null; break;
        case 'MergeStatus': task.mergeStatus = val || null; break;
        case 'ServiceID': task.serviceId = /^\d+$/.test(val) ? Number(val) : val; break;
        default: task[key] = val; break;
      }
    }
    if (task.taskId || task.application) tasks.push(task);
  }
  return tasks;
}

export function normalizeServiceQuery(rawService, rawNamespace = null) {
  const trimmed = String(rawService || '').trim();
  const fullMatch = trimmed.match(/^([^\s（()）]+)\s*[（(]([^）)]+)[）)]$/);
  if (fullMatch) {
    return {
      service: fullMatch[1].trim(),
      namespace: String(rawNamespace || fullMatch[2]).trim() || null,
    };
  }
  return {
    service: trimmed,
    namespace: rawNamespace ? String(rawNamespace).trim() : null,
  };
}

export function extractMetadataFromEfficiencyDetail(detail = {}, feishuWorkItem = null) {
  const cleanUrl = (v) => {
    const s = String(v || '').trim();
    return /^https?:\/\//i.test(s) ? s : null;
  };
  let productDoc = cleanUrl(detail?.documents?.productDoc) || cleanUrl(detail?.requirementInfo?.doc_link) || null;
  let techDoc = cleanUrl(detail?.documents?.techDoc) || cleanUrl(detail?.requirementInfo?.backend_doc_link) || null;
  let minutesUrl = null;
  let productManager = String(detail?.participants?.productManager || '').trim() || null;
  let qaOwner = String(detail?.participants?.qaOwner || '').trim() || null;
  const priority = String(detail?.priority || '').trim() || null;

  const fields = Array.isArray(feishuWorkItem?.fields)
    ? feishuWorkItem.fields
    : (Array.isArray(feishuWorkItem?.data?.fields) ? feishuWorkItem.data.fields : []);
  for (const field of fields) {
    const key = String(field?.field_key || field?.field_alias || '').trim();
    const val = field?.field_value;
    if (key === 'field_29543d') {
      const candidate = typeof val === 'string' ? val : (val?.url || val?.link || '');
      const match = String(candidate || '').match(/https?:\/\/[^\s"'<>]+\/minutes\/[^\s"'<>]+/i);
      if (match) minutesUrl = match[0];
      else if (cleanUrl(candidate)) minutesUrl = cleanUrl(candidate);
    }
    if (!productDoc && (key === 'wiki' || key === 'description')) {
      const candidate = typeof val === 'string' ? val : (val?.url || val?.link || '');
      const match = String(candidate || '').match(/https?:\/\/[^\s"'<>]+\/(?:wiki|docx)\/[^\s"'<>]+/i);
      if (match) productDoc = match[0];
    }
  }
  return { productDoc, techDoc, minutesUrl, productManager, qaOwner, priority };
}

export function extractMinutesUrlFromFeishuWorkItem(feishuWorkItem) {
  return extractMetadataFromEfficiencyDetail({}, feishuWorkItem).minutesUrl;
}
export function formatIterationDate(versionOrDate) {
  const raw = String(versionOrDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const digits = raw.replace(/^[A-Za-z]+-/, '').replace(/^[iI]/, '');
  if (/^\d{8}$/.test(digits)) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return null;
}

export class EfficiencyMcpClient {
  constructor({
    url = process.env.EFFICIENCY_MCP_URL || DEFAULT_EFFICIENCY_MCP_URL,
    pat = null,
    patPath = null,
    credentialsPath = null,
    env = process.env,
    fetchImpl = globalThis.fetch,
    timeoutMs = 30000,
    clientInfo = { name: 'iteration-workbench', version: '0.1.0' },
  } = {}) {
    this.url = url;
    this.patOptions = { pat, patPath, credentialsPath, env };
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.clientInfo = clientInfo;
    this.sessionId = null;
    this.initialized = false;
    this.nextId = 1;
    this.serverInfo = null;
  }

  getPat() {
    const pat = readEfficiencyPat(this.patOptions);
    if (!pat) {
      throw new Error(
        `未找到轻舟 MCP 个人访问令牌（PAT）。请设置环境变量 EFFICIENCY_MCP_PAT 或写入 ${defaultEfficiencyPatPath()}（chmod 600）。`,
      );
    }
    return pat;
  }

  async sendRpc(method, params = {}, { notify = false } = {}) {
    const pat = this.getPat();
    const id = notify ? undefined : this.nextId++;
    const body = notify
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id, method, params };
    const headers = {
      Authorization: `Bearer ${pat}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      const nextSessionId = res.headers?.get?.('mcp-session-id');
      if (nextSessionId) this.sessionId = nextSessionId;
      if (!res.ok) {
        const snippet = sanitizeSecretError(text.slice(0, 300), pat);
        if (res.status === 401) {
          throw new Error(`轻舟 MCP 认证失败（HTTP 401），请检查 PAT 是否过期或已撤销：${snippet}`);
        }
        throw new Error(`轻舟 MCP 请求失败（HTTP ${res.status}）：${snippet}`);
      }
      if (notify || !text.trim()) return null;
      const parsed = parseMcpResponseText(text, res.headers?.get?.('content-type') || '', id);
      if (parsed?.error) {
        throw new Error(sanitizeSecretError(`轻舟 MCP 错误 [${parsed.error.code ?? 'ERR'}]：${parsed.error.message || JSON.stringify(parsed.error)}`, pat));
      }
      return parsed?.result ?? parsed;
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new Error(`轻舟 MCP 请求超时（>${this.timeoutMs}ms）：${method}`);
      }
      throw new Error(sanitizeSecretError(error?.message || String(error), pat));
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureInitialized() {
    if (this.initialized) return this.serverInfo;
    const result = await this.sendRpc('initialize', {
      protocolVersion: EFFICIENCY_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: this.clientInfo,
    });
    this.serverInfo = result?.serverInfo || null;
    await this.sendRpc('notifications/initialized', {}, { notify: true }).catch(() => {});
    this.initialized = true;
    return this.serverInfo;
  }

  async listTools() {
    await this.ensureInitialized();
    const tools = [];
    let cursor = undefined;
    do {
      const result = await this.sendRpc('tools/list', cursor ? { cursor } : {});
      if (Array.isArray(result?.tools)) tools.push(...result.tools);
      cursor = result?.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(name, args = {}) {
    await this.ensureInitialized();
    const result = await this.sendRpc('tools/call', { name, arguments: args });
    const text = extractToolText(result);
    if (result?.isError) {
      throw new Error(`轻舟 MCP 工具 ${name} 执行失败：${text.slice(0, 400)}`);
    }
    return { raw: result, text, json: tryParseJson(text) };
  }

  async confirmAction(actionId) {
    if (!actionId) throw new Error('缺少待确认的 action_id');
    return this.callTool('confirm_action', { action_id: String(actionId) });
  }

  async close() {
    this.sessionId = null;
    this.initialized = false;
  }
}

function parseJsonStringArray(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  const text = String(raw || '').trim();
  if (!text) return [];
  const parsed = tryParseJson(text);
  if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
  return text.split(/[、,，\s]+/).map((x) => x.trim()).filter(Boolean);
}

function isClosedRequirementStatus(status) {
  const raw = String(status || '').trim();
  if (!raw) return false;
  if (/^(?:closed|terminated|cancelled|canceled|已终止|已取消|已关闭)$/i.test(raw)) return true;
  const parsed = tryParseJson(raw);
  if (parsed && typeof parsed === 'object') {
    if (parsed.is_archived_state === true) return true;
    if (typeof parsed.terminated_at === 'number' && parsed.terminated_at > 0) return true;
    if (/^(?:closed|terminated|cancelled|canceled)$/i.test(String(parsed.state_key || ''))) return true;
  }
  return false;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function readIterationCache(cachePath) {
  if (!cachePath || !existsSync(cachePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeIterationCache(cachePath, map) {
  if (!cachePath) return;
  try {
    mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
    const tmp = `${cachePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, cachePath);
  } catch {
    // Non-fatal cache write failure.
  }
}

export class EfficiencyRequirementReader {
  constructor({
    client = null,
    clientOptions = {},
    cachePath = null,
    now = () => Date.now(),
    concurrency = 6,
    targetVersions = null,
  } = {}) {
    this.externalClient = client;
    this.clientOptions = clientOptions;
    this.cachePath = cachePath;
    this.now = now;
    this.concurrency = concurrency;
    this.explicitVersions = Array.isArray(targetVersions) ? targetVersions : null;
    this.activeClient = null;
  }

  getClient() {
    if (this.externalClient) return this.externalClient;
    if (!this.activeClient) this.activeClient = new EfficiencyMcpClient(this.clientOptions);
    return this.activeClient;
  }

  async read(onProgress = () => {}, { knownRequirements = [] } = {}) {
    const recordedAt = new Date(this.now()).toISOString();
    const client = this.getClient();
    try {
      onProgress('正在通过轻舟 MCP 读取本人需求列表…');
      const allRows = [];
      let total = null;
      let truncated = false;
      for (let page = 1; page <= 10; page++) {
        const res = await client.callTool('query_my_requirements', { page, page_size: 100 });
        const data = res.json;
        if (!data || !Array.isArray(data.items)) {
          throw new RefreshError('MCP_INVALID_RESPONSE', '轻舟 MCP 返回的需求列表格式无效，旧数据已保留。');
        }
        if (typeof data.total === 'number') total = data.total;
        allRows.push(...data.items);
        if (data.items.length < 100 || (total !== null && allRows.length >= total)) break;
        if (page === 10 && total !== null && allRows.length < total) truncated = true;
      }

      const activeRows = allRows.filter((row) => !isClosedRequirementStatus(row.status));

      // Build plan_iteration_id -> SOM-YYYYMMDD label map via cache + representative detail lookup.
      const iterMap = { ...readIterationCache(this.cachePath) };
      let cacheDirty = false;
      const sampleByIterId = new Map();
      for (const row of activeRows) {
        const ids = parseJsonStringArray(row.plan_iteration_id);
        for (const id of ids) {
          if (!iterMap[id] && !sampleByIterId.has(id)) {
            sampleByIterId.set(id, String(row.work_item_id));
          }
        }
      }

      const sampleWorkItemIds = [...new Set(sampleByIterId.values())];
      const detailCache = new Map();
      if (sampleWorkItemIds.length > 0) {
        onProgress(`正在解析 ${sampleWorkItemIds.length} 个规划迭代映射…`);
        await mapWithConcurrency(sampleWorkItemIds, this.concurrency, async (workItemId) => {
          const detailRes = await client.callTool('get_my_requirement_detail', { work_item_id: workItemId });
          const detail = detailRes.json;
          if (!detail || typeof detail !== 'object') return;
          detailCache.set(workItemId, detail);
          const ids = parseJsonStringArray(detail.milestone?.planIterationId);
          const labels = parseJsonStringArray(detail.milestone?.planIteration);
          if (ids.length === labels.length) {
            for (let i = 0; i < ids.length; i++) {
              if (ids[i] && labels[i] && iterMap[ids[i]] !== labels[i]) {
                iterMap[ids[i]] = labels[i];
                cacheDirty = true;
              }
            }
          }
        });
      }
      if (cacheDirty) writeIterationCache(this.cachePath, iterMap);

      const allDiscoveredLabels = Object.values(iterMap).filter(Boolean);
      const today = new Date(this.now() + 8 * 3600000).toISOString().slice(0, 10).replaceAll('-', '');
      const futureVersions = [...new Set(allDiscoveredLabels.map(iterationVersion).filter(Boolean))]
        .filter((v) => v >= today)
        .sort();
      const activeKnownVersions = [
        ...new Set(
          knownRequirements
            .filter((req) => !req.completed && isIterationVersion(req.version))
            .map((req) => req.version),
        ),
      ];

      let selectedVersions;
      if (this.explicitVersions?.length) {
        selectedVersions = [...new Set(this.explicitVersions.filter(isIterationVersion))].sort();
      } else {
        selectedVersions = [...new Set([...activeKnownVersions, ...futureVersions])].sort();
        if (selectedVersions.length === 0) {
          selectedVersions = upcomingIterations(allDiscoveredLabels, this.now());
        }
        if (selectedVersions.length === 0) {
          selectedVersions = [...new Set(allDiscoveredLabels.map(iterationVersion).filter(Boolean))]
            .sort()
            .slice(-2);
        }
      }

      if (selectedVersions.length === 0) {
        throw new RefreshError('EMPTY_LIST', `轻舟 MCP 未发现任何 ${SCOPE.department} 规划迭代需求，旧数据已保留。`);
      }

      // Match rows belonging to selectedVersions
      const candidates = [];
      for (const row of activeRows) {
        const workItemId = String(row.work_item_id || '').trim();
        if (!/^\d{6,20}$/.test(workItemId)) continue;
        const ids = parseJsonStringArray(row.plan_iteration_id);
        const mappedVersions = [
          ...new Set(
            ids
              .map((id) => iterationVersion(iterMap[id]))
              .filter((v) => v && selectedVersions.includes(v)),
          ),
        ].sort();
        if (mappedVersions.length > 0) {
          candidates.push({ row, workItemId, mappedVersions });
        }
      }

      onProgress(`正在核对 ${candidates.length} 条当期需求详情…`);
      const items = [];
      await mapWithConcurrency(candidates, this.concurrency, async ({ row, workItemId, mappedVersions }) => {
        let detail = detailCache.get(workItemId);
        if (!detail) {
          try {
            const detailRes = await client.callTool('get_my_requirement_detail', { work_item_id: workItemId });
            detail = detailRes.json;
          } catch {
            detail = null;
          }
        }
        const ownerName = String(detail?.participants?.backendOwner || '').trim();
        const ownerNames = ownerName.split(/[,，、;\s]+/).map((s) => s.trim()).filter(Boolean);
        if (SCOPE.owner && SCOPE.owner !== '本人' && ownerNames.length > 0 && !ownerNames.includes(SCOPE.owner)) {
          return;
        }
        const detailLabels = parseJsonStringArray(detail?.milestone?.planIteration);
        const detailVersions = [
          ...new Set(detailLabels.map(iterationVersion).filter((v) => v && selectedVersions.includes(v))),
        ].sort();
        const versions = detailVersions.length > 0 ? detailVersions : mappedVersions;
        const primaryVersion = versions[versions.length - 1];
        const title = String(detail?.title || row.title || '').trim();
        if (!title || !primaryVersion) return;

        const canonicalUrl = `https://project.feishu.cn/xlb/story/detail/${workItemId}`;
        let feishuItem = null;
        try {
          const fwRes = await client.callTool('get_feishu_work_item', {
            work_item_id: workItemId,
            work_item_type: 'story',
          });
          feishuItem = fwRes.json || null;
        } catch {
          feishuItem = null;
        }
        const meta = extractMetadataFromEfficiencyDetail(detail, feishuItem);
        items.push({
          id: workItemId,
          title,
          version: primaryVersion,
          ...(versions.length > 1 ? { versions } : {}),
          department: SCOPE.department,
          ownerId: SCOPE.ownerId,
          ...(meta.priority ? { priority: meta.priority } : {}),
          ...(meta.productManager ? { productManager: meta.productManager } : {}),
          ...(meta.qaOwner ? { qaOwner: meta.qaOwner } : {}),
          ...(meta.productDoc ? { productDoc: meta.productDoc } : {}),
          ...(meta.minutesUrl ? { minutesUrl: meta.minutesUrl } : {}),
          source: {
            url: canonicalUrl,
            recordedAt,
            selectionMode: 'efficiency_mcp',
            ...(meta.techDoc ? { techDoc: meta.techDoc } : {}),
            ...(meta.productDoc ? { productDoc: meta.productDoc } : {}),
            ...(meta.minutesUrl ? { minutesUrl: meta.minutesUrl } : {}),
            method: `轻舟 MCP 刷新：后端负责人${SCOPE.owner}，规划迭代 ${versions.map((v) => `${SCOPE.department}-${v}`).join(' / ')}；已过滤已终止/关闭状态。`,
          },
        });
      });

      items.sort((a, b) => a.version.localeCompare(b.version) || a.id.localeCompare(b.id));

      return {
        items,
        recordedAt,
        coverage: truncated ? 'visible_list' : 'current_list',
        completeVersions: truncated ? [] : selectedVersions,
        scope: {
          versions: selectedVersions,
          ownerId: SCOPE.ownerId,
          department: SCOPE.department,
          selectionMode: 'efficiency_mcp',
        },
        qaChecks: [],
        qaWarnings: [],
        skippedItems: [],
        discovery: {
          source: 'efficiency_mcp',
          totalMine: allRows.length,
          message: '（来源：轻舟 MCP，无需外部 Chrome）',
        },
      };
    } catch (error) {
      if (error instanceof RefreshError) throw error;
      throw new RefreshError('EFFICIENCY_MCP_FAILED', error?.message || '轻舟 MCP 刷新失败，旧数据已保留。');
    }
  }

  async close() {
    if (this.activeClient) {
      await this.activeClient.close().catch(() => {});
      this.activeClient = null;
    }
  }
}

export class CompositeRequirementReader {
  constructor({
    efficiencyReader,
    chromeReader,
    canUseEfficiency = () => hasEfficiencyPat(),
  } = {}) {
    this.efficiencyReader = efficiencyReader;
    this.chromeReader = chromeReader;
    this.canUseEfficiency = canUseEfficiency;
    this.lastUsed = null;
  }

  async read(onProgress, options) {
    if (this.efficiencyReader && this.canUseEfficiency()) {
      this.lastUsed = this.efficiencyReader;
      return this.efficiencyReader.read(onProgress, options);
    }
    if (this.chromeReader) {
      this.lastUsed = this.chromeReader;
      return this.chromeReader.read(onProgress, options);
    }
    throw new RefreshError('NO_READER_AVAILABLE', '未检测到轻舟 MCP PAT 且无可用的需求刷新读取器。');
  }

  async close() {
    if (this.lastUsed?.close) {
      await this.lastUsed.close();
    }
  }
}

export function createDefaultRequirementReader({ chromeReader = null, cachePath = null, clientOptions = {} } = {}) {
  return new CompositeRequirementReader({
    efficiencyReader: new EfficiencyRequirementReader({ cachePath, clientOptions }),
    chromeReader,
  });
}

export async function resolveApplicationCi(client, { service, namespace = null }) {
  const spec = normalizeServiceQuery(service, namespace);
  if (!spec.service) throw new Error('缺少微服务名称（--service）');

  const queryArgs = { keyword: spec.service, page: 1, page_size: 20 };
  if (spec.namespace) queryArgs.namespace = spec.namespace;

  const listRes = await client.callTool('query_app_services', queryArgs);
  const candidates = [];
  const data = listRes.json;
  const rows = Array.isArray(data)
    ? data
    : (Array.isArray(data?.items) ? data.items : (Array.isArray(data?.services) ? data.services : []));

  for (const row of rows) {
    const name = String(row.app_code || row.appCode || row.name || row.serviceName || '').trim();
    const ns = String(row.namespace || row.k8sNamespace || '').trim();
    const ciId = Number(row.applicationCiId ?? row.application_ci_id ?? row.ciId ?? row.ci_id ?? 0);
    const appServiceId = Number(row.id ?? row.serviceId ?? row.service_id ?? 0);
    if (!name) continue;
    if (name.toLowerCase() === spec.service.toLowerCase() && (!spec.namespace || !ns || ns.toLowerCase() === spec.namespace.toLowerCase())) {
      candidates.push({ name, namespace: ns || null, applicationCiId: ciId || null, appServiceId: appServiceId || null, raw: row });
    }
  }

  if (candidates.length === 0) {
    const searchRes = await client.callTool('search_application', { keyword: spec.service });
    const sData = searchRes.json;
    const sRows = Array.isArray(sData)
      ? sData
      : (Array.isArray(sData?.items) ? sData.items : (Array.isArray(sData?.applications) ? sData.applications : []));
    for (const row of sRows) {
      const name = String(row.app_code || row.appCode || row.name || row.application || '').trim();
      const ns = String(row.namespace || '').trim();
      const ciId = Number(row.applicationCiId ?? row.application_ci_id ?? row.ciId ?? row.ci_id ?? row.id ?? 0);
      if (name.toLowerCase() === spec.service.toLowerCase() && (!spec.namespace || !ns || ns.toLowerCase() === spec.namespace.toLowerCase())) {
        candidates.push({ name, namespace: ns || null, applicationCiId: ciId || null, appServiceId: Number(row.serviceId || 0) || null, raw: row });
      }
    }
  }

  if (candidates.length === 0) {
    throw new Error(`未在轻舟 CMDB 中找到微服务「${spec.service}${spec.namespace ? `（${spec.namespace}）` : ''}」`);
  }
  if (candidates.length > 1) {
    throw new Error(
      `匹配到多个同名微服务，请通过 --namespace 指定命名空间：${candidates.map((c) => `${c.name}${c.namespace ? `(${c.namespace})` : ''}`).join('、')}`,
    );
  }
  const hit = candidates[0];
  if (!hit.applicationCiId && hit.appServiceId) {
    const detailRes = await client.callTool('get_app_service_detail', { service_id: hit.appServiceId });
    const d = detailRes.json;
    hit.applicationCiId = Number(d?.service?.applicationCiId ?? d?.applicationCiId ?? d?.application_ci_id ?? 0) || null;
  }
  if (!hit.applicationCiId) {
    throw new Error(`已定位微服务 ${hit.name}，但未能解析其 CMDB applicationCiId`);
  }
  return hit;
}

export function detectSurfacesFromQingzhouTasks(tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (!list.length) return null;
  let java = false;
  let pc = false;
  let rn = false;
  for (const t of list) {
    const side = String(t.ownerSide || '').toUpperCase();
    const app = String(t.application || t.repo || '').toLowerCase();
    if (side === 'BACKEND') java = true;
    else if (side === 'PC' || /web|admin|pc/.test(app)) pc = true;
    else if (side === 'APP' || /rn|app|mobile|mini/.test(app)) rn = true;
    else java = true;
  }
  return { java, pc, rn, app: rn, source: 'efficiency_mcp' };
}

export async function syncQingzhouContext(client, { requirementId, store = null, apply = false } = {}) {
  if (!requirementId) throw new Error('缺少需求 ID（requirementId）');
  const [detailRes, tasksRes, feishuRes] = await Promise.all([
    client.callTool('get_my_requirement_detail', { work_item_id: String(requirementId) }).catch(() => ({ json: null, text: '' })),
    client.callTool('query_code_tasks', { work_item_id: String(requirementId), page: 1, page_size: 50 }),
    client.callTool('get_feishu_work_item', { work_item_id: String(requirementId), work_item_type: 'story' }).catch(() => ({ json: null, text: '' })),
  ]);

  const detail = detailRes.json || null;
  const meta = extractMetadataFromEfficiencyDetail(detail, feishuRes.json || null);
  const tasks = parseCodeTasksText(tasksRes.text);
  const backendTasks = tasks.filter((t) => String(t.ownerSide || '').toUpperCase() === 'BACKEND' || !t.ownerSide);
  const frontendTasks = tasks.filter((t) => ['PC', 'APP', 'FRONTEND', 'H5', 'MINI'].includes(String(t.ownerSide || '').toUpperCase()));

  const detailTaskById = new Map();
  for (const ct of detail?.codeTasks || []) {
    if (ct?.id) detailTaskById.set(String(ct.id), ct);
  }

  const normalizedTasks = tasks.map((task) => {
    const extra = detailTaskById.get(String(task.taskId)) || {};
    return {
      taskId: task.taskId || extra.id || null,
      workItemId: String(task.workItemId || requirementId),
      application: task.application || extra.application || null,
      ownerSide: task.ownerSide || extra.ownerSide || null,
      module: extra.module || null,
      repo: extra.codeRepository || null,
      repoId: extra.codeRepositoryId ? String(extra.codeRepositoryId) : null,
      serviceId: task.serviceId || extra.applicationId || null,
      branchId: task.branchId ? String(task.branchId) : null,
      branchName: task.branchName || null,
      environment: task.environment || null,
      currentNode: task.currentNode || null,
      nodeStatus: task.nodeStatus || null,
      mergeStatus: task.mergeStatus || null,
      iterationBranches: (task.iterationBranches || []).map((ib) => ({
        iterationBranchId: ib.iterationBranchId != null ? String(ib.iterationBranchId) : null,
        iterationBranchName: ib.iterationBranchName || null,
        branchType: ib.branchType || null,
        bindingStatus: ib.bindingStatus || null,
        iterationCode: ib.iterationCode || null,
        releaseWindowDate: ib.releaseWindowDate || null,
        currentEnvironment: ib.currentEnvironment || null,
        currentNode: ib.currentNode || null,
        isArchived: Boolean(ib.isArchived),
      })),
    };
  });

  const deliveryContext = {
    source: 'efficiency_mcp',
    syncedAt: new Date().toISOString(),
    requirementId: String(requirementId),
    planIterations: parseJsonStringArray(detail?.milestone?.planIteration),
    techDoc: detail?.documents?.techDoc || null,
    tasks: normalizedTasks,
  };

  const detectedSurfaces = detectSurfacesFromQingzhouTasks(normalizedTasks);

  let persisted = false;
  if (apply && store) {
    const existing = store.get(String(requirementId));
    if (existing) {
      const existingRepos = Array.isArray(existing.repos) ? existing.repos : [];
      const existingRepoNames = new Set(existingRepos.map((r) => (typeof r === 'string' ? r : r?.name || r?.repo || '')).filter(Boolean));
      const newRepos = [...existingRepos];
      for (const t of normalizedTasks) {
        const name = t.repo || t.application;
        if (name && !existingRepoNames.has(name)) {
          existingRepoNames.add(name);
          newRepos.push(name);
        }
      }
      const branchNames = [
        ...new Set([
          ...(Array.isArray(existing.branches) ? existing.branches : []),
          ...normalizedTasks.filter((x) => x.branchName).map((x) => x.branchName),
        ]),
      ];
      const keepExistingSurfaces = ['manual', 'prd_analysis'].includes(existing.detectedSurfaces?.source);
      const nextSurfaces = keepExistingSurfaces
        ? existing.detectedSurfaces
        : (detectedSurfaces || existing.detectedSurfaces);
      const prevPrd = existing.prdReview || {};
      const nextPrdReview = (meta.productDoc || meta.productManager || existing.prdReview)
        ? {
            ...prevPrd,
            prdUrl: prevPrd.prdUrl || meta.productDoc || '',
            pmName: prevPrd.pmName || meta.productManager || '',
          }
        : undefined;
      store.import([{
        ...existing,
        ...(meta.priority ? { priority: meta.priority } : {}),
        ...(meta.productManager ? { productManager: meta.productManager } : {}),
        ...(meta.qaOwner ? { qaOwner: meta.qaOwner } : {}),
        ...(meta.productDoc ? { productDoc: meta.productDoc } : {}),
        ...(meta.minutesUrl ? { minutesUrl: meta.minutesUrl } : {}),
        ...(nextPrdReview ? { prdReview: nextPrdReview } : {}),
        repos: newRepos,
        branches: branchNames,
        ...(nextSurfaces ? { detectedSurfaces: nextSurfaces } : {}),
        deliveryContext,
      }]);
      try {
        if (typeof store.upsertDagNode === 'function') {
          store.upsertDagNode(String(requirementId), 'n1_sync_base', {
            status: 'done',
            evidence: `已同步轻舟上下文（${normalizedTasks.length} 个任务${meta.productDoc ? ' · 已绑定PRD' : ''}${meta.productManager ? ` · 产品:${meta.productManager}` : ''}）`,
          });
        }
      } catch { /* ignore */ }
      persisted = true;
    }
  }

  return {
    requirementId: String(requirementId),
    title: detail?.title || normalizedTasks[0]?.workItemTitle || null,
    planIterations: deliveryContext.planIterations,
    techDoc: meta.techDoc || deliveryContext.techDoc,
    productDoc: meta.productDoc,
    minutesUrl: meta.minutesUrl,
    productManager: meta.productManager,
    qaOwner: meta.qaOwner,
    priority: meta.priority,
    totalTasks: normalizedTasks.length,
    backendTaskCount: backendTasks.length,
    frontendTaskCount: frontendTasks.length,
    detectedSurfaces,
    tasks: normalizedTasks,
    persisted,
  };
}

export async function addQingzhouCodeTaskViaMcp(client, {
  requirementId,
  service,
  namespace = null,
  ownerSide = 'BACKEND',
  dryRun = false,
} = {}) {
  if (!requirementId) throw new Error('缺少需求 ID（requirementId）');
  const spec = normalizeServiceQuery(service, namespace);
  if (!spec.service) throw new Error('缺少微服务名称（--service）');

  const existingRes = await client.callTool('query_code_tasks', {
    work_item_id: String(requirementId),
    owner_side: ownerSide,
    page: 1,
    page_size: 50,
  });
  const existingTasks = parseCodeTasksText(existingRes.text);
  const existingHit = existingTasks.find(
    (t) => String(t.application || '').toLowerCase() === spec.service.toLowerCase(),
  );
  if (existingHit) {
    return {
      action: 'reused',
      via: 'efficiency_mcp',
      requirementId: String(requirementId),
      service: spec.service,
      ownerSide,
      task: existingHit,
    };
  }

  const app = await resolveApplicationCi(client, spec);
  const preview = await client.callTool('create_code_tasks', {
    work_item_id: String(requirementId),
    application_ids: [Number(app.applicationCiId)],
    owner_side: ownerSide,
  });
  const actionId = extractActionId(preview.json || preview.text);

  if (dryRun) {
    return {
      action: 'dry_run',
      via: 'efficiency_mcp',
      requirementId: String(requirementId),
      service: app.name,
      namespace: app.namespace,
      applicationCiId: app.applicationCiId,
      ownerSide,
      actionId,
      preview: preview.json || preview.text,
    };
  }

  if (!actionId) {
    throw new Error(`create_code_tasks 未返回可确认的 action_id：${preview.text.slice(0, 300)}`);
  }
  const confirmed = await client.confirmAction(actionId);
  const afterRes = await client.callTool('query_code_tasks', {
    work_item_id: String(requirementId),
    owner_side: ownerSide,
    page: 1,
    page_size: 50,
  });
  const afterTasks = parseCodeTasksText(afterRes.text);
  const createdTask = afterTasks.find(
    (t) => String(t.application || '').toLowerCase() === app.name.toLowerCase(),
  ) || null;

  return {
    action: 'created',
    via: 'efficiency_mcp',
    requirementId: String(requirementId),
    service: app.name,
    namespace: app.namespace,
    applicationCiId: app.applicationCiId,
    ownerSide,
    actionId,
    confirmed: confirmed.json || confirmed.text,
    task: createdTask,
  };
}

export async function prepareQingzhouBranchViaMcp(client, {
  requirementId,
  service,
  namespace = null,
  ownerSide = 'BACKEND',
  branchType = 'requirement',
  branchName = null,
  existingBranch = null,
  baseBranch = null,
  iterationDate = null,
  bindIteration = true,
  dryRun = false,
} = {}) {
  if (!requirementId) throw new Error('缺少需求 ID（requirementId）');
  const spec = normalizeServiceQuery(service, namespace);
  if (!spec.service) throw new Error('缺少微服务名称（--service）');

  const tasksRes = await client.callTool('query_code_tasks', {
    work_item_id: String(requirementId),
    owner_side: ownerSide,
    page: 1,
    page_size: 50,
  });
  const tasks = parseCodeTasksText(tasksRes.text);
  const task = tasks.find((t) => String(t.application || '').toLowerCase() === spec.service.toLowerCase());
  if (!task || !task.taskId) {
    throw new Error(`未找到需求 ${requirementId} 在服务 ${spec.service} 下的 ${ownerSide} 代码任务，请先执行 wb qingzhou-add-task ${requirementId} --service ${spec.service}`);
  }

  let branchAction = 'reused';
  let branchId = task.branchId ? String(task.branchId) : null;
  let finalBranchName = task.branchName || null;
  let branchPreview = null;

  if (!branchId) {
    const repoCtx = await client.callTool('query_workitem_repository_branches', { task_id: String(task.taskId) });
    const createArgs = {
      type: branchType,
      task_id: String(task.taskId),
      branch_source: existingBranch ? 'existing' : 'create',
    };
    if (existingBranch) {
      createArgs.name = existingBranch;
      createArgs.existing_branch_name = existingBranch;
    } else if (branchName) {
      createArgs.name = branchName;
    }
    if (baseBranch) createArgs.base_branch = baseBranch;

    const preview = await client.callTool('create_branch', createArgs);
    const actionId = extractActionId(preview.json || preview.text);
    branchPreview = { actionId, repoContext: repoCtx.json || repoCtx.text, preview: preview.json || preview.text };

    if (dryRun) {
      branchAction = 'dry_run';
    } else {
      if (!actionId) throw new Error(`create_branch 未返回 action_id：${preview.text.slice(0, 300)}`);
      await client.confirmAction(actionId);
      const refreshed = await client.callTool('query_code_tasks', {
        work_item_id: String(requirementId),
        owner_side: ownerSide,
        page: 1,
        page_size: 50,
      });
      const updatedTask = parseCodeTasksText(refreshed.text).find((t) => String(t.taskId) === String(task.taskId));
      branchId = updatedTask?.branchId ? String(updatedTask.branchId) : null;
      finalBranchName = updatedTask?.branchName || branchName || existingBranch || null;
      branchAction = 'created';
    }
  }

  let iterationResult = { action: 'skipped' };
  const normalizedDate = formatIterationDate(iterationDate);
  if (bindIteration && normalizedDate && branchId) {
    const expectedCode = `I${normalizedDate.replaceAll('-', '')}`;
    const alreadyBound = (task.iterationBranches || []).find(
      (ib) => !ib.isArchived && (ib.iterationCode === expectedCode || String(ib.releaseWindowDate || '').startsWith(normalizedDate)),
    );
    if (alreadyBound) {
      iterationResult = { action: 'reused', iterationBranch: alreadyBound };
    } else {
      const app = await resolveApplicationCi(client, spec);
      const iterCtxRes = await client.callTool('get_iteration_branch_create_context', {
        service_id: String(app.applicationCiId),
        expected_release_date: normalizedDate,
      });
      const iterCtx = iterCtxRes.json || {};
      const existingIter = iterCtx.existingBranch || iterCtx.existing_branch || iterCtx.existingIterationBranch || null;
      const existingIterId = existingIter?.id || existingIter?.branchId || existingIter?.iterationBranchId || iterCtx.existingBranchId || null;

      if (existingIterId) {
        const scopeRes = await client.callTool('get_iteration_branch_scope', {
          iteration_branch_id: String(existingIterId),
        });
        const scope = scopeRes.json || {};
        const scopeToken = scope.scope_token || scope.scopeToken;
        const currentReqs = (scope.requirement_branch_ids || scope.requirementBranchIds || (scope.requirements || []).map((r) => r.branch_id ?? r.branchId ?? r.id))
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0);
        const currentDefects = (scope.defect_branch_ids || scope.defectBranchIds || (scope.defects || []).map((d) => d.branch_id ?? d.branchId ?? d.id))
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0);
        const numBranchId = Number(branchId);
        const desiredReqs = branchType === 'defect' ? currentReqs : [...new Set([...currentReqs, numBranchId])];
        const desiredDefects = branchType === 'defect' ? [...new Set([...currentDefects, numBranchId])] : currentDefects;

        if (!scopeToken) {
          throw new Error(`get_iteration_branch_scope 未返回 scope_token（iteration_branch_id=${existingIterId}）`);
        }
        const updatePreview = await client.callTool('update_iteration_branch_scope', {
          iteration_branch_id: String(existingIterId),
          scope_token: String(scopeToken),
          desired_requirement_branch_ids: desiredReqs,
          desired_defect_branch_ids: desiredDefects,
        });
        const updateActionId = extractActionId(updatePreview.json || updatePreview.text);
        if (dryRun) {
          iterationResult = {
            action: 'dry_run_bind_existing',
            iterationBranchId: String(existingIterId),
            actionId: updateActionId,
            preview: updatePreview.json || updatePreview.text,
          };
        } else {
          if (!updateActionId) throw new Error(`update_iteration_branch_scope 未返回 action_id：${updatePreview.text.slice(0, 300)}`);
          const confirmed = await client.confirmAction(updateActionId);
          iterationResult = {
            action: 'bound_existing',
            iterationBranchId: String(existingIterId),
            actionId: updateActionId,
            confirmed: confirmed.json || confirmed.text,
          };
        }
      } else {
        const repoId = String(iterCtx.repository_id || iterCtx.repositoryId || iterCtx.repository?.id || '');
        if (!repoId) {
          throw new Error(`get_iteration_branch_create_context 未返回 repository_id（service=${spec.service}）`);
        }
        const numBranchId = Number(branchId);
        const createIterPreview = await client.callTool('create_iteration_branch', {
          service_id: String(app.applicationCiId),
          repository_id: repoId,
          expected_release_date: normalizedDate,
          requirement_branch_ids: branchType === 'defect' ? [] : [numBranchId],
          defect_branch_ids: branchType === 'defect' ? [numBranchId] : [],
        });
        const createIterActionId = extractActionId(createIterPreview.json || createIterPreview.text);
        if (dryRun) {
          iterationResult = {
            action: 'dry_run_create_iteration',
            expectedReleaseDate: normalizedDate,
            actionId: createIterActionId,
            preview: createIterPreview.json || createIterPreview.text,
          };
        } else {
          if (!createIterActionId) throw new Error(`create_iteration_branch 未返回 action_id：${createIterPreview.text.slice(0, 300)}`);
          const confirmed = await client.confirmAction(createIterActionId);
          iterationResult = {
            action: 'created_iteration',
            expectedReleaseDate: normalizedDate,
            actionId: createIterActionId,
            confirmed: confirmed.json || confirmed.text,
          };
        }
      }
    }
  }

  return {
    via: 'efficiency_mcp',
    requirementId: String(requirementId),
    service: spec.service,
    taskId: String(task.taskId),
    branchAction,
    branchId,
    branchName: finalBranchName,
    ...(branchPreview ? { branchPreview } : {}),
    iteration: iterationResult,
  };
}

export async function deployQingzhouTestViaMcp(client, {
  requirementId,
  service,
  ownerSide = null,
  iterationBranchId = null,
  mergeMessage = null,
  skipMerge = false,
  resumeTest = true,
  startIfManual = false,
  dryRun = false,
} = {}) {
  if (!requirementId) throw new Error('缺少需求 ID（requirementId）');
  const spec = normalizeServiceQuery(service);
  if (!spec.service) throw new Error('缺少微服务名称（--service）');

  const queryArgs = {
    work_item_id: String(requirementId),
    page: 1,
    page_size: 50,
  };
  if (ownerSide) queryArgs.owner_side = ownerSide;
  const tasksRes = await client.callTool('query_code_tasks', queryArgs);
  const tasks = parseCodeTasksText(tasksRes.text);
  const task = tasks.find((t) => String(t.application || '').toLowerCase() === spec.service.toLowerCase());
  if (!task || !task.branchId) {
    throw new Error(`未找到需求 ${requirementId} 在服务 ${spec.service} 下的有效需求分支，请先准备分支`);
  }

  const activeIters = (task.iterationBranches || []).filter((ib) => !ib.isArchived);
  let targetIter = null;
  if (iterationBranchId) {
    targetIter = activeIters.find((ib) => String(ib.iterationBranchId) === String(iterationBranchId));
    if (!targetIter) {
      throw new Error(`指定的迭代分支 ${iterationBranchId} 未绑定在任务 ${task.taskId} 上`);
    }
  } else if (activeIters.length === 1) {
    targetIter = activeIters[0];
  } else if (activeIters.length > 1) {
    throw new Error(
      `该需求分支绑定了多个未归档迭代，请用 --iteration-branch-id 明确指定：${activeIters.map((i) => `${i.iterationBranchId}(${i.iterationBranchName})`).join('、')}`,
    );
  } else {
    throw new Error(`需求分支 ${task.branchName} 尚未绑定任何迭代分支`);
  }

  const envName = String(targetIter.currentEnvironment || '').toLowerCase();
  if (['staging', 'prod-gray', 'gray', 'prod'].includes(envName)) {
    throw new Error(`安全拦截：目标迭代分支当前环境为 ${envName}，wb qingzhou-deploy 仅允许操作 dev/test 环境，禁止触碰预发、灰度或生产`);
  }

  const targetIterId = String(targetIter.iterationBranchId);
  const steps = { merge: { action: 'skipped' }, pipeline: { action: 'none' } };

  if (!skipMerge) {
    const mergeArgs = {
      branch_id: String(task.branchId),
      iteration_branch_id: targetIterId,
    };
    if (mergeMessage) mergeArgs.merge_message = mergeMessage;
    const mergePreview = await client.callTool('merge_branch', mergeArgs);
    const mergeActionId = extractActionId(mergePreview.json || mergePreview.text);
    if (dryRun) {
      steps.merge = { action: 'dry_run', actionId: mergeActionId, preview: mergePreview.json || mergePreview.text };
    } else {
      if (!mergeActionId) throw new Error(`merge_branch 未返回 action_id：${mergePreview.text.slice(0, 300)}`);
      const confirmed = await client.confirmAction(mergeActionId);
      steps.merge = { action: 'merged', actionId: mergeActionId, confirmed: confirmed.json || confirmed.text };
    }
  }

  const wfRes = await client.callTool('query_workflow_status', {
    app_name: spec.service,
    branch_id: targetIterId,
  });
  const wfText = wfRes.text || '';

  if (resumeTest && /suspend|release_test|等待人工确认|暂停/i.test(wfText)) {
    const resumePreview = await client.callTool('resume_workflow', {
      branch_id: targetIterId,
      environment: 'test',
    });
    const resumeActionId = extractActionId(resumePreview.json || resumePreview.text);
    if (dryRun) {
      steps.pipeline = { action: 'dry_run_resume_test', actionId: resumeActionId, preview: resumePreview.json || resumePreview.text };
    } else if (resumeActionId) {
      const confirmed = await client.confirmAction(resumeActionId);
      steps.pipeline = { action: 'resumed_test', actionId: resumeActionId, confirmed: confirmed.json || confirmed.text };
    }
  } else if (startIfManual && !/running|in_progress|suspend/i.test(wfText)) {
    const startPreview = await client.callTool('start_iteration_pipeline', { branch_id: targetIterId });
    const startActionId = extractActionId(startPreview.json || startPreview.text);
    if (dryRun) {
      steps.pipeline = { action: 'dry_run_start', actionId: startActionId, preview: startPreview.json || startPreview.text };
    } else if (startActionId) {
      const confirmed = await client.confirmAction(startActionId);
      steps.pipeline = { action: 'started', actionId: startActionId, confirmed: confirmed.json || confirmed.text };
    }
  }

  return {
    via: 'efficiency_mcp',
    requirementId: String(requirementId),
    service: spec.service,
    branchId: String(task.branchId),
    branchName: task.branchName,
    iterationBranchId: targetIterId,
    iterationBranchName: targetIter.iterationBranchName,
    steps,
    workflow: wfRes.json || wfRes.text,
  };
}

export async function queryQingzhouDeployStatusViaMcp(client, {
  requirementId,
  service = null,
  ownerSide = null,
  environment = 'test',
  includeDiagnose = true,
  includeLanes = false,
} = {}) {
  if (!requirementId) throw new Error('缺少需求 ID（requirementId）');
  const queryArgs = {
    work_item_id: String(requirementId),
    page: 1,
    page_size: 50,
  };
  if (ownerSide) queryArgs.owner_side = ownerSide;
  const tasksRes = await client.callTool('query_code_tasks', queryArgs);
  let tasks = parseCodeTasksText(tasksRes.text);
  if (service) {
    const spec = normalizeServiceQuery(service);
    tasks = tasks.filter((t) => String(t.application || '').toLowerCase() === spec.service.toLowerCase());
  }

  const services = [];
  for (const task of tasks) {
    const activeIters = (task.iterationBranches || []).filter((ib) => !ib.isArchived);
    const iter = activeIters[activeIters.length - 1] || null;
    const item = {
      taskId: task.taskId,
      application: task.application,
      ownerSide: task.ownerSide || null,
      serviceId: task.serviceId,
      branchId: task.branchId,
      branchName: task.branchName,
      iterationBranch: iter,
      workflow: null,
      deployment: null,
      diagnosis: null,
      lanes: null,
    };

    if (iter?.iterationBranchId) {
      const [wfRes, depRes] = await Promise.all([
        client.callTool('query_workflow_status', {
          app_name: task.application,
          branch_id: String(iter.iterationBranchId),
        }).catch((e) => ({ json: null, text: `error: ${e.message}` })),
        client.callTool('query_deployment_status', {
          app_name: task.application,
          environment,
        }).catch((e) => ({ json: null, text: `error: ${e.message}` })),
      ]);
      item.workflow = wfRes.json || wfRes.text;
      item.deployment = depRes.json || depRes.text;

      if (includeDiagnose && /fail|error/i.test(wfRes.text || '')) {
        const diagRes = await client.callTool('diagnose_branch_pipeline', {
          branch_id: String(iter.iterationBranchId),
          environment,
        }).catch((e) => ({ json: null, text: `error: ${e.message}` }));
        item.diagnosis = diagRes.json || diagRes.text;
      }
    }

    if (includeLanes && task.serviceId) {
      const e2eRes = await client.callTool('get_e2e_context', {
        service_id: Number(task.serviceId),
        environment: environment === 'dev' ? 'dev' : 'test',
      }).catch((e) => ({ json: null, text: `error: ${e.message}` }));
      item.lanes = e2eRes.json || e2eRes.text;
    }

    services.push(item);
  }

  return {
    via: 'efficiency_mcp',
    requirementId: String(requirementId),
    environment,
    serviceCount: services.length,
    services,
  };
}
