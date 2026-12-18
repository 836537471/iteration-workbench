import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, openSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getProfile } from './profile.mjs';
import { DAG_NODES, DAG_NODE_MAP, DELIVERY_MODES, TRACKS, VALID_NODE_STATUSES, buildDefaultDagState, detectSurfacesFromItem, inferSurfacesFromAnalysisText, resolveNodeKey } from './dag-workflow.mjs';
import { WorkerPool, buildNodeWorkerPrompt, findWorkspaceFile, resolveReqArtifactDir } from './worker-pool.mjs';
import { readSeams, upsertExternalSeam } from './seams-ledger.mjs';
import { writeXlbSessionContext } from './session-context.mjs';
import { buildRequirementWorkTelemetry } from './work-telemetry.mjs';
import { syncMeegleToStore, fetchMeegleWorkItem, detectSurfacesFromMeegleData } from './meegle-sync.mjs';
import {
  EfficiencyMcpClient,
  addQingzhouCodeTaskViaMcp,
  createDefaultRequirementReader,
  deployQingzhouTestViaMcp,
  hasEfficiencyPat,
  importFeishuWorkItemViaMcp,
  prepareQingzhouBranchViaMcp,
  queryQingzhouDeployStatusViaMcp,
  syncQingzhouContext,
} from './efficiency-mcp.mjs';
import { RequirementRefresh } from './requirement-refresh.mjs';
import { clearTestToken, defaultTestTokenPath, readTestTokenSummary, writeTestToken } from './test-token.mjs';
import { applyQingzhouLane, defaultQingzhouLanePath, disableQingzhouLane, readQingzhouLaneSummary } from './qingzhou-lane.mjs';
import { buildReleaseSummary } from './release-ops.mjs';
import { analyzeAndApplyReleasePrep } from './release-analyzer.mjs';
import { getReleaseDoc, syncIterationReleaseDoc } from './release-doc.mjs';
import { getReleaseMonitor, setupIterationReleaseMonitor, toggleIterationReleaseMonitor } from './release-monitor.mjs';
import {
  addPrdPointComment,
  buildPrdAiReviewPrompt,
  confirmAndResolvePrdComment,
  normalizeStoredPrdReview,
  notifyPmInFeishuGroup,
  replyPrdComment,
  savePrdReviewConfig,
  syncPrdComments,
} from './prd-review.mjs';
import { loadTeamBoardConfig, syncWorkbenchToTeamBoard } from './team-sync.mjs';
import { buildThreadOpenUrl, getClientMeta, resolveRequirementClient } from './client-providers.mjs';
import {
  activateQoderDesktopOnly,
  autoDiscoverQoderDesktopSessions,
  focusQoderDesktopSession,
  isQoderDesktopSession,
  moveQoderDesktopSessionToWorkspace,
  openQoderCliInTerminal,
  readQoderDesktopSessionInfo,
  readQoderSessionHealthBatch,
  resolveBackendWorkspaceForItem,
  sendPromptToQoderDesktop,
} from './qoder-desktop.mjs';
import { isInIteration, listIterations } from './iterations.mjs';
import { copyImageToClipboard, mergeImagesVertically } from './clipboard-image.mjs';
import { runEnvDoctor, runEnvInstall, runPlaybookDoctor } from './env-doctor.mjs';
import { generateDailyPathReport } from './path-usage-report.mjs';
import { probeOcrRuntime, runBlindInterrogate, runQoderOcrReview } from './code-review.mjs';
import { collectRequirementDocs, mimeTypeForExt, resolveRequirementLocalFile } from './requirement-docs.mjs';

const execFileAsync = promisify(execFile);

const CORE_PROD_REPOS = ['som', 'som-mall', 'erp-mall', 'erp-distribute-som', 'som-dataproc', 'react_web', 'xlb_som_web', 'remote-app-erp'];

async function prefetchCoreProdRefs(workspaceRoot, extraRepos = []) {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const names = [...new Set([...CORE_PROD_REPOS, ...(extraRepos || []).filter(Boolean)])];
  const tasks = names.map(async (name) => {
    const dir = join(workspaceRoot, name);
    if (!existsSync(join(dir, '.git'))) return null;
    try {
      await execFileAsync('git', ['-C', dir, 'fetch', 'origin', 'prod', '--quiet'], { timeout: 8000 });
      return { name, ok: true };
    } catch {
      return { name, ok: false };
    }
  });
  return (await Promise.all(tasks)).filter(Boolean);
}

async function readJsonBody(req, maxBytes = 65536) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) throw Object.assign(new Error('请求过大'), { status: 413 });
  }
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw Object.assign(new Error('JSON 格式不合法'), { status: 400 });
  }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

function resolveXlbBatchScript(workspaceRoot, rootDir) {
  const candidates = [
    workspaceRoot ? join(workspaceRoot, 'scripts', 'xlb-batch.mjs') : '',
    rootDir ? join(rootDir, '..', 'common', 'scripts', 'xlb-batch.mjs') : '',
    workspaceRoot ? join(workspaceRoot, '..', 'xlb-ai-kit', 'common', 'scripts', 'xlb-batch.mjs') : '',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || null;
}

function listNightReportFiles(workspaceRoot, version) {
  if (!workspaceRoot || !version) return [];
  const dir = join(workspaceRoot, 'iterations', String(version), 'reports');
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((f) => /^watch-report-.*\.md$/i.test(f))
      .map((name) => {
        const full = join(dir, name);
        let mtimeMs = 0;
        try { mtimeMs = statSync(full).mtimeMs; } catch { /* ignore */ }
        return { name, path: full, mtimeMs, updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : null };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

function readNightShiftStatus(workspaceRoot, version) {
  const ver = String(version || '').trim();
  const base = {
    version: ver,
    exists: false,
    running: false,
    stage: 'prd_review',
    watcherPid: null,
    startedAt: null,
    elapsedMin: null,
    deadline: null,
    budgetMinutes: null,
    finishedAt: null,
    finishReason: null,
    counts: { done: 0, running: 0, pending: 0, failed: 0, interrupted: 0, total: 0 },
    heartbeat: null,
    circuit: { tripped: false, reason: null, consecutiveFailures: 0 },
    recentEvents: [],
    latestReportFile: null,
    reportsCount: 0,
  };
  if (!workspaceRoot || !ver) return base;
  const iterDir = join(workspaceRoot, 'iterations', ver);
  const metaPath = join(iterDir, 'autonomous-meta.json');
  const manifestPath = join(iterDir, 'batch-manifest.json');
  const reports = listNightReportFiles(workspaceRoot, ver);
  base.reportsCount = reports.length;
  base.latestReportFile = reports[0]?.name || null;

  let meta = null;
  let manifest = null;
  if (existsSync(metaPath)) {
    try { meta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch { meta = null; }
  }
  if (existsSync(manifestPath)) {
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { manifest = null; }
  }
  const items = Array.isArray(manifest?.items) ? manifest.items : [];
  const count = (s) => items.filter((i) => i.status === s).length;
  base.counts = {
    done: count('done'),
    running: count('running'),
    pending: count('pending'),
    failed: count('failed'),
    interrupted: count('interrupted'),
    total: items.length,
  };
  if (!meta) return base;

  const alive = pidAlive(meta.watcherPid);
  const startedAtMs = meta.startedAt ? new Date(meta.startedAt).getTime() : NaN;
  const elapsedMin = Number.isFinite(startedAtMs) ? Math.max(0, Math.round((Date.now() - startedAtMs) / 60000)) : null;
  return {
    ...base,
    exists: true,
    running: alive && !meta.finishedAt,
    stage: meta.stage || 'prd_review',
    watcherPid: alive ? meta.watcherPid : null,
    startedAt: meta.startedAt || null,
    elapsedMin,
    deadline: meta.deadline || null,
    budgetMinutes: meta.budgetMinutes || null,
    finishedAt: meta.finishedAt || null,
    finishReason: meta.finishReason || null,
    heartbeat: meta.heartbeat || null,
    circuit: meta.circuit || base.circuit,
    recentEvents: Array.isArray(meta.events) ? meta.events.slice(-12) : [],
  };
}

function mergeLocalPrdComments(item, normalizedPrd, workspaceRoot) {
  const base = normalizedPrd || normalizeStoredPrdReview(null);
  if (!workspaceRoot || !item?.id) return base;
  const dir = resolveReqArtifactDir(workspaceRoot, item.version, item.id);
  if (!existsSync(dir)) return base;

  const commentsFile = join(dir, '01-prd-comments.json');
  const clarifyFile = join(dir, '01-clarify.md');
  const hasStoredComments = Array.isArray(base?.comments) && base.comments.length > 0;

  if (!hasStoredComments && existsSync(commentsFile)) {
    try {
      const raw = JSON.parse(readFileSync(commentsFile, 'utf8'));
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.comments) ? raw.comments : (Array.isArray(raw?.items) ? raw.items : []));
      if (list.length > 0) {
        const mapped = list.map((c, idx) => {
          const resolved = Boolean(c.resolved || c.state === 'resolved' || c.status === 'resolved');
          const pmReplied = !resolved && Boolean(c.state === 'pm_replied' || (c.replyCount || 0) > 0 || (Array.isArray(c.replies) && c.replies.length > 0));
          const state = resolved ? 'resolved' : (pmReplied ? 'pm_replied' : 'unreplied');
          return {
            commentId: String(c.commentId || c.comment_id || `local-${idx + 1}`),
            quote: String(c.quote || c.anchor || c.target || '').trim(),
            content: String(c.content || c.comment || c.question || c.body || '').trim(),
            category: String(c.category || c.tag || '本地预审草稿').trim(),
            state,
            replyCount: Number(c.replyCount || (Array.isArray(c.replies) ? c.replies.length : 0)),
            latestReply: c.latestReply || (Array.isArray(c.replies) && c.replies.length ? c.replies[c.replies.length - 1] : null),
            localDraft: !c.commentId && !c.comment_id,
          };
        });
        const unreplied = mapped.filter((c) => c.state === 'unreplied').length;
        const pmReplied = mapped.filter((c) => c.state === 'pm_replied').length;
        const resolved = mapped.filter((c) => c.state === 'resolved').length;
        let mtimeIso = null;
        try { mtimeIso = statSync(commentsFile).mtime.toISOString(); } catch { /* ignore */ }
        return {
          ...base,
          prdUrl: base.prdUrl || raw?.prdUrl || item.productDoc || '',
          pmName: base.pmName || raw?.pmName || item.productManager || '',
          lastSyncedAt: base.lastSyncedAt || mtimeIso,
          localBackfill: true,
          localBackfillSource: '01-prd-comments.json',
          comments: mapped,
          summary: {
            total: mapped.length,
            unreplied,
            pmReplied,
            resolved,
          },
        };
      }
    } catch { /* ignore malformed local file */ }
  }

  if (!base?.verdict && !hasStoredComments && existsSync(clarifyFile)) {
    try {
      const txt = readFileSync(clarifyFile, 'utf8');
      if (/PRD_PASS_NO_ISSUES/.test(txt)) {
        let mtimeIso = null;
        try { mtimeIso = statSync(clarifyFile).mtime.toISOString(); } catch { /* ignore */ }
        return {
          ...base,
          verdict: 'passed_no_issues',
          lastSyncedAt: base.lastSyncedAt || mtimeIso,
          localBackfill: true,
          localBackfillSource: '01-clarify.md',
        };
      }
    } catch { /* ignore */ }
  }

  return base;
}

function listArtifactsForReq(workspaceRoot, version, reqId) {
  const dir = resolveReqArtifactDir(workspaceRoot, version, reqId);
  const files = [];
  if (existsSync(dir)) {
    try {
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith('.md') && !name.endsWith('.json')) continue;
        const fullPath = join(dir, name);
        const content = readFileSync(fullPath, 'utf8');
        files.push({ name, path: fullPath, size: content.length, preview: content.slice(0, 16000) });
      }
    } catch { /* ignore */ }
  }
  return { dir, exists: existsSync(dir), files };
}

function analyzeBatchRelations(items = [], workspaceRoot = '') {
  const DOMAIN_BUCKETS = [
    { key: '补货与统配', re: /补货|统配|黑名单|推荐记录|配货/ },
    { key: '门店订单与购物车', re: /门店订单|购物车|采购车|store_order|request_order|下单/ },
    { key: '退货与售后', re: /退货|售后|退仓|退供|拒收/ },
    { key: '商品与价格', re: /商品|仓店品|特价|配送价|增值服务费/ },
    { key: '库存与调拨', re: /库存|调拨|盘点|冷数据/ },
    { key: '权限与组织', re: /权限|组织|org_id|角色|门店维度/ },
  ];

  const byItem = items.map((it) => {
    const art = listArtifactsForReq(workspaceRoot, it.version, it.id);
    const corpus = `${it.title || ''}\n${art.files.map((f) => f.preview.slice(0, 3000)).join('\n')}`;
    const domains = DOMAIN_BUCKETS.filter((b) => b.re.test(corpus)).map((b) => b.key);
    const repos = [...new Set((corpus.match(/\b(som-mall|erp-mall|erp-distribute-som|som-dataproc|xlb_som_web|remote-app-erp|bi_adapter|som)\b/g) || []))];
    return { id: it.id, title: it.title, version: it.version, domains, repos };
  });

  const coupledPairs = [];
  const coupledIds = new Set();
  for (let i = 0; i < byItem.length; i++) {
    for (let j = i + 1; j < byItem.length; j++) {
      const a = byItem[i];
      const b = byItem[j];
      const sharedDomains = a.domains.filter((d) => b.domains.includes(d));
      const sharedRepos = a.repos.filter((r) => b.repos.includes(r));
      if (sharedDomains.length || sharedRepos.length) {
        coupledIds.add(a.id);
        coupledIds.add(b.id);
        coupledPairs.push({
          aId: a.id,
          aTitle: a.title,
          bId: b.id,
          bTitle: b.title,
          sharedDomains,
          sharedRepos,
          advice: sharedDomains.length
            ? `同属「${sharedDomains.join('、')}」业务域，设计期须对齐共享表/接口契约后再并行开发`
            : `共改仓库「${sharedRepos.join('、')}」，设计期须核对目标类与 DDL 防合并冲突`,
        });
      }
    }
  }

  const independentIds = byItem.filter((x) => !coupledIds.has(x.id)).map((x) => x.id);
  const summaryLines = [
    `已分析 ${byItem.length} 个需求：发现 ${coupledPairs.length} 组存在业务域/仓库关联，${independentIds.length} 个需求完全独立可直接并行。`,
    ...coupledPairs.map((p) => `- #${p.aId}「${p.aTitle}」 ↔ #${p.bId}「${p.bTitle}」：${p.advice}`),
  ];

  // 顺手落盘到版本目录 02-cross-impact-matrix.md 供各设计 Worker 读取
  const ver = byItem[0]?.version || '';
  let savedPath = null;
  if (ver && workspaceRoot) {
    try {
      const iterDir = join(workspaceRoot, 'iterations', ver);
      mkdirSync(iterDir, { recursive: true });
      savedPath = join(iterDir, '02-cross-impact-matrix.md');
      writeFileSync(savedPath, `# 迭代 ${ver} 跨需求关联与防冲突矩阵\n\n> 生成时间：${new Date().toISOString()}\n\n${summaryLines.join('\n')}\n`, 'utf8');
    } catch { /* ignore */ }
  }

  return {
    total: byItem.length,
    items: byItem,
    coupledPairs,
    independentIds,
    savedPath,
    contextText: summaryLines.join('\n'),
  };
}

export function createV2Router({
  store,
  rootDir,
  bridge = null,
  requirementRefresh = null,
  testTokenPath = null,
  qingzhouLanePath = null,
  qingzhouLaneWhistle = undefined,
  releaseMonitorSetup = setupIterationReleaseMonitor,
  releaseMonitorToggle = toggleIterationReleaseMonitor,
  releaseDocSyncer = syncIterationReleaseDoc,
  usageReader = null,
  efficiencyClientFactory = null,
  meegleSyncFn = syncMeegleToStore,
  meegleFetchFn = fetchMeegleWorkItem,
  prdReviewDeps = undefined,
}) {
  const workerPool = new WorkerPool({ store, rootDir, maxConcurrency: 2 });
  const sseClients = new Set();
  const resolvedTestTokenPath = testTokenPath || defaultTestTokenPath(rootDir);
  const resolvedQingzhouLanePath = qingzhouLanePath || defaultQingzhouLanePath(rootDir);
  const savedAuto = store.getSetting('v2_automation', null);
  const automation = {
    nutPollEnabled: Boolean(savedAuto?.nutPollEnabled ?? false),
    nutPollMinutes: Number(savedAuto?.nutPollMinutes || 30),
    nutLastPollAt: savedAuto?.nutLastPollAt || null,
    dailyReportEnabled: savedAuto?.dailyReportEnabled !== false,
    dailyReportHour: savedAuto?.dailyReportHour || '09:30',
    lastDailyReport: savedAuto?.lastDailyReport || null,
  };
  const persistAutomation = () => store.setSetting('v2_automation', automation);

  const getEfficiencyClient = () => (
    typeof efficiencyClientFactory === 'function'
      ? efficiencyClientFactory()
      : new EfficiencyMcpClient()
  );

  const broadcast = (event, payload) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  };

  workerPool.on('session_update', (session) => broadcast('session_update', session));
  workerPool.on('log_chunk', (chunk) => broadcast('log_chunk', chunk));

  // 轻量监听外部 CLI（如 Qoder 终端运行 wb dag / wb prd-sync / wb surfaces）写入 SQLite，3s 内自动推送 SSE 点亮作战台节点
  let lastDbToken = typeof store.getChangeToken === 'function' ? store.getChangeToken() : '';
  const externalDbWatchTimer = setInterval(() => {
    if (sseClients.size === 0 || typeof store.getChangeToken !== 'function') return;
    try {
      const nextToken = store.getChangeToken();
      if (nextToken && nextToken !== lastDbToken) {
        lastDbToken = nextToken;
        broadcast('snapshot_dirty', { reason: 'external_wb_cli_update' });
      }
    } catch { /* non-fatal */ }
  }, 2500);
  externalDbWatchTimer.unref?.();

  // 轻量轮询 Qoder 桌面端会话（6s 一次，仅在发现新手动会话时触发 SSE 刷新）
  const qoderDiscoverTimer = setInterval(() => {
    if (sseClients.size === 0) return;
    try {
      const newlyBound = autoDiscoverQoderDesktopSessions(store, { minIntervalMs: 5000 });
      if (newlyBound.length > 0) {
        broadcast('snapshot_dirty', { reason: 'qoder_desktop_discovered', count: newlyBound.length });
      }
    } catch { /* non-fatal */ }
  }, 6000);
  qoderDiscoverTimer.unref?.();

  // 定时静默同步飞书 PRD 评论进度（45s 一次 + 页面连上 SSE 时触发一次，产品在文档回复后自动刷新 Web 看板与顶部待关注条）
  let prdAutoSyncInFlight = false;
  let lastPrdAutoSyncAt = 0;
  const runPrdAutoSyncOnce = async () => {
    if (prdAutoSyncInFlight || sseClients.size === 0) return;
    prdAutoSyncInFlight = true;
    lastPrdAutoSyncAt = Date.now();
    try {
      const candidates = store.list()
        .filter((it) => isInIteration(it) && it.category !== 'completed')
        .filter((it) => {
          const prd = it.prdReview || {};
          const url = prd.prdUrl || it.productDoc;
          if (!url || prd.verdict === 'passed_no_issues') return false;
          const sum = prd.summary || {};
          const dagNodes = store.getDagNodes(it.id);
          return (sum.unreplied || 0) > 0 || (sum.pmReplied || 0) > 0 || dagNodes.n2b_prd_confirm?.status === 'waiting_human';
        })
        .slice(0, 5);

      let changed = false;
      for (const item of candidates) {
        const prevSig = JSON.stringify({
          s: item.prdReview?.summary || null,
          r: (item.prdReview?.comments || []).map((c) => `${c.commentId}:${c.state}:${c.replyCount}`),
        });
        try {
          const updated = await syncPrdComments(store, item.id, {}, prdReviewDeps);
          const nextSig = JSON.stringify({
            s: updated?.summary || null,
            r: (updated?.comments || []).map((c) => `${c.commentId}:${c.state}:${c.replyCount}`),
          });
          if (nextSig !== prevSig) changed = true;
        } catch {
          // Single doc sync failure is non-fatal
        }
      }
      if (changed) {
        broadcast('snapshot_dirty', { reason: 'prd_comments_auto_synced' });
      }
    } finally {
      prdAutoSyncInFlight = false;
    }
  };
  const prdAutoSyncTimer = setInterval(() => { runPrdAutoSyncOnce(); }, 45000);
  prdAutoSyncTimer.unref?.();

  function buildV2Snapshot() {
    // 静默扫描 Qoder 桌面端最近会话（节流 3s），手动新建并粘贴提示词的会话自动关联回 Web
    try { autoDiscoverQoderDesktopSessions(store); } catch { /* non-fatal */ }
    const profile = getProfile();
    const allItems = store.list();
    const activeItems = allItems.filter(isInIteration);
    const sessionsByReq = new Map();
    for (const s of store.listSessions()) {
      if (!sessionsByReq.has(s.requirementId)) sessionsByReq.set(s.requirementId, []);
      sessionsByReq.get(s.requirementId).push(s);
    }

    const qoderHealthMap = (() => {
      try {
        const sids = activeItems
          .filter((it) => it.threadId && resolveRequirementClient(it, store.getClient()) === 'qoder')
          .map((it) => it.threadId);
        return readQoderSessionHealthBatch(sids);
      } catch {
        return new Map();
      }
    })();

    const enriched = activeItems.map((item) => {
      const dag = buildDefaultDagState(item, store.getDagNodes(item.id));
      const sessions = sessionsByReq.get(item.id) || [];
      const worktrees = store.listWorktrees(item.id);
      const workspaceFile = findWorkspaceFile(profile.workspaceRoot, item.id);
      const isDone = item.category === 'completed'
        || Boolean(item.manualCompletion)
        || (dag.summary.total > 0 && dag.summary.done >= dag.summary.total);
      const isInProgress = !isDone && (
        sessions.some((s) => s.status === 'running')
        || dag.summary.runningKeys.length > 0
        || dag.summary.waitingKeys.length > 0
        || dag.summary.done > 1
        || Boolean(item.prdReview?.summary?.total)
      );
      const statusBucket = isDone ? 'done' : isInProgress ? 'in_progress' : 'todo';
      const resolvedClient = resolveRequirementClient(item, store.getClient());
      const clientMeta = getClientMeta(resolvedClient);
      return {
        id: item.id,
        title: item.title,
        version: item.version,
        priority: item.priority || '',
        department: item.department || profile.department || 'SOM',
        statusLabel: item.statusLabel || '',
        category: item.category || '',
        statusBucket,
        threadId: item.threadId || null,
        threadClient: resolvedClient,
        threadClientName: clientMeta.name,
        threadTitle: item.threadTitle || '',
        threadUrl: buildThreadOpenUrl(resolvedClient, item.threadId),
        sessionHealth: (item.threadId && resolvedClient === 'qoder') ? (qoderHealthMap.get(item.threadId) || null) : null,
        productManager: item.prdReview?.pmName || item.productManager || '',
        qaOwner: item.qaOwner || '',
        productDoc: item.prdReview?.prdUrl || item.productDoc || '',
        techDoc: item.techDoc || item.source?.techDoc || item.deliveryContext?.techDoc || '',
        minutesUrl: (item.minutesUrl && !/project\.feishu\.cn\/.+\/detail\//i.test(item.minutesUrl)) ? item.minutesUrl : '',
        manualCompletion: item.manualCompletion || null,
        sourceUrl: item.source?.url || `https://project.feishu.cn/xlb/story/detail/${item.id}`,
        track: dag.track,
        deliveryMode: dag.deliveryMode,
        dag,
        sessions,
        worktrees,
        workspaceFile,
        repos: item.repos || [],
        branches: item.branches || [],
        deliveryContext: item.deliveryContext || null,
        prdReview: mergeLocalPrdComments(item, normalizeStoredPrdReview(item.prdReview), profile.workspaceRoot),
        externalSeams: readSeams(item, profile.workspaceRoot),
        releaseMeta: item.releaseMeta || null,
        updatedAt: item.source?.recordedAt || null,
      };
    });

    const waitingQueue = enriched.filter((r) => r.dag.summary.waitingKeys.length > 0);
    const runningCount = enriched.reduce((sum, r) => sum + r.sessions.filter((s) => s.status === 'running').length, 0);
    const todoCount = enriched.filter((r) => r.statusBucket === 'todo').length;
    const inProgressCount = enriched.filter((r) => r.statusBucket === 'in_progress').length;
    const doneCount = enriched.filter((r) => r.statusBucket === 'done').length;

    const testTokenSummary = readTestTokenSummary(resolvedTestTokenPath);
    const qingzhouLaneSummary = readQingzhouLaneSummary(resolvedQingzhouLanePath);

    // 今日待关注聚焦条（纯看板 1 秒定位卡点）
    const attentionAlerts = [];
    const prdNeedConfirm = enriched.filter((r) => (r.prdReview?.summary?.pmReplied || 0) > 0);
    if (prdNeedConfirm.length) {
      attentionAlerts.push({
        kind: 'prd_confirm',
        level: 'warn',
        label: `PRD 产品已回复·待二次确认 (${prdNeedConfirm.length})`,
        targetId: prdNeedConfirm[0].id,
      });
    }
    const ddlConflicts = enriched.filter((r) => Array.isArray(r.releaseMeta?.analysis?.conflicts) && r.releaseMeta.analysis.conflicts.length > 0);
    if (ddlConflicts.length) {
      attentionAlerts.push({
        kind: 'ddl_conflict',
        level: 'fail',
        label: `DDL 同表冲突预警 (${ddlConflicts.length})`,
        view: 'release',
      });
    }
    if (!testTokenSummary.configured || !testTokenSummary.isToday) {
      attentionAlerts.push({
        kind: 'test_token',
        level: 'warn',
        label: testTokenSummary.configured ? '测试 Token 跨日待更新' : '测试 Token 未配置',
        action: 'open_test_env',
      });
    }
    const blockedExternalQueue = enriched.filter((r) =>
      (r.dag.summary.blockedExternalKeys?.length || 0) > 0
      || (r.externalSeams || []).some((s) => s.status === 'open')
    );
    if (blockedExternalQueue.length) {
      attentionAlerts.push({
        kind: 'blocked_external',
        level: 'fail',
        label: `外部接缝阻塞 (${blockedExternalQueue.length})`,
        targetId: blockedExternalQueue[0].id,
      });
    }
    if (waitingQueue.length) {
      attentionAlerts.push({
        kind: 'waiting_human',
        level: 'info',
        label: `待拍板/确认节点 (${waitingQueue.length})`,
        targetId: waitingQueue[0].id,
      });
    }

    return {
      profile: {
        owner: profile.owner,
        department: profile.department,
        workspaceRoot: profile.workspaceRoot,
      },
      activeClient: store.getClient(),
      efficiencyPatConfigured: hasEfficiencyPat(),
      testToken: testTokenSummary,
      qingzhouLane: qingzhouLaneSummary,
      teamBoard: loadTeamBoardConfig(rootDir),
      tracks: TRACKS,
      deliveryModes: DELIVERY_MODES,
      dagMeta: DAG_NODES,
      iterations: listIterations(allItems),
      workerPool: workerPool.getStatus(),
      automation,
      attentionAlerts,
      stats: {
        total: enriched.length,
        todo: todoCount,
        inProgress: inProgressCount,
        done: doneCount,
        waitingHuman: waitingQueue.length,
        runningWorkers: runningCount,
      },
      items: enriched,
    };
  }

  async function handle(req, res, url, host, send) {
    if (!url.pathname.startsWith('/api/v2/')) return false;

    const assertOrigin = () => {
      if (req.headers.origin && req.headers.origin !== `http://${host}`) {
        throw Object.assign(new Error('请求来源不匹配'), { status: 403 });
      }
    };

    try {
      if (req.method === 'GET' && url.pathname === '/api/v2/snapshot') {
        send(200, { ok: true, result: buildV2Snapshot() });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/v2/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ at: new Date().toISOString(), workerPool: workerPool.getStatus() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        if (Date.now() - lastPrdAutoSyncAt > 15000) {
          setTimeout(() => { runPrdAutoSyncOnce(); }, 1500).unref?.();
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/sync') {
        assertOrigin();
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : (body.id ? [String(body.id)] : []);
        try {
          const result = await meegleSyncFn(store, { ids, version: body.version || '' });
          broadcast('snapshot_dirty', { reason: 'meegle_sync', count: result.count });
          send(200, { ok: true, result: { ...result, source: 'meegle' } });
          return true;
        } catch (meegleErr) {
          if (ids.length > 0 && (typeof efficiencyClientFactory === 'function' || hasEfficiencyPat())) {
            const client = getEfficiencyClient();
            const synced = [];
            for (const reqId of ids) {
              try {
                synced.push(await syncQingzhouContext(client, { requirementId: reqId, store, apply: true }));
              } catch (syncErr) {
                if (/not owned by the current backend user/i.test(String(syncErr?.message || ''))) {
                  synced.push(await importFeishuWorkItemViaMcp(client, {
                    workItemId: reqId,
                    store,
                    cachePath: join(rootDir, '.local/efficiency-iteration-map.json'),
                    versionOverride: body.version || null,
                    apply: true,
                  }));
                } else {
                  throw syncErr;
                }
              }
            }
            broadcast('snapshot_dirty', { reason: 'efficiency_sync', count: synced.length });
            send(200, {
              ok: true,
              result: {
                source: 'efficiency_mcp',
                fallbackFrom: meegleErr.message,
                count: synced.length,
                synced,
                message: `Meegle 不可用，已通过轻舟 MCP 同步 ${synced.length} 条需求上下文`,
              },
            });
            return true;
          }
          const refresher = requirementRefresh || new RequirementRefresh(
            store,
            createDefaultRequirementReader({ cachePath: join(rootDir, '.local/efficiency-iteration-map.json') }),
          );
          await refresher.run();
          if (refresher.state?.status === 'error') {
            throw new Error(`Meegle 同步失败(${meegleErr.message})；轻舟 MCP 回退失败(${refresher.state.message})`);
          }
          const last = refresher.state?.lastResult || {};
          const count = Number(last.read ?? store.list().filter(isInIteration).length);
          broadcast('snapshot_dirty', { reason: 'efficiency_sync', count });
          send(200, {
            ok: true,
            result: {
              source: last.selectionMode || 'efficiency_mcp',
              fallbackFrom: meegleErr.message,
              count,
              added: last.added || 0,
              updated: last.updated || 0,
              versions: last.versions || [],
              message: `已通过轻舟 MCP 同步 ${count} 条需求（新增 ${last.added || 0} / 更新 ${last.updated || 0}）`,
            },
          });
          return true;
        }
      }

      const metaMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/meta$/);
      if (metaMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const patch = {};
        if (['fast', 'sdd'].includes(body.track)) patch.track = body.track;
        if (['fullstack', 'backend', 'frontend'].includes(body.deliveryMode)) patch.deliveryMode = body.deliveryMode;
        store.setRequirementMeta(metaMatch[1], patch);
        broadcast('snapshot_dirty', { reason: 'meta_updated', id: metaMatch[1] });
        send(200, { ok: true, result: buildV2Snapshot() });
        return true;
      }

      const dagMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/dag$/);
      if (dagMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const nodeKey = resolveNodeKey(body.nodeKey);
        if (!DAG_NODE_MAP[nodeKey]) { send(400, { ok: false, error: '未知节点' }); return true; }
        if (!VALID_NODE_STATUSES.has(body.status)) { send(400, { ok: false, error: '无效状态' }); return true; }
        store.upsertDagNode(dagMatch[1], nodeKey, {
          status: body.status,
          evidence: body.evidence,
          artifactPath: body.artifactPath,
        });
        broadcast('snapshot_dirty', { reason: 'dag_updated', id: dagMatch[1], nodeKey });
        send(200, { ok: true, result: buildDefaultDagState(store.get(dagMatch[1]), store.getDagNodes(dagMatch[1])) });
        return true;
      }

      const dispatchMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/dispatch$/);
      if (dispatchMatch && req.method === 'POST') {
        assertOrigin();
        const item = store.get(dispatchMatch[1]);
        if (!item) { send(404, { ok: false, error: '未找到需求' }); return true; }
        const body = await readJsonBody(req);
        const nodeKeys = Array.isArray(body.nodeKeys) ? body.nodeKeys : [];
        const allowedClients = new Set(['qoder_cli', 'qoder_ide', 'antigravity', 'codex']);
        const client = allowedClients.has(body.client) ? body.client : 'qoder_cli';
        const sessions = workerPool.dispatchNodes(item, nodeKeys, { client });
        if (client === 'qoder_ide') {
          workerPool.openQoderWorkspace(item.id);
        }
        send(200, { ok: true, result: { sessions, workerPool: workerPool.getStatus() } });
        return true;
      }

      const promptMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/prompt$/);
      if (promptMatch && req.method === 'GET') {
        const item = store.get(promptMatch[1]);
        if (!item) { send(404, { ok: false, error: '未找到需求' }); return true; }
        const nodeKey = resolveNodeKey(url.searchParams.get('nodeKey') || 'n1_sync_base');
        const node = DAG_NODE_MAP[nodeKey];
        if (!node) { send(400, { ok: false, error: '未知节点' }); return true; }
        const profile = getProfile();
        const reqWtDir = join(profile.workspaceRoot, '.worktrees', String(item.id));
        const workspacePath = existsSync(reqWtDir) ? reqWtDir : profile.workspaceRoot;
        const prompt = buildNodeWorkerPrompt(item, nodeKey, {
          workspaceRoot: profile.workspaceRoot,
          wbCliCommand: profile.wbCliCommand,
          track: item.track || 'fast',
          deliveryMode: item.deliveryMode || 'fullstack',
          savedDagNodes: store.getDagNodes(item.id),
        });
        send(200, {
          ok: true,
          result: {
            id: item.id,
            nodeKey,
            node,
            track: item.track || 'fast',
            deliveryMode: item.deliveryMode || 'fullstack',
            workspacePath,
            prompt,
          },
        });
        return true;
      }

      // GET /api/v2/requirements/:id/telemetry  单需求整体工作可视化与分步 Token/Credits 归因
      const telemetryMatch = url.pathname.match(/^\/api\/v2\/requirements\/([^/]+)\/telemetry$/);
      if (req.method === 'GET' && telemetryMatch) {
        const item = store.get(telemetryMatch[1]);
        if (!item) { send(404, { ok: false, error: '未找到需求' }); return true; }
        const savedDagNodes = store.getDagNodes(item.id);
        const dag = buildDefaultDagState(item, savedDagNodes);
        const sessions = store.listSessions(item.id);
        const telemetry = buildRequirementWorkTelemetry(item, dag, savedDagNodes, {
          tokenUsageDbPath: join(rootDir, '.local', 'menu-bar', 'token-usage.sqlite'),
          sessions,
        });
        send(200, { ok: true, result: telemetry });
        return true;
      }

      // POST /api/v2/requirements/:id/seams  登记或闭合外部接缝阻塞
      const seamsMatch = url.pathname.match(/^\/api\/v2\/requirements\/([^/]+)\/seams$/);
      if (req.method === 'POST' && seamsMatch) {
        assertOrigin();
        const body = await readJsonBody(req);
        const profile = getProfile();
        const result = upsertExternalSeam(store, seamsMatch[1], {
          seam: body.seam || body.name,
          owner: body.owner || '',
          need: body.need || '',
          nodeKey: body.nodeKey || '',
          status: body.status || 'open',
          evidence: body.evidence || '',
          workspaceRoot: profile.workspaceRoot,
        });
        broadcast('snapshot_dirty', { id: seamsMatch[1], reason: 'seams_updated' });
        send(200, { ok: true, result });
        return true;
      }

      // === V2.4: 测试环境 Token & 轻舟测试泳道快捷操作 ===
      if (req.method === 'POST' && url.pathname === '/api/v2/test-token') {
        assertOrigin();
        const body = await readJsonBody(req);
        if (typeof body.token !== 'string') { send(400, { ok: false, error: '测试环境 Token 格式错误' }); return true; }
        const trimmed = body.token.trim();
        const summary = trimmed ? writeTestToken(resolvedTestTokenPath, trimmed) : clearTestToken(resolvedTestTokenPath);
        broadcast('snapshot_dirty', { reason: 'test_token_updated' });
        send(200, {
          ok: true,
          result: {
            testToken: summary,
            message: trimmed ? '已更新测试环境 Token（0600 本地保存）' : '已清空测试环境 Token',
          },
        });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/qingzhou-lane') {
        assertOrigin();
        const body = await readJsonBody(req);
        const laneOptions = qingzhouLaneWhistle ? { whistle: qingzhouLaneWhistle } : {};
        const wantsDisable = body.enabled === false;
        const rawInput = typeof body.input === 'string' ? body.input.trim() : '';
        let summary;
        let message;
        if (wantsDisable || !rawInput) {
          summary = await disableQingzhouLane(resolvedQingzhouLanePath, laneOptions);
          message = '已关闭轻舟测试泳道（测试环境已恢复默认直通）';
        } else {
          const services = Array.isArray(body.services) ? body.services : undefined;
          summary = await applyQingzhouLane(resolvedQingzhouLanePath, rawInput, { ...laneOptions, services });
          const desc = summary.mode === 'iteration'
            ? `${summary.iteration}（覆盖 ${summary.serviceCount} 个前后端服务）`
            : `自定义 ${summary.serviceCount} 项`;
          message = `已开启轻舟测试泳道：${desc}`;
        }
        broadcast('snapshot_dirty', { reason: 'qingzhou_lane_updated' });
        send(200, { ok: true, result: { qingzhouLane: summary, message } });
        return true;
      }

      // === V2.4: 轻舟 Efficiency MCP L0 交付闭环（同步 / 建前后端任务 / 建分支绑迭代 / 发 test / 查状态与泳道）===
      const qzSyncMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/qingzhou\/sync$/);
      if (qzSyncMatch && req.method === 'POST') {
        assertOrigin();
        const client = getEfficiencyClient();
        const result = await syncQingzhouContext(client, { requirementId: qzSyncMatch[1], store, apply: true });
        broadcast('snapshot_dirty', { reason: 'qingzhou_synced', id: qzSyncMatch[1] });
        send(200, { ok: true, result });
        return true;
      }

      const qzTaskMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/qingzhou\/add-task$/);
      if (qzTaskMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const client = getEfficiencyClient();
        const result = await addQingzhouCodeTaskViaMcp(client, {
          requirementId: qzTaskMatch[1],
          service: body.service,
          namespace: body.namespace || null,
          ownerSide: body.ownerSide || 'BACKEND',
          dryRun: body.dryRun === true,
        });
        if (!body.dryRun) {
          await syncQingzhouContext(client, { requirementId: qzTaskMatch[1], store, apply: true }).catch(() => {});
          broadcast('snapshot_dirty', { reason: 'qingzhou_task_added', id: qzTaskMatch[1] });
        }
        send(200, { ok: true, result });
        return true;
      }

      const qzBranchMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/qingzhou\/branch$/);
      if (qzBranchMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const item = store.get(qzBranchMatch[1]);
        const client = getEfficiencyClient();
        const result = await prepareQingzhouBranchViaMcp(client, {
          requirementId: qzBranchMatch[1],
          service: body.service,
          namespace: body.namespace || null,
          ownerSide: body.ownerSide || 'BACKEND',
          branchName: body.branchName || null,
          existingBranch: body.existingBranch || null,
          baseBranch: body.baseBranch || null,
          iterationDate: body.iterationDate || item?.version || null,
          planVersion: item?.version || null,
          allowDateMismatch: body.allowDateMismatch === true,
          autoAddTask: body.autoAddTask !== false,
          bindIteration: body.bindIteration !== false,
          dryRun: body.dryRun === true,
        });
        if (!body.dryRun) {
          await syncQingzhouContext(client, { requirementId: qzBranchMatch[1], store, apply: true }).catch(() => {});
          broadcast('snapshot_dirty', { reason: 'qingzhou_branch_ready', id: qzBranchMatch[1] });
        }
        send(200, { ok: true, result });
        return true;
      }

      const qzDeployMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/qingzhou\/deploy$/);
      if (qzDeployMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const client = getEfficiencyClient();
        const result = await deployQingzhouTestViaMcp(client, {
          requirementId: qzDeployMatch[1],
          service: body.service,
          ownerSide: body.ownerSide || null,
          iterationBranchId: body.iterationBranchId || null,
          mergeMessage: body.mergeMessage || null,
          skipMerge: body.skipMerge === true,
          resumeTest: body.resumeTest !== false,
          startIfManual: body.startIfManual === true,
          dryRun: body.dryRun === true,
        });
        broadcast('snapshot_dirty', { reason: 'qingzhou_deployed', id: qzDeployMatch[1] });
        send(200, { ok: true, result });
        return true;
      }

      const qzStatusMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/qingzhou\/status$/);
      if (qzStatusMatch && req.method === 'GET') {
        const client = getEfficiencyClient();
        const result = await queryQingzhouDeployStatusViaMcp(client, {
          requirementId: qzStatusMatch[1],
          service: url.searchParams.get('service') || null,
          ownerSide: url.searchParams.get('ownerSide') || null,
          environment: url.searchParams.get('environment') || 'test',
          includeDiagnose: url.searchParams.get('diagnose') !== 'false',
          includeLanes: url.searchParams.get('lanes') !== 'false',
        });
        send(200, { ok: true, result });
        return true;
      }

      // === V2.5: PRD 点对点评论预审、二次确认进度跟踪与飞书拉群 @产品 ===
      const prdConfigMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/prd\/config$/);
      if (prdConfigMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const prdReview = await savePrdReviewConfig(store, prdConfigMatch[1], body, prdReviewDeps);
        broadcast('snapshot_dirty', { reason: 'prd_config_saved', id: prdConfigMatch[1] });
        send(200, { ok: true, result: { prdReview } });
        return true;
      }

      const prdSyncMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/prd\/sync$/);
      if (prdSyncMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const prdReview = await syncPrdComments(store, prdSyncMatch[1], body, prdReviewDeps);
        broadcast('snapshot_dirty', { reason: 'prd_comments_synced', id: prdSyncMatch[1] });
        send(200, { ok: true, result: { prdReview } });
        return true;
      }

      const prdCommentMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/prd\/comment$/);
      if (prdCommentMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const result = await addPrdPointComment(store, prdCommentMatch[1], body, prdReviewDeps);
        if (!body.dryRun) broadcast('snapshot_dirty', { reason: 'prd_comment_added', id: prdCommentMatch[1] });
        send(200, { ok: true, result });
        return true;
      }

      const prdReplyMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/prd\/reply$/);
      if (prdReplyMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const result = await replyPrdComment(store, prdReplyMatch[1], body, prdReviewDeps);
        broadcast('snapshot_dirty', { reason: 'prd_comment_replied', id: prdReplyMatch[1] });
        send(200, { ok: true, result });
        return true;
      }

      const prdResolveMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/prd\/resolve$/);
      if (prdResolveMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const result = await confirmAndResolvePrdComment(store, prdResolveMatch[1], body, prdReviewDeps);
        broadcast('snapshot_dirty', { reason: 'prd_comment_resolved', id: prdResolveMatch[1] });
        send(200, { ok: true, result });
        return true;
      }

      const prdNotifyMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/prd\/notify$/);
      if (prdNotifyMatch && req.method === 'POST') {
        assertOrigin();
        const body = await readJsonBody(req);
        const result = await notifyPmInFeishuGroup(store, prdNotifyMatch[1], body, prdReviewDeps);
        if (!body.dryRun) broadcast('snapshot_dirty', { reason: 'prd_pm_notified', id: prdNotifyMatch[1] });
        send(200, { ok: true, result });
        return true;
      }

      const prdPromptMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/prd\/prompt$/);
      if (prdPromptMatch && req.method === 'GET') {
        const item = store.get(prdPromptMatch[1]);
        if (!item) { send(404, { ok: false, error: '未找到需求' }); return true; }
        const profile = getProfile();
        send(200, { ok: true, result: { prompt: buildPrdAiReviewPrompt(item, { wbCliCommand: profile.wbCliCommand }) } });
        return true;
      }

      // === V2.4: 发版总览（SQL/轻舟配置确认/DDL冲突/飞书发版文档/三阶段监控）===
      if (req.method === 'GET' && url.pathname === '/api/v2/release/summary') {
        const version = url.searchParams.get('version') || 'all';
        const items = store.list();
        const scopedItems = items.filter((it) => isInIteration(it) && (version === 'all' || it.version === version));
        const usage = usageReader?.read ? usageReader.read(items) : null;
        const releaseDoc = getReleaseDoc(store, version);
        const releaseMonitor = getReleaseMonitor(store, version);
        const summary = buildReleaseSummary(items, usage, { version, releaseDoc, releaseMonitor });
        send(200, {
          ok: true,
          result: {
            ...summary,
            ddlConflicts: summary.conflicts || [],
            items: scopedItems.map((it) => ({
              id: it.id,
              title: it.title,
              version: it.version,
              statusLabel: it.statusLabel || '',
              releaseMeta: it.releaseMeta || null,
            })),
          },
        });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/release/analyze') {
        assertOrigin();
        const body = await readJsonBody(req);
        const targetVersion = body.version || 'all';
        const result = await analyzeAndApplyReleasePrep(store, {
          id: body.id || null,
          version: targetVersion,
          apply: true,
          overwrite: body.overwrite === true,
        });
        if (!body.id && body.generateDoc !== false && typeof releaseDocSyncer === 'function') {
          try {
            const usage = usageReader?.read ? usageReader.read(store.list()) : null;
            const synced = await releaseDocSyncer(store, { version: targetVersion, usage });
            result.releaseDoc = synced?.doc || null;
            result.releaseDocAction = synced?.action || null;
          } catch (docErr) {
            result.releaseDoc = getReleaseDoc(store, targetVersion);
            result.releaseDocError = docErr?.message || '同步飞书发版文档失败';
          }
        }
        broadcast('snapshot_dirty', { reason: 'release_analyzed', version: targetVersion });
        send(200, { ok: true, result });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/release/monitor/toggle') {
        assertOrigin();
        const body = await readJsonBody(req);
        const result = await releaseMonitorToggle(store, {
          version: body.version || 'all',
          stage: body.stage ?? null,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : null,
        });
        broadcast('snapshot_dirty', { reason: 'release_monitor_toggled', version: body.version || 'all' });
        send(200, { ok: true, result });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/release/monitor/setup') {
        assertOrigin();
        const body = await readJsonBody(req);
        const result = await releaseMonitorSetup(store, {
          version: body.version || 'all',
          recreateChat: body.recreateChat === true,
          activateNow: typeof body.activateNow === 'boolean' ? body.activateNow : null,
        });
        broadcast('snapshot_dirty', { reason: 'release_monitor_setup', version: body.version || 'all' });
        send(200, { ok: true, result });
        return true;
      }

      const openWsMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/open-qoder$/);
      if (openWsMatch && req.method === 'POST') {
        assertOrigin();
        const opened = workerPool.openQoderWorkspace(openWsMatch[1]);
        send(200, { ok: true, result: opened });
        return true;
      }

      const openSessionMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/open-session$/);
      if (openSessionMatch && req.method === 'POST') {
        assertOrigin();
        const item = store.get(openSessionMatch[1]);
        if (!item) { send(404, { ok: false, error: '未找到需求' }); return true; }
        const body = await readJsonBody(req);
        const targetClient = ['codex', 'antigravity', 'qoder'].includes(body.client)
          ? body.client
          : resolveRequirementClient(item, store.getClient());
        const meta = getClientMeta(targetClient);
        const openUrl = buildThreadOpenUrl(targetClient, item.threadId);
        const searchHint = String(item.threadTitle || `#${item.id} ${item.title}`).trim();
        const copyHintToClipboard = (text) => {
          if (process.platform !== 'darwin' || !text) return false;
          try {
            const p = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
            p.stdin.end(text);
            return true;
          } catch { return false; }
        };

        let opened = openUrl;
        let copiedTitle = false;
        let hint = '';
        if (targetClient === 'qoder') {
          // 点击前先强制扫一次 Qoder 桌面端会话，自动补绑手动新建的会话
          try { autoDiscoverQoderDesktopSessions(store, { force: true }); } catch { /* ignore */ }
          const freshItem = store.get(item.id) || item;
          const profile = getProfile();
          const reqWtDir = join(profile.workspaceRoot, '.worktrees', String(freshItem.id));
          const effCwd = existsSync(reqWtDir) ? reqWtDir : profile.workspaceRoot;
          const desktopCandidate = freshItem.qoderDesktopSessionId || freshItem.threadId || '';
          const desktopInfo = desktopCandidate ? readQoderDesktopSessionInfo(desktopCandidate) : null;

          if (desktopInfo) {
            const res = await focusQoderDesktopSession(rootDir, {
              sessionId: desktopInfo.sessionId,
              title: desktopInfo.title || freshItem.threadTitle || freshItem.title,
            }).catch(() => ({ focused: false }));
            if (!res.focused) {
              await activateQoderDesktopOnly().catch(() => {});
            }
            opened = `qoder-desktop://${desktopInfo.sessionId}`;
            hint = res.focused
              ? `已直达 Qoder 桌面端会话「${desktopInfo.title || freshItem.title}」`
              : `已切到 Qoder 桌面端，请搜索「${desktopInfo.title || freshItem.title}」`;
          } else {
            const qoderProjectsRoot = join(homedir(), '.qoder', 'projects');
            let cliSessionExists = false;
            if (freshItem.threadId && existsSync(qoderProjectsRoot)) {
              try {
                for (const dir of readdirSync(qoderProjectsRoot)) {
                  if (existsSync(join(qoderProjectsRoot, dir, `${freshItem.threadId}.jsonl`))) {
                    cliSessionExists = true;
                    break;
                  }
                }
              } catch { /* ignore */ }
            }
            if (cliSessionExists) {
              const cmd = openQoderCliInTerminal(effCwd, freshItem.threadId);
              opened = cmd;
              copiedTitle = copyHintToClipboard(cmd);
              hint = `已在终端直连 Qoder CLI 原会话（${freshItem.threadId.slice(0, 8)}）`;
            } else {
              // 尚未在 Qoder 桌面端创建会话：纯净激活 Qoder（绝不传目录避免触发附件报错）并复制当前步骤提示词
              const savedDagNodes = store.getDagNodes(freshItem.id);
              const dag = buildDefaultDagState(freshItem, savedDagNodes);
              const activeNodes = DAG_NODES
                .map((m) => dag.nodes[m.key])
                .filter((n) => n && !n.surfaceSkipped && n.status !== 'skipped' && (!n.optional || n.status !== 'pending'));
              const nextNode = activeNodes.find((n) => n.status !== 'done') || activeNodes[0];
              const readyPrompt = nextNode
                ? buildNodeWorkerPrompt(freshItem, nextNode.key, {
                    workspaceRoot: profile.workspaceRoot,
                    wbCliCommand: profile.wbCliCommand,
                    track: freshItem.track || 'fast',
                    deliveryMode: freshItem.deliveryMode || 'fullstack',
                    savedDagNodes,
                  })
                : `${freshItem.title}（#${freshItem.id} · SOM-${freshItem.version || ''}）`;
              await activateQoderDesktopOnly().catch(() => {});
              copiedTitle = copyHintToClipboard(readyPrompt);
              opened = 'qoder-app://';
              hint = `Qoder 桌面端暂无该需求会话：已打开 Qoder，可直接在「批量并行」一键创建或按 ⌘N/Ctrl+N 粘贴已复制的提示词（发送后自动关联）`;
              send(200, {
                ok: true,
                result: {
                  id: freshItem.id,
                  client: targetClient,
                  clientName: meta.name,
                  threadId: null,
                  threadTitle: '',
                  opened,
                  copiedTitle,
                  prompt: readyPrompt,
                  hint,
                },
              });
              return true;
            }
          }
        } else if (targetClient === 'codex') {
          if (process.platform === 'darwin') {
            spawn('open', [openUrl], { detached: true, stdio: 'ignore' }).unref();
          }
          hint = item.threadId ? `已直达 Codex 对应会话` : `已打开 Codex 新建会话`;
        } else {
          if (process.platform === 'darwin') {
            spawn('open', ['-a', meta.appName], { detached: true, stdio: 'ignore' }).unref();
          }
          copiedTitle = copyHintToClipboard(searchHint);
          hint = item.threadId
            ? `已切到 ${meta.name}，并复制会话名「${searchHint}」（⌘V 搜索直达）`
            : `已切到 ${meta.name}，并复制需求标题「${searchHint}」`;
        }
        send(200, {
          ok: true,
          result: {
            id: item.id,
            client: targetClient,
            clientName: meta.name,
            threadId: item.threadId || null,
            threadTitle: item.threadTitle || '',
            opened,
            copiedTitle,
            hint,
          },
        });
        return true;
      }

      const artMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/artifacts$/);
      if (artMatch && req.method === 'GET') {
        const item = store.get(artMatch[1]);
        if (!item) { send(404, { ok: false, error: '未找到需求' }); return true; }
        const profile = getProfile();
        let releaseDoc = null;
        try { releaseDoc = item.version ? getReleaseDoc(store, item.version) : null; } catch { /* ignore */ }
        send(200, {
          ok: true,
          result: collectRequirementDocs({ item, workspaceRoot: profile.workspaceRoot, releaseDoc, rootDir }),
        });
        return true;
      }

      const artFileMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/artifact-file$/);
      if (artFileMatch && req.method === 'GET') {
        const item = store.get(artFileMatch[1]);
        if (!item) { send(404, { ok: false, error: '未找到需求' }); return true; }
        const key = url.searchParams.get('key') || '';
        const profile = getProfile();
        let releaseDoc = null;
        try { releaseDoc = item.version ? getReleaseDoc(store, item.version) : null; } catch { /* ignore */ }
        const fileMeta = resolveRequirementLocalFile({
          item,
          workspaceRoot: profile.workspaceRoot,
          key,
          releaseDoc,
          rootDir,
        });
        if (!fileMeta) {
          send(404, { ok: false, error: '未找到指定本地文档或路径不在允许范围内' });
          return true;
        }
        const wantRaw = url.searchParams.get('raw') === '1';
        const wantDownload = url.searchParams.get('download') === '1';
        if (wantRaw || wantDownload) {
          const buf = readFileSync(fileMeta.path);
          const mime = mimeTypeForExt(fileMeta.ext);
          const headers = {
            'Content-Type': mime,
            'Content-Length': String(buf.length),
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
          };
          if (wantDownload) {
            headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(fileMeta.name)}`;
          }
          res.writeHead(200, headers);
          res.end(buf);
          return true;
        }
        if (fileMeta.kind === 'image' || fileMeta.kind === 'binary') {
          send(200, {
            ok: true,
            result: {
              ...fileMeta,
              content: '',
              truncated: false,
              rawUrl: `/api/v2/requirements/${item.id}/artifact-file?key=${encodeURIComponent(fileMeta.key)}&raw=1`,
              downloadUrl: `/api/v2/requirements/${item.id}/artifact-file?key=${encodeURIComponent(fileMeta.key)}&download=1`,
            },
          });
          return true;
        }
        const MAX_TEXT_BYTES = 512 * 1024;
        const rawBuf = readFileSync(fileMeta.path);
        const truncated = rawBuf.length > MAX_TEXT_BYTES;
        const content = (truncated ? rawBuf.subarray(0, MAX_TEXT_BYTES) : rawBuf).toString('utf8');
        send(200, {
          ok: true,
          result: {
            ...fileMeta,
            content,
            truncated,
            downloadUrl: `/api/v2/requirements/${item.id}/artifact-file?key=${encodeURIComponent(fileMeta.key)}&download=1`,
          },
        });
        return true;
      }

      const logMatch = url.pathname.match(/^\/api\/v2\/sessions\/([a-zA-Z0-9_-]+)\/log$/);
      if (logMatch && req.method === 'GET') {
        send(200, { ok: true, result: { sessionId: logMatch[1], log: workerPool.readLog(logMatch[1]) } });
        return true;
      }

      const stopMatch = url.pathname.match(/^\/api\/v2\/sessions\/([a-zA-Z0-9_-]+)\/stop$/);
      if (stopMatch && req.method === 'POST') {
        assertOrigin();
        send(200, { ok: true, result: workerPool.stopSession(stopMatch[1]) });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/worker-pool/config') {
        assertOrigin();
        const body = await readJsonBody(req);
        send(200, { ok: true, result: workerPool.setMaxConcurrency(body.maxConcurrency) });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/v2/tools/iter-base') {
        const profile = getProfile();
        const xlbWt = join(profile.workspaceRoot, 'scripts', 'xlb-wt.mjs');
        const reposParam = (url.searchParams.get('repos') || 'som,som-mall,xlb_som_web').split(',').map((s) => s.trim()).filter(Boolean);
        const { stdout } = await execFileAsync(process.execPath, [xlbWt, 'iter-base', ...reposParam, '--no-fetch', '--json'], {
          cwd: profile.workspaceRoot,
          timeout: 20000,
          maxBuffer: 8 * 1024 * 1024,
        });
        send(200, JSON.parse(stdout));
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/tools/team-sync') {
        assertOrigin();
        const body = await readJsonBody(req);
        const result = await syncWorkbenchToTeamBoard(store, {
          rootDir,
          id: body.id || null,
          version: body.version || null,
          mode: body.mode || '全栈自闭环(Java+PC/RN)',
        });
        send(200, { ok: true, result });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/tools/copy-image') {
        assertOrigin();
        const body = await readJsonBody(req);
        const target = String(body.path || '').trim();
        if (!target || !existsSync(target)) { send(400, { ok: false, error: '截图路径或目录不存在' }); return true; }
        let inputs = [target];
        try {
          const entries = readdirSync(target).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort();
          if (entries.length) inputs = entries.map((f) => join(target, f));
        } catch { /* single file */ }
        if (inputs.length > 1) {
          const out = join(rootDir, '.local', `clipboard-merged-${Date.now()}.png`);
          const merged = mergeImagesVertically(inputs, out);
          const copied = copyImageToClipboard(merged.outputPath);
          send(200, { ok: true, result: { sourceCount: inputs.length, merged, copied } });
        } else {
          const copied = copyImageToClipboard(inputs[0]);
          send(200, { ok: true, result: { sourceCount: 1, copied } });
        }
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/v2/env/check') {
        send(200, { ok: true, result: await runEnvDoctor() });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/env/install') {
        assertOrigin();
        const body = await readJsonBody(req);
        if (!body.action) { send(400, { ok: false, error: '缺少 action 参数' }); return true; }
        send(200, { ok: true, result: await runEnvInstall(body.action) });
        return true;
      }

      // === V2.1: 跨需求关联性分析（设计前自动识别共享业务域/仓库/潜在冲突）===
      if (req.method === 'POST' && url.pathname === '/api/v2/batch/analyze-relations') {
        assertOrigin();
        const body = await readJsonBody(req);
        const reqIds = Array.isArray(body.requirementIds) ? body.requirementIds.map(String) : [];
        if (reqIds.length < 2) { send(400, { ok: false, error: '请至少勾选 2 个需求进行关联性分析' }); return true; }
        const profile = getProfile();
        const items = reqIds.map((id) => store.get(id)).filter(Boolean);
        const analysis = analyzeBatchRelations(items, profile.workspaceRoot);
        send(200, { ok: true, result: analysis });
        return true;
      }

      // === V2.6: 多需求一键批量并行推进（自动从每个需求当前所处阶段续推，遇待确认/前置阻塞自动停住）===
      if (req.method === 'POST' && url.pathname === '/api/v2/batch/dispatch') {
        assertOrigin();
        const body = await readJsonBody(req);
        const reqIds = Array.isArray(body.requirementIds) ? body.requirementIds.map(String) : [];
        const action = String(body.action || 'auto_continue');
        const executor = ['qoder_desktop', 'qoder_cli', 'copy_prompt'].includes(body.executor) ? body.executor : 'qoder_cli';
        if (!reqIds.length) { send(400, { ok: false, error: '请先勾选至少一个需求' }); return true; }

        const profile = getProfile();
        const selectedItems = reqIds.map((id) => store.get(id)).filter(Boolean);
        const relationCtx = selectedItems.length >= 2
          ? analyzeBatchRelations(selectedItems, profile.workspaceRoot).contextText
          : '';

        const dispatched = [];
        const skipped = [];
        const prompts = [];
        for (const item of selectedItems) {
          const id = item.id;
          const dag = buildDefaultDagState(item, store.getDagNodes(id));
          const activeSessions = store.listSessions(id).filter((s) => s.status === 'running' || s.status === 'queued');
          if (activeSessions.length > 0) {
            skipped.push({ id, title: item.title, reason: '已有后台任务正在运行或排队中，已跳过' });
            continue;
          }

          let nodeKeys = [];
          if (action === 'auto_continue') {
            if (item.category === 'completed' || (dag.summary.total > 0 && dag.summary.done >= dag.summary.total)) {
              skipped.push({ id, title: item.title, reason: '该需求全部细粒度进度已完成' });
              continue;
            }
            const activeNodes = DAG_NODES
              .map((m) => dag.nodes[m.key])
              .filter((n) => n && !n.surfaceSkipped && n.status !== 'skipped' && (!n.optional || n.status !== 'pending'));
            const firstIncomplete = activeNodes.find((n) => n.status !== 'done');
            if (!firstIncomplete) {
              skipped.push({ id, title: item.title, reason: '当前无待推进步骤' });
              continue;
            }
            if (firstIncomplete.status === 'waiting_human') {
              skipped.push({ id, title: item.title, reason: `停留在「${firstIncomplete.shortName}」（待确认/拍板）` });
              continue;
            }
            // 取当前最早未完成阶段中所有依赖已就绪的节点一起并行续推
            const currentStage = firstIncomplete.stage;
            const stageReady = activeNodes.filter(
              (n) => n.stage === currentStage && n.status !== 'done' && n.status !== 'waiting_human' && n.ready,
            );
            nodeKeys = stageReady.length ? stageReady.map((n) => n.key) : [firstIncomplete.key];
          } else if (action === 'prd_review') {
            nodeKeys = ['n1_sync_base', 'n2a_prd_review'].filter((k) => dag.nodes[k]?.status !== 'done');
            if (!nodeKeys.length) nodeKeys = ['n2a_prd_review'];
          } else if (action === 'design_review') {
            if (dag.nodes.n2a_prd_review?.status !== 'done' || dag.nodes.n2b_prd_confirm?.status !== 'done') {
              skipped.push({ id, title: item.title, reason: '前置 PRD 预审或二次确认尚未完成，已停住' });
              continue;
            }
            nodeKeys = ['n3a_design_contract'];
          } else if (action === 'dev_selftest') {
            if (dag.nodes.n2b_prd_confirm?.status !== 'done' || dag.nodes.n3a_design_contract?.status !== 'done') {
              skipped.push({ id, title: item.title, reason: '前置预审或全栈设计尚未完成，已停住' });
              continue;
            }
            nodeKeys = ['n4a_test_cases', 'n5a_dev_java', 'n5b_dev_pc', 'n5c_dev_app']
              .filter((k) => dag.nodes[k] && dag.nodes[k].status !== 'skipped' && !dag.nodes[k].surfaceSkipped);
          } else {
            send(400, { ok: false, error: `不支持的批量动作：${action}` });
            return true;
          }
          const injectRel = nodeKeys.some((k) => ['n1_sync_base', 'n2a_prd_review', 'n3a_design_contract'].includes(k)) ? relationCtx : '';
          if (nodeKeys.some((k) => ['n1_sync_base', 'n2a_prd_review', 'n2b_prd_confirm'].includes(k))) {
            await prefetchCoreProdRefs(profile.workspaceRoot, item.repos || []).catch(() => {});
          }
          const savedDagNodes = store.getDagNodes(id);
          const nodeNames = nodeKeys.map((k) => DAG_NODE_MAP[k]?.shortName || k);
          if (item.threadId) {
            writeXlbSessionContext({
              sessionId: item.threadId,
              reqId: id,
              version: item.version || '',
              nodeKey: nodeKeys[0] || '',
              repos: Array.isArray(item.repos) ? item.repos : [],
              workspaceRoot: profile.workspaceRoot,
            });
          }
          const combinedPrompt = [
            ...nodeKeys.map((nk) => buildNodeWorkerPrompt(item, nk, {
              workspaceRoot: profile.workspaceRoot,
              wbCliCommand: profile.wbCliCommand,
              track: item.track || 'fast',
              deliveryMode: item.deliveryMode || 'fullstack',
              savedDagNodes,
            })),
            injectRel ? `## 同迭代跨需求关联与防冲突上下文\n${injectRel}` : '',
          ].filter(Boolean).join('\n\n---\n\n');

          prompts.push({
            id,
            title: item.title,
            version: item.version || '',
            nodeKeys,
            nodeNames,
            prompt: combinedPrompt,
          });

          if (executor === 'copy_prompt') {
            dispatched.push({
              id,
              title: item.title,
              via: 'copy_prompt',
              threadId: item.threadId || null,
              nodeKeys,
              nodeNames,
              sessionCount: 0,
            });
            continue;
          }

          // 阶段 5 全栈联合审查（n6_code_review）：直接走 Mac 工作台同款 OCR 确定性审查包 + qodercli (GLM-5.4) 独立只读审查机制
          if (nodeKeys.length === 1 && nodeKeys[0] === 'n6_code_review' && probeOcrRuntime().readyForQoderDelegate) {
            const sessId = `s-ocr-review-${id}-${Date.now().toString(36)}`;
            const artifactDir = resolveReqArtifactDir(profile.workspaceRoot, item.version, id);
            store.upsertSession({
              sessionId: sessId,
              requirementId: id,
              role: 'review',
              nodeKey: 'n6_code_review',
              client: 'qoder_cli',
              workspacePath: profile.workspaceRoot,
              status: 'running',
              prompt: combinedPrompt,
              summary: '正在通过 OCR + qodercli (GLM-5.4) 执行独立只读代码审查…',
              startedAt: new Date().toISOString(),
            });
            store.upsertDagNode(id, 'n6_code_review', {
              status: 'running',
              evidence: 'OCR + qodercli (GLM-5.4) 独立代码审查执行中…',
            });
            broadcast('snapshot_dirty', { reason: 'ocr_review_started', id });
            runQoderOcrReview(item, { rootDir, artifactDir })
              .then((rev) => {
                const outText = String(rev.output || '');
                const hasBlocking = /\b(critical|high)\b/i.test(outText) && !/critical\s*[:：]\s*0/i.test(outText) && !/无\s*(critical|high|高危|阻塞)/i.test(outText);
                const finalStatus = rev.executed ? (hasBlocking ? 'waiting_human' : 'done') : 'waiting_human';
                const ev = rev.executed
                  ? (hasBlocking
                    ? `qodercli (GLM-5.4) 审查完成（${rev.totalReviewable} 文件），发现待确认高危/关键项，请查看 04-code-review.md`
                    : `qodercli (GLM-5.4) + OCR 全栈审查通过（${rev.totalReviewable} 文件，耗时 ${Math.round((rev.elapsedMs || 0) / 1000)}s），报告已落盘 04-code-review.md`)
                  : (rev.skippedReason || '未检测到待审代码变更');
                store.upsertDagNode(id, 'n6_code_review', { status: finalStatus, evidence: ev, artifactPath: rev.artifactPath || rev.resultPath || null });
                store.upsertSession({
                  sessionId: sessId,
                  requirementId: id,
                  role: 'review',
                  nodeKey: 'n6_code_review',
                  client: 'qoder_cli',
                  workspacePath: rev.primaryRepoPath || profile.workspaceRoot,
                  status: 'done',
                  summary: ev,
                  finishedAt: new Date().toISOString(),
                });
                broadcast('snapshot_dirty', { reason: 'ocr_review_finished', id });
              })
              .catch((revErr) => {
                const msg = `qodercli OCR 审查异常：${revErr.message}`;
                store.upsertDagNode(id, 'n6_code_review', { status: 'failed', evidence: msg });
                store.upsertSession({
                  sessionId: sessId,
                  requirementId: id,
                  role: 'review',
                  nodeKey: 'n6_code_review',
                  client: 'qoder_cli',
                  workspacePath: profile.workspaceRoot,
                  status: 'failed',
                  summary: msg,
                  finishedAt: new Date().toISOString(),
                });
                broadcast('snapshot_dirty', { reason: 'ocr_review_failed', id });
              });
            dispatched.push({
              id,
              title: item.title,
              via: 'qodercli_ocr_review',
              threadId: sessId,
              nodeKeys,
              nodeNames,
              sessionCount: 1,
            });
            continue;
          }

          if (executor === 'qoder_desktop') {
            try {
              const desktopCandidate = item.qoderDesktopSessionId || item.threadId || '';
              const existingDesktopId = desktopCandidate && isQoderDesktopSession(desktopCandidate) ? desktopCandidate : '';
              const matchedBackendWs = resolveBackendWorkspaceForItem(item);
              const sentRes = await sendPromptToQoderDesktop(rootDir, {
                prompt: combinedPrompt,
                sessionId: existingDesktopId,
                title: item.threadTitle || item.title,
                workspace: matchedBackendWs?.name || '',
              });
              const boundSid = sentRes.sessionId || existingDesktopId || null;
              if (boundSid) {
                const isSameSession = boundSid === existingDesktopId;
                store.rebindRequirementThread(id, {
                  threadId: boundSid,
                  threadClient: 'qoder',
                  threadSurface: 'desktop',
                  // 首次创建定名后，续发同一会话不再重命名
                  threadTitle: isSameSession && item.threadTitle ? item.threadTitle : item.title,
                });
              }
              const sessId = `s-desktop-${id}-${nodeKeys[0]}-${Date.now().toString(36)}`;
              store.upsertSession({
                sessionId: sessId,
                requirementId: id,
                role: DAG_NODE_MAP[nodeKeys[0]]?.role || 'clarify',
                nodeKey: nodeKeys[0],
                client: 'qoder_desktop',
                workspacePath: profile.workspaceRoot,
                status: 'done',
                prompt: combinedPrompt,
                summary: sentRes.created
                  ? `已在 Qoder 桌面端新建会话并发送 → ${nodeNames.join(' + ')}`
                  : `已在 Qoder 桌面端原会话续发 → ${nodeNames.join(' + ')}`,
                finishedAt: new Date().toISOString(),
              });
              for (const nk of nodeKeys) {
                store.upsertDagNode(id, nk, {
                  status: 'running',
                  evidence: `已直发 Qoder 桌面端会话${boundSid ? ` (${boundSid.slice(0, 8)})` : ''}`,
                });
              }
              dispatched.push({
                id,
                title: item.title,
                via: sentRes.created ? 'qoder_desktop_new' : 'qoder_desktop_resume',
                threadId: boundSid,
                nodeKeys,
                nodeNames,
                sessionCount: 1,
              });
            } catch (desktopErr) {
              skipped.push({ id, title: item.title, reason: `Qoder 桌面端发送失败（提示词已生成在下方可直接复制）：${desktopErr.message}` });
            }
            continue;
          }

          const resolvedClient = resolveRequirementClient(item, store.getClient());

          // 若该需求已绑定 Codex 会话且桌面桥可用，直接把下一步提示词发进原 Codex 会话
          if (resolvedClient === 'codex' && item.threadId && typeof bridge?.send === 'function') {
            try {
              await bridge.send(item.threadId, combinedPrompt);
              for (const nk of nodeKeys) {
                store.upsertDagNode(id, nk, { status: 'running', evidence: `已直发 Codex 原会话 (${item.threadId.slice(0, 8)})` });
              }
              dispatched.push({ id, title: item.title, via: 'codex_thread', threadId: item.threadId, nodeKeys, nodeNames, sessionCount: 1 });
              continue;
            } catch {
              // Codex 桌面桥未连接时自动回退到 Qoder CLI 续推（不覆盖原 Codex 绑定）
            }
          }

          const preserveBinding = Boolean(item.threadId && item.threadClient !== 'qoder');
          const sessions = workerPool.dispatchRequirementContinue(item, nodeKeys, { extraContext: injectRel, preserveBinding });
          const refreshedItem = store.get(id);
          dispatched.push({
            id,
            title: item.title,
            via: item.threadClient === 'qoder' && item.threadId ? 'qoder_resume' : 'qoder_new_session',
            threadId: refreshedItem?.threadId || null,
            nodeKeys,
            nodeNames,
            sessionCount: sessions.length,
          });
        }
        broadcast('snapshot_dirty', { reason: 'batch_dispatch', action, count: dispatched.length });
        send(200, { ok: true, result: { action, executor, count: dispatched.length, dispatched, skipped, prompts, relationIncluded: Boolean(relationCtx), workerPool: workerPool.getStatus() } });
        return true;
      }

      // === V2.6: 自动识别或手动设置需求涉及端（PRD 分析结果 > 手动 > 飞书/轻舟 MCP）===
      const surfaceMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/detect-surfaces$/);
      if (surfaceMatch && req.method === 'POST') {
        assertOrigin();
        const id = surfaceMatch[1];
        const body = await readJsonBody(req);
        if (body.surfaces && typeof body.surfaces === 'object') {
          const appFlag = Boolean(body.surfaces.app ?? body.surfaces.rn);
          const detectedSurfaces = {
            java: Boolean(body.surfaces.java),
            pc: Boolean(body.surfaces.pc),
            rn: appFlag,
            app: appFlag,
            source: body.surfaces.source || 'manual',
          };
          store.setRequirementMeta(id, { detectedSurfaces });
          broadcast('snapshot_dirty', { reason: 'surfaces_manual', id });
          send(200, { ok: true, result: { id, detectedSurfaces } });
          return true;
        }
        const item = store.get(id);
        const profile = getProfile();
        const art = item ? listArtifactsForReq(profile.workspaceRoot, item.version, item.id) : { files: [] };
        const clarifyText = art.files
          .filter((f) => /01-clarify|02-design/i.test(f.name))
          .map((f) => f.preview)
          .join('\n');
        let detectedSurfaces = null;
        if (clarifyText.trim()) {
          detectedSurfaces = inferSurfacesFromAnalysisText(clarifyText, { repos: item?.repos || [], title: item?.title || '' });
        }
        if (!detectedSurfaces) {
          try {
            const data = await meegleFetchFn(id, { projectKey: 'xlb' });
            const meegleS = detectSurfacesFromMeegleData(data);
            detectedSurfaces = { ...meegleS, app: Boolean(meegleS.rn) };
          } catch (meegleErr) {
            if (typeof efficiencyClientFactory === 'function' || hasEfficiencyPat()) {
              const synced = await syncQingzhouContext(getEfficiencyClient(), { requirementId: id, store, apply: true });
              detectedSurfaces = synced.detectedSurfaces || detectSurfacesFromItem(store.get(id) || {});
            } else {
              throw meegleErr;
            }
          }
        }
        store.setRequirementMeta(id, { detectedSurfaces });
        broadcast('snapshot_dirty', { reason: 'surfaces_detected', id });
        send(200, { ok: true, result: { id, detectedSurfaces } });
        return true;
      }

      // === V2.9 (M4): 剧本级环境体检探针 (doctor --for <playbook>) ===
      if (req.method === 'GET' && url.pathname === '/api/v2/env/doctor-for') {
        const playbook = url.searchParams.get('playbook') || 'review';
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const result = await runPlaybookDoctor(playbook, { force });
        send(200, { ok: true, result });
        return true;
      }

      // === V2.9 (M4): 双盲多模型评审 (wb interrogate) ===
      const interrogateMatch = url.pathname.match(/^\/api\/v2\/requirements\/([a-z0-9-]+)\/interrogate$/);
      if (interrogateMatch && req.method === 'POST') {
        assertOrigin();
        const id = interrogateMatch[1];
        const item = store.get(id);
        if (!item) { send(404, { ok: false, error: '未找到需求' }); return true; }
        const body = await readJsonBody(req);
        const profile = getProfile();
        const result = await runBlindInterrogate(item, {
          rootDir,
          workspaceRoot: profile.workspaceRoot,
          model: body.model || '',
          baseRef: body.baseRef || 'origin/prod',
          dryRun: body.dryRun === true,
        });
        if (!body.dryRun && result.executed) {
          const ev = `双盲盲评完成（共识必改 ${result.consensus_must_fix.length} / 争议待拍板 ${result.disputed_decisions.length}），产物 ${result.resultPath || result.packetPath}`;
          store.upsertDagNode(id, 'n6_code_review', {
            status: result.consensus_must_fix.length > 0 ? 'waiting_human' : 'done',
            evidence: ev,
            artifactPath: result.resultPath || result.packetPath || null,
          });
          broadcast('snapshot_dirty', { reason: 'interrogate_finished', id });
        }
        send(200, { ok: true, result });
        return true;
      }

      // === V2.9 (M4): 夜间只读批量（L1 autonomous）启停、实时状态与晨报 ===
      const resolveNightVersion = (explicitVersion) => {
        const v = String(explicitVersion || '').trim();
        if (v && v !== 'all') return v;
        const iters = listIterations(store.list());
        return iters[0]?.version || '';
      };

      if (req.method === 'GET' && url.pathname === '/api/v2/batch/night/status') {
        const profile = getProfile();
        const version = resolveNightVersion(url.searchParams.get('version'));
        const status = readNightShiftStatus(profile.workspaceRoot, version);
        send(200, { ok: true, result: status });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/batch/night') {
        assertOrigin();
        const body = await readJsonBody(req);
        const profile = getProfile();
        const stage = String(body.stage || 'prd_review').trim();
        if (stage !== 'prd_review' && stage !== 'design') {
          send(400, { ok: false, error: `夜间无人值守 L1 仅允许只读阶段（prd_review / design），拒绝执行：${stage}` });
          return true;
        }
        const version = resolveNightVersion(body.version);
        if (!version) {
          send(400, { ok: false, error: '请先选择迭代版本再启动夜间 L1 批次' });
          return true;
        }
        const currentStatus = readNightShiftStatus(profile.workspaceRoot, version);
        if (currentStatus.running) {
          send(409, { ok: false, error: `迭代 ${version} 已有运行中的夜间批次（PID ${currentStatus.watcherPid}）`, result: currentStatus });
          return true;
        }
        const batchScript = resolveXlbBatchScript(profile.workspaceRoot, rootDir);
        if (!batchScript) {
          send(500, { ok: false, error: '未找到 scripts/xlb-batch.mjs，请先安装或同步 xlb-ai-kit' });
          return true;
        }
        const iterDir = join(profile.workspaceRoot, 'iterations', version);
        mkdirSync(iterDir, { recursive: true });
        const manifestPath = join(iterDir, 'batch-manifest.json');
        const reqIds = Array.isArray(body.requirementIds) ? body.requirementIds.map((x) => String(x).trim()).filter(Boolean) : [];
        if (!existsSync(manifestPath) || reqIds.length > 0) {
          const initArgs = [batchScript, 'init', '--version', version];
          if (reqIds.length > 0) initArgs.push('--ids', reqIds.join(','));
          else initArgs.push('--from-workbench');
          await execFileAsync(process.execPath, initArgs, {
            cwd: profile.workspaceRoot,
            timeout: 30000,
            env: { ...process.env, XLB_LINE_ROOT: profile.workspaceRoot },
          });
        }
        const concurrency = Math.max(1, Math.min(5, Number(body.concurrency || 2)));
        const budgetMinutes = Math.max(15, Math.min(720, Number(body.budgetMinutes || 180)));
        const until = String(body.until || '08:00').trim();
        const autoArgs = [
          batchScript,
          'autonomous',
          '--version', version,
          '--stage', stage,
          '--concurrency', String(concurrency),
          '--budget-minutes', String(budgetMinutes),
          '--until', until,
          '--interval-sec', String(Math.max(15, Number(body.intervalSec || 60))),
        ];
        const logFile = join(iterDir, 'autonomous-watch.log');
        const outFd = openSync(logFile, 'a');
        const child = spawn(process.execPath, autoArgs, {
          cwd: profile.workspaceRoot,
          detached: true,
          stdio: ['ignore', outFd, outFd],
          env: { ...process.env, XLB_LINE_ROOT: profile.workspaceRoot },
        });
        child.unref();

        // 立即写初始 autonomous-meta.json（含 watcherPid），供前端秒级展示心跳
        const metaPath = join(iterDir, 'autonomous-meta.json');
        let existingMeta = {};
        if (existsSync(metaPath)) {
          try { existingMeta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch { existingMeta = {}; }
        }
        const initialMeta = {
          ...existingMeta,
          version,
          stage,
          watcherPid: child.pid,
          startedAt: new Date().toISOString(),
          budgetMinutes,
          deadline: until,
          finishedAt: null,
          finishReason: null,
          circuit: { tripped: false, reason: null, consecutiveFailures: 0 },
          events: [
            ...(Array.isArray(existingMeta.events) ? existingMeta.events.slice(-20) : []),
            { at: new Date().toISOString(), type: 'started_from_web', message: `Web 工作台启动夜间 L1 (${stage}, 并发=${concurrency}, 预算=${budgetMinutes}m, 截止=${until})` },
          ],
        };
        writeFileSync(metaPath, `${JSON.stringify(initialMeta, null, 2)}\n`, 'utf8');

        const nextStatus = readNightShiftStatus(profile.workspaceRoot, version);
        broadcast('night_status', nextStatus);
        send(200, { ok: true, result: { started: true, version, stage, pid: child.pid, logFile, status: nextStatus } });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/v2/batch/night/stop') {
        assertOrigin();
        const body = await readJsonBody(req);
        const profile = getProfile();
        const version = resolveNightVersion(body.version);
        if (!version) {
          send(400, { ok: false, error: '缺少迭代版本' });
          return true;
        }
        const st = readNightShiftStatus(profile.workspaceRoot, version);
        let stopped = false;
        if (st.watcherPid && pidAlive(st.watcherPid)) {
          try {
            process.kill(st.watcherPid, 'SIGTERM');
            stopped = true;
          } catch { /* ignore */ }
        }
        const metaPath = join(profile.workspaceRoot, 'iterations', version, 'autonomous-meta.json');
        if (existsSync(metaPath)) {
          try {
            const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
            meta.finishedAt = new Date().toISOString();
            meta.finishReason = 'stopped_by_user';
            meta.events = [...(meta.events || []), { at: meta.finishedAt, type: 'stopped_by_user', message: '用户在 Web 工作台手动停止夜间批次' }];
            writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
          } catch { /* ignore */ }
        }
        const batchScript = resolveXlbBatchScript(profile.workspaceRoot, rootDir);
        if (batchScript && existsSync(join(profile.workspaceRoot, 'iterations', version, 'batch-manifest.json'))) {
          try {
            await execFileAsync(process.execPath, [batchScript, 'report', '--version', version], {
              cwd: profile.workspaceRoot,
              timeout: 30000,
              env: { ...process.env, XLB_LINE_ROOT: profile.workspaceRoot },
            });
          } catch { /* best-effort report */ }
        }
        const after = readNightShiftStatus(profile.workspaceRoot, version);
        broadcast('night_status', after);
        send(200, { ok: true, result: { stopped, pid: st.watcherPid, status: after } });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/v2/night-report') {
        const profile = getProfile();
        const version = resolveNightVersion(url.searchParams.get('version'));
        const forceGenerate = url.searchParams.get('generate') === '1';
        if (!version) {
          send(200, { ok: true, result: { version: '', exists: false, content: '', files: [] } });
          return true;
        }
        let files = listNightReportFiles(profile.workspaceRoot, version);
        if ((forceGenerate || files.length === 0) && existsSync(join(profile.workspaceRoot, 'iterations', version, 'batch-manifest.json'))) {
          const batchScript = resolveXlbBatchScript(profile.workspaceRoot, rootDir);
          if (batchScript) {
            try {
              await execFileAsync(process.execPath, [batchScript, 'report', '--version', version], {
                cwd: profile.workspaceRoot,
                timeout: 30000,
                env: { ...process.env, XLB_LINE_ROOT: profile.workspaceRoot },
              });
              files = listNightReportFiles(profile.workspaceRoot, version);
            } catch { /* keep existing */ }
          }
        }
        const latest = files[0] || null;
        let content = '';
        if (latest && existsSync(latest.path)) {
          try { content = readFileSync(latest.path, 'utf8'); } catch { content = ''; }
        }
        send(200, {
          ok: true,
          result: {
            version,
            exists: Boolean(latest),
            fileName: latest?.name || null,
            filePath: latest?.path || null,
            updatedAt: latest?.updatedAt || null,
            content,
            files: files.slice(0, 10).map((f) => ({ name: f.name, updatedAt: f.updatedAt })),
          },
        });
        return true;
      }

      // === V2.1: 通用迭代新增/变更 Path 每日使用与验证报告 ===
      if (req.method === 'GET' && url.pathname === '/api/v2/reports/path-usage') {
        const repos = (url.searchParams.get('repos') || 'som,som-mall').split(',').map((s) => s.trim()).filter(Boolean);
        const namespace = url.searchParams.get('namespace') || 'som';
        const pathPrefix = url.searchParams.get('pathPrefix') || namespace;
        const version = url.searchParams.get('version') || '';
        const targetRef = url.searchParams.get('targetRef') || 'AUTO_ITER';
        const report = await generateDailyPathReport({ repos, namespace, pathPrefix, version, targetRef });
        automation.lastDailyReport = { date: report.date, totalCount: report.totalCount, savedPath: report.savedPath };
        persistAutomation();
        send(200, { ok: true, result: report });
        return true;
      }

      // === V2.1: 定时拉坚果用例 & 每日报告自动化开关（持久化到 SQLite settings）===
      if (req.method === 'POST' && url.pathname === '/api/v2/automation/config') {
        assertOrigin();
        const body = await readJsonBody(req);
        if (typeof body.nutPollEnabled === 'boolean') automation.nutPollEnabled = body.nutPollEnabled;
        if (typeof body.dailyReportEnabled === 'boolean') automation.dailyReportEnabled = body.dailyReportEnabled;
        persistAutomation();
        send(200, { ok: true, result: automation });
        return true;
      }

      send(404, { ok: false, error: '未知 V2 API 路径' });
      return true;
    } catch (err) {
      send(err.status || 500, { ok: false, error: err.message || 'V2 API 执行失败' });
      return true;
    }
  }

  return { handle, workerPool, buildV2Snapshot };
}
