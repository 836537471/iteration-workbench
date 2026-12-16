const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  snapshot: null,
  steps: [],
  platform: '',
  selectedVersion: localStorage.getItem('wb_panel_version') || '',
  listFilter: 'pending', // pending | all | removed
  blockerFilter: 'all',  // all | working | ready | confirm | frontend | token | qa | other
  search: '',
  rightTab: 'release',   // release | detail | schedule
  selectedId: null,
  workingExpanded: true,
  refreshExpanded: false,
  monitorApisExpanded: false,
  expandedSteps: new Set(),
  releaseSummary: null,
  loadedReleaseVersion: null,
  loadingRelease: false,
  analyzingIteration: false,
  settingUpMonitor: false,
  togglingMonitor: false,
  preflights: {},
  preflighting: new Set(),
  reviews: {},
  preparingReview: new Set(),
  cleanupScans: {},
  scanningCleanup: new Set(),
  updating: false,
  updatePoll: null,
  toastTimer: null,
};

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, ms = 2800) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function showNotice(msg, warn = false) {
  const el = $('#notice-bar');
  if (!el) return;
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg;
  el.classList.toggle('warn', Boolean(warn));
  el.hidden = false;
}

async function copyText(text, successMsg = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.className = 'offscreen-copy';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(successMsg);
  }
}

async function apiAction(action, payload = {}) {
  const resp = await fetch('/api/panel/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
  });
  const data = await resp.json().catch(() => ({ ok: false, error: '返回解析失败' }));
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `操作失败 (${resp.status})`);
  }
  return data.result;
}

function compactTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `今日 ${hh}:${mm}`;
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;
}

function compactTokens(n) {
  const val = Number(n || 0);
  if (val >= 1e9) return `${(val / 1e9).toFixed(2)}B`;
  if (val >= 1e6) return `${(val / 1e6).toFixed(2)}M`;
  if (val >= 1e3) return `${(val / 1e3).toFixed(1)}K`;
  return String(val);
}

function fmtUsd(n) {
  const val = Number(n || 0);
  return `$${val.toFixed(2)}`;
}

function clientShort(c) {
  return c === 'antigravity' ? 'AGY' : c === 'qoder' ? 'Qoder' : 'Codex';
}

function clientBadgeColor(c) {
  return c === 'antigravity' ? 'teal' : c === 'qoder' ? 'violet' : 'blue';
}

function itemVersions(item) {
  const set = new Set();
  for (const v of (item.versions || [])) if (v) set.add(v);
  if (item.version) set.add(item.version);
  return [...set].sort();
}

function inIteration(item) {
  return item.iterationMembership?.status !== 'out_of_scope' || item.iterationMembership?.version !== item.version;
}

function itemComplete(item) {
  return Boolean(item.manualCompletion?.completedAt)
    || item.category === 'completed'
    || (item.progress && item.progress.total > 0 && item.progress.completed >= item.progress.total);
}

function matchesSearch(item, q) {
  if (!q) return true;
  const hay = [
    item.title,
    item.id,
    ...(item.repos || []),
    ...((item.branches || []).map((b) => b.name || '')),
    ...((item.members || []).map((m) => `${m.id} ${m.title}`)),
  ].join(' ').toLowerCase();
  return hay.includes(q.toLowerCase());
}

function activityMap() {
  const threads = state.snapshot?.activity?.threads || [];
  return Object.fromEntries(threads.map((t) => [t.threadId, t]));
}

function isItemRunning(item, actMap) {
  return Boolean(item.threadId && actMap[item.threadId]?.status === 'running');
}

function blockerColor(kind) {
  return { ready: 'teal', confirm: 'blue', frontend: 'violet', token: 'red', qa: 'amber', other: 'neutral' }[kind] || 'neutral';
}

function allVersions() {
  const items = state.snapshot?.items || [];
  const set = new Set();
  for (const item of items) {
    for (const v of itemVersions(item)) set.add(v);
  }
  return [...set].sort().reverse();
}

function reconcileVersion() {
  const versions = allVersions();
  if (!state.selectedVersion || (state.selectedVersion !== 'all' && !versions.includes(state.selectedVersion))) {
    state.selectedVersion = versions[0] || 'all';
  }
  localStorage.setItem('wb_panel_version', state.selectedVersion);
}

function scopedItems() {
  const items = state.snapshot?.items || [];
  if (state.selectedVersion === 'all') return items;
  return items.filter((item) => itemVersions(item).includes(state.selectedVersion));
}

function sortItems(list, actMap) {
  return [...list].sort((a, b) => {
    const ar = isItemRunning(a, actMap) ? 1 : 0;
    const br = isItemRunning(b, actMap) ? 1 : 0;
    if (ar !== br) return br - ar;
    const aa = a.derived?.actionable ? 1 : 0;
    const ba = b.derived?.actionable ? 1 : 0;
    if (aa !== ba) return ba - aa;
    const rank = { testing: 0, waiting: 1, unverified: 2, completed: 3 };
    const ac = itemComplete(a) ? 'completed' : (a.category || 'unverified');
    const bc = itemComplete(b) ? 'completed' : (b.category || 'unverified');
    return (rank[ac] ?? 4) - (rank[bc] ?? 4);
  });
}

async function fetchSnapshot(silent = false) {
  try {
    const resp = await fetch('/api/panel/snapshot', { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data.ok) throw new Error(data.error || '读取快照失败');
    state.snapshot = data.result;
    state.steps = data.result.steps || [];
    state.platform = data.result.platform || '';
    reconcileVersion();
    syncSelfUpdateFromSnapshot(data.result.selfUpdate);
    renderAll();
    if (state.rightTab === 'release' && state.loadedReleaseVersion !== state.selectedVersion && !state.loadingRelease) {
      loadReleaseSummary(true);
    }
  } catch (err) {
    if (!silent) showNotice(`读取工作台状态失败：${err.message}`, true);
  }
}

async function loadReleaseSummary(silent = false) {
  const version = state.selectedVersion || 'all';
  state.loadingRelease = true;
  state.loadedReleaseVersion = version;
  if (!silent) renderRightPane();
  try {
    state.releaseSummary = await apiAction('releaseSummary', { version });
  } catch (err) {
    state.loadedReleaseVersion = null;
    if (!silent) showNotice(`加载发版总览失败：${err.message}`, true);
  } finally {
    state.loadingRelease = false;
    renderRightPane();
  }
}

function renderHeader() {
  const snap = state.snapshot;
  if (!snap) return;

  const versions = allVersions();
  const select = $('#iteration-select');
  const allActiveCount = (snap.items || []).filter(inIteration).length;
  const optionsHtml = versions.map((v) => {
    const cnt = (snap.items || []).filter((i) => itemVersions(i).includes(v) && inIteration(i)).length;
    return `<option value="${esc(v)}"${v === state.selectedVersion ? ' selected' : ''}>SOM-${esc(v)} · ${cnt} 项</option>`;
  }).join('') + `<option value="all"${state.selectedVersion === 'all' ? ' selected' : ''}>全部迭代 · ${allActiveCount} 项</option>`;
  if (select.innerHTML !== optionsHtml) select.innerHTML = optionsHtml;
  select.value = state.selectedVersion;

  const actMap = activityMap();
  const runningThreads = (snap.activity?.threads || []).filter((t) => t.status === 'running');
  const workingPill = $('#working-pill');
  if (runningThreads.length > 0) {
    workingPill.textContent = `● ${runningThreads.length} 工作中`;
    workingPill.className = 'chip-btn blue active';
  } else {
    workingPill.textContent = '0 工作中';
    workingPill.className = 'chip-btn neutral';
  }

  const versionItems = scopedItems();
  const active = versionItems.filter(inIteration);
  const completed = active.filter(itemComplete).length;
  const pending = active.filter((i) => !itemComplete(i));
  const workingInScope = pending.filter((i) => isItemRunning(i, actMap)).length;
  $('#header-summary').textContent = `${workingInScope} 工作中 · ${completed} 已完成 · ${pending.length} 待推进`;

  // Client segment
  $$('#client-segment button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.client === snap.activeClient);
  });

  // Test token placeholder
  const tokenInput = $('#test-token-input');
  const tok = snap.testToken;
  if (document.activeElement !== tokenInput) {
    tokenInput.placeholder = tok?.configured
      ? `已存 ${tok.masked || '****'}（${compactTime(tok.updatedAt)}），粘贴新值覆盖`
      : '粘贴测试环境 Token 后点保存';
  }

  // Qingzhou test lane
  const laneInput = $('#lane-input');
  const laneStatus = $('#lane-status');
  const laneOffBtn = $('#btn-lane-off');
  const lane = snap.qingzhouLane;
  if (laneInput && laneStatus && laneOffBtn) {
    const enabled = Boolean(lane?.enabled);
    laneStatus.classList.toggle('active', enabled);
    if (enabled) {
      const count = lane.serviceCount || lane.services?.length || 0;
      laneStatus.textContent = lane.mode === 'iteration' && lane.iteration
        ? `已开启 · ${lane.iteration}（${count}服务）`
        : `已开启（${Math.max(1, count)}项）`;
      const tip = `通过 Clash + 本机 Whistle 仅对 *.ali-test / *.ali-dev 注入：\nbaggage: ${lane.baggage || ''}`;
      laneStatus.title = tip;
      laneInput.title = tip;
      if (document.activeElement !== laneInput) {
        laneInput.placeholder = `当前：${lane.input || lane.iteration || ''}，填新迭代号或 baggage 覆盖`;
      }
      laneOffBtn.hidden = false;
    } else {
      laneStatus.textContent = '未开启';
      const tip = '填迭代号（如 i20261221）会自动对默认 15 个前后端服务统一加泳道；也可直接粘贴完整 baggage（带 =）。仅对测试/开发域名生效。';
      laneStatus.title = tip;
      laneInput.title = tip;
      if (document.activeElement !== laneInput) {
        laneInput.placeholder = lane?.input
          ? `上次：${lane.input} · 填迭代号(如 i20261221)或直接点设置复用`
          : '填迭代号(如 i20261221)或完整 baggage，回车或点设置';
      }
      laneOffBtn.hidden = true;
    }
  }

  // OCR status in more menu
  const ocr = snap.ocr;
  $('#menu-ocr-status').textContent = ocr?.readyForQoderDelegate
    ? 'OCR × Qoder 审查：已就绪'
    : (ocr?.installed ? 'OCR × Qoder 审查：缺 Qoder Skill' : 'OCR × Qoder 审查：待安装');

  // Footer
  const feishuTs = compactTime(snap.timestamps?.feishuVerifiedAt || snap.requirementRefresh?.lastSuccessAt);
  const localTs = compactTime(snap.timestamps?.localUpdatedAt);
  $('#footer-status').textContent = `飞书核验 ${feishuTs}  ·  本地更新 ${localTs}  ·  ${clientShort(snap.activeClient)}`;
  $('#footer-hint').textContent = state.platform === 'win32' ? 'Windows 独立插件工作台' : '本地插件工作台';
}

function renderReqCard(item, actMap) {
  const derived = item.derived || {};
  const complete = itemComplete(item);
  const running = isItemRunning(item, actMap);
  const selected = state.rightTab === 'detail' && state.selectedId === item.id;
  const client = item.threadClient || (item.threadId ? 'codex' : null);

  let badgeText = derived.statusLabel || '待推进';
  let badgeTone = 'teal';
  if (!inIteration(item)) { badgeText = '已移出'; badgeTone = 'neutral'; }
  else if (complete) { badgeText = '已完成'; badgeTone = 'teal'; }
  else if (running) { badgeText = '● 工作中'; badgeTone = 'blue'; }
  else if (derived.blocker?.kind && derived.blocker.kind !== 'ready' && derived.blocker.kind !== 'none') {
    badgeText = derived.blocker.label || badgeText;
    badgeTone = blockerColor(derived.blocker.kind);
  } else if (!item.threadId) {
    badgeText = '待创建会话';
    badgeTone = 'blue';
  }

  const extraBadges = [];
  if (client) extraBadges.push(`<span class="badge ${clientBadgeColor(client)}">${esc(clientShort(client))}</span>`);
  if (item.manualCompletion?.completedAt) extraBadges.push('<span class="badge teal">人工完结</span>');
  else if (item.releaseMeta?.analysis?.conflicts?.length) extraBadges.push('<span class="badge red">DDL冲突</span>');
  else if (item.releaseMeta?.sqlCheck === 'pending' && item.releaseMeta?.analysis?.sqlNeeded) extraBadges.push('<span class="badge amber">需DMS</span>');
  else if (item.releaseMeta?.configCheck === 'pending' && item.releaseMeta?.analysis?.configNeeded) extraBadges.push('<span class="badge violet">需核配置</span>');

  const done = item.progress?.completed ?? 0;
  const total = item.progress?.total ?? (state.steps.length || 14);
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

  const usageItem = state.snapshot?.usage?.items?.[item.id];
  const usageTokens = Number(usageItem?.usage?.totalTokens || 0);
  const usageUsd = Number(usageItem?.cost?.estimatedUSD || 0);
  const usageCredits = Number(usageItem?.credits || 0);
  const usageHtml = usageItem && (usageTokens > 0 || usageUsd > 0 || usageCredits > 0)
    ? `<div class="row between req-meta"><span>${usageTokens > 0 ? `<b>${compactTokens(usageTokens)}</b> Token` : ''}${usageUsd > 0 ? `${usageTokens > 0 ? ' · ' : ''}≈ ${fmtUsd(usageUsd)}` : ''}${usageCredits > 0 ? `${(usageTokens > 0 || usageUsd > 0) ? ' · ' : ''}${usageCredits} Credits` : ''}</span><span>${usageItem.requests ? `${usageItem.requests} 次请求` : ''}</span></div>`
    : '';

  const liveHtml = running
    ? `<div class="live-line">● ${esc(clientShort(actMap[item.threadId]?.client || client || state.snapshot.activeClient))} 正在执行 · 活动 ${esc(compactTime(actMap[item.threadId]?.lastActivityAt))}</div>`
    : '';

  const nextHtml = !complete && inIteration(item) && derived.nextAction
    ? `<div class="req-next">${esc(derived.nextAction)}</div>`
    : '';

  const primaryAction = item.threadId
    ? `<button class="chip-btn blue" data-copy-prompt="${esc(item.id)}" type="button">复制继续指令</button>`
    : `<button class="solid-btn" data-create-draft="${esc(item.id)}" type="button">创建会话</button>`;

  return `
    <article class="glass-card card-box${selected ? ' selected' : ''}" data-card-id="${esc(item.id)}">
      <div class="row">
        <span class="req-meta mono">#${esc(item.id)}</span>
        ${extraBadges.join('')}
        <span class="spacer"></span>
        <span class="badge ${badgeTone}">${esc(badgeText)}</span>
      </div>
      <h3 class="req-title" data-open-detail="${esc(item.id)}">${esc(item.title)}</h3>
      <div class="req-meta">${esc(derived.stage || item.currentStep || '交付进度待核对')}</div>
      ${liveHtml}
      <div class="progress-row">
        <progress class="progress-bar${complete ? ' done' : ''}" max="100" value="${pct}"></progress>
        <span class="progress-text">${done}/${total}</span>
      </div>
      ${usageHtml}
      ${nextHtml}
      <div class="row">
        <button class="link-btn${selected ? ' teal' : ''}" data-open-detail="${esc(item.id)}" type="button">${selected ? '查看中' : '详情'}</button>
        <span class="spacer"></span>
        ${item.source?.url ? `<a class="link-btn muted" href="${esc(item.source.url)}" target="_blank" rel="noreferrer">飞书 ↗</a>` : ''}
        ${primaryAction}
      </div>
    </article>
  `;
}

function renderLeftPane() {
  const snap = state.snapshot;
  const container = $('#left-scroll');
  if (!snap) return;

  const prevScroll = container.scrollTop;
  const actMap = activityMap();
  const parts = [];

  // 1. Working overview card
  const runningThreads = (snap.activity?.threads || []).filter((t) => t.status === 'running');
  if (runningThreads.length > 0) {
    const rows = runningThreads.map((t) => {
      const matched = (snap.items || []).find((i) => i.threadId === t.threadId);
      const title = matched ? matched.title : (t.title || `${clientShort(t.client)} 活跃会话`);
      return `
        <div class="row nowrap">
          <span class="dot-blue">●</span>
          <span class="badge ${clientBadgeColor(t.client)}">${esc(clientShort(t.client))}</span>
          <span class="ellipsis-title">${esc(title)}</span>
          ${matched ? `<button class="link-btn" data-open-detail="${esc(matched.id)}" type="button">详情</button>` : '<span class="badge neutral">未关联</span>'}
        </div>
      `;
    }).join('');
    parts.push(`
      <section class="glass-card card-box">
        <div class="row">
          <strong class="blue-heading">⚡ 正在工作 · ${runningThreads.length} 个任务</strong>
          <span class="spacer"></span>
          <button class="link-btn" data-toggle-working="1" type="button">${state.workingExpanded ? '收起 ↑' : '展开 ↓'}</button>
        </div>
        ${state.workingExpanded ? rows : ''}
      </section>
    `);
  }

  // 2. Refresh summary card
  const ref = snap.requirementRefresh;
  if (ref?.status === 'running' || ref?.lastResult?.summary) {
    parts.push(`
      <section class="glass-card soft card-box">
        <div class="row">
          <strong class="sub-heading">${ref.status === 'running' ? '正在同步飞书需求…' : `最近刷新 · ${compactTime(ref.lastSuccessAt)}`}</strong>
          <span class="spacer"></span>
          ${ref.lastResult?.warnings?.length ? `<span class="badge amber">${ref.lastResult.warnings.length} 项提示</span>` : ''}
        </div>
        <div class="req-meta">${esc(ref.message || ref.lastResult?.summary || '')}</div>
      </section>
    `);
  }

  const versionItems = scopedItems();
  const active = versionItems.filter(inIteration);
  const removed = versionItems.filter((i) => !inIteration(i));
  const pending = active.filter((i) => !itemComplete(i));
  const q = state.search.trim();

  if (state.listFilter === 'pending') {
    const workingList = pending.filter((i) => isItemRunning(i, actMap));
    const readyList = pending.filter((i) => !isItemRunning(i, actMap) && i.derived?.actionable);
    const byBlocker = { confirm: [], frontend: [], token: [], qa: [], other: [] };
    for (const item of pending) {
      if (isItemRunning(item, actMap) || item.derived?.actionable) continue;
      const k = item.derived?.blocker?.kind;
      if (byBlocker[k]) byBlocker[k].push(item);
      else byBlocker.other.push(item);
    }

    const chips = [
      ['all', '全部', pending.length, 'blue'],
      ['working', '工作中', workingList.length, 'blue'],
      ['ready', '可继续', readyList.length, 'teal'],
      ['confirm', '等你确认', byBlocker.confirm.length, 'blue'],
      ['frontend', '等前端', byBlocker.frontend.length, 'violet'],
      ['token', '等Token', byBlocker.token.length, 'red'],
      ['qa', '等QA', byBlocker.qa.length, 'amber'],
    ];
    parts.push(`
      <div class="glass-card soft card-box">
        <div class="blocker-chips">
          ${chips.map(([k, label, cnt, tone]) => `
            <button type="button" class="chip-btn ${tone}${state.blockerFilter === k ? ' active' : ''}" data-blocker="${k}" ${cnt === 0 && k !== 'all' ? 'disabled' : ''}>${label} ${cnt}</button>
          `).join('')}
        </div>
      </div>
    `);

    if (!q && state.blockerFilter === 'all') {
      const groups = [
        ['正在工作', 'blue', sortItems(workingList, actMap)],
        ['今天可继续', 'teal', sortItems(readyList, actMap)],
        ['等你确认', 'blue', sortItems(byBlocker.confirm, actMap)],
        ['等前端', 'violet', sortItems(byBlocker.frontend, actMap)],
        ['等测试 Token', 'red', sortItems(byBlocker.token, actMap)],
        ['等 QA', 'amber', sortItems(byBlocker.qa, actMap)],
        ['其他阻塞', 'neutral', sortItems(byBlocker.other, actMap)],
      ];
      let any = false;
      for (const [title, tone, list] of groups) {
        if (!list.length) continue;
        any = true;
        parts.push(`<div class="group-header"><span>${esc(title)}</span><span class="badge ${tone}">${list.length} 项</span></div>`);
        for (const item of list) parts.push(renderReqCard(item, actMap));
      }
      if (!any) {
        parts.push('<div class="glass-card empty-box"><strong>暂无待推进需求</strong><span>点击右上角「刷新需求」同步飞书研发列表。</span></div>');
      }
    } else {
      const filtered = sortItems(pending.filter((item) => {
        if (!matchesSearch(item, q)) return false;
        const run = isItemRunning(item, actMap);
        if (state.blockerFilter === 'all') return true;
        if (state.blockerFilter === 'working') return run;
        if (state.blockerFilter === 'ready') return !run && item.derived?.actionable;
        return !run && !item.derived?.actionable && item.derived?.blocker?.kind === state.blockerFilter;
      }), actMap);
      if (filtered.length) {
        for (const item of filtered) parts.push(renderReqCard(item, actMap));
      } else {
        parts.push('<div class="glass-card empty-box"><strong>没有匹配的需求</strong><button class="chip-btn blue" data-reset-filter="1" type="button">显示全部待推进</button></div>');
      }
    }
  } else {
    const pool = state.listFilter === 'removed' ? removed : active;
    const visible = sortItems(pool.filter((i) => matchesSearch(i, q)), actMap);
    if (visible.length) {
      for (const item of visible) parts.push(renderReqCard(item, actMap));
    } else {
      parts.push('<div class="glass-card empty-box"><strong>暂无需求记录</strong><span>可切换筛选或点击右上角「刷新需求」。</span></div>');
    }
  }

  container.innerHTML = parts.join('');
  container.scrollTop = prevScroll;
}

function renderReleaseOverviewPane() {
  const verLabel = state.selectedVersion === 'all' ? '全部迭代' : `SOM-${state.selectedVersion}`;
  $('#right-meta').textContent = `${verLabel} 发版汇总`;
  const sum = state.releaseSummary;

  const headHtml = `
    <div class="row">
      <div class="section-title">📦 发版总览 · ${esc(verLabel)}</div>
      <span class="spacer"></span>
      <button class="chip-btn violet" data-action="analyze-iter" type="button" ${state.analyzingIteration ? 'disabled' : ''}>${state.analyzingIteration ? '识别中…' : '智能识别本迭代'}</button>
      ${sum ? '<button class="solid-btn teal" data-action="copy-release" type="button">复制清单</button>' : ''}
      <button class="chip-btn blue" data-action="refresh-release" type="button" ${state.loadingRelease ? 'disabled' : ''}>${state.loadingRelease ? '刷新中…' : '刷新'}</button>
    </div>
  `;

  if (!sum) {
    return `${headHtml}<div class="glass-card empty-box">${state.loadingRelease ? '正在汇总本迭代服务分支、SQL/配置清单与费用明细…' : '暂未获取到发版总览数据，点击右上角「刷新」加载。'}</div>`;
  }

  const parts = [headHtml];

  // 1. KPI Grid
  parts.push(`
    <section class="glass-card card-box">
      <div class="kpi-grid">
        <div class="kpi-item"><span class="kpi-label">迭代需求</span><span class="kpi-val teal">${sum.completedCount}/${sum.totalRequirements} 完结</span></div>
        <div class="kpi-item"><span class="kpi-label">QA / 准备</span><span class="kpi-val blue">${sum.qaDoneCount} / ${sum.prepDoneCount}</span></div>
        <div class="kpi-item"><span class="kpi-label">待线上核验</span><span class="kpi-val ${sum.prodVerifyPendingCount > 0 ? 'amber' : 'teal'}">${sum.prodVerifyPendingCount} 项</span></div>
        <div class="kpi-item"><span class="kpi-label">停滞 ≥ 2天</span><span class="kpi-val ${sum.stagnantCount > 0 ? 'amber' : ''}">${sum.stagnantCount} 项</span></div>
      </div>
    </section>
  `);

  // 2. Feishu Release Doc
  const doc = sum.releaseDoc;
  if (doc?.url) {
    parts.push(`
      <section class="glass-card card-box">
        <div class="row">
          <strong class="card-heading">📄 ${esc(doc.title || `${verLabel} 发版文档`)}</strong>
          ${doc.revisionId ? `<span class="badge teal">rev ${esc(doc.revisionId)}</span>` : ''}
          <span class="spacer"></span>
          <button class="chip-btn teal" data-copy-text="${esc(doc.url)}" type="button">复制链接</button>
          <a class="solid-btn no-underline" href="${esc(doc.url)}" target="_blank" rel="noreferrer">打开飞书文档</a>
        </div>
        <a class="doc-url mono" href="${esc(doc.url)}" target="_blank" rel="noreferrer">${esc(doc.url)}</a>
        <div class="req-meta">最近同步：${esc(compactTime(doc.updatedAt))} · 重复点击「智能识别本迭代」将原地更新本文档</div>
      </section>
    `);
  } else {
    parts.push(`
      <section class="glass-card soft card-box">
        <div class="row"><strong class="card-heading">📄 飞书发版文档</strong><span class="badge neutral">未生成</span></div>
        <div class="req-meta">点击上方「智能识别本迭代」会自动扫描并生成本迭代飞书发版文档。</div>
      </section>
    `);
  }

  // 3. som-radar Release Monitor Bot
  const mon = sum.releaseMonitor;
  const monUrl = mon?.monitorUrl || 'https://som-radar--som.ali-test.xlbsoft.com/#/log-monitor';
  const monOther = mon?.status === 'other_version';
  const monConfigured = !monOther && Boolean(mon?.chatId) && (mon?.rules?.length > 0);
  if (monConfigured) {
    const stage = mon.stage || (mon.enabled ? 'full' : 'paused');
    const stageLabel = stage === 'full' ? '灰度+生产全开' : (stage === 'gray' ? '仅灰度监控' : '已暂停');
    const stageTone = stage === 'full' ? 'teal' : (stage === 'gray' ? 'blue' : 'amber');
    const apis = mon.monitoredApis || [];
    parts.push(`
      <section class="glass-card card-box">
        <div class="row">
          <strong class="card-heading">🔔 发布监控机器人</strong>
          <span class="badge ${stageTone}">${stageLabel}</span>
          ${mon.ruleId ? `<span class="badge neutral mono">${esc(mon.ruleId)}</span>` : ''}
          <span class="spacer"></span>
          <button class="chip-btn violet" data-action="monitor-setup" type="button" ${state.settingUpMonitor ? 'disabled' : ''}>${state.settingUpMonitor ? '更新中…' : '更新规则'}</button>
          <a class="chip-btn blue no-underline" href="${esc(monUrl)}" target="_blank" rel="noreferrer">som-radar</a>
        </div>
        <div class="row">
          <button class="chip-btn amber${stage === 'paused' ? ' active' : ''}" data-monitor-stage="paused" type="button" ${state.togglingMonitor ? 'disabled' : ''}>暂停</button>
          <button class="chip-btn blue${stage === 'gray' ? ' active' : ''}" data-monitor-stage="gray" type="button" ${state.togglingMonitor ? 'disabled' : ''}>仅灰度</button>
          <button class="chip-btn teal${stage === 'full' ? ' active' : ''}" data-monitor-stage="full" type="button" ${state.togglingMonitor ? 'disabled' : ''}>灰度+生产</button>
          <span class="spacer"></span>
          ${apis.length ? `<button class="link-btn" data-toggle-mon-apis="1" type="button">${state.monitorApisExpanded ? '收起接口 ↑' : `展开 ${apis.length} 个精准监控接口 ↓`}</button>` : ''}
        </div>
        ${mon.activationHint ? `<div class="req-meta">${esc(mon.activationHint)}</div>` : ''}
        ${state.monitorApisExpanded && apis.length ? `
          <div class="sub-list">
            ${apis.slice(0, 20).map((a) => `<div class="sub-item"><span class="mono mono-blue">${esc(a.api)}</span><span class="req-meta">${esc(a.service || '')} · ${esc(a.requirementTitle || '')}</span></div>`).join('')}
          </div>
        ` : ''}
      </section>
    `);
  } else if (monOther) {
    parts.push(`
      <section class="glass-card card-box">
        <div class="row">
          <strong class="card-heading">🔔 发布监控机器人</strong>
          <span class="badge blue">当前绑定 SOM-${esc(mon.activeVersion)}</span>
          <span class="spacer"></span>
          <button class="solid-btn teal" data-action="monitor-setup" type="button" ${state.settingUpMonitor ? 'disabled' : ''}>${state.settingUpMonitor ? '切换中…' : '切换监控到本迭代'}</button>
          <a class="chip-btn blue no-underline" href="${esc(monUrl)}" target="_blank" rel="noreferrer">som-radar</a>
        </div>
        <div class="req-meta">当前同一条监控规则（${esc(mon.ruleId || '固定规则')}）正监控 SOM-${esc(mon.activeVersion)}；点击「切换监控到本迭代」将直接原地覆盖更新，并复用现有飞书告警群。</div>
      </section>
    `);
  } else {
    parts.push(`
      <section class="glass-card soft card-box">
        <div class="row">
          <strong class="card-heading">🔔 发布监控机器人</strong>
          <span class="badge neutral">未配置</span>
          <span class="spacer"></span>
          <button class="solid-btn teal" data-action="monitor-setup" type="button" ${state.settingUpMonitor ? 'disabled' : ''}>${state.settingUpMonitor ? '配置中…' : '一键添加监控机器人'}</button>
          <a class="chip-btn blue no-underline" href="${esc(monUrl)}" target="_blank" rel="noreferrer">som-radar</a>
        </div>
        <div class="req-meta">一键拉飞书群并在 som-radar 创建单条跨迭代复用规则，自动从 Java diff 反向追踪精准接口防误报。</div>
      </section>
    `);
  }

  // 4. DDL Conflicts
  if (sum.conflicts?.length) {
    parts.push(`
      <section class="glass-card card-box danger-card">
        <strong class="danger-title">⚠ 高危提醒：跨需求 DDL / 索引冲突（${sum.conflicts.length}）</strong>
        ${sum.conflicts.map((c) => `<div class="req-next">• ${esc(c)}</div>`).join('')}
      </section>
    `);
  }

  // 5. Cost Summary
  const cost = sum.costSummary;
  if (cost) {
    const clientSummary = [];
    const bc = cost.byClient || {};
    if (bc.qoder?.tasks > 0) clientSummary.push(`Qoder: ${bc.qoder.tasks} 项${bc.qoder.credits > 0 ? ` / ${bc.qoder.credits} Credits` : ''}`);
    if (bc.antigravity?.tasks > 0) clientSummary.push(`Antigravity: ${bc.antigravity.tasks} 项 / ${compactTokens(bc.antigravity.tokens)} / ≈${fmtUsd(bc.antigravity.estimatedUSD)}`);
    if (bc.codex?.tasks > 0) clientSummary.push(`Codex: ${bc.codex.tasks} 项 / ${compactTokens(bc.codex.tokens)} / ≈${fmtUsd(bc.codex.estimatedUSD)}`);
    parts.push(`
      <section class="glass-card card-box">
        <div class="kpi-grid">
          <div class="kpi-item"><span class="kpi-label">本迭代累计 Token</span><span class="kpi-val blue">${compactTokens(cost.totalTokens)}</span></div>
          <div class="kpi-item"><span class="kpi-label">估算总价值</span><span class="kpi-val teal">≈ ${fmtUsd(cost.estimatedUSD)}</span></div>
        </div>
        ${clientSummary.length ? `<div class="req-meta">${esc(clientSummary.join('  |  '))}</div>` : ''}
      </section>
    `);
  }

  // 6. Pending Prod Verify
  const prodVerifyList = sum.prodVerifyQueue || sum.prodVerifyItems || [];
  if (prodVerifyList.length) {
    parts.push(`
      <div class="section-title">📈 待线上核验清单（${prodVerifyList.length}）</div>
      <div class="sub-list">
        ${prodVerifyList.map((entry) => `
          <div class="sub-item">
            <div class="row">
              <span class="badge amber">${entry.due ? '已到期' : '待复查'}</span>
              <strong class="sub-heading">${esc(entry.title)}</strong>
              <span class="spacer"></span>
              <button class="link-btn" data-open-detail="${esc(entry.id)}" type="button">详情 →</button>
            </div>
            ${entry.note ? `<div class="req-meta">${esc(entry.note)}</div>` : ''}
          </div>
        `).join('')}
      </div>
    `);
  }

  // 6b. SQL / Config checklists
  if (sum.sqlItems?.length) {
    parts.push(`
      <div class="section-title">🗄 上线前 SQL / DMS 清单（${sum.sqlItems.length}）</div>
      <div class="sub-list">
        ${sum.sqlItems.map((entry) => `
          <div class="sub-item">
            <div class="row">
              <span class="badge ${entry.status === 'done' ? 'teal' : 'amber'}">${entry.status === 'done' ? '已核对' : '待处理'}</span>
              <strong class="sub-heading">${esc(entry.title)}</strong>
              <span class="spacer"></span>
              <button class="link-btn" data-open-detail="${esc(entry.id)}" type="button">详情 →</button>
            </div>
            ${entry.note ? `<div class="req-meta">${esc(entry.note)}</div>` : ''}
          </div>
        `).join('')}
      </div>
    `);
  }

  if (sum.configItems?.length) {
    parts.push(`
      <div class="section-title">⚙ Nacos / 灰度配置清单（${sum.configItems.length}）</div>
      <div class="sub-list">
        ${sum.configItems.map((entry) => `
          <div class="sub-item">
            <div class="row">
              <span class="badge ${entry.status === 'done' ? 'teal' : 'violet'}">${entry.status === 'done' ? '已核对' : '待处理'}</span>
              <strong class="sub-heading">${esc(entry.title)}</strong>
              <span class="spacer"></span>
              <button class="link-btn" data-open-detail="${esc(entry.id)}" type="button">详情 →</button>
            </div>
            ${entry.note ? `<div class="req-meta">${esc(entry.note)}</div>` : ''}
          </div>
        `).join('')}
      </div>
    `);
  }

  // 7. Services
  if (sum.services?.length) {
    parts.push(`
      <div class="section-title">🖥 涉及服务与分支（${sum.services.length}）</div>
      <div class="sub-list">
        ${sum.services.map((svc) => `
          <section class="glass-card soft card-box">
            <div class="row">
              <strong>${esc(svc.service)}</strong>
              <span class="badge blue">${svc.count} 项需求</span>
            </div>
            ${(svc.items || svc.requirements || []).map((req) => `
              <div class="row between">
                <span class="svc-req-title">${esc(req.title)}${req.branch ? ` <span class="badge neutral mono">${esc(req.branch)}</span>` : ''}</span>
                <button class="link-btn" data-open-detail="${esc(req.id)}" type="button">详情 →</button>
              </div>
            `).join('')}
          </section>
        `).join('')}
      </div>
    `);
  }

  return parts.join('');
}

function renderDetailPane() {
  const snap = state.snapshot;
  const item = (snap?.items || []).find((i) => i.id === state.selectedId);
  if (!item) {
    $('#right-meta').textContent = '从左侧点击任意需求查看详情';
    const picks = sortItems(scopedItems().filter((i) => inIteration(i) && !itemComplete(i)), activityMap()).slice(0, 4);
    return `
      <section class="glass-card card-box">
        <div class="section-title">👉 从左侧选择一项需求</div>
        <div class="req-next">点击左侧任意任务卡片的标题或「详情」，即可在此查看完整 14 步进度、OCR × Qoder 审查包、分支预检、上线清单与用量明细。</div>
        ${picks.map((p) => `<button class="chip-btn blue pick-btn" data-open-detail="${esc(p.id)}" type="button">${esc(p.title)} →</button>`).join('')}
      </section>
    `;
  }

  $('#right-meta').textContent = `SOM-${item.version} · #${item.id}`;
  const derived = item.derived || {};
  const complete = itemComplete(item);
  const done = item.progress?.completed ?? 0;
  const total = item.progress?.total ?? (state.steps.length || 14);
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const ocr = state.reviews[item.id];
  const pf = state.preflights[item.id];
  const scan = state.cleanupScans[item.id];

  const parts = [];

  // Hero
  parts.push(`
    <section class="glass-card card-box">
      <div class="row">
        <span class="badge violet">${esc(item.priority || '需求')}</span>
        ${item.threadClient ? `<span class="badge ${clientBadgeColor(item.threadClient)}">${esc(clientShort(item.threadClient))}</span>` : ''}
        <span class="spacer"></span>
        <span class="badge ${complete ? 'teal' : 'blue'}">${esc(complete ? '已完成' : (derived.blocker?.label || derived.statusLabel || '进行中'))}</span>
      </div>
      <h2 class="detail-title">${esc(item.title)}</h2>
      <div class="req-meta">${esc(derived.stage || '')}</div>
      <div class="progress-row">
        <progress class="progress-bar${complete ? ' done' : ''}" max="100" value="${pct}"></progress>
        <span class="progress-text">${done}/${total}</span>
      </div>
      <div class="row">
        <button class="chip-btn blue" data-copy-prompt="${esc(item.id)}" type="button">复制继续指令</button>
        ${!complete ? `<button class="chip-btn teal" data-manual-complete="${esc(item.id)}" type="button">一键完成</button>` : (item.manualCompletion ? `<button class="chip-btn amber" data-reopen="${esc(item.id)}" type="button">撤销完成</button>` : '')}
        <span class="spacer"></span>
        ${item.source?.url ? `<a class="link-btn" href="${esc(item.source.url)}" target="_blank" rel="noreferrer">飞书需求 ↗</a>` : ''}
      </div>
    </section>
  `);

  // Next Action
  if (derived.nextAction && inIteration(item)) {
    const focusStep = state.steps.find((s) => s.key === derived.focusStepKey);
    parts.push(`
      <section class="glass-card card-box">
        <div class="row">
          <div class="section-title">↳ 下一步</div>
          <span class="spacer"></span>
          ${focusStep?.tierShortLabel ? `<span class="badge violet">${esc(focusStep.tierShortLabel)}</span>` : ''}
        </div>
        <div class="detail-body">${esc(derived.nextAction)}</div>
        ${focusStep?.verificationGate ? `<div class="req-meta">验收门禁：${esc(focusStep.verificationGate)}</div>` : ''}
        ${derived.focusStepKey === 'review' ? `<div class="row"><button class="solid-btn violet" data-ocr-review="${esc(item.id)}" type="button" ${state.preparingReview.has(item.id) ? 'disabled' : ''}>${state.preparingReview.has(item.id) ? '生成 OCR 审查包中…' : '准备 OCR × Qoder 审查包'}</button></div>` : ''}
      </section>
    `);
  }

  // Code & Preflight & OCR Review
  parts.push(`
    <div class="row">
      <div class="section-title">🔀 代码与分支</div>
      <span class="spacer"></span>
      <button class="chip-btn violet${ocr ? ' active' : ''}" data-ocr-review="${esc(item.id)}" type="button" ${state.preparingReview.has(item.id) ? 'disabled' : ''}>${state.preparingReview.has(item.id) ? 'OCR分析中…' : 'OCR 审查'}</button>
      <button class="chip-btn neutral" data-scan-cleanup="${esc(item.id)}" type="button" ${state.scanningCleanup.has(item.id) ? 'disabled' : ''}>${state.scanningCleanup.has(item.id) ? '扫描中…' : '扫描清理'}</button>
      <button class="chip-btn blue" data-preflight="${esc(item.id)}" type="button" ${state.preflighting.has(item.id) ? 'disabled' : ''}>${state.preflighting.has(item.id) ? '预检中…' : '分支预检'}</button>
    </div>
  `);

  if (ocr) {
    parts.push(`
      <section class="glass-card card-box">
        <div class="row">
          <strong>🛡 OCR × Qoder (${esc(ocr.model || 'GLM-5.4')})</strong>
          <span class="badge violet">待审 ${ocr.totalReviewable} 文件 · +${ocr.totalInsertions}/-${ocr.totalDeletions}</span>
          <span class="spacer"></span>
          <button class="solid-btn violet" data-copy-ocr="${esc(item.id)}" type="button">复制 Qoder 审查包</button>
        </div>
        <div class="req-next">${esc(ocr.summary)}</div>
        ${ocr.rulePatterns?.length ? `<div class="req-meta">命中规则：${esc(ocr.rulePatterns.slice(0, 6).join('、'))}</div>` : ''}
      </section>
    `);
  }

  if (pf) {
    parts.push(`
      <section class="glass-card soft card-box">
        <div class="row">
          <span class="badge ${pf.status === 'ok' ? 'teal' : (pf.status === 'error' ? 'red' : 'amber')}">预检：${esc(pf.status)}</span>
          <span class="req-meta">${esc(pf.summary)}</span>
        </div>
      </section>
    `);
  }

  if (scan) {
    parts.push(`
      <section class="glass-card soft card-box">
        <div class="row"><span class="badge ${scan.safeCount > 0 ? 'teal' : 'neutral'}">可安全清理 ${scan.safeCount || 0} 项</span></div>
        ${(scan.worktrees || []).map((w) => `<div class="req-meta">Worktree [${esc(w.repo)}] ${esc(w.reason)}</div>`).join('')}
        ${(scan.branches || []).map((b) => `<div class="req-meta">分支 [${esc(b.repo)}] ${esc(b.branch)} — ${esc(b.reason)}</div>`).join('')}
      </section>
    `);
  }

  if ((item.repos || []).length || (item.branches || []).length) {
    parts.push(`
      <section class="glass-card soft card-box">
        ${(item.repos || []).map((repo) => {
          const name = repo.split(/[\\/]/).pop();
          const br = (item.branches || []).find((b) => b.repo === repo || (b.repo || '').split(/[\\/]/).pop() === name);
          return `<div class="row between"><strong class="mono">${esc(name)}</strong><span class="badge blue mono">${esc(br?.name || '分支待核对')}</span></div>`;
        }).join('')}
      </section>
    `);
  }

  // Docs links
  if ((item.links || []).length) {
    parts.push(`
      <div class="section-title">📎 文档与验收</div>
      <div class="row">
        ${item.links.map((l) => `<a class="chip-btn violet no-underline" href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(l.name)} ↗</a>`).join('')}
      </div>
    `);
  }

  // 14 steps
  const statusLabels = { done: '已完成', exempt: '免补跑', running: '执行中', waiting: '等待就绪', pending: '待执行', unknown: '待核对' };
  const statusTone = { done: 'teal', exempt: 'teal', running: 'blue', waiting: 'amber', pending: 'neutral', unknown: 'neutral' };
  parts.push(`
    <div class="section-title">📋 ${state.steps.length} 步交付流程</div>
    <section class="glass-card card-box">
      ${state.steps.map((step, idx) => {
        const rec = Array.isArray(item.steps) ? item.steps.find((s) => s.key === step.key) : item.steps?.[step.key];
        const st = rec?.status || 'unknown';
        const open = state.expandedSteps.has(step.key);
        return `
          <div class="step-row">
            <div class="step-head" data-toggle-step="${esc(step.key)}">
              <span class="badge ${statusTone[st] || 'neutral'}">${String(idx + 1).padStart(2, '0')}</span>
              <span class="step-name">${esc(step.name)}</span>
              <span class="badge ${statusTone[st] || 'neutral'}">${statusLabels[st] || '待核对'}</span>
              <span class="req-meta">${open ? '▾' : '▸'}</span>
            </div>
            ${open ? `
              <div class="step-body">
                <div><b>执行层级：</b>${esc(step.tier || '')} ${esc(step.tierLabel || '')}</div>
                <div><b>验收门禁：</b>${esc(step.verificationGate || '')}</div>
                <div><b>当前依据：</b>${esc(rec?.evidence || rec?.note || '尚未核对原始执行记录。')}</div>
              </div>
            ` : ''}
          </div>
        `;
      }).join('')}
    </section>
  `);

  return parts.join('');
}

function renderSchedulePane() {
  const version = state.selectedVersion === 'all' ? (allVersions()[0] || '') : state.selectedVersion;
  $('#right-meta').textContent = version ? `SOM-${version} 人天排期` : '请选择具体迭代';
  if (!version) {
    return '<div class="glass-card empty-box">请先在左上角选择一个具体迭代。</div>';
  }
  const existing = state.snapshot?.schedules?.[version];
  const today = new Date().toISOString().slice(0, 10);
  const startDate = existing?.startDate || today;
  const endDate = existing?.endDate || today;
  const excluded = (existing?.excludedDates || []).join(', ');
  const hours = existing?.totalHours || 90;

  return `
    <section class="glass-card card-box">
      <div class="section-title">🗓 SOM-${esc(version)} 自动人天排期（默认 90h）</div>
      <div class="form-grid">
        <div class="field"><label>开始日期</label><input id="sch-start" type="text" value="${esc(startDate)}" placeholder="YYYY-MM-DD"></div>
        <div class="field"><label>结束日期</label><input id="sch-end" type="text" value="${esc(endDate)}" placeholder="YYYY-MM-DD"></div>
        <div class="field"><label>排除休息日（逗号分隔）</label><input id="sch-exclude" type="text" value="${esc(excluded)}" placeholder="2026-12-12, 2026-12-13"></div>
        <div class="field"><label>总工时（小时）</label><input id="sch-hours" type="number" value="${esc(hours)}"></div>
      </div>
      <div class="row">
        <button class="solid-btn" data-save-schedule="${esc(version)}" type="button">生成人天排期表</button>
      </div>
    </section>
    ${existing?.plan?.stories?.length ? `
      <section class="glass-card card-box">
        <div class="row">
          <div class="section-title">📊 已计算排期（共 ${existing.plan.stories.length} 项 · ${existing.plan.allocatedDays ?? existing.plan.targetDays} 人天 / ${existing.plan.allocatedHours ?? existing.plan.targetHours}h）</div>
          <span class="spacer"></span>
          ${existing.plan.markdown ? `<button class="chip-btn teal" data-copy-text="${esc(existing.plan.markdown)}" type="button">复制排期表</button>` : ''}
        </div>
        <div class="sub-list">
          ${existing.plan.stories.map((s) => `
            <div class="sub-item">
              <div class="row between"><strong>${esc(s.title)}</strong><span class="badge blue">${esc(s.totalDays)} 天 (${esc(s.totalHours)}h)</span></div>
              <div class="req-meta">${(s.nodes || s.phases || []).map((p) => `${p.label}: ${(p.startDate || '').slice(5)}~${(p.endDate || '').slice(5)} (${p.days ?? p.hours}${p.days !== undefined ? '天' : 'h'})`).join(' · ')}</div>
            </div>
          `).join('')}
        </div>
      </section>
    ` : '<div class="glass-card soft empty-box">填写开始与结束日期后点击「生成人天排期表」。</div>'}
  `;
}

function renderRightPane() {
  $$('#right-tab-segment button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rightTab === state.rightTab);
  });
  const container = $('#right-scroll');
  const prevScroll = container.scrollTop;
  if (state.rightTab === 'release') container.innerHTML = renderReleaseOverviewPane();
  else if (state.rightTab === 'detail') container.innerHTML = renderDetailPane();
  else container.innerHTML = renderSchedulePane();
  container.scrollTop = prevScroll;
}

function renderAll() {
  renderHeader();
  renderLeftPane();
  renderRightPane();
}

function syncSelfUpdateFromSnapshot(st) {
  if (!st) return;
  const btn = $('#btn-self-update');
  if (st.status === 'running') {
    state.updating = true;
    if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
    showNotice(st.message || '正在后台更新工作台…');
    startUpdatePolling();
  }
}

function startUpdatePolling() {
  if (state.updatePoll) return;
  state.updatePoll = setInterval(async () => {
    try {
      const resp = await fetch('/api/self-update/status', { cache: 'no-store' });
      if (!resp.ok) return;
      const { status } = await resp.json();
      if (!status) return;
      const btn = $('#btn-self-update');
      if (status.status === 'running') {
        if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
        showNotice(status.message || '正在后台更新工作台…');
        return;
      }
      clearInterval(state.updatePoll);
      state.updatePoll = null;
      state.updating = false;
      if (btn) { btn.disabled = false; btn.textContent = '一键更新'; }
      showNotice(status.message || '更新完成', status.status === 'failed');
      showToast(status.message || '更新完成', 3500);
      if (status.status === 'succeeded') setTimeout(() => location.reload(), 1400);
    } catch {
      // 重启中短暂断连，继续等待恢复
    }
  }, 1500);
}

async function triggerSelfUpdate(force = false) {
  if (state.updating) return;
  state.updating = true;
  const btn = $('#btn-self-update');
  if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
  showNotice(force ? '正在启动强制更新并重启工作台…' : '正在拉取最新代码并更新工作台…');
  try {
    const res = await apiAction('runSelfUpdate', { force });
    if (res.upToDate) {
      state.updating = false;
      if (btn) { btn.disabled = false; btn.textContent = '一键更新'; }
      showNotice(res.message || '当前已是最新版本，无需更新。');
      showToast(res.message || '当前已是最新版本');
      return;
    }
    showNotice(res.message || '正在后台更新工作台…');
    startUpdatePolling();
  } catch (err) {
    state.updating = false;
    if (btn) { btn.disabled = false; btn.textContent = '一键更新'; }
    showNotice(`一键更新失败：${err.message}`, true);
  }
}

function openDetail(id) {
  state.selectedId = id;
  state.rightTab = 'detail';
  $('#right-scroll').scrollTop = 0;
  renderLeftPane();
  renderRightPane();
}

// Global UI Event Bindings
$('#iteration-select').addEventListener('change', (e) => {
  state.selectedVersion = e.target.value;
  localStorage.setItem('wb_panel_version', state.selectedVersion);
  state.blockerFilter = 'all';
  state.loadedReleaseVersion = null;
  renderAll();
  if (state.rightTab === 'release') loadReleaseSummary();
});

$('#working-pill').addEventListener('click', () => {
  state.listFilter = 'pending';
  state.blockerFilter = 'working';
  $$('#list-filter-segment button').forEach((b) => b.classList.toggle('active', b.dataset.listFilter === 'pending'));
  renderLeftPane();
});

$('#btn-self-update').addEventListener('click', () => triggerSelfUpdate(false));

$('#btn-refresh').addEventListener('click', async () => {
  showNotice('正在从已登录 Chrome 同步飞书需求列表…');
  try {
    await apiAction('refreshRequirements');
    showToast('已启动同步，如 Chrome 弹出授权请点击 Allow');
    setTimeout(() => fetchSnapshot(true), 2000);
  } catch (err) {
    showNotice(`刷新需求失败：${err.message}`, true);
  }
});

$('#btn-more').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = $('#more-menu');
  menu.hidden = !menu.hidden;
});
document.addEventListener('click', () => { $('#more-menu').hidden = true; });
$('#more-menu').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-menu]');
  if (!btn) return;
  $('#more-menu').hidden = true;
  const cmd = btn.dataset.menu;
  if (cmd === 'sync') $('#btn-refresh').click();
  else if (cmd === 'update') triggerSelfUpdate(false);
  else if (cmd === 'update-force') triggerSelfUpdate(true);
  else if (cmd === 'check-client') {
    try {
      const res = await apiAction('checkClient', { client: state.snapshot?.activeClient });
      showNotice(res.message || '连接已核对。');
      showToast('客户端连接正常');
    } catch (err) {
      showNotice(`连接检查失败：${err.message}`, true);
    }
  }
});

$('#client-segment').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-client]');
  if (!btn) return;
  try {
    await apiAction('setClient', { client: btn.dataset.client });
    showToast(`已切换客户端为 ${clientShort(btn.dataset.client)}`);
    await fetchSnapshot(true);
  } catch (err) {
    showNotice(`切换客户端失败：${err.message}`, true);
  }
});

$('#btn-token-save').addEventListener('click', async () => {
  const input = $('#test-token-input');
  const val = input.value.trim();
  if (!val) { showToast('请先粘贴测试环境 Token'); return; }
  try {
    const res = await apiAction('setTestToken', { testToken: val });
    input.value = '';
    showToast(res.message || '测试 Token 已保存');
    await fetchSnapshot(true);
  } catch (err) {
    showNotice(`保存测试 Token 失败：${err.message}`, true);
  }
});

$('#btn-token-clear').addEventListener('click', async () => {
  try {
    await apiAction('setTestToken', { testToken: '' });
    $('#test-token-input').value = '';
    showToast('已清空测试 Token');
    await fetchSnapshot(true);
  } catch (err) {
    showNotice(`清空测试 Token 失败：${err.message}`, true);
  }
});

async function submitQingzhouLane() {
  const input = $('#lane-input');
  const typed = input.value.trim();
  const fallback = (!state.snapshot?.qingzhouLane?.enabled ? (state.snapshot?.qingzhouLane?.input || '').trim() : '');
  const val = typed || fallback;
  if (!val) { showToast('请先输入迭代号（如 i20261221）或完整 baggage'); return; }
  const btn = $('#btn-lane-set');
  btn.disabled = true;
  try {
    const res = await apiAction('setQingzhouLane', { input: val, enabled: true });
    input.value = '';
    showToast(res.message || '已开启轻舟测试泳道');
    await fetchSnapshot(true);
  } catch (err) {
    showNotice(`设置轻舟测试泳道失败：${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

$('#btn-lane-set')?.addEventListener('click', submitQingzhouLane);
$('#lane-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitQingzhouLane();
  }
});

$('#btn-lane-off')?.addEventListener('click', async () => {
  const btn = $('#btn-lane-off');
  btn.disabled = true;
  try {
    const res = await apiAction('setQingzhouLane', { input: '', enabled: false });
    $('#lane-input').value = '';
    showToast(res.message || '已关闭轻舟测试泳道');
    await fetchSnapshot(true);
  } catch (err) {
    showNotice(`关闭轻舟测试泳道失败：${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
});

$('#list-filter-segment').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-list-filter]');
  if (!btn) return;
  state.listFilter = btn.dataset.listFilter;
  $$('#list-filter-segment button').forEach((b) => b.classList.toggle('active', b === btn));
  renderLeftPane();
});

$('#search-input').addEventListener('input', (e) => {
  state.search = e.target.value;
  renderLeftPane();
});

$('#right-tab-segment').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-right-tab]');
  if (!btn) return;
  state.rightTab = btn.dataset.rightTab;
  $('#right-scroll').scrollTop = 0;
  renderLeftPane();
  renderRightPane();
  if (state.rightTab === 'release' && state.loadedReleaseVersion !== state.selectedVersion) {
    loadReleaseSummary();
  }
});

// Delegated clicks for both panes
document.body.addEventListener('click', async (e) => {
  const detailBtn = e.target.closest('[data-open-detail]');
  if (detailBtn) { openDetail(detailBtn.dataset.openDetail); return; }

  const toggleWork = e.target.closest('[data-toggle-working]');
  if (toggleWork) { state.workingExpanded = !state.workingExpanded; renderLeftPane(); return; }

  const blockerBtn = e.target.closest('[data-blocker]');
  if (blockerBtn && !blockerBtn.disabled) {
    const k = blockerBtn.dataset.blocker;
    state.blockerFilter = (state.blockerFilter === k && k !== 'all') ? 'all' : k;
    renderLeftPane();
    return;
  }

  if (e.target.closest('[data-reset-filter]')) {
    state.blockerFilter = 'all';
    state.search = '';
    $('#search-input').value = '';
    renderLeftPane();
    return;
  }

  const copyPromptBtn = e.target.closest('[data-copy-prompt]');
  if (copyPromptBtn) {
    try {
      const res = await apiAction('prompt', { id: copyPromptBtn.dataset.copyPrompt });
      await copyText(res.prompt, '已复制继续指令，可粘贴到原会话发送');
    } catch (err) { showNotice(err.message, true); }
    return;
  }

  const draftBtn = e.target.closest('[data-create-draft]');
  if (draftBtn) {
    try {
      const res = await apiAction('createDraft', { id: draftBtn.dataset.createDraft, requestId: crypto.randomUUID(), client: state.snapshot?.activeClient });
      if (res.prompt) await copyText(res.prompt, '已复制新会话指令，请到 Qoder 粘贴发送（随后自动绑定）');
      await fetchSnapshot(true);
    } catch (err) { showNotice(err.message, true); }
    return;
  }

  const copyTextBtn = e.target.closest('[data-copy-text]');
  if (copyTextBtn) { await copyText(copyTextBtn.dataset.copyText); return; }

  const actionBtn = e.target.closest('[data-action]');
  if (actionBtn) {
    const act = actionBtn.dataset.action;
    if (act === 'refresh-release') { loadReleaseSummary(); return; }
    if (act === 'copy-release' && state.releaseSummary?.copyText) {
      await copyText(state.releaseSummary.copyText, '已复制发版总览清单（Markdown）');
      return;
    }
    if (act === 'analyze-iter') {
      state.analyzingIteration = true;
      renderRightPane();
      showNotice('正在智能识别本迭代 Git 差异并同步飞书发版文档…');
      try {
        await apiAction('analyzeReleasePrep', { version: state.selectedVersion, overwrite: true, generateDoc: true });
        showNotice('本迭代智能识别与飞书发版文档已更新。');
        await loadReleaseSummary();
      } catch (err) { showNotice(`智能识别失败：${err.message}`, true); }
      finally { state.analyzingIteration = false; renderRightPane(); }
      return;
    }
    if (act === 'monitor-setup') {
      state.settingUpMonitor = true;
      renderRightPane();
      showNotice('正在配置 som-radar 精准接口监控规则…');
      try {
        const res = await apiAction('setupReleaseMonitor', { version: state.selectedVersion });
        showNotice(res.switchedFromVersion ? `已从 SOM-${res.switchedFromVersion} 原地切换至本迭代监控。` : '发布监控规则配置完成。');
        await loadReleaseSummary();
      } catch (err) { showNotice(`配置发布监控失败：${err.message}`, true); }
      finally { state.settingUpMonitor = false; renderRightPane(); }
      return;
    }
  }

  const monStageBtn = e.target.closest('[data-monitor-stage]');
  if (monStageBtn) {
    const stage = monStageBtn.dataset.monitorStage;
    state.togglingMonitor = true;
    renderRightPane();
    try {
      await apiAction('toggleReleaseMonitor', { version: state.selectedVersion, stage, enabled: stage === 'gray' || stage === 'full' });
      showToast(`已切换监控阶段：${stage === 'full' ? '灰度+生产' : (stage === 'gray' ? '仅灰度' : '已暂停')}`);
      await loadReleaseSummary();
    } catch (err) { showNotice(`切换监控失败：${err.message}`, true); }
    finally { state.togglingMonitor = false; renderRightPane(); }
    return;
  }

  if (e.target.closest('[data-toggle-mon-apis]')) {
    state.monitorApisExpanded = !state.monitorApisExpanded;
    renderRightPane();
    return;
  }

  const ocrBtn = e.target.closest('[data-ocr-review]');
  if (ocrBtn) {
    const id = ocrBtn.dataset.ocrReview;
    state.preparingReview.add(id);
    renderRightPane();
    showNotice('正在通过 ocr delegate 确定性筛选文件并匹配规则…');
    try {
      const pkt = await apiAction('prepareReview', { id });
      state.reviews[id] = pkt;
      showNotice(pkt.summary, pkt.totalReviewable === 0);
    } catch (err) { showNotice(`准备 OCR 审查包失败：${err.message}`, true); }
    finally { state.preparingReview.delete(id); renderRightPane(); }
    return;
  }

  const copyOcrBtn = e.target.closest('[data-copy-ocr]');
  if (copyOcrBtn) {
    const pkt = state.reviews[copyOcrBtn.dataset.copyOcr];
    if (pkt?.prompt) await copyText(pkt.prompt, '已复制 OCR × Qoder (GLM-5.4) 审查包，请粘贴到 Qoder 执行');
    return;
  }

  const pfBtn = e.target.closest('[data-preflight]');
  if (pfBtn) {
    const id = pfBtn.dataset.preflight;
    state.preflighting.add(id);
    renderRightPane();
    try {
      state.preflights[id] = await apiAction('preflight', { id });
      showToast('分支预检完成');
    } catch (err) { showNotice(`分支预检失败：${err.message}`, true); }
    finally { state.preflighting.delete(id); renderRightPane(); }
    return;
  }

  const cleanBtn = e.target.closest('[data-scan-cleanup]');
  if (cleanBtn) {
    const id = cleanBtn.dataset.scanCleanup;
    state.scanningCleanup.add(id);
    renderRightPane();
    try {
      state.cleanupScans[id] = await apiAction('scanCleanup', { id });
      showToast('本地清理扫描完成');
    } catch (err) { showNotice(`清理扫描失败：${err.message}`, true); }
    finally { state.scanningCleanup.delete(id); renderRightPane(); }
    return;
  }

  const completeBtn = e.target.closest('[data-manual-complete]');
  if (completeBtn) {
    try {
      await apiAction('manualComplete', { id: completeBtn.dataset.manualComplete, reason: '人工一键完结' });
      showToast('已标记为人工完结');
      await fetchSnapshot(true);
    } catch (err) { showNotice(err.message, true); }
    return;
  }

  const reopenBtn = e.target.closest('[data-reopen]');
  if (reopenBtn) {
    try {
      await apiAction('reopenRequirement', { id: reopenBtn.dataset.reopen });
      showToast('已撤销完结并恢复待推进');
      await fetchSnapshot(true);
    } catch (err) { showNotice(err.message, true); }
    return;
  }

  const stepHead = e.target.closest('[data-toggle-step]');
  if (stepHead) {
    const key = stepHead.dataset.toggleStep;
    if (state.expandedSteps.has(key)) state.expandedSteps.delete(key);
    else state.expandedSteps.add(key);
    renderRightPane();
    return;
  }

  const saveSchBtn = e.target.closest('[data-save-schedule]');
  if (saveSchBtn) {
    const version = saveSchBtn.dataset.saveSchedule;
    const startDate = $('#sch-start')?.value?.trim();
    const endDate = $('#sch-end')?.value?.trim();
    const excludedDates = ($('#sch-exclude')?.value || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const totalHours = Number($('#sch-hours')?.value || 90);
    try {
      await apiAction('saveIterationSchedule', { version, startDate, endDate, excludedDates, totalHours });
      showToast(`SOM-${version} 人天排期已生成`);
      await fetchSnapshot(true);
    } catch (err) { showNotice(`生成排期失败：${err.message}`, true); }
  }
});

// Init + 5s live polling
await fetchSnapshot(false);
setInterval(() => {
  if (!document.hidden && !state.updating) fetchSnapshot(true);
}, 5000);
