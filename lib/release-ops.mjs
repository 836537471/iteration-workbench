import { basename } from 'node:path';
import { STEPS, isStepResolved, validateRequirement, withProgress } from './workflow.mjs';
import { isInIteration, matchesIteration } from './iterations.mjs';
import { resolveRequirementClient } from './client-providers.mjs';

const CHECK_VALUES = new Set(['pending', 'done', 'na']);

export const MANUAL_CLOSE_REASONS = Object.freeze([
  '已上线收尾',
  '飞书节点滞后，实际已结束',
  '需求取消或合并',
  '已转交他人跟进',
]);

export function normalizeReleaseMeta(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const check = (val) => (CHECK_VALUES.has(val) ? val : 'pending');
  const str = (val) => (typeof val === 'string' && val.trim() ? val.trim() : null);
  return {
    sqlCheck: check(src.sqlCheck),
    sqlNote: str(src.sqlNote),
    configCheck: check(src.configCheck),
    configNote: str(src.configNote),
    orderCheck: check(src.orderCheck),
    orderNote: str(src.orderNote),
    rollbackCheck: check(src.rollbackCheck),
    rollbackNote: str(src.rollbackNote),
    grayReleasedAt: str(src.grayReleasedAt),
    prodReleasedAt: str(src.prodReleasedAt),
    prodVersion: str(src.prodVersion),
    releaseTicket: str(src.releaseTicket),
    needsProdVerify: src.needsProdVerify === true,
    prodVerifyRemindAt: str(src.prodVerifyRemindAt),
    prodVerifyNote: str(src.prodVerifyNote),
    analysis: src.analysis && typeof src.analysis === 'object' ? src.analysis : null,
    updatedAt: str(src.updatedAt),
  };
}

function saveRequirementRecord(store, updated, eventKind, eventData) {
  validateRequirement(updated);
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.db.prepare('INSERT INTO requirements(id,thread_id,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id,data=excluded.data')
      .run(updated.id, updated.threadId || null, JSON.stringify(updated));
    store.event(eventKind, eventData);
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
  return withProgress(updated);
}

export function completeRequirementManually(store, id, { reason = '已上线收尾', note = '', at = new Date().toISOString() } = {}) {
  const existing = store.get(id);
  if (!existing) throw new Error(`未找到需求 ${id}`);
  const cleanReason = (typeof reason === 'string' && reason.trim()) ? reason.trim().slice(0, 80) : '已上线收尾';
  const cleanNote = (typeof note === 'string' && note.trim()) ? note.trim().slice(0, 300) : '';
  const prev = existing.manualCompletion ? {
    previousCategory: existing.manualCompletion.previousCategory ?? null,
    previousStatusLabel: existing.manualCompletion.previousStatusLabel ?? null,
    previousCurrentStep: existing.manualCompletion.previousCurrentStep ?? null,
    previousNextAction: existing.manualCompletion.previousNextAction ?? null,
    previousAttention: existing.manualCompletion.previousAttention ?? null,
  } : {
    previousCategory: existing.category ?? null,
    previousStatusLabel: existing.statusLabel ?? null,
    previousCurrentStep: existing.currentStep ?? null,
    previousNextAction: existing.nextAction ?? null,
    previousAttention: existing.attention ?? null,
  };
  const manualCompletion = {
    completedAt: at,
    reason: cleanReason,
    note: cleanNote || `本人一键完结（${cleanReason}），保留原始步骤记录。`,
    ...prev,
  };
  const updated = {
    ...existing,
    category: 'completed',
    statusLabel: '已完成',
    currentStep: `人工一键完结（${cleanReason}）`,
    nextAction: manualCompletion.note,
    attention: manualCompletion.note,
    manualCompletion,
  };
  return saveRequirementRecord(store, updated, 'requirement_manual_completed', { id, reason: cleanReason, note: cleanNote, at });
}

export function reopenRequirementManually(store, id, { at = new Date().toISOString() } = {}) {
  const existing = store.get(id);
  if (!existing) throw new Error(`未找到需求 ${id}`);
  if (!existing.manualCompletion) throw new Error('该需求并非人工一键完结状态，无需撤销。');
  const prev = existing.manualCompletion;
  const updated = { ...existing };
  delete updated.manualCompletion;
  updated.category = prev.previousCategory && prev.previousCategory !== 'completed' ? prev.previousCategory : 'waiting';
  if (prev.previousStatusLabel) updated.statusLabel = prev.previousStatusLabel; else delete updated.statusLabel;
  if (prev.previousCurrentStep) updated.currentStep = prev.previousCurrentStep; else delete updated.currentStep;
  if (prev.previousNextAction) updated.nextAction = prev.previousNextAction; else delete updated.nextAction;
  if (prev.previousAttention) updated.attention = prev.previousAttention; else delete updated.attention;
  return saveRequirementRecord(store, updated, 'requirement_reopened', { id, at, previousReason: prev.reason });
}

export function updateReleaseMeta(store, id, patch = {}, { at = new Date().toISOString() } = {}) {
  const existing = store.get(id);
  if (!existing) throw new Error(`未找到需求 ${id}`);
  const current = normalizeReleaseMeta(existing.releaseMeta);
  const next = normalizeReleaseMeta({ ...current, ...patch, updatedAt: at });
  const nextSteps = { ...(existing.steps || {}) };

  // Action shortcuts for Step 13 (releasePrep)
  if (patch.skipReleasePrep === true) {
    next.sqlCheck = 'na';
    next.configCheck = 'na';
    next.orderCheck = 'na';
    next.rollbackCheck = 'na';
    const note = (typeof patch.releasePrepEvidence === 'string' && patch.releasePrepEvidence.trim())
      ? patch.releasePrepEvidence.trim()
      : `${at} 本人核对确认：本需求无上线前 SQL/配置/依赖变更，免检通过。`;
    nextSteps.releasePrep = { status: 'exempt', evidence: note, completedAt: at, updatedAt: at };
  } else {
    const checks = [next.sqlCheck, next.configCheck, next.orderCheck, next.rollbackCheck];
    const allResolved = checks.every((v) => v === 'done' || v === 'na');
    const allNA = checks.every((v) => v === 'na');
    const anyDone = checks.some((v) => v === 'done' || v === 'na');
    if (patch.markReleasePrepDone === true || allResolved) {
      const labelMap = { done: '已备齐', na: '不涉及', pending: '待核对' };
      const summary = [
        `SQL:${labelMap[next.sqlCheck]}${next.sqlNote ? `(${next.sqlNote})` : ''}`,
        `配置:${labelMap[next.configCheck]}${next.configNote ? `(${next.configNote})` : ''}`,
        `发版顺序:${labelMap[next.orderCheck]}${next.orderNote ? `(${next.orderNote})` : ''}`,
        `回滚预案:${labelMap[next.rollbackCheck]}${next.rollbackNote ? `(${next.rollbackNote})` : ''}`,
      ].join('；');
      const evidence = (typeof patch.releasePrepEvidence === 'string' && patch.releasePrepEvidence.trim())
        ? patch.releasePrepEvidence.trim()
        : `${at} 上线前准备核对完成：${summary}`;
      nextSteps.releasePrep = {
        status: allNA && patch.markReleasePrepDone !== true ? 'exempt' : 'done',
        evidence,
        completedAt: at,
        updatedAt: at,
      };
    } else if (anyDone && !isStepResolved('releasePrep', nextSteps.releasePrep)) {
      nextSteps.releasePrep = {
        ...(nextSteps.releasePrep || {}),
        status: 'running',
        note: '上线前清单部分已核对，仍有待确认项。',
        updatedAt: at,
      };
    } else if (patch.resetReleasePrep === true || (!allResolved && nextSteps.releasePrep && ['done', 'exempt'].includes(nextSteps.releasePrep.status) &&
      ['sqlCheck', 'configCheck', 'orderCheck', 'rollbackCheck'].some((k) => Object.hasOwn(patch, k)))) {
      nextSteps.releasePrep = {
        status: 'pending',
        note: '上线前准备清单已修改为待核对。',
        updatedAt: at,
      };
    }
  }

  // Action shortcuts for Step 14 (prodVerify)
  if (patch.markProdVerifyExempt === true) {
    next.needsProdVerify = false;
    const note = (typeof patch.prodVerifyEvidence === 'string' && patch.prodVerifyEvidence.trim())
      ? patch.prodVerifyEvidence.trim()
      : `${at} 本人确认本需求无需上线后线上数据核验（免检）。`;
    nextSteps.prodVerify = { status: 'exempt', evidence: note, completedAt: at, updatedAt: at };
  } else if (patch.markProdVerifyDone === true) {
    next.needsProdVerify = true;
    const detail = (typeof patch.prodVerifyEvidence === 'string' && patch.prodVerifyEvidence.trim())
      ? patch.prodVerifyEvidence.trim()
      : (next.prodVerifyNote || 'DMS 只读核数与 Grafana 指标巡检通过');
    nextSteps.prodVerify = {
      status: 'done',
      evidence: `${at} 线上数据与流量核验通过：${detail}${next.prodVersion ? `（生产版本 ${next.prodVersion}）` : ''}`,
      completedAt: at,
      updatedAt: at,
    };
  } else if (patch.needsProdVerify === true && nextSteps.prodVerify?.status === 'exempt') {
    nextSteps.prodVerify = {
      status: 'waiting',
      note: next.prodVerifyRemindAt
        ? `已开启线上核验，计划 ${next.prodVerifyRemindAt} 复查线上数据与日志。`
        : '已开启线上核验，正式上线后通过 DMS 与 Grafana 核对数据与流量。',
      updatedAt: at,
    };
  }

  const updated = { ...existing, releaseMeta: next, steps: nextSteps };
  // If all 14 steps are now resolved, mark category completed cleanly
  const allStepsDone = STEPS.every((step) => isStepResolved(step.key, nextSteps[step.key]));
  if (allStepsDone) {
    updated.category = 'completed';
    updated.statusLabel = '已完成';
    updated.currentStep = '第14步 · 线上核验已收口';
    updated.nextAction = '全部交付与上线核验已完成。';
    updated.attention = updated.nextAction;
  } else if (!updated.manualCompletion && updated.category === 'completed') {
    updated.category = 'testing';
    delete updated.statusLabel;
  }

  return saveRequirementRecord(store, updated, 'release_meta_updated', { id, at, prodVersion: next.prodVersion, needsProdVerify: next.needsProdVerify });
}

export function buildReleaseSummary(items, usageSnapshot = null, { version = 'all', releaseDoc = null, releaseMonitor = null } = {}) {
  const scoped = items
    .filter(isInIteration)
    .filter((item) => matchesIteration(item, version));

  const serviceMap = new Map();
  const sqlItems = [];
  const configItems = [];
  const prodVerifyQueue = [];
  const conflictsSet = new Set();
  let totalTokens = 0;
  let totalEstimatedUSD = 0;
  let codexActualUSD = 0;
  let hasCodexActual = false;
  const byClient = {
    codex: { tasks: 0, tokens: 0, estimatedUSD: 0, actualUSD: 0, credits: 0 },
    antigravity: { tasks: 0, tokens: 0, estimatedUSD: 0, actualUSD: 0, credits: 0 },
    qoder: { tasks: 0, tokens: 0, estimatedUSD: 0, actualUSD: 0, credits: 0 },
  };

  let completedCount = 0;
  let qaDoneCount = 0;
  let prepDoneCount = 0;
  let prodVerifyPendingCount = 0;
  let stagnantCount = 0;

  for (const item of scoped) {
    const meta = normalizeReleaseMeta(item.releaseMeta);
    const stepsByKey = Object.fromEntries((item.steps || []).map((s) => [s.key, s]));
    const isComplete = item.category === 'completed' || Boolean(item.manualCompletion?.completedAt);
    const qaDone = isStepResolved('qa', stepsByKey.qa);
    const prepDone = isStepResolved('releasePrep', stepsByKey.releasePrep);
    const verifyDone = isStepResolved('prodVerify', stepsByKey.prodVerify);

    if (isComplete) completedCount += 1;
    if (qaDone) qaDoneCount += 1;
    if (prepDone) prepDoneCount += 1;
    if (!isComplete && meta.needsProdVerify && !verifyDone) {
      prodVerifyPendingCount += 1;
      prodVerifyQueue.push({
        id: item.id,
        title: item.title,
        version: item.version,
        remindAt: meta.prodVerifyRemindAt,
        prodVersion: meta.prodVersion,
        note: meta.prodVerifyNote,
        due: Boolean(item.derived?.stagnation?.prodVerifyDue),
      });
    }
    if (!isComplete && (item.derived?.stagnation?.stagnantDays ?? 0) >= 2) stagnantCount += 1;

    // Collect SQL & config items and cross-requirement DDL conflicts
    if (Array.isArray(meta.analysis?.conflicts)) {
      for (const msg of meta.analysis.conflicts) {
        if (typeof msg === 'string' && msg.trim()) conflictsSet.add(msg.trim());
      }
    }
    if (meta.sqlCheck !== 'na' && (meta.sqlNote || meta.sqlCheck === 'done')) {
      sqlItems.push({ id: item.id, title: item.title, status: meta.sqlCheck, note: meta.sqlNote || '已核对 SQL / DMS 工单' });
    }
    if (meta.configCheck !== 'na' && (meta.configNote || meta.configCheck === 'done')) {
      configItems.push({ id: item.id, title: item.title, status: meta.configCheck, note: meta.configNote || '已核对 Nacos / 灰度配置' });
    }

    // Group by repo/service
    const repoNames = new Set();
    const detectedBranches = new Map();
    for (const r of item.repos || []) {
      const name = basename(String(typeof r === 'object' ? (r?.repo || r?.name || r?.path || '') : (r || '')).trim());
      if (name) repoNames.add(name);
    }
    for (const b of item.branches || []) {
      const r = typeof b === 'string' ? '' : (b?.repo || '');
      const name = basename(String(r || '').trim());
      if (name) {
        repoNames.add(name);
        if (typeof b !== 'string' && b?.name) detectedBranches.set(name, b.name);
      }
    }
    if (repoNames.size === 0 && Array.isArray(meta.analysis?.repos)) {
      for (const entry of meta.analysis.repos) {
        const name = basename(String(entry?.repo || '').trim());
        if (!name) continue;
        repoNames.add(name);
        if (entry?.branch && !detectedBranches.has(name)) detectedBranches.set(name, entry.branch);
      }
    }
    if (repoNames.size === 0) repoNames.add('待核对仓库');
    for (const svc of repoNames) {
      if (!serviceMap.has(svc)) serviceMap.set(svc, []);
      const branchObj = (item.branches || []).find((b) => typeof b !== 'string' && basename(String(b?.repo || '')) === svc);
      const branchName = typeof branchObj === 'string' ? branchObj : (branchObj?.name || detectedBranches.get(svc) || null);
      serviceMap.get(svc).push({
        id: item.id,
        title: item.title,
        version: item.version,
        branch: branchName,
        complete: isComplete,
        qaDone,
        prepDone,
        verifyDone,
        needsProdVerify: meta.needsProdVerify,
        prodVersion: meta.prodVersion,
        prodReleasedAt: meta.prodReleasedAt,
      });
    }

    // Cost & token rollup
    const client = resolveRequirementClient(item);
    const usage = usageSnapshot?.items?.[item.id];
    if (usage && usage.threadId === item.threadId && usage.status !== 'unlinked') {
      const tokens = Number(usage.usage?.totalTokens) || 0;
      const est = Number(usage.cost?.estimatedUSD) || 0;
      const act = Number.isFinite(usage.cost?.actualUSD) ? Number(usage.cost.actualUSD) : null;
      const credits = Number.isFinite(Number(usage.credits)) ? Number(usage.credits) : 0;
      totalTokens += tokens;
      totalEstimatedUSD += est;
      if (act !== null) {
        codexActualUSD += act;
        hasCodexActual = true;
      }
      if (byClient[client]) {
        byClient[client].tasks += 1;
        byClient[client].tokens += tokens;
        byClient[client].estimatedUSD = Math.round((byClient[client].estimatedUSD + est) * 1e6) / 1e6;
        if (act !== null) byClient[client].actualUSD = Math.round((byClient[client].actualUSD + act) * 1e6) / 1e6;
        if (credits > 0) byClient[client].credits = Math.round((byClient[client].credits + credits) * 100) / 100;
      }
    }
  }

  const services = [...serviceMap.entries()]
    .map(([service, rows]) => ({ service, count: rows.length, items: rows }))
    .sort((a, b) => (a.service === '待核对仓库' ? 1 : b.service === '待核对仓库' ? -1 : b.count - a.count || a.service.localeCompare(b.service)));

  const conflicts = [...conflictsSet];
  const titleLabel = version && version !== 'all' ? `SOM-${version}` : '全部迭代';
  const lines = [`# ${titleLabel} 发版日汇总（共 ${scoped.length} 项需求，已完成 ${completedCount} 项）`];
  if (releaseDoc?.url) {
    lines.push(`> 飞书发版文档：[${releaseDoc.title || `${titleLabel}-发版总览与上线清单`}](${releaseDoc.url})`);
  }
  if (releaseMonitor?.chatId && Array.isArray(releaseMonitor.rules) && releaseMonitor.rules.length) {
    const ruleSummary = releaseMonitor.rules.map((r) => `${r.kindLabel || r.ruleId}(${r.enabled ? '开' : '停'})`).join(' / ');
    lines.push(`> 监控机器人：${releaseMonitor.botName || 'som-radar'} | 飞书群 \`${releaseMonitor.chatId}\` | 规则：${ruleSummary} | [som-radar](${releaseMonitor.monitorUrl || 'https://som-radar--som.ali-test.xlbsoft.com/#/log-monitor'})`);
  }
  lines.push('');
  if (conflicts.length) {
    lines.push('## ⚠ 高危提醒：跨需求 DDL / 索引冲突');
    for (const msg of conflicts) lines.push(`- ${msg}`);
    lines.push('');
  }
  lines.push('## 一、涉及微服务与需求');
  for (const s of services) {
    lines.push(`### ${s.service}（${s.count} 项）`);
    for (const row of s.items) {
      const flags = [
        row.qaDone ? 'QA完成' : 'QA未完',
        row.prepDone ? '上线前已核对' : '待上线前准备',
        row.prodVersion ? `生产:${row.prodVersion}` : null,
        row.needsProdVerify ? (row.verifyDone ? '线上已核验' : '待线上核验') : null,
      ].filter(Boolean).join(' / ');
      lines.push(`- ${row.title} (#${row.id})${row.branch ? ` [${row.branch}]` : ''} — ${flags}`);
    }
  }
  if (sqlItems.length) {
    lines.push('', '## 二、上线前 SQL / DMS 工单清单');
    for (const row of sqlItems) lines.push(`- [${row.status === 'done' ? 'x' : ' '}] ${row.title}：${row.note}`);
  }
  if (configItems.length) {
    lines.push('', '## 三、Nacos / 灰度配置清单');
    for (const row of configItems) lines.push(`- [${row.status === 'done' ? 'x' : ' '}] ${row.title}：${row.note}`);
  }
  if (prodVerifyQueue.length) {
    lines.push('', '## 四、待线上数据核验');
    for (const row of prodVerifyQueue) lines.push(`- ${row.title}${row.remindAt ? `（复查时间 ${row.remindAt}）` : ''}${row.note ? `：${row.note}` : ''}`);
  }

  return {
    version: version || 'all',
    totalRequirements: scoped.length,
    completedCount,
    qaDoneCount,
    prepDoneCount,
    prodVerifyPendingCount,
    stagnantCount,
    services,
    sqlItems,
    configItems,
    prodVerifyQueue,
    conflicts,
    releaseDoc: releaseDoc || null,
    releaseMonitor: releaseMonitor || null,
    costSummary: {
      totalTokens,
      estimatedUSD: Math.round(totalEstimatedUSD * 1e6) / 1e6,
      codexActualUSD: hasCodexActual ? Math.round(codexActualUSD * 1e6) / 1e6 : null,
      byClient,
    },
    copyText: lines.join('\n'),
  };
}
