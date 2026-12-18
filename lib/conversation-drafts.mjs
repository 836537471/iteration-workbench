import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ContinuationError } from './continuation.mjs';
import { isInIteration, requirementVersions } from './iterations.mjs';
import { isRequirementGroup, groupContext } from './requirement-groups.mjs';
import { SCOPE, deriveRequirementState, getStepMeta } from './workflow.mjs';
import { getProfile } from './profile.mjs';
import {
  buildDraftOpenUrl,
  buildThreadOpenUrl,
  getClientMeta,
  isClientId,
  normalizeClientId,
  resolveRequirementClient,
} from './client-providers.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const unsentStatuses = new Set(['prepared', 'waiting', 'conflict']);

function readHeadText(filePath, maxBytes = 64 * 1024) {
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function extractQoderUserText(obj) {
  if (typeof obj?.humanInput?.text === 'string' && obj.humanInput.text) return obj.humanInput.text;
  const content = obj?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function parseAntigravityTime(value) {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('0001-01-01')) return NaN;
  return Date.parse(value.includes('T') ? value : value.replace(' ', 'T'));
}

export function buildDraftPrompt(item, marker, clientId = 'codex') {
  const profile = getProfile();
  const client = normalizeClientId(clientId);
  const clientName = getClientMeta(client).name;
  const derived = item.derived || deriveRequirementState(item);
  const stepMeta = getStepMeta(derived.focusStepKey) || getStepMeta('confirm');
  const groupBlock = groupContext(item);
  const titleHint = client === 'codex'
    ? `开始后先把当前会话标题设为「${item.title}」。`
    : `请在当前 ${clientName} 会话保持主题对应「${item.title}」。`;
  const allVersions = requirementVersions(item);
  const iterTag = allVersions.length ? allVersions.map((v) => `${SCOPE.department}-${v}`).join(' / ') : `${SCOPE.department}-${item.version}`;
  const xlbWtCmd = `node "${join(profile.workspaceRoot, 'scripts/xlb-wt.mjs')}"`;
  return `[迭代工作台 · 新建会话] ${isRequirementGroup(item) ? '合并任务' : '需求'}：${item.title}（${isRequirementGroup(item) ? '工作台任务编号 ' : '#'}${item.id}，${iterTag}，负责人：${SCOPE.owner}）
工作台关联码：${marker}
需求链接：${item.source.url}
${groupBlock ? `${groupBlock.trimEnd()}\n` : ''}- 会话与目录：${titleHint}优先用 \`${xlbWtCmd} create ${item.id} <轻舟分支> ${item.version || '20270111'} <涉及子仓...>\` 拉起隔离全栈 Worktree 独立窗口；单服务进 \`${profile.workspaceRoot}/<服务>\`，多服务用 \`${profile.workspaceRoot}\`。
- 门店全栈融合链（按需加载，不降级）：
  1) 预审拆解与双基线：先跑 \`${xlbWtCmd} iter-base\` 核对 \`origin/prod\` + 上一迭代未合入分支 → 调 \`store-ops-prd-review\`（23专题）预审；大需求输出纵向切片并调 \`test-case-design\` 自动写用例；常规需求走 Fast 快车道「一页纸决策卡（Mermaid 小图 + 默认建议）」1 次拍板直通；
  2) 全栈编码与审查：轻舟建任务/分支/查部署优先走 **\`efficiency\` MCP**（严禁默认调 Chrome 爬虫弹窗）；后端自写 PC（\`frontend-backend-handbook\`）/ RN（\`design-to-code-max\`）跳过“等前端”等待；审查串联 \`${profile.wbCliCommand} review ${item.id}\`（OCR + JPA \`@Entity\` 脏检查红线）+ \`oceanbase-sql-review\` + \`ai-extreme-polish\` 13 不变量；
  3) E2E 冒烟与收口：查日志/Trace 优先走 **\`observability-mcp\`**；三端冒烟跑 \`auto-smoke\`（Chrome/Ego Lite + RN）产出脱敏图 → \`${profile.wbCliCommand} copy-image --dir <截图目录>\` 免弹窗 \`Meta+v\` 贴坚果 → \`${profile.wbCliCommand} team-sync\` 同步作战总盘。
- 规则与工具：按需结合 \`store-ops-delivery\` 与 \`iteration-delivery\`（当前步 \`${stepMeta.reference}\`）；用 \`${profile.wbCliCommand}\` 查状态/预检/归档/写步骤，不代表用户确认任何未确认细节。`;
}

// Only inspect first-message markers in the local catalog, never resume a task,
// write client storage, or read/export conversation histories.
export class DraftThreadReader {
  constructor({
    codexHome = join(homedir(), '.codex'),
    antigravityHome = join(homedir(), '.gemini/antigravity'),
    qoderHome = join(homedir(), '.qoder'),
  } = {}) {
    this.codexHome = codexHome;
    this.antigravityHome = antigravityHome;
    this.qoderHome = qoderHome;
  }

  findCodex(drafts) {
    if (!drafts.length) return {};
    let db;
    try {
      db = new DatabaseSync(join(this.codexHome, 'state_5.sqlite'), { readOnly: true });
      db.exec('PRAGMA busy_timeout=250');
      const query = db.prepare(`SELECT id FROM threads WHERE archived=0 AND has_user_event=1
        AND created_at>=? AND instr(first_user_message,?)>0 ORDER BY created_at DESC LIMIT 2`);
      return Object.fromEntries(
        drafts.map((draft) => [
          draft.requirementId,
          query
            .all(Math.floor(Date.parse(draft.at) / 1000) - 5, `工作台关联码：${draft.marker}`)
            .map((row) => row.id)
            .filter((id) => uuid.test(id)),
        ]),
      );
    } finally {
      db?.close();
    }
  }

  findAntigravity(drafts) {
    if (!drafts.length) return {};
    let db;
    const childIds = new Set();
    const candidates = new Map();
    try {
      db = new DatabaseSync(join(this.antigravityHome, 'conversation_summaries.db'), { readOnly: true });
      db.exec('PRAGMA busy_timeout=250');
      const rows = db.prepare(`
        SELECT conversation_id, last_modified_time, last_user_input_time, parent_conversation_id
        FROM conversation_summaries
        ORDER BY last_modified_time DESC LIMIT 120
      `).all();
      for (const row of rows) {
        const id = row.conversation_id;
        if (!uuid.test(id || '')) continue;
        if (row.parent_conversation_id) {
          childIds.add(id);
          continue;
        }
        const modified = Math.max(
          parseAntigravityTime(row.last_modified_time) || 0,
          parseAntigravityTime(row.last_user_input_time) || 0,
        );
        candidates.set(id, modified);
      }
      try {
        for (const row of db.prepare('SELECT conversation_id FROM conversation_parents').all()) {
          if (row?.conversation_id) childIds.add(row.conversation_id);
        }
      } catch { /* Optional table in older schemas or test fixtures. */ }
    } catch {
      /* Fall back to scanning brain transcripts directly when DB is temporarily unavailable. */
    } finally {
      db?.close();
    }

    // Also scan recent brain/<uuid> transcript files directly in case summary DB lags behind disk writes.
    const brainDir = join(this.antigravityHome, 'brain');
    let brainEntries = [];
    try { brainEntries = readdirSync(brainDir, { withFileTypes: true }); } catch { /* Ignore missing brain dir. */ }
    for (const entry of brainEntries) {
      if (!entry.isDirectory() || !uuid.test(entry.name) || childIds.has(entry.name)) continue;
      const transcriptPath = join(brainDir, entry.name, '.system_generated/logs/transcript.jsonl');
      try {
        const info = statSync(transcriptPath);
        candidates.set(entry.name, Math.max(candidates.get(entry.name) || 0, info.mtimeMs));
      } catch { /* Transcript not created yet. */ }
    }

    if (!candidates.size && !brainEntries.length) {
      throw new Error('Antigravity local storage unavailable');
    }

    const ordered = [...candidates.entries()].sort((a, b) => b[1] - a[1]);
    const firstMessages = new Map();
    const readFirstUserInput = (conversationId) => {
      if (firstMessages.has(conversationId)) return firstMessages.get(conversationId);
      let entry = { text: '', createdAt: NaN };
      try {
        const transcriptPath = join(this.antigravityHome, 'brain', conversationId, '.system_generated/logs/transcript.jsonl');
        const head = readHeadText(transcriptPath, 96 * 1024);
        for (const raw of head.split('\n')) {
          const line = raw.trim();
          if (!line) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
            entry = { text: obj.content, createdAt: Date.parse(obj.created_at) };
            break;
          }
        }
      } catch { /* Transcript may not exist yet. */ }
      firstMessages.set(conversationId, entry);
      return entry;
    };

    const result = {};
    for (const draft of drafts) {
      const threshold = Date.parse(draft.at) - 10000;
      const needle = `工作台关联码：${draft.marker}`;
      const matches = [];
      for (const [id, modified] of ordered) {
        if (childIds.has(id)) continue;
        if (modified && modified < threshold) continue;
        const info = readFirstUserInput(id);
        if (Number.isFinite(info.createdAt) && info.createdAt < threshold) continue;
        if (info.text && info.text.includes(needle)) {
          matches.push(id);
          if (matches.length >= 2) break;
        }
      }
      result[draft.requirementId] = matches;
    }
    return result;
  }

  findQoder(drafts) {
    if (!drafts.length) return {};
    const projectsDir = join(this.qoderHome, 'projects');
    const candidates = [];
    for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const folder = join(projectsDir, entry.name);
      let children;
      try { children = readdirSync(folder, { withFileTypes: true }); } catch { continue; }
      for (const child of children) {
        if (!child.isFile() || !child.name.endsWith('.jsonl')) continue;
        const id = child.name.slice(0, -6);
        if (!uuid.test(id)) continue;
        const fullPath = join(folder, child.name);
        try {
          const info = statSync(fullPath);
          candidates.push({ id, path: fullPath, mtimeMs: info.mtimeMs });
        } catch { /* Ignore transient files. */ }
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const firstUserCache = new Map();
    const readFirstUser = (candidate) => {
      if (firstUserCache.has(candidate.path)) return firstUserCache.get(candidate.path);
      let firstText = '';
      let firstTs = NaN;
      try {
        const head = readHeadText(candidate.path, 96 * 1024);
        for (const raw of head.split('\n')) {
          const line = raw.trim();
          if (!line) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj.type === 'user') {
            firstText = extractQoderUserText(obj);
            firstTs = Date.parse(obj.timestamp);
            break;
          }
        }
      } catch { /* Ignore unreadable files. */ }
      const entry = { text: firstText, timestamp: firstTs };
      firstUserCache.set(candidate.path, entry);
      return entry;
    };

    const result = {};
    for (const draft of drafts) {
      const threshold = Date.parse(draft.at) - 5000;
      const needle = `工作台关联码：${draft.marker}`;
      const matches = [];
      for (const candidate of candidates) {
        if (candidate.mtimeMs < threshold) break;
        const info = readFirstUser(candidate);
        if (Number.isFinite(info.timestamp) && info.timestamp < threshold) continue;
        if (info.text && info.text.includes(needle)) {
          if (!matches.includes(candidate.id)) matches.push(candidate.id);
          if (matches.length >= 2) break;
        }
      }
      result[draft.requirementId] = matches;
    }
    return result;
  }

  find(drafts) {
    if (!drafts.length) return {};
    const grouped = { codex: [], antigravity: [], qoder: [] };
    for (const draft of drafts) {
      const client = normalizeClientId(draft.client, 'codex');
      grouped[client].push(draft);
    }
    const merged = {};
    if (grouped.codex.length) Object.assign(merged, this.findCodex(grouped.codex));
    if (grouped.antigravity.length) {
      try { Object.assign(merged, this.findAntigravity(grouped.antigravity)); }
      catch (error) { if (!grouped.codex.length && !grouped.qoder.length) throw error; }
    }
    if (grouped.qoder.length) {
      try { Object.assign(merged, this.findQoder(grouped.qoder)); }
      catch (error) { if (!grouped.codex.length && !grouped.antigravity.length) throw error; }
    }
    return merged;
  }

  hasTitle(threadId, title, clientId = 'codex') {
    const client = normalizeClientId(clientId, 'codex');
    if (client === 'qoder') return true;
    if (client === 'antigravity') {
      let db;
      try {
        db = new DatabaseSync(join(this.antigravityHome, 'conversation_summaries.db'), { readOnly: true });
        db.exec('PRAGMA busy_timeout=250');
        const row = db.prepare('SELECT title FROM conversation_summaries WHERE conversation_id=?').get(threadId);
        return row?.title === title;
      } finally {
        db?.close();
      }
    }
    let db;
    try {
      db = new DatabaseSync(join(this.codexHome, 'state_5.sqlite'), { readOnly: true });
      db.exec('PRAGMA busy_timeout=250');
      const row = db.prepare('SELECT name,title FROM threads WHERE id=? AND archived=0').get(threadId);
      return (row?.name || row?.title) === title;
    } finally {
      db?.close();
    }
  }
}

export class ConversationDrafts {
  constructor(store, bridge, { reader = new DraftThreadReader(), now = () => new Date().toISOString() } = {}) {
    this.store = store;
    this.bridge = bridge;
    this.reader = reader;
    this.now = now;
    this.pending = null;
  }

  list() {
    return this.store.db.prepare('SELECT data FROM conversation_drafts ORDER BY rowid').all().map((row) => JSON.parse(row.data));
  }

  get(id) {
    return this.list().find((draft) => draft.requirementId === id);
  }

  save(draft) {
    this.store.db
      .prepare('INSERT INTO conversation_drafts(requirement_id,data) VALUES(?,?) ON CONFLICT(requirement_id) DO UPDATE SET data=excluded.data')
      .run(draft.requirementId, JSON.stringify(draft));
    return draft;
  }

  snapshot() {
    return Object.fromEntries(this.list().map(({ prompt, marker, ...draft }) => [draft.requirementId, draft]));
  }

  settleLinkedDrafts() {
    for (const draft of this.list()) {
      if (!unsentStatuses.has(draft.status)) continue;
      const item = this.store.get(draft.requirementId);
      if (!item?.threadId) continue;
      // An established requirement binding is authoritative. The client's
      // has_user_event flag can remain false even after the conversation starts.
      // Retain that binding and its title; do not rename or send anything.
      const at = this.now();
      const client = resolveRequirementClient(item, draft.client || 'codex');
      this.save({
        ...draft,
        client,
        status: 'bound',
        threadId: item.threadId,
        boundAt: draft.boundAt || at,
        reconciledAt: at,
        message: '需求已关联原会话，已结束旧草稿等待；保留现有会话和标题。',
      });
      this.store.event('conversation_draft_reconciled', { id: item.id, threadId: item.threadId, client, at });
    }
  }

  prepare(id, requestId, requestedClient) {
    if (!uuid.test(requestId || '')) throw new ContinuationError('INVALID_REQUEST', '缺少有效的点击编号。', 400);
    if (requestedClient !== undefined && !isClientId(requestedClient)) {
      throw new ContinuationError('INVALID_REQUEST', '不支持的接入客户端。', 400);
    }
    const item = this.store.get(id);
    if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
    if (!isInIteration(item)) throw new ContinuationError('OUT_OF_ITERATION', '需求已移出迭代，请先核对飞书归属。');
    this.settleLinkedDrafts();
    if (item.threadId) {
      const boundClient = resolveRequirementClient(item);
      return {
        status: 'bound',
        client: boundClient,
        threadId: item.threadId,
        url: buildThreadOpenUrl(boundClient, item.threadId),
        message: '已关联原会话，直接打开即可。',
      };
    }
    if (item.category === 'completed' || item.closedAt) {
      throw new ContinuationError('COMPLETED', '需求已结束，无需创建会话。');
    }
    const preferredClient = normalizeClientId(requestedClient || this.store.getClient?.() || 'codex');
    let draft = this.get(id);
    const other = this.list().find((value) => value.requirementId !== id && unsentStatuses.has(value.status));
    if (other) {
      throw new ContinuationError('DRAFT_PENDING', `请先发送或取消「${other.title}」的待发送草稿，再创建下一个，避免覆盖输入框。`);
    }
    if (!draft || draft.status === 'cancelled') {
      const marker = randomUUID();
      draft = this.save({
        requirementId: id,
        requestId,
        client: preferredClient,
        title: item.title,
        version: item.version,
        marker,
        at: this.now(),
        status: 'prepared',
        prompt: buildDraftPrompt(item, marker, preferredClient),
      });
      this.store.event('conversation_draft_prepared', { id, client: preferredClient, at: draft.at });
    }
    const draftClient = normalizeClientId(draft.client, 'codex');
    const meta = getClientMeta(draftClient);
    // A repeat click focuses the retained composer without filling it again for Codex.
    const url = buildDraftOpenUrl(draftClient, {
      prompt: draft.prompt,
      includePrompt: draft.status === 'prepared',
    });
    const message = draftClient === 'codex'
      ? '指令留在客户端输入框；选择项目并手动发送后，工作台会自动绑定、重命名。'
      : `指令已复制并打开 ${meta.name}；新建会话粘贴发送后，工作台每15秒自动扫描并绑定该会话。`;
    return { ...draft, client: draftClient, url, message };
  }

  opened(id, requestId) {
    const draft = this.get(id);
    if (!draft || draft.requestId !== requestId) throw new ContinuationError('INVALID_REQUEST', '草稿编号不匹配。', 400);
    if (draft.status === 'prepared') this.save({ ...draft, status: 'waiting', openedAt: this.now() });
    return { status: this.get(id).status };
  }

  cancel(id) {
    const draft = this.get(id);
    if (draft && ['prepared', 'waiting', 'conflict'].includes(draft.status) && !this.store.get(id)?.threadId) {
      this.save({ ...draft, status: 'cancelled' });
    }
    return {
      status: this.get(id)?.status || 'none',
      message: '已取消工作台待关联记录；客户端输入框内容保留，请自行处理后再创建其他草稿。',
    };
  }

  sync() {
    if (this.pending) return this.pending;
    this.pending = this.reconcile().finally(() => { this.pending = null; });
    return this.pending;
  }

  async reconcile() {
    this.settleLinkedDrafts();
    const drafts = this.list().filter((draft) => ['prepared', 'waiting', 'conflict', 'renaming'].includes(draft.status));
    let found;
    try {
      found = this.reader.find(drafts.filter((draft) => !draft.threadId));
    } catch {
      return; // Client missing/upgrading: retain the pending marker for recovery.
    }
    for (let draft of drafts) {
      try {
        const item = this.store.get(draft.requirementId);
        if (!item || !isInIteration(item) || item.closedAt || item.category === 'completed') {
          this.save({ ...draft, status: 'cancelled', message: '需求已结束，停止等待关联。' });
          continue;
        }
        const draftClient = normalizeClientId(draft.client, 'codex');
        let threadId = draft.threadId;
        if (!threadId) {
          const matches = found[draft.requirementId] || [];
          if (matches.length > 1) {
            this.save({ ...draft, status: 'conflict', message: '同一关联码出现在多个会话，请核对后再绑定。' });
            continue;
          }
          if (matches.length !== 1) continue;
          [threadId] = matches;
          if (!uuid.test(threadId)) continue;
          if (item.threadId && item.threadId !== threadId) {
            this.save({ ...draft, status: 'cancelled', message: '需求已关联其他会话，保留已有绑定。' });
            continue;
          }
          // import keeps all workflow evidence and enforces a unique thread mapping.
          if (!item.threadId) {
            this.store.import([{
              ...item,
              threadId,
              ...(draftClient !== 'codex' ? { threadClient: draftClient } : {}),
              threadTitle: draft.title,
              ...(item.currentStep === '等待关联原会话' ? { currentStep: '原会话已关联 · 交付进度待核对' } : {}),
            }]);
          }
          const supportsRename = getClientMeta(draftClient).capabilities.renameThread;
          draft = this.save({
            ...draft,
            client: draftClient,
            threadId,
            status: supportsRename ? 'renaming' : 'bound',
            boundAt: this.now(),
            ...(supportsRename ? {} : { message: `已自动关联 ${getClientMeta(draftClient).name} 原会话。` }),
          });
          this.store.event('conversation_draft_bound', { id: item.id, threadId, client: draftClient });
          if (!supportsRename) continue;
        }
        if (this.store.get(item.id)?.threadId !== threadId) continue;
        if (!getClientMeta(draftClient).capabilities.renameThread) {
          this.save({ ...draft, status: 'bound', message: `已自动关联 ${getClientMeta(draftClient).name} 原会话。` });
          continue;
        }
        // The user's manually sent first prompt also requests the title change.
        // Detect it locally when a standalone agent cannot call desktop tools.
        if (!this.reader.hasTitle?.(threadId, draft.title, draftClient)) {
          await this.bridge.rename(threadId, draft.title);
        }
        this.save({ ...draft, status: 'bound', renamedAt: this.now(), message: '已关联原会话，并重命名为需求名称。' });
      } catch { /* Rename is idempotent and can retry after reconnecting. Never send. */ }
    }
  }
}
