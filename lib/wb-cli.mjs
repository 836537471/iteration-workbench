import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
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
  prepareQingzhouBranchViaMcp,
  queryQingzhouDeployStatusViaMcp,
  syncQingzhouContext,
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
import { getReleaseDoc, syncIterationReleaseDoc } from './release-doc.mjs';
import {
  getReleaseMonitor,
  setupIterationReleaseMonitor,
  toggleIterationReleaseMonitor,
} from './release-monitor.mjs';
import {
  prepareRequirementReview,
  probeOcrRuntime,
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

export async function runWbCommand(argv, {
  rootDir,
  dbPath = join(rootDir, '.local/workbench.sqlite'),
  archivePath = join(rootDir, 'data/document-archive.json'),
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
        'qingzhou-refresh [--versions v1,v2]   通过轻舟 MCP 直接刷新本人当期需求（零外部 Chrome）',
        'qingzhou-sync <id> [--apply]          通过轻舟 MCP 同步需求任务、分支与迭代上下文（加 --apply 落库）',
        'qingzhou-add-task <id> --service <s>  通过轻舟 MCP 幂等新增后端代码任务（--via chrome 可强制回退）',
        'qingzhou-branch <id> --service <s>    通过轻舟 MCP 创建/登记需求分支并自动绑定目标迭代',
        'qingzhou-deploy <id> --service <s>    通过轻舟 MCP 合并需求分支到测试迭代并按需恢复发布测试节点',
        'qingzhou-deploy-status <id> [options] 只读查询测试工作流、部署镜像、失败诊断及集群泳道状态',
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
    const archive = JSON.parse(await readFile(archivePath, 'utf8'));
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
        pathPattern: archive.pathPattern,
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
      throw new Error('用法：wb archive-record <version> <requirementId> --title <名称> [--iteration-token <tok>] [--folder-token <tok>] [--doc-title <标题> --doc-token <tok> --doc-url <url>]');
    }
    const archive = JSON.parse(await readFile(archivePath, 'utf8'));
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
      const docPatch = {
        title: docTitle,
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
      throw new Error('用法：wb qingzhou-branch <requirementId> --service <微服务名> [--namespace <ns>] [--name <分支名>] [--existing <已有分支>] [--base <基线>] [--iteration <YYYYMMDD|YYYY-MM-DD>] [--no-bind] [--dry-run]');
    }
    let iterationDate = typeof flags.iteration === 'string' ? flags.iteration : null;
    if (!iterationDate && flags['no-bind'] !== true) {
      const store = new Store(dbPath);
      try {
        const existing = store.get(requirementId);
        if (existing?.version) iterationDate = existing.version;
      } finally { store.close(); }
    }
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
        bindIteration: flags['no-bind'] !== true,
        dryRun: flags['dry-run'] === true,
      });
      return { ok: true, result };
    } finally {
      await client.close?.().catch(() => {});
    }
  }

  if (command === 'qingzhou-deploy') {
    const [requirementId] = positionals;
    if (!requirementId || typeof flags.service !== 'string' || !flags.service.trim()) {
      throw new Error('用法：wb qingzhou-deploy <requirementId> --service <微服务名> [--iteration-branch-id <id>] [--message "..."] [--skip-merge] [--no-resume] [--start] [--dry-run]');
    }
    const client = efficiencyClientFactory();
    try {
      const result = await deployQingzhouTestViaMcp(client, {
        requirementId,
        service: flags.service,
        iterationBranchId: typeof flags['iteration-branch-id'] === 'string' ? flags['iteration-branch-id'] : null,
        mergeMessage: typeof flags.message === 'string' ? flags.message : null,
        skipMerge: flags['skip-merge'] === true,
        resumeTest: flags['no-resume'] !== true,
        startIfManual: flags.start === true,
        dryRun: flags['dry-run'] === true,
      });
      return { ok: true, result };
    } finally {
      await client.close?.().catch(() => {});
    }
  }

  if (command === 'qingzhou-deploy-status') {
    const [requirementId] = positionals;
    if (!requirementId) {
      throw new Error('用法：wb qingzhou-deploy-status <requirementId> [--service <微服务名>] [--env test|dev] [--lanes]');
    }
    const client = efficiencyClientFactory();
    try {
      const result = await queryQingzhouDeployStatusViaMcp(client, {
        requirementId,
        service: typeof flags.service === 'string' ? flags.service : null,
        environment: typeof flags.env === 'string' ? flags.env : 'test',
        includeDiagnose: flags['no-diagnose'] !== true,
        includeLanes: flags.lanes === true,
      });
      return { ok: true, result };
    } finally {
      await client.close?.().catch(() => {});
    }
  }

  if (command === 'copy-image') {
    if (flags.merge === true) {
      const inputs = positionals.filter(Boolean);
      if (inputs.length === 0) throw new Error('用法：wb copy-image --merge <图1> <图2> [--out <输出路径>]');
      const outPath = typeof flags.out === 'string' && flags.out.trim()
        ? flags.out.trim()
        : join(rootDir, '.local', `clipboard-merged-${Date.now()}.png`);
      const merged = mergeImagesVertically(inputs, outPath);
      const copied = copyImageToClipboard(merged.outputPath);
      return { ok: true, result: { merged, copied } };
    }
    const imagePath = positionals[0] || (typeof flags.file === 'string' ? flags.file : '');
    if (!imagePath) throw new Error('用法：wb copy-image <图片路径>（或 --merge <图1> <图2>）');
    const copied = copyImageToClipboard(imagePath);
    return { ok: true, result: copied };
  }

  throw new Error(`未知命令：${command}（运行 wb help 查看支持命令）`);
}
