import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile, writeFile, rename, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getProfile } from './profile.mjs';
import { Store } from './store.mjs';
import { EXECUTION_TIERS, STEPS, deriveRequirementState, getStepMeta, stepNumber } from './workflow.mjs';
import { isInIteration, matchesIteration } from './iterations.mjs';
import { resolveRequirementClient } from './client-providers.mjs';
import { runRepoPreflight } from './repo-preflight.mjs';
import { ensureQingzhouBackendTask } from './qingzhou-chrome.mjs';
import {
  EfficiencyMcpClient,
  EfficiencyRequirementReader,
  addQingzhouCodeTaskViaMcp,
  deployQingzhouTestViaMcp,
  hasEfficiencyPat,
  importFeishuWorkItemViaMcp,
  prepareQingzhouBranchViaMcp,
  queryQingzhouDeployStatusViaMcp,
  syncQingzhouContext,
  waitQingzhouWorkflowViaMcp,
} from './efficiency-mcp.mjs';
import { RequirementRefresh } from './requirement-refresh.mjs';
import {
  clearTestToken,
  defaultTestTokenPath,
  readTestTokenRecord,
  readTestTokenSummary,
  writeTestToken,
} from './test-token.mjs';
import { copyImageToClipboard, mergeImagesVertically } from './clipboard-image.mjs';
import {
  buildReleaseSummary,
  completeRequirementManually,
  reopenRequirementManually,
  updateReleaseMeta,
} from './release-ops.mjs';
import { scanCleanupCandidates } from './worktree-cleanup.mjs';
import { analyzeAndApplyReleasePrep } from './release-analyzer.mjs';
import {
  addPrdPointComment,
  buildPrdAiReviewPrompt,
  confirmAndResolvePrdComment,
  markPrdReviewPassed,
  notifyPmInFeishuGroup,
  savePrdReviewConfig,
  syncPrdComments,
} from './prd-review.mjs';
import { getReleaseDoc, syncIterationReleaseDoc } from './release-doc.mjs';
import {
  getReleaseMonitor,
  setupIterationReleaseMonitor,
  toggleIterationReleaseMonitor,
} from './release-monitor.mjs';
import {
  prepareRequirementReview,
  probeOcrRuntime,
  runBlindInterrogate,
  runQoderOcrReview,
} from './code-review.mjs';
import {
  checkWorkbenchUpdate,
  startSelfUpdate,
} from './self-update.mjs';
import {
  bindIterationScheduleThread,
  getIterationSchedule,
  listIterationSchedules,
  saveIterationSchedule,
  updateIterationScheduleStatus,
} from './iteration-scheduler.mjs';
import { syncMeegleToStore } from './meegle-sync.mjs';
import { syncWorkbenchToTeamBoard } from './team-sync.mjs';
import {
  DAG_NODE_MAP,
  VALID_NODE_STATUSES,
  buildDefaultDagState,
  inferSurfacesFromAnalysisText,
  resolveNodeKey,
} from './dag-workflow.mjs';
import {
  bindQoderDesktopSession,
  isQoderDesktopSession,
  moveQoderDesktopSessionToWorkspace,
  resolveBackendWorkspaceForItem,
} from './qoder-desktop.mjs';
import { assertWritableSession, writeXlbSessionContext } from './session-context.mjs';
import { readSeams, upsertExternalSeam } from './seams-ledger.mjs';

const LEGACY_STEP_TO_DAG_NODES = Object.freeze({
  sync: ['n1_sync_base'],
  confirm: ['n2a_prd_review', 'n2b_prd_confirm'],
  documents: ['n3a_design_contract'],
  designFormat: ['n3b_design_doc'],
  branch: ['n4b_branch_wt'],
  implement: ['n5a_dev_java'],
  review: ['n6_code_review'],
  deploy: ['n7a_deploy_be'],
  lane: ['n7b_deploy_fe'],
  verify: ['n7c_test_debug_loop'],
  cases: ['n7d_smoke_cases'],
  qa: ['n8a_qa_done'],
  cleanup: ['n8b_release_verify'],
  release: ['n8b_release_verify'],
});

function mirrorLegacyStepToDag(store, id, stepKey, status, evidence) {
  const targets = LEGACY_STEP_TO_DAG_NODES[stepKey];
  if (!targets?.length) return;
  const dagStatus = status === 'exempt' ? 'skipped' : (status === 'waiting' ? 'waiting_human' : (VALID_NODE_STATUSES.has(status) ? status : 'running'));
  for (const nodeKey of targets) {
    try {
      store.upsertDagNode(id, nodeKey, { status: dagStatus, evidence: evidence || undefined });
    } catch { /* ignore */ }
  }
}

const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|x-.*token|token|access-token|server-token|servertoken|x-auth.*)$/i;

function readPath(obj, dotted) {
  let cursor = obj;
  for (const part of String(dotted).split('.')) {
    if (cursor == null || typeof cursor !== 'object') return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

function parseExpectLiteral(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

export function parseFlags(args) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    let key, value;
    if (eq > 0) {
      key = token.slice(2, eq);
      value = token.slice(eq + 1);
    } else {
      key = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i++;
      } else {
        value = true;
      }
    }
    if (Object.hasOwn(flags, key)) {
      flags[key] = Array.isArray(flags[key]) ? [...flags[key], value] : [flags[key], value];
    } else {
      flags[key] = value;
    }
  }
  return { positionals, flags };
}

function asArray(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

export function formatRequirementStatus(item, activeClient = 'codex') {
  const derived = item.derived || deriveRequirementState(item);
  const meta = getStepMeta(derived.focusStepKey);
  const tierInfo = meta ? EXECUTION_TIERS[meta.tier] : null;
  return {
    id: item.id,
    title: item.title,
    version: item.version,
    inIteration: isInIteration(item),
    category: item.category,
    client: resolveRequirementClient(item, activeClient),
    threadId: item.threadId || null,
    progress: item.progress,
    focusStep: meta ? {
      number: stepNumber(meta.key),
      key: meta.key,
      name: meta.name,
      status: derived.focusStatus,
      reference: `iteration-delivery/${meta.reference}`,
      tier: meta.tier,
      tierLabel: meta.tierLabel,
      tierGuidance: tierInfo?.guidance || '',
      verificationGate: meta.verificationGate,
    } : null,
    stage: derived.stage,
    nextAction: derived.nextAction,
    blocker: derived.blocker,
    actionable: derived.actionable,
    repos: item.repos || [],
    branches: item.branches || [],
    links: item.links || [],
    source: item.source,
    manualCompletion: item.manualCompletion || null,
    releaseMeta: item.releaseMeta || null,
    steps: Object.fromEntries(
      STEPS.map((step) => {
        const record = (Array.isArray(item.steps) ? item.steps.find((s) => s.key === step.key) : item.steps?.[step.key]) || {};
        return [step.key, { status: record.status || 'unknown', evidence: record.evidence || null, note: record.note || null }];
      }),
    ),
  };
}

function resolveDefaultArchivePath(rootDir) {
  const localPath = join(rootDir, '.local/document-archive.json');
  if (existsSync(localPath)) return localPath;
  const dataPath = join(rootDir, 'data/document-archive.json');
  if (existsSync(dataPath)) return dataPath;
  return localPath;
}

function buildEmptyArchiveTemplate() {
  const profile = getProfile();
  const feishuHost = profile.feishuHost || 'feishu.cn';
  const rootToken = profile.feishuArchiveRootToken || '';
  const rootUrl = profile.feishuArchiveRootUrl || (rootToken ? `https://${feishuHost}/drive/folder/${rootToken}` : '');
  return {
    dateBasis: 'requirement-iteration',
    pathPattern: '云盘/我的文件夹/日常需求/{iterationDate}/{requirementTitle}',
    documentTitlePattern: '{requirementTitle}-{purpose}',
    createConcreteDocumentsFolder: false,
    root: {
      name: '日常需求',
      token: rootToken,
      url: rootUrl,
    },
    iterations: {},
  };
}

async function loadArchiveOrInit(archivePath) {
  if (!existsSync(archivePath)) return buildEmptyArchiveTemplate();
  return JSON.parse(await readFile(archivePath, 'utf8'));
}

export async function runWbCommand(argv, {
  rootDir,
  workspaceRoot = '',
  dbPath = join(rootDir, '.local/workbench.sqlite'),
  archivePath = resolveDefaultArchivePath(rootDir),
  testTokenPath = defaultTestTokenPath(rootDir),
  fetchImpl = globalThis.fetch,
  preflightFn = runRepoPreflight,
  reviewPrepareFn = prepareRequirementReview,
  reviewRunFn = runQoderOcrReview,
  updateCheckFn = checkWorkbenchUpdate,
  updateStartFn = startSelfUpdate,
  qingzhouAddTaskFn = ensureQingzhouBackendTask,
  efficiencyClientFactory = () => new EfficiencyMcpClient(),
  useEfficiencyMcp = undefined,
  releaseMonitorSetupFn = setupIterationReleaseMonitor,
  releaseMonitorToggleFn = toggleIterationReleaseMonitor,
} = {}) {
  const [command, ...rest] = argv;
  const { positionals, flags } = parseFlags(rest);
  if (!command || command === 'help' || flags.help) {
    return {
      ok: true,
      commands: [
        'status <id>                           查看需求聚焦步骤、推荐执行层级(L0/L1/L2)与验收门禁',
        'list [--version <v>] [--pending]      列出需求与对应分层建议',
        'step <id> <stepKey> --status <s...>   带 Schema 校验更新步骤状态与证据',
        'preflight <id>                        执行本地仓库目录与分支预检',
        'review <id> [--from <ref>] [--run]    基于 OCR delegate 生成 Qoder(GLM-5.4) 确定性审查包（加 --run 直调）',
        'review-status                         检查 ocr CLI、qodercli 与 open-code-review-delegate 技能就绪状态',
        'self-update [--check] [--force]       检查或一键拉取最新工作台代码、按需重编并重启',
        'archive-lookup <version> [id|title]   查询飞书文档归档目录与已有文档 token',
        'archive-record <version> <id> ...     幂等登记飞书目录/文档 token',
        'verify-curl --url <u> [options]       执行脱敏 HTTP 接口校验与 JSON 断言（支持 --use-test-token）',
        'test-token [status|get|set|clear]     读取或更新工作台保存的测试环境 Token（0600 本地存储）',
        'monitor-setup [version] [options]     一键拉飞书群并在 som-radar 配置灰度/生产/数据核对监控机器人',
        'monitor-status [version]              查看指定迭代已配置的监控机器人状态与规则清单',
        'monitor-toggle [version] --enabled .. 一键暂停或恢复指定迭代的 som-radar 监控规则',
        'qingzhou-refresh [--versions v1,v2]   通过轻舟 MCP 直接刷新本人当期及全部未来迭代需求（零外部 Chrome）',
        'qingzhou-sync <id> [--apply]          通过轻舟 MCP 同步需求任务、分支与迭代上下文（加 --apply 落库）',
        'import-feishu <id|url> [--version v]  按需求 ID 或飞书链接直接拉取导入工作台（支持纯前端/非后端负责人需求）',
        'qingzhou-add-task <id> --service <s>  通过轻舟 MCP 幂等新增后端代码任务（--via chrome 可强制回退）',
        'qingzhou-branch <id> --service <s>    通过轻舟 MCP 创建/登记需求分支并自动绑定目标迭代',
        'qingzhou-deploy <id> --service <s>    通过轻舟 MCP 合并需求分支到测试迭代并按需恢复发布测试节点',
        'qingzhou-deploy-status <id> [options] 只读查询测试工作流、部署镜像、失败诊断及集群泳道状态',
        'sync-meegle --id <id1,id2> [--version] 免 Chrome 弹窗，直接通过 meegle CLI 静默同步飞书需求到工作台',
        'register-worktree <id> --repo <r> --path <p> --branch <b> 将 xlb-wt 全栈隔离工作树登记到工作台',
        'team-sync [--id <id>] [--version <v>] 将进度/分支/DDL/Nacos同步到飞书团队作战总盘多维表格',
        'dag <id> [nodeKey] [--status <s>]     V2.6 17 步细粒度进度查看或自动标记（支持 verifying / SHA 绑定 / --force-human）',
        'interrogate <id> [--model <M>] [--dry-run] L2 双盲多模型对抗评审（剥离开发自评，仅喂验收标准+13不变量+纯净 diff）',
        'block <id> --seam <名> [--owner <人>] 登记外部接缝阻塞（写入 seams.yaml 并将节点标为 blocked_external）',
        'unblock <id> --seam <名> [--evidence] 标记外部接缝已闭合（verified/provided）并解除阻塞',
        'seams <id>                            查看该需求的外部接缝台账（seams.yaml + 数据库）',
        'bind-session <id> [--session <uuid>] [--mode readonly|dev] [--node <k>] 绑定会话并写入 .xlb-session 门禁上下文',
        'surfaces <id> [--java|--pc|--app]     自动分析或设置需求涉及端（--repo <后端仓> 自动移动 Qoder 会话到对应后端工作区）',
        'qoder-move <id> [--workspace <仓名>]  将已绑定的 Qoder 桌面端会话移动到对应后端工作区（无匹配工作区则不动）',
        'prd-pass <id> [--note "..."]          PRD 预审无问题直接放行（无需强行评论拉群）',
        'sessions [id]                         V2 查看 1:N 多角色并发会话列表',
      ],
    };
  }

  if (command === 'status') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb status <requirementId>');
    const store = new Store(dbPath);
    try {
      const item = store.list().find((entry) => entry.id === id);
      if (!item) throw new Error(`未找到需求：${id}`);
      return { ok: true, result: formatRequirementStatus(item, store.getClient()) };
    } finally { store.close(); }
  }

  if (command === 'list') {
    const store = new Store(dbPath);
    try {
      const activeClient = store.getClient();
      let items = store.list().filter(isInIteration);
      if (typeof flags.version === 'string' && flags.version !== 'all') {
        items = items.filter((item) => matchesIteration(item, flags.version));
      }
      if (flags.pending === true) {
        items = items.filter((item) => item.category !== 'completed');
      }
      return {
        ok: true,
        activeClient,
        count: items.length,
        items: items.map((item) => {
          const summary = formatRequirementStatus(item, activeClient);
          return {
            id: summary.id,
            title: summary.title,
            version: summary.version,
            client: summary.client,
            threadId: summary.threadId,
            progress: `${summary.progress.completed}/${summary.progress.total}`,
            focusStep: summary.focusStep ? `${summary.focusStep.number}.${summary.focusStep.key} (${summary.focusStep.tier})` : 'done',
            blocker: summary.blocker?.label || null,
            actionable: summary.actionable,
          };
        }),
      };
    } finally { store.close(); }
  }

  if (command === 'step') {
    const [id, stepKey] = positionals;
    const status = typeof flags.status === 'string' ? flags.status : '';
    if (!id || !stepKey || !status) {
      throw new Error('用法：wb step <requirementId> <stepKey> --status <done|running|waiting|pending|exempt> [--evidence "..."] [--note "..."]');
    }
    const stepMeta = getStepMeta(stepKey);
    if (!stepMeta) throw new Error(`不支持的步骤键：${stepKey}`);
    const store = new Store(dbPath);
    try {
      const existing = store.get(id);
      if (!existing) throw new Error(`未找到需求：${id}`);
      const prevStep = existing.steps?.[stepKey] || {};
      const nextStep = { ...prevStep, status };
      if (typeof flags.evidence === 'string') nextStep.evidence = flags.evidence.trim();
      if (typeof flags.note === 'string') nextStep.note = flags.note.trim();
      if (['done', 'exempt'].includes(status) && !nextStep.evidence?.trim()) {
        throw new Error(`步骤 ${stepKey} 标记为 ${status} 时必须提供 --evidence 客观依据（验收门禁：${stepMeta.verificationGate}）`);
      }
      const patch = {
        ...existing,
        steps: { ...(existing.steps || {}), [stepKey]: nextStep },
      };
      if (typeof flags.current === 'string') patch.currentStep = flags.current.trim();
      if (typeof flags.next === 'string') patch.nextAction = flags.next.trim();
      if (typeof flags.attention === 'string') patch.attention = flags.attention.trim();
      if (typeof flags.category === 'string') patch.category = flags.category.trim();
      store.import([patch]);
      mirrorLegacyStepToDag(store, id, stepKey, status, nextStep.evidence || nextStep.note);
      const updated = store.list().find((entry) => entry.id === id);
      return { ok: true, result: formatRequirementStatus(updated, store.getClient()) };
    } finally { store.close(); }
  }

  if (command === 'preflight') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb preflight <requirementId>');
    const store = new Store(dbPath);
    try {
      const item = store.list().find((entry) => entry.id === id);
      if (!item) throw new Error(`未找到需求：${id}`);
      return { ok: true, result: await preflightFn(item) };
    } finally { store.close(); }
  }

  if (command === 'archive-lookup') {
    const [version, query] = positionals;
    if (!version) throw new Error('用法：wb archive-lookup <iterationVersion> [requirementId|title]');
    const archive = await loadArchiveOrInit(archivePath);
    const iteration = archive.iterations?.[version] || null;
    let requirement = null;
    let matchedId = null;
    if (iteration?.requirements && query) {
      if (iteration.requirements[query]) {
        matchedId = query;
        requirement = iteration.requirements[query];
      } else {
        for (const [reqId, entry] of Object.entries(iteration.requirements)) {
          if (entry.title === query || entry.deliveryTitle === query || entry.linkedRequirementTitle === query) {
            matchedId = reqId;
            requirement = entry;
            break;
          }
        }
      }
    }
    return {
      ok: true,
      result: {
        archivePath,
        pathPattern: archive.pathPattern || '云盘/我的文件夹/日常需求/{iterationDate}/{requirementTitle}',
        createConcreteDocumentsFolder: Boolean(archive.createConcreteDocumentsFolder),
        root: archive.root,
        version,
        iterationFound: Boolean(iteration),
        iteration: iteration ? { token: iteration.token, url: iteration.url, verifiedAt: iteration.verifiedAt || null } : null,
        requirementFound: Boolean(requirement),
        requirementId: matchedId,
        requirement,
      },
    };
  }

  if (command === 'archive-record') {
    const [version, reqId] = positionals;
    if (!version || !reqId) {
      throw new Error('用法：wb archive-record <version> <requirementId> --title <名称> [--iteration-token <tok>] [--folder-token <tok>] [--doc-type design|api|test] [--doc-title <标题> --doc-token <tok> --doc-url <url>]');
    }
    const archive = await loadArchiveOrInit(archivePath);
    archive.iterations = archive.iterations || {};
    const nowIso = new Date().toISOString();
    const iter = archive.iterations[version] || { token: '', url: '', requirements: {} };
    if (typeof flags['iteration-token'] === 'string' && flags['iteration-token'].trim()) {
      iter.token = flags['iteration-token'].trim();
      iter.url = `https://gaor4awyz1u.feishu.cn/drive/folder/${iter.token}`;
      iter.verifiedAt = nowIso;
    }
    iter.requirements = iter.requirements || {};
    const req = iter.requirements[reqId] || { title: typeof flags.title === 'string' ? flags.title.trim() : reqId, token: '', url: '', documents: [] };
    if (typeof flags.title === 'string' && flags.title.trim()) req.title = flags.title.trim();
    if (typeof flags['folder-token'] === 'string' && flags['folder-token'].trim()) {
      req.token = flags['folder-token'].trim();
      req.url = `https://gaor4awyz1u.feishu.cn/drive/folder/${req.token}`;
      req.verifiedAt = nowIso;
    }
    if (typeof flags['doc-token'] === 'string' && flags['doc-token'].trim()) {
      const docToken = flags['doc-token'].trim();
      const docTitle = typeof flags['doc-title'] === 'string' && flags['doc-title'].trim() ? flags['doc-title'].trim() : docToken;
      const docUrl = typeof flags['doc-url'] === 'string' && flags['doc-url'].trim()
        ? flags['doc-url'].trim()
        : `https://gaor4awyz1u.feishu.cn/docx/${docToken}`;
      req.documents = Array.isArray(req.documents) ? req.documents : [];
      const existingDoc = req.documents.find((d) => d.token === docToken || d.title === docTitle);
      const inferredDocType = typeof flags['doc-type'] === 'string' && flags['doc-type'].trim()
        ? flags['doc-type'].trim().toLowerCase()
        : (/接口|api/i.test(docTitle) ? 'api' : (/测试|自测|验收集|报告/i.test(docTitle) ? 'test' : 'design'));
      const docPatch = {
        title: docTitle,
        docType: inferredDocType,
        token: docToken,
        url: docUrl,
        verifiedAt: nowIso,
        ...(flags.revision !== undefined ? { revision: Number(flags.revision) || flags.revision } : {}),
        ...(typeof flags.status === 'string' ? { status: flags.status.trim() } : {}),
      };
      if (existingDoc) Object.assign(existingDoc, docPatch);
      else req.documents.push(docPatch);
    }
    iter.requirements[reqId] = req;
    archive.iterations[version] = iter;
    mkdirSync(dirname(archivePath), { recursive: true });
    const tmpPath = `${archivePath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(archive, null, 2) + '\n', 'utf8');
    await rename(tmpPath, archivePath);
    return { ok: true, result: { version, requirementId: reqId, requirement: req } };
  }

  if (command === 'verify-curl') {
    const urlStr = typeof flags.url === 'string' ? flags.url : positionals[0];
    if (!urlStr) throw new Error('用法：wb verify-curl --url <https://...> [--method GET|POST] [--token <tok>] [--header "k:v"] [--body <json>] [--expect-status 200] [--expect-json "code=0"]');
    const parsedUrl = new URL(urlStr);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('仅支持 http/https URL');
    const method = (typeof flags.method === 'string' ? flags.method : flags.body ? 'POST' : 'GET').toUpperCase();
    const headers = {};
    for (const rawHeader of asArray(flags.header)) {
      const colon = String(rawHeader).indexOf(':');
      if (colon <= 0) throw new Error(`非法请求头格式：${rawHeader}`);
      headers[rawHeader.slice(0, colon).trim()] = rawHeader.slice(colon + 1).trim();
    }
    if (typeof flags.token === 'string' && flags.token.trim()) {
      const headerName = typeof flags['token-header'] === 'string' ? flags['token-header'].trim() : 'Authorization';
      const prefix = typeof flags['token-prefix'] === 'string' ? flags['token-prefix'] : '';
      headers[headerName] = `${prefix}${flags.token.trim()}`;
    } else if (flags['use-test-token']) {
      const record = readTestTokenRecord(testTokenPath);
      if (!record?.token) {
        throw new Error('工作台尚未配置测试环境 Token，请在迭代工作台顶部「测试 Token」输入框保存今日 Token 后重试。');
      }
      const explicitHeader = typeof flags['use-test-token'] === 'string' && flags['use-test-token'].trim()
        ? flags['use-test-token'].trim()
        : (typeof flags['token-header'] === 'string' ? flags['token-header'].trim() : 'Access-Token');
      const prefix = typeof flags['token-prefix'] === 'string' ? flags['token-prefix'] : '';
      headers[explicitHeader] = `${prefix}${record.token}`;
    }
    let body;
    if (typeof flags.body === 'string') {
      body = flags.body;
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
    }
    const timeoutMs = Number(flags.timeout) || 15000;
    const startedAt = Date.now();
    const response = await fetchImpl(parsedUrl.href, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const durationMs = Date.now() - startedAt;
    const rawText = await response.text();
    let jsonBody = null;
    try { jsonBody = JSON.parse(rawText); } catch { /* Non-JSON response preserved as truncated text preview. */ }

    const expectedStatus = flags['expect-status'] !== undefined ? Number(flags['expect-status']) : 200;
    const assertions = [
      {
        kind: 'http_status',
        expected: expectedStatus,
        actual: response.status,
        passed: response.status === expectedStatus,
      },
    ];
    for (const expr of asArray(flags['expect-json'])) {
      const eq = String(expr).indexOf('=');
      if (eq <= 0) throw new Error(`非法 JSON 断言（应为 path=value）：${expr}`);
      const fieldPath = expr.slice(0, eq).trim();
      const expected = parseExpectLiteral(expr.slice(eq + 1).trim());
      const actual = jsonBody !== null ? readPath(jsonBody, fieldPath) : undefined;
      assertions.push({
        kind: 'json_path',
        path: fieldPath,
        expected,
        actual: actual === undefined ? null : actual,
        passed: actual === expected,
      });
    }
    const redactedHeaders = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? '<REDACTED>' : v]),
    );
    const passed = assertions.every((a) => a.passed);
    return {
      ok: passed,
      result: {
        verifiedAt: new Date().toISOString(),
        request: { method, url: parsedUrl.href, headers: redactedHeaders, hasBody: body !== undefined },
        response: {
          status: response.status,
          durationMs,
          json: jsonBody,
          textPreview: jsonBody === null ? rawText.slice(0, 800) : undefined,
        },
        assertions,
        passed,
      },
    };
  }

  if (command === 'test-token') {
    const sub = (positionals[0] || 'status').toLowerCase();
    if (sub === 'status') {
      return { ok: true, result: readTestTokenSummary(testTokenPath) };
    }
    if (sub === 'get') {
      const record = readTestTokenRecord(testTokenPath);
      if (!record?.token) {
        throw new Error('工作台尚未保存测试环境 Token，请先在迭代工作台顶部「测试 Token」输入框填入今日 Token。');
      }
      const summary = readTestTokenSummary(testTokenPath);
      return {
        ok: true,
        result: {
          ...summary,
          token: record.token,
        },
      };
    }
    if (sub === 'set') {
      const rawToken = typeof flags.token === 'string' ? flags.token : positionals[1];
      if (!rawToken || !String(rawToken).trim()) {
        throw new Error('用法：wb test-token set <token>');
      }
      return { ok: true, result: writeTestToken(testTokenPath, rawToken) };
    }
    if (sub === 'clear') {
      return { ok: true, result: clearTestToken(testTokenPath) };
    }
    throw new Error(`不支持的 test-token 子命令：${sub}（支持 status | get | set | clear）`);
  }

  if (command === 'complete') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb complete <id> [--reason "..."] [--note "..."]');
    const store = new Store(dbPath);
    try {
      const updated = completeRequirementManually(store, id, {
        reason: typeof flags.reason === 'string' ? flags.reason : '已上线收尾',
        note: typeof flags.note === 'string' ? flags.note : '',
      });
      return { ok: true, result: formatRequirementStatus(updated, store.getClient()) };
    } finally { store.close(); }
  }

  if (command === 'reopen') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb reopen <id>');
    const store = new Store(dbPath);
    try {
      const updated = reopenRequirementManually(store, id);
      return { ok: true, result: formatRequirementStatus(updated, store.getClient()) };
    } finally { store.close(); }
  }

  if (command === 'release-meta') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb release-meta <id> [--sql done|na|pending] [--config ...] [--order ...] [--rollback ...] [--skip-prep] [--prod-version ...] [--needs-verify true|false] [--remind-at ...] [--verify-done ...] [--verify-exempt]');
    const patch = {};
    if (typeof flags.sql === 'string') patch.sqlCheck = flags.sql;
    if (typeof flags['sql-note'] === 'string') patch.sqlNote = flags['sql-note'];
    if (typeof flags.config === 'string') patch.configCheck = flags.config;
    if (typeof flags['config-note'] === 'string') patch.configNote = flags['config-note'];
    if (typeof flags.order === 'string') patch.orderCheck = flags.order;
    if (typeof flags['order-note'] === 'string') patch.orderNote = flags['order-note'];
    if (typeof flags.rollback === 'string') patch.rollbackCheck = flags.rollback;
    if (typeof flags['rollback-note'] === 'string') patch.rollbackNote = flags['rollback-note'];
    if (flags['skip-prep'] === true) patch.skipReleasePrep = true;
    if (typeof flags['prod-version'] === 'string') patch.prodVersion = flags['prod-version'];
    if (typeof flags['prod-released-at'] === 'string') patch.prodReleasedAt = flags['prod-released-at'];
    if (typeof flags['gray-released-at'] === 'string') patch.grayReleasedAt = flags['gray-released-at'];
    if (typeof flags['release-ticket'] === 'string') patch.releaseTicket = flags['release-ticket'];
    else if (typeof flags.ticket === 'string') patch.releaseTicket = flags.ticket;
    if (flags['needs-verify'] === 'true' || flags['needs-verify'] === true) patch.needsProdVerify = true;
    if (flags['needs-verify'] === 'false') patch.needsProdVerify = false;
    if (typeof flags['remind-at'] === 'string') patch.prodVerifyRemindAt = flags['remind-at'];
    if (typeof flags['verify-note'] === 'string') patch.prodVerifyNote = flags['verify-note'];
    if (typeof flags['verify-evidence'] === 'string') patch.prodVerifyEvidence = flags['verify-evidence'];
    if (typeof flags['verify-done'] === 'string') {
      patch.markProdVerifyDone = true;
      patch.prodVerifyEvidence = flags['verify-done'];
    } else if (flags['verify-done'] === true) {
      patch.markProdVerifyDone = true;
    }
    if (flags['verify-exempt'] === true) patch.markProdVerifyExempt = true;
    const store = new Store(dbPath);
    try {
      const updated = updateReleaseMeta(store, id, patch);
      return { ok: true, result: { id: updated.id, releaseMeta: updated.releaseMeta, progress: updated.progress, category: updated.category } };
    } finally { store.close(); }
  }

  if (command === 'release-summary') {
    const version = positionals[0] || (typeof flags.version === 'string' ? flags.version : 'all');
    const store = new Store(dbPath);
    try {
      const items = store.list();
      const releaseDoc = getReleaseDoc(store, version);
      const releaseMonitor = getReleaseMonitor(store, version);
      return { ok: true, result: buildReleaseSummary(items, null, { version, releaseDoc, releaseMonitor }) };
    } finally { store.close(); }
  }

  if (command === 'monitor-status') {
    const version = positionals[0] || (typeof flags.version === 'string' ? flags.version : 'all');
    const store = new Store(dbPath);
    try {
      return { ok: true, result: getReleaseMonitor(store, version) };
    } finally { store.close(); }
  }

  if (command === 'monitor-setup') {
    const version = positionals[0] || (typeof flags.version === 'string' ? flags.version : 'all');
    const store = new Store(dbPath);
    try {
      const includeDataVerify = flags['no-data-verify'] === true
        ? false
        : (flags['data-verify'] === true ? true : null);
      const activateNow = flags['activate-now'] === true
        ? true
        : (flags.standby === true ? false : null);
      const result = await releaseMonitorSetupFn(store, {
        version,
        botId: typeof flags.bot === 'string' ? flags.bot : null,
        chatId: typeof flags['chat-id'] === 'string' ? flags['chat-id'] : null,
        includeDataVerify,
        intervalMinutes: flags.interval !== undefined ? Number(flags.interval) : undefined,
        recreateChat: flags['recreate-chat'] === true,
        activateNow,
        dryRun: flags['dry-run'] === true,
        baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : null,
        fetchImpl,
      });
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'monitor-toggle') {
    const version = positionals[0] || (typeof flags.version === 'string' ? flags.version : 'all');
    const stage = typeof flags.stage === 'string' ? flags.stage : null;
    const enabled = stage
      ? (stage === 'gray' || stage === 'full')
      : (flags.enabled === true || flags.enabled === 'true' || flags.resume === true);
    const store = new Store(dbPath);
    try {
      const result = await releaseMonitorToggleFn(store, {
        version,
        enabled,
        stage,
        baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : null,
        fetchImpl,
      });
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'analyze-release') {
    const [id] = positionals;
    const version = typeof flags.version === 'string' ? flags.version : 'all';
    const apply = flags.apply === true || flags['dry-run'] !== true;
    const overwrite = flags.overwrite === true;
    const store = new Store(dbPath);
    try {
      const result = await analyzeAndApplyReleasePrep(store, {
        id: id || null,
        version,
        apply,
        overwrite,
      });
      if (!id && flags['sync-doc'] === true) {
        const synced = await syncIterationReleaseDoc(store, { version });
        result.releaseDoc = synced.doc;
        result.releaseDocAction = synced.action;
      }
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'schedule') {
    const [version] = positionals;
    const store = new Store(dbPath);
    try {
      if (!version) return { ok: true, result: listIterationSchedules(store) };
      if (typeof flags.start === 'string' && typeof flags.end === 'string') {
        const record = saveIterationSchedule(store, {
          version,
          startDate: flags.start,
          endDate: flags.end,
          excludedDates: typeof flags.exclude === 'string' ? flags.exclude : [],
          totalDays: flags.days !== undefined ? Number(flags.days) : null,
          totalHours: flags.hours !== undefined ? Number(flags.hours) : null,
          tailDays: flags.tail !== undefined ? Number(flags.tail) : 3,
        });
        return { ok: true, result: record };
      }
      const existing = getIterationSchedule(store, version);
      if (!existing) throw new Error(`SOM-${version} 尚未创建排期，请传 --start YYYY-MM-DD --end YYYY-MM-DD [--hours 90]`);
      return { ok: true, result: existing };
    } finally { store.close(); }
  }

  if (command === 'schedule-bind') {
    const [version, threadId] = positionals;
    if (!version || (!threadId && flags.clear !== true)) {
      throw new Error('用法：wb schedule-bind <version> <threadId|--clear> [--client antigravity|codex|qoder]');
    }
    const store = new Store(dbPath);
    try {
      const record = bindIterationScheduleThread(store, version, flags.clear === true ? null : threadId, {
        client: typeof flags.client === 'string' ? flags.client : null,
        title: typeof flags.title === 'string' ? flags.title : null,
      });
      return { ok: true, result: record };
    } finally { store.close(); }
  }

  if (command === 'schedule-status') {
    const [version] = positionals;
    if (!version) throw new Error('用法：wb schedule-status <version> --status planned|running|done [--note "..."]');
    const store = new Store(dbPath);
    try {
      const record = updateIterationScheduleStatus(store, version, {
        status: typeof flags.status === 'string' ? flags.status : 'done',
        note: typeof flags.note === 'string' ? flags.note : '',
      });
      return { ok: true, result: record };
    } finally { store.close(); }
  }

  if (command === 'cleanup-scan') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb cleanup-scan <id>');
    const store = new Store(dbPath);
    try {
      const item = store.list().find((entry) => entry.id === id);
      if (!item) throw new Error(`未找到需求 ${id}`);
      return { ok: true, result: await scanCleanupCandidates(item) };
    } finally { store.close(); }
  }

  if (command === 'review-status') {
    return { ok: true, result: probeOcrRuntime() };
  }

  if (command === 'self-update') {
    const result = flags.check === true
      ? await updateCheckFn({ rootDir, fetchRemote: flags['no-fetch'] !== true })
      : await updateStartFn({ rootDir, force: flags.force === true });
    return { ok: true, result };
  }

  if (command === 'review') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb review <requirementId> [--from <ref>] [--to <ref>] [--workspace] [--background "..."] [--rule <path>] [--run]');
    const store = new Store(dbPath);
    try {
      const item = store.list().find((entry) => entry.id === id);
      if (!item) throw new Error(`未找到需求：${id}`);
      const opts = {
        rootDir,
        from: typeof flags.from === 'string' ? flags.from : null,
        to: typeof flags.to === 'string' ? flags.to : 'HEAD',
        workspaceOnly: flags.workspace === true,
        background: typeof flags.background === 'string' ? flags.background : '',
        rulePath: typeof flags.rule === 'string' ? flags.rule : null,
        preflightFn,
      };
      const result = flags.run === true
        ? await reviewRunFn(item, opts)
        : await reviewPrepareFn(item, opts);
      try {
        store.upsertDagNode(id, 'n6_code_review', {
          status: flags.run === true && result?.exitCode === 0 ? 'done' : 'running',
          evidence: flags.run === true ? '已完成 Qoder OCR 确定性审查' : '已生成 OCR 确定性审查包',
        });
      } catch { /* ignore */ }
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'qingzhou-refresh') {
    const targetVersions = typeof flags.versions === 'string' && flags.versions.trim()
      ? flags.versions.split(/[,\s]+/).map((v) => v.trim()).filter(Boolean)
      : null;
    const store = new Store(dbPath);
    const client = efficiencyClientFactory();
    const reader = new EfficiencyRequirementReader({
      client,
      cachePath: join(rootDir, '.local', 'efficiency-iteration-map.json'),
      targetVersions,
    });
    try {
      const refresher = new RequirementRefresh(store, reader);
      await refresher.run();
      if (refresher.state.status === 'failed') {
        throw new Error(refresher.state.message || '轻舟 MCP 刷新需求失败');
      }
      return { ok: true, result: refresher.state };
    } finally {
      await client.close?.().catch(() => {});
      store.close();
    }
  }

  if (command === 'import-feishu') {
    const [target] = positionals;
    if (!target) throw new Error('用法：wb import-feishu <需求ID或飞书链接> [--version <YYYYMMDD>] [--type story|issue]');
    const store = new Store(dbPath);
    const client = efficiencyClientFactory();
    try {
      const result = await importFeishuWorkItemViaMcp(client, {
        workItemId: target,
        workItemType: typeof flags.type === 'string' ? flags.type : 'story',
        store,
        cachePath: join(rootDir, '.local/efficiency-iteration-map.json'),
        versionOverride: typeof flags.version === 'string' ? flags.version : null,
        apply: true,
      });
      return { ok: true, result };
    } finally {
      store.close();
      await client.close?.().catch?.(() => {});
    }
  }

  if (command === 'qingzhou-sync') {
    const [requirementId] = positionals;
    if (!requirementId) {
      throw new Error('用法：wb qingzhou-sync <requirementId> [--apply]');
    }
    const apply = flags.apply === true;
    const store = apply ? new Store(dbPath) : null;
    const client = efficiencyClientFactory();
    try {
      const result = await syncQingzhouContext(client, { requirementId, store, apply });
      return { ok: true, result };
    } finally {
      await client.close?.().catch(() => {});
      store?.close();
    }
  }

  if (command === 'qingzhou-add-task') {
    const [requirementId] = positionals;
    if (!requirementId || typeof flags.service !== 'string' || !flags.service.trim()) {
      throw new Error('用法：wb qingzhou-add-task <requirementId> --service <微服务名或微服务（namespace）> [--namespace <ns>] [--owner-side BACKEND] [--dry-run] [--via mcp|chrome]');
    }
    const viaFlag = typeof flags.via === 'string' ? flags.via.trim().toLowerCase() : null;
    const shouldUseMcp = viaFlag === 'mcp'
      ? true
      : (viaFlag === 'chrome'
        ? false
        : (useEfficiencyMcp !== undefined
          ? Boolean(useEfficiencyMcp)
          : (qingzhouAddTaskFn === ensureQingzhouBackendTask && hasEfficiencyPat())));
    if (shouldUseMcp) {
      const client = efficiencyClientFactory();
      try {
        const result = await addQingzhouCodeTaskViaMcp(client, {
          requirementId,
          service: flags.service,
          namespace: typeof flags.namespace === 'string' ? flags.namespace : null,
          ownerSide: typeof flags['owner-side'] === 'string' ? flags['owner-side'].toUpperCase() : 'BACKEND',
          dryRun: flags['dry-run'] === true,
        });
        return { ok: true, result };
      } finally {
        await client.close?.().catch(() => {});
      }
    }
    const result = await qingzhouAddTaskFn({
      requirementId,
      module: typeof flags.module === 'string' ? flags.module : undefined,
      service: flags.service,
      namespace: typeof flags.namespace === 'string' ? flags.namespace : undefined,
      dryRun: flags['dry-run'] === true,
      tabKey: typeof flags['tab-key'] === 'string' ? flags['tab-key'] : undefined,
    });
    return { ok: true, result };
  }

  if (command === 'qingzhou-branch') {
    const [requirementId] = positionals;
    if (!requirementId || typeof flags.service !== 'string' || !flags.service.trim()) {
      throw new Error('用法：wb qingzhou-branch <requirementId> --service <微服务名> [--namespace <ns>] [--owner-side BACKEND|PC|APP] [--auto-add-task] [--name <分支名>] [--existing <已有分支>] [--base <基线>] [--iteration <YYYYMMDD|YYYY-MM-DD>] [--allow-date-mismatch] [--no-bind] [--dry-run]');
    }
    let iterationDate = typeof flags.iteration === 'string' ? flags.iteration : null;
    let planVersion = null;
    const store = new Store(dbPath);
    try {
      const existing = store.get(requirementId);
      if (existing?.version) {
        planVersion = existing.version;
        if (!iterationDate && flags['no-bind'] !== true) iterationDate = existing.version;
      }
    } finally { store.close(); }
    const client = efficiencyClientFactory();
    try {
      const result = await prepareQingzhouBranchViaMcp(client, {
        requirementId,
        service: flags.service,
        namespace: typeof flags.namespace === 'string' ? flags.namespace : null,
        ownerSide: typeof flags['owner-side'] === 'string' ? flags['owner-side'].toUpperCase() : 'BACKEND',
        branchType: typeof flags.type === 'string' ? flags.type : 'requirement',
        branchName: typeof flags.name === 'string' ? flags.name : null,
        existingBranch: typeof flags.existing === 'string' ? flags.existing : null,
        baseBranch: typeof flags.base === 'string' ? flags.base : null,
        iterationDate,
        planVersion,
        allowDateMismatch: flags['allow-date-mismatch'] === true,
        autoAddTask: flags['auto-add-task'] === true,
        bindIteration: flags['no-bind'] !== true,
        dryRun: flags['dry-run'] === true,
      });
      if (flags['dry-run'] !== true && result?.branchName) {
        const markStore = new Store(dbPath);
        try {
          if (markStore.get(requirementId)) {
            markStore.upsertDagNode(requirementId, 'n4b_branch_wt', {
              status: 'done',
              evidence: `轻舟分支 ${result.branchName} 已就绪（${result.service}）`,
            });
          }
        } finally { markStore.close(); }
      }
      return { ok: true, result };
    } finally {
      await client.close?.().catch(() => {});
    }
  }

  if (command === 'qingzhou-deploy') {
    const [requirementId] = positionals;
    if (!requirementId || typeof flags.service !== 'string' || !flags.service.trim()) {
      throw new Error('用法：wb qingzhou-deploy <requirementId> --service <微服务名> [--iteration-branch-id <id>] [--service-id <id>] [--message "..."] [--skip-merge] [--skip-dev] [--wait] [--wait-timeout 420] [--wait-interval 15] [--no-auto-skip-dev] [--no-resume] [--start] [--dry-run] [--i-am-interactive]');
    }
    const profile = getProfile(rootDir);
    let boundSid = typeof flags.session === 'string' ? flags.session : '';
    if (!boundSid) {
      const sCheck = new Store(dbPath);
      try { boundSid = sCheck.get(requirementId)?.threadId || ''; } finally { sCheck.close(); }
    }
    assertWritableSession({
      sessionId: boundSid,
      action: `轻舟发测 (${flags.service})`,
      workspaceRoot: profile.workspaceRoot || '',
      interactive: flags['i-am-interactive'] === true,
      dryRun: flags['dry-run'] === true,
    });
    const client = efficiencyClientFactory();
    try {
      const result = await deployQingzhouTestViaMcp(client, {
        requirementId,
        service: flags.service,
        iterationBranchId: typeof flags['iteration-branch-id'] === 'string' ? flags['iteration-branch-id'] : null,
        serviceId: typeof flags['service-id'] === 'string' ? flags['service-id'] : null,
        mergeMessage: typeof flags.message === 'string' ? flags.message : null,
        skipMerge: flags['skip-merge'] === true,
        skipDev: flags['skip-dev'] === true,
        skipDevOnFailure: flags['no-auto-skip-dev'] !== true,
        resumeTest: flags['no-resume'] !== true,
        startIfManual: flags.start === true,
        dryRun: flags['dry-run'] === true,
        wait: flags.wait === true,
        waitTimeoutSec: flags['wait-timeout'] ? Number(flags['wait-timeout']) : 420,
        waitIntervalSec: flags['wait-interval'] ? Number(flags['wait-interval']) : 15,
      });
      if (flags['dry-run'] !== true) {
        const markStore = new Store(dbPath);
        try {
          if (markStore.get(requirementId)) {
            const isFe = /web|admin|pc|app|rn|mini/i.test(String(result?.service || flags.service || ''));
            const skippedDev = result?.steps?.pipeline?.action === 'triggered_test_skip_dev';
            markStore.upsertDagNode(requirementId, isFe ? 'n7b_deploy_fe' : 'n7a_deploy_be', {
              status: 'done',
              evidence: skippedDev
                ? `已跳过 dev 通过轻舟 MCP 直发 ${result?.service || flags.service} 到 test（${result?.iterationBranchName || ''}）`
                : `已通过轻舟 MCP 推进 ${result?.service || flags.service} 到 test（${result?.iterationBranchName || ''}）`,
            });
          }
        } finally { markStore.close(); }
      }
      return { ok: true, result };
    } finally {
      await client.close?.().catch(() => {});
    }
  }

  if (command === 'qingzhou-deploy-status') {
    const [requirementId] = positionals;
    if (!requirementId) {
      throw new Error('用法：wb qingzhou-deploy-status <requirementId> [--service <微服务名>] [--env test|dev] [--lanes] [--wait] [--wait-timeout 420] [--wait-interval 15]');
    }
    const client = efficiencyClientFactory();
    try {
      const env = typeof flags.env === 'string' ? flags.env : 'test';
      const result = await queryQingzhouDeployStatusViaMcp(client, {
        requirementId,
        service: typeof flags.service === 'string' ? flags.service : null,
        environment: env,
        includeDiagnose: flags['no-diagnose'] !== true,
        includeLanes: flags.lanes === true,
      });
      if (flags.wait === true && Array.isArray(result.services) && result.services.length) {
        const waits = [];
        for (const svc of result.services) {
          if (!svc.iterationBranchId) continue;
          waits.push(await waitQingzhouWorkflowViaMcp(client, {
            branchId: svc.iterationBranchId,
            environment: env,
            timeoutSec: flags['wait-timeout'] ? Number(flags['wait-timeout']) : 420,
            intervalSec: flags['wait-interval'] ? Number(flags['wait-interval']) : 15,
          }));
        }
        result.waitResults = waits;
      }
      return { ok: true, result };
    } finally {
      await client.close?.().catch(() => {});
    }
  }

  if (command === 'copy-image') {
    const dirArg = typeof flags.dir === 'string' && flags.dir.trim() ? flags.dir.trim() : '';
    let resolvedInputs = positionals.filter(Boolean);
    if (dirArg || (resolvedInputs.length === 1 && (await stat(resolvedInputs[0]).catch(() => null))?.isDirectory())) {
      const targetDir = dirArg || resolvedInputs[0];
      const entries = (await readdir(targetDir))
        .filter((f) => /\.(png|jpe?g|webp)$/i.test(f) && !f.startsWith('clipboard-merged-'))
        .sort();
      if (!entries.length) throw new Error(`目录中未找到可粘贴图片：${targetDir}`);
      resolvedInputs = entries.map((f) => join(targetDir, f));
    }
    if (flags.merge === true || resolvedInputs.length > 1) {
      if (resolvedInputs.length === 0) throw new Error('用法：wb copy-image --merge <图1> <图2>（或 --dir <auto-smoke截图目录>）');
      if (resolvedInputs.length === 1) {
        const copied = copyImageToClipboard(resolvedInputs[0]);
        return { ok: true, result: { sourceCount: 1, copied } };
      }
      const outPath = typeof flags.out === 'string' && flags.out.trim()
        ? flags.out.trim()
        : join(rootDir, '.local', `clipboard-merged-${Date.now()}.png`);
      const merged = mergeImagesVertically(resolvedInputs, outPath);
      const copied = copyImageToClipboard(merged.outputPath);
      return { ok: true, result: { sourceCount: resolvedInputs.length, merged, copied } };
    }
    const imagePath = resolvedInputs[0] || (typeof flags.file === 'string' ? flags.file : '');
    if (!imagePath) throw new Error('用法：wb copy-image <图片路径|目录>（或 --merge <图1> <图2> / --dir <截图目录>）');
    const copied = copyImageToClipboard(imagePath);
    return { ok: true, result: copied };
  }

  if (command === 'sync-meegle') {
    const ids = [...positionals, ...asArray(flags.id)];
    const store = new Store(dbPath);
    try {
      const result = await syncMeegleToStore(store, {
        ids,
        projectKey: typeof flags.project === 'string' ? flags.project : 'xlb',
        version: typeof flags.version === 'string' ? flags.version : '',
        department: typeof flags.department === 'string' ? flags.department : undefined,
        owner: typeof flags.owner === 'string' ? flags.owner : undefined,
      });
      return { ok: result.errors.length === 0 || result.count > 0, result };
    } finally { store.close(); }
  }

  if (command === 'register-worktree') {
    const [id] = positionals;
    const repo = typeof flags.repo === 'string' ? flags.repo.trim() : '';
    const wtPath = typeof flags.path === 'string' ? flags.path.trim() : '';
    const branch = typeof flags.branch === 'string' ? flags.branch.trim() : '';
    if (!id || !repo || !wtPath) {
      throw new Error('用法：wb register-worktree <requirementId> --repo <子仓名> --path <worktree路径> [--branch <分支名>]');
    }
    const store = new Store(dbPath);
    try {
      const existing = store.get(id);
      if (!existing) {
        return { ok: true, result: { skipped: true, reason: `工作台尚未同步需求 ${id}，已保留 .iteration-worktrees/${id} 软链供后续自动发现` } };
      }
      const nextRepos = [...(existing.repos || [])].filter((r) => {
        const name = typeof r === 'string' ? r : (r?.name || r?.repo || '');
        return name !== repo;
      });
      nextRepos.push({ name: repo, path: wtPath, worktree: wtPath, ...(branch ? { branch } : {}) });
      const nextBranches = [...(existing.branches || [])].filter((b) => {
        if (typeof b === 'string') return b !== branch;
        return b?.repo !== repo;
      });
      if (branch) {
        nextBranches.push({ repo, name: branch, worktree: wtPath, base: 'prod' });
      }
      store.import([{ ...existing, repos: nextRepos, branches: nextBranches }]);
      try {
        store.upsertDagNode(id, 'n4b_branch_wt', {
          status: 'done',
          evidence: `已登记隔离工作树 ${repo}${branch ? ` (${branch})` : ''}`,
        });
      } catch { /* ignore */ }
      return { ok: true, result: { id, repo, path: wtPath, branch: branch || null, registered: true } };
    } finally { store.close(); }
  }

  if (command === 'team-sync') {
    const store = new Store(dbPath);
    try {
      const result = await syncWorkbenchToTeamBoard(store, {
        rootDir,
        id: positionals[0] || (typeof flags.id === 'string' ? flags.id : null),
        version: typeof flags.version === 'string' ? flags.version : null,
        mode: typeof flags.mode === 'string' ? flags.mode : '全栈自闭环(Java+PC/RN)',
      });
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'surfaces') {
    const [id] = positionals;
    if (!id) {
      throw new Error('用法：wb surfaces <requirementId> [--java] [--pc] [--app] [--no-java] [--no-pc] [--no-app] [--from-file <path>] [--source prd_analysis|manual]');
    }
    const store = new Store(dbPath);
    try {
      const existing = store.get(id);
      if (!existing) throw new Error(`未找到需求：${id}`);
      let nextSurfaces = null;
      if (typeof flags['from-file'] === 'string' && flags['from-file'].trim()) {
        const text = await readFile(flags['from-file'].trim(), 'utf8');
        nextSurfaces = inferSurfacesFromAnalysisText(text, existing.title || '');
      }
      const explicitAny = flags.java !== undefined || flags['no-java'] !== undefined
        || flags.pc !== undefined || flags['no-pc'] !== undefined
        || flags.app !== undefined || flags['no-app'] !== undefined
        || flags.rn !== undefined || flags['no-rn'] !== undefined;
      if (explicitAny) {
        const cur = nextSurfaces || existing.detectedSurfaces || { java: false, pc: false, app: false, rn: false };
        const java = flags['no-java'] === true ? false : (flags.java === true ? true : Boolean(cur.java));
        const pc = flags['no-pc'] === true ? false : (flags.pc === true ? true : Boolean(cur.pc));
        const app = (flags['no-app'] === true || flags['no-rn'] === true)
          ? false
          : ((flags.app === true || flags.rn === true) ? true : Boolean(cur.app ?? cur.rn));
        nextSurfaces = {
          java,
          pc,
          rn: app,
          app,
          source: typeof flags.source === 'string' ? flags.source : 'prd_analysis',
        };
      }
      if (!nextSurfaces) {
        nextSurfaces = inferSurfacesFromAnalysisText(existing.title || '', existing.title || '');
      }
      const deliveryMode = nextSurfaces.java && (nextSurfaces.pc || nextSurfaces.app)
        ? 'fullstack'
        : (nextSurfaces.java ? 'backend' : 'frontend');
      const repoArgs = asArray(flags.repo).map((r) => String(r).trim()).filter(Boolean);
      const nextRepos = [...(Array.isArray(existing.repos) ? existing.repos : [])];
      const existingRepoNames = new Set(nextRepos.map((r) => (typeof r === 'string' ? r : (r?.name || r?.repo || ''))));
      for (const r of repoArgs) {
        if (!existingRepoNames.has(r)) {
          existingRepoNames.add(r);
          nextRepos.push(r);
        }
      }
      const nextItem = { ...existing, detectedSurfaces: nextSurfaces, deliveryMode, repos: nextRepos };
      store.import([nextItem]);

      // 需求分析完若已绑定 Qoder 桌面端会话，且 Qoder 侧栏存在对应后端工作区，自动移入（无对应工作区则不动）
      let qoderMove = null;
      const desktopSid = nextItem.qoderDesktopSessionId || (nextItem.threadClient === 'qoder' ? nextItem.threadId : '');
      if (desktopSid && isQoderDesktopSession(desktopSid) && flags['no-move'] !== true) {
        const matchedWs = resolveBackendWorkspaceForItem(nextItem, { explicitRepo: repoArgs[0] || '' });
        if (matchedWs) {
          qoderMove = await moveQoderDesktopSessionToWorkspace(rootDir, {
            sessionId: desktopSid,
            title: nextItem.threadTitle || nextItem.title,
            workspaceName: matchedWs.name,
          }).catch((err) => ({ ok: false, moved: false, error: err.message }));
        } else {
          qoderMove = { ok: true, moved: false, skipped: true, reason: 'Qoder 侧栏无对应后端工作区，保持原位置' };
        }
      }
      return { ok: true, result: { id, detectedSurfaces: nextSurfaces, deliveryMode, repos: nextRepos, qoderMove } };
    } finally { store.close(); }
  }

  if (command === 'qoder-move') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb qoder-move <requirementId> [--workspace <后端仓名>]');
    const store = new Store(dbPath);
    try {
      const existing = store.get(id);
      if (!existing) throw new Error(`未找到需求：${id}`);
      const desktopSid = existing.qoderDesktopSessionId || (existing.threadClient === 'qoder' ? existing.threadId : '');
      if (!desktopSid || !isQoderDesktopSession(desktopSid)) {
        return { ok: true, result: { id, moved: false, skipped: true, reason: '该需求尚未绑定 Qoder 桌面端会话' } };
      }
      const explicit = typeof flags.workspace === 'string' ? flags.workspace.trim() : (typeof flags.repo === 'string' ? flags.repo.trim() : '');
      const matchedWs = resolveBackendWorkspaceForItem(existing, { explicitRepo: explicit });
      if (!matchedWs) {
        return { ok: true, result: { id, moved: false, skipped: true, reason: `未在 Qoder 侧栏找到匹配的后端工作区${explicit ? `（${explicit}）` : ''}，无需移动` } };
      }
      const moveRes = await moveQoderDesktopSessionToWorkspace(rootDir, {
        sessionId: desktopSid,
        title: existing.threadTitle || existing.title,
        workspaceName: matchedWs.name,
      });
      return { ok: true, result: { id, workspace: matchedWs.name, ...moveRes } };
    } finally { store.close(); }
  }

  if (command === 'prd-pass') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb prd-pass <requirementId> [--prd <url>] [--note "..."]');
    const store = new Store(dbPath);
    try {
      const prdReview = markPrdReviewPassed(store, id, {
        prdUrl: typeof flags.prd === 'string' ? flags.prd : undefined,
        note: typeof flags.note === 'string' ? flags.note : undefined,
      });
      return { ok: true, result: prdReview };
    } finally { store.close(); }
  }

  if (command === 'dag') {
    const [id, rawNodeKey] = positionals;
    if (!id) throw new Error('用法：wb dag <requirementId> [nodeKey --status <pending|running|waiting_human|done|skipped|failed> --evidence "..."]');
    const store = new Store(dbPath);
    try {
      const item = store.get(id);
      if (!item) throw new Error(`未找到需求：${id}`);
      if (rawNodeKey) {
        const nodeKey = resolveNodeKey(rawNodeKey);
        if (!DAG_NODE_MAP[nodeKey]) throw new Error(`未知 DAG 节点：${rawNodeKey}`);
        const status = typeof flags.status === 'string' ? flags.status : 'done';
        if (!VALID_NODE_STATUSES.has(status)) throw new Error(`不支持的节点状态：${status}`);
        const forceHuman = flags['force-human'] === true;
        const bypassGate = flags['force'] === true || forceHuman;
        // 依赖校验：标 running/done 前前置节点必须 done/skipped（防跳过三文档 / 分支直接编码）
        if (['running', 'done'].includes(status) && !bypassGate) {
          const node = DAG_NODE_MAP[nodeKey];
          const saved = store.getDagNodes(id) || {};
          const byKey = Array.isArray(saved) ? Object.fromEntries(saved.map((n) => [n.nodeKey || n.key, n])) : saved;
          const item = store.get(id);
          const surfaces = item?.detectedSurfaces || item?.surfaces || {};
          const hasPc = surfaces.pc !== false && String(item?.deliveryMode || '') !== 'backend';
          const hasApp = Boolean(surfaces.app ?? surfaces.rn);
          const NOT_APPLICABLE_BY_SURFACE = { n5b_dev_pc: !hasPc, n7b_deploy_fe: !hasPc && !hasApp, n5c_dev_app: !hasApp };
          const notApplicable = (k) => Boolean(NOT_APPLICABLE_BY_SURFACE[k]);
          const unmet = (node.dependsOn || []).filter((dep) => {
            if (notApplicable(dep)) return false;
            const st = byKey[dep]?.status;
            return !['done', 'skipped'].includes(st);
          });
          if (unmet.length) {
            throw new Error(`节点 ${nodeKey} 的前置未完成：${unmet.join(', ')}（当前 ${unmet.map((d) => `${d}=${byKey[d]?.status || 'pending'}`).join(' / ')}）。Fast 轨只省方案细节，11 步主干任何档位都不跳步；确需人工放行加 --force-human --reason "..."。`);
          }
        }
        // 节点级证据门槛：n6 done 必须跑过 preflight self-test（自测留痕不被跳）
        if (status === 'done' && nodeKey === 'n6_code_review' && !bypassGate) {
          const ev = String(flags.evidence || '');
          if (!/preflight/i.test(ev)) {
            throw new Error('节点 n6_code_review 标 done 的 --evidence 必须包含 preflight（即已执行 node scripts/xlb-gate.mjs preflight <04-verify-report.md> --stage self-test 并通过）；未跑自测留痕不得标 done。');
          }
        }
        // 采集涉及 Worktree 的当前 HEAD SHA（SHA 证据绑定 + 变更自动标待复检）
        const profile = getProfile(rootDir);
        const effectiveWorkspaceRoot = workspaceRoot || profile.workspaceRoot || '';
        const repoShas = {};
        if (effectiveWorkspaceRoot) {
          const wtList = store.listWorktrees(id);
          for (const wt of wtList) {
            if (!wt?.path || !existsSync(wt.path)) continue;
            try {
              const sha = execFileSync('git', ['-C', wt.path, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 4000 }).trim();
              if (sha) repoShas[wt.repo || wt.path] = sha;
            } catch { /* ignore */ }
          }
        }
        const gitHeadSha = Object.keys(repoShas).length
          ? Object.entries(repoShas).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}@${v}`).join(',')
          : (typeof flags.sha === 'string' ? flags.sha.trim() : '');

        // n7c_test_debug_loop 机器证据校验：若 05-test-report.md 含非空 MOCKED_SEAMS，自动落 verifying 拒绝 done
        let finalStatus = status;
        let finalEvidence = typeof flags.evidence === 'string' ? flags.evidence : undefined;
        if (status === 'done' && nodeKey === 'n7c_test_debug_loop' && !bypassGate && effectiveWorkspaceRoot) {
          const ver = String(item.version || '').replace(/^SOM-/i, '');
          const repPath = join(effectiveWorkspaceRoot, 'iterations', ver, 'reqs', String(id), '05-test-report.md');
          if (existsSync(repPath)) {
            const repTxt = readFileSync(repPath, 'utf8');
            const mMock = repTxt.match(/^\s*(?:[-*]\s*)?`?MOCKED_SEAMS`?\s*[:：]\s*(.+)$/im);
            if (mMock && !/^(无|none|null|n\/a|\[\]|\{\}|-|—|暂无|0)$/i.test(mMock[1].replace(/[`'"]/g, '').trim())) {
              finalStatus = 'verifying';
              finalEvidence = `待核验：05-test-report.md 存在未清零 MOCKED_SEAMS (${mMock[1].trim().slice(0, 60)})，清零后方可标 done`;
            }
          }
        }
        if (forceHuman && typeof flags.reason === 'string' && flags.reason.trim()) {
          finalEvidence = `[人工放行：${flags.reason.trim()}] ${finalEvidence || ''}`.trim();
        }
        const prevSaved = store.getDagNodes(id) || {};
        store.upsertDagNode(id, nodeKey, {
          status: finalStatus,
          evidence: finalEvidence,
          artifactPath: typeof flags.artifact === 'string' ? flags.artifact : undefined,
          gateReceipt: (gitHeadSha || forceHuman) ? {
            gitHeadSha: gitHeadSha || null,
            repoShas,
            forceHuman,
            forceReason: typeof flags.reason === 'string' ? flags.reason : null,
            verifiedAt: new Date().toISOString(),
          } : undefined,
        });
        // SHA 变动自动回退复检：若编码节点 (n5*) 新 SHA 与 n6/n7c 已绑 SHA 不同，自动将 n6/n7c 置回 pending
        if (['n5a_dev_java', 'n5b_dev_pc', 'n5c_dev_app'].includes(nodeKey) && gitHeadSha) {
          for (const checkKey of ['n6_code_review', 'n7c_test_debug_loop']) {
            const prevNode = prevSaved[checkKey];
            const prevSha = prevNode?.gateReceipt?.gitHeadSha;
            if (prevNode?.status === 'done' && prevSha && prevSha !== gitHeadSha) {
              store.upsertDagNode(id, checkKey, {
                status: 'pending',
                evidence: `代码已变更待复检（SHA ${prevSha} → ${gitHeadSha}）`,
              });
            }
          }
        }
        if (item.threadId) {
          writeXlbSessionContext({
            sessionId: item.threadId,
            reqId: id,
            version: item.version || '',
            nodeKey,
            repos: Array.isArray(item.repos) ? item.repos : [],
            workspaceRoot: profile.workspaceRoot || '',
          });
        }
      }
      if (typeof flags.track === 'string' && ['fast', 'sdd'].includes(flags.track)) {
        store.setRequirementMeta(id, { track: flags.track });
      }
      if (typeof flags.mode === 'string' && ['fullstack', 'backend', 'frontend'].includes(flags.mode)) {
        store.setRequirementMeta(id, { deliveryMode: flags.mode });
      }
      const updated = store.get(id);
      return { ok: true, result: buildDefaultDagState(updated, store.getDagNodes(id)) };
    } finally { store.close(); }
  }

  if (command === 'prd-sync') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb prd-sync <requirementId> [--prd <url>]');
    const store = new Store(dbPath);
    try {
      const prdReview = await syncPrdComments(store, id, { prdUrl: typeof flags.prd === 'string' ? flags.prd : undefined });
      return { ok: true, result: prdReview };
    } finally { store.close(); }
  }

  if (command === 'prd-comment') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb prd-comment <requirementId> --problem "..." [--prd <url>] [--block-id <id>] [--quote "..."] [--tag "【待确认】"] [--suggestion "..."] [--mention-pm] [--dry-run] [--i-am-interactive]');
    const store = new Store(dbPath);
    try {
      const profile = getProfile(rootDir);
      assertWritableSession({
        sessionId: (typeof flags.session === 'string' && flags.session) || store.get(id)?.threadId || '',
        action: '飞书 PRD 评论写入 (prd-comment)',
        workspaceRoot: profile.workspaceRoot || '',
        interactive: flags['i-am-interactive'] === true,
        dryRun: flags['dry-run'] === true,
      });
      const result = await addPrdPointComment(store, id, {
        prdUrl: typeof flags.prd === 'string' ? flags.prd : undefined,
        blockId: typeof flags['block-id'] === 'string' ? flags['block-id'] : '',
        quote: typeof flags.quote === 'string' ? flags.quote : '',
        tag: typeof flags.tag === 'string' ? flags.tag : '【待确认·口径】',
        problem: typeof flags.problem === 'string' ? flags.problem : '',
        suggestion: typeof flags.suggestion === 'string' ? flags.suggestion : '',
        mentionPm: flags['mention-pm'] === true,
        dryRun: flags['dry-run'] === true,
      });
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'prd-resolve') {
    const [id, commentId] = positionals;
    if (!id || !commentId) throw new Error('用法：wb prd-resolve <requirementId> <commentId> [--note "..."] [--hide-in-feishu]');
    const store = new Store(dbPath);
    try {
      const result = await confirmAndResolvePrdComment(store, id, {
        commentId,
        confirmNote: typeof flags.note === 'string' ? flags.note : '',
        hideInFeishu: flags['hide-in-feishu'] === true,
      });
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'prd-notify') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb prd-notify <requirementId> [--pm <姓名>] [--chat-id <oc_xxx>] [--message "..."] [--dry-run] [--i-am-interactive]');
    const store = new Store(dbPath);
    try {
      const profile = getProfile(rootDir);
      assertWritableSession({
        sessionId: (typeof flags.session === 'string' && flags.session) || store.get(id)?.threadId || '',
        action: '飞书拉群通知产品 (prd-notify)',
        workspaceRoot: profile.workspaceRoot || '',
        interactive: flags['i-am-interactive'] === true,
        dryRun: flags['dry-run'] === true,
      });
      const result = await notifyPmInFeishuGroup(store, id, {
        pmName: typeof flags.pm === 'string' ? flags.pm : undefined,
        chatId: typeof flags['chat-id'] === 'string' ? flags['chat-id'] : undefined,
        extraMessage: typeof flags.message === 'string' ? flags.message : '',
        dryRun: flags['dry-run'] === true,
      });
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'prd-prompt') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb prd-prompt <requirementId> [--prd <url>] [--pm <姓名>]');
    const store = new Store(dbPath);
    try {
      if (typeof flags.prd === 'string' || typeof flags.pm === 'string') {
        await savePrdReviewConfig(store, id, {
          prdUrl: typeof flags.prd === 'string' ? flags.prd : undefined,
          pmName: typeof flags.pm === 'string' ? flags.pm : undefined,
          resolvePm: false,
        });
      }
      const item = store.get(id);
      if (!item) throw new Error(`未找到需求：${id}`);
      return { ok: true, result: { prompt: buildPrdAiReviewPrompt(item) } };
    } finally { store.close(); }
  }

  if (command === 'interrogate') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb interrogate <requirementId> [--model <GLM-5.4>] [--base origin/prod] [--dry-run]');
    const store = new Store(dbPath);
    try {
      const item = store.get(id);
      if (!item) throw new Error(`未找到需求：${id}`);
      const profile = getProfile(rootDir);
      const result = await runBlindInterrogate(item, {
        workspaceRoot: profile.workspaceRoot || '',
        rootDir,
        baseRef: typeof flags.base === 'string' ? flags.base : 'origin/prod',
        model: typeof flags.model === 'string' ? flags.model : 'GLM-5.4',
        dryRun: flags['dry-run'] === true,
        worktrees: store.listWorktrees(id),
      });
      return { ok: true, result };
    } finally { store.close(); }
  }

  if (command === 'block') {
    const [id] = positionals;
    if (!id || typeof flags.seam !== 'string') {
      throw new Error('用法：wb block <requirementId> --seam "<外部接缝名>" [--owner "<责任人>"] [--need "<缺失契约/材料>"] [--node <nodeKey>]');
    }
    const store = new Store(dbPath);
    try {
      const profile = getProfile(rootDir);
      const res = upsertExternalSeam(store, id, {
        seam: flags.seam,
        owner: typeof flags.owner === 'string' ? flags.owner : '',
        need: typeof flags.need === 'string' ? flags.need : '',
        nodeKey: typeof flags.node === 'string' ? flags.node : '',
        status: 'open',
        evidence: typeof flags.evidence === 'string' ? flags.evidence : '',
        workspaceRoot: profile.workspaceRoot || '',
      });
      return { ok: true, result: res };
    } finally { store.close(); }
  }

  if (command === 'unblock') {
    const [id] = positionals;
    if (!id || typeof flags.seam !== 'string') {
      throw new Error('用法：wb unblock <requirementId> --seam "<外部接缝名>" [--status verified|provided] [--evidence "<说明>"]');
    }
    const store = new Store(dbPath);
    try {
      const profile = getProfile(rootDir);
      const res = upsertExternalSeam(store, id, {
        seam: flags.seam,
        status: typeof flags.status === 'string' ? flags.status : 'verified',
        evidence: typeof flags.evidence === 'string' ? flags.evidence : '外部接缝已闭合',
        workspaceRoot: profile.workspaceRoot || '',
      });
      return { ok: true, result: res };
    } finally { store.close(); }
  }

  if (command === 'seams') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb seams <requirementId>');
    const store = new Store(dbPath);
    try {
      const item = store.get(id);
      if (!item) throw new Error(`未找到需求：${id}`);
      const profile = getProfile(rootDir);
      const seams = readSeams(item, profile.workspaceRoot || '');
      return { ok: true, result: { id, seams, openCount: seams.filter((s) => s.status === 'open').length } };
    } finally { store.close(); }
  }

  if (command === 'bind-session') {
    const [id] = positionals;
    if (!id) throw new Error('用法：wb bind-session <requirementId> [--session <uuid>] [--mode readonly|dev|local_write] [--node <nodeKey>] [--repos r1,r2]');
    const store = new Store(dbPath);
    try {
      const item = store.get(id);
      if (!item) throw new Error(`未找到需求：${id}`);
      let result = null;
      const explicitSession = typeof flags.session === 'string' ? flags.session : '';
      try {
        result = bindQoderDesktopSession(store, id, { sessionId: explicitSession });
      } catch (err) {
        if (!explicitSession && !item.threadId) throw err;
        result = { sessionId: explicitSession || item.threadId, title: item.threadTitle || item.title };
      }
      const profile = getProfile(rootDir);
      const sid = result?.sessionId || explicitSession || item.threadId || '';
      const sessionCtx = sid ? writeXlbSessionContext({
        sessionId: sid,
        reqId: id,
        version: item.version || '',
        nodeKey: typeof flags.node === 'string' ? resolveNodeKey(flags.node) : '',
        mode: typeof flags.mode === 'string' ? flags.mode : '',
        repos: typeof flags.repos === 'string' ? flags.repos.split(',') : (Array.isArray(item.repos) ? item.repos : []),
        workspaceRoot: profile.workspaceRoot || '',
      }) : null;
      return { ok: true, result: { ...result, sessionContext: sessionCtx } };
    } finally { store.close(); }
  }

  if (command === 'sessions') {
    const [id] = positionals;
    const store = new Store(dbPath);
    try {
      return { ok: true, result: store.listSessions(id || null) };
    } finally { store.close(); }
  }

  throw new Error(`未知命令：${command}（运行 wb help 查看支持命令）`);
}
