import { isIterationVersion, isInIteration } from './iterations.mjs';
import { isRequirementGroup } from './requirement-groups.mjs';
import { isClientId } from './client-providers.mjs';
import { getProfile } from './profile.mjs';

const profile = getProfile();
// version is the legacy seed version, not an import restriction or a UI selection.
export const SCOPE = Object.freeze({
  department: profile.department,
  version: '20261109',
  owner: profile.owner,
  ownerId: profile.ownerId,
  surface: '全栈自闭环 (Java + PC/RN)',
  requirementReader: '轻舟 MCP / Meegle / 会话内置浏览器',
  release: '测试完成后等待本人发起上线',
});

export const DELIVERY_MODE_META = Object.freeze({
  fullstack: Object.freeze({ id: 'fullstack', label: '全栈自闭环', shortLabel: '全栈' }),
  backend: Object.freeze({ id: 'backend', label: '纯后端协同', shortLabel: '纯后端' }),
  frontend: Object.freeze({ id: 'frontend', label: '纯前端自研', shortLabel: '纯前端' }),
});

export function normalizeDeliveryMode(raw) {
  return raw === 'backend' || raw === 'frontend' || raw === 'fullstack' ? raw : 'fullstack';
}

export function normalizeSurfaces(item = {}) {
  const mode = normalizeDeliveryMode(item.deliveryMode);
  if (item.detectedSurfaces && typeof item.detectedSurfaces === 'object') {
    const manual = item.detectedSurfaces.source === 'manual';
    return {
      java: manual ? Boolean(item.detectedSurfaces.java) : (mode !== 'frontend' && item.detectedSurfaces.java !== false),
      pc: manual ? Boolean(item.detectedSurfaces.pc) : (mode !== 'backend' && Boolean(item.detectedSurfaces.pc)),
      rn: manual ? Boolean(item.detectedSurfaces.rn) : (mode !== 'backend' && Boolean(item.detectedSurfaces.rn)),
      source: item.detectedSurfaces.source || 'meegle',
    };
  }
  const qzTasks = item.deliveryContext?.tasks;
  if (Array.isArray(qzTasks) && qzTasks.length > 0) {
    let java = false;
    let pc = false;
    let rn = false;
    for (const t of qzTasks) {
      const side = String(t.ownerSide || '').toUpperCase();
      const app = String(t.application || t.repo || '').toLowerCase();
      if (side === 'BACKEND') java = true;
      else if (side === 'PC' || /web|admin|pc/.test(app)) pc = true;
      else if (side === 'APP' || /rn|app|mobile|mini/.test(app)) rn = true;
      else java = true;
    }
    return { java, pc, rn, source: 'efficiency_mcp' };
  }
  const title = String(item.title || '');
  const hasRnHint = /\bRN\b|APP|移动端|掌柜|小程序|手持/i.test(title);
  const isTechOnly = /【技术需求】|冷数据归档|对外接口|埋点/.test(title);
  return {
    java: mode !== 'frontend',
    pc: mode !== 'backend' && (!isTechOnly || mode === 'frontend'),
    rn: mode !== 'backend' && hasRnHint,
    source: 'inferred',
  };
}

export const EXECUTION_TIERS = Object.freeze({
  L0: Object.freeze({ tier: 'L0', label: '确定性脚本', shortLabel: 'L0 脚本', guidance: '优先使用确定性脚本/CLI（wb.mjs / lark-cli / 连接器），0 模型直出结果并校验。' }),
  L1: Object.freeze({ tier: 'L1', label: '轻量模型 + 硬核验', shortLabel: 'L1 轻量', guidance: '可交由轻量高速模型（如 Flash 档 / browser 子代理）按单步 SOP 执行，必须凭客观证据过关，连续 2 次无进展或遇异常立刻升级交回主模型。' }),
  L2: Object.freeze({ tier: 'L2', label: '高阶强模型', shortLabel: 'L2 强模型', guidance: '由主会话高阶推理模型亲自执行，严禁降级省略业务边界分析或代码逻辑核验。' }),
});

export const STEPS = Object.freeze([
  ['sync', '同步需求', '优先通过 Meegle CLI 或轻舟 MCP（菜单栏刷新 / wb qingzhou-refresh）按版本与负责人读取需求及前后端代码任务，关联原会话；无凭据时再使用内置浏览器。', 'references/01-sync.md', 'L0', '核实需求 ID、规划迭代、涉及端（Java/PC/RN）与原会话绑定'],
  ['confirm', '澄清需求与全栈方案', '尽量先画直观小图（Mermaid 流程/时序/状态/对比图）避免纯文字堆砌，用白话+具体例子逐项澄清前后端业务口径、接口契约与页面交互/权限，再生成飞书文档。', 'references/02-confirm.md', 'L2', '逐项图文结合+白话举例覆盖后端与 PC/RN 交互并获用户确认'],
  ['documents', '全栈设计与契约定稿', '编写并逐步讲解前后端一体化设计与共享 API 契约文档（Path/DTO/错误码/权限码/Mock 与页面状态流转）；逐项确认后按奥卡姆剃刀精简写回并读回。', 'references/03-documents.md', 'L2', '飞书文档含前后端共享 API 契约、全部讲解获确认且精简读回一致'],
  ['designFormat', 'Qoder 规范化设计文档', '将已确认定稿交给 Qoder（固定 --model auto），使用 xlb-design-doc 按公司模板整理全栈设计并写回原飞书文档；返回写入成功回执即进入分支准备。', 'references/03a-qoder-design.md', 'L1', 'Qoder（auto）返回生成并写入成功回执及原飞书文档链接'],
  ['branch', '准备前后端分支', '优先通过轻舟 MCP（wb qingzhou-sync / qingzhou-add-task / qingzhou-branch）一次性核对/补齐 BACKEND 与 PC/APP 代码任务、创建需求分支并绑定迭代，同时拉起隔离 Worktree。', 'references/04-branch.md', 'L0', '前后端涉及服务的轻舟任务、需求分支与迭代绑定全部就绪并通过预检'],
  ['implement', '全栈编码与本地自测', '按本需求交付形态与涉及端完成 Java 后端（单测+OB SQL+JPA 脏检查红线）及 PC/RN 前端编码（严格对齐共享 API 契约与本地 build/lint 检查）与必要测试 SQL。', 'references/05-implement.md', 'L2', '前后端代码差异、本地编译/单测/构建通过及必要测试 SQL 执行依据'],
  ['review', '全栈联合审查一次', '后端运行 wb review <id> 生成 OCR 确定性包（含 JPA @Entity 脏检查 CRITICAL），并同步核对 PC/RN 前端接口字段/权限码对齐与构建，交 Qoder（GLM-5.4）审查一次并记录采纳依据。', 'references/06-review.md', 'L2', 'OCR 确定性清单 + JPA 脏检查 + 前后端契约对齐 + 唯一一轮审查采纳依据'],
  ['deploy', '全栈测试环境部署', '优先通过轻舟 MCP（wb qingzhou-deploy / qingzhou-deploy-status）先发后端到 test，切换轻舟测试泳道后再发前端 test（或本地代理走 test 泳道联调）并核对健康状态。', 'references/07-deploy.md', 'L1', '前后端涉及服务合并记录、测试环境部署版本及健康状态/泳道核验'],
  ['curl', 'curl 接口验证', '优先使用工作台今日测试 Token 运行 wb verify-curl 完成接口回归断言并留档；纯前端需求可一键免检（exempt）跳过。', 'references/08-curl.md', 'L0', 'wb verify-curl 脱敏请求/响应与断言留档（或纯前端免检依据）'],
  ['ready', '联调与用例就绪', `全栈/纯前端模式下直接核对前后端泳道联调打通与坚果「研发冒烟」本人已发布用例清单（无需等他人前端）；仅纯后端协同模式时实读飞书前端节点。`, 'references/09-ready.md', 'L1', '前后端泳道联调就绪（或纯后端实读前端节点完成）+ 本人已发布研发冒烟用例清单'],
  ['cases', '多端冒烟与截图', `登录测试网页或端上入口，按本需求涉及端（PC / RN）执行已分配给${SCOPE.owner}的研发冒烟用例；优先用 wb copy-image 免弹窗贴图回填正文并刷新重开核实。`, 'references/10-cases.md', 'L1', '本人研发冒烟用例全部执行、截图内嵌正文且刷新重开可见'],
  ['qa', '测试收尾', '刷新飞书时，核实本需求“QA测试”节点明确显示“已完成”即可完成本步，记录来源与时间；保留其他步骤的实际状态和交付产物，进入上线前准备。', 'references/11-qa.md', 'L0', '飞书同需求同迭代“QA测试”节点明确显示“已完成”及核对时间'],
  ['releasePrep', '上线前准备', '核对上线前 SQL/DMS 工单、轻舟配置确认、前后端多服务发布顺序、MQ/定时任务及回滚预案；无前置变更时可一键标为免检通过。', 'references/17-release-prep.md', 'L1', '上线前 SQL、轻舟配置、前后端依赖顺序与回滚预案已逐项核对，或确认免检'],
  ['prodVerify', '线上数据核验', '正式上线后按需通过 DMS 只读核数、Grafana 日志与指标巡检核实线上数据与流量正确；无需核验的简单需求可一键标记免检。', 'references/18-prod-verify.md', 'L1', '生产 DMS 只读核数与 Grafana 巡检通过并留档，或明确标记免检'],
].map(([key, name, description, reference, tier, verificationGate]) => Object.freeze({
  key,
  name,
  description,
  reference,
  tier,
  tierLabel: EXECUTION_TIERS[tier].label,
  tierShortLabel: EXECUTION_TIERS[tier].shortLabel,
  verificationGate,
})));

export const getStepMeta = key => STEPS.find(step => step.key === key) || null;

export const BLOCKER_GROUPS = Object.freeze([
  { key: 'confirm', label: '等你确认' },
  { key: 'frontend', label: '等前端' },
  { key: 'token', label: '等测试 Token' },
  { key: 'qa', label: '等 QA' },
  { key: 'other', label: '其他阻塞' },
]);

export const stepNumber = key => STEPS.findIndex(step => step.key === key) + 1;
export const EXEMPTABLE_STEPS = Object.freeze(new Set(['designFormat', 'curl', 'releasePrep', 'prodVerify']));
// Exemptions apply only to optional/upgradeable stages and always require written evidence.
export const isStepResolved = (key, record) => record?.status === 'done' || (EXEMPTABLE_STEPS.has(key) && record?.status === 'exempt' && Boolean(record.evidence?.trim()));

const STEP_KEY_SET = new Set(STEPS.map(step => step.key));

const DEFAULT_NEXT_ACTIONS = Object.freeze({
  sync: '先关联或创建需求原会话，核对需求范围、迭代归属与涉及端（Java/PC/RN）。',
  confirm: '图文结合+白话举例逐项澄清前后端业务与实现问题，确认后生成飞书设计文档。',
  documents: '按步骤讲解全栈设计与共享 API 契约文档并逐项确认，全部确认后精简定稿。',
  designFormat: '将已确认定稿交给 Qoder（auto 模型）通过 xlb-design-doc 整理原飞书设计文档。',
  branch: '运行 wb qingzhou-sync / qingzhou-add-task / qingzhou-branch（轻舟 MCP）准备 BACKEND + PC/APP 分支并绑定本轮迭代。',
  implement: '按共享 API 契约完成 Java 后端与 PC/RN 前端实现、本地单测/构建及测试环境 SQL。',
  review: '运行 wb review <id> 生成 OCR 审查包（含 JPA 脏检查）并核对前端契约对齐，交 Qoder（GLM-5.4）审查一次。',
  deploy: '通过轻舟 MCP 先发后端 test → 切轻舟测试泳道 → 发前端 test 或本地代理联调并核对健康状态。',
  curl: '使用工作台今日测试 Token 完成 curl 接口验证并留档（纯前端需求可免检）。',
  ready: '核对前后端测试泳道联调打通与坚果「研发冒烟」本人已发布用例清单（纯后端模式则核对飞书前端节点）。',
  cases: `登录测试网页/端上入口执行已分配给${SCOPE.owner}的研发冒烟用例，免弹窗贴图回填并刷新核实。`,
  qa: '核对本需求当前迭代的飞书“QA测试”节点；明确已完成后进入上线前准备。',
  releasePrep: '核对上线前 SQL/DMS、轻舟配置确认、前后端发布顺序与回滚预案（无前置变更可一键免检）。',
  prodVerify: '正式上线后执行 DMS 只读核数与 Grafana 巡检，或确认无需线上核验（免检）。',
});

const STALE_TEXT_PATTERNS = Object.freeze([
  {
    stepKey: 'confirm',
    pattern: /(等待|准备|先).*澄清|待澄清|澄清需求与方案|创建或关联.*会话/,
  },
  {
    stepKey: 'documents',
    pattern: /(等待|准备|继续).*文档讲解|确认文档讲解|等待确认文档|逐步讲解确认|第\s*3\s*步.*定稿|(准备|待|先)整理文档|整理飞书文档|精简.*文档/,
  },
  {
    stepKey: 'designFormat',
    pattern: /启动\s*Qoder|Qoder\s*(规范化|整理|桌面)|规范化设计文档|等待原文档生成及写入|(准备|待|先)整理.*文档|xlb-design-doc/,
  },
  {
    stepKey: 'branch',
    pattern: /准备.*分支|新建需求分支/,
  },
  {
    stepKey: 'implement',
    pattern: /待实现|准备开发|开始编码/,
  },
  {
    stepKey: 'review',
    pattern: /等待\s*(Qoder|OCR)\s*审查|提交\s*(Qoder|OCR)\s*代码审查/,
  },
  {
    stepKey: 'deploy',
    pattern: /待部署测试|准备合并迭代分支/,
  },
  {
    stepKey: 'curl',
    pattern: /等待\s*curl\s*验证|待完成\s*curl/,
  },
]);

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function highestPrefixDone(steps) {
  let count = 0;
  for (const step of steps) {
    if (isStepResolved(step.key, step)) count++;
    else break;
  }
  return count;
}

function textMentionsResolvedStep(text, stepsByKey, focusIndex) {
  const clean = normalizeText(text);
  if (!clean) return false;
  for (const rule of STALE_TEXT_PATTERNS) {
    const ruleIndex = STEPS.findIndex(step => step.key === rule.stepKey);
    if (ruleIndex < 0 || ruleIndex >= focusIndex) continue;
    if (!isStepResolved(rule.stepKey, stepsByKey[rule.stepKey])) continue;
    if (rule.pattern.test(clean) && !/复用.*Qoder|唯一一次\s*Qoder/.test(clean)) {
      return true;
    }
  }
  const explicit = clean.match(/第\s*(\d{1,2})\s*步/);
  if (explicit) {
    const mentioned = Number(explicit[1]);
    if (mentioned >= 1 && mentioned <= STEPS.length) {
      const mentionedStep = STEPS[mentioned - 1];
      const resolved = isStepResolved(mentionedStep.key, stepsByKey[mentionedStep.key]);
      // Mentioning a completed step as context ("第9步已完成 · 等待前端" / "第9步通过") is valid;
      // treating a completed step as still pending/running/waiting is stale.
      const contextOfCompletion = new RegExp(`第\\s*${mentioned}\\s*步\\s*(?:已)?(?:完成|通过|结束)`).test(clean);
      if (resolved && mentioned <= focusIndex && !contextOfCompletion && !/复用|保留/.test(clean)) {
        return true;
      }
    }
  }
  return false;
}

function classifyBlocker(item, { complete, inIteration, focusStep, activeNote, effectiveNextAction, effectiveStage }) {
  if (!inIteration || complete) return { kind: 'none', label: null, reason: null };
  const combined = [effectiveStage, activeNote, effectiveNextAction, item.statusLabel].filter(Boolean).join(' ');
  const focusKey = focusStep?.key;
  const focusStatus = focusStep?.status;
  const isWaiting = focusStatus === 'waiting' || item.category === 'waiting';

  const deliveryMode = normalizeDeliveryMode(item.deliveryMode);
  const explicitFrontendWait = /等前端|等待前端|前端节点未完成|前端.*进行中/.test(combined);
  if (!item.threadId) {
    return { kind: 'ready', label: '待创建会话', reason: null };
  }
  if (focusKey === 'ready' && (
    (deliveryMode === 'backend' && (isWaiting || /前端|APP开发|前端节点/.test(combined))) ||
    (deliveryMode !== 'backend' && isWaiting && explicitFrontendWait)
  )) {
    return { kind: 'frontend', label: '等前端', reason: activeNote || effectiveNextAction || '等待当前迭代前端节点完成。' };
  }
  if (focusKey === 'qa' && (isWaiting || /QA|测试收尾/.test(combined))) {
    return { kind: 'qa', label: '等 QA', reason: activeNote || effectiveNextAction || '等待飞书 QA测试节点完成。' };
  }
  if (/(测试\s*Token|Token\s*401|旧\s*Token|有效\s*Token|Token\s*(缺失|失效)|401\s*尚未通过)/i.test(combined)) {
    return { kind: 'token', label: '等测试 Token', reason: activeNote || effectiveNextAction || '等待有效测试 Token 以完成接口验证。' };
  }
  if (focusKey === 'confirm' || focusKey === 'documents') {
    if (/(BI|StarRocks|SR\s*实例|快照表|未知表|Unknown table|5502|外部|协调|第三方)/i.test(combined)) {
      return { kind: 'other', label: '其他阻塞', reason: activeNote || effectiveNextAction || '等待外部依赖确认。' };
    }
    if (isWaiting || /等待.*(确认|讲解)|待确认|待澄清|逐项确认/.test(combined)) {
      return { kind: 'confirm', label: '等你确认', reason: activeNote || effectiveNextAction || '等待逐项确认需求或文档细节。' };
    }
    if (/测试发布|业务验收|QA|验收/.test(combined)) {
      return { kind: 'qa', label: '等 QA', reason: activeNote || effectiveNextAction || '等待测试验收完成。' };
    }
    return { kind: 'confirm', label: '等你确认', reason: activeNote || effectiveNextAction || '等待逐项确认需求或文档细节。' };
  }
  if (/等待.*(用户|本人|你)确认|待确认/.test(combined)) {
    return { kind: 'confirm', label: '等你确认', reason: activeNote || effectiveNextAction || '等待你的确认后再推进。' };
  }
  if (explicitFrontendWait && (deliveryMode === 'backend' || isWaiting)) {
    return { kind: 'frontend', label: '等前端', reason: activeNote || effectiveNextAction || '等待前端节点完成。' };
  }
  if (/等待\s*QA|QA测试未开始/.test(combined)) {
    return { kind: 'qa', label: '等 QA', reason: activeNote || effectiveNextAction || '等待 QA 验收完成。' };
  }
  if (isWaiting && /(不识别|镜像|报错|未通过|待定位|未核实|阻塞|协调|等待)/.test(combined)) {
    return { kind: 'other', label: '其他阻塞', reason: activeNote || effectiveNextAction || '存在阻塞项，需先核对后再继续。' };
  }
  if (isWaiting) {
    return { kind: 'other', label: '其他阻塞', reason: activeNote || effectiveNextAction || '当前步骤等待就绪。' };
  }
  return { kind: 'ready', label: '可直接推进', reason: null };
}

function computeStagnation(item, { complete, inIteration, now = Date.now() }) {
  const timestamps = [];
  const pushTs = (val) => {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) timestamps.push(parsed);
  };
  pushTs(item.source?.recordedAt);
  pushTs(item.qaCompletion?.recordedAt);
  pushTs(item.releaseMeta?.updatedAt);
  pushTs(item.releaseMeta?.prodReleasedAt);
  pushTs(item.releaseMeta?.grayReleasedAt);
  for (const step of Object.values(item.steps || {})) {
    pushTs(step?.completedAt);
    pushTs(step?.updatedAt);
    pushTs(step?.recordedAt);
  }
  const latest = timestamps.length ? Math.max(...timestamps) : null;
  const prodVerifyStep = item.steps?.prodVerify;
  const prodVerifyResolved = isStepResolved('prodVerify', prodVerifyStep);
  const remindMs = Date.parse(item.releaseMeta?.prodVerifyRemindAt || '');
  const prodVerifyDue = Boolean(
    inIteration && !complete && item.releaseMeta?.needsProdVerify && !prodVerifyResolved &&
    Number.isFinite(remindMs) && remindMs <= now
  );
  if (!inIteration || complete || !latest) {
    return { lastProgressAt: latest ? new Date(latest).toISOString() : null, stagnantDays: 0, prodVerifyDue };
  }
  const diffMs = Math.max(0, now - latest);
  const stagnantDays = Math.floor(diffMs / 86400000);
  return { lastProgressAt: new Date(latest).toISOString(), stagnantDays, prodVerifyDue };
}

export function deriveRequirementState(item, normalizedSteps = null) {
  const steps = normalizedSteps || STEPS.map(step => ({ ...step, status: 'unknown', ...(item.steps?.[step.key] || {}) }));
  const stepsByKey = Object.fromEntries(steps.map(step => [step.key, step]));
  const inIteration = isInIteration(item);
  const completed = steps.filter(step => isStepResolved(step.key, step)).length;
  const manualClosed = Boolean(item.manualCompletion?.completedAt);
  const complete = manualClosed || item.category === 'completed' || completed === steps.length;
  const stagnation = computeStagnation(item, { complete, inIteration });

  if (!inIteration) {
    const reason = normalizeText(item.iterationMembership?.reason) || '已移出当前迭代 · 历史记录保留';
    return {
      focusStepKey: null,
      focusStepNumber: null,
      focusStepName: null,
      focusStatus: 'out_of_scope',
      stage: reason,
      nextAction: reason,
      attention: normalizeText(item.attention) || reason,
      statusLabel: '已移出',
      staleFields: [],
      blocker: { kind: 'none', label: null, reason: null },
      actionable: false,
      stagnation,
    };
  }

  if (complete) {
    if (manualClosed) {
      const reason = normalizeText(item.manualCompletion.reason) || '人工一键完结';
      const note = normalizeText(item.manualCompletion.note) || `已由本人一键完结（${reason}），可随时撤销恢复。`;
      return {
        focusStepKey: steps[steps.length - 1].key,
        focusStepNumber: steps.length,
        focusStepName: steps[steps.length - 1].name,
        focusStatus: 'done',
        stage: `人工一键完结（${reason}）`,
        nextAction: note,
        attention: note,
        statusLabel: '已完成',
        staleFields: [],
        blocker: { kind: 'none', label: null, reason: null },
        actionable: false,
        stagnation,
      };
    }
    const nextAction = normalizeText(item.nextAction) || '全部交付与上线核验已完成。';
    return {
      focusStepKey: steps[steps.length - 1].key,
      focusStepNumber: steps.length,
      focusStepName: steps[steps.length - 1].name,
      focusStatus: 'done',
      stage: normalizeText(item.currentStep) || `第${steps.length}步 · ${steps[steps.length - 1].name}已完成`,
      nextAction,
      attention: normalizeText(item.attention) || nextAction,
      statusLabel: '已完成',
      staleFields: [],
      blocker: { kind: 'none', label: null, reason: null },
      actionable: false,
      stagnation,
    };
  }

  const runningIndex = steps.findIndex(step => step.status === 'running');
  const waitingIndex = steps.findIndex(step => step.status === 'waiting');
  const firstPendingIndex = steps.findIndex(step => !isStepResolved(step.key, step));
  const focusIndex = runningIndex >= 0 ? runningIndex : waitingIndex >= 0 ? waitingIndex : firstPendingIndex >= 0 ? firstPendingIndex : steps.length - 1;
  const focusStep = steps[focusIndex];
  const focusNum = focusIndex + 1;
  const prefixDone = highestPrefixDone(steps);

  const staleFields = [];
  const rawCurrent = normalizeText(item.currentStep);
  const rawNext = normalizeText(item.nextAction);
  const rawAttention = normalizeText(item.attention);
  const rawStatus = normalizeText(item.statusLabel);
  const stepNote = normalizeText(focusStep?.note);

  const currentStale = !rawCurrent || STEP_KEY_SET.has(rawCurrent) || textMentionsResolvedStep(rawCurrent, stepsByKey, focusIndex);
  const nextStale = !rawNext || textMentionsResolvedStep(rawNext, stepsByKey, focusIndex);
  const attentionStale = !rawAttention || textMentionsResolvedStep(rawAttention, stepsByKey, focusIndex);
  const statusStale = !rawStatus || textMentionsResolvedStep(rawStatus, stepsByKey, focusIndex);

  if (rawCurrent && currentStale) staleFields.push('currentStep');
  if (rawNext && nextStale) staleFields.push('nextAction');
  if (rawAttention && attentionStale) staleFields.push('attention');
  if (rawStatus && statusStale) staleFields.push('statusLabel');

  const computedStage = !item.threadId
    ? '等待关联原会话'
    : focusStep.status === 'waiting'
      ? (prefixDone > 0 ? `第${prefixDone}步已完成 · 等待第${focusNum}步 ${focusStep.name}` : `第${focusNum}步 ${focusStep.name} · 等待就绪`)
      : focusStep.status === 'running'
        ? `第${focusNum}步 ${focusStep.name} · 进行中`
        : `待进入第${focusNum}步 · ${focusStep.name}`;

  const stage = currentStale ? computedStage : rawCurrent;
  const attention = attentionStale ? (stepNote || '') : rawAttention;
  const nextAction = nextStale
    ? (stepNote || attention || DEFAULT_NEXT_ACTIONS[focusStep.key] || `推进第${focusNum}步：${focusStep.name}`)
    : rawNext;

  const blocker = classifyBlocker(item, {
    complete,
    inIteration,
    focusStep,
    activeNote: attention || stepNote,
    effectiveNextAction: nextAction,
    effectiveStage: stage,
  });

  const computedStatus = blocker.kind !== 'none' && blocker.kind !== 'ready'
    ? blocker.label
    : !item.threadId
      ? '待创建会话'
      : focusStep.status === 'running'
        ? `第${focusNum}步进行中`
        : '待推进';

  const statusLabel = statusStale ? computedStatus : rawStatus;

  return {
    focusStepKey: focusStep.key,
    focusStepNumber: focusNum,
    focusStepName: focusStep.name,
    focusStatus: focusStep.status,
    stage,
    nextAction,
    attention: attention || nextAction,
    statusLabel,
    staleFields,
    blocker,
    actionable: blocker.kind === 'ready',
    stagnation,
  };
}

export function validateRequirement(input) {
  if (!input || typeof input !== 'object') throw new Error('需求编号不合法');
  const grouped = isRequirementGroup(input);
  if (grouped ? !new RegExp(`^group-${input.version}-[a-z0-9]+(?:-[a-z0-9]+)*$`).test(input.id) : !/^\d{6,20}$/.test(input.id)) throw new Error('需求编号不合法');
  if (!isIterationVersion(input.version) || (input.department && input.department !== SCOPE.department) || (SCOPE.ownerId && input.ownerId !== SCOPE.ownerId)) throw new Error('需求不属于有效SOM迭代版本或后端负责人');
  if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('需求名称不能为空');
  if (input.threadId && !/^[a-f0-9-]{36}$/.test(input.threadId)) throw new Error('会话编号不合法');
  if (input.versions !== undefined && (!Array.isArray(input.versions) || input.versions.some(v => !isIterationVersion(v)))) throw new Error('多迭代列表格式不合法');
  if (input.deliveryMode !== undefined && !Object.hasOwn(DELIVERY_MODE_META, input.deliveryMode)) throw new Error('交付形态不合法');
  if (input.threadClient !== undefined && !isClientId(input.threadClient)) throw new Error('会话客户端类型不合法');
  if (!input.source?.url || !input.source?.recordedAt) throw new Error('缺少需求来源及录入时间');
  const url = new URL(input.source.url);
  if (grouped) {
    if (url.href !== 'https://project.feishu.cn/xlb/story/homepage' || !Array.isArray(input.members) || input.members.length < 2 || new Set(input.members.map(member=>member.id)).size !== input.members.length || input.members.some(member=>
      !/^\d{6,20}$/.test(member.id) || !member.title?.trim() || member.url !== `https://project.feishu.cn/xlb/story/detail/${member.id}` || !Array.isArray(member.versions) || !member.versions.includes(input.version) || member.versions.some(version=>!isIterationVersion(version)))) throw new Error('合并任务必须保留同迭代的完整需求名称和来源链接');
  } else if (url.origin !== 'https://project.feishu.cn' || !url.pathname.endsWith(`/story/detail/${input.id}`)) throw new Error('需求来源与编号不一致');
  const keys = new Set(STEPS.map(s => s.key));
  const statuses = new Set(['done', 'waiting', 'unknown', 'pending', 'running']);
  for (const [key, step] of Object.entries(input.steps || {})) {
    if (!keys.has(key) || (!statuses.has(step.status) && !(EXEMPTABLE_STEPS.has(key) && step.status === 'exempt'))) throw new Error('步骤或状态不合法');
    if (['done', 'exempt'].includes(step.status) && !step.evidence?.trim()) throw new Error('完成或免补跑步骤必须附带证据');
  }
  return input;
}

export function withProgress(item) {
  const deliveryMode = normalizeDeliveryMode(item.deliveryMode);
  const detectedSurfaces = normalizeSurfaces({ ...item, deliveryMode });
  const steps = STEPS.map(step => ({ ...step, status: 'unknown', ...(item.steps?.[step.key] || {}) }));
  const exempt = steps.filter(step => step.status === 'exempt' && isStepResolved(step.key, step)).length;
  const completed = steps.filter(step => isStepResolved(step.key, step)).length;
  const manualClosed = Boolean(item.manualCompletion?.completedAt);
  const complete = manualClosed || completed === steps.length;
  const derived = deriveRequirementState({ ...item, deliveryMode, detectedSurfaces }, steps);
  return { ...item, deliveryMode, detectedSurfaces, category: complete ? 'completed' : item.category || 'unverified',
    statusLabel: complete ? '已完成' : derived.statusLabel,
    derived,
    steps, progress: { completed, exempt, total: steps.length, percent: Math.round(completed / steps.length * 100) } };
}

// Count confirmed steps, including non-sequential work; a completed later stage never fills earlier gaps.
export function summarizeProgress(items) {
  items = items.filter(isInIteration);
  const completedSteps = items.reduce((sum, item) => sum + item.progress.completed, 0);
  const totalSteps = items.reduce((sum, item) => sum + item.progress.total, 0);
  const blockers = Object.fromEntries(BLOCKER_GROUPS.map(group => [group.key, 0]));
  let actionable = 0;
  for (const item of items) {
    const kind = item.derived?.blocker?.kind;
    if (kind && Object.hasOwn(blockers, kind)) blockers[kind]++;
    else if (kind === 'ready') actionable++;
  }
  return { requirements: items.length, linked: items.filter(item => item.threadId).length,
    completed: items.filter(item => item.category === 'completed').length,
    testing: items.filter(item => item.category === 'testing').length,
    waiting: items.filter(item => item.category === 'waiting').length,
    unverified: items.filter(item => item.category === 'unverified').length,
    actionable, blockers,
    completedSteps, totalSteps, percent: totalSteps ? Math.round(completedSteps / totalSteps * 100) : 0 };
}

// A completed frontend node in this iteration implies test deployment; case scope still needs evidence.
export function isReadyForCases(signals, version = SCOPE.version) {
  if (signals?.frontendNodeCompleted !== true) return false;
  if (!isIterationVersion(version) || signals?.frontendVersion !== version || signals?.casesPublished !== true || (SCOPE.ownerId && signals?.caseAssigneeId !== SCOPE.ownerId)) return false;
  try { return ['https:', 'http:'].includes(new URL(signals.frontendUrl).protocol); } catch { return false; }
}
