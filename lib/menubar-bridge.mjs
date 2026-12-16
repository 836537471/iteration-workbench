import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { Continuation, ContinuationError, buildContinuePrompt } from './continuation.mjs';
import { RequirementRefresh } from './requirement-refresh.mjs';
import { ChromeRequirementReader } from './chrome-requirements.mjs';
import { createDefaultRequirementReader } from './efficiency-mcp.mjs';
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
  const snapshot = () => {
    const items = store.list();
    const activeClient = store.getClient();
    const clients = clientProber();
    return {
      scope: SCOPE,
      activeClient,
      clients,
      iterations: listIterations(items),
      items,
      counts: summarizeProgress(items),
      timestamps: store.timestamps(),
      testToken: readTestTokenSummary(testTokenPath),
      qingzhouLane: readQingzhouLaneSummary(qingzhouLanePath),
      ocr: ocrProber(),
      selfUpdate: updateStatusReader(process.cwd()),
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
