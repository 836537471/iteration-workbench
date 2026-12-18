(() => {
  const STAGES = [
    { id: 1, name: '预审', title: '阶段 1 · 需求同步与 PRD 点对点预审', desc: '自动同步 PRD 链接、产研评审产品/QA 与妙记；预审发现问题自动打评论并拉群 @产品，无问题则直接放行。' },
    { id: 2, name: '设计', title: '阶段 2 · 全栈方案契约、逐项讲解与写回飞书文档', desc: '先固化共享 API 契约，再一步一步逐项讲解确认（支持一键跳过），最后生成并写回原飞书设计文档。' },
    { id: 3, name: '准备', title: '阶段 3 · 自测用例编写与轻舟前后端建分支', desc: '同步编写全栈研发自测用例（不导坚果），并通过轻舟 MCP 备齐 BACKEND / PC / APP 分支与 Worktree。' },
    { id: 4, name: '开发', title: '阶段 4 · 多端编码 (Java + PC/APP，不启本地项目)', desc: '按需求分析自动识别的开发端推进 Java / PC / APP 编码，不强装依赖、不启本地服务，统一交轻舟构建发测。' },
    { id: 5, name: '提测', title: '阶段 5 · 审查、发测、自测调试修复循环与冒烟', desc: '代码审查 → 轻舟发布 test & 切泳道 → 测试环境自测调试（有问题即修代码重发 test 直到 0 报错）→ 坚果研发冒烟。' },
    { id: 6, name: '发版', title: '阶段 6 · QA 验收与发版验证收尾', desc: '核实飞书「QA测试」已完成，并完成 SQL/轻舟配置确认、DDL 冲突核查与每日 Path 日报。' },
  ];

  const STATUS_TEXT = { pending: '待推进', running: '进行中', waiting_human: '待确认', verifying: '待核验', blocked_external: '外部阻塞', done: '已完成', skipped: '已跳过', failed: '异常' };
  const ROLE_TEXT = { clarify: 'PRD 预审', design: '全栈设计', test_cases: '自测用例', backend: 'Java 后端', frontend_pc: 'PC 前端', frontend_rn: 'APP 移动端', frontend_app: 'APP 移动端', review: '联合审查', smoke: '联调冒烟', release: '发版雷达' };
  const CHECK_TEXT = { done: '已核对', na: '无需', pending: '待确认' };
  const CHECK_CLASS = { done: 'done', na: 'skipped', pending: 'waiting_human' };
  const SURFACE_SOURCE_TEXT = {
    prd_analysis: 'PRD分析',
    manual: '手动指定',
    efficiency_mcp: '轻舟MCP',
    meegle_roles: '飞书角色',
    inferred: '智能推断',
  };

  const state = {
    snapshot: null,
    selectedId: null,
    activeStage: 1,
    selectedIteration: 'all',
    filter: 'all',
    search: '',
    checkedNodes: new Set(),
    viewMode: 'workspace', // 'workspace' | 'batch' | 'release'
    batchMode: false,
    batchSelectedIds: new Set(),
    batchRelationAnalysis: null,
    lastBatchPrompts: [],
    releaseSummary: null,
    activeLogSessionId: null,
    inspectorOpen: true,
    workVizCollapsed: false,
    telemetryCache: new Map(),
    nightStatus: null,
    nightReport: null,
    docViewerState: { reqId: null, doc: null, rawMode: false },
    batchExecutor: (() => {
      try { return localStorage.getItem('wb-v2-batch-executor') || 'qoder_desktop'; } catch { return 'qoder_desktop'; }
    })(),
    dispatchClient: (() => {
      try { return localStorage.getItem('wb-v2-dispatch-client') || 'antigravity'; } catch { return 'antigravity'; }
    })(),
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.hidden = true; }, 3000);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) throw new Error(data.error || `请求失败 (${res.status})`);
    return data.result ?? data;
  }

  /* Safe, zero-dependency Markdown renderer (headings, tables, fenced code blocks, lists, links, inline formatting) */
  function renderMarkdownSafe(md) {
    const frag = document.createDocumentFragment();
    const lines = String(md || '').split(/\r?\n/);

    const appendInline = (parent, text) => {
      const pattern = /(\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+|\*\*[^*]+\*\*|`[^`]+`)/g;
      let lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > lastIndex) {
          parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        }
        const tok = match[0];
        if (tok.startsWith('[') && tok.includes('](')) {
          const mLink = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
          if (mLink) {
            const a = document.createElement('a');
            a.href = mLink[2];
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.className = 'md-link';
            a.textContent = mLink[1];
            parent.appendChild(a);
          } else {
            parent.appendChild(document.createTextNode(tok));
          }
        } else if (/^https?:\/\//i.test(tok)) {
          const cleanUrl = tok.replace(/[),.;!?，。；：！？]+$/, '');
          const trail = tok.slice(cleanUrl.length);
          const a = document.createElement('a');
          a.href = cleanUrl;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.className = 'md-link';
          a.textContent = cleanUrl;
          parent.appendChild(a);
          if (trail) parent.appendChild(document.createTextNode(trail));
        } else if (tok.startsWith('**') && tok.endsWith('**')) {
          const s = document.createElement('strong');
          s.textContent = tok.slice(2, -2);
          parent.appendChild(s);
        } else if (tok.startsWith('`') && tok.endsWith('`')) {
          const c = document.createElement('code');
          c.textContent = tok.slice(1, -1);
          parent.appendChild(c);
        } else {
          parent.appendChild(document.createTextNode(tok));
        }
        lastIndex = pattern.lastIndex;
      }
      if (lastIndex < text.length) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex)));
      }
    };

    const splitTableRow = (rowLine) => {
      let s = rowLine.trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|')) s = s.slice(0, -1);
      return s.split('|').map((c) => c.trim());
    };
    const isTableSeparator = (rowLine) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(rowLine);

    let i = 0;
    let listEl = null;
    let listTag = '';
    const closeList = () => { listEl = null; listTag = ''; };

    while (i < lines.length) {
      const raw = lines[i];
      const line = raw.trim();

      // Fenced code block
      if (/^```/.test(line)) {
        closeList();
        const lang = line.slice(3).trim();
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i += 1;
        }
        i += 1;
        const pre = document.createElement('pre');
        pre.className = 'md-code-block';
        if (lang) pre.dataset.lang = lang;
        const code = document.createElement('code');
        code.textContent = codeLines.join('\n');
        pre.appendChild(code);
        frag.appendChild(pre);
        continue;
      }

      if (!line) { closeList(); i += 1; continue; }

      if (/^([-*_])\1{2,}$/.test(line)) {
        closeList();
        frag.appendChild(document.createElement('hr'));
        i += 1;
        continue;
      }

      // Markdown table
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        closeList();
        const wrap = document.createElement('div');
        wrap.className = 'md-table-wrap';
        const table = document.createElement('table');
        table.className = 'md-table';
        const thead = document.createElement('thead');
        const headTr = document.createElement('tr');
        for (const cell of splitTableRow(line)) {
          const th = document.createElement('th');
          appendInline(th, cell);
          headTr.appendChild(th);
        }
        thead.appendChild(headTr);
        table.appendChild(thead);
        i += 2;
        const tbody = document.createElement('tbody');
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const tr = document.createElement('tr');
          for (const cell of splitTableRow(lines[i])) {
            const td = document.createElement('td');
            appendInline(td, cell);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
          i += 1;
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        frag.appendChild(wrap);
        continue;
      }

      const h = line.match(/^(#{1,4})\s+(.+)$/);
      if (h) {
        closeList();
        const el = document.createElement(`h${h[1].length}`);
        appendInline(el, h[2]);
        frag.appendChild(el);
        i += 1;
        continue;
      }

      if (/^>\s?/.test(line)) {
        closeList();
        const bq = document.createElement('blockquote');
        bq.className = 'md-quote';
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ''));
          i += 1;
        }
        appendInline(bq, qLines.join('\n'));
        frag.appendChild(bq);
        continue;
      }

      if (/^[-*+]\s+/.test(line)) {
        if (listTag !== 'ul') { listEl = document.createElement('ul'); listTag = 'ul'; frag.appendChild(listEl); }
        const li = document.createElement('li');
        appendInline(li, line.replace(/^[-*+]\s+/, ''));
        listEl.appendChild(li);
        i += 1;
        continue;
      }

      if (/^\d+\.\s+/.test(line)) {
        if (listTag !== 'ol') { listEl = document.createElement('ol'); listTag = 'ol'; frag.appendChild(listEl); }
        const li = document.createElement('li');
        appendInline(li, line.replace(/^\d+\.\s+/, ''));
        listEl.appendChild(li);
        i += 1;
        continue;
      }

      closeList();
      const p = document.createElement('p');
      appendInline(p, line);
      frag.appendChild(p);
      i += 1;
    }
    return frag;
  }

  function initTheme() {
    const meta = document.querySelector('meta[name="color-scheme"]');
    const apply = (val) => { meta.content = val || 'light dark'; };
    try { apply(localStorage.getItem('wb-v2-color-scheme')); } catch { apply('light dark'); }
    window.addEventListener('storage', (e) => { if (e.key === 'wb-v2-color-scheme') apply(e.newValue); });
    $('themeToggle').addEventListener('click', () => {
      const osDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      let stored = null;
      try { stored = localStorage.getItem('wb-v2-color-scheme'); } catch { /* ignore */ }
      const currentIsDark = stored ? stored === 'dark' : osDark;
      const target = currentIsDark ? 'light' : 'dark';
      const systemName = osDark ? 'dark' : 'light';
      try {
        if (target === systemName) { localStorage.removeItem('wb-v2-color-scheme'); apply('light dark'); }
        else { localStorage.setItem('wb-v2-color-scheme', target); apply(target); }
      } catch { apply(target); }
      showToast(target === 'dark' ? '已切换深色外观' : '已切换浅色外观');
    });
  }

  function activateInspectorTab(tabId) {
    const tablist = $('inspectorTabs');
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    const target = $(tabId);
    if (!target) return;
    if (!state.inspectorOpen) {
      state.inspectorOpen = true;
      $('workspace').classList.remove('inspector-collapsed');
      $('toggleInspectorBtn').setAttribute('aria-expanded', 'true');
    }
    for (const t of tabs) {
      const selected = t === target;
      t.setAttribute('aria-selected', String(selected));
      const panel = $(t.dataset.panel);
      if (panel) {
        panel.hidden = !selected;
        if (selected) panel.setAttribute('tabindex', '0');
        else panel.removeAttribute('tabindex');
      }
    }
    if (tabId === 'tab-iterbase' && !$('iterBaseResult').dataset.loaded) runIterBaseScan();
    if (tabId === 'tab-pathreport' && !$('pathReportResult').dataset.loaded) runPathReport();
  }

  function initTabs() {
    const tablist = $('inspectorTabs');
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    tablist.addEventListener('click', (e) => {
      const tab = e.target.closest('[role="tab"]');
      if (tab) activateInspectorTab(tab.id);
    });
    tablist.addEventListener('keydown', (e) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx < 0) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); const n = tabs[(idx + 1) % tabs.length]; n.focus(); activateInspectorTab(n.id); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); const p = tabs[(idx - 1 + tabs.length) % tabs.length]; p.focus(); activateInspectorTab(p.id); }
    });
  }

  function scopedByIterationItems() {
    const items = state.snapshot?.items || [];
    return state.selectedIteration === 'all'
      ? items
      : items.filter((it) => it.version === state.selectedIteration);
  }

  function filteredItems() {
    return scopedByIterationItems().filter((it) => {
      if (state.filter === 'todo' && it.statusBucket !== 'todo') return false;
      if (state.filter === 'in_progress' && it.statusBucket !== 'in_progress') return false;
      if (state.filter === 'done' && it.statusBucket !== 'done') return false;
      if (state.search) {
        const q = state.search.toLowerCase();
        if (!String(it.id).includes(q) && !String(it.title || '').toLowerCase().includes(q)) return false;
      }
      return true;
    });
  }

  function updateStatusFilterCounts() {
    const scoped = scopedByIterationItems();
    const todo = scoped.filter((it) => it.statusBucket === 'todo').length;
    const inProg = scoped.filter((it) => it.statusBucket === 'in_progress').length;
    const done = scoped.filter((it) => it.statusBucket === 'done').length;
    $('countAll').textContent = String(scoped.length);
    $('countTodo').textContent = String(todo);
    $('countInProgress').textContent = String(inProg);
    $('countDone').textContent = String(done);
  }

  function currentItem() { return (state.snapshot?.items || []).find((it) => it.id === state.selectedId) || null; }

  function stageNodesFor(item, stageId) {
    return (state.snapshot?.dagMeta || []).filter((m) => m.stage === stageId).map((m) => item.dag.nodes[m.key]).filter(Boolean);
  }

  function inferFocusStage(item) {
    for (const s of STAGES) {
      const nodes = stageNodesFor(item, s.id).filter((n) => n.status !== 'skipped' && !n.surfaceSkipped && !n.optional);
      if (nodes.some((n) => n.status !== 'done')) return s.id;
    }
    return 6;
  }

  function preselectStageNodes(item, stageId) {
    state.checkedNodes.clear();
    const nodes = stageNodesFor(item, stageId).filter((n) => !n.surfaceSkipped);
    for (const n of nodes) {
      if (n.status !== 'done' && n.status !== 'skipped' && !n.optional) state.checkedNodes.add(n.key);
    }
  }

  function formatSurfacesText(item) {
    const surf = item?.dag?.detectedSurfaces || { java: true, pc: true, app: false, rn: false };
    const mode = item?.deliveryMode || 'fullstack';
    const hasApp = Boolean(surf.app ?? surf.rn);
    const parts = [
      mode !== 'frontend' && surf.java ? 'Java' : null,
      mode !== 'backend' && (surf.pc || mode === 'frontend') ? 'PC' : null,
      mode !== 'backend' && hasApp ? 'APP' : null,
    ].filter(Boolean);
    return {
      parts,
      text: parts.join('+') || 'Java',
      modeLabel: mode === 'backend' ? '纯后端' : mode === 'frontend' ? '纯前端' : '全栈',
      sourceLabel: SURFACE_SOURCE_TEXT[surf.source] || '智能推断',
    };
  }

  function renderAttentionBanner() {
    const banner = $('attentionBanner');
    if (!banner) return;
    const alerts = state.snapshot?.attentionAlerts || [];
    banner.innerHTML = '';
    if (!alerts.length) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    const label = document.createElement('span');
    label.className = 'attention-label';
    label.textContent = '今日待关注';
    banner.appendChild(label);

    const pills = document.createElement('div');
    pills.className = 'attention-pills';
    for (const al of alerts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const sev = al.level === 'fail' ? 'danger' : (al.level || al.severity || 'warn');
      btn.className = `attention-pill is-${sev}`;
      btn.title = al.detail || al.label;
      btn.textContent = al.label;
      btn.addEventListener('click', () => {
        if (al.view === 'release' || al.action === 'release') {
          setViewMode('release');
        } else if (al.action === 'open_test_env' || al.action === 'test_token') {
          openTestEnvDialog();
        } else if (al.targetId) {
          setViewMode('workspace');
          selectRequirement(al.targetId);
          if (al.kind === 'prd_confirm') {
            state.activeStage = 1;
            renderDetail();
          }
        }
      });
      pills.appendChild(btn);
    }
    banner.appendChild(pills);
  }

  function renderTopbar() {
    const snap = state.snapshot;
    if (!snap) return;
    $('ownerMeta').textContent = `${snap.profile.owner} · ${snap.stats.total} 条活跃需求 · 全栈自闭环`;
    $('concurrencySelect').value = String(snap.workerPool.maxConcurrency);
    $('teamBoardLink').href = snap.teamBoard?.url || '#';
    if (snap.automation) {
      $('nutPollToggle').checked = Boolean(snap.automation.nutPollEnabled);
      $('dailyReportToggle').checked = snap.automation.dailyReportEnabled !== false;
    }

    // 轻舟测试泳道 & 测试 Token 顶部状态胶囊
    const lane = snap.qingzhouLane || { enabled: false };
    const lanePill = $('lanePillBtn');
    lanePill.className = `env-pill${lane.enabled ? ' is-active' : ''}`;
    $('lanePillText').textContent = lane.enabled
      ? `泳道: ${lane.iteration || `自定义(${lane.serviceCount})`}`
      : '泳道: 关闭';

    const tok = snap.testToken || { configured: false };
    const tokPill = $('tokenPillBtn');
    tokPill.className = `env-pill${tok.configured ? (tok.isToday ? ' is-active' : ' is-warn') : ''}`;
    $('tokenPillText').textContent = tok.configured
      ? (tok.isToday ? `Token: 今日 ·${tok.last4}` : `Token: 待更新 ·${tok.last4}`)
      : 'Token: 未配置';

    const iterSel = $('iterSelect');
    const prev = iterSel.value || state.selectedIteration;
    iterSel.innerHTML = '';
    const optAll = document.createElement('option');
    optAll.value = 'all';
    optAll.textContent = `全部迭代 (${snap.stats.total})`;
    iterSel.appendChild(optAll);
    const countsByVer = new Map();
    for (const it of snap.items || []) {
      countsByVer.set(it.version, (countsByVer.get(it.version) || 0) + 1);
    }
    for (const iter of snap.iterations || []) {
      const ver = typeof iter === 'string' ? iter : (iter.version || iter.id);
      if (!ver) continue;
      const cnt = countsByVer.get(ver) || 0;
      const opt = document.createElement('option');
      opt.value = ver;
      opt.textContent = cnt ? `SOM-${ver} (${cnt})` : `SOM-${ver}`;
      iterSel.appendChild(opt);
    }
    iterSel.value = [...iterSel.options].some((o) => o.value === prev) ? prev : 'all';
    state.selectedIteration = iterSel.value;

    updateStatusFilterCounts();
    renderAttentionBanner();
  }

  function syncRailButtons() {
    $('railWorkspaceBtn').classList.toggle('is-active', state.viewMode === 'workspace');
    $('batchModeBtn').setAttribute('aria-pressed', String(state.viewMode === 'batch'));
    $('batchModeBtn').classList.toggle('is-active', state.viewMode === 'batch');
    $('railReleaseBtn').setAttribute('aria-pressed', String(state.viewMode === 'release'));
    $('railReleaseBtn').classList.toggle('is-active', state.viewMode === 'release');
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    state.batchMode = mode === 'batch';
    syncRailButtons();
    if (mode === 'batch' && state.batchSelectedIds.size === 0) {
      for (const it of filteredItems().slice(0, 4)) state.batchSelectedIds.add(it.id);
    }
    if (mode !== 'batch') {
      state.batchSelectedIds.clear();
      state.batchRelationAnalysis = null;
    }
    renderList();
    renderDetail();
    if (mode === 'batch' && state.batchSelectedIds.size >= 2) runBatchRelationAnalysis();
    if (mode === 'batch') loadNightShiftData(false);
    if (mode === 'release') loadReleaseSummary();
  }

  function renderList() {
    const container = $('reqList');
    const items = filteredItems();
    container.innerHTML = '';
    if (!items.length) {
      const p = document.createElement('p');
      p.className = 'muted-meta empty-list-hint';
      p.textContent = '暂无匹配需求。';
      container.appendChild(p);
      updateBatchBar();
      return;
    }
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'req-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(item.id === state.selectedId));
      const hasExtBlock = (item.dag.summary.blockedExternalKeys?.length || 0) > 0 || (item.externalSeams || []).some((s) => s.status === 'open');
      const dotStatus = item.statusBucket === 'done'
        ? 'done'
        : hasExtBlock
          ? 'failed'
          : item.sessions.some((s) => s.status === 'running')
            ? 'running'
            : item.dag.summary.waitingKeys.length || item.prdReview?.summary?.pmReplied ? 'waiting_human' : item.statusBucket === 'in_progress' ? 'running' : 'pending';

      const topRow = document.createElement('div');
      topRow.className = 'req-item-top';
      const idTag = document.createElement('span');
      idTag.className = 'req-id-tag';
      const dot = document.createElement('span');
      dot.className = `status-dot ${dotStatus}`;
      idTag.append(dot, document.createTextNode(`#${item.id}`));

      const surfInfo = formatSurfacesText(item);
      const mode = item.deliveryMode || 'fullstack';
      const surfPill = document.createElement('span');
      surfPill.className = `req-surface-pill${mode === 'backend' ? ' is-be' : mode === 'frontend' ? ' is-fe' : ''}`;
      surfPill.textContent = mode === 'backend' ? '纯后端' : `${surfInfo.modeLabel}·${surfInfo.text}`;
      topRow.append(idTag, surfPill);

      const titleDiv = document.createElement('div');
      titleDiv.className = 'req-item-title';
      titleDiv.textContent = item.title;

      const metaDiv = document.createElement('div');
      metaDiv.className = 'req-item-meta';
      const leftSpan = document.createElement('span');
      leftSpan.textContent = `SOM-${item.version}`;
      if (item.prdReview?.summary?.pmReplied > 0) {
        const prdPill = document.createElement('span');
        prdPill.className = 'req-prd-pill';
        prdPill.textContent = `PRD待确认 ${item.prdReview.summary.pmReplied}`;
        leftSpan.append(document.createTextNode(' '), prdPill);
      }

      const rightWrap = document.createElement('span');
      rightWrap.className = 'req-progress-wrap';
      const prog = document.createElement('progress');
      prog.className = `req-progress${dotStatus === 'done' ? ' is-done' : dotStatus === 'waiting_human' ? ' is-wait' : ''}`;
      prog.max = Math.max(1, item.dag.summary.total);
      prog.value = item.dag.summary.done;
      const frac = document.createElement('span');
      frac.className = 'num';
      frac.textContent = `${item.dag.summary.done}/${item.dag.summary.total}`;
      rightWrap.append(prog, frac);
      metaDiv.append(leftSpan, rightWrap);

      if (state.batchMode) {
        const rowWrap = document.createElement('div');
        rowWrap.className = 'req-item-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'req-batch-cb';
        cb.checked = state.batchSelectedIds.has(item.id);
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', () => {
          if (cb.checked) state.batchSelectedIds.add(item.id);
          else state.batchSelectedIds.delete(item.id);
          updateBatchBar();
        });
        const wrap = document.createElement('div');
        wrap.className = 'batch-item-wrap';
        wrap.append(topRow, titleDiv, metaDiv);
        rowWrap.append(cb, wrap);
        btn.appendChild(rowWrap);
      } else {
        btn.append(topRow, titleDiv, metaDiv);
      }

      btn.addEventListener('click', () => {
        if (state.batchMode) {
          if (state.batchSelectedIds.has(item.id)) state.batchSelectedIds.delete(item.id);
          else state.batchSelectedIds.add(item.id);
          renderList();
        } else {
          selectRequirement(item.id);
        }
      });
      container.appendChild(btn);
    }
    updateBatchBar();
  }

  function updateBatchBar() {
    $('batchBar').hidden = !state.batchMode;
    $('batchCountText').textContent = `已选 ${state.batchSelectedIds.size} 个需求`;
    if (state.batchMode) renderBatchStage();
  }

  function describeNextBatchStep(item) {
    if (item.sessions?.some((s) => s.status === 'running' || s.status === 'queued')) {
      return { text: '运行/排队中', cls: 'running' };
    }
    if (item.statusBucket === 'done' || (item.dag.summary.total > 0 && item.dag.summary.done >= item.dag.summary.total)) {
      return { text: '已全部完成', cls: 'done' };
    }
    const activeNodes = (state.snapshot?.dagMeta || [])
      .map((m) => item.dag.nodes[m.key])
      .filter((n) => n && !n.surfaceSkipped && n.status !== 'skipped' && (!n.optional || n.status !== 'pending'));
    const first = activeNodes.find((n) => n.status !== 'done');
    if (!first) return { text: '已全部完成', cls: 'done' };
    if (first.status === 'blocked_external') {
      return { text: `外部阻塞 · ${first.shortName}`, cls: 'failed' };
    }
    if (first.status === 'waiting_human') {
      return { text: `待确认 · ${first.shortName}`, cls: 'waiting_human' };
    }
    const readyInStage = activeNodes.filter(
      (n) => n.stage === first.stage && n.status !== 'done' && n.status !== 'waiting_human' && n.ready,
    );
    const names = (readyInStage.length ? readyInStage : [first]).map((n) => n.shortName).join(' + ');
    return { text: `阶段${first.stage} · ${names}`, cls: 'pending' };
  }

  function renderBatchStage() {
    const selectedItems = (state.snapshot?.items || []).filter((it) => state.batchSelectedIds.has(it.id));
    $('batchStageCount').textContent = String(selectedItems.length);
    const pool = state.snapshot?.workerPool || { runningCount: 0, maxConcurrency: 2, queuedCount: 0 };
    $('batchPoolMeta').textContent = `并发运行 ${pool.runningCount}/${pool.maxConcurrency} · 排队 ${pool.queuedCount}`;
    const startBtn = $('batchStartBtn');
    if (startBtn) {
      startBtn.disabled = selectedItems.length === 0;
      startBtn.textContent = selectedItems.length ? `一键开始（${selectedItems.length} 项）` : '请先勾选需求';
    }
    const execSwitch = $('batchExecutorSwitch');
    if (execSwitch) {
      for (const b of execSwitch.querySelectorAll('button[data-executor]')) {
        b.setAttribute('aria-checked', String(b.dataset.executor === state.batchExecutor));
      }
    }

    const table = $('batchProgressTable');
    table.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'batch-table-row is-head is-compact-4';
    head.innerHTML = '<span>需求名称</span><span>识别端</span><span>进度</span><span>当前将续推步骤</span>';
    table.appendChild(head);

    if (!selectedItems.length) {
      const p = document.createElement('p');
      p.className = 'muted-meta empty-table-hint';
      p.textContent = '请在左侧勾选需求，或点击右上角「全选当前迭代」。';
      table.appendChild(p);
      return;
    }

    for (const item of selectedItems) {
      const surfInfo = formatSurfacesText(item);
      const nextStep = describeNextBatchStep(item);
      const latestSession = (item.sessions || [])[0] || null;
      const runningSession = (item.sessions || []).find((s) => s.status === 'running' || s.status === 'queued') || null;

      const row = document.createElement('div');
      row.className = 'batch-table-row is-compact-4';
      const c1 = document.createElement('span'); c1.className = 'batch-table-title'; c1.title = item.title; c1.textContent = `#${item.id} ${item.title}`;
      const c2 = document.createElement('span'); c2.className = 'muted-meta is-flush'; c2.textContent = surfInfo.text;
      const c3 = document.createElement('span'); c3.className = 'muted-meta num is-flush'; c3.textContent = `${item.dag.summary.done}/${item.dag.summary.total}`;

      const c4 = document.createElement('span');
      c4.className = 'batch-step-cell';
      const stSpan = document.createElement('span');
      stSpan.className = `dag-status ${nextStep.cls}`;
      stSpan.title = runningSession?.summary || nextStep.text;
      stSpan.textContent = runningSession?.summary || nextStep.text;
      c4.appendChild(stSpan);
      if (latestSession) {
        const logBtn = document.createElement('button');
        logBtn.type = 'button';
        logBtn.className = 'text-btn';
        logBtn.textContent = '看日志';
        logBtn.addEventListener('click', () => openBatchSessionLog(item, latestSession));
        c4.appendChild(logBtn);
      }
      row.append(c1, c2, c3, c4);
      table.appendChild(row);
    }

    renderRelationBox();
  }

  function renderRelationBox() {
    const box = $('relMatrixBox');
    const rel = state.batchRelationAnalysis;
    if (!rel) {
      $('relSummaryMeta').textContent = '点击「扫描需求关联性」自动检测';
      return;
    }
    $('relSummaryMeta').textContent = `${rel.coupledPairs.length} 组关联 · ${rel.independentIds.length} 项独立`;
    box.innerHTML = '';
    if (!rel.coupledPairs.length) {
      const p = document.createElement('p');
      p.className = 'dag-status done is-flush';
      p.textContent = `全部 ${rel.total} 个需求彼此业务域与仓库均无交叉，可直接全并行设计与开发！`;
      box.appendChild(p);
      return;
    }
    for (const pair of rel.coupledPairs) {
      const div = document.createElement('div');
      div.className = 'rel-pair';
      const h = document.createElement('div');
      h.className = 'rel-pair-head';
      h.textContent = `关联预警：#${pair.aId}「${pair.aTitle}」 ↔ #${pair.bId}「${pair.bTitle}」`;
      const a = document.createElement('div');
      a.className = 'rel-pair-advice';
      a.textContent = pair.advice;
      div.append(h, a);
      box.appendChild(div);
    }
  }

  async function runBatchRelationAnalysis() {
    const ids = [...state.batchSelectedIds];
    if (ids.length < 2) { showToast('请先在左侧勾选至少 2 个需求'); return; }
    $('relSummaryMeta').textContent = '正在分析跨需求关联性…';
    try {
      state.batchRelationAnalysis = await api('/api/v2/batch/analyze-relations', { method: 'POST', body: { requirementIds: ids } });
      renderRelationBox();
      showToast(`关联分析完成：发现 ${state.batchRelationAnalysis.coupledPairs.length} 组关联`);
    } catch (err) {
      $('relSummaryMeta').textContent = err.message;
      showToast(err.message);
    }
  }

  function renderDetail() {
    const item = currentItem();
    if (state.viewMode === 'release') {
      $('emptyState').hidden = true;
      $('detailStage').hidden = true;
      $('batchStage').hidden = true;
      $('releaseStage').hidden = false;
      renderReleaseStage();
      return;
    }
    $('releaseStage').hidden = true;
    if (state.viewMode === 'batch') {
      $('emptyState').hidden = true;
      $('detailStage').hidden = true;
      $('batchStage').hidden = false;
      renderBatchStage();
      return;
    }
    $('batchStage').hidden = true;
    $('emptyState').hidden = Boolean(item);
    $('detailStage').hidden = !item;
    if (!item) return;

    // Pure Read-Only Header
    const priBadge = $('reqPriorityBadge');
    if (item.priority) {
      priBadge.hidden = false;
      priBadge.textContent = item.priority;
      priBadge.className = `priority-badge is-${String(item.priority).toLowerCase()}`;
    } else {
      priBadge.hidden = true;
    }
    $('reqTitle').textContent = item.title;
    $('reqSourceLink').href = item.sourceUrl;

    const prdUrl = item.prdReview?.prdUrl || item.productDoc || '';
    const prdLink = $('reqPrdLink');
    if (prdUrl) { prdLink.href = prdUrl; prdLink.hidden = false; } else { prdLink.hidden = true; }

    const minLink = $('reqMinutesLink');
    if (item.minutesUrl) { minLink.href = item.minutesUrl; minLink.hidden = false; } else { minLink.hidden = true; }

    const sessionBtn = $('reqSessionBtn');
    if (sessionBtn) {
      const hasQoderThread = Boolean(item.threadId && item.threadClient === 'qoder');
      sessionBtn.textContent = hasQoderThread ? 'Qoder 会话 ↗' : '打开 Qoder ↗';
      sessionBtn.className = `link-pill${hasQoderThread ? ' is-session' : ''}`;
      sessionBtn.title = hasQoderThread
        ? `直连 Qoder 原会话（${item.threadTitle || item.threadId}）`
        : '在 Qoder 打开该需求工作区';
    }

    $('reqFacts').textContent = `#${item.id} · SOM-${item.version} · ${item.statusLabel || '进行中'} · 细粒度进度 ${item.dag.summary.done}/${item.dag.summary.total}`;

    const pmName = item.prdReview?.pmName || item.productManager || '';
    const qaName = item.qaOwner || '';
    const peopleEl = $('reqPeopleMeta');
    const peopleParts = [pmName ? `产品：${pmName}` : '', qaName ? `QA：${qaName}` : ''].filter(Boolean);
    if (peopleParts.length) {
      peopleEl.textContent = peopleParts.join(' · ');
      peopleEl.hidden = false;
    } else {
      peopleEl.hidden = true;
    }

    const surfInfo = formatSurfacesText(item);
    const badgesRow = $('reqBadgesRow');
    badgesRow.innerHTML = '';
    const mkBadge = (text, cls = '') => {
      const span = document.createElement('span');
      span.className = `meta-pill ${cls}`.trim();
      span.textContent = text;
      return span;
    };
    badgesRow.append(
      mkBadge(`${surfInfo.modeLabel} · ${surfInfo.text}`, item.deliveryMode === 'backend' ? 'is-muted' : 'is-accent'),
      mkBadge(`识端：${surfInfo.sourceLabel}`, 'is-muted'),
      mkBadge(item.track === 'sdd' ? 'SDD 重保道' : 'Fast 快车道', 'is-muted'),
    );
    const sh = item.sessionHealth;
    if (sh && sh.toolCalls > 0) {
      if (sh.level === 'high' || sh.level === 'warn') {
        const compactBtn = document.createElement('button');
        compactBtn.type = 'button';
        compactBtn.className = `meta-pill session-health-btn is-${sh.level}`;
        compactBtn.textContent = `⚠ 会话 ${sh.toolCalls} 次调用 · 复制 /compact`;
        compactBtn.title = `${sh.advice}（点击复制 /compact 压缩指令）`;
        compactBtn.addEventListener('click', async () => {
          const cmd = `/compact 保留需求 #${item.id}（${item.title}）的契约目录、分支名、已完成步骤和下一步目标，压缩历史源码阅读与调试日志`;
          const ok = await copyTextSafe(cmd);
          showToast(ok ? '已复制 /compact 压缩指令：粘贴到 Qoder 发送即可省 60%+ 后续 Token' : '复制失败');
        });
        badgesRow.appendChild(compactBtn);
      } else {
        badgesRow.appendChild(mkBadge(`Qoder ${sh.toolCalls} 次调用`, 'is-muted'));
      }
    }

    // Whole-Requirement Work & Token Visualization
    const telemetry = state.telemetryCache.get(item.id)?.data || null;
    renderWorkVizCard(item, telemetry);

    // Sculptural 6-Stage Pipeline
    const stepper = $('stageStepper');
    stepper.innerHTML = '';
    for (const s of STAGES) {
      const nodes = stageNodesFor(item, s.id).filter((n) => !n.surfaceSkipped && (n.status !== 'skipped' || n.optional));
      const effectiveNodes = nodes.filter((n) => n.status !== 'skipped' && (!n.optional || n.status !== 'pending'));
      const done = effectiveNodes.filter((n) => n.status === 'done').length;
      const running = effectiveNodes.some((n) => n.status === 'running');
      const blockedExt = effectiveNodes.some((n) => n.status === 'blocked_external');
      const waiting = effectiveNodes.some((n) => n.status === 'waiting_human');
      const allDone = effectiveNodes.length > 0 && done === effectiveNodes.length;
      const stCls = blockedExt ? 'failed' : running ? 'running' : waiting ? 'waiting_human' : allDone ? 'done' : '';
      const stLabel = blockedExt ? '外部阻塞' : running ? '进行中' : waiting ? '待确认' : allDone ? '完成' : `${done}/${effectiveNodes.length}`;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pipe-step${allDone ? ' is-done' : ''}`;
      if (s.id === state.activeStage) btn.setAttribute('aria-current', 'step');

      const top = document.createElement('div');
      top.className = 'pipe-top';
      const num = document.createElement('span');
      num.className = 'pipe-num';
      num.textContent = allDone ? '✓' : String(s.id);
      const stateEl = document.createElement('span');
      stateEl.className = `pipe-state ${stCls}`;
      stateEl.textContent = stLabel;
      top.append(num, stateEl);

      const nameEl = document.createElement('span');
      nameEl.className = 'pipe-name';
      nameEl.textContent = s.name;

      btn.append(top, nameEl);
      const stUsage = telemetry?.byStage?.find((x) => x.id === s.id);
      if (stUsage && stUsage.requests > 0) {
        const usageSub = document.createElement('span');
        usageSub.className = `pipe-usage num${stUsage.sharePct >= 30 ? ' is-hot' : ''}`;
        usageSub.textContent = `${formatUsageCompact(stUsage, telemetry.metricUnit)} · ${stUsage.sharePct}%`;
        btn.appendChild(usageSub);
      }
      btn.addEventListener('click', () => {
        state.activeStage = s.id;
        renderDetail();
      });
      stepper.appendChild(btn);
    }

    // Focused Stage Fine-Grained Read-Only Progress Rows
    const stageInfo = STAGES.find((s) => s.id === state.activeStage) || STAGES[0];
    $('focusStageTitle').textContent = stageInfo.title;
    $('focusStageDesc').textContent = state.activeStage === 4
      ? `自动识别开发端（${surfInfo.sourceLabel}）：${surfInfo.text}。推进后自动回写状态，亦可轻点右侧状态胶囊手动标记。`
      : `${stageInfo.desc}（推进后自动标记，轻点状态胶囊可快速切换）`;

    const allStageNodes = stageNodesFor(item, state.activeStage);
    const focusNodes = allStageNodes.filter((n) => !n.surfaceSkipped);
    const stageDoneCount = focusNodes.filter((n) => n.status === 'done').length;
    $('focusStageProgress').textContent = `${stageDoneCount}/${focusNodes.length} 已完成`;

    const taskList = $('focusTaskList');
    taskList.innerHTML = '';
    if (!focusNodes.length) {
      const empty = document.createElement('p');
      empty.className = 'muted-meta empty-hint';
      empty.textContent = '当前需求形态下本阶段无适用子项。';
      taskList.appendChild(empty);
    }
    for (const node of focusNodes) {
      const row = document.createElement('div');
      row.className = `progress-node-row is-${node.status}`;

      const bullet = document.createElement('span');
      bullet.className = `node-bullet is-${node.status}`;
      bullet.textContent = node.status === 'done' ? '✓' : node.status === 'running' ? '●' : node.status === 'blocked_external' ? '✕' : node.status === 'waiting_human' ? '!' : '○';

      const textWrap = document.createElement('div');
      textWrap.className = 'node-text-wrap';
      const titleLine = document.createElement('div');
      titleLine.className = 'node-title-line';
      const title = document.createElement('span');
      title.className = 'task-title';
      title.textContent = node.name;
      const skillTag = document.createElement('span');
      skillTag.className = 'node-skill-tag mono';
      skillTag.textContent = node.skill;
      titleLine.append(title, skillTag);

      const hint = document.createElement('div');
      hint.className = 'task-hint';
      hint.textContent = node.evidence ? `推进记录：${node.evidence}` : node.gateHint;
      textWrap.append(titleLine, hint);

      const actionWrap = document.createElement('div');
      actionWrap.className = 'node-row-actions';

      const nodeUsage = telemetry?.byNode?.[node.key];
      if (nodeUsage && nodeUsage.requests > 0) {
        const usagePill = document.createElement('span');
        const heatCls = nodeUsage.sharePct >= 25 ? ' is-high' : nodeUsage.sharePct >= 12 ? ' is-warn' : '';
        usagePill.className = `node-usage-pill num${heatCls}`;
        usagePill.textContent = `${formatUsageCompact(nodeUsage, telemetry.metricUnit)} · ${nodeUsage.sharePct}%`;
        const details = [
          `请求：${nodeUsage.requests} 次`,
          nodeUsage.tokens > 0 ? `Token：${formatCompactTokens(nodeUsage.tokens)}（输入 ${formatCompactTokens(nodeUsage.inputTokens)} / 缓存 ${formatCompactTokens(nodeUsage.cachedTokens)} / 输出 ${formatCompactTokens(nodeUsage.outputTokens)}）` : null,
          nodeUsage.credits > 0 ? `Credits：${nodeUsage.credits.toFixed(2)} Cr` : null,
          nodeUsage.peakContextPct > 0 ? `峰值上下文：${nodeUsage.peakContextPct}%` : null,
          nodeUsage.durationMs > 0 ? `跨度：${formatDurationShort(nodeUsage.durationMs)}` : null,
          `归因：${nodeUsage.attribution === 'exact' ? '精确步骤标记' : '时间窗推算'}`,
        ].filter(Boolean).join('\n');
        usagePill.title = details;
        actionWrap.appendChild(usagePill);
      }

      if (node.key === 'n6_code_review') {
        const blindBtn = document.createElement('button');
        blindBtn.type = 'button';
        blindBtn.className = 'node-skip-btn';
        blindBtn.title = '对高风险变更剥离自评、以独立审查员执行双盲盲评 (wb interrogate)';
        blindBtn.textContent = '双盲盲评';
        blindBtn.addEventListener('click', async () => {
          blindBtn.disabled = true;
          const prevTxt = blindBtn.textContent;
          blindBtn.textContent = '盲评中…';
          try {
            const res = await api(`/api/v2/requirements/${encodeURIComponent(item.id)}/interrogate`, {
              method: 'POST',
              body: { dryRun: false },
            });
            const triggers = (res.riskTriggers || []).map((t) => (typeof t === 'string' ? t : t.label)).filter(Boolean).join('、') || '无高危自动触发词';
            const lines = [
              `# 双盲多模型评审结果 (#${item.id})`,
              `- 触发风险信号：${triggers}`,
              `- 审查模型：${res.model || '默认'} · 执行状态：${res.executed ? '已执行' : (res.skippedReason || '仅生成盲评包')}`,
              `- 共识必改：${(res.consensus_must_fix || []).length} 项 · 争议待拍板：${(res.disputed_decisions || []).length} 项`,
              res.packetPath ? `- 盲评输入包：${res.packetPath}` : '',
              res.resultPath ? `- 盲评结论文件：${res.resultPath}` : '',
              '',
              ...(res.consensus_must_fix || []).map((x, i) => `${i + 1}. [共识必改] ${typeof x === 'string' ? x : JSON.stringify(x)}`),
              ...(res.disputed_decisions || []).map((x, i) => `${i + 1}. [争议待拍板] ${typeof x === 'string' ? x : JSON.stringify(x)}`),
              '',
              res.summary || '',
            ].filter((x) => x !== undefined).join('\n');
            $('promptDialogTitle').textContent = `双盲盲评结果 · #${item.id}`;
            $('promptPreviewBody').textContent = lines;
            if (!$('promptDialog').open) $('promptDialog').showModal();
            await refreshSnapshot(true);
            showToast(res.executed ? '双盲盲评已完成' : '已生成双盲盲评输入包');
          } catch (err) {
            showToast(`双盲盲评失败：${err.message}`);
          } finally {
            blindBtn.disabled = false;
            blindBtn.textContent = prevTxt;
          }
        });
        actionWrap.appendChild(blindBtn);
      }

      if (node.skippable && node.status !== 'done' && node.status !== 'skipped') {
        const skipBtn = document.createElement('button');
        skipBtn.type = 'button';
        skipBtn.className = 'node-skip-btn';
        skipBtn.title = '跳过此步骤，直接解锁下一步「生成并写回飞书设计文档」';
        skipBtn.textContent = '跳过此步';
        skipBtn.addEventListener('click', () => updateDagStatus(item.id, node.key, 'skipped', '研发手动跳过方案逐项讲解，直通写回飞书设计文档'));
        actionWrap.appendChild(skipBtn);
      }

      const statusBtn = document.createElement('button');
      statusBtn.type = 'button';
      statusBtn.className = `node-status-pill is-${node.status}`;
      statusBtn.title = node.status === 'done'
        ? '点击撤销为待推进'
        : node.status === 'skipped'
          ? '点击恢复为待推进'
          : '点击标记为已完成';
      statusBtn.textContent = STATUS_TEXT[node.status] || node.status;
      statusBtn.addEventListener('click', () => updateDagStatus(
        item.id,
        node.key,
        (node.status === 'done' || node.status === 'skipped') ? 'pending' : 'done',
      ));
      actionWrap.appendChild(statusBtn);

      row.append(bullet, textWrap, actionWrap);
      taskList.appendChild(row);
    }

    renderSeamsCard(item);
    renderPrdReviewCard(item);
    renderQingzhouCard(item);

    const pool = state.snapshot.workerPool;
    $('poolMeta').textContent = `并发运行 ${pool.runningCount}/${pool.maxConcurrency} · 排队 ${pool.queuedCount}`;
    renderSessions(item);

    const activeAllNodes = state.snapshot.dagMeta
      .map((meta) => item.dag.nodes[meta.key])
      .filter((n) => n && !n.surfaceSkipped);
    $('allNodesSummary').textContent = `展开全部 ${activeAllNodes.length} 项细粒度进度总览（已完成 ${item.dag.summary.done}/${item.dag.summary.total}）`;
    const table = $('allNodesTable');
    table.innerHTML = '';
    for (const n of activeAllNodes) {
      const r = document.createElement('div');
      r.className = 'overview-row';
      const c1 = document.createElement('span'); c1.className = 'muted-meta num is-flush'; c1.textContent = `阶段 ${n.stage}`;
      const c2 = document.createElement('span'); c2.className = 'overview-name'; c2.textContent = n.shortName;
      const c3 = document.createElement('span'); c3.className = 'muted-meta is-flush overview-ev'; c3.title = n.evidence || n.skill; c3.textContent = n.evidence || n.skill;
      const cUsage = document.createElement('div');
      cUsage.className = 'overview-usage';
      const nu = telemetry?.byNode?.[n.key];
      if (nu && nu.requests > 0) {
        const barWrap = document.createElement('div');
        barWrap.className = 'overview-usage-bar';
        const barFill = document.createElement('div');
        barFill.className = `overview-usage-fill${nu.sharePct >= 25 ? ' is-high' : nu.sharePct >= 12 ? ' is-warn' : ''}`;
        barFill.style.width = `${Math.max(4, Math.min(100, nu.sharePct))}%`;
        barWrap.appendChild(barFill);
        const lbl = document.createElement('span');
        lbl.className = 'overview-usage-text num';
        lbl.textContent = `${formatUsageCompact(nu, telemetry.metricUnit)} · ${nu.requests}次`;
        lbl.title = `占比 ${nu.sharePct}% · 峰值上下文 ${nu.peakContextPct}%`;
        cUsage.append(lbl, barWrap);
      } else {
        const dash = document.createElement('span');
        dash.className = 'muted-meta num';
        dash.textContent = '—';
        cUsage.appendChild(dash);
      }
      const c4Wrap = document.createElement('div');
      c4Wrap.className = 'node-row-actions';
      if (n.skippable && n.status !== 'done' && n.status !== 'skipped') {
        const skipMini = document.createElement('button');
        skipMini.type = 'button';
        skipMini.className = 'node-skip-btn is-compact';
        skipMini.textContent = '跳过';
        skipMini.title = '跳过此步并解锁写回飞书设计文档';
        skipMini.addEventListener('click', () => updateDagStatus(item.id, n.key, 'skipped', '研发手动跳过方案逐项讲解，直通写回飞书设计文档'));
        c4Wrap.appendChild(skipMini);
      }
      const c4 = document.createElement('button');
      c4.type = 'button';
      c4.className = `node-status-pill is-compact is-${n.status}`;
      c4.textContent = STATUS_TEXT[n.status] || n.status;
      c4.title = (n.status === 'done' || n.status === 'skipped') ? '点击恢复为待推进' : '点击标记为已完成';
      c4.addEventListener('click', () => updateDagStatus(item.id, n.key, (n.status === 'done' || n.status === 'skipped') ? 'pending' : 'done'));
      c4Wrap.appendChild(c4);
      r.append(c1, c2, c3, cUsage, c4Wrap);
      table.appendChild(r);
    }
  }

  function formatCompactTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M tok`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k tok`;
    return `${v} tok`;
  }

  function formatUsageCompact(rec, unit = 'credits') {
    if (!rec) return '—';
    const cr = Number(rec.credits) || 0;
    const tok = Number(rec.tokens) || 0;
    if (unit === 'both' && tok > 0 && cr > 0) return `${formatCompactTokens(tok)} / ${cr.toFixed(1)} Cr`;
    if (tok > 0 && unit !== 'credits') return formatCompactTokens(tok);
    if (cr > 0) return `${cr >= 100 ? cr.toFixed(1) : cr.toFixed(2)} Cr`;
    return `${rec.requests || 0} 次`;
  }

  function formatDurationShort(ms) {
    const v = Number(ms) || 0;
    if (v <= 0) return '—';
    const mins = Math.round(v / 60000);
    if (mins < 1) return '<1m';
    if (mins < 60) return `${mins}m`;
    const hrs = v / 3600000;
    if (hrs < 24) return `${hrs.toFixed(1)}h`;
    return `${(hrs / 24).toFixed(1)}天`;
  }

  async function loadWorkTelemetry(id, force = false) {
    if (!id) return;
    const cached = state.telemetryCache.get(id);
    if (!force && cached && (Date.now() - cached.at) < 12000) return;
    try {
      const data = await api(`/api/v2/requirements/${encodeURIComponent(id)}/telemetry`);
      state.telemetryCache.set(id, { data, at: Date.now() });
      if (state.selectedId === id) {
        renderDetail();
      }
    } catch { /* non-fatal */ }
  }

  function renderWorkVizCard(item, telemetry) {
    const card = $('workVizCard');
    const body = $('workVizBody');
    const toggleBtn = $('toggleWorkVizBtn');
    const sourceBadge = $('workVizSourceBadge');
    const subtitle = $('workVizSubtitle');
    const kpisEl = $('workVizKpis');
    const stagesEl = $('workVizStages');
    const chartEl = $('workVizChart');
    if (!card || !body) return;

    body.hidden = state.workVizCollapsed;
    if (toggleBtn) {
      toggleBtn.textContent = state.workVizCollapsed ? '展开全景' : '收起全景';
      toggleBtn.setAttribute('aria-expanded', String(!state.workVizCollapsed));
      toggleBtn.onclick = () => {
        state.workVizCollapsed = !state.workVizCollapsed;
        renderWorkVizCard(item, telemetry);
      };
    }

    const done = item.dag.summary.done || 0;
    const total = item.dag.summary.total || 0;
    const pct = item.dag.summary.percent || 0;
    const hasData = Boolean(telemetry?.hasData);
    const unit = telemetry?.metricUnit || 'credits';
    const totals = telemetry?.totals || {};

    if (sourceBadge) {
      if (!telemetry) {
        sourceBadge.textContent = '采集用量中…';
        sourceBadge.className = 'work-viz-source-badge';
      } else if (!hasData) {
        sourceBadge.textContent = '暂无会话用量记录';
        sourceBadge.className = 'work-viz-source-badge';
      } else if (telemetry.dataSource === 'qoder_jsonl') {
        sourceBadge.textContent = unit === 'credits' ? 'Qoder 实时归因 · Credits' : 'Qoder 实时归因 · Token+Credits';
        sourceBadge.className = 'work-viz-source-badge is-live';
      } else {
        sourceBadge.textContent = '本机明细 Token 归因';
        sourceBadge.className = 'work-viz-source-badge is-live';
      }
    }
    if (subtitle) {
      subtitle.textContent = hasData
        ? (unit === 'credits'
          ? 'Qoder 本机按 Credits + 上下文占用率精确归因到每个步骤（Codex/Antigravity 按明细 Token 计量）。'
          : '已按本机明细 Token 精确归因到每个步骤，点击左侧阶段条可联动切换明细。')
        : '关联 Qoder / Codex / Antigravity 会话并推进后，自动展示整体消耗与每步热点分布。';
    }

    // 1. 4 KPI Cards
    kpisEl.innerHTML = '';
    const mkKpi = (label, value, sub, accent = '') => {
      const box = document.createElement('div');
      box.className = `work-viz-kpi${accent ? ` is-${accent}` : ''}`;
      const l = document.createElement('div'); l.className = 'work-viz-kpi-label'; l.textContent = label;
      const v = document.createElement('div'); v.className = 'work-viz-kpi-val num'; v.textContent = value;
      const s = document.createElement('div'); s.className = 'work-viz-kpi-sub'; s.textContent = sub;
      box.append(l, v, s);
      return box;
    };

    const totalVal = hasData ? formatUsageCompact(totals, unit) : '0';
    const modelStr = (totals.models || []).filter(Boolean).slice(0, 2).join(', ');
    kpisEl.appendChild(mkKpi(
      unit === 'credits' ? '累计消耗 (Credits)' : '累计 Token 消耗',
      totalVal,
      hasData ? `${totals.requests} 次请求${modelStr ? ` · ${modelStr}` : ''}` : '等待关联会话产生请求',
      hasData && totals.credits >= 2000 ? 'warn' : 'accent',
    ));

    const nextHint = describeNextBatchStep(item);
    kpisEl.appendChild(mkKpi(
      '整体交付进度',
      `${done}/${total} 步 (${pct}%)`,
      `${nextHint.text}${totals.spanMs > 0 ? ` · 历时 ${formatDurationShort(totals.spanMs)}` : ''}`,
      pct === 100 ? 'ok' : '',
    ));

    const ctxVal = hasData && totals.peakContextPct > 0
      ? `峰值 ${totals.peakContextPct}% · 压缩 ${totals.compactions || 0} 次`
      : (hasData && totals.cachedTokens > 0 ? `缓存 ${formatCompactTokens(totals.cachedTokens)}` : '—');
    const ctxSub = hasData && totals.latestContextPct > 0
      ? `当前上下文水位 ${totals.latestContextPct}%${totals.latestContextPct >= 65 ? '（建议 /compact）' : '（健康）'}`
      : '无上下文膨胀预警';
    kpisEl.appendChild(mkKpi(
      '上下文与压缩次数',
      ctxVal,
      ctxSub,
      (totals.compactions >= 5 || totals.latestContextPct >= 75) ? 'danger' : '',
    ));

    const hs = telemetry?.hotspot;
    kpisEl.appendChild(mkKpi(
      '最耗资源步骤（热点）',
      hs ? hs.shortName : '—',
      hs ? `${formatUsageCompact(hs, unit)}（占 ${hs.sharePct}% · ${hs.requests} 次）` : '暂无步骤热点',
      hs && hs.sharePct >= 30 ? 'warn' : '',
    ));

    // 2. Left Panel: 6-Stage Progress & Consumption Bars
    stagesEl.innerHTML = '';
    const stageRows = telemetry?.byStage || STAGES.map((s) => {
      const nodes = stageNodesFor(item, s.id).filter((n) => !n.surfaceSkipped && n.status !== 'skipped' && (!n.optional || n.status !== 'pending'));
      const d = nodes.filter((n) => n.status === 'done').length;
      return { id: s.id, name: s.name, status: d === nodes.length && nodes.length > 0 ? 'done' : 'pending', done: d, total: nodes.length, requests: 0, tokens: 0, credits: 0, sharePct: 0 };
    });
    const maxShare = Math.max(1, ...stageRows.map((s) => s.sharePct || 0));
    for (const st of stageRows) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `viz-stage-row${st.id === state.activeStage ? ' is-active' : ''}`;
      row.addEventListener('click', () => {
        state.activeStage = st.id;
        renderDetail();
      });

      const head = document.createElement('div');
      head.className = 'viz-stage-head';
      const dot = document.createElement('span');
      dot.className = `status-dot ${st.status === 'blocked_external' ? 'failed' : st.status}`;
      const nm = document.createElement('span');
      nm.className = 'viz-stage-name';
      nm.textContent = `阶段 ${st.id} · ${st.name}`;
      const prog = document.createElement('span');
      prog.className = 'viz-stage-prog num';
      prog.textContent = `${st.done}/${st.total}`;
      const metric = document.createElement('span');
      metric.className = 'viz-stage-metric num';
      metric.textContent = st.requests > 0 ? `${formatUsageCompact(st, unit)} (${st.sharePct}%)` : '0';
      head.append(dot, nm, prog, metric);

      const track = document.createElement('div');
      track.className = 'viz-stage-bar-track';
      const fill = document.createElement('div');
      fill.className = `viz-stage-bar-fill is-${st.status}${st.sharePct >= 35 ? ' is-hot' : ''}`;
      fill.style.width = st.requests > 0 ? `${Math.max(4, Math.round((st.sharePct / maxShare) * 100))}%` : '0%';
      track.appendChild(fill);

      row.append(head, track);
      stagesEl.appendChild(row);
    }

    // 3. Right Panel: SVG Context Waterline & Compaction / Cumulative Curve
    chartEl.innerHTML = '';
    const tl = telemetry?.timeline || [];
    const hasCtxCurve = tl.some((p) => p.ctxPct > 0);
    const chartTitle = $('workVizChartTitle');
    const chartMeta = $('workVizChartMeta');
    if (chartTitle) chartTitle.textContent = hasCtxCurve ? '上下文水位与压缩走势' : '累计消耗推进曲线';
    if (chartMeta) chartMeta.textContent = hasCtxCurve ? '红点 = 上下文压缩 · 虚线 = 75% 预警' : '横轴按请求推进顺序展示累计消耗';

    if (tl.length < 2) {
      const empty = document.createElement('div');
      empty.className = 'viz-chart-empty';
      empty.textContent = hasData ? '样本点较少，推进更多步骤后自动绘制走势图。' : '暂无会话请求轨迹，推进后自动绘制上下文与消耗走势。';
      chartEl.appendChild(empty);
      return;
    }

    const W = 380, H = 132, padL = 30, padR = 10, padT = 10, padB = 20;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const maxY = hasCtxCurve ? 100 : Math.max(1, ...tl.map((p) => (unit === 'credits' ? p.cumCredits : p.cumTokens)));
    const xAt = (i) => padL + (tl.length === 1 ? innerW / 2 : (i / (tl.length - 1)) * innerW);
    const yAt = (val) => padT + innerH - (Math.min(maxY, Math.max(0, val)) / maxY) * innerH;

    const pts = tl.map((p, i) => {
      const yVal = hasCtxCurve ? p.ctxPct : (unit === 'credits' ? p.cumCredits : p.cumTokens);
      return { x: xAt(i), y: yAt(yVal), p, yVal };
    });
    const lineD = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${(padT + innerH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + innerH).toFixed(1)} Z`;

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'viz-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', hasCtxCurve ? '上下文水位与压缩走势图' : '累计消耗曲线图');

    // Grid lines & labels
    const ticks = hasCtxCurve ? [0, 25, 50, 75, 100] : [0, 0.5 * maxY, maxY];
    for (const tv of ticks) {
      const gy = yAt(tv);
      const gl = document.createElementNS(ns, 'line');
      gl.setAttribute('x1', String(padL));
      gl.setAttribute('x2', String(W - padR));
      gl.setAttribute('y1', gy.toFixed(1));
      gl.setAttribute('y2', gy.toFixed(1));
      gl.setAttribute('class', hasCtxCurve && tv === 75 ? 'viz-grid-warn' : 'viz-grid-line');
      svg.appendChild(gl);

      const lbl = document.createElementNS(ns, 'text');
      lbl.setAttribute('x', String(padL - 4));
      lbl.setAttribute('y', (gy + 3).toFixed(1));
      lbl.setAttribute('text-anchor', 'end');
      lbl.setAttribute('class', 'viz-axis-label');
      lbl.textContent = hasCtxCurve ? `${tv}%` : (unit === 'credits' ? `${Math.round(tv)}` : formatCompactTokens(tv).replace(' tok', ''));
      svg.appendChild(lbl);
    }

    // Area & Line
    const area = document.createElementNS(ns, 'path');
    area.setAttribute('d', areaD);
    area.setAttribute('class', 'viz-area-path');
    svg.appendChild(area);

    const line = document.createElementNS(ns, 'path');
    line.setAttribute('d', lineD);
    line.setAttribute('class', 'viz-line-path');
    svg.appendChild(line);

    // Interactive points & compaction markers
    for (const pt of pts) {
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', pt.x.toFixed(1));
      c.setAttribute('cy', pt.y.toFixed(1));
      c.setAttribute('r', pt.p.compacted ? '3.8' : '2.1');
      c.setAttribute('class', pt.p.compacted ? 'viz-dot-compact' : 'viz-dot');
      const t = document.createElementNS(ns, 'title');
      const nodeMeta = (state.snapshot?.dagMeta || []).find((m) => m.key === pt.p.nodeKey);
      const stepLabel = nodeMeta ? nodeMeta.shortName : pt.p.nodeKey;
      t.textContent = `${stepLabel} | 上下文 ${pt.p.ctxPct}% | 累计 ${unit === 'credits' ? `${pt.p.cumCredits} Cr` : formatCompactTokens(pt.p.cumTokens)}${pt.p.compacted ? ' [触发压缩]' : ''}`;
      c.appendChild(t);
      svg.appendChild(c);
    }

    // Bottom start/end labels
    const startLbl = document.createElementNS(ns, 'text');
    startLbl.setAttribute('x', String(padL));
    startLbl.setAttribute('y', String(H - 4));
    startLbl.setAttribute('class', 'viz-axis-label');
    startLbl.textContent = totals.firstAt ? `起 ${totals.firstAt.slice(5, 16).replace('T', ' ')}` : '开始';
    const endLbl = document.createElementNS(ns, 'text');
    endLbl.setAttribute('x', String(W - padR));
    endLbl.setAttribute('y', String(H - 4));
    endLbl.setAttribute('text-anchor', 'end');
    endLbl.setAttribute('class', 'viz-axis-label');
    endLbl.textContent = totals.lastAt ? `止 ${totals.lastAt.slice(5, 16).replace('T', ' ')}` : '最新';
    svg.append(startLbl, endLbl);

    chartEl.appendChild(svg);
  }

  async function resolvePrdCommentOne(reqId, commentId, btnEl) {
    if (!reqId || !commentId) return;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '确认中…';
    }
    try {
      await api(`/api/v2/requirements/${reqId}/prd/resolve`, {
        method: 'POST',
        body: { commentId, confirmNote: '已二次确认，按此口径落地（保留历史评论留痕）' },
      });
      await refreshSnapshot(true);
      showToast('已二次确认解决，并同步飞书评论留痕');
    } catch (err) {
      showToast(err.message || '确认解决失败');
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = '确认解决';
      }
    }
  }

  async function resolveAllPmRepliedPrdComments(item, btnEl) {
    const targets = (item?.prdReview?.comments || []).filter((c) => !c.isWhole && c.state === 'pm_replied');
    if (!targets.length) return;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = `确认中 (0/${targets.length})…`;
    }
    let doneCount = 0;
    try {
      for (const c of targets) {
        await api(`/api/v2/requirements/${item.id}/prd/resolve`, {
          method: 'POST',
          body: { commentId: c.commentId, confirmNote: '已二次确认，按此口径落地（保留历史评论留痕）' },
        });
        doneCount += 1;
        if (btnEl) btnEl.textContent = `确认中 (${doneCount}/${targets.length})…`;
      }
      await refreshSnapshot(true);
      showToast(`已全部二次确认解决 ${doneCount} 条 PRD 评论`);
    } catch (err) {
      await refreshSnapshot(true).catch(() => {});
      showToast(`已确认 ${doneCount}/${targets.length} 条，中断原因：${err.message || '请求失败'}`);
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  }

  function renderSeamsCard(item) {
    const card = $('seamsCard');
    const list = $('seamsList');
    const badge = $('seamsCountBadge');
    const addBtn = $('addSeamBtn');
    if (!card || !list) return;
    const seams = Array.isArray(item.externalSeams) ? item.externalSeams : [];
    const openSeams = seams.filter((s) => s.status === 'open');
    card.hidden = seams.length === 0;
    if (badge) {
      badge.textContent = openSeams.length > 0 ? `阻塞中 ${openSeams.length}` : `已全部闭合 (${seams.length})`;
      badge.className = `seams-count-badge ${openSeams.length > 0 ? 'is-open' : 'is-ok'}`;
    }
    if (addBtn) {
      addBtn.onclick = async () => {
        const seam = window.prompt('请输入外部阻塞接缝名称（如：ES 完整分页契约 / 宿主菜单权限）：');
        if (!seam || !seam.trim()) return;
        const owner = window.prompt('责任人（姓名或团队，选填）：') || '';
        const need = window.prompt('缺失的契约或材料（选填）：') || '';
        try {
          await api(`/api/v2/requirements/${encodeURIComponent(item.id)}/seams`, {
            method: 'POST',
            body: JSON.stringify({ seam: seam.trim(), owner: owner.trim(), need: need.trim(), status: 'open' }),
          });
          showToast(`已登记外部阻塞：${seam.trim()}`);
          await loadSnapshot();
        } catch (err) {
          showToast(`登记失败：${err.message}`, true);
        }
      };
    }
    list.innerHTML = '';
    for (const s of seams) {
      const row = document.createElement('div');
      row.className = `seam-row is-${s.status || 'open'}`;
      const info = document.createElement('div');
      info.className = 'seam-row-info';
      const titleLine = document.createElement('div');
      titleLine.className = 'seam-row-title';
      const st = document.createElement('span');
      st.className = `dag-status ${s.status === 'verified' ? 'done' : s.status === 'provided' ? 'waiting_human' : 'failed'}`;
      st.textContent = s.status === 'verified' ? '已闭合' : s.status === 'provided' ? '待核实' : '阻塞中';
      const nm = document.createElement('strong');
      nm.textContent = s.name;
      const own = document.createElement('span');
      own.className = 'muted-meta';
      own.textContent = `责任人：${s.owner || '待指定'}${s.blockedSince ? ` · 自 ${s.blockedSince}` : ''}`;
      titleLine.append(st, nm, own);
      info.appendChild(titleLine);
      if (s.need || s.evidence) {
        const desc = document.createElement('div');
        desc.className = 'seam-row-desc';
        desc.textContent = s.status === 'open' ? (s.need || '待外部补齐正式契约') : (s.evidence || s.need || '已闭合');
        info.appendChild(desc);
      }
      row.appendChild(info);
      if (s.status !== 'verified') {
        const resolveBtn = document.createElement('button');
        resolveBtn.type = 'button';
        resolveBtn.className = 'btn-subtle seam-resolve-btn';
        resolveBtn.textContent = '✓ 标记闭合';
        resolveBtn.addEventListener('click', async () => {
          resolveBtn.disabled = true;
          try {
            await api(`/api/v2/requirements/${encodeURIComponent(item.id)}/seams`, {
              method: 'POST',
              body: JSON.stringify({ seam: s.name, status: 'verified', evidence: 'Web 作战台确认外部接缝已闭合' }),
            });
            showToast(`外部接缝「${s.name}」已标记闭合`);
            await loadSnapshot();
          } catch (err) {
            showToast(`操作失败：${err.message}`, true);
            resolveBtn.disabled = false;
          }
        });
        row.appendChild(resolveBtn);
      }
      list.appendChild(row);
    }
  }

  function renderPrdReviewCard(item) {
    const prd = item.prdReview || {};
    const prdUrl = prd.prdUrl || item.productDoc || '';
    const pmName = prd.pmName || item.productManager || '';
    const sum = prd.summary || { total: 0, unreplied: 0, pmReplied: 0, resolved: 0, wholeCount: 0 };
    const comments = Array.isArray(prd.comments) ? prd.comments : [];
    const passedNoIssues = prd.verdict === 'passed_no_issues' && sum.total === 0;

    const openLink = $('prdOpenLink');
    if (prdUrl) {
      openLink.href = prdUrl;
      openLink.hidden = false;
    } else {
      openLink.hidden = true;
    }

    const resolveAllBtn = $('prdResolveAllBtn');
    if (resolveAllBtn) {
      const pmRepliedCount = sum.pmReplied || 0;
      if (!passedNoIssues && pmRepliedCount >= 2) {
        resolveAllBtn.hidden = false;
        resolveAllBtn.disabled = false;
        resolveAllBtn.textContent = `全部确认解决 (${pmRepliedCount})`;
        resolveAllBtn.onclick = () => resolveAllPmRepliedPrdComments(item, resolveAllBtn);
      } else {
        resolveAllBtn.hidden = true;
        resolveAllBtn.onclick = null;
      }
    }

    const verdictBadge = $('prdVerdictBadge');
    if (passedNoIssues) {
      verdictBadge.hidden = false;
      verdictBadge.className = 'prd-verdict-badge is-done';
      verdictBadge.textContent = '无问题 · 已放行';
    } else if (sum.total > 0 && sum.unreplied === 0 && sum.pmReplied === 0) {
      verdictBadge.hidden = false;
      verdictBadge.className = 'prd-verdict-badge is-done';
      verdictBadge.textContent = '全部已二次确认';
    } else if (sum.pmReplied > 0) {
      verdictBadge.hidden = false;
      verdictBadge.className = 'prd-verdict-badge is-warn';
      verdictBadge.textContent = `待二次确认 ${sum.pmReplied}`;
    } else if (sum.unreplied > 0) {
      verdictBadge.hidden = false;
      verdictBadge.className = 'prd-verdict-badge is-wait';
      verdictBadge.textContent = `待产品回复 ${sum.unreplied}`;
    } else {
      verdictBadge.hidden = true;
    }

    const syncedAt = prd.lastSyncedAt ? new Date(prd.lastSyncedAt).toLocaleString('zh-CN', { hour12: false }) : null;
    const chatPart = prd.chatId ? ` · 已建预审群(${prd.chatName || '已通知'})` : '';
    const pmPart = pmName ? `产研评审产品：${pmName}` : '待同步产品负责人';
    const wholePart = (sum.wholeCount || 0) > 0 ? ` · 全文评论 ${sum.wholeCount} 条（仅展示，不计入待回复）` : '';
    const backfillPart = prd.localBackfill ? ` · 已自动回填本地预审 (${prd.localBackfillSource || '01-prd-comments.json'})` : '';
    $('prdSyncMeta').textContent = passedNoIssues
      ? `${pmPart} · 预审结论：无阻塞问题，无需评论拉群${wholePart}${backfillPart}`
      : syncedAt
        ? `${pmPart}${chatPart} · 最近同步 ${syncedAt}${wholePart}${backfillPart}`
        : `${pmPart}${chatPart} · AI 预审后将自动识别开发端，发现问题自动评论并拉群 @产品${wholePart}${backfillPart}`;

    const passBanner = $('prdPassBanner');
    if (passedNoIssues) {
      passBanner.hidden = false;
      passBanner.textContent = `✓ ${prd.verdictNote || 'PRD 预审无问题，无需评论拉群，已直接放行。'}`;
    } else {
      passBanner.hidden = true;
    }

    $('prdKpiRow').hidden = passedNoIssues;
    $('prdCountUnreplied').textContent = String(sum.unreplied || 0);
    $('prdCountPmReplied').textContent = String(sum.pmReplied || 0);
    $('prdCountResolved').textContent = String(sum.resolved || 0);

    const list = $('prdThreadList');
    list.innerHTML = '';
    if (passedNoIssues && !comments.length) return;
    if (!comments.length) {
      const p = document.createElement('p');
      p.className = 'muted-meta empty-hint';
      p.textContent = prdUrl
        ? '暂无点对点评论记录。在 Antigravity 发起该需求 PRD 预审后，有问题会自动打评论并拉群，无问题则直接标记放行。'
        : '尚未同步到飞书 PRD 链接，点击顶栏「同步需求」自动拉取。';
      list.appendChild(p);
      return;
    }

    for (const c of comments.slice(0, 20)) {
      const isWhole = Boolean(c.isWhole);
      const card = document.createElement('div');
      card.className = `prd-thread${isWhole ? ' is-whole-info' : (c.state === 'pm_replied' ? ' is-pm-replied' : c.state === 'resolved' ? ' is-resolved' : '')}`;

      const head = document.createElement('div');
      head.className = 'prd-thread-head';
      const tags = document.createElement('div');
      tags.className = 'prd-thread-tags';
      const tagBadge = document.createElement('span');
      tagBadge.className = `prd-tag-badge${isWhole ? ' is-whole' : ''}`;
      tagBadge.textContent = c.tag || (isWhole ? '【全文评论】' : '【点对点评论】');
      const st = document.createElement('span');
      if (isWhole) {
        st.className = 'dag-status skipped';
        st.textContent = c.state === 'resolved' ? '全文评论 · 已解决' : '全文评论 · 仅展示';
      } else {
        st.className = `dag-status ${c.state === 'resolved' ? 'done' : c.state === 'pm_replied' ? 'waiting_human' : 'failed'}`;
        st.textContent = c.state === 'resolved' ? '已二次确认解决' : c.state === 'pm_replied' ? '产品已回复 · 待二次确认' : '待产品回复';
      }
      tags.append(tagBadge, st);
      head.append(tags);

      if (!isWhole && c.state === 'pm_replied') {
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'prd-confirm-btn';
        confirmBtn.textContent = '✓ 确认解决';
        confirmBtn.title = '在飞书原评论下回复确认并标记该条已二次确认解决';
        confirmBtn.addEventListener('click', () => resolvePrdCommentOne(item.id, c.commentId, confirmBtn));
        head.appendChild(confirmBtn);
      }
      card.appendChild(head);

      if (c.quote) {
        const q = document.createElement('blockquote');
        q.className = 'prd-thread-quote';
        q.textContent = `“${c.quote}”`;
        card.appendChild(q);
      }

      const body = document.createElement('div');
      body.className = 'prd-thread-body';
      body.textContent = c.content || '(无正文)';
      card.appendChild(body);

      if (c.latestReply?.text) {
        const pmBox = document.createElement('div');
        pmBox.className = 'prd-pm-reply';
        const lbl = document.createElement('span');
        lbl.className = 'prd-pm-reply-label';
        lbl.textContent = c.latestReply.userName ? `${c.latestReply.userName} 回复` : '最新回复';
        const txt = document.createElement('span');
        txt.textContent = c.latestReply.text;
        pmBox.append(lbl, txt);
        card.appendChild(pmBox);
      }
      list.appendChild(card);
    }
  }

  function renderQingzhouCard(item) {
    const tasks = item.deliveryContext?.tasks || [];
    const syncedAt = item.deliveryContext?.syncedAt
      ? new Date(item.deliveryContext.syncedAt).toLocaleString('zh-CN', { hour12: false })
      : null;
    $('qzSyncMeta').textContent = syncedAt
      ? `已同步 ${tasks.length} 个前后端服务任务 · 更新于 ${syncedAt}`
      : '尚未同步轻舟任务（AI 推进「需求同步」或「建分支」后自动回填）';

    const list = $('qzTaskList');
    list.innerHTML = '';
    if (!tasks.length) {
      const p = document.createElement('p');
      p.className = 'muted-meta empty-hint';
      p.textContent = '暂无轻舟代码任务记录。';
      list.appendChild(p);
      return;
    }
    for (const t of tasks) {
      const row = document.createElement('div');
      row.className = 'qz-task-row';
      const side = String(t.ownerSide || 'BACKEND').toUpperCase();
      const badge = document.createElement('span');
      badge.className = `qz-side-badge${side !== 'BACKEND' ? ' is-fe' : ''}`;
      badge.textContent = side;

      const main = document.createElement('div');
      main.className = 'qz-task-main';
      const name = document.createElement('div');
      name.className = 'qz-task-name mono';
      name.textContent = t.application || t.repo || `任务#${t.taskId}`;
      const activeIters = (t.iterationBranches || []).filter((ib) => !ib.isArchived);
      const iterSummary = activeIters.map((ib) => `${ib.iterationCode || ib.iterationBranchName || ib.iterationBranchId}${ib.currentEnvironment ? `(${ib.currentEnvironment})` : ''}`).join('、');
      const meta = document.createElement('div');
      meta.className = 'qz-task-meta mono';
      meta.title = `${t.branchName || '未建分支'} ${iterSummary ? `→ ${iterSummary}` : ''}`;
      meta.textContent = `${t.branchName || '尚未建需求分支'}${iterSummary ? ` · 迭代: ${iterSummary}` : ''}`;
      main.append(name, meta);

      const envPill = document.createElement('span');
      const curEnv = activeIters[activeIters.length - 1]?.currentEnvironment || t.environment || (t.branchName ? '分支已就绪' : '待建分支');
      envPill.className = `qz-env-pill${curEnv === 'test' ? ' is-done' : ''}`;
      envPill.textContent = curEnv;

      row.append(badge, main, envPill);
      if (!t.branchName && (t.application || t.repo)) {
        const mkBrBtn = document.createElement('button');
        mkBrBtn.type = 'button';
        mkBrBtn.className = 'node-skip-btn is-compact';
        mkBrBtn.textContent = 'MCP 建分支';
        mkBrBtn.title = `调用轻舟 MCP 为 ${t.application || t.repo} 创建需求分支并绑定规划迭代 I${item.version || ''}`;
        mkBrBtn.addEventListener('click', () => triggerWebQingzhouBranch(item, {
          service: t.application || t.repo,
          ownerSide: side,
          iterationDate: item.version || '',
          autoAddTask: false,
        }, mkBrBtn));
        row.appendChild(mkBrBtn);
      }
      list.appendChild(row);
    }
  }

  async function triggerWebQingzhouBranch(item, payload, btn = null) {
    if (!item?.id || !payload?.service) return;
    if (btn) { btn.disabled = true; btn.dataset.prevText = btn.textContent; btn.textContent = '建分支中…'; }
    try {
      const res = await api(`/api/v2/requirements/${encodeURIComponent(item.id)}/qingzhou/branch`, {
        method: 'POST',
        body: payload,
      });
      await refreshSnapshot(true);
      const corr = res.dateCorrectedFrom ? `（已自动将 ${res.dateCorrectedFrom} 纠偏为 ${res.expectedReleaseDate}）` : '';
      showToast(`轻舟 MCP 已就绪：${res.service} → ${res.branchName || '分支已绑定'}${corr}`);
    } catch (err) {
      showToast(`轻舟 MCP 建分支失败：${err.message}`);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = btn.dataset.prevText || 'MCP 建分支'; }
    }
  }

  async function loadReleaseSummary() {
    const version = state.selectedIteration || 'all';
    $('releaseStageTitle').textContent = version === 'all' ? '全部迭代发版总览' : `SOM-${version} 发版总览`;
    const table = $('releaseItemsTable');
    table.innerHTML = '';
    const loading = document.createElement('p');
    loading.className = 'muted-meta empty-hint';
    loading.textContent = '加载发版总览…';
    table.appendChild(loading);
    try {
      state.releaseSummary = await api(`/api/v2/release/summary?version=${encodeURIComponent(version)}`);
      renderReleaseStage();
    } catch (err) {
      table.innerHTML = '';
      const errEl = document.createElement('p');
      errEl.className = 'muted-meta empty-hint';
      errEl.textContent = err.message;
      table.appendChild(errEl);
    }
  }

  function renderReleaseStage() {
    const data = state.releaseSummary;
    const version = state.selectedIteration || 'all';
    $('releaseStageTitle').textContent = version === 'all' ? '全部迭代发版总览' : `SOM-${version} 发版总览`;
    if (!data) return;

    const rows = data.items || [];
    const conflicts = data.ddlConflicts || [];
    const sqlPending = rows.filter((r) => (r.releaseMeta?.sqlCheck || 'pending') === 'pending').length;
    const cfgPending = rows.filter((r) => (r.releaseMeta?.configCheck || 'pending') === 'pending').length;

    const kpi = $('releaseKpiGrid');
    kpi.innerHTML = '';
    const cards = [
      { label: '迭代活跃需求', value: String(rows.length), cls: '' },
      { label: 'SQL / DMS 待确认', value: String(sqlPending), cls: sqlPending ? 'is-warn' : 'is-done' },
      { label: '轻舟配置待确认', value: String(cfgPending), cls: cfgPending ? 'is-warn' : 'is-done' },
      { label: 'DDL 同表冲突', value: String(conflicts.length), cls: conflicts.length ? 'is-fail' : 'is-done' },
    ];
    for (const c of cards) {
      const d = document.createElement('div');
      d.className = 'kpi-card';
      const l = document.createElement('div'); l.className = 'kpi-label'; l.textContent = c.label;
      const v = document.createElement('div'); v.className = `kpi-value ${c.cls}`; v.textContent = c.value;
      d.append(l, v);
      kpi.appendChild(d);
    }

    const doc = data.releaseDoc;
    const docLink = $('releaseDocLink');
    if (doc?.url) {
      docLink.href = doc.url;
      docLink.hidden = false;
      $('releaseDocMeta').textContent = `${doc.title || '飞书发版文档'} · 更新于 ${doc.updatedAt ? new Date(doc.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '未知'}`;
    } else {
      docLink.hidden = true;
      $('releaseDocMeta').textContent = '尚未生成本迭代飞书发版文档，点击右上角「智能识别并同步发版文档」自动生成。';
    }

    const mon = data.releaseMonitor;
    const monBtn = $('releaseMonitorToggleBtn');
    const monRules = Array.isArray(mon?.rules) ? mon.rules : [];
    if (mon && (monRules.length || mon.configured || mon.ruleId)) {
      const enabled = monRules.length ? monRules.some((r) => r.enabled) : Boolean(mon.enabled);
      monBtn.hidden = false;
      monBtn.textContent = enabled ? '暂停监控' : '启用监控';
      const stageText = monRules.length
        ? monRules.map((r) => `${r.kindLabel || r.stage || r.ruleId}:${r.enabled ? '开' : '停'}`).join(' · ')
        : (enabled ? '运行中' : '已暂停');
      $('releaseMonitorMeta').textContent = `状态：${enabled ? '已开启' : '未开启'}（${stageText}）`;
    } else {
      monBtn.hidden = true;
      $('releaseMonitorMeta').textContent = '本迭代尚未初始化 som-radar 三阶段发布监控（可先执行智能识别或前往经典 /panel 初始化）。';
    }

    const conflictBlock = $('releaseConflictBlock');
    const conflictList = $('releaseConflictList');
    conflictList.innerHTML = '';
    conflictBlock.hidden = conflicts.length === 0;
    for (const c of conflicts) {
      const div = document.createElement('div');
      div.className = 'rel-pair';
      const h = document.createElement('div');
      h.className = 'rel-pair-head mono';
      h.textContent = typeof c === 'string' ? c : `同表冲突：${c.table || c.key || '未知表'}`;
      div.appendChild(h);
      if (typeof c !== 'string' && (c.summary || c.advice)) {
        const a = document.createElement('div');
        a.className = 'rel-pair-advice';
        a.textContent = c.summary || c.advice;
        div.appendChild(a);
      }
      conflictList.appendChild(div);
    }

    $('releaseItemsCount').textContent = `${rows.length} 项`;
    const table = $('releaseItemsTable');
    table.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'release-row is-head';
    head.innerHTML = '<span>需求</span><span>SQL</span><span>轻舟配置</span><span>发布顺序</span><span>回滚</span>';
    table.appendChild(head);
    if (!rows.length) {
      const p = document.createElement('p');
      p.className = 'muted-meta empty-table-hint';
      p.textContent = '当前筛选迭代下暂无需求。';
      table.appendChild(p);
      return;
    }
    for (const r of rows) {
      const meta = r.releaseMeta || {};
      const row = document.createElement('div');
      row.className = 'release-row';
      const t = document.createElement('span');
      t.className = 'release-row-title';
      t.title = r.title;
      t.textContent = `#${r.id} ${r.title}`;
      t.addEventListener('click', () => {
        state.selectedId = r.id;
        setViewMode('workspace');
        selectRequirement(r.id);
      });
      const mkCheck = (val, note) => {
        const key = CHECK_TEXT[val] ? val : 'pending';
        const s = document.createElement('span');
        s.className = `dag-status ${CHECK_CLASS[key]}`;
        s.title = note || '';
        s.textContent = CHECK_TEXT[key];
        return s;
      };
      row.append(
        t,
        mkCheck(meta.sqlCheck, meta.sqlNote),
        mkCheck(meta.configCheck, meta.configNote),
        mkCheck(meta.orderCheck, meta.orderNote),
        mkCheck(meta.rollbackCheck, meta.rollbackNote),
      );
      table.appendChild(row);
    }
  }

  function openTestEnvDialog() {
    const snap = state.snapshot;
    const lane = snap?.qingzhouLane || {};
    const tok = snap?.testToken || {};
    $('laneInput').value = lane.input || '';
    $('laneDialogMeta').textContent = lane.enabled
      ? `当前已开启：${lane.iteration || `自定义(${lane.serviceCount}项)`} · 仅作用于 *.ali-test / *.ali-dev`
      : '当前未开启泳道（测试环境默认直通）。填入迭代号如 i20270111 自动覆盖全套前后端服务。';
    $('tokenInput').value = '';
    $('tokenDialogMeta').textContent = tok.configured
      ? `当前已配置（尾号 ${tok.last4}，${tok.isToday ? '今日有效' : '建议重新粘贴今日 Token'}，0600 本地保存）。`
      : '尚未配置测试环境 Token（0600 本地保存，供 curl / 自动冒烟读取）。';

    const quick = $('laneQuickPills');
    quick.innerHTML = '';
    const seen = new Set();
    for (const iter of (snap?.iterations || []).slice(0, 5)) {
      const ver = typeof iter === 'string' ? iter : (iter.version || iter.id);
      if (!ver || seen.has(ver)) continue;
      seen.add(ver);
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'quick-pill';
      pill.textContent = `i${ver}`;
      pill.addEventListener('click', () => { $('laneInput').value = `i${ver}`; });
      quick.appendChild(pill);
    }
    if (!$('testEnvDialog').open) $('testEnvDialog').showModal();
  }

  function renderSessions(item) {
    const sec = $('sessionsSection');
    const list = $('sessionList');
    list.innerHTML = '';
    if (!item.sessions.length) {
      if (sec) sec.hidden = true;
      $('logPanel').hidden = true;
      return;
    }
    if (sec) sec.hidden = false;
    for (const s of item.sessions) {
      const row = document.createElement('div');
      row.className = 'session-row';
      const roleEl = document.createElement('span'); roleEl.className = 'session-row-role'; roleEl.textContent = ROLE_TEXT[s.role] || s.role;
      const sumEl = document.createElement('span'); sumEl.className = 'session-row-summary'; sumEl.textContent = s.summary || s.nodeKey || '';
      const stEl = document.createElement('span'); stEl.className = `dag-status ${s.status}`; stEl.textContent = STATUS_TEXT[s.status] || s.status;
      const viewBtn = document.createElement('button'); viewBtn.type = 'button'; viewBtn.className = 'text-btn'; viewBtn.textContent = '日志';
      viewBtn.addEventListener('click', () => openSessionLog(s));
      row.append(roleEl, sumEl, stEl, viewBtn);
      list.appendChild(row);
    }
  }

  async function openPromptPreview(item, node) {
    $('promptDialogTitle').textContent = `完整全栈指令 · ${node.name}`;
    $('promptPreviewBody').textContent = '正在生成完整全栈执行指令…';
    $('promptDialog').showModal();
    try {
      const data = await api(`/api/v2/requirements/${item.id}/prompt?nodeKey=${encodeURIComponent(node.key)}`);
      $('promptPreviewBody').textContent = data.prompt || '';
    } catch (err) {
      $('promptPreviewBody').textContent = `节点：${node.key}（${node.skill}）\n需求：#${item.id} ${item.title}（${item.version}）\n错误：${err.message}`;
    }
  }

  async function openSessionLog(session) {
    state.activeLogSessionId = session.sessionId;
    $('logPanel').hidden = false;
    $('logTitle').textContent = `${ROLE_TEXT[session.role] || session.role} · ${session.sessionId}`;
    $('stopSessionBtn').hidden = !['running', 'queued'].includes(session.status);
    try {
      const data = await api(`/api/v2/sessions/${session.sessionId}/log`);
      $('logBody').textContent = data.log || '(暂无日志输出)';
    } catch (err) { $('logBody').textContent = err.message; }
  }

  async function openBatchSessionLog(item, session) {
    state.activeLogSessionId = session.sessionId;
    $('batchLogPanel').hidden = false;
    $('batchLogTitle').textContent = `#${item.id} ${item.title} · ${session.sessionId}`;
    $('stopBatchSessionBtn').hidden = !['running', 'queued'].includes(session.status);
    try {
      const data = await api(`/api/v2/sessions/${session.sessionId}/log`);
      $('batchLogBody').textContent = data.log || '(等待流式输出…)';
      $('batchLogBody').scrollTop = $('batchLogBody').scrollHeight;
    } catch (err) { $('batchLogBody').textContent = err.message; }
  }

  function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatDocMtime(ms) {
    if (!ms) return '';
    try {
      const d = new Date(ms);
      const pad = (x) => String(x).padStart(2, '0');
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch { return ''; }
  }

  function badgeTextForLocalDoc(doc) {
    if (doc.kind === 'markdown') return 'MD';
    if (doc.kind === 'image') return 'IMG';
    if (doc.ext === '.xml') return 'XML';
    if (doc.ext === '.mmd') return 'MMD';
    if (doc.ext === '.json') return 'JSON';
    if (doc.ext === '.xlsx') return 'XLSX';
    if (doc.ext === '.pdf') return 'PDF';
    return (doc.ext || '.file').replace(/^\./, '').toUpperCase().slice(0, 4) || 'DOC';
  }

  function renderDocViewerContent() {
    const { doc, rawMode } = state.docViewerState;
    const body = $('docViewerBody');
    const modeBtn = $('docViewerModeBtn');
    const copyBtn = $('docViewerCopyBtn');
    const dlLink = $('docViewerDownloadLink');
    body.innerHTML = '';
    if (!doc) return;

    $('docViewerBadge').textContent = badgeTextForLocalDoc(doc);
    $('docViewerBadge').className = `doc-kind-badge is-${doc.kind || 'text'}`;
    $('docViewerTitle').textContent = doc.title || doc.name;
    const metaParts = [doc.relPath || doc.name, formatFileSize(doc.size)];
    const t = formatDocMtime(doc.mtimeMs);
    if (t) metaParts.push(`更新 ${t}`);
    if (doc.truncated) metaParts.push('已截断显示前 512KB');
    $('docViewerMeta').textContent = metaParts.join(' · ');

    if (doc.downloadUrl) {
      dlLink.href = doc.downloadUrl;
      dlLink.hidden = false;
    } else {
      dlLink.hidden = true;
    }

    if (doc.kind === 'image' && doc.rawUrl) {
      modeBtn.hidden = true;
      copyBtn.hidden = true;
      const fig = document.createElement('div');
      fig.className = 'doc-viewer-image-wrap';
      const img = document.createElement('img');
      img.src = doc.rawUrl;
      img.alt = doc.title || doc.name;
      img.className = 'doc-viewer-image';
      const openOrig = document.createElement('a');
      openOrig.href = doc.rawUrl;
      openOrig.target = '_blank';
      openOrig.rel = 'noopener noreferrer';
      openOrig.className = 'text-link';
      openOrig.textContent = '在新标签打开原图 ↗';
      fig.append(img, openOrig);
      body.appendChild(fig);
      return;
    }

    if (doc.kind === 'binary') {
      modeBtn.hidden = true;
      copyBtn.hidden = true;
      const box = document.createElement('div');
      box.className = 'doc-viewer-binary';
      const p1 = document.createElement('p');
      p1.textContent = `当前文件为二进制附件（${doc.name}，${formatFileSize(doc.size)}），不支持纯文本渲染。`;
      const p2 = document.createElement('p');
      p2.className = 'muted-meta mono';
      p2.textContent = doc.path || '';
      box.append(p1, p2);
      if (doc.downloadUrl) {
        const a = document.createElement('a');
        a.href = doc.downloadUrl;
        a.className = 'btn-primary';
        a.textContent = '下载本地文件';
        box.appendChild(a);
      }
      body.appendChild(box);
      return;
    }

    const isMd = doc.kind === 'markdown';
    modeBtn.hidden = !isMd;
    modeBtn.textContent = rawMode ? '切换排版阅读' : '切换原文';
    copyBtn.hidden = false;

    if (isMd && !rawMode) {
      const mdWrap = document.createElement('article');
      mdWrap.className = 'md-body doc-viewer-md';
      mdWrap.appendChild(renderMarkdownSafe(doc.content || '（文件为空）'));
      body.appendChild(mdWrap);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'doc-viewer-raw mono';
      pre.textContent = doc.content || '（文件为空）';
      body.appendChild(pre);
    }
  }

  async function openLocalDocViewer(reqId, docMeta) {
    const dlg = $('docViewerDialog');
    if (!dlg) return;
    $('docViewerBadge').textContent = badgeTextForLocalDoc(docMeta);
    $('docViewerTitle').textContent = docMeta.title || docMeta.name;
    $('docViewerMeta').textContent = `${docMeta.relPath || docMeta.name} · 读取全文中…`;
    $('docViewerModeBtn').hidden = true;
    $('docViewerCopyBtn').hidden = true;
    $('docViewerDownloadLink').hidden = true;
    $('docViewerBody').innerHTML = '<p class="muted-meta">正在加载完整文档内容…</p>';
    state.docViewerState = { reqId, doc: docMeta, rawMode: false };
    if (!dlg.open) dlg.showModal();
    try {
      const full = await api(`/api/v2/requirements/${reqId}/artifact-file?key=${encodeURIComponent(docMeta.key)}`);
      state.docViewerState = { reqId, doc: full, rawMode: false };
      renderDocViewerContent();
    } catch (err) {
      $('docViewerBody').innerHTML = `<p class="muted-meta">读取失败：${err.message}</p>`;
    }
  }

  function renderDocsCenter(reqId, data) {
    const feishuDocs = Array.isArray(data.feishuDocs) ? data.feishuDocs : [];
    const localDocs = Array.isArray(data.localDocs) ? data.localDocs : [];

    const summaryEl = $('docsCenterSummary');
    if (summaryEl) summaryEl.textContent = `飞书 ${feishuDocs.length} 篇 · 本地 ${localDocs.length} 份`;
    const fCountEl = $('feishuDocsCount');
    if (fCountEl) fCountEl.textContent = `${feishuDocs.length} 篇`;
    const lCountEl = $('localDocsCount');
    if (lCountEl) lCountEl.textContent = `${localDocs.length} 份`;

    // 1. 飞书文档（点击直接新标签跳转）
    const fGrid = $('feishuDocsGrid');
    if (fGrid) {
      fGrid.innerHTML = '';
      if (!feishuDocs.length) {
        const p = document.createElement('p');
        p.className = 'muted-meta is-flush';
        p.textContent = '暂未识别到飞书文档链接。';
        fGrid.appendChild(p);
      } else {
        for (const doc of feishuDocs) {
          const a = document.createElement('a');
          a.className = `doc-card is-feishu is-cat-${doc.category || 'other'}`;
          a.href = doc.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.title = `${doc.label}\n${doc.url}`;

          const top = document.createElement('div');
          top.className = 'doc-card-top';
          const badge = document.createElement('span');
          badge.className = `doc-cat-pill is-${doc.category || 'other'}`;
          badge.textContent = doc.badge || '飞书';
          const arrow = document.createElement('span');
          arrow.className = 'doc-card-arrow';
          arrow.textContent = '↗';
          top.append(badge, arrow);

          const title = document.createElement('div');
          title.className = 'doc-card-title';
          title.textContent = doc.label;

          const sub = document.createElement('div');
          sub.className = 'doc-card-sub';
          sub.textContent = doc.source ? `来源：${doc.source}` : doc.token || '';

          a.append(top, title, sub);
          fGrid.appendChild(a);
        }
      }
    }

    // 2. 本地生成文档（核心 + 仓库设计 + 画板预览图直接展示；其余过程文件折叠收拢，全部可点开全文）
    const lGrid = $('localDocsGrid');
    const extraFold = $('localDocsExtraFold');
    const extraGrid = $('localDocsExtraGrid');
    const extraSummary = $('localDocsExtraSummary');

    const primaryLocal = localDocs.filter((d) => d.group === 'core' || d.group === 'worktree' || (d.group === 'feishu_assets' && d.kind === 'image'));
    const extraLocal = localDocs.filter((d) => !primaryLocal.includes(d));

    const makeLocalCard = (doc) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `doc-card is-local is-group-${doc.group || 'core'}`;
      btn.title = `${doc.title}\n${doc.path || doc.relPath}\n点击查看全文`;
      btn.addEventListener('click', () => openLocalDocViewer(reqId, doc));

      const top = document.createElement('div');
      top.className = 'doc-card-top';
      const leftMeta = document.createElement('div');
      leftMeta.className = 'doc-card-badges';
      const kindBadge = document.createElement('span');
      kindBadge.className = `doc-kind-badge is-${doc.kind || 'text'}`;
      kindBadge.textContent = badgeTextForLocalDoc(doc);
      leftMeta.appendChild(kindBadge);
      if (doc.group === 'worktree' && doc.repo) {
        const repoBadge = document.createElement('span');
        repoBadge.className = 'doc-group-tag is-repo mono';
        repoBadge.textContent = doc.repo;
        leftMeta.appendChild(repoBadge);
      } else if (doc.groupLabel) {
        const gBadge = document.createElement('span');
        gBadge.className = 'doc-group-tag';
        gBadge.textContent = doc.groupLabel;
        leftMeta.appendChild(gBadge);
      }
      const sizeEl = document.createElement('span');
      sizeEl.className = 'doc-card-size num';
      sizeEl.textContent = formatFileSize(doc.size);
      top.append(leftMeta, sizeEl);

      const title = document.createElement('div');
      title.className = 'doc-card-title';
      title.textContent = doc.title || doc.name;

      const sub = document.createElement('div');
      sub.className = 'doc-card-sub mono';
      const t = formatDocMtime(doc.mtimeMs);
      sub.textContent = t ? `${doc.relPath} · ${t}` : doc.relPath;

      btn.append(top, title, sub);
      return btn;
    };

    if (lGrid) {
      lGrid.innerHTML = '';
      if (!primaryLocal.length && !extraLocal.length) {
        const p = document.createElement('p');
        p.className = 'muted-meta is-flush';
        p.textContent = '尚未生成本地文档（01-clarify / 02-design / 03-test-cases / 04-code-review / 仓库设计文档）。执行预审或设计后将自动沉淀在此。';
        lGrid.appendChild(p);
      } else if (!primaryLocal.length) {
        const p = document.createElement('p');
        p.className = 'muted-meta is-flush';
        p.textContent = '当前需求尚未生成核心交付文档，可展开下方查看迭代/过程文档。';
        lGrid.appendChild(p);
      } else {
        for (const doc of primaryLocal) lGrid.appendChild(makeLocalCard(doc));
      }
    }

    if (extraFold && extraGrid && extraSummary) {
      extraGrid.innerHTML = '';
      if (extraLocal.length) {
        extraFold.hidden = false;
        extraSummary.textContent = `展开其余 ${extraLocal.length} 份过程文件、Mermaid 源码与迭代共享文档`;
        for (const doc of extraLocal) extraGrid.appendChild(makeLocalCard(doc));
      } else {
        extraFold.hidden = true;
      }
    }
  }

  async function loadArtifacts(reqId) {
    const box = $('artifactsContent');
    box.innerHTML = '<p class="muted-meta">读取关联文档与本地契约…</p>';
    const summaryEl = $('docsCenterSummary');
    if (summaryEl) summaryEl.textContent = '读取中…';
    try {
      const data = await api(`/api/v2/requirements/${reqId}/artifacts`);
      if (state.selectedId && state.selectedId !== reqId) return;

      renderDocsCenter(reqId, data);

      box.innerHTML = '';
      const feishuDocs = Array.isArray(data.feishuDocs) ? data.feishuDocs : [];
      const localDocs = Array.isArray(data.localDocs) ? data.localDocs : [];

      if (feishuDocs.length) {
        const fSec = document.createElement('div');
        fSec.className = 'inspector-docs-block';
        const fTitle = document.createElement('div');
        fTitle.className = 'inspector-docs-title';
        fTitle.textContent = `飞书文档 (${feishuDocs.length})`;
        fSec.appendChild(fTitle);
        for (const doc of feishuDocs) {
          const a = document.createElement('a');
          a.className = 'inspector-doc-link';
          a.href = doc.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          const badge = document.createElement('span');
          badge.className = `doc-cat-pill is-${doc.category || 'other'}`;
          badge.textContent = doc.badge || '飞书';
          const lbl = document.createElement('span');
          lbl.className = 'inspector-doc-label';
          lbl.textContent = doc.label;
          const ar = document.createElement('span');
          ar.className = 'muted-meta';
          ar.textContent = '↗';
          a.append(badge, lbl, ar);
          fSec.appendChild(a);
        }
        box.appendChild(fSec);
      }

      if (!data.files.length && !localDocs.length) {
        const empty = document.createElement('p');
        empty.className = 'muted-meta';
        empty.textContent = '尚未生成本地契约文件（01-clarify / 02-design / 03-test-cases）。执行预审或设计后将自动沉淀在此。';
        box.appendChild(empty);
        return;
      }

      const previewByKey = new Map((data.files || []).map((f) => [f.key, f.preview]));
      const lTitle = document.createElement('div');
      lTitle.className = 'inspector-docs-title';
      lTitle.textContent = `本地文档 (${localDocs.length}) · 点击展开或全屏阅读`;
      box.appendChild(lTitle);

      localDocs.forEach((doc, idx) => {
        const hasQuickPreview = previewByKey.has(doc.key) && doc.kind === 'markdown';
        if (hasQuickPreview) {
          const det = document.createElement('details');
          det.className = 'artifact-fold';
          if (idx === 0) det.open = true;
          const sum = document.createElement('summary');
          const nameEl = document.createElement('span');
          nameEl.className = 'mono artifact-sum-name';
          nameEl.textContent = doc.group === 'worktree' ? `${doc.repo}/${doc.name}` : doc.name;
          const ops = document.createElement('span');
          ops.className = 'artifact-sum-ops';
          const sizeEl = document.createElement('span');
          sizeEl.className = 'muted-meta num is-flush';
          sizeEl.textContent = formatFileSize(doc.size);
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'text-btn artifact-open-btn';
          openBtn.textContent = '全屏看';
          openBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openLocalDocViewer(reqId, doc);
          });
          ops.append(sizeEl, openBtn);
          sum.append(nameEl, ops);
          const body = document.createElement('div');
          body.className = 'md-body';
          body.appendChild(renderMarkdownSafe(previewByKey.get(doc.key) || ''));
          det.append(sum, body);
          box.appendChild(det);
        } else {
          const rowBtn = document.createElement('button');
          rowBtn.type = 'button';
          rowBtn.className = 'inspector-doc-btn';
          rowBtn.addEventListener('click', () => openLocalDocViewer(reqId, doc));
          const b = document.createElement('span');
          b.className = `doc-kind-badge is-${doc.kind || 'text'}`;
          b.textContent = badgeTextForLocalDoc(doc);
          const lbl = document.createElement('span');
          lbl.className = 'inspector-doc-label mono';
          lbl.textContent = doc.relPath || doc.name;
          const sz = document.createElement('span');
          sz.className = 'muted-meta num';
          sz.textContent = formatFileSize(doc.size);
          rowBtn.append(b, lbl, sz);
          box.appendChild(rowBtn);
        }
      });
    } catch (err) { box.innerHTML = `<p class="muted-meta">${err.message}</p>`; }
  }

  async function runIterBaseScan() {
    const out = $('iterBaseResult');
    out.innerHTML = '<p class="muted-meta">扫描上一迭代未合入分支…</p>';
    try {
      const repos = $('iterBaseRepos').value.trim() || 'som,som-mall,xlb_som_web';
      const data = await api(`/api/v2/tools/iter-base?repos=${encodeURIComponent(repos)}`);
      out.dataset.loaded = '1';
      out.innerHTML = '';
      for (const r of data.repos || []) {
        const det = document.createElement('details');
        det.className = 'iterbase-repo';
        if (r.unreleasedIterations.length) det.open = true;
        const sum = document.createElement('summary');
        sum.className = 'mono';
        sum.textContent = `${r.repo} · ${r.unreleasedIterations.length} 个未合入`;
        det.appendChild(sum);
        for (const u of r.unreleasedIterations) {
          const br = document.createElement('div');
          br.className = 'iterbase-branch mono';
          br.textContent = `${u.branch} (+${u.commitsAhead} · ${u.fileCount} 文件)`;
          det.appendChild(br);
        }
        out.appendChild(det);
      }
    } catch (err) { out.innerHTML = `<p class="muted-meta">${err.message}</p>`; }
  }

  async function runPathReport() {
    const out = $('pathReportResult');
    out.innerHTML = '<p class="muted-meta">解析迭代新增与变更 Path…</p>';
    try {
      const repos = $('pathReportRepos').value.trim() || 'som,som-mall';
      const item = currentItem();
      const data = await api(`/api/v2/reports/path-usage?repos=${encodeURIComponent(repos)}&version=${encodeURIComponent(item?.version || '')}`);
      out.dataset.loaded = '1';
      out.innerHTML = '';
      const bar = document.createElement('div');
      bar.className = 'path-summary-bar';
      const sum = document.createElement('span'); sum.className = 'num'; sum.textContent = `新增 ${data.addedCount} · 变更 ${data.changedCount}`;
      const copySql = document.createElement('button'); copySql.type = 'button'; copySql.className = 'text-btn'; copySql.textContent = '复制 LogsQL';
      copySql.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(data.logsQl?.prod || ''); showToast('已复制 LogsQL'); } catch { showToast('复制失败'); }
      });
      bar.append(sum, copySql);
      out.appendChild(bar);
      for (const row of [...(data.addedPaths || []), ...(data.changedPaths || [])].slice(0, 30)) {
        const div = document.createElement('div'); div.className = 'path-item';
        const url = document.createElement('div'); url.className = 'path-item-url mono'; url.textContent = `[${row.status}] ${row.path}`;
        const meta = document.createElement('div'); meta.className = 'path-item-meta'; meta.textContent = `${row.repo} · ${row.module} · ${row.description}`;
        div.append(url, meta);
        out.appendChild(div);
      }
    } catch (err) { out.innerHTML = `<p class="muted-meta">${err.message}</p>`; }
  }

  function resolveActiveNightVersion() {
    if (state.selectedIteration && state.selectedIteration !== 'all') return state.selectedIteration;
    const iters = state.snapshot?.iterations || [];
    const first = iters[0];
    return typeof first === 'string' ? first : (first?.version || first?.id || '');
  }

  function renderNightL1Card() {
    const pill = $('nightHeartbeatPill');
    const metaEl = $('nightStatusMeta');
    const metricsEl = $('nightMetricsRow');
    const startBtn = $('nightStartBtn');
    const stopBtn = $('nightStopBtn');
    const repMeta = $('nightReportMeta');
    const repBody = $('nightReportBody');
    if (!pill || !metaEl) return;

    const st = state.nightStatus;
    const rep = state.nightReport;
    const ver = st?.version || resolveActiveNightVersion();
    const circuitTripped = Boolean(st?.circuit?.tripped);
    const running = Boolean(st?.running);

    if (circuitTripped) {
      pill.className = 'night-pill is-circuit';
      pill.textContent = '已熔断';
    } else if (running) {
      pill.className = 'night-pill is-running';
      pill.textContent = `值守中 · PID ${st.watcherPid || ''}`;
    } else if (st?.exists && st?.finishedAt) {
      pill.className = 'night-pill is-done';
      pill.textContent = `已结束 (${st.finishReason || 'completed'})`;
    } else {
      pill.className = 'night-pill is-idle';
      pill.textContent = ver ? `空闲 · SOM-${ver}` : '空闲';
    }

    if (startBtn) startBtn.disabled = running || !ver;
    if (stopBtn) stopBtn.hidden = !running;

    if (st?.exists) {
      const c = st.counts || {};
      const parts = [
        `版本 SOM-${st.version}`,
        `阶段 ${st.stage}`,
        st.elapsedMin != null ? `已跑 ${st.elapsedMin}m${st.budgetMinutes ? `/${st.budgetMinutes}m` : ''}` : null,
        st.deadline ? `截止 ${st.deadline}` : null,
        circuitTripped ? `熔断原因：${st.circuit?.reason || '连续失败/预算耗尽'}` : null,
      ].filter(Boolean);
      metaEl.textContent = parts.join(' · ');
      if (metricsEl) {
        metricsEl.hidden = false;
        metricsEl.innerHTML = '';
        const pills = [
          { k: '总需求', v: c.total || 0, cls: '' },
          { k: '已完成', v: c.done || 0, cls: 'is-done' },
          { k: '运行中', v: c.running || 0, cls: 'is-running' },
          { k: '待排期', v: c.pending || 0, cls: '' },
          { k: '失败/中断', v: (c.failed || 0) + (c.interrupted || 0), cls: ((c.failed || 0) + (c.interrupted || 0)) > 0 ? 'is-fail' : '' },
        ];
        for (const p of pills) {
          const d = document.createElement('span');
          d.className = `night-metric-pill num ${p.cls}`.trim();
          d.textContent = `${p.k} ${p.v}`;
          metricsEl.appendChild(d);
        }
      }
    } else {
      metaEl.textContent = ver
        ? `迭代 SOM-${ver} 尚未启动夜间 L1：仅允许 prd_review / design 只读阶段，自动挂 readonly 门禁与双熔断保护。`
        : '仅允许 prd_review / design 只读阶段，自动挂 readonly 门禁、心跳探活与熔断保护。';
      if (metricsEl) metricsEl.hidden = true;
    }

    if (repMeta && repBody) {
      if (rep?.exists && rep.content) {
        const dt = rep.updatedAt ? new Date(rep.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '';
        repMeta.textContent = `${rep.fileName}${dt ? ` · ${dt}` : ''}`;
        repBody.innerHTML = '';
        repBody.appendChild(renderMarkdownSafe(rep.content));
      } else {
        repMeta.textContent = ver ? `SOM-${ver} 暂无晨报` : '暂无晨报';
      }
    }
  }

  async function loadNightShiftData(generateReport = false) {
    const ver = resolveActiveNightVersion();
    if (!ver) { renderNightL1Card(); return; }
    try {
      const [status, report] = await Promise.all([
        api(`/api/v2/batch/night/status?version=${encodeURIComponent(ver)}`),
        api(`/api/v2/night-report?version=${encodeURIComponent(ver)}${generateReport ? '&generate=1' : ''}`),
      ]);
      state.nightStatus = status;
      state.nightReport = report;
      renderNightL1Card();
    } catch { /* non-fatal */ }
  }

  async function runPlaybookDoctorCheck(force = false) {
    const sel = $('playbookDoctorSelect');
    const sumEl = $('playbookDoctorSummary');
    const listEl = $('playbookDoctorList');
    if (!sel || !listEl) return;
    const pb = sel.value || 'review';
    if (sumEl) sumEl.textContent = `正在探测剧本 ${pb} 的前置依赖与精确权限…`;
    try {
      const res = await api(`/api/v2/env/doctor-for?playbook=${encodeURIComponent(pb)}${force ? '&force=1' : ''}`);
      if (sumEl) {
        sumEl.textContent = res.ok
          ? `${res.label}：全部必备项就绪（${res.passedChecks}/${res.totalChecks} 通过${res.cached ? ' · 5分钟缓存' : ''}）。`
          : `${res.label}：缺少 ${res.requiredFailed} 项必备前置条件，请先修复再开跑。`;
      }
      listEl.innerHTML = '';
      for (const c of res.checks || []) {
        const row = document.createElement('div');
        row.className = 'playbook-check-row';
        const left = document.createElement('div');
        left.className = 'playbook-check-main';
        const badge = document.createElement('span');
        badge.className = `dag-status ${c.ok ? 'done' : (c.required ? 'failed' : 'waiting_human')}`;
        badge.textContent = c.ok ? '通过' : (c.required ? '缺失' : '建议');
        const name = document.createElement('strong');
        name.textContent = c.name;
        const det = document.createElement('span');
        det.className = 'muted-meta';
        det.textContent = c.detail;
        left.append(badge, name, det);
        row.appendChild(left);
        if (!c.ok && c.fixCmd) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'text-btn';
          btn.textContent = '复制修复命令';
          btn.addEventListener('click', async () => {
            try { await navigator.clipboard.writeText(c.fixCmd); showToast(`已复制：${c.fixCmd}`); } catch { showToast(c.fixCmd); }
          });
          row.appendChild(btn);
        }
        listEl.appendChild(row);
      }
    } catch (err) {
      if (sumEl) sumEl.textContent = `探针检查失败：${err.message}`;
    }
  }

  async function runEnvCheck(showInDialog = false) {
    if (showInDialog) { $('envSummary').textContent = '正在检测本机工具与 MCP…'; $('envList').innerHTML = ''; }
    try {
      const data = await api('/api/v2/env/check');
      const dot = $('envStatusDot');
      dot.className = `rail-dot${data.missingRequired > 0 ? ' is-error' : data.missingOptional > 0 ? ' is-warn' : ''}`;
      $('openEnvBtn').title = data.allReady ? '本机环境全部 13 项就绪' : `缺失 ${data.missingRequired} 项必备 / ${data.missingOptional} 项可选`;
      if (!showInDialog) return;

      $('envSummary').textContent = data.allReady
        ? `全部 ${data.items.length} 项 CLI、MCP、门禁与 Skills 均已就绪。`
        : `缺失 ${data.missingRequired} 项必备、${data.missingOptional} 项可选（${data.autoFixableCount} 项支持一键安装）。`;
      $('installAllEnvBtn').hidden = data.autoFixableCount === 0;

      const list = $('envList');
      list.innerHTML = '';
      for (const item of data.items) {
        const row = document.createElement('div'); row.className = 'env-row';
        const c1 = document.createElement('span'); c1.className = 'env-cat'; c1.textContent = item.category;
        const c2 = document.createElement('span'); c2.className = 'env-name'; c2.textContent = item.name;
        const c3 = document.createElement('span'); c3.className = 'env-detail'; c3.title = item.detail; c3.textContent = item.detail;
        const c4 = document.createElement('span');
        if (item.ok) { c4.className = 'dag-status done'; c4.textContent = '已就绪'; }
        else if (item.installAction) {
          const b = document.createElement('button'); b.type = 'button'; b.className = 'btn-subtle'; b.textContent = '一键安装';
          b.addEventListener('click', async () => {
            b.disabled = true; b.textContent = '安装中…';
            try { const r = await api('/api/v2/env/install', { method: 'POST', body: { action: item.installAction } }); showToast(r.message || '安装完成'); await runEnvCheck(true); }
            catch (err) { showToast(err.message); b.disabled = false; b.textContent = '重试'; }
          });
          c4.appendChild(b);
        } else {
          const b = document.createElement('button'); b.type = 'button'; b.className = 'text-btn'; b.textContent = '复制命令';
          b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(item.installHint || ''); showToast(`已复制：${item.installHint}`); } catch { showToast(item.installHint); } });
          c4.appendChild(b);
        }
        row.append(c1, c2, c3, c4);
        list.appendChild(row);
      }
    } catch (err) { if (showInDialog) $('envSummary').textContent = err.message; }
  }

  async function selectRequirement(id) {
    state.selectedId = id;
    if (state.viewMode === 'release') {
      state.viewMode = 'workspace';
      syncRailButtons();
    }
    state.activeLogSessionId = null;
    $('logPanel').hidden = true;
    const item = currentItem();
    if (item) { state.activeStage = inferFocusStage(item); preselectStageNodes(item, state.activeStage); }
    renderList();
    renderDetail();
    if (id) {
      loadArtifacts(id);
      loadWorkTelemetry(id);
    }
  }

  async function updateDagStatus(id, nodeKey, status, customEvidence = null) {
    const evidence = customEvidence || (status === 'skipped' ? '研发手动跳过此步' : `工作台标记 ${status}`);
    await api(`/api/v2/requirements/${id}/dag`, { method: 'POST', body: { nodeKey, status, evidence } });
    await refreshSnapshot(true);
    showToast(`已更新为：${STATUS_TEXT[status]}`);
  }

  async function refreshSnapshot(preserveSelection = true) {
    state.snapshot = await api('/api/v2/snapshot');
    if (!preserveSelection || !currentItem()) {
      state.selectedId = filteredItems()[0]?.id || null;
      const first = currentItem();
      if (first) { state.activeStage = inferFocusStage(first); preselectStageNodes(first, state.activeStage); }
    }
    renderTopbar();
    renderList();
    renderDetail();
    if (state.selectedId) {
      loadArtifacts(state.selectedId);
      loadWorkTelemetry(state.selectedId);
    }
  }

  function bindEvents() {
    $('toggleInspectorBtn').addEventListener('click', () => {
      state.inspectorOpen = !state.inspectorOpen;
      $('workspace').classList.toggle('inspector-collapsed', !state.inspectorOpen);
      $('toggleInspectorBtn').setAttribute('aria-expanded', String(state.inspectorOpen));
    });

    $('railWorkspaceBtn').addEventListener('click', () => setViewMode('workspace'));
    $('railReleaseBtn').addEventListener('click', () => setViewMode(state.viewMode === 'release' ? 'workspace' : 'release'));
    $('railPathBtn').addEventListener('click', () => activateInspectorTab('tab-pathreport'));

    const wireDialog = (dlg, openBtn, closeBtn) => {
      if (openBtn) openBtn.addEventListener('click', () => dlg.showModal());
      closeBtn.addEventListener('click', () => dlg.close());
      dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    };
    wireDialog($('toolboxDialog'), $('openToolboxBtn'), $('closeToolboxBtn'));
    wireDialog($('promptDialog'), null, $('closePromptBtn'));
    wireDialog($('envDialog'), null, $('closeEnvBtn'));
    wireDialog($('testEnvDialog'), null, $('closeTestEnvBtn'));
    wireDialog($('docViewerDialog'), null, $('closeDocViewerBtn'));

    $('refreshDocsBtn')?.addEventListener('click', () => {
      if (state.selectedId) {
        loadArtifacts(state.selectedId);
        showToast('已刷新关联文档与本地产出');
      }
    });

    $('docViewerModeBtn')?.addEventListener('click', () => {
      state.docViewerState.rawMode = !state.docViewerState.rawMode;
      renderDocViewerContent();
    });

    $('docViewerCopyBtn')?.addEventListener('click', async () => {
      const content = state.docViewerState.doc?.content || '';
      if (!content) return;
      const ok = await copyTextSafe(content);
      showToast(ok ? '已复制完整文档内容' : '复制失败');
    });

    $('docViewerCopyPathBtn')?.addEventListener('click', async () => {
      const p = state.docViewerState.doc?.path || '';
      if (!p) return;
      const ok = await copyTextSafe(p);
      showToast(ok ? `已复制本地路径：${p}` : '复制失败');
    });

    $('lanePillBtn').addEventListener('click', openTestEnvDialog);
    $('tokenPillBtn').addEventListener('click', openTestEnvDialog);

    $('laneApplyBtn').addEventListener('click', async () => {
      const input = $('laneInput').value.trim();
      if (!input) { showToast('请输入迭代号如 i20270111'); return; }
      const btn = $('laneApplyBtn'); btn.disabled = true; btn.textContent = '开启中…';
      try {
        const res = await api('/api/v2/qingzhou-lane', { method: 'POST', body: { input, enabled: true } });
        await refreshSnapshot(true);
        openTestEnvDialog();
        showToast(res.message || '已开启轻舟测试泳道');
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; btn.textContent = '开启'; }
    });

    $('laneDisableBtn').addEventListener('click', async () => {
      const btn = $('laneDisableBtn'); btn.disabled = true;
      try {
        const res = await api('/api/v2/qingzhou-lane', { method: 'POST', body: { enabled: false } });
        await refreshSnapshot(true);
        openTestEnvDialog();
        showToast(res.message || '已关闭轻舟测试泳道');
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; }
    });

    $('tokenSaveBtn').addEventListener('click', async () => {
      const token = $('tokenInput').value.trim();
      if (!token) { showToast('请先粘贴测试环境 Token'); return; }
      const btn = $('tokenSaveBtn'); btn.disabled = true;
      try {
        const res = await api('/api/v2/test-token', { method: 'POST', body: { token } });
        await refreshSnapshot(true);
        openTestEnvDialog();
        showToast(res.message || '已保存测试 Token');
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; }
    });

    $('tokenClearBtn').addEventListener('click', async () => {
      const btn = $('tokenClearBtn'); btn.disabled = true;
      try {
        const res = await api('/api/v2/test-token', { method: 'POST', body: { token: '' } });
        await refreshSnapshot(true);
        openTestEnvDialog();
        showToast(res.message || '已清空测试 Token');
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; }
    });

    $('openEnvBtn').addEventListener('click', () => { $('envDialog').showModal(); runEnvCheck(true); runPlaybookDoctorCheck(false); });
    $('recheckEnvBtn').addEventListener('click', () => { runEnvCheck(true); runPlaybookDoctorCheck(true); });
    $('playbookDoctorSelect')?.addEventListener('change', () => runPlaybookDoctorCheck(false));
    $('playbookDoctorRecheckBtn')?.addEventListener('click', () => runPlaybookDoctorCheck(true));

    $('nightStartBtn')?.addEventListener('click', async () => {
      const ver = resolveActiveNightVersion();
      if (!ver) { showToast('请先选择迭代版本'); return; }
      const stage = $('nightStageSelect')?.value || 'prd_review';
      const budgetMinutes = Number($('nightBudgetInput')?.value || 180);
      const ids = [...state.batchSelectedIds];
      const btn = $('nightStartBtn');
      btn.disabled = true;
      btn.textContent = '启动中…';
      try {
        const res = await api('/api/v2/batch/night', {
          method: 'POST',
          body: { version: ver, stage, budgetMinutes, requirementIds: ids },
        });
        state.nightStatus = res.status;
        renderNightL1Card();
        showToast(`已启动 SOM-${ver} 夜间 L1（${stage}，PID ${res.pid}）`);
      } catch (err) {
        showToast(`启动失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = '启动夜间 L1';
        loadNightShiftData(false);
      }
    });

    $('nightStopBtn')?.addEventListener('click', async () => {
      const ver = resolveActiveNightVersion();
      if (!ver) return;
      const btn = $('nightStopBtn');
      btn.disabled = true;
      try {
        await api('/api/v2/batch/night/stop', { method: 'POST', body: { version: ver } });
        showToast(`已停止 SOM-${ver} 夜间 L1 并生成晨报`);
        await loadNightShiftData(false);
      } catch (err) {
        showToast(`停止失败：${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });

    $('nightRefreshBtn')?.addEventListener('click', () => loadNightShiftData(false));
    $('nightReportGenBtn')?.addEventListener('click', async () => {
      await loadNightShiftData(true);
      if ($('nightReportFold')) $('nightReportFold').open = true;
      showToast('已刷新夜间晨报');
    });
    $('installAllEnvBtn').addEventListener('click', async () => {
      const btn = $('installAllEnvBtn'); btn.disabled = true; btn.textContent = '补齐中…';
      try { const res = await api('/api/v2/env/install', { method: 'POST', body: { action: 'all' } }); showToast(`已补齐 ${res.count} 项`); await runEnvCheck(true); }
      catch (err) { showToast(err.message); }
      finally { btn.disabled = false; btn.textContent = '一键补齐'; }
    });

    $('copyPromptBtn').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('promptPreviewBody').textContent); showToast('已复制指令'); } catch { showToast('复制失败'); } });
    $('copyLogBtn').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('logBody').textContent); showToast('已复制日志'); } catch { showToast('复制失败'); } });
    $('copyBatchLogBtn')?.addEventListener('click', async () => { try { await navigator.clipboard.writeText($('batchLogBody').textContent); showToast('已复制日志'); } catch { showToast('复制失败'); } });
    $('closeBatchLogBtn')?.addEventListener('click', () => { $('batchLogPanel').hidden = true; });
    $('stopBatchSessionBtn')?.addEventListener('click', async () => {
      if (!state.activeLogSessionId) return;
      await api(`/api/v2/sessions/${state.activeLogSessionId}/stop`, { method: 'POST', body: {} });
      await refreshSnapshot(true);
      $('stopBatchSessionBtn').hidden = true;
      showToast('已中止后台任务');
    });

    document.addEventListener('keydown', (e) => {
      if (e.target.matches('input, textarea, select')) return;
      if (e.key === '/') { e.preventDefault(); $('searchInput').focus(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const list = filteredItems();
        if (!list.length) return;
        const idx = list.findIndex((x) => x.id === state.selectedId);
        const nextIdx = e.key === 'ArrowDown' ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1);
        if (nextIdx !== idx && list[nextIdx]) { e.preventDefault(); selectRequirement(list[nextIdx].id); }
      }
    });

    $('batchModeBtn').addEventListener('click', () => {
      setViewMode(state.viewMode === 'batch' ? 'workspace' : 'batch');
    });

    $('batchSelectAllBtn').addEventListener('click', () => {
      for (const it of filteredItems()) state.batchSelectedIds.add(it.id);
      renderList();
      if (state.batchSelectedIds.size >= 2) runBatchRelationAnalysis();
    });

    $('batchAnalyzeRelBtn').addEventListener('click', runBatchRelationAnalysis);

    $('batchExecutorSwitch')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-executor]');
      if (!btn) return;
      state.batchExecutor = btn.dataset.executor;
      try { localStorage.setItem('wb-v2-batch-executor', state.batchExecutor); } catch { /* ignore */ }
      renderBatchStage();
      const labelMap = { qoder_desktop: 'Qoder 桌面端会话', qoder_cli: 'qodercli 后台并发', copy_prompt: '仅复制提示词（手动粘贴到 Qoder）' };
      showToast(`已切换为：${labelMap[state.batchExecutor] || state.batchExecutor}`);
    });

    const copyTextSafe = async (text) => {
      if (!text) return false;
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.className = 'sr-copy-area';
          document.body.appendChild(ta);
          ta.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(ta);
          return ok;
        } catch { return false; }
      }
    };

    const renderBatchPromptsPanel = (promptItems = []) => {
      state.lastBatchPrompts = promptItems;
      const panel = $('batchPromptsPanel');
      const list = $('batchPromptsList');
      if (!panel || !list) return;
      list.innerHTML = '';
      if (!promptItems.length) {
        panel.hidden = true;
        return;
      }
      panel.hidden = false;
      for (const p of promptItems) {
        const card = document.createElement('div');
        card.className = 'batch-prompt-card';

        const head = document.createElement('div');
        head.className = 'batch-prompt-head';
        const titleWrap = document.createElement('div');
        titleWrap.className = 'batch-prompt-title-wrap';
        const titleEl = document.createElement('span');
        titleEl.className = 'batch-prompt-title';
        titleEl.textContent = `#${p.id} ${p.title}`;
        const stepBadge = document.createElement('span');
        stepBadge.className = 'meta-pill is-accent';
        stepBadge.textContent = (p.nodeNames || []).join(' + ') || '当前步骤';
        titleWrap.append(titleEl, stepBadge);

        const actions = document.createElement('div');
        actions.className = 'batch-prompt-actions';

        const copyBindBtn = document.createElement('button');
        copyBindBtn.type = 'button';
        copyBindBtn.className = 'btn-subtle batch-copy-one-btn';
        copyBindBtn.textContent = '复制绑定口令';
        copyBindBtn.title = '粘贴发进任意 Qoder 会话，3 秒自动按会话 UUID 锁定绑定到作战台';
        copyBindBtn.addEventListener('click', async () => {
          const bindPhrase = `绑定工作台 #${p.id}（无需回复，已将本 Qoder 会话绑定到「${p.title}」）`;
          const ok = await copyTextSafe(bindPhrase);
          showToast(ok ? `已复制 #${p.id} 绑定口令：粘贴发到任意 Qoder 会话，3 秒自动锁定绑定` : '复制失败');
        });

        const copyTitleBtn = document.createElement('button');
        copyTitleBtn.type = 'button';
        copyTitleBtn.className = 'btn-subtle batch-copy-one-btn';
        copyTitleBtn.textContent = '复制标题';
        copyTitleBtn.title = '复制带需求号的标准标题，方便手动重命名 Qoder 会话';
        copyTitleBtn.addEventListener('click', async () => {
          const stdTitle = `${p.title}（#${p.id}）`;
          const ok = await copyTextSafe(stdTitle);
          showToast(ok ? `已复制标题：${stdTitle}` : '复制失败');
        });

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn-subtle batch-copy-one-btn';
        copyBtn.textContent = '复制提示词';
        copyBtn.addEventListener('click', async () => {
          const ok = await copyTextSafe(p.prompt);
          showToast(ok ? `已复制 #${p.id} 提示词，可直接粘贴至 Qoder` : '复制失败，请手动选中下方提示词');
        });

        actions.append(copyBindBtn, copyTitleBtn, copyBtn);
        head.append(titleWrap, actions);

        const pre = document.createElement('pre');
        pre.className = 'mono batch-prompt-body';
        pre.textContent = p.prompt;

        card.append(head, pre);
        list.appendChild(card);
      }
    };

    $('copyAllBatchPromptsBtn')?.addEventListener('click', async () => {
      const combined = (state.lastBatchPrompts || []).map((p) => p.prompt).join('\n\n====================\n\n');
      const ok = await copyTextSafe(combined);
      showToast(ok ? `已复制全部 ${state.lastBatchPrompts.length} 条提示词` : '复制失败');
    });

    $('closeBatchPromptsBtn')?.addEventListener('click', () => {
      if ($('batchPromptsPanel')) $('batchPromptsPanel').hidden = true;
    });

    const renderBatchResultBanner = (res) => {
      const box = $('batchResultBanner');
      if (!box) return;
      const dispatched = res?.dispatched || [];
      const skipped = res?.skipped || [];
      if (!dispatched.length && !skipped.length) { box.hidden = true; return; }
      box.hidden = false;
      box.innerHTML = '';
      const hasFail = skipped.some((s) => /失败|权限|未找到|Error/i.test(s.reason || ''));
      box.className = `batch-result-banner${hasFail ? ' is-error' : skipped.length ? ' is-warn' : ' is-ok'}`;
      for (const d of dispatched) {
        const line = document.createElement('div');
        line.className = 'batch-res-line is-ok';
        const viaLabel = d.via === 'copy_prompt' ? '已生成并复制提示词' : '已发送';
        line.textContent = `✓ #${d.id} ${d.title} → ${viaLabel}「${(d.nodeNames || []).join(' + ')}」`;
        box.appendChild(line);
      }
      for (const s of skipped) {
        const line = document.createElement('div');
        line.className = `batch-res-line${/失败|权限|未找到|Error/i.test(s.reason || '') ? ' is-error' : ' is-warn'}`;
        line.textContent = `${/失败|权限|未找到|Error/i.test(s.reason || '') ? '✗' : '⏸'} #${s.id} ${s.title}：${s.reason}`;
        box.appendChild(line);
      }
    };

    const triggerBatchStart = async (btn) => {
      const ids = [...state.batchSelectedIds];
      if (!ids.length) { showToast('请先在左侧勾选需求'); return; }
      const executor = state.batchExecutor || 'qoder_desktop';
      btn.disabled = true;
      const prevText = btn.textContent;
      btn.textContent = executor === 'qoder_desktop' ? '发送至 Qoder 桌面端…' : executor === 'copy_prompt' ? '生成提示词…' : '启动中…';
      try {
        const res = await api('/api/v2/batch/dispatch', {
          method: 'POST',
          body: { requirementIds: ids, action: 'auto_continue', executor },
        });
        await refreshSnapshot(true);
        renderBatchResultBanner(res);
        const generatedPrompts = res.prompts || [];
        renderBatchPromptsPanel(generatedPrompts);

        let copiedOk = false;
        if (generatedPrompts.length) {
          const clipText = generatedPrompts.length === 1
            ? generatedPrompts[0].prompt
            : generatedPrompts.map((p) => p.prompt).join('\n\n====================\n\n');
          copiedOk = await copyTextSafe(clipText);
        }

        if (executor === 'copy_prompt') {
          showToast(generatedPrompts.length
            ? `已生成 ${generatedPrompts.length} 条提示词${copiedOk ? '并复制到剪贴板' : ''}，可直接粘贴至 Qoder`
            : (res.skipped?.[0]?.reason || '所选需求均无需继续'));
        } else if (res.count === 0 && res.skipped?.length) {
          showToast(`${res.skipped[0].reason}${copiedOk ? '（已自动复制提示词，可手动粘贴）' : ''}`);
        } else {
          const skipMsg = res.skipped?.length ? `（${res.skipped.length} 项暂停/失败，见上方明细）` : '';
          const modeText = executor === 'qoder_desktop' ? '已发送到 Qoder 桌面端' : '已启动 qodercli 后台并行';
          showToast(`${modeText} ${res.count} 个需求${copiedOk ? ' · 提示词已复制' : ''}${skipMsg}`);
        }
      } catch (err) {
        renderBatchResultBanner({ dispatched: [], skipped: [{ id: '-', title: '批量启动失败', reason: err.message }] });
        showToast(err.message);
      } finally { btn.disabled = false; btn.textContent = prevText; renderBatchStage(); }
    };

    $('batchStage').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-stage-batch]');
      if (!btn) return;
      await triggerBatchStart(btn);
    });

    $('batchClearBtn').addEventListener('click', () => { state.batchSelectedIds.clear(); renderList(); });

    $('batchBar').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-batch-action]');
      if (!btn || !state.batchSelectedIds.size) return;
      await triggerBatchStart(btn);
    });

    $('iterSelect').addEventListener('change', (e) => {
      state.selectedIteration = e.target.value;
      updateStatusFilterCounts();
      renderList();
      if (state.viewMode === 'batch') loadNightShiftData(false);
      if (state.viewMode === 'release') loadReleaseSummary();
    });
    $('concurrencySelect').addEventListener('change', async (e) => {
      await api('/api/v2/worker-pool/config', { method: 'POST', body: { maxConcurrency: Number(e.target.value) } });
      await refreshSnapshot(true);
      showToast(`并发上限已设为 ${e.target.value} 路`);
    });

    $('listFilter').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-filter]');
      if (!btn) return;
      state.filter = btn.dataset.filter;
      for (const b of $('listFilter').querySelectorAll('button')) b.setAttribute('aria-checked', String(b === btn));
      renderList();
    });

    $('searchInput').addEventListener('input', (e) => { state.search = e.target.value.trim(); renderList(); });

    $('syncBtn').addEventListener('click', async () => {
      const btn = $('syncBtn'); btn.disabled = true; btn.textContent = '同步中…';
      try {
        const res = await api('/api/v2/sync', { method: 'POST', body: {} });
        await refreshSnapshot(true);
        showToast(res.message || `已同步 ${res.count} 条需求 (${res.source || 'meegle'})`);
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; btn.textContent = '同步需求'; }
    });

    $('reqCopyBindBtn')?.addEventListener('click', async () => {
      const item = currentItem();
      if (!item) return;
      const bindPhrase = `绑定工作台 #${item.id}（无需回复，已将本 Qoder 会话绑定到「${item.title}」）`;
      const ok = await copyTextSafe(bindPhrase);
      showToast(ok ? `已复制 #${item.id} 绑定口令：粘贴发进任意 Qoder 会话，3 秒自动锁定绑定` : '复制失败');
    });

    $('reqCopyTitleBtn')?.addEventListener('click', async () => {
      const item = currentItem();
      if (!item) return;
      const stdTitle = `${item.title}（#${item.id}）`;
      const ok = await copyTextSafe(stdTitle);
      showToast(ok ? `已复制标准标题：${stdTitle}` : '复制失败');
    });

    $('reqSessionBtn')?.addEventListener('click', async () => {
      const item = currentItem();
      if (!item) return;
      const btn = $('reqSessionBtn');
      const prev = btn.textContent;
      btn.disabled = true;
      try {
        const res = await api(`/api/v2/requirements/${item.id}/open-session`, { method: 'POST', body: { client: 'qoder' } });
        if (res.prompt) {
          try { await navigator.clipboard.writeText(res.prompt); } catch { /* ignore */ }
        }
        showToast(res.hint || `已打开 ${res.clientName}`);
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; btn.textContent = prev; }
    });

    $('qzSyncMcpBtn')?.addEventListener('click', async () => {
      const item = currentItem();
      if (!item) return;
      const btn = $('qzSyncMcpBtn');
      btn.disabled = true;
      const prev = btn.textContent;
      btn.textContent = '同步中…';
      try {
        const res = await api(`/api/v2/requirements/${encodeURIComponent(item.id)}/qingzhou/sync`, { method: 'POST', body: {} });
        await refreshSnapshot(true);
        showToast(`已通过轻舟 MCP 同步 ${res.totalTasks || 0} 个任务与分支`);
      } catch (err) {
        showToast(`同步失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });

    $('qzCreateBranchBtn')?.addEventListener('click', async () => {
      const item = currentItem();
      if (!item) return;
      const defaultSvc = (item.deliveryContext?.tasks || [])[0]?.application
        || (item.repos || [])[0]
        || '';
      const service = window.prompt('请输入轻舟微服务名（如 som-mall / erp-mall / som-web）：', defaultSvc);
      if (!service || !service.trim()) return;
      const defaultSide = /web|admin|pc/i.test(service) ? 'PC' : (/app|rn|mini/i.test(service) ? 'APP' : 'BACKEND');
      const sideInput = window.prompt('所属端（BACKEND / PC / APP）：', defaultSide);
      if (sideInput === null) return;
      const ownerSide = (sideInput.trim() || defaultSide).toUpperCase();
      const iterInput = window.prompt(
        `绑定迭代版本（默认锚定规划版本号 ${item.version || ''}，防误建次日分支）：`,
        item.version || '',
      );
      if (iterInput === null) return;
      await triggerWebQingzhouBranch(item, {
        service: service.trim(),
        ownerSide,
        iterationDate: iterInput.trim() || item.version || '',
        autoAddTask: true,
        bindIteration: true,
      }, $('qzCreateBranchBtn'));
    });

    // 作战台为纯只读看板，需求详情区的 PRD 评论/拉群、轻舟分支发布与识端均由 AI/CLI 自动推进并实时回写。

    // 发版总览交互
    $('releaseRefreshBtn').addEventListener('click', loadReleaseSummary);
    $('releaseAnalyzeBtn').addEventListener('click', async () => {
      const btn = $('releaseAnalyzeBtn'); btn.disabled = true; btn.textContent = '智能识别中…';
      try {
        const version = state.selectedIteration || 'all';
        const res = await api('/api/v2/release/analyze', { method: 'POST', body: { version, generateDoc: true } });
        await loadReleaseSummary();
        showToast(res.releaseDocError ? `识别完成（文档提示：${res.releaseDocError}）` : '已完成迭代发版识别并同步飞书文档');
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; btn.textContent = '智能识别并同步发版文档'; }
    });

    $('releaseMonitorToggleBtn').addEventListener('click', async () => {
      const version = state.selectedIteration || 'all';
      const curEnabled = Boolean(state.releaseSummary?.releaseMonitor?.enabled);
      const btn = $('releaseMonitorToggleBtn'); btn.disabled = true;
      try {
        await api('/api/v2/release/monitor/toggle', { method: 'POST', body: { version, enabled: !curEnabled } });
        await loadReleaseSummary();
        showToast(curEnabled ? '已暂停发布监控' : '已开启发布监控');
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; }
    });

    $('stopSessionBtn').addEventListener('click', async () => {
      if (!state.activeLogSessionId) return;
      await api(`/api/v2/sessions/${state.activeLogSessionId}/stop`, { method: 'POST', body: {} });
      await refreshSnapshot(true);
      showToast('已中止任务');
    });

    $('runIterBaseBtn').addEventListener('click', runIterBaseScan);
    $('runPathReportBtn').addEventListener('click', runPathReport);

    const saveAuto = async () => {
      await api('/api/v2/automation/config', { method: 'POST', body: { nutPollEnabled: $('nutPollToggle').checked, dailyReportEnabled: $('dailyReportToggle').checked } });
      showToast('已保存定时自动化设置');
    };
    $('nutPollToggle').addEventListener('change', saveAuto);
    $('dailyReportToggle').addEventListener('change', saveAuto);

    $('teamSyncBtn').addEventListener('click', async () => {
      const item = currentItem(); if (!item) return;
      const out = $('toolOutput'); out.hidden = false;
      try { const res = await api('/api/v2/tools/team-sync', { method: 'POST', body: { id: item.id } }); out.textContent = JSON.stringify(res, null, 2); showToast('已同步至飞书总盘'); }
      catch (err) { out.textContent = err.message; showToast(err.message); }
    });

    $('copyImageBtn').addEventListener('click', async () => {
      const path = $('copyImagePath').value.trim(); if (!path) return;
      const out = $('toolOutput'); out.hidden = false;
      try { const res = await api('/api/v2/tools/copy-image', { method: 'POST', body: { path } }); out.textContent = JSON.stringify(res, null, 2); showToast(`已写入剪贴板 (${res.sourceCount} 张图)`); }
      catch (err) { out.textContent = err.message; showToast(err.message); }
    });
  }

  function connectSse() {
    const es = new EventSource('/api/v2/stream');
    es.addEventListener('snapshot_dirty', () => refreshSnapshot(true));
    es.addEventListener('session_update', () => refreshSnapshot(true));
    es.addEventListener('night_status', (e) => {
      try {
        state.nightStatus = JSON.parse(e.data);
        renderNightL1Card();
      } catch { /* ignore */ }
    });
    es.addEventListener('log_chunk', (e) => {
      const chunk = JSON.parse(e.data);
      if (chunk.sessionId === state.activeLogSessionId) {
        const body = $('logBody');
        if (body && !$('logPanel').hidden) { body.textContent += chunk.text; body.scrollTop = body.scrollHeight; }
        const bBody = $('batchLogBody');
        if (bBody && !$('batchLogPanel').hidden) { bBody.textContent += chunk.text; bBody.scrollTop = bBody.scrollHeight; }
      }
    });
  }

  initTheme();
  initTabs();
  bindEvents();
  refreshSnapshot(false).then(() => { connectSse(); runEnvCheck(false); }).catch((err) => showToast(err.message));
})();
