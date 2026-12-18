/**
 * V2.6 全栈细粒度 DAG 状态机（6 阶段 · 18 个原子进度点，支持 Fast/SDD 与 全栈/纯后端/纯前端）
 * - 支持自动识别 Java / PC / APP 端（PRD 需求分析结果 > 手动指定 > 轻舟任务/飞书角色 > 标题初判）
 * - 推进即自动标记：兼容 14 步底层步骤、轻舟交付上下文、PRD 评论进度与历史旧节点键无损映射
 */

export const TRACKS = Object.freeze({
  fast: Object.freeze({
    id: 'fast',
    label: 'Fast 快车道',
    summary: '一页纸决策卡 1 次拍板直通，常规需求默认档',
  }),
  sdd: Object.freeze({
    id: 'sdd',
    label: 'SDD 重保道',
    summary: '23 专题深审 + 纵向切片 + 独立设计/代码双审，核心交易/跨多服务用',
  }),
});

export const DELIVERY_MODES = Object.freeze({
  fullstack: Object.freeze({
    id: 'fullstack',
    label: '全栈自闭环 (Java+PC/APP)',
    skipFrontendWait: true,
  }),
  backend: Object.freeze({
    id: 'backend',
    label: '纯后端协同',
    skipFrontendWait: false,
  }),
  frontend: Object.freeze({
    id: 'frontend',
    label: '纯前端 (PC/APP)',
    skipFrontendWait: true,
  }),
});

/**
 * 18 个细粒度原子进度节点（6 大阶段，按自动识别端动态展示，推进即自动标记）
 */
export const DAG_NODES = Object.freeze([
  // 阶段 1 · 需求预审（3）
  {
    key: 'n1_sync_base',
    stage: 1,
    name: '需求同步与双基线扫描',
    shortName: '同步与双基线',
    role: 'clarify',
    tier: 'L0',
    dependsOn: [],
    parallelGroup: null,
    skill: 'efficiency MCP + xlb-wt iter-base',
    gateHint: '同步 PRD 链接、产品/QA 负责人与妙记 + 扫描 origin/prod 与上一未发版迭代分支',
  },
  {
    key: 'n2a_prd_review',
    stage: 1,
    name: 'PRD 预审与点对点评论',
    shortName: 'PRD 预审打评论',
    role: 'clarify',
    tier: 'L2',
    dependsOn: ['n1_sync_base'],
    parallelGroup: null,
    skill: 'store-ops-prd-review + wb prd-comment',
    gateHint: '双基线核查 PRD 并自动识别 Java/PC/APP 端；有问题打点对点评论（经授权）；拉群必须用户本轮明确要求；无问题直接放行',
  },
  {
    key: 'n2b_prd_confirm',
    stage: 1,
    name: '产品回复与二次确认定稿',
    shortName: '二次确认定稿',
    role: 'clarify',
    tier: 'L1',
    dependsOn: ['n2a_prd_review'],
    parallelGroup: null,
    skill: 'wb prd-sync + wb prd-resolve',
    gateHint: '跟踪产品评论回复，全部未决点完成二次确认并解决，PRD 口径锁死',
  },
  // 阶段 2 · 全栈设计（2）
  {
    key: 'n3a_design_contract',
    stage: 2,
    name: '全栈方案与共享 API 契约',
    shortName: '全栈方案契约',
    role: 'design',
    tier: 'L2',
    dependsOn: ['n2b_prd_confirm'],
    parallelGroup: null,
    skill: 'store-ops-delivery',
    gateHint: '固化共享 API 契约（URL/DTO/错误码/权限码/前端入口）与 Mermaid 流程落盘 02-design.md',
  },
  {
    key: 'n3a2_design_walkthrough',
    stage: 2,
    name: '方案逐项讲解与拍板',
    shortName: '方案逐项讲解',
    role: 'design',
    tier: 'L1',
    dependsOn: ['n3a_design_contract'],
    parallelGroup: null,
    skippable: true,
    skill: '逐步讲解确认（可跳过）',
    gateHint: '一次只讲 1 个改动小节，仅讲解本次新增/修改到的逻辑（存量未改逻辑不讲），支持一键跳过',
  },
  {
    key: 'n3b_design_doc',
    stage: 2,
    name: '写回飞书设计 & 接口文档',
    shortName: '飞书设计/接口文档',
    role: 'design',
    tier: 'L1',
    dependsOn: ['n3a2_design_walkthrough'],
    parallelGroup: null,
    skill: 'xlb-design-doc + 奥卡姆剃刀',
    gateHint: '按奥卡姆剃刀生成并写回飞书《设计文档》与《接口文档》（纯前端无接口变更跳过接口文档），拿到回执后再进开发',
  },
  // 阶段 3 · 开发准备（2）
  {
    key: 'n4a_test_cases',
    stage: 3,
    name: '精简自测清单编写',
    shortName: '精简自测清单',
    role: 'test_cases',
    tier: 'L1',
    dependsOn: ['n3b_design_doc'],
    parallelGroup: 'prep_parallel',
    skill: 'test-case-design (奥卡姆精简)',
    gateHint: '按奥卡姆剃刀提炼 Qoder 必跑的关键场景清单落盘 03-test-cases.md（只留关键链路，不凑废话）',
  },
  {
    key: 'n4b_branch_wt',
    stage: 3,
    name: '轻舟前后端建分支与 Worktree',
    shortName: '建分支/Worktree',
    role: 'backend',
    tier: 'L0',
    dependsOn: ['n3b_design_doc'],
    parallelGroup: 'prep_parallel',
    skill: 'wb qingzhou-branch + xlb-wt create',
    gateHint: '轻舟 MCP 补齐 BACKEND + PC/APP 任务与需求分支、绑迭代，并拉起隔离 Worktree',
  },
  // 阶段 4 · 多端编码（3，按自动识别端动态展示，严禁启动本地项目）
  {
    key: 'n5a_dev_java',
    stage: 4,
    name: 'Java 后端编码与单测',
    shortName: 'Java 后端',
    role: 'backend',
    tier: 'L2',
    dependsOn: ['n4a_test_cases', 'n4b_branch_wt'],
    parallelGroup: 'dev_parallel',
    skill: 'junit-skill + oceanbase-sql-review',
    gateHint: '按共享契约与 03-test-cases.md 实现 + JUnit 单测 + JPA @Entity 脏检查 & OB SQL 红线（不启本地服务）',
  },
  {
    key: 'n5b_dev_pc',
    stage: 4,
    name: 'PC 前端编码与静态检查',
    shortName: 'PC 前端',
    role: 'frontend_pc',
    tier: 'L2',
    dependsOn: ['n4a_test_cases', 'n4b_branch_wt'],
    parallelGroup: 'dev_parallel',
    fullstackOnly: true,
    skill: 'frontend-backend-handbook + xlb-ui-design-system',
    gateHint: '对齐共享 API 契约与权限码（不强装依赖、不启动本地项目，统一由轻舟构建发测）',
  },
  {
    key: 'n5c_dev_app',
    stage: 4,
    name: 'APP 移动端编码与静态检查',
    shortName: 'APP 移动端',
    role: 'frontend_rn',
    tier: 'L2',
    dependsOn: ['n4a_test_cases', 'n4b_branch_wt'],
    parallelGroup: 'dev_parallel',
    fullstackOnly: true,
    skill: 'design-to-code-max',
    gateHint: '在 remote-app-erp 完成 APP 端实现与 API 契约对齐（不启动本地项目）',
  },
  // 阶段 5 · 审查、发测与调试修复闭环（5）
  {
    key: 'n6_code_review',
    stage: 5,
    name: '全栈联合审查 (OCR+JPA+契约)',
    shortName: '全栈联合审查',
    role: 'review',
    tier: 'L2',
    dependsOn: ['n5a_dev_java', 'n5b_dev_pc', 'n5c_dev_app'],
    parallelGroup: null,
    skill: 'wb review (OCR+JPA) + 接口文档保真',
    gateHint: 'Java OCR+JPA 脏检查 CRITICAL+OB SQL + 契约核对（编码有字段微调则同步回刷飞书《接口文档》）',
  },
  {
    key: 'n7a_deploy_be',
    stage: 5,
    name: '后端发布测试环境',
    shortName: '后端发 test',
    role: 'backend',
    tier: 'L1',
    dependsOn: ['n6_code_review'],
    parallelGroup: null,
    skill: 'wb qingzhou-deploy + deploy-status',
    gateHint: '轻舟 MCP 合并迭代分支并推进后端到 test，确认 Pod 健康与泳道就绪',
  },
  {
    key: 'n7b_deploy_fe',
    stage: 5,
    name: '前端发布 test 与切测试泳道',
    shortName: '前端发 test',
    role: 'frontend_pc',
    tier: 'L1',
    dependsOn: ['n7a_deploy_be'],
    parallelGroup: null,
    fullstackOnly: true,
    skill: 'wb qingzhou-deploy + 轻舟泳道',
    gateHint: '推进前端服务到 test 并开启轻舟测试泳道（i<迭代>），就绪后进入测试环境自测调试循环',
  },
  {
    key: 'n7c_test_debug_loop',
    stage: 5,
    name: '测试环境调试闭环 & 写回测试文档',
    shortName: '调试闭环/测试文档',
    role: 'smoke',
    tier: 'L1',
    dependsOn: ['n7a_deploy_be', 'n7b_deploy_fe'],
    parallelGroup: null,
    skill: 'verify-curl + 内置浏览器测前端 + 飞书《测试文档》',
    gateHint: '接口 curl + 涉前端必开内置浏览器实测页面(Console/Network 0报错，未登录则挂起等登录，禁甩QA)→修到0报错→写回飞书《测试文档》',
  },
  {
    key: 'n7d_smoke_cases',
    stage: 5,
    name: '坚果研发冒烟与贴图提测',
    shortName: '坚果冒烟提测',
    role: 'smoke',
    tier: 'L1',
    dependsOn: ['n7c_test_debug_loop', 'n4a_test_cases'],
    parallelGroup: null,
    skill: 'nut-case + auto-smoke + wb copy-image',
    gateHint: '执行坚果「研发冒烟」本人用例，免弹窗贴图回填并刷新核实持久化',
  },
  // 阶段 6 · 验收与发版（2）
  {
    key: 'n8a_qa_done',
    stage: 6,
    name: 'QA 测试验收收尾',
    shortName: 'QA 验收收尾',
    role: 'release',
    tier: 'L0',
    dependsOn: ['n7d_smoke_cases'],
    parallelGroup: null,
    skill: 'feishu QA 节点核验',
    gateHint: '核实飞书同迭代「QA测试」节点明确显示已完成',
  },
  {
    key: 'n8b_release_verify',
    stage: 6,
    name: '上线前准备与线上 Path 核验',
    shortName: '发版与 Path 核验',
    role: 'release',
    tier: 'L0',
    dependsOn: ['n8a_qa_done'],
    parallelGroup: null,
    skill: 'release-summary + path-usage-report',
    gateHint: '核对 SQL/DMS、轻舟配置确认、DDL 冲突、每日 Path 访问量并同步飞书总盘',
  },
]);

export const LEGACY_NODE_ALIASES = Object.freeze({
  n2_prd_review: 'n2a_prd_review',
  n3_design: 'n3a_design_contract',
  n5c_dev_rn: 'n5c_dev_app',
  n5d_local_integ: 'n7c_test_debug_loop',
  n7c_curl_verify: 'n7c_test_debug_loop',
  n7_deploy_smoke: 'n7d_smoke_cases',
  n8_release_radar: 'n8b_release_verify',
});

export function resolveNodeKey(key) {
  return LEGACY_NODE_ALIASES[key] || key;
}

export const DAG_NODE_MAP = Object.freeze(Object.fromEntries(DAG_NODES.map((n) => [n.key, n])));

export const VALID_NODE_STATUSES = new Set(['pending', 'running', 'waiting_human', 'blocked_external', 'verifying', 'done', 'skipped', 'failed']);
export const SHA_BOUND_NODE_KEYS = new Set(['n5a_dev_java', 'n5b_dev_pc', 'n5c_dev_app', 'n6_code_review', 'n7c_test_debug_loop']);

/**
 * 基于 PRD 文本 / 澄清文档 / 设计文档 / 仓库列表 自动识别涉及端（Java / PC / APP）
 */
export function inferSurfacesFromAnalysisText(text = '', { repos = [], title = '' } = {}) {
  const corpus = `${title}\n${text}\n${(repos || []).map((r) => (typeof r === 'string' ? r : r?.name || r?.repo || '')).join(' ')}`;
  if (!corpus.trim()) return null;

  const hasApp = /\b(APP|RN|React\s*Native|remote-app-erp|移动端|掌柜\s*APP|小程序|手持端?|PDA)\b/i.test(corpus);
  const hasPc = /\b(PC端?|Web端?|管理后台|xlb_som_web|som-web|erp-web|页面|弹窗|列表页|配置页|导出按钮|菜单权限)\b/i.test(corpus);
  const hasJava = /\b(Java|后端|接口|Controller|Service|Mapper|SQL|DDL|MQ|定时任务|som-mall|erp-mall|erp-distribute-som|som-dataproc|bi_adapter|som\b)\b/i.test(corpus);
  const isTechOnly = /【技术需求】|冷数据归档|对外接口|埋点|切库|迁移|慢查询/.test(title) && !hasPc && !hasApp;

  return {
    java: hasJava || !hasPc && !hasApp || isTechOnly,
    pc: isTechOnly ? false : hasPc,
    rn: hasApp, // 内部字段保持 rn 兼容历史 JSON，UI 统一展示为 APP
    app: hasApp,
    source: 'prd_analysis',
  };
}

export function detectSurfacesFromItem(item = {}) {
  if (item.detectedSurfaces && typeof item.detectedSurfaces === 'object') {
    const appFlag = Boolean(item.detectedSurfaces.app ?? item.detectedSurfaces.rn);
    const strict = ['manual', 'prd_analysis'].includes(item.detectedSurfaces.source);
    return {
      java: strict ? Boolean(item.detectedSurfaces.java) : item.detectedSurfaces.java !== false,
      pc: Boolean(item.detectedSurfaces.pc),
      rn: appFlag,
      app: appFlag,
      source: item.detectedSurfaces.source || 'meegle',
    };
  }
  const qzTasks = item.deliveryContext?.tasks;
  if (Array.isArray(qzTasks) && qzTasks.length > 0) {
    let java = false;
    let pc = false;
    let app = false;
    for (const t of qzTasks) {
      const side = String(t.ownerSide || '').toUpperCase();
      const name = String(t.application || t.repo || '').toLowerCase();
      if (side === 'BACKEND') java = true;
      else if (side === 'PC' || /web|admin|pc/.test(name)) pc = true;
      else if (side === 'APP' || /rn|app|mobile|mini/.test(name)) app = true;
      else java = true;
    }
    return { java, pc, rn: app, app, source: 'efficiency_mcp' };
  }
  const title = String(item.title || '');
  const hasAppHint = /\b(RN|APP)\b|移动端|掌柜|小程序|手持|PDA/i.test(title);
  const isTechOnly = /【技术需求】|冷数据归档|对外接口|埋点|切库|慢查询/.test(title);
  return {
    java: item.deliveryMode !== 'frontend',
    pc: item.deliveryMode !== 'backend' && (!isTechOnly || item.deliveryMode === 'frontend'),
    rn: hasAppHint,
    app: hasAppHint,
    source: 'inferred',
  };
}

function isLegacyResolved(step) {
  return step?.status === 'done' || step?.status === 'na' || step?.status === 'exempt';
}

function deriveLegacyNodeDefault(metaKey, item = {}, surfaces = {}) {
  const steps = Array.isArray(item.steps)
    ? Object.fromEntries(item.steps.map((s) => [s.key, s]))
    : (item.steps || {});
  const completed = item.category === 'completed' || Boolean(item.manualCompletion);
  const prdSum = item.prdReview?.summary || null;
  const qzTasks = Array.isArray(item.deliveryContext?.tasks) ? item.deliveryContext.tasks : [];

  switch (metaKey) {
    case 'n1_sync_base':
      if (steps.sync?.status === 'done' || completed) {
        return { status: 'done', evidence: steps.sync?.evidence || '已同步历史进度' };
      }
      return null;
    case 'n2a_prd_review':
      if (steps.confirm?.status === 'done' || completed) {
        return { status: 'done', evidence: steps.confirm?.evidence || '需求预审与澄清已完成' };
      }
      if (item.prdReview?.verdict === 'passed_no_issues') {
        return { status: 'done', evidence: item.prdReview?.verdictNote || 'PRD 预审无问题，无需评论拉群，直接放行' };
      }
      if (prdSum && prdSum.total > 0) {
        return { status: 'done', evidence: `已打 ${prdSum.total} 条 PRD 点对点评论` };
      }
      if (steps.confirm?.status === 'running') return { status: 'running', evidence: steps.confirm?.note || 'PRD 预审进行中' };
      return null;
    case 'n2b_prd_confirm':
      if (steps.confirm?.status === 'done' || completed) {
        return { status: 'done', evidence: steps.confirm?.evidence || '需求口径已确认定稿' };
      }
      if (item.prdReview?.verdict === 'passed_no_issues') {
        return { status: 'done', evidence: item.prdReview?.verdictNote || 'PRD 预审无问题，直接放行' };
      }
      if (prdSum && prdSum.total > 0) {
        if (prdSum.unreplied === 0 && prdSum.pmReplied === 0 && prdSum.resolved === prdSum.total) {
          return { status: 'done', evidence: `全部 ${prdSum.resolved} 条 PRD 评论已二次确认解决` };
        }
        return {
          status: 'waiting_human',
          evidence: `待产品回复 ${prdSum.unreplied} · 产品已回复待二次确认 ${prdSum.pmReplied}`,
        };
      }
      return null;
    case 'n3a_design_contract':
      if (steps.documents?.status === 'done' || completed) {
        return { status: 'done', evidence: steps.documents?.evidence || '技术方案与契约已完成' };
      }
      if (steps.documents?.status === 'running') return { status: 'running', evidence: steps.documents?.note || '设计方案编写中' };
      return null;
    case 'n3a2_design_walkthrough':
      if (completed || isLegacyResolved(steps.designFormat)) {
        return { status: 'done', evidence: '设计方案已确认（历史任务免重复讲解）' };
      }
      return null;
    case 'n3b_design_doc':
      if (completed || isLegacyResolved(steps.designFormat)) {
        return { status: 'done', evidence: steps.designFormat?.evidence || '设计文档规范化已完成/免检' };
      }
      return null;
    case 'n4a_test_cases':
      if (completed || steps.qa?.status === 'done' || steps.cases?.status === 'done') {
        return { status: 'done', evidence: '自测用例已收口' };
      }
      return null;
    case 'n4b_branch_wt':
      if (steps.branch?.status === 'done' || completed || qzTasks.some((t) => t.branchName)) {
        return { status: 'done', evidence: steps.branch?.evidence || '轻舟需求分支已就绪' };
      }
      if (steps.branch?.status === 'running') return { status: 'running', evidence: steps.branch?.note || '准备分支中' };
      return null;
    case 'n5a_dev_java':
      if (steps.implement?.status === 'done' || completed) {
        return { status: 'done', evidence: steps.implement?.evidence || 'Java 后端编码与单测已完成' };
      }
      if (steps.implement?.status === 'running') return { status: 'running', evidence: steps.implement?.note || '后端编码中' };
      return null;
    case 'n5b_dev_pc':
    case 'n5c_dev_app':
      if (completed || (steps.qa?.status === 'done' && steps.implement?.status === 'done') || steps.cases?.status === 'done') {
        return { status: 'done', evidence: '前端/端上开发已提测收口' };
      }
      return null;
    case 'n6_code_review':
      if (steps.review?.status === 'done' || completed) {
        return { status: 'done', evidence: steps.review?.evidence || '全栈联合审查已完成' };
      }
      if (steps.review?.status === 'running') return { status: 'running', evidence: steps.review?.note || '代码审查中' };
      return null;
    case 'n7a_deploy_be':
      if (steps.deploy?.status === 'done' || completed) {
        return { status: 'done', evidence: steps.deploy?.evidence || '后端 test 部署已完成' };
      }
      if (steps.deploy?.status === 'running') return { status: 'running', evidence: steps.deploy?.note || '测试环境部署中' };
      return null;
    case 'n7b_deploy_fe':
      if (completed || steps.ready?.status === 'done' || steps.cases?.status === 'done') {
        return { status: 'done', evidence: steps.ready?.evidence || '前端 test/泳道已就绪' };
      }
      return null;
    case 'n7c_test_debug_loop':
      if (completed || isLegacyResolved(steps.curl)) {
        return { status: 'done', evidence: steps.curl?.evidence || '测试环境自测调试与回归已通过' };
      }
      return null;
    case 'n7d_smoke_cases':
      if (completed || isLegacyResolved(steps.cases)) {
        return { status: 'done', evidence: steps.cases?.evidence || '坚果研发冒烟用例已提交' };
      }
      return null;
    case 'n8a_qa_done':
      if (completed || steps.qa?.status === 'done') {
        return { status: 'done', evidence: steps.qa?.evidence || '飞书 QA 测试已完成' };
      }
      return null;
    case 'n8b_release_verify':
      if (completed || (isLegacyResolved(steps.releasePrep) && isLegacyResolved(steps.prodVerify))) {
        return { status: 'done', evidence: steps.prodVerify?.evidence || steps.releasePrep?.evidence || '发版准备与线上核验已完成' };
      }
      return null;
    default:
      return null;
  }
}

export function buildDefaultDagState(item = {}, savedNodes = {}) {
  const deliveryMode = item.deliveryMode || 'fullstack';
  const track = item.track || 'fast';
  const surfaces = detectSurfacesFromItem(item);
  const hasJava = deliveryMode !== 'frontend' && surfaces.java;
  const hasPc = deliveryMode !== 'backend' && (surfaces.pc || deliveryMode === 'frontend');
  const hasApp = deliveryMode !== 'backend' && Boolean(surfaces.app ?? surfaces.rn);
  const hasAnyFe = hasPc || hasApp;
  const isMultiSurface = hasJava && hasAnyFe;

  // Normalize savedNodes aliases for backward compatibility
  const normalizedSaved = { ...savedNodes };
  for (const [oldKey, newKey] of Object.entries(LEGACY_NODE_ALIASES)) {
    if (savedNodes[oldKey] && !normalizedSaved[newKey]) {
      normalizedSaved[newKey] = savedNodes[oldKey];
    }
  }

  const nodes = {};

  for (const meta of DAG_NODES) {
    const saved = normalizedSaved[meta.key] || null;
    let defaultStatus = 'pending';
    let defaultEvidence = null;
    let surfaceSkipped = false;

    if (meta.key === 'n5a_dev_java' && !hasJava) {
      defaultStatus = 'skipped'; surfaceSkipped = true;
    } else if (meta.key === 'n5b_dev_pc' && !hasPc) {
      defaultStatus = 'skipped'; surfaceSkipped = true;
    } else if (meta.key === 'n5c_dev_app' && !hasApp) {
      defaultStatus = 'skipped'; surfaceSkipped = true;
    } else if (meta.key === 'n7a_deploy_be' && !hasJava) {
      defaultStatus = 'skipped'; surfaceSkipped = true;
    } else if (meta.key === 'n7b_deploy_fe' && !hasAnyFe) {
      defaultStatus = 'skipped'; surfaceSkipped = true;
    } else if (meta.key === 'n3a2_design_walkthrough' && !saved && normalizedSaved.n3b_design_doc?.status === 'done') {
      defaultStatus = 'skipped';
      defaultEvidence = '已写回飞书设计文档（自动跳过讲解）';
    } else {
      const legacy = deriveLegacyNodeDefault(meta.key, item, surfaces);
      if (legacy) {
        defaultStatus = legacy.status;
        defaultEvidence = legacy.evidence;
      }
    }

    const effectiveStatus = surfaceSkipped && (!saved || saved.status === 'pending')
      ? 'skipped'
      : (saved?.status || defaultStatus);

    nodes[meta.key] = {
      key: meta.key,
      stage: meta.stage,
      name: meta.name,
      shortName: meta.shortName,
      role: meta.role,
      tier: meta.tier,
      dependsOn: meta.dependsOn,
      parallelGroup: meta.parallelGroup,
      skill: meta.skill,
      gateHint: meta.gateHint,
      optional: Boolean(meta.optional),
      skippable: Boolean(meta.skippable),
      fullstackOnly: Boolean(meta.fullstackOnly),
      shaBound: SHA_BOUND_NODE_KEYS.has(meta.key),
      surfaceSkipped,
      status: effectiveStatus,
      evidence: saved?.evidence || defaultEvidence,
      artifactPath: saved?.artifactPath || null,
      gateReceipt: saved?.gateReceipt || null,
      updatedAt: saved?.updatedAt || null,
    };
  }

  // 计算每个节点是否解锁（所有非 skipped 的前置依赖均已 done/skipped）
  for (const meta of DAG_NODES) {
    const node = nodes[meta.key];
    const readyToRun = meta.dependsOn.every((depKey) => {
      const dep = nodes[depKey];
      return !dep || dep.status === 'done' || dep.status === 'skipped';
    });
    node.ready = readyToRun && ['pending', 'failed', 'waiting_human', 'blocked_external', 'verifying'].includes(node.status);
  }

  const activeNodes = Object.values(nodes).filter((n) => n.status !== 'skipped' && !n.surfaceSkipped);
  const doneCount = activeNodes.filter((n) => n.status === 'done').length;
  const runningNodes = activeNodes.filter((n) => n.status === 'running');
  const waitingNodes = activeNodes.filter((n) => n.status === 'waiting_human');
  const blockedExternalNodes = activeNodes.filter((n) => n.status === 'blocked_external');
  const readyNodes = activeNodes.filter((n) => n.ready);

  return {
    track,
    deliveryMode,
    detectedSurfaces: surfaces,
    nodes,
    summary: {
      done: doneCount,
      total: activeNodes.length,
      percent: activeNodes.length ? Math.round((doneCount / activeNodes.length) * 100) : 0,
      runningKeys: runningNodes.map((n) => n.key),
      waitingKeys: waitingNodes.map((n) => n.key),
      blockedExternalKeys: blockedExternalNodes.map((n) => n.key),
      readyKeys: readyNodes.map((n) => n.key),
    },
  };
}

const LEGACY_STEP_RANK = { unknown: 0, pending: 1, running: 2, waiting: 3, done: 4, exempt: 4 };

function aggregateDagNodesToLegacyStatus(nodeList = []) {
  const active = nodeList.filter((n) => n && !n.surfaceSkipped);
  if (!active.length) return null;
  const statuses = active.map((n) => n.status || 'pending');
  const evidences = active.map((n) => n.evidence).filter(Boolean);
  const evidence = evidences.length ? evidences.join('；').slice(0, 180) : null;
  if (statuses.every((s) => s === 'done' || s === 'skipped')) {
    return { status: 'done', evidence };
  }
  if (statuses.some((s) => s === 'waiting_human' || s === 'blocked_external' || s === 'failed')) {
    return { status: 'waiting', evidence };
  }
  if (statuses.some((s) => s === 'running' || s === 'verifying' || s === 'done' || s === 'skipped')) {
    return { status: 'running', evidence };
  }
  return { status: 'pending', evidence };
}

export function projectDagToLegacySteps(dag, existingSteps = {}, hasSavedDagNodes = false) {
  const base = (existingSteps && typeof existingSteps === 'object' && !Array.isArray(existingSteps))
    ? { ...existingSteps }
    : {};
  if (!hasSavedDagNodes || !dag?.nodes) return base;
  const n = (k) => dag.nodes[k];
  const mapping = [
    ['sync', [n('n1_sync_base')]],
    ['confirm', [n('n2a_prd_review'), n('n2b_prd_confirm')]],
    ['documents', [n('n3a_design_contract'), n('n3a2_design_walkthrough')]],
    ['designFormat', [n('n3b_design_doc')]],
    ['branch', [n('n4a_test_cases'), n('n4b_branch_wt')]],
    ['implement', [n('n5a_dev_java'), n('n5b_dev_pc'), n('n5c_dev_app')]],
    ['review', [n('n6_code_review')]],
    ['deploy', [n('n7a_deploy_be'), n('n7b_deploy_fe')]],
    ['curl', [n('n7c_test_debug_loop')]],
    ['ready', [n('n7c_test_debug_loop')]],
    ['cases', [n('n7d_smoke_cases')]],
    ['qa', [n('n8a_qa_done')]],
    ['releasePrep', [n('n8b_release_verify')]],
    ['prodVerify', [n('n8b_release_verify')]],
  ];
  for (const [legacyKey, sourceNodes] of mapping) {
    const projected = aggregateDagNodesToLegacyStatus(sourceNodes);
    if (!projected) continue;
    const prev = base[legacyKey];
    const prevRank = LEGACY_STEP_RANK[prev?.status || 'unknown'] ?? 0;
    const nextRank = LEGACY_STEP_RANK[projected.status] ?? 0;
    if (nextRank > prevRank || (prevRank < 4 && nextRank >= 2)) {
      base[legacyKey] = {
        ...(prev || {}),
        status: projected.status,
        ...(projected.evidence ? { evidence: projected.evidence } : {}),
      };
    }
  }
  return base;
}
