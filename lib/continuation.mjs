import { DELIVERY_MODE_META, EXECUTION_TIERS, SCOPE, deriveRequirementState, getStepMeta, normalizeDeliveryMode, normalizeSurfaces } from './workflow.mjs';
import { isInIteration, requirementVersions } from './iterations.mjs';
import { groupContext } from './requirement-groups.mjs';
import { buildThreadOpenUrl, getClientMeta, resolveRequirementClient } from './client-providers.mjs';
import { getProfile } from './profile.mjs';

const WB_CLI = getProfile().wbCliCommand;

export function buildContinuePrompt(item) {
  const versions = requirementVersions(item);
  const iterTag = versions.length ? versions.map((v) => `${SCOPE.department}-${v}`).join(' / ') : `${SCOPE.department}-${item.version || SCOPE.version}`;
  const groupBlock = groupContext(item);
  if (item.category === 'completed' || item.closedAt) {
    return `[迭代工作台 · 复核] 需求「${item.title}」（${item.id}，${iterTag}，负责人：${SCOPE.owner}）
- 状态：已完成。请使用 iteration-delivery 先运行 \`${WB_CLI} status ${item.id}\` 读取已有记录，仅处理用户新增问题并回写工作台；正式上线等待用户发起。${groupBlock ? `\n${groupBlock.trimEnd()}` : ''}`;
  }
  const derived = item.derived || deriveRequirementState(item);
  const stepMeta = getStepMeta(derived.focusStepKey);
  const tierMeta = stepMeta ? EXECUTION_TIERS[stepMeta.tier] : null;
  const blockerHint = derived.blocker?.kind && !['none', 'ready'].includes(derived.blocker.kind)
    ? `；阻塞状态：${derived.blocker.label}`
    : '';
  const stepPointer = stepMeta
    ? `仅加载当前步骤 \`iteration-delivery/${stepMeta.reference}\``
    : '按需加载 `iteration-delivery` 对应步骤 reference';
  const tierLine = stepMeta && tierMeta
    ? `- 执行层级：${tierMeta.shortLabel}（${tierMeta.label}）｜验收门禁：${stepMeta.verificationGate}。`
    : '';
  const deliveryMode = normalizeDeliveryMode(item.deliveryMode);
  const surfaces = normalizeSurfaces({ ...item, deliveryMode });
  const modeLabel = DELIVERY_MODE_META[deliveryMode]?.label || '全栈自闭环';
  const surfaceText = [surfaces.java && 'Java后端', surfaces.pc && 'PC前端(xlb_som_web)', surfaces.rn && 'RN移动端(remote-app-erp)'].filter(Boolean).join(' + ') || '待指定';
  const qzTasks = Array.isArray(item.deliveryContext?.tasks) ? item.deliveryContext.tasks : [];
  const qzSummary = qzTasks.length
    ? `\n- 轻舟服务：${qzTasks.map((t) => `${t.application}(${t.ownerSide || 'BACKEND'}${t.branchName ? `/${t.branchName}` : ''})`).join('、')}。`
    : '';
  const extraHint = ['confirm', 'documents'].includes(derived.focusStepKey)
    ? '\n- 预审与设计提示：先跑 `xlb-wt.mjs iter-base` 核对 origin/prod + 上一未发版迭代代码；设计文档必须固化「全栈共享 API 契约」（Path/DTO/错误码/权限码/前端入口）再并行写前后端。'
    : ['branch', 'deploy'].includes(derived.focusStepKey)
      ? `\n- 轻舟提示：优先调用 \`efficiency\` MCP / \`${WB_CLI} qingzhou-*\` 一次性处理 BACKEND 与 PC/APP 任务、分支、迭代绑定与 test 部署（后端先发 test → 切泳道 → 前端联调）。`
      : ['implement', 'review'].includes(derived.focusStepKey)
        ? '\n- 全栈实现/审查提示：后端严守 JPA `@Entity` 脏检查 CRITICAL 与 OB SQL 红线；前端严格对齐共享 API 契约并过本地 build/lint。'
        : ['ready', 'cases'].includes(derived.focusStepKey)
          ? `\n- 联调与冒烟提示：${deliveryMode === 'backend' ? '纯后端模式先核对飞书前端节点；' : '本人前后端自闭环无需等外部前端，先切轻舟测试泳道联调打通；'}执行已分配研发冒烟用例后用 \`${WB_CLI} copy-image\` 无弹窗 \`Meta+v\` 贴坚果。`
          : '';
  return `[迭代工作台 · 继续] 需求「${item.title}」（${item.id}，${iterTag}，负责人：${SCOPE.owner}）
${groupBlock ? `${groupBlock.trimEnd()}\n` : ''}- 交付形态：${modeLabel}｜本人负责端：${surfaceText}。${qzSummary}
- 原会话：${item.threadId ? `必须在原会话 ${item.threadId} 执行` : '先查找并关联原会话'}。
- 当前状态：${derived.stage || '待核对'}；下一步：${derived.nextAction || '核对实际状态'}${blockerHint}。
- 规则源：使用 \`iteration-delivery\`，${stepPointer}。
${tierLine}
- 工具与护栏：用 \`${WB_CLI}\` 查状态(\`status ${item.id}\`)/预检/写步骤(\`step\`)；点击继续不代表用户确认任何未确认细节，正式上线等用户发起。${extraHint}`;
}

export class ContinuationError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}

export class Continuation {
  constructor(store, bridge, { activityReader } = {}) {
    this.store = store;
    this.bridge = bridge;
    this.activityReader = activityReader;
    this.pending = new Set();
  }

  state(id) {
    return this.store.db.prepare('SELECT data FROM continuations WHERE requirement_id=? ORDER BY rowid DESC LIMIT 1').get(id)?.data;
  }

  async start(id, requestId) {
    if (!/^[a-f0-9-]{36}$/.test(requestId || '')) throw new ContinuationError('INVALID_REQUEST', '缺少有效的点击编号。', 400);
    const previous = this.store.db.prepare('SELECT requirement_id,data FROM continuations WHERE request_id=?').get(requestId);
    if (previous) {
      if (previous.requirement_id !== id) throw new ContinuationError('INVALID_REQUEST', '点击编号与需求不匹配。', 400);
      return JSON.parse(previous.data);
    }
    const item = this.store.list().find(item => item.id === id);
    if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
    if (!isInIteration(item)) throw new ContinuationError('OUT_OF_ITERATION', '需求已移出迭代，请先核对飞书归属，不能继续执行。');
    if (item.category === 'completed' || item.closedAt) throw new ContinuationError('COMPLETED', '需求已完成，无需继续。');
    if (!item.threadId) throw new ContinuationError('NO_THREAD', '请先关联需求原会话。');
    if (this.pending.has(id)) throw new ContinuationError('BUSY', '该需求正在发送继续指令，请勿重复点击。');
    const client = resolveRequirementClient(item);
    const meta = getClientMeta(client);
    const last = this.state(id);
    const lastState = last && JSON.parse(last);
    if (meta.capabilities.directContinue && ['sending', 'unknown'].includes(lastState?.status)) {
      throw new ContinuationError('CHECK_THREAD', '上次发送结果待核对，请先到原会话确认，避免重复执行。');
    }
    this.pending.add(id);
    let state;
    const save = () => this.store.db.prepare('INSERT INTO continuations(request_id,requirement_id,data) VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE SET data=excluded.data').run(requestId, id, JSON.stringify(state));
    try {
      if (!meta.capabilities.directContinue) {
        const live = this.activityReader?.read?.([item], client);
        const liveThread = live?.threads?.find((thread) => thread.threadId === item.threadId);
        if (liveThread?.status === 'running') {
          throw new ContinuationError('THREAD_BUSY', `${meta.name} 原会话正在执行，请回到 ${meta.name} 查看。`);
        }
        const prompt = buildContinuePrompt(item);
        const threadTitle = liveThread?.title || item.threadTitle || item.title;
        const url = buildThreadOpenUrl(client, item.threadId);
        state = {
          requestId,
          requirementId: id,
          threadId: item.threadId,
          client,
          threadTitle,
          url,
          status: 'manual_open',
          at: new Date().toISOString(),
          message: `已复制继续指令并打开 ${meta.name}，请在原会话「${threadTitle}」粘贴发送。`,
        };
        save();
        this.store.event('requirement_continued_manual', { id, threadId: item.threadId, client, requestId, at: state.at });
        return { ...state, prompt };
      }

      const thread = await this.bridge.readThread(item.threadId);
      if (thread?.id !== item.threadId) throw new ContinuationError('THREAD_MISMATCH', '客户端返回的原会话不匹配。');
      const status = typeof thread.status === 'string' ? thread.status : thread.status?.type;
      if (!['idle', 'notLoaded'].includes(status)) throw new ContinuationError('THREAD_BUSY', '原会话正在执行或等待处理，请回到原会话查看。');
      if (lastState?.status === 'accepted' && thread.updatedAt <= lastState.threadUpdatedAt) throw new ContinuationError('AWAITING_START', '继续指令已提交，等待客户端启动，请勿重复点击。');
      const latest = this.store.list().find(value => value.id === id);
      if (!latest || !isInIteration(latest) || latest.category === 'completed' || latest.closedAt || latest.threadId !== item.threadId) throw new ContinuationError('STATE_CHANGED', '需求状态已变化，请刷新后核对。');
      state = { requestId, requirementId: id, threadId: item.threadId, client, status: 'sending', at: new Date().toISOString(), threadUpdatedAt: thread.updatedAt };
      save();
      const result = await this.bridge.send(latest.threadId, buildContinuePrompt(latest));
      if (result.threadId !== item.threadId) { const error = new Error('客户端回执的会话不匹配，请先核对原会话。'); error.uncertain = true; throw error; }
      // Store only receipt metadata, never the conversation or tool outputs.
      state = { ...state, status: 'accepted', acceptedAt: new Date().toISOString(), message: '已发送到原会话，客户端将继续执行。', receipt: { threadId: result.threadId, turnId: result.turnId, status: result.status } };
      save();
      this.store.event('requirement_continued', { id, threadId: item.threadId, client, requestId, at: state.acceptedAt });
      return state;
    } catch (error) {
      if (state) {
        state = { ...state, status: error.uncertain ? 'unknown' : 'failed', message: error.message };
        save();
      }
      if (error instanceof ContinuationError) throw error;
      throw new ContinuationError(error.uncertain ? 'SEND_UNKNOWN' : 'CLIENT_UNAVAILABLE', error.message, 503);
    } finally { this.pending.delete(id); }
  }
}
