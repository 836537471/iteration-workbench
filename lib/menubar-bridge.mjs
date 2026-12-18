import net from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Continuation, ContinuationError, buildContinuePrompt } from './continuation.mjs';
import { RequirementRefresh } from './requirement-refresh.mjs';
import { ChromeRequirementReader } from './chrome-requirements.mjs';
import {
  DEFAULT_EFFICIENCY_MCP_URL,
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
import { writeXlbSessionContext } from './session-context.mjs';
import { getProfile } from './profile.mjs';
import { buildDefaultDagState, DAG_NODES, projectDagToLegacySteps, VALID_NODE_STATUSES } from './dag-workflow.mjs';
import { buildNodeWorkerPrompt } from './worker-pool.mjs';
import { collectRequirementDocs, resolveRequirementLocalFile } from './requirement-docs.mjs';
import {
  activateQoderDesktopOnly,
  autoDiscoverQoderDesktopSessions,
  focusQoderDesktopSession,
  readQoderSessionHealthBatch,
  sendPromptToQoderDesktop,
} from './qoder-desktop.mjs';
import { MultiClientActivityReader } from './client-activity.mjs';
import { DesktopBridge } from './desktop-bridge.mjs';
import { DELIVERY_MODE_META, SCOPE, normalizeDeliveryMode, normalizeSurfaces, summarizeProgress } from './workflow.mjs';
import { listIterations } from './iterations.mjs';
import { ConversationDrafts } from './conversation-drafts.mjs';
import { runRepoPreflight } from './repo-preflight.mjs';
import { prepareRequirementReview, probeOcrRuntime } from './code-review.mjs';
import { checkWorkbenchUpdate, readSelfUpdateStatus, startSelfUpdate } from './self-update.mjs';
import { clearTestToken, readTestTokenSummary, writeTestToken } from './test-token.mjs';
import { applyQingzhouLane, disableQingzhouLane, readQingzhouLaneSummary } from './qingzhou-lane.mjs';
import {
  buildReleaseSummary,
  completeRequirementManually,
  reopenRequirementManually,
  updateReleaseMeta,
} from './release-ops.mjs';
import { executeWorktreeCleanup, scanCleanupCandidates } from './worktree-cleanup.mjs';
import { analyzeAndApplyReleasePrep } from './release-analyzer.mjs';
import { getReleaseDoc, syncIterationReleaseDoc } from './release-doc.mjs';
import {
  getReleaseMonitor,
  setupIterationReleaseMonitor,
  toggleIterationReleaseMonitor,
} from './release-monitor.mjs';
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
import {
  bindIterationScheduleThread,
  listIterationSchedules,
  prepareIterationScheduleLaunch,
  reconcileIterationSchedules,
  saveIterationSchedule,
  updateIterationScheduleStatus,
} from './iteration-scheduler.mjs';
import {
  getClientMeta,
  isClientId,
  normalizeClientId,
  probeClients,
  resolveRequirementClient,
} from './client-providers.mjs';

// Local Unix IPC only. It accepts fixed actions, never shell commands or prompts.
export function createMenuBridge({
  store,
  rootDir = process.cwd(),
  bridge = new DesktopBridge(),
  requirementReader = createDefaultRequirementReader({ chromeReader: new ChromeRequirementReader() }),
  activityReader = new MultiClientActivityReader(),
  usageReader,
  draftReader,
  preflightReader = runRepoPreflight,
  reviewPreparer = prepareRequirementReview,
  ocrProber = probeOcrRuntime,
  updateChecker = checkWorkbenchUpdate,
  updateStarter = startSelfUpdate,
  updateStatusReader = readSelfUpdateStatus,
  clientProber = probeClients,
  releaseDocSyncer = syncIterationReleaseDoc,
  releaseMonitorSetup = setupIterationReleaseMonitor,
  releaseMonitorToggle = toggleIterationReleaseMonitor,
  testTokenPath = '.local/test-token.json',
  qingzhouLanePath = '.local/qingzhou-lane.json',
  qingzhouLaneWhistle = undefined,
  token = randomBytes(32).toString('hex'),
} = {}) {
  const continuation = new Continuation(store, bridge, { activityReader });
  const refresh = new RequirementRefresh(store, requirementReader);
  const drafts = new ConversationDrafts(store, bridge, { reader: draftReader });
  const sockets = new Set();
  const docsCache = new Map();
  const snapshot = () => {
    try { autoDiscoverQoderDesktopSessions(store); } catch { /* ignore */ }
    const profile = getProfile();
    const workspaceRoot = profile.workspaceRoot || '';
    const rawItems = store.list();
    const qoderHealthMap = (() => {
      try {
        const sids = rawItems
          .filter((it) => it.threadId && resolveRequirementClient(it, store.getClient()) === 'qoder')
          .map((it) => it.threadId);
        return readQoderSessionHealthBatch(sids);
      } catch {
        return new Map();
      }
    })();
    const releaseDocCache = new Map();
    const getCachedReleaseDoc = (ver) => {
      if (!ver) return null;
      if (releaseDocCache.has(ver)) return releaseDocCache.get(ver);
      let doc = null;
      try { doc = getReleaseDoc(store, ver, { rootDir }); } catch { doc = null; }
      releaseDocCache.set(ver, doc);
      return doc;
    };
    const nowMs = Date.now();
    const items = rawItems.map((item) => {
      const savedDagNodes = typeof store.getDagNodes === 'function' ? store.getDagNodes(item.id) : {};
      const hasSavedDagNodes = Object.keys(savedDagNodes || {}).length > 0;
      const dag = buildDefaultDagState(item, savedDagNodes);
      const visibleNodes = DAG_NODES
        .map((def) => ({ ...def, ...(dag.nodes?.[def.key] || {}) }))
        .filter((n) => !n.surfaceSkipped);
      const currentNode = visibleNodes.find((n) => n.status === 'blocked_external')
        || visibleNodes.find((n) => n.status === 'waiting_human')
        || visibleNodes.find((n) => n.status === 'running')
        || visibleNodes.find((n) => n.status === 'pending' || n.status === 'failed')
        || visibleNodes[visibleNodes.length - 1]
        || null;
      const syncedSteps = projectDagToLegacySteps(dag, item.steps, hasSavedDagNodes);
      const cacheKey = `${item.id}:${item.version}`;
      const cachedDocs = docsCache.get(cacheKey);
      let docs;
      if (cachedDocs && (nowMs - cachedDocs.at) < 15000) {
        docs = cachedDocs.value;
      } else {
        docs = collectRequirementDocs({
          item,
          workspaceRoot,
          releaseDoc: getCachedReleaseDoc(item.version),
          rootDir,
        });
        docsCache.set(cacheKey, { at: nowMs, value: docs });
      }
      // 仅瘦身 IPC 传输体积（数据库原始记录保持完整不动），移除 Swift UI 未解码的历史大块字段
      const {
        scopeAudit: _sa,
        documentWalkthrough: _dw,
        confirmationDecisions: _cd,
        confirmationTable: _ct,
        productionObservationHistory: _poh,
        performanceInvestigation: _pi,
        ...slimItem
      } = item;
      return {
        ...slimItem,
        steps: syncedSteps,
        ...(hasSavedDagNodes && currentNode ? {
          currentStep: `阶段 ${currentNode.stage} · ${currentNode.name}`,
          nextAction: currentNode.evidence || currentNode.gateHint || slimItem.nextAction,
          attention: (currentNode.status === 'waiting_human' || currentNode.status === 'blocked_external' || currentNode.status === 'blocked')
            ? (currentNode.evidence || currentNode.gateHint || '')
            : '',
          statusLabel: currentNode.status === 'blocked_external'
            ? '外部阻塞'
            : (currentNode.status === 'waiting_human'
              ? '等你确认'
              : (currentNode.status === 'blocked'
                ? '已阻塞'
                : (currentNode.status === 'running' ? '进行中' : '推进中'))),
        } : {}),
        prdReview: normalizeStoredPrdReview(item.prdReview),
        sessionHealth: (item.threadId && resolveRequirementClient(item, store.getClient()) === 'qoder')
          ? (qoderHealthMap.get(item.threadId) || null)
          : null,
        dagSummary: {
          done: dag.summary.done,
          total: dag.summary.total,
          currentNodeKey: currentNode?.key || null,
          currentNodeName: currentNode?.name || null,
          currentNodeStage: currentNode?.stage || null,
          currentNodeStatus: currentNode?.status || null,
          currentNodeSkippable: Boolean(currentNode?.skippable),
          nodes: visibleNodes.map((n) => ({
            key: n.key,
            stage: n.stage,
            name: n.name,
            shortName: n.shortName,
            status: n.status,
            skippable: Boolean(n.skippable),
            evidence: n.evidence ? String(n.evidence).slice(0, 180) : null,
            gateHint: n.key === currentNode?.key ? (n.gateHint || null) : null,
          })),
        },
        feishuDocs: docs.feishuDocs.map((d) => ({
          url: d.url,
          category: d.category,
          label: d.label,
          badge: d.badge,
          source: d.source,
        })),
        localDocs: docs.localDocs.map((d) => ({
          key: d.key,
          name: d.name,
          title: d.title,
          group: d.group,
          groupLabel: d.groupLabel,
          repo: d.repo,
          ext: d.ext,
          kind: d.kind,
          size: d.size,
          mtimeMs: d.mtimeMs,
          relPath: d.relPath,
          path: d.path,
        })),
      };
    });
    const activeClient = store.getClient();
    const clients = clientProber();
    const mcpEfficiencyConfigured = hasEfficiencyPat();
    let mcpObservabilityConfigured = false;
    try {
      const qoderCfg = join(homedir(), '.qoder', 'settings.json');
      if (existsSync(qoderCfg)) {
        const raw = readFileSync(qoderCfg, 'utf8');
        if (raw.includes('observability-mcp')) mcpObservabilityConfigured = true;
      }
    } catch { /* ignore */ }
    return {
      scope: SCOPE,
      activeClient,
      clients,
      mcp: {
        efficiency: {
          configured: mcpEfficiencyConfigured,
          endpoint: DEFAULT_EFFICIENCY_MCP_URL,
          label: mcpEfficiencyConfigured ? '轻舟 MCP 已配置' : '轻舟 MCP 未配置 PAT',
        },
        observability: {
          configured: mcpObservabilityConfigured,
          endpoint: 'https://observability-mcp.xlbsoft.com/mcp',
          label: mcpObservabilityConfigured ? '观测 MCP 已配置' : '观测 MCP 未配置',
        },
      },
      iterations: listIterations(items),
      items,
      counts: summarizeProgress(items),
      timestamps: store.timestamps(),
      testToken: readTestTokenSummary(testTokenPath),
      qingzhouLane: readQingzhouLaneSummary(qingzhouLanePath),
      ocr: ocrProber(),
      selfUpdate: updateStatusReader(rootDir),
      activity: activityReader.read(items, activeClient),
      usage: usageReader?.read(items),
      requirementRefresh: refresh.state,
      drafts: drafts.snapshot(),
      schedules: reconcileIterationSchedules(store, draftReader),
      continuations: Object.fromEntries(items.map((item) => {
        const state = continuation.state(item.id);
        return [item.id, state ? JSON.parse(state) : null];
      })),
    };
  };
  async function dispatch(input) {
    if (!input || input.token !== token) return { ok: false, code: 'UNAUTHORIZED', error: '本地连接未授权。' };
    const allowed = {
      health: [],
      snapshot: [],
      checkClient: ['client'],
      setClient: ['client'],
      setTestToken: ['testToken'],
      setQingzhouLane: ['input', 'enabled', 'services'],
      setDeliveryProfile: ['id', 'deliveryMode', 'surfaces'],
      savePrdReview: ['id', 'prdUrl', 'pmName', 'pmOpenId', 'chatId', 'chatName'],
      syncPrdComments: ['id', 'prdUrl'],
      addPrdComment: ['id', 'prdUrl', 'blockId', 'quote', 'tag', 'problem', 'suggestion', 'mentionPm', 'dryRun'],
      replyPrdComment: ['id', 'commentId', 'text'],
      resolvePrdComment: ['id', 'commentId', 'confirmNote'],
      notifyPrdPm: ['id', 'pmName', 'pmOpenId', 'chatId', 'groupName', 'extraMessage', 'dryRun'],
      prdAiPrompt: ['id'],
      refreshRequirements: [],
      prompt: ['id'],
      preflight: ['id'],
      prepareReview: ['id', 'from', 'workspace', 'background'],
      checkUpdate: ['fetch'],
      runSelfUpdate: ['force'],
      continue: ['id', 'requestId'],
      createDraft: ['id', 'requestId', 'client'],
      draftOpened: ['id', 'requestId'],
      cancelDraft: ['id'],
      manualComplete: ['id', 'reason', 'note'],
      reopenRequirement: ['id'],
      updateReleaseMeta: ['id', 'patch'],
      analyzeReleasePrep: ['id', 'version', 'overwrite', 'generateDoc'],
      releaseSummary: ['version'],
      setupReleaseMonitor: ['version', 'botId', 'chatId', 'includeDataVerify', 'intervalMinutes', 'recreateChat', 'activateNow'],
      toggleReleaseMonitor: ['version', 'enabled', 'stage'],
      scanCleanup: ['id'],
      runCleanup: ['id', 'worktrees', 'branches'],
      saveIterationSchedule: ['version', 'startDate', 'endDate', 'excludedDates', 'totalDays', 'totalHours', 'tailDays'],
      launchIterationSchedule: ['version', 'client'],
      bindIterationSchedule: ['version', 'threadId', 'client', 'title'],
      updateIterationScheduleStatus: ['version', 'status', 'note'],
      importFeishuRequirement: ['input'],
      readLocalDoc: ['id', 'key'],
      openQoderSession: ['id'],
      updateDagNode: ['id', 'nodeKey', 'status', 'evidence'],
      dispatchNodeToQoder: ['id', 'nodeKey', 'copyOnly'],
      deployQingzhouTest: ['id', 'service', 'skipDev', 'skipMerge'],
      syncQingzhouMcp: ['id'],
      queryQingzhouDeployStatus: ['id', 'service'],
      checkMcpHealth: [],
    };
    if (!Object.hasOwn(allowed, input.action) || Object.keys(input).some((key) => !['token', 'action', ...allowed[input.action]].includes(key))) {
      return { ok: false, code: 'INVALID_REQUEST', error: '不支持的菜单栏操作。' };
    }
    try {
      let result;
      switch (input.action) {
        case 'health':
          result = { pid: process.pid, transport: 'local-unix', version: '1.1', activeClient: store.getClient() };
          break;
        case 'snapshot':
          result = snapshot();
          break;
        case 'setClient': {
          if (!isClientId(input.client)) throw new ContinuationError('INVALID_REQUEST', '仅支持选择 Codex、Antigravity 或 Qoder。', 400);
          const activeClient = store.setClient(input.client);
          result = { activeClient, clients: clientProber() };
          break;
        }
        case 'setTestToken': {
          if (typeof input.testToken !== 'string') throw new ContinuationError('INVALID_REQUEST', '测试环境 Token 格式错误。', 400);
          const trimmed = input.testToken.trim();
          const summary = trimmed ? writeTestToken(testTokenPath, trimmed) : clearTestToken(testTokenPath);
          result = { testToken: summary, message: trimmed ? '已更新测试环境 Token（0600 本地保存）。' : '已清空测试环境 Token。' };
          break;
        }
        case 'setQingzhouLane': {
          const laneOptions = qingzhouLaneWhistle ? { whistle: qingzhouLaneWhistle } : {};
          const wantsDisable = input.enabled === false;
          const rawInput = typeof input.input === 'string' ? input.input.trim() : '';
          try {
            if (wantsDisable || !rawInput) {
              const summary = await disableQingzhouLane(qingzhouLanePath, laneOptions);
              result = {
                qingzhouLane: summary,
                message: '已关闭轻舟测试泳道（测试环境已恢复默认直通）。',
              };
            } else {
              const services = Array.isArray(input.services) ? input.services : undefined;
              const summary = await applyQingzhouLane(qingzhouLanePath, rawInput, { ...laneOptions, services });
              const desc = summary.mode === 'iteration'
                ? `${summary.iteration}（覆盖 ${summary.serviceCount} 个前后端服务）`
                : `自定义 ${summary.serviceCount} 项`;
              result = {
                qingzhouLane: summary,
                message: `已开启轻舟测试泳道：${desc}，仅对 *.ali-test / *.ali-dev 生效。`,
              };
            }
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '设置轻舟测试泳道失败。', 400);
          }
          break;
        }
        case 'setDeliveryProfile': {
          const existing = store.get(String(input.id || ''));
          if (!existing) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          const patch = {};
          if (input.deliveryMode !== undefined) {
            if (!Object.hasOwn(DELIVERY_MODE_META, input.deliveryMode)) {
              throw new ContinuationError('INVALID_REQUEST', '仅支持全栈、纯后端或纯前端形态。', 400);
            }
            patch.deliveryMode = input.deliveryMode;
          }
          if (input.surfaces && typeof input.surfaces === 'object') {
            patch.detectedSurfaces = {
              java: Boolean(input.surfaces.java),
              pc: Boolean(input.surfaces.pc),
              rn: Boolean(input.surfaces.rn),
              source: 'manual',
            };
          } else if (patch.deliveryMode === 'backend' && existing.detectedSurfaces?.source !== 'manual') {
            patch.detectedSurfaces = { java: true, pc: false, rn: false, source: 'manual' };
          } else if (patch.deliveryMode === 'frontend' && existing.detectedSurfaces?.source !== 'manual') {
            patch.detectedSurfaces = { java: false, pc: true, rn: Boolean(existing.detectedSurfaces?.rn), source: 'manual' };
          }
          const updated = { ...existing, ...patch };
          store.import([updated]);
          const mode = normalizeDeliveryMode(updated.deliveryMode);
          const surfaces = normalizeSurfaces(updated);
          const surfDesc = [surfaces.java && 'Java', surfaces.pc && 'PC', surfaces.rn && 'RN'].filter(Boolean).join('+') || '未勾选';
          result = {
            id: updated.id,
            deliveryMode: mode,
            detectedSurfaces: surfaces,
            message: `已更新交付形态：${DELIVERY_MODE_META[mode].label}（${surfDesc}）`,
          };
          break;
        }
        case 'savePrdReview': {
          const prdReview = await savePrdReviewConfig(store, input.id, {
            prdUrl: input.prdUrl,
            pmName: input.pmName,
            pmOpenId: input.pmOpenId,
            chatId: input.chatId,
            chatName: input.chatName,
          });
          result = { prdReview, message: '已保存 PRD 预审链接与产品联系人。' };
          break;
        }
        case 'syncPrdComments': {
          const prdReview = await syncPrdComments(store, input.id, { prdUrl: input.prdUrl });
          const s = prdReview.summary || {};
          result = { prdReview, message: `已同步 PRD 评论：待回复 ${s.unreplied || 0} · 待二次确认 ${s.pmReplied || 0} · 已解决 ${s.resolved || 0}` };
          break;
        }
        case 'addPrdComment': {
          const r = await addPrdPointComment(store, input.id, input);
          result = { ...r, message: input.dryRun ? '已生成点对点评论预览。' : '已向 PRD 文档提交点对点评论并刷新进度。' };
          break;
        }
        case 'replyPrdComment': {
          const r = await replyPrdComment(store, input.id, { commentId: input.commentId, text: input.text });
          result = { ...r, message: '已追加评论回复并同步进度。' };
          break;
        }
        case 'resolvePrdComment': {
          const r = await confirmAndResolvePrdComment(store, input.id, { commentId: input.commentId, confirmNote: input.confirmNote });
          result = { ...r, message: '已二次确认并解决该条 PRD 评论。' };
          break;
        }
        case 'notifyPrdPm': {
          const r = await notifyPmInFeishuGroup(store, input.id, input);
          result = {
            ...r,
            message: input.dryRun
              ? '已生成拉群与 @产品 消息预览。'
              : `${r.createdGroup ? '已创建飞书预审群并' : '已在预审群内'} @${r.pmName} 发送确认提醒。`,
          };
          break;
        }
        case 'prdAiPrompt': {
          const item = store.get(String(input.id || ''));
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          result = { prompt: buildPrdAiReviewPrompt(item) };
          break;
        }
        case 'refreshRequirements':
          result = refresh.start();
          break;
        case 'checkClient': {
          if (input.client !== undefined && !isClientId(input.client)) {
            throw new ContinuationError('INVALID_REQUEST', '不支持的客户端类型。', 400);
          }
          const target = normalizeClientId(input.client || store.getClient());
          if (target === 'codex') {
            const items = store.list();
            const item = items.find((value) => value.threadId && resolveRequirementClient(value) === 'codex' && value.category !== 'completed')
              || items.find((value) => value.threadId && resolveRequirementClient(value) === 'codex');
            if (!item) throw new ContinuationError('NO_THREAD', '没有已关联的 Codex 原会话。');
            const thread = await bridge.readThread(item.threadId);
            if (thread.id !== item.threadId) throw new ContinuationError('THREAD_MISMATCH', '客户端返回的会话不匹配。');
            result = { available: true, client: 'codex', threadId: thread.id, message: 'Codex 客户端连接已核对，可在原会话直发继续。' };
            break;
          }
          const probed = clientProber().find((entry) => entry.id === target);
          const meta = getClientMeta(target);
          const live = activityReader.read(store.list(), target);
          const clientStatus = live?.byClient?.[target]?.status || live?.status;
          const available = Boolean(probed?.installed && (probed?.dataAvailable || clientStatus === 'available'));
          if (!available) {
            throw new ContinuationError('CLIENT_UNAVAILABLE', `${meta.name} 本地数据或应用未就绪，请确认已安装并打开 ${meta.name}。`, 503);
          }
          result = {
            available: true,
            client: target,
            installed: probed.installed,
            dataAvailable: probed.dataAvailable,
            message: `${meta.name} 本地连接已核对，支持创建草稿自动绑定、状态监控与复制指令继续。`,
          };
          break;
        }
        case 'prompt': {
          const item = store.list().find((item) => item.id === input.id);
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          result = { prompt: buildContinuePrompt(item), client: resolveRequirementClient(item, store.getClient()) };
          break;
        }
        case 'preflight': {
          const item = store.list().find((item) => item.id === input.id);
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          result = await preflightReader(item);
          break;
        }
        case 'prepareReview': {
          const item = store.list().find((item) => item.id === input.id);
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          try {
            result = await reviewPreparer(item, {
              rootDir: process.cwd(),
              from: typeof input.from === 'string' && input.from.trim() ? input.from.trim() : null,
              workspaceOnly: input.workspace === true,
              background: typeof input.background === 'string' ? input.background : '',
              preflightFn: preflightReader,
            });
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '准备 OCR 审查包失败。', 400);
          }
          break;
        }
        case 'checkUpdate': {
          try {
            result = await updateChecker({
              rootDir: process.cwd(),
              fetchRemote: input.fetch !== false,
            });
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '检查工作台更新失败。', 400);
          }
          break;
        }
        case 'runSelfUpdate': {
          try {
            result = await updateStarter({
              rootDir: process.cwd(),
              force: input.force === true,
            });
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '启动工作台一键更新失败。', 400);
          }
          break;
        }
        case 'continue':
          result = await continuation.start(input.id, input.requestId);
          break;
        case 'createDraft':
          await drafts.sync();
          result = drafts.prepare(input.id, input.requestId, input.client);
          break;
        case 'draftOpened':
          result = drafts.opened(input.id, input.requestId);
          break;
        case 'cancelDraft':
          result = drafts.cancel(input.id);
          break;
        case 'manualComplete':
          try {
            result = { item: completeRequirementManually(store, input.id, { reason: input.reason, note: input.note }) };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'reopenRequirement':
          try {
            result = { item: reopenRequirementManually(store, input.id) };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'updateReleaseMeta':
          if (!input.patch || typeof input.patch !== 'object') {
            throw new ContinuationError('INVALID_REQUEST', '上线清单参数格式错误。', 400);
          }
          try {
            result = { item: updateReleaseMeta(store, input.id, input.patch) };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'analyzeReleasePrep':
          try {
            const targetVersion = input.version || 'all';
            result = await analyzeAndApplyReleasePrep(store, {
              id: input.id || null,
              version: targetVersion,
              apply: true,
              overwrite: input.overwrite === true,
            });
            const shouldGenerateDoc = !input.id && input.generateDoc !== false;
            if (shouldGenerateDoc && typeof releaseDocSyncer === 'function') {
              try {
                const usage = usageReader?.read(store.list());
                const synced = await releaseDocSyncer(store, { version: targetVersion, usage });
                result.releaseDoc = synced?.doc || null;
                result.releaseDocAction = synced?.action || null;
              } catch (docErr) {
                result.releaseDoc = getReleaseDoc(store, targetVersion);
                result.releaseDocError = docErr?.message || '生成飞书发版文档失败';
              }
            }
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'releaseSummary': {
          const items = store.list();
          const usage = usageReader?.read(items);
          const targetVersion = input.version || 'all';
          const releaseDoc = getReleaseDoc(store, targetVersion);
          const releaseMonitor = getReleaseMonitor(store, targetVersion);
          result = buildReleaseSummary(items, usage, { version: targetVersion, releaseDoc, releaseMonitor });
          break;
        }
        case 'setupReleaseMonitor':
          try {
            result = await releaseMonitorSetup(store, {
              version: input.version || 'all',
              botId: input.botId ?? null,
              chatId: input.chatId ?? null,
              includeDataVerify: input.includeDataVerify ?? null,
              intervalMinutes: input.intervalMinutes ?? undefined,
              recreateChat: input.recreateChat === true,
              activateNow: typeof input.activateNow === 'boolean' ? input.activateNow : null,
            });
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'toggleReleaseMonitor':
          try {
            result = await releaseMonitorToggle(store, {
              version: input.version || 'all',
              enabled: typeof input.enabled === 'boolean' ? input.enabled : null,
              stage: input.stage ?? null,
            });
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'scanCleanup': {
          const item = store.list().find((entry) => entry.id === input.id);
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          result = await scanCleanupCandidates(item);
          break;
        }
        case 'runCleanup': {
          const item = store.list().find((entry) => entry.id === input.id);
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          const worktrees = Array.isArray(input.worktrees) ? input.worktrees : [];
          const branches = Array.isArray(input.branches) ? input.branches : [];
          result = await executeWorktreeCleanup(item, { worktrees, branches });
          if (result.cleanedWorktrees.length || result.cleanedBranches.length) {
            store.event('worktree_cleaned', result);
          }
          break;
        }
        case 'saveIterationSchedule':
          try {
            result = {
              schedule: saveIterationSchedule(store, {
                version: input.version,
                startDate: input.startDate,
                endDate: input.endDate,
                excludedDates: input.excludedDates ?? [],
                totalDays: input.totalDays ?? null,
                totalHours: input.totalHours ?? null,
                tailDays: input.tailDays ?? 3,
              }),
              schedules: listIterationSchedules(store),
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'launchIterationSchedule':
          try {
            result = prepareIterationScheduleLaunch(store, input.version, { client: input.client || null });
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'bindIterationSchedule':
          try {
            result = {
              schedule: bindIterationScheduleThread(store, input.version, input.threadId ?? null, {
                client: input.client || null,
                title: input.title || null,
              }),
              schedules: listIterationSchedules(store),
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'updateIterationScheduleStatus':
          try {
            result = {
              schedule: updateIterationScheduleStatus(store, input.version, {
                status: input.status || 'done',
                note: input.note || '',
              }),
              schedules: listIterationSchedules(store),
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message, 400);
          }
          break;
        case 'importFeishuRequirement': {
          const rawInput = String(input.input || '').trim();
          if (!rawInput) throw new ContinuationError('INVALID_REQUEST', '请输入飞书需求链接或需求 ID。', 400);
          try {
            const client = new EfficiencyMcpClient();
            const imported = await importFeishuWorkItemViaMcp(client, {
              workItemId: rawInput,
              store,
              cachePath: join(rootDir, '.local', 'efficiency-iteration-map.json'),
              apply: true,
            });
            result = {
              ...imported,
              message: `已通过轻舟 MCP 导入 #${imported.id}「${imported.title}」（SOM-${imported.version} · ${imported.deliveryMode === 'frontend' ? '纯前端' : '全栈'}）`,
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '导入飞书需求失败。', 400);
          }
          break;
        }
        case 'readLocalDoc': {
          const item = store.get(String(input.id || ''));
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          const profile = getProfile();
          let releaseDoc = null;
          try { releaseDoc = item.version ? getReleaseDoc(store, item.version, { rootDir }) : null; } catch { /* ignore */ }
          const fileMeta = resolveRequirementLocalFile({
            item,
            workspaceRoot: profile.workspaceRoot,
            key: String(input.key || ''),
            releaseDoc,
            rootDir,
          });
          if (!fileMeta || !existsSync(fileMeta.path)) {
            throw new ContinuationError('NOT_FOUND', '未找到指定本地文档或路径不在允许范围内。', 404);
          }
          if (fileMeta.kind === 'image' || fileMeta.kind === 'binary') {
            result = { ...fileMeta, content: '', truncated: false };
          } else {
            const MAX_BYTES = 512 * 1024;
            const buf = readFileSync(fileMeta.path);
            const truncated = buf.length > MAX_BYTES;
            result = {
              ...fileMeta,
              content: (truncated ? buf.subarray(0, MAX_BYTES) : buf).toString('utf8'),
              truncated,
            };
          }
          break;
        }
        case 'openQoderSession': {
          try { autoDiscoverQoderDesktopSessions(store); } catch { /* ignore */ }
          const item = store.get(String(input.id || ''));
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          const stdTitle = `${item.title}（#${item.id}）`;
          if (item.threadId && resolveRequirementClient(item, store.getClient()) === 'qoder') {
            const focused = await focusQoderDesktopSession(rootDir, {
              sessionId: item.threadId,
              title: item.threadTitle || stdTitle,
            });
            result = {
              opened: Boolean(focused?.ok),
              sessionId: item.threadId,
              title: item.threadTitle || stdTitle,
              message: focused?.ok ? `已直连 Qoder 原会话：${item.threadTitle || stdTitle}` : '已激活 Qoder，请按标题搜索定位会话。',
            };
          } else {
            await activateQoderDesktopOnly(rootDir);
            result = {
              opened: true,
              sessionId: null,
              title: stdTitle,
              message: '已打开 Qoder 桌面端（当前需求尚未绑定原会话，可先复制绑定口令粘贴到任意会话自动绑定）。',
            };
          }
          break;
        }
        case 'updateDagNode': {
          const id = String(input.id || '').trim();
          const nodeKey = String(input.nodeKey || '').trim();
          const status = String(input.status || '').trim();
          if (!id || !nodeKey || !VALID_NODE_STATUSES.includes(status)) {
            throw new ContinuationError('INVALID_REQUEST', 'DAG 节点或状态不合法。', 400);
          }
          const evidence = typeof input.evidence === 'string' && input.evidence.trim()
            ? input.evidence.trim()
            : (status === 'skipped' ? '研发在 Mac 插件跳过此步' : `Mac 插件标记 ${status}`);
          store.upsertDagNode(id, nodeKey, { status, evidence });
          result = { id, nodeKey, status, evidence, message: status === 'skipped' ? '已跳过该步骤，可直接进入下一步。' : `已更新节点 ${nodeKey} 为 ${status}。` };
          break;
        }
        case 'dispatchNodeToQoder': {
          try { autoDiscoverQoderDesktopSessions(store); } catch { /* ignore */ }
          const item = store.get(String(input.id || ''));
          if (!item) throw new ContinuationError('NOT_FOUND', '未找到需求。', 404);
          const savedDagNodes = typeof store.getDagNodes === 'function' ? store.getDagNodes(item.id) : {};
          const dag = buildDefaultDagState(item, savedDagNodes);
          const visible = DAG_NODES
            .map((def) => ({ ...def, ...(dag.nodes?.[def.key] || {}) }))
            .filter((n) => !n.surfaceSkipped);
          const targetNode = (input.nodeKey ? visible.find((n) => n.key === input.nodeKey) : null)
            || visible.find((n) => n.status === 'waiting_human')
            || visible.find((n) => n.status === 'running')
            || visible.find((n) => n.status === 'pending' || n.status === 'failed')
            || visible[0];
          if (!targetNode) throw new ContinuationError('INVALID_REQUEST', '未找到可推进的节点。', 400);
          const profile = getProfile();
          const wbCliCommand = `node ${join(rootDir, 'scripts', 'wb.mjs')}`;
          const prompt = buildNodeWorkerPrompt(item, targetNode.key, {
            workspaceRoot: profile.workspaceRoot,
            wbCliCommand,
            track: item.track || 'fast',
            deliveryMode: item.deliveryMode || 'fullstack',
            savedDagNodes,
          });
          if (item.threadId) {
            writeXlbSessionContext({
              sessionId: item.threadId,
              reqId: item.id,
              version: item.version || '',
              nodeKey: targetNode.key,
              repos: Array.isArray(item.repos) ? item.repos : [],
              workspaceRoot: profile.workspaceRoot,
            });
          }
          if (input.copyOnly) {
            result = {
              id: item.id,
              nodeKey: targetNode.key,
              nodeName: targetNode.name,
              prompt,
              sent: false,
              message: `已生成「${targetNode.name}」提示词。`,
            };
            break;
          }
          const stdTitle = `${item.title}（#${item.id}）`;
          const sentRes = await sendPromptToQoderDesktop(rootDir, {
            prompt,
            sessionId: item.threadId && resolveRequirementClient(item, store.getClient()) === 'qoder' ? item.threadId : '',
            title: item.threadTitle || stdTitle,
          });
          if (sentRes?.sessionId && !item.threadId) {
            store.import([{ ...item, threadId: sentRes.sessionId, threadClient: 'qoder', threadTitle: item.threadTitle || stdTitle }]);
          }
          result = {
            id: item.id,
            nodeKey: targetNode.key,
            nodeName: targetNode.name,
            prompt,
            sent: Boolean(sentRes?.sent),
            sessionId: sentRes?.sessionId || item.threadId || null,
            message: sentRes?.sent ? `已将「${targetNode.name}」发往 Qoder 会话并开始执行。` : '已生成提示词，请粘贴到 Qoder 执行。',
          };
          break;
        }
        case 'deployQingzhouTest': {
          const id = String(input.id || '').trim();
          const service = String(input.service || '').trim();
          if (!id || !service) throw new ContinuationError('INVALID_REQUEST', '请指定需求 ID 与服务名。', 400);
          try {
            const client = new EfficiencyMcpClient();
            const deployed = await deployQingzhouTestViaMcp(client, {
              requirementId: id,
              service,
              skipDev: Boolean(input.skipDev),
              skipMerge: Boolean(input.skipMerge),
            });
            result = {
              ...deployed,
              message: deployed.skippedDev
                ? `已通过轻舟 MCP 跳过 dev 直发 ${service} 到 test 环境。`
                : `已通过轻舟 MCP 触发 ${service} test 发布流水线。`,
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '轻舟 MCP 发测失败。', 400);
          }
          break;
        }
        case 'syncQingzhouMcp': {
          const id = String(input.id || '').trim();
          if (!id) throw new ContinuationError('INVALID_REQUEST', '请指定需求 ID。', 400);
          try {
            const client = new EfficiencyMcpClient();
            const synced = await syncQingzhouContext(client, { requirementId: id, store, apply: true });
            const taskCount = Array.isArray(synced?.tasks) ? synced.tasks.length : 0;
            result = {
              ...synced,
              message: `已通过轻舟 MCP 同步 #${id}（${taskCount} 个代码任务，分支与 PRD 上下文已刷新）。`,
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '轻舟 MCP 同步失败。', 400);
          }
          break;
        }
        case 'addQingzhouCodeTask': {
          const id = String(input.id || '').trim();
          const service = String(input.service || '').trim();
          const ownerSide = String(input.ownerSide || 'BACKEND').trim().toUpperCase();
          if (!id || !service) throw new ContinuationError('INVALID_REQUEST', '请指定需求 ID 与服务名。', 400);
          try {
            const client = new EfficiencyMcpClient();
            const added = await addQingzhouCodeTaskViaMcp(client, {
              requirementId: id,
              service,
              namespace: input.namespace ? String(input.namespace).trim() : null,
              ownerSide,
              dryRun: Boolean(input.dryRun),
            });
            if (!input.dryRun) {
              await syncQingzhouContext(client, { requirementId: id, store, apply: true }).catch(() => {});
            }
            result = {
              ...added,
              message: added.action === 'reused'
                ? `已复用轻舟 ${ownerSide} 任务（${added.service}）。`
                : `已通过轻舟 MCP 新增 ${ownerSide} 任务（${added.service}）。`,
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '轻舟 MCP 新增代码任务失败。', 400);
          }
          break;
        }
        case 'prepareQingzhouBranch': {
          const id = String(input.id || '').trim();
          const service = String(input.service || '').trim();
          const ownerSide = String(input.ownerSide || 'BACKEND').trim().toUpperCase();
          if (!id || !service) throw new ContinuationError('INVALID_REQUEST', '请指定需求 ID 与服务名。', 400);
          const item = store.get(id);
          try {
            const client = new EfficiencyMcpClient();
            const prepared = await prepareQingzhouBranchViaMcp(client, {
              requirementId: id,
              service,
              namespace: input.namespace ? String(input.namespace).trim() : null,
              ownerSide,
              branchName: input.branchName ? String(input.branchName).trim() : null,
              existingBranch: input.existingBranch ? String(input.existingBranch).trim() : null,
              baseBranch: input.baseBranch ? String(input.baseBranch).trim() : null,
              iterationDate: input.iterationDate ? String(input.iterationDate).trim() : (item?.version || null),
              planVersion: item?.version || null,
              allowDateMismatch: Boolean(input.allowDateMismatch),
              autoAddTask: input.autoAddTask !== false,
              bindIteration: input.bindIteration !== false,
              dryRun: Boolean(input.dryRun),
            });
            if (!input.dryRun) {
              await syncQingzhouContext(client, { requirementId: id, store, apply: true }).catch(() => {});
              if (prepared.branchName && item) {
                store.upsertDagNode(id, 'n4b_branch_wt', {
                  status: 'done',
                  evidence: `轻舟 MCP 分支 ${prepared.branchName} 已就绪（${prepared.service} · ${prepared.expectedReleaseDate || item.version || ''}）`,
                });
              }
            }
            const corrNote = prepared.dateCorrectedFrom
              ? `（已自动把 ${prepared.dateCorrectedFrom} 纠偏为规划版本日期 ${prepared.expectedReleaseDate}）`
              : '';
            result = {
              ...prepared,
              message: `已通过轻舟 MCP 完成 ${prepared.service} 分支准备（${prepared.branchName || '已绑定'}）${corrNote}`,
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '轻舟 MCP 建分支失败。', 400);
          }
          break;
        }
        case 'queryQingzhouDeployStatus': {
          const id = String(input.id || '').trim();
          if (!id) throw new ContinuationError('INVALID_REQUEST', '请指定需求 ID。', 400);
          try {
            const client = new EfficiencyMcpClient();
            const status = await queryQingzhouDeployStatusViaMcp(client, {
              requirementId: id,
              service: input.service ? String(input.service).trim() : null,
            });
            result = { ...status, message: `已查询 #${id} 轻舟测试部署状态。` };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', err.message || '轻舟 MCP 查询部署状态失败。', 400);
          }
          break;
        }
        case 'checkMcpHealth': {
          if (!hasEfficiencyPat()) {
            throw new ContinuationError('INVALID_REQUEST', '未检测到轻舟 MCP PAT（~/.config/efficiency-mcp/pat）。', 400);
          }
          try {
            const client = new EfficiencyMcpClient();
            const tools = await client.listTools();
            const count = Array.isArray(tools) ? tools.length : 0;
            result = {
              connected: true,
              endpoint: DEFAULT_EFFICIENCY_MCP_URL,
              toolCount: count,
              message: `轻舟 MCP 连通正常（可用工具 ${count} 个）。`,
            };
          } catch (err) {
            throw new ContinuationError('INVALID_REQUEST', `轻舟 MCP 探测失败：${err.message || err}`, 400);
          }
          break;
        }
      }
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        code: error.code || 'CLIENT_UNAVAILABLE',
        error: error instanceof ContinuationError ? error.message : '客户端连接暂不可用，请打开原会话查看。',
      };
    }
  }
  const server = net.createServer((socket) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.setTimeout(65000, () => socket.destroy());
    let buffer = '', received = false;
    socket.on('data', (chunk) => {
      if (received) return;
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > 16384) {
        received = true;
        socket.end(JSON.stringify({ ok: false, code: 'TOO_LARGE', error: '请求过大。' }) + '\n');
        return;
      }
      if (!buffer.includes('\n')) return;
      received = true;
      let input;
      try { input = JSON.parse(buffer.trim()); }
      catch { socket.end(JSON.stringify({ ok: false, code: 'INVALID_JSON', error: '请求格式错误。' }) + '\n'); return; }
      dispatch(input).then((result) => { if (!socket.destroyed) socket.end(JSON.stringify(result) + '\n'); });
    });
  });
  return {
    server,
    token,
    dispatch,
    snapshot,
    continuation,
    refresh,
    drafts,
    async close() {
      for (const socket of sockets) socket.destroy();
      await requirementReader.close?.();
      await usageReader?.close();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    },
  };
}
