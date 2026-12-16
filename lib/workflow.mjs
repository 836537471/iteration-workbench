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
  surface: 'PC 网页',
  requirementReader: '会话右侧浏览器（Agent执行）',
  release: '测试完成后等待本人发起上线',
});

export const EXECUTION_TIERS = Object.freeze({
  L0: Object.freeze({ tier: 'L0', label: '确定性脚本', shortLabel: 'L0 脚本', guidance: '优先使用确定性脚本/CLI（wb.mjs / lark-cli / 连接器），0 模型直出结果并校验。' }),
  L1: Object.freeze({ tier: 'L1', label: '轻量模型 + 硬核验', shortLabel: 'L1 轻量', guidance: '可交由轻量高速模型（如 Flash 档 / browser 子代理）按单步 SOP 执行，必须凭客观证据过关，连续 2 次无进展或遇异常立刻升级交回主模型。' }),
  L2: Object.freeze({ tier: 'L2', label: '高阶强模型', shortLabel: 'L2 强模型', guidance: '由主会话高阶推理模型亲自执行，严禁降级省略业务边界分析或代码逻辑核验。' }),
});

export const STEPS = Object.freeze([
  ['sync', '同步需求', '优先通过轻舟 MCP（菜单栏刷新或 wb qingzhou-refresh）按版本和后端负责人读取需求，关联原会话；无 PAT 时再使用会话右侧浏览器。', 'references/01-sync.md', 'L0', '核实需求 ID、规划迭代、来源链接与原会话绑定'],
  ['confirm', '澄清需求与方案', '尽量先画直观小图（Mermaid 流程/时序/状态/对比图）避免纯文字堆砌，再用小学生也能听懂的话逐项澄清业务与实现问题，每项配具体例子说明做什么、为什么和结果，再生成飞书文档。', 'references/02-confirm.md', 'L2', '逐项图文结合+白话举例并获用户明确确认结论'],
  ['documents', '文档与逐步讲解确认', '根据飞书文档拆分流程细节，尽量先用直观图示再配小学生也能听懂的话一次讲一步，每步举具体例子；你明确表示清楚并确认后才讲下一步，边讨论边更新文档。全部确认后按奥卡姆剃刀原则精简文档，保留已确认规则和必要依据，写回并读回后进入第4步。', 'references/03-documents.md', 'L2', '飞书文档可打开、全部讲解获确认且奥卡姆精简后读回一致'],
  ['designFormat', 'Qoder 规范化设计文档', '将已确认定稿与确认结论交给 Qoder（固定使用 auto 模型，CLI 传 --model auto），使用 xlb-design-doc 按公司模板整理和按需制图，复用原飞书设计文档及迭代目录。保留真实契约和已确认规则；缺项或冲突回到原会话确认。以 Qoder 生成并写入成功的结果及文档链接为完成依据，直接进入分支准备，不再读回比对或检查画板。', 'references/03a-qoder-design.md', 'L1', 'Qoder（auto）返回生成并写入成功回执及原飞书文档链接'],
  ['branch', '准备分支', '优先通过轻舟 MCP（efficiency MCP 或 wb qingzhou-sync / qingzhou-add-task / qingzhou-branch）完成后端任务核对/补齐与「创建需求分支 → 绑定迭代」；仅 MCP 不可用时再退回 /browser 内置浏览器，不默认接管外部 Chrome。', 'references/04-branch.md', 'L0', '通过轻舟 MCP（或 /browser）完成建分支绑定并用 wb preflight 确认仓库目录、需求分支与基线'],
  ['implement', '实现与本地测试', '完成代码、本地验证和测试环境 SQL。', 'references/05-implement.md', 'L2', '代码差异、本地编译/单测通过及必要测试 SQL 执行依据'],
  ['review', 'Qoder × OCR 审查一次', '先用 wb review <id>（基于 ocr delegate）确定性锁定待审文件与路径规则，再交由 Qoder（固定 GLM-5.4 模型）按 open-code-review-delegate 协议对照需求审查一次，记录意见及采纳依据。', 'references/06-review.md', 'L2', 'OCR 确定性待审清单 + 唯一一轮 Qoder（GLM-5.4）审查反馈及逐项采纳/忽略依据'],
  ['deploy', '测试环境部署', '优先通过轻舟 MCP（wb qingzhou-deploy / qingzhou-deploy-status）合并迭代分支、按需恢复发布测试并核对测试部署版本。', 'references/07-deploy.md', 'L1', '合并记录、测试环境实际部署版本号及健康状态核验'],
  ['curl', 'curl 接口验证', '向用户索取测试 Token；本轮已提供则直接用。缺失或失效时等待用户提供，不自行登录测试网页或提取浏览器凭证。接口验证完成并留档后读取飞书前端节点。', 'references/08-curl.md', 'L0', '使用 wb verify-curl 完成脱敏请求/响应与断言留档（Token 不落盘）'],
  ['ready', '前端与用例就绪', `实读本需求当前迭代前端节点已完成，即默认已发布测试环境；核对测试入口和已分配给${SCOPE.owner}的已发布研发冒烟用例。此步不登录测试网页。`, 'references/09-ready.md', 'L1', '实读同需求同迭代前端节点已完成 + 本人已发布研发冒烟用例清单'],
  ['cases', 'PC 用例与截图', `此步再登录测试网页，核对账号、公司和用例所需门店。只执行并回填已分配给${SCOPE.owner}的研发冒烟用例，不自行认领或改派；其他测试计划进度不阻塞本人收尾。页面难以证明时，可用日志、测试数据库、接口响应或导出文件截图，回填对应断言的证据与结果。`, 'references/10-cases.md', 'L1', '本人研发冒烟用例全部执行、截图内嵌正文且刷新重开可见'],
  ['qa', '测试收尾', '刷新飞书时，核实本需求“QA测试”节点明确显示“已完成”即可完成本步，记录来源与时间；保留其他步骤的实际状态和交付产物，进入上线前准备。', 'references/11-qa.md', 'L0', '飞书同需求同迭代“QA测试”节点明确显示“已完成”及核对时间'],
  ['releasePrep', '上线前准备', '核对上线前 SQL/DMS 工单、Nacos/灰度配置、多服务与前端发布顺序、MQ/定时任务及回滚预案；无前置变更时可一键标为免检通过。', 'references/17-release-prep.md', 'L1', '上线前 SQL、配置、依赖顺序与回滚预案已逐项核对，或确认无前置变更免检'],
  ['prodVerify', '线上数据核验', '正式上线后按需通过 DMS 只读核数、Grafana 日志与指标巡检核实线上数据与流量正确；无需核验的简单需求可一键标记免检。', 'references/18-prod-verify.md', 'L1', '生产 DMS 只读核数与 Grafana 巡检通过并留档，或明确标记无需线上核验（免检）'],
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
export const EXEMPTABLE_STEPS = Object.freeze(new Set(['designFormat', 'releasePrep', 'prodVerify']));
// Exemptions apply only to optional/upgradeable stages and always require written evidence.
export const isStepResolved = (key, record) => record?.status === 'done' || (EXEMPTABLE_STEPS.has(key) && record?.status === 'exempt' && Boolean(record.evidence?.trim()));

const STEP_KEY_SET = new Set(STEPS.map(step => step.key));

const DEFAULT_NEXT_ACTIONS = Object.freeze({
  sync: '先关联或创建需求原会话，核对需求范围与迭代归属。',
  confirm: '逐项澄清业务与实现问题并配具体例子，确认后生成飞书设计文档。',
  documents: '按步骤讲解飞书文档并逐项确认，全部确认后精简定稿。',
  designFormat: '将已确认定稿交给 Qoder（使用 auto 模型）通过 xlb-design-doc 整理原飞书设计文档。',
  branch: '优先运行 wb qingzhou-sync / qingzhou-add-task / qingzhou-branch（轻舟 MCP）核对并创建需求分支、绑定本轮迭代；仅 MCP 不可用时退回 /browser 内置浏览器。',
  implement: '完成代码实现、本地验证与必要的测试环境 SQL。',
  review: '先运行 wb review <id> 生成 OCR 确定性文件与规则包，再由 Qoder（GLM-5.4）按 open-code-review-delegate 审查一次并记录采纳依据。',
  deploy: '优先运行 wb qingzhou-deploy 与 wb qingzhou-deploy-status（轻舟 MCP）合并迭代分支、恢复发布测试并核对部署版本与健康状态。',
  curl: '使用有效测试 Token 完成 curl 接口验证并留档。',
  ready: '重读本需求当前迭代前端节点；前端已完成时核对测试入口与本人已发布冒烟用例。',
  cases: `登录测试网页执行已分配给${SCOPE.owner}的研发冒烟用例，回填正文截图并刷新核实。`,
  qa: '核对本需求当前迭代的飞书“QA测试”节点；明确已完成后进入上线前准备。',
  releasePrep: '核对上线前 SQL/DMS 工单、Nacos/灰度配置、依赖发布顺序与回滚预案（无前置变更可一键免检）。',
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

  if (!item.threadId) {
    return { kind: 'ready', label: '待创建会话', reason: null };
  }
  if (focusKey === 'ready' && (isWaiting || /前端|APP开发|前端节点/.test(combined))) {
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
  if (/等待.*前端|前端.*进行中|前端节点未完成/.test(combined)) {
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
  const steps = STEPS.map(step => ({ ...step, status: 'unknown', ...(item.steps?.[step.key] || {}) }));
  const exempt = steps.filter(step => step.status === 'exempt' && isStepResolved(step.key, step)).length;
  const completed = steps.filter(step => isStepResolved(step.key, step)).length;
  const manualClosed = Boolean(item.manualCompletion?.completedAt);
  const complete = manualClosed || completed === steps.length;
  const derived = deriveRequirementState(item, steps);
  return { ...item, category: complete ? 'completed' : item.category || 'unverified',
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
