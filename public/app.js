import { SCENES, createSceneRotation, createSceneRenderer } from './scenes.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const time = value => value ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '未检查';
const labels = { exempt: '免补跑', done: '已完成', waiting: '等待就绪', unknown: '待核对', pending: '待执行', running: '进行中' };
const categories = { testing: 'PC 验证', waiting: '待推进', completed: '已完成', unverified: '待核对' };
const clientNames = { codex: 'Codex', antigravity: 'Antigravity', qoder: 'Qoder' };
const itemClient = item => item?.threadClient || (item?.threadId ? 'codex' : data?.activeClient || 'codex');
const threadHref = (threadId, client = 'codex') => client === 'antigravity' ? 'antigravity://' : client === 'qoder' ? 'qoder-app://' : `codex://threads/${esc(threadId)}`;
const icon = name => `<svg class="icon" aria-hidden="true"><use href="/icons.svg#${name}"></use></svg>`;
const checkmark = icon('check');
let data;
let filter = 'all';
let view = 'overview';
let toastTimer;
let resumeText = '';
let refreshPoll;
let activityData;
let activityPoll;
let activityLoading = false;
let currentDetailId;
const sendingContinuations = new Set();

function safeUrl(value, protocols = ['https:', 'http:']) {
  try { const url = new URL(value); return protocols.includes(url.protocol) ? esc(url.href) : '#'; } catch { return '#'; }
}
function codeAssociations(item) {
  const repos = new Map();
  const addRepo = value => {
    const path = String(value || '').trim();
    const name = path.replaceAll('\\', '/').split('/').filter(Boolean).pop()?.replace(/\.git$/, '') || '代码库待核对';
    if (!repos.has(name)) repos.set(name, { name, path, branches: [] });
    const repo = repos.get(name);
    if (path.startsWith('/')) repo.path = path;
    return repo;
  };
  for (const repo of item.repos || []) addRepo(repo);
  const context = item.deliveryContext || {};
  if (context.repo) addRepo(context.repo);
  const branches = [...(item.branches || [])];
  const feature = context.featureBranch || context.featureBranchName;
  if (feature) branches.push({ repo: context.repo, name: feature, base: context.baseRef, iteration: context.iterationBranch || context.iterationBranchName });
  for (const branch of branches) {
    const repo = addRepo(branch.repo || (repos.size === 1 ? [...repos.values()][0].path : ''));
    const existing = repo.branches.find(value => value.name === branch.name);
    if (existing) { for (const [key, value] of Object.entries(branch)) if (value && !existing[key]) existing[key] = value; }
    else if (branch.name) repo.branches.push({ ...branch });
  }
  return [...repos.values()];
}
function renderCodeAssociations(item, detailed = false) {
  const repos = codeAssociations(item);
  return `<section class="code-associations ${detailed ? 'detail-code' : ''}" aria-label="关联代码库与分支"><div class="code-heading">代码库 / 需求分支</div>${repos.length ? repos.map(repo => `<div class="code-row"><strong title="${esc(repo.path)}">${esc(repo.name)}</strong><div class="code-branches">${repo.branches.length ? repo.branches.map(branch => `<div>${branch.url ? `<a class="branch-link" href="${safeUrl(branch.url)}" target="_blank" rel="noopener noreferrer"><code>${esc(branch.name)}</code> ↗</a>` : `<code>${esc(branch.name)}</code>`}${detailed ? `${branch.base ? `<span class="branch-meta">基线：${esc(branch.base)}</span>` : ''}${branch.iteration ? `<span class="branch-meta">迭代分支：<code>${esc(branch.iteration)}</code></span>` : ''}${branch.commit ? `<span class="branch-meta">提交：${esc(branch.commit)}</span>` : ''}${branch.worktree ? `<span class="branch-meta">工作目录：${esc(branch.worktree)}</span>` : ''}` : ''}</div>`).join('') : '<span class="code-pending">需求分支待核对</span>'}${detailed && repo.path.startsWith('/') ? `<span class="branch-meta">代码库：${esc(repo.path)}</span>` : ''}</div></div>`).join('') : '<p class="code-pending">代码库与需求分支待核对</p>'}</section>`;
}
function showToast(message) {
  clearTimeout(toastTimer); $('#toast').textContent = message; $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 3500);
}
function showView(next) {
  if (!['overview', 'workflow', 'connections'].includes(next)) next = 'overview';
  view = next;
  for (const key of ['overview', 'workflow', 'connections']) $(`#${key}-view`).hidden = key !== next;
  $$('.nav-item').forEach(item => { item.classList.toggle('active', item.dataset.view === next); item.setAttribute('aria-current', item.dataset.view === next ? 'page' : 'false'); });
  const copy = {
    overview: ['需求总览', '需求总览', '查看进度与阻塞，回到原会话继续交付。'],
    workflow: ['交付流程', '交付流程', '11 个步骤，从需求澄清到测试完成。'],
    connections: ['连接状态', '连接状态', '查看客户端、飞书和需求来源的接通情况。'],
  }[next];
  $('#breadcrumb').textContent = copy[0]; $('#page-title').textContent = copy[1]; $('#page-description').textContent = copy[2];
  history.replaceState(null, '', `#${next}`);
}
function renderStats() {
  const cards = [
    ['本期需求', data.counts.requirements, '项', '蔡敏 · 20261109', 'squares-four'],
    ['PC 验证', data.counts.testing, '项', '用例与截图留档', 'check-circle'],
    ['已全部完成', data.counts.completed, '项', '等待发起正式上线', 'check'],
    ['进度待核对', data.counts.unverified, '项', '补充原会话依据', 'clock'],
  ];
  $('#stats').innerHTML = cards.map(([name, number, unit, description, symbol]) => `<article class="stat"><span class="stat-name">${name}</span><span class="stat-icon" aria-hidden="true">${icon(symbol)}</span><div class="stat-number">${number}<small>${unit}</small></div><p class="stat-description">${description}</p></article>`).join('');
  $('#stats').setAttribute('aria-busy', 'false');
  $('#nav-count').textContent = data.counts.requirements;
  $('#snapshot-tag').textContent = `本期 ${data.counts.requirements} 项需求`;
  $('#linked-count').textContent = data.counts.linked;
  $('#overall-percent').textContent = `${data.counts.percent}%`;
  $('#overall-progress').value = data.counts.percent;
  $('#overall-caption').textContent = `${data.counts.completedSteps} / ${data.counts.totalSteps} 个步骤已核对`;
  $('#next-actions').innerHTML = data.items.filter(item => item.nextAction && item.category !== 'completed').slice(0,3).map(item => `<button class="next-action" data-id="${esc(item.id)}"><span class="next-dot ${esc(item.category)}"></span><div><strong>${esc(item.title.replace('【冷链订货】',''))}</strong><p>${esc(item.nextAction)}</p></div><span class="next-arrow">↗</span></button>`).join('');
}
function renderRequirements() {
  if (!data) return;
  const term = $('#search').value.trim().toLocaleLowerCase();
  const rank = {testing:0,waiting:1,unverified:2,completed:3};
  const activeThreads = new Set(activityData?.status === 'available' ? activityData.threads.filter(thread=>thread.status==='running').map(thread=>thread.threadId) : []);
  const items = data.items.filter(item => (filter === 'all' || item.category === filter) && `${item.title} ${item.id} ${(item.repos || []).join(' ')}`.toLocaleLowerCase().includes(term)).sort((a,b) => Number(activeThreads.has(b.threadId))-Number(activeThreads.has(a.threadId)) || (rank[a.category] ?? 4)-(rank[b.category] ?? 4));
  $('#result-count').textContent = items.length;
  $('#requirements').innerHTML = items.map(item => `<article class="requirement-card ${esc(item.category)}" data-id="${esc(item.id)}" aria-label="${esc(item.title)}">
    <div class="requirement-labels">${item.priority ? `<span class="priority ${esc(item.priority)}">${esc(item.priority)}</span>` : ''}<span>#${esc(item.id)}</span><span class="status-chip ${esc(item.category)}">${esc(item.statusLabel || categories[item.category])}</span></div>
    <h3 class="requirement-title"><button class="card-title-button" aria-label="查看 ${esc(item.title)} 的步骤与依据">${esc(item.title)}</button></h3>
    <div class="card-stage"><span class="stage-dot"></span><span>${esc(item.currentStep)}</span></div>
    <div class="progress-caption"><span><strong>${item.progress.completed}</strong> / ${item.progress.total} 步已核对</span><b>${item.progress.percent}<small>%</small></b></div>
    <progress class="task-progress ${esc(item.category)}" max="${item.progress.total}" value="${item.progress.completed}" aria-label="${esc(item.title)}：${item.progress.completed} / ${item.progress.total} 步已核对"></progress>
    <div class="thread-activity" data-live-thread="${esc(item.threadId || '')}"></div>
    ${renderCodeAssociations(item)}
    <p class="card-next">${esc(item.nextAction || item.attention)}</p>
    <div class="card-foot"><span class="thread-hint ${item.threadId ? 'linked' : ''}">${icon('terminal-window')}${item.threadId ? `${esc(clientNames[itemClient(item)] || 'Codex')} 原会话已关联` : '会话待关联'}</span><span>${item.completionSource === 'user_confirmation' ? '由你确认完成' : `${(item.links || []).length + (item.localArtifacts || []).length ? `${(item.links || []).length + (item.localArtifacts || []).length} 份文档` : '文档待核对'}`}</span><span class="card-open" aria-hidden="true">${icon('arrow-up-right')}</span></div>
    <div class="card-controls">${continueButton(item)}${item.threadId ? `<a href="${threadHref(item.threadId, itemClient(item))}" class="open-thread">原会话 ↗</a>` : ''}<span class="continue-state" data-continue-state="${esc(item.id)}" role="status"></span></div>
  </article>`).join('');
  $('#requirements').setAttribute('aria-busy', 'false');
  $('#empty').hidden = items.length > 0;
  const latest = data.items.map(item => item.source.recordedAt).sort().pop();
  $('#source-time').textContent = `Google Chrome 读取 ${time(data.requirementRefresh?.lastSuccessAt || latest)} · 进度保存在本机`;
  $('.footer-help').title = data.sourceScope;
  renderActivity();
}

function renderActivity() {
  const state = activityData;
  if (!state) return;
  const unavailable = state.status !== 'available';
  const threads = state.threads || [];
  const running = unavailable ? [] : threads.filter(thread => thread.status === 'running');
  const uncertain = threads.filter(thread => ['stale','unknown'].includes(thread.status)).length;
  const activeLabel = clientNames[state.activeClient || data?.activeClient || 'codex'] || '客户端';
  $('#activity-monitor').classList.toggle('is-running', running.length > 0);
  $('#activity-global-progress').hidden = running.length === 0;
  $('#activity-heading').textContent = unavailable ? `${activeLabel} 活动暂不可读` : running.length ? `正在执行 · ${running.length} 个会话` : uncertain ? `运行状态待确认 · ${uncertain} 个会话` : `${activeLabel} 暂无执行中的会话`;
  const checkedTime = state.checkedAt ? new Date(state.checkedAt).toLocaleTimeString('zh-CN',{hour12:false}) : '未成功读取';
  $('#activity-checked').textContent = `最近读取 ${checkedTime} · 每 5 秒更新`;
  $('#activity-note').textContent = unavailable ? '连接恢复后自动重试，完成进度仍保留。' : '根据本机近期会话记录显示；2 分钟无新活动时标为待确认。动态条不代表步骤完成比例。';
  const sessions = $('#activity-sessions');
  const sessionKey = JSON.stringify(running.map(thread => [thread.threadId,thread.title,thread.requirementId,thread.client]));
  if (sessions.dataset.signature !== sessionKey) {
    sessions.dataset.signature = sessionKey;
    sessions.innerHTML = running.map(thread => `<a class="active-session" href="${threadHref(thread.threadId, thread.client || 'codex')}"><span class="activity-dot"></span><span>${esc(clientNames[thread.client] ? `${clientNames[thread.client]} · ${thread.title}` : thread.title)}</span>${thread.requirementId ? '' : '<small>未关联本期需求</small>'}<span aria-hidden="true">↗</span></a>`).join('');
  }
  for (const element of $$('[data-live-thread]')) {
    const threadId = element.dataset.liveThread;
    const thread = threads.find(thread => thread.threadId === threadId);
    const status = !threadId ? 'unlinked' : unavailable ? 'unknown' : thread?.status || 'unknown';
    const label = status === 'unlinked' ? '尚未关联会话' : unavailable ? '运行状态暂不可读' : status === 'running' ? '原会话正在执行' : thread?.label || '运行状态暂不可读';
    element.closest('.requirement-card')?.classList.toggle('is-executing', status === 'running');
    if (element.dataset.signature !== `${status}:${label}`) {
      element.dataset.signature = `${status}:${label}`;
      element.className = `thread-activity ${status}`;
      element.innerHTML = `<div class="thread-activity-caption"><span class="activity-dot"></span><strong>${esc(label)}</strong><time></time></div>${status === 'running' ? '<div class="execution-bar" role="progressbar" aria-label="原会话正在执行，当前回合进度未知" aria-valuetext="正在执行"><span></span></div>' : ''}`;
    }
    element.querySelector('time').textContent = thread?.lastActivityAt ? `活动 ${time(thread.lastActivityAt)}` : '';
  }
}

async function pollActivity() {
  clearTimeout(activityPoll);
  if (activityLoading || document.hidden) return;
  activityLoading = true;
  const activeKey = () => activityData?.status === 'available' ? activityData.threads.filter(t=>t.status==='running').map(t=>t.threadId).sort().join(',') : '';
  const previousActive = activeKey();
  try {
    const response = await fetch('/api/activity', {signal:AbortSignal.timeout(6000)});
    if (!response.ok) throw new Error('活动读取失败');
    activityData = await response.json();
  } catch {
    activityData = {...activityData,status:'unavailable'};
  } finally {
    activityLoading = false;
    if (data && activeKey() !== previousActive) renderRequirements();
    renderActivity();
    if (!document.hidden) activityPoll = setTimeout(pollActivity, 5000);
  }
}

function renderRefreshStatus() {
  const state = data.requirementRefresh || {};
  const button = $('#refresh-requirements');
  button.disabled = state.status === 'running';
  button.innerHTML = state.status === 'running' ? '<span class="loading-indicator" aria-hidden="true"></span>读取中…' : `${icon('arrows-clockwise')}刷新需求`;
  const banner = $('#refresh-status');
  banner.hidden = !state.message;
  banner.className = `refresh-status ${state.status || ''}`;
  banner.textContent = state.message || '';
  clearTimeout(refreshPoll);
  if (state.status === 'running') refreshPoll = setTimeout(() => load(), 1500);
}

async function refreshRequirements() {
  $('#refresh-requirements').disabled = true;
  $('#refresh-status').hidden = false;
  $('#refresh-status').className = 'refresh-status running';
  $('#refresh-status').textContent = '正在连接 Chrome，重新读取蔡敏本期需求…';
  try {
    const response = await fetch('/api/requirements/refresh', {method:'POST'});
    if (!response.ok) throw new Error('刷新请求失败');
    await load();
  } catch {
    $('#refresh-requirements').disabled = false;
    $('#refresh-status').className = 'refresh-status failed';
    $('#refresh-status').textContent = '暂时无法启动刷新，原需求与进度已保留，请重试。';
  }
}
function renderWorkflow() {
  $('#workflow').innerHTML = data.steps.map((step, index) => `<article class="workflow-step ${['confirm','documents'].includes(step.key) ? 'human' : ''}"><span>${String(index + 1).padStart(2, '0')} <span aria-hidden="true">/</span> ${step.tierShortLabel ? `<small>${esc(step.tierShortLabel)}</small>` : ''}</span>${['confirm','documents'].includes(step.key) ? '<em>与你确认</em>' : ''}<h3>${esc(step.name)}</h3><p>${esc(step.description)}</p>${step.verificationGate ? `<p class="muted">门禁：${esc(step.verificationGate)}</p>` : ''}</article>`).join('');
}

function continueButton(item) {
  const disabled = item.category === 'completed' || item.closedAt || !item.threadId || sendingContinuations.has(item.id);
  const label = item.category === 'completed' || item.closedAt ? '已完成' : !item.threadId ? '待关联会话' : sendingContinuations.has(item.id) ? '发送中…' : '继续';
  return `<button class="continue-button" data-continue-id="${esc(item.id)}" aria-label="继续 ${esc(item.title)}" ${disabled ? 'disabled' : ''}><span class="play-symbol" aria-hidden="true">${icon(disabled && label === '已完成' ? 'check' : 'play')}</span><span>${label}</span></button>`;
}

async function continueRequirement(id) {
  if (sendingContinuations.has(id)) return;
  sendingContinuations.add(id);
  const buttons = $$(`[data-continue-id="${id}"]`);
  for (const button of buttons) { button.disabled = true; button.querySelector('span:last-child').textContent = '发送中…'; }
  const setMessage = message => $$(`[data-continue-state="${id}"]`).forEach(element => { element.textContent = message; });
  setMessage('正在核对原会话…');
  const key = `workbench:continue:${id}`;
  let requestId;
  try {
    requestId = localStorage.getItem(key) || crypto.randomUUID();
    localStorage.setItem(key, requestId);
    const response = await fetch(`/api/requirements/${id}/continue`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId }) });
    const result = await response.json();
    if (!response.ok) {
      if (result.code !== 'SEND_UNKNOWN') localStorage.removeItem(key);
      throw new Error(result.error || '发送失败，请核对原会话。');
    }
    if (result.status === 'manual_open') {
      localStorage.removeItem(key);
      if (result.prompt) { try { await navigator.clipboard.writeText(result.prompt); } catch {} }
      if (result.url) { location.href = result.url; }
      setMessage(result.message || '已复制继续指令并打开客户端');
      showToast(result.message || '已复制继续指令，请在原会话粘贴发送');
      await pollActivity();
      return;
    }
    if (result.status !== 'accepted') throw new Error(result.message || '上次发送结果待核对，请先查看原会话。');
    localStorage.removeItem(key);
    setMessage('已发送到原会话');
    showToast('继续指令已发送到客户端原会话');
    await pollActivity();
  } catch (error) { setMessage(error.message); showToast(error.message); }
  finally {
    sendingContinuations.delete(id);
    for (const button of $$(`[data-continue-id="${id}"]`)) { button.disabled = false; button.querySelector('span:last-child').textContent = '继续'; }
  }
}
function renderConnections() {
  const connections = data.connections.map(connection => {
    if(connection.id === 'chrome' && data.requirementRefresh?.lastSuccessAt) return {...connection,label:'手动刷新已验证',description:`最近成功读取：${time(data.requirementRefresh.lastSuccessAt)}。点击“刷新需求”重新读取本期列表，原进度和会话关联保留；未启用定时同步。`};
    if(connection.id === 'codex' && activityData?.status === 'available') return {...connection,status:'partial',label:'会话活动可读',description:'已读取本机 Codex 会话活动，每 5 秒更新运行提示。点击继续可向原会话发送恢复指令，讨论和确认沿用原会话。',checks:[...(connection.checks || []),{name:'本机会话活动监控',verified:true}]};
    return connection;
  });
  $('#connections').innerHTML = connections.length ? connections.map(connection => `<article class="connection-card"><div class="connection-title"><h3>${esc(connection.name)}</h3><span class="connection-badge ${esc(connection.status)}">${esc(connection.label)}</span></div><p>${esc(connection.description)}</p>${connection.checks?.length ? `<ul class="connection-checks">${connection.checks.map(check => `<li class="${check.verified ? 'verified' : 'unverified'}"><span class="check-icon">${check.verified ? checkmark : '·'}</span><span>${esc(check.name)}</span><b>${check.verified ? '已核对' : '待接通'}</b></li>`).join('')}</ul>` : ''}</article>`).join('') : '<article class="connection-card"><h3>尚未检查连接</h3><p>本地需求记录已加载。点击上方“检查连接”读取最新状态。</p></article>';
  $('#connection-checked').textContent = `最近检查：${time(data.checkedAt)} · 执行由你点击继续触发`;
  const codex = data.connections.find(item => item.id === 'codex');
  const feishu = data.connections.find(item => item.id === 'feishu');
  const feishuSummary = feishu?.documentReadVerified ? '飞书文档已接通' : feishu?.status === 'attention' ? '飞书待授权' : '持续同步待接通';
  $('#connection-summary').textContent = codex ? `${codex.status === 'unavailable' ? '客户端暂不可读' : '客户端历史可读'} · ${feishuSummary}` : '尚未检查，点击“检查连接”更新。';
}
function showDetail(id) {
  const item = data.items.find(item => item.id === id);
  if (!item) return;
  currentDetailId = id;
  resumeText = `[迭代工作台 · 继续] 需求「${item.title}」（${item.id}，SOM-${item.version || '20261109'}）\n- 使用 iteration-delivery 并先运行 \`node /Users/caimin/workspace/iteration-workbench/scripts/wb.mjs status ${item.id}\` 读取当前步骤与依据，仅加载当前步骤对应的 reference。\n- 此次点击继续不代表用户确认任何未确认细节；正式上线等待用户发起。`;
  $('#detail-number').textContent = `REQUIREMENT / ${item.id}`;
  $('#detail-content').innerHTML = `<h2 id="detail-title" class="detail-title">${esc(item.title)}</h2>
    <div class="detail-meta">${item.priority ? `<span class="priority ${esc(item.priority)}">${esc(item.priority)}</span>` : ''}<span>20261109</span><span>·</span><span>此前核对节点：${esc(item.projectNode || '待核对')}</span></div>
    <div class="detail-progress"><div class="progress-caption"><span>${item.progress.completed} / ${item.progress.total} 步已核对</span><b>${item.progress.percent}<small>%</small></b></div><progress class="task-progress ${esc(item.category)}" max="${item.progress.total}" value="${item.progress.completed}" aria-label="需求完成进度"></progress></div>
    <div class="thread-activity detail-activity" data-live-thread="${esc(item.threadId || '')}"></div>
    <div class="detail-attention ${esc(item.category)}">${esc(item.attention)}</div>
    ${renderCodeAssociations(item, true)}
    <section class="resume-panel"><div class="resume-heading"><strong>继续指令</strong><span>可查看或手动复制</span></div><textarea id="resume-prompt" readonly aria-label="继续执行指令">${esc(resumeText)}</textarea><div class="resume-actions"><button class="button secondary" id="copy-resume">复制指令</button>${item.threadId ? `<a class="button secondary" href="${threadHref(item.threadId, itemClient(item))}">打开 ${esc(clientNames[itemClient(item)] || '原会话')} ↗</a>` : ''}</div><p id="copy-result" role="status" hidden></p></section>
    <div class="detail-actions"><a class="button secondary" target="_blank" rel="noopener noreferrer" href="${safeUrl(item.source.url)}">飞书需求 ↗</a></div>
    ${item.threadId ? `<p class="detail-thread muted">原会话：${esc(item.threadTitle)}；继续执行沿用此会话。</p>` : ''}
    <div class="doc-links">${(item.links || []).map(link => `<a class="doc-link" target="_blank" rel="noopener noreferrer" href="${safeUrl(link.url)}">${esc(link.name)} ↗</a>`).join('')}</div>
    ${(item.localArtifacts || []).length ? `<details class="artifact-details"><summary>本地文档 <span>${item.localArtifacts.length}</span></summary>${item.localArtifacts.map(file=>`<div class="branch-row"><strong>${esc(file.name)}</strong><code>${esc(file.path)}</code></div>`).join('')}</details>` : ''}
    ${item.reviewRecord ? `<p class="review-record">Qoder · ${esc(item.reviewRecord.title)} · ${time(item.reviewRecord.readAt)} 已读取</p>` : ''}
    <h3 class="detail-section-title">${item.progress.total} 步交付流程<span>展开步骤查看依据</span></h3>
    <ol class="timeline">${item.steps.map((step, index) => `<li class="timeline-item ${esc(step.status)}"><span class="timeline-symbol">${String(index + 1).padStart(2, '0')}</span><details class="timeline-body" ${step.status === 'running' || step.status === 'waiting' ? 'open' : ''}><summary><span>${esc(step.name)}</span><b class="step-state ${esc(step.status)}">${labels[step.status]}</b></summary><p>${esc(step.evidence || step.note || '尚未核对原始执行记录。')}</p></details></li>`).join('')}</ol>
    <p class="detail-foot">需求来源：${esc(item.source.method)}<br>快照录入：${time(item.source.recordedAt)}。本次刷新更新需求列表，节点与执行进度沿用已有核对记录。</p>`;
  $('#detail').showModal();
  renderActivity();
  fetch(`/api/requirements/${id}/continue`).then(response => { if (!response.ok) throw new Error(); return response.json(); }).then(result => {
    if (currentDetailId !== id || !$('#detail').open) return;
    resumeText = result.prompt; $('#resume-prompt').value = resumeText;
    if (result.lastRequest) $$(`[data-continue-state="${id}"]`).forEach(element => { element.textContent = result.lastRequest.message || ''; });
  }).catch(() => {});
}
async function load(refresh = false) {
  const button = $('#refresh'); button.disabled = true;
  if (refresh) button.innerHTML = '<span class="loading-indicator" aria-hidden="true"></span>检查中…';
  try {
    const response = await fetch(refresh ? '/api/refresh' : '/api/overview', refresh ? { method: 'POST' } : {});
    if (!response.ok) throw new Error('读取失败');
    const {activity, ...incoming} = await response.json();
    if (activity) { activityData = activity; renderActivity(); }
    $('#error').hidden = true;
    if (!refresh && data && JSON.stringify(data) === JSON.stringify(incoming)) { renderRefreshStatus(); return; }
    data = incoming;
    if ($('#client-select') && data.activeClient) $('#client-select').value = data.activeClient;
    syncWorkspaceHeader();
    renderStats(); renderRequirements(); renderWorkflow(); renderConnections(); renderRefreshStatus();
    if (refresh) showToast('连接状态已检查，需求快照未重新同步');
  } catch {
    if (!data) {
      for (const selector of ['#stats', '#requirements']) {
        $(selector).innerHTML = '';
        $(selector).setAttribute('aria-busy', 'false');
      }
    }
    $('#error').textContent = '暂时无法读取本地服务，请确认工作台正在运行后重试。'; $('#error').hidden = false;
  } finally { button.disabled = false; button.innerHTML = `${icon('plugs-connected')}检查连接`; }
}

$$('[data-view]').forEach(button => button.addEventListener('click', () => showView(button.dataset.view)));
$$('[data-go]').forEach(button => button.addEventListener('click', () => showView(button.dataset.go)));
$('.brand').addEventListener('click', event => { event.preventDefault(); showView('overview'); });
$$('[data-filter]').forEach(button => button.addEventListener('click', () => {
  filter = button.dataset.filter; $$('.filter').forEach(item => { item.classList.toggle('active', item === button); item.setAttribute('aria-pressed', item === button); }); renderRequirements();
}));
$('#search').addEventListener('input', renderRequirements);
$('#clear-search').addEventListener('click', () => { $('#search').value = ''; filter = 'all'; $$('.filter').forEach(item => { item.classList.toggle('active', item.dataset.filter === 'all'); item.setAttribute('aria-pressed', item.dataset.filter === 'all'); }); renderRequirements(); });
$('#requirements').addEventListener('click', event => {
  const play = event.target.closest('[data-continue-id]');
  if (play) { continueRequirement(play.dataset.continueId); return; }
  if (event.target.closest('a')) return;
  const card = event.target.closest('[data-id]'); if (card) showDetail(card.dataset.id);
});
$('#next-actions').addEventListener('click', event => { const card = event.target.closest('[data-id]'); if (card) showDetail(card.dataset.id); });
$('#refresh').addEventListener('click', () => load(true));
$('#refresh-requirements').addEventListener('click', refreshRequirements);
let selfUpdatePoll = null;
async function pollSelfUpdate() {
  try {
    const resp = await fetch('/api/self-update/status');
    if (!resp.ok) return;
    const { status } = await resp.json();
    if (!status) return;
    const btn = $('#self-update');
    if (status.status === 'running') {
      if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
      showToast(status.message || '正在后台更新工作台…');
      return;
    }
    clearInterval(selfUpdatePoll);
    selfUpdatePoll = null;
    if (btn) { btn.disabled = false; btn.textContent = '一键更新'; }
    showToast(status.message || (status.status === 'succeeded' ? '工作台已更新至最新版' : '更新未完成'));
    if (status.status === 'succeeded') setTimeout(() => location.reload(), 1500);
  } catch {
    // 服务重启瞬间短暂断开属于正常现象，继续等待下次轮询恢复
  }
}
$('#self-update')?.addEventListener('click', async () => {
  const btn = $('#self-update');
  if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
  try {
    const resp = await fetch('/api/self-update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: false }) });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(payload.error || '一键更新失败');
    if (payload.upToDate) {
      if (btn) { btn.disabled = false; btn.textContent = '一键更新'; }
      showToast(payload.message || '当前已是最新版本');
      return;
    }
    showToast(payload.message || '已启动一键更新，请稍候…');
    if (selfUpdatePoll) clearInterval(selfUpdatePoll);
    selfUpdatePoll = setInterval(pollSelfUpdate, 1500);
  } catch (error) {
    if (btn) { btn.disabled = false; btn.textContent = '一键更新'; }
    showToast(error.message || '一键更新失败');
  }
});
$('#client-select')?.addEventListener('change', async event => {
  const client = event.target.value;
  try {
    const response = await fetch('/api/client', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client }) });
    if (!response.ok) throw new Error('切换客户端失败');
    showToast(`已切换默认接入客户端为 ${clientNames[client] || client}`);
    await load();
    await pollActivity();
  } catch (error) {
    if (data?.activeClient) event.target.value = data.activeClient;
    showToast(error.message || '切换客户端失败');
  }
});
$('#detail-content').addEventListener('click', async event => {
  if (!event.target.closest('#copy-resume')) return;
  const result = $('#copy-result'); result.hidden = false;
  try { await navigator.clipboard.writeText(resumeText); result.textContent = '已复制，在该需求的客户端会话粘贴并发送即可执行。'; }
  catch { $('#resume-prompt').focus(); $('#resume-prompt').select(); result.textContent = '请按 ⌘C 复制已选中的指令，再到该需求的客户端会话发送。'; }
});
$('#close-detail').addEventListener('click', () => $('#detail').close());
$('#detail').addEventListener('click', event => { if (event.target === $('#detail')) { const rect = $('#detail').getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) $('#detail').close(); } });
$('#export').addEventListener('click', () => {
  if (!data) return showToast('等待本地记录加载后重试');
  const { scope, items, checkedAt, sourceScope } = data;
  const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), checkedAt, sourceScope, scope, items }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = '20261109-蔡敏-需求进度.json'; link.click(); URL.revokeObjectURL(url); showToast('已导出需求与步骤依据');
});
$('#clock').textContent = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' }).format(new Date());
function syncWorkspaceHeader() {
  if (!data) return;
  const owner = data.scope?.owner || '我的';
  const plat = data.platform === 'win32' ? 'Windows · 本地运行' : (data.platform === 'darwin' ? 'macOS · 本地运行' : '本地运行');
  const ownerEl = $('#workspace-owner'); if (ownerEl) ownerEl.textContent = `${owner}的工作空间`;
  const eyebrow = $('#page-eyebrow'); if (eyebrow) eyebrow.textContent = `${owner}的工作空间`;
  const platEl = $('#workspace-platform'); if (platEl) platEl.textContent = plat;
  const iconEl = $('#workspace-icon'); if (iconEl) iconEl.textContent = owner.slice(0, 1);
}

$('#scene-options').innerHTML = SCENES.map(scene => `<button class="scene-option" data-scene-id="${scene.id}" aria-label="使用${scene.name}背景" aria-pressed="false"><img data-thumbnail="${scene.thumbnail}" alt="" width="192" height="128" decoding="async"><span>${scene.name}<small>${scene.style}</small></span></button>`).join('');
$('#scene-picker').addEventListener('toggle',()=>{
  if(!$('#scene-picker').open) return;
  for(const image of $$('#scene-options img[data-thumbnail]')) { image.src=image.dataset.thumbnail;delete image.dataset.thumbnail; }
});
const sceneRenderer=createSceneRenderer({
  container:$('.hero-scenery'),
  onReady(scene){document.body.dataset.scene=scene.id;},
  onError(){showToast('背景暂未加载成功，可重新选择。');},
});
const sceneRotation = createSceneRotation({
  storage: { getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) },
  isActive: () => !document.hidden && view === 'overview' && !$('#detail').open,
  onChange({ scene, automatic }) {
    sceneRenderer.select(scene);
    $('#scene-current').textContent = scene.name;
    $$('[data-scene-id]').forEach(button => button.setAttribute('aria-pressed', button.dataset.sceneId === scene.id));
    $('#scene-auto').setAttribute('aria-pressed', automatic);
    $('#scene-auto span').textContent = automatic ? '暂停轮换' : '自动轮换';
    $('#scene-auto').title = automatic ? '每45秒轮换；查看详情或离开总览时暂停。点击停止自动轮换。' : '开启后每45秒轮换，查看详情或离开总览时暂停。';
  },
});
$('#scene-next').addEventListener('click', () => sceneRotation.next());
$('#scene-auto').addEventListener('click', () => sceneRotation.setAutomatic(!sceneRotation.state().automatic));
$('#scene-options').addEventListener('click', event => {
  const button = event.target.closest('[data-scene-id]');
  if (!button) return;
  sceneRotation.select(button.dataset.sceneId);
  $('#scene-picker').open = false;
  $('#scene-picker summary').focus({ preventScroll: true });
});
$('#scene-picker').addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !$('#scene-picker').open) return;
  event.preventDefault(); event.stopPropagation(); $('#scene-picker').open = false;
  $('#scene-picker summary').focus({ preventScroll: true });
});
document.addEventListener('click', event => {
  if (!$('#scene-picker').contains(event.target)) $('#scene-picker').open = false;
});

showView(location.hash.slice(1) || view);
await load();
activityPoll = setTimeout(pollActivity, 5000);
document.addEventListener('visibilitychange', () => {
  clearTimeout(activityPoll);
  if (!document.hidden) pollActivity();
});
// Refresh only local read models, never trigger execution or browser mutations.
setInterval(() => { if (!document.hidden && !$('#detail').open && !$('#refresh').disabled) load(); }, 30000);
