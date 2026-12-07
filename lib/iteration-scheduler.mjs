import { randomUUID } from 'node:crypto';
import { isInIteration, matchesIteration } from './iterations.mjs';
import { SCOPE } from './workflow.mjs';
import { getProfile } from './profile.mjs';
import {
  buildDraftOpenUrl,
  buildThreadOpenUrl,
  getClientMeta,
  isClientId,
  normalizeClientId,
} from './client-providers.mjs';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SETTING_PREFIX = 'iteration_schedule:';

function parseUtcDate(str) {
  if (typeof str !== 'string' || !DATE_RE.test(str.trim())) {
    throw new Error(`日期格式必须为 YYYY-MM-DD（收到：${str}）`);
  }
  const [y, m, d] = str.trim().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`无效日期：${str}`);
  }
  return dt;
}

function formatUtcDate(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseExcludedDates(raw, startDate, endDate) {
  if (raw == null) return [];
  const startYear = Number(String(startDate || '').slice(0, 4)) || new Date().getUTCFullYear();
  const endYear = Number(String(endDate || '').slice(0, 4)) || startYear;
  const startIso = typeof startDate === 'string' && DATE_RE.test(startDate.trim()) ? startDate.trim() : null;
  const endIso = typeof endDate === 'string' && DATE_RE.test(endDate.trim()) ? endDate.trim() : null;

  const normalizeTokenDate = (token) => {
    const clean = token.trim().replace(/\//g, '-');
    if (DATE_RE.test(clean)) return formatUtcDate(parseUtcDate(clean));
    const md = clean.match(/^(\d{1,2})-(\d{1,2})$/);
    if (md) {
      const m = String(Number(md[1])).padStart(2, '0');
      const d = String(Number(md[2])).padStart(2, '0');
      const c1 = `${startYear}-${m}-${d}`;
      const c2 = `${endYear}-${m}-${d}`;
      if (startIso && endIso && endYear !== startYear) {
        if (c1 >= startIso && c1 <= endIso) return formatUtcDate(parseUtcDate(c1));
        if (c2 >= startIso && c2 <= endIso) return formatUtcDate(parseUtcDate(c2));
      }
      return formatUtcDate(parseUtcDate(c1));
    }
    throw new Error(`无法识别排除日期「${token}」，请使用 YYYY-MM-DD、MM-DD 或区间如 12-08~12-10。`);
  };

  const tokens = Array.isArray(raw)
    ? raw.flatMap((v) => String(v || '').split(/[\s,，;；、]+/))
    : String(raw).split(/[\s,，;；、]+/);

  const out = new Set();
  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (!token) continue;
    const rangeParts = token.split(/~|\.\.|至|到/).map((s) => s.trim()).filter(Boolean);
    if (rangeParts.length === 2) {
      const from = parseUtcDate(normalizeTokenDate(rangeParts[0]));
      const to = parseUtcDate(normalizeTokenDate(rangeParts[1]));
      if (from > to) throw new Error(`排除日期区间开始不能晚于结束：「${token}」`);
      let count = 0;
      for (let cur = new Date(from); cur <= to; cur.setUTCDate(cur.getUTCDate() + 1)) {
        out.add(formatUtcDate(cur));
        count += 1;
        if (count > 90) throw new Error(`排除日期区间过长：「${token}」`);
      }
    } else if (rangeParts.length === 1) {
      out.add(normalizeTokenDate(rangeParts[0]));
    } else {
      throw new Error(`无法识别排除日期区间「${token}」`);
    }
  }
  return [...out].sort();
}

export function listWorkingDays(startDate, endDate, excludedDates = []) {
  const start = parseUtcDate(startDate);
  const end = parseUtcDate(endDate);
  if (start > end) throw new Error('开始日期不能晚于结束日期。');
  const excludedSet = new Set(parseExcludedDates(excludedDates, startDate, endDate));
  const allNonExcluded = [];
  const weekdays = [];
  for (let cur = new Date(start); cur <= end; cur.setUTCDate(cur.getUTCDate() + 1)) {
    const iso = formatUtcDate(cur);
    if (excludedSet.has(iso)) continue;
    allNonExcluded.push(iso);
    const day = cur.getUTCDay();
    if (day !== 0 && day !== 6) weekdays.push(iso);
  }
  if (weekdays.length > 0) return weekdays;
  if (allNonExcluded.length > 0) return allNonExcluded;
  throw new Error('排除休息日期后，该时间段内没有可排期的工作日，请调整起止或排除日期。');
}

// Hamilton (largest remainder) apportionment in 0.05-day units (exact 0.x / 0.xx 人天).
function allocateScheduleUnits(weights, totalUnits) {
  if (!weights.length) return [];
  const sumW = weights.reduce((a, b) => a + b, 0) || weights.length;
  const raw = weights.map((w) => (w / sumW) * totalUnits);
  const floors = raw.map((v) => Math.floor(v));
  let remainder = totalUnits - floors.reduce((a, b) => a + b, 0);
  const order = raw
    .map((v, idx) => ({ idx, frac: v - floors[idx] }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < remainder; i += 1) {
    floors[order[i % order.length].idx] += 1;
  }
  // Ensure every item with positive totalUnits gets at least 1 unit (0.05 人天) if possible
  if (totalUnits >= weights.length) {
    for (let i = 0; i < floors.length; i += 1) {
      if (floors[i] === 0) {
        const donorIdx = floors.indexOf(Math.max(...floors));
        if (floors[donorIdx] > 1) {
          floors[donorIdx] -= 1;
          floors[i] += 1;
        }
      }
    }
  }
  return floors;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function formatDaysLabel(days) {
  const clean = round2(days);
  return `${clean}人天`;
}

function expandIterationStories(version, items) {
  const scoped = (items || [])
    .filter(isInIteration)
    .filter((item) => matchesIteration(item, version))
    .filter((item) => !SCOPE.ownerId || !item.ownerId || item.ownerId === SCOPE.ownerId);

  const stories = [];
  const seenIds = new Set();

  for (const item of scoped) {
    const priority = item.priority || 'P1';
    const baseWeight = priority === 'P0' ? 1.3 : priority === 'P2' ? 0.85 : 1.0;
    const complexityBonus =
      ((item.repos?.length || 0) > 1 ? 0.2 : 0) +
      (item.releaseMeta?.analysis?.sqlNeeded ? 0.15 : 0);

    if (Array.isArray(item.members) && item.members.length > 0) {
      for (const m of item.members) {
        if (!m?.id || seenIds.has(m.id)) continue;
        seenIds.add(m.id);
        stories.push({
          id: m.id,
          title: m.title || `#${m.id}`,
          url: m.url || `https://project.feishu.cn/xlb/story/detail/${m.id}`,
          priority,
          groupId: item.id,
          groupTitle: item.title,
          weight: Math.max(0.7, baseWeight * 0.85),
          alreadyComplete: item.category === 'completed' || Boolean(item.manualCompletion),
        });
      }
    } else {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      stories.push({
        id: item.id,
        title: item.title,
        url: item.source?.url || `https://project.feishu.cn/xlb/story/detail/${item.id}`,
        priority,
        groupId: null,
        groupTitle: null,
        weight: baseWeight + complexityBonus,
        alreadyComplete: item.category === 'completed' || Boolean(item.manualCompletion),
      });
    }
  }

  // Sort P0 first, then P1, then P2
  const rank = (p) => (p === 'P0' ? 0 : p === 'P1' ? 1 : 2);
  stories.sort((a, b) => rank(a.priority) - rank(b.priority) || a.id.localeCompare(b.id));
  return stories;
}

export const DEFAULT_HOURS_PER_DAY = 8;
export const DEFAULT_ITERATION_HOURS = 90;
export const DEFAULT_ITERATION_DAYS = DEFAULT_ITERATION_HOURS / DEFAULT_HOURS_PER_DAY; // 11.25 人天

export function buildIterationSchedulePlan({
  version,
  items,
  startDate,
  endDate,
  excludedDates = [],
  totalDays = null,
  totalHours = null,
  hoursPerDay = DEFAULT_HOURS_PER_DAY,
  tailDays = 3,
} = {}) {
  if (!version || version === 'all') {
    throw new Error('请先在顶部选择一个具体的 SOM 迭代版本后再执行自动排期。');
  }
  const cleanHpd = Number(hoursPerDay) > 0 ? Number(hoursPerDay) : DEFAULT_HOURS_PER_DAY;
  let cleanDays;
  if (totalDays !== null && totalDays !== undefined && totalDays !== '') {
    cleanDays = Number(totalDays);
  } else if (totalHours !== null && totalHours !== undefined && totalHours !== '') {
    cleanDays = Number(totalHours) / cleanHpd;
  } else {
    cleanDays = DEFAULT_ITERATION_DAYS;
  }
  if (!Number.isFinite(cleanDays) || cleanDays <= 0 || cleanDays > 100) {
    throw new Error('目标总人天必须在 0.1 到 100 人天之间（默认 11.25 人天 = 90 小时）。');
  }
  const cleanTail = Math.max(1, Math.min(5, Math.round(Number(tailDays) || 3)));
  const normalizedExcluded = parseExcludedDates(excludedDates, startDate, endDate);
  const workingDays = listWorkingDays(startDate, endDate, normalizedExcluded);
  const stories = expandIterationStories(version, items);
  if (stories.length === 0) {
    throw new Error(`SOM-${version} 当前未读取到由${SCOPE.owner}负责的需求，请先同步飞书需求列表。`);
  }

  const N = workingDays.length;
  // Reserve the last 2-3 working days for integration & smoke testing
  const effectiveTail = N >= cleanTail + 1 ? cleanTail : (N >= 3 ? 2 : 1);
  const devDayCount = Math.max(1, N - effectiveTail);
  const devDays = workingDays.slice(0, devDayCount);
  const tailStartIdx = N - effectiveTail;

  // Integration occupies the earlier part of the tail window (last 3..2 days);
  // Smoke testing occupies the final 2 days ending on the last working day (endDate).
  const integrationStart = workingDays[tailStartIdx];
  const integrationEnd = workingDays[Math.max(tailStartIdx, N - 2)];
  const smokeStart = workingDays[Math.max(tailStartIdx, N - 2)];
  const smokeEnd = workingDays[N - 1];

  // Exact 0.05 人天 units (e.g. 11.25 人天 = 225 units -> clean 0.x / 0.xx decimals)
  const totalUnits = Math.max(stories.length, Math.round(cleanDays * 20));
  const storyUnits = allocateScheduleUnits(stories.map((s) => s.weight), totalUnits);

  // Compute cumulative dev weight for staggering design/dev dates across devDays
  const storyPlanRows = [];
  const totalDevUnitsAll = storyUnits.reduce((a, b) => a + b, 0) || 1;
  let cursorUnits = 0;

  for (let i = 0; i < stories.length; i += 1) {
    const story = stories[i];
    const units = storyUnits[i];
    const phaseWeights = [0.18, 0.57, 0.13, 0.12]; // 后端设计, 后端开发, 前后端接口联调, 冒烟测试
    const [designU, devU, integrationU, smokeU] = allocateScheduleUnits(phaseWeights, units);

    const spanStartRatio = cursorUnits / totalDevUnitsAll;
    cursorUnits += units;
    const spanEndRatio = cursorUnits / totalDevUnitsAll;

    const slotStartIdx = Math.min(devDays.length - 1, Math.floor(spanStartRatio * devDays.length));
    const slotEndIdx = Math.min(
      devDays.length - 1,
      Math.max(slotStartIdx, Math.ceil(spanEndRatio * devDays.length) - 1),
    );
    const designDaysCount = Math.max(1, Math.round((slotEndIdx - slotStartIdx + 1) * 0.28));
    const designEndIdx = Math.min(slotEndIdx, slotStartIdx + designDaysCount - 1);
    const devStartIdx = Math.min(slotEndIdx, designEndIdx);

    const makeNode = (key, name, multiOwner, start, end, u) => {
      const days = round2(u / 20);
      return {
        key,
        name,
        owner: SCOPE.owner,
        multiOwner,
        startDate: start,
        endDate: end,
        days,
        hours: round2(days * cleanHpd),
      };
    };

    const nodes = [
      makeNode('backendDesign', '后端设计', false, devDays[slotStartIdx], devDays[designEndIdx], designU),
      makeNode('backendDev', '后端开发', false, devDays[devStartIdx], devDays[slotEndIdx], devU),
      makeNode('integration', '前后端接口联调', true, integrationStart, integrationEnd, integrationU),
      makeNode('smokeTest', '冒烟测试', true, smokeStart, smokeEnd, smokeU),
    ];

    const storyDays = round2(units / 20);
    storyPlanRows.push({
      id: story.id,
      title: story.title,
      url: story.url,
      priority: story.priority,
      groupId: story.groupId,
      totalDays: storyDays,
      totalHours: round2(storyDays * cleanHpd),
      nodes,
    });
  }

  const allocatedDays = round2(storyPlanRows.reduce((acc, r) => acc + r.totalDays, 0));
  const allocatedHours = round2(allocatedDays * cleanHpd);
  const targetDays = round2(totalUnits / 20);
  const targetHours = round2(targetDays * cleanHpd);

  const mdLines = [
    `# SOM-${version} 自动排期表（负责人：${SCOPE.owner}，单位：人天）`,
    `- 排期周期：${startDate} ~ ${endDate}（共 ${workingDays.length} 个有效工作日，已自动跳过周末）`,
    ...(normalizedExcluded.length ? [`- 额外排除休息日：${normalizedExcluded.join('、')}`] : []),
    `- 主体研发期（后端设计 / 后端开发）：${devDays[0]} ~ ${devDays[devDays.length - 1]}`,
    `- 收尾联调与冒烟期（最后 ${effectiveTail} 个工作日）：前后端接口联调 ${integrationStart}~${integrationEnd} / 冒烟测试 ${smokeStart}~${smokeEnd}`,
    `- 估分总计：**${allocatedDays} 人天**（折合 ${allocatedHours} 小时，按 ${cleanHpd}h/人天，仅含${SCOPE.owner}负责节点）`,
    '',
    `| 需求 | 优先级 | 总估分 | 后端设计 | 后端开发 | 前后端接口联调(仅${SCOPE.owner}) | 冒烟测试(仅${SCOPE.owner}) |`,
    '|---|---|---|---|---|---|---|',
  ];
  for (const row of storyPlanRows) {
    const [n1, n2, n3, n4] = row.nodes;
    const fmt = (n) => `${n.startDate.slice(5)}~${n.endDate.slice(5)} (${n.days}天)`;
    mdLines.push(`| ${row.title} (#${row.id}) | ${row.priority} | ${formatDaysLabel(row.totalDays)} | ${fmt(n1)} | ${fmt(n2)} | ${fmt(n3)} | ${fmt(n4)} |`);
  }

  return {
    version,
    owner: SCOPE.owner,
    startDate,
    endDate,
    excludedDates: normalizedExcluded,
    workingDayCount: workingDays.length,
    hoursPerDay: cleanHpd,
    devWindow: { startDate: devDays[0], endDate: devDays[devDays.length - 1] },
    tailWindow: {
      days: effectiveTail,
      integrationStart,
      integrationEnd,
      smokeStart,
      smokeEnd,
    },
    targetDays,
    allocatedDays,
    targetHours,
    allocatedHours,
    storyCount: storyPlanRows.length,
    stories: storyPlanRows,
    markdown: mdLines.join('\n'),
  };
}

export function buildScheduleSessionPrompt(record, { isNewSession = false } = {}) {
  const plan = record.plan;
  const markerLine = record.draftMarker ? `工作台关联码：${record.draftMarker}\n` : '';
  const headerTag = isNewSession ? '[迭代工作台 · 自动排期会话]' : '[迭代工作台 · 执行自动排期]';
  const storyBullets = (plan?.stories || []).map((s, idx) => {
    const [d1, d2, d3, d4] = s.nodes;
    return `${idx + 1}. ${s.title}（#${s.id}，合计 ${s.totalDays} 人天 / ${s.totalHours}h）\n   链接：${s.url}\n   - 后端设计：总排期 ${d1.startDate} ~ ${d1.endDate}，总估分 ${d1.days} 人天\n   - 后端开发：总排期 ${d2.startDate} ~ ${d2.endDate}，总估分 ${d2.days} 人天\n   - 前后端接口联调（展开全部 -> 仅填「${SCOPE.owner}」行）：排期 ${d3.startDate} ~ ${d3.endDate}，估分 ${d3.days} 人天\n   - 冒烟测试（展开全部 -> 仅填「${SCOPE.owner}」行）：排期 ${d4.startDate} ~ ${d4.endDate}，估分 ${d4.days} 人天`;
  }).join('\n');

  const excludedLine = plan.excludedDates?.length
    ? `\n  5. **以下休息日严禁排期**：${plan.excludedDates.join('、')}（以及周末均已排除）。`
    : '';

  return `${headerTag} SOM-${record.version} 自动排期（负责人：${SCOPE.owner}）
${markerLine}- 本会话是 SOM-${record.version} 的**专属排期会话**（与单个需求开发会话隔离）。
- 唯一规则源：加载 \`iteration-delivery/references/19-iteration-schedule.md\`；所有飞书项目网页操作通过当前客户端可用的浏览器工具完成。
- 排期硬规则（对齐飞书项目实际「人天」字段）：
  1. 周期：${plan.startDate} ~ ${plan.endDate}，总估分严格合计 **${plan.allocatedDays} 人天**（折合 **${plan.allocatedHours} 小时**，按 ${plan.hoursPerDay || 8}h/人天）。
  2. **仅填写「${SCOPE.owner}」负责的节点**：\`后端设计\`、\`后端开发\`、\`前后端接口联调\`、\`冒烟测试\` 的 **「总估分 *（人天）」** 与 **「总排期 *」**。多人节点（\`前后端接口联调\` / \`冒烟测试\`）务必点「展开全部」，**只填「${SCOPE.owner}」自己的明细行，严禁修改其他同事的行**，也不改 \`前端开发\`、\`QA测试\`、\`发版\` 及 \`总实际工时 *\`！
  3. **前后端接口联调（${plan.tailWindow.integrationStart} ~ ${plan.tailWindow.integrationEnd}）与冒烟测试（${plan.tailWindow.smokeStart} ~ ${plan.tailWindow.smokeEnd}）固定排在结束日期最后 ${plan.tailWindow.days} 个工作日**。
  4. 全部节点保存后刷新页面核对回显无误，再运行 \`${getProfile().wbCliCommand} schedule-status ${record.version} --status done --note "${SCOPE.department}-${record.version} 全部${plan.storyCount}项需求${plan.allocatedDays}人天(${plan.allocatedHours}h)排期已写入飞书并核验"\` 回写工作台状态。${excludedLine}

## 排期明细（共 ${plan.storyCount} 项，总计 ${plan.allocatedDays} 人天 / ${plan.allocatedHours}h）
${storyBullets}`;
}

export function getIterationSchedule(store, version) {
  if (!version || version === 'all') return null;
  return store.getSetting(`${SETTING_PREFIX}${version}`, null);
}

export function listIterationSchedules(store) {
  const rows = store.db.prepare('SELECT key, value FROM settings WHERE key LIKE ? ORDER BY key DESC')
    .all(`${SETTING_PREFIX}%`);
  const result = {};
  for (const row of rows) {
    const version = row.key.slice(SETTING_PREFIX.length);
    try { result[version] = JSON.parse(row.value); } catch { /* ignore */ }
  }
  return result;
}

export function saveIterationSchedule(store, {
  version,
  startDate,
  endDate,
  excludedDates = [],
  totalDays = null,
  totalHours = null,
  tailDays = 3,
  at = new Date().toISOString(),
} = {}) {
  const items = store.list();
  const plan = buildIterationSchedulePlan({ version, items, startDate, endDate, excludedDates, totalDays, totalHours, tailDays });
  const existing = getIterationSchedule(store, version) || {};
  const excludedDatesInput = typeof excludedDates === 'string'
    ? excludedDates.trim()
    : plan.excludedDates.join(', ');
  const record = {
    version,
    startDate,
    endDate,
    excludedDates: plan.excludedDates,
    excludedDatesInput,
    totalDays: plan.targetDays,
    totalHours: plan.targetHours,
    tailDays: plan.tailWindow.days,
    threadId: existing.threadId || null,
    threadClient: existing.threadClient || null,
    threadTitle: existing.threadTitle || `SOM-${version} 自动排期`,
    draftMarker: existing.draftMarker || null,
    draftClient: existing.draftClient || null,
    draftAt: existing.draftAt || null,
    draftStatus: existing.threadId ? 'bound' : (existing.draftStatus || null),
    executionStatus: existing.executionStatus === 'done' ? 'planned' : (existing.executionStatus || 'planned'),
    executionNote: existing.executionStatus === 'done' ? '排期参数已更新，待重新同步到飞书。' : (existing.executionNote || null),
    lastExecutedAt: existing.lastExecutedAt || null,
    plan,
    updatedAt: at,
  };
  store.setSetting(`${SETTING_PREFIX}${version}`, record);
  store.event('iteration_schedule_saved', {
    version,
    startDate,
    endDate,
    totalHours: plan.allocatedHours,
    storyCount: plan.storyCount,
    at,
  });
  return record;
}

export function bindIterationScheduleThread(store, version, threadId, {
  client = null,
  title = null,
  at = new Date().toISOString(),
} = {}) {
  if (!version || version === 'all') throw new Error('请指定具体 SOM 迭代版本。');
  if (threadId !== null && (typeof threadId !== 'string' || !UUID_RE.test(threadId.trim()))) {
    throw new Error('排期会话 ID 必须是有效的 UUID。');
  }
  const existing = getIterationSchedule(store, version);
  if (!existing) throw new Error(`SOM-${version} 尚未创建排期配置，请先设置起止日期并生成排期。`);
  const normalizedClient = client && isClientId(client) ? client : (existing.threadClient || store.getClient());
  const next = {
    ...existing,
    threadId: threadId ? String(threadId).toLowerCase() : null,
    threadClient: threadId ? normalizedClient : null,
    threadTitle: title || existing.threadTitle || `SOM-${version} 自动排期`,
    draftMarker: threadId ? null : existing.draftMarker,
    draftStatus: threadId ? 'bound' : null,
    updatedAt: at,
  };
  store.setSetting(`${SETTING_PREFIX}${version}`, next);
  store.event(threadId ? 'iteration_schedule_bound' : 'iteration_schedule_unbound', {
    version,
    threadId: next.threadId,
    client: next.threadClient,
    at,
  });
  return next;
}

export function updateIterationScheduleStatus(store, version, {
  status = 'done',
  note = '',
  at = new Date().toISOString(),
} = {}) {
  const existing = getIterationSchedule(store, version);
  if (!existing) throw new Error(`未找到 SOM-${version} 的排期记录。`);
  if (!['planned', 'running', 'done'].includes(status)) {
    throw new Error('排期执行状态仅支持 planned / running / done。');
  }
  const next = {
    ...existing,
    executionStatus: status,
    executionNote: (typeof note === 'string' && note.trim()) ? note.trim().slice(0, 300) : existing.executionNote,
    lastExecutedAt: status === 'done' ? at : existing.lastExecutedAt,
    updatedAt: at,
  };
  store.setSetting(`${SETTING_PREFIX}${version}`, next);
  store.event('iteration_schedule_status', { version, status, note: next.executionNote, at });
  return next;
}

export function prepareIterationScheduleLaunch(store, version, {
  client = null,
  at = new Date().toISOString(),
} = {}) {
  const existing = getIterationSchedule(store, version);
  if (!existing || !existing.plan) {
    throw new Error(`SOM-${version} 尚未生成排期表，请先输入开始/结束日期生成 90 小时排期。`);
  }
  const targetClient = normalizeClientId(client || existing.threadClient || store.getClient());
  const clientMeta = getClientMeta(targetClient);

  if (existing.threadId) {
    const prompt = buildScheduleSessionPrompt(existing, { isNewSession: false });
    const next = {
      ...existing,
      executionStatus: 'running',
      executionNote: `已生成排期指令，待专属排期会话（${clientMeta.name}）在飞书执行。`,
      updatedAt: at,
    };
    store.setSetting(`${SETTING_PREFIX}${version}`, next);
    return {
      mode: 'existing',
      version,
      client: targetClient,
      threadId: existing.threadId,
      threadTitle: existing.threadTitle || `SOM-${version} 自动排期`,
      url: buildThreadOpenUrl(targetClient, existing.threadId),
      prompt,
      record: next,
    };
  }

  const marker = existing.draftMarker || `sched-${version}-${randomUUID().slice(0, 8)}`;
  const next = {
    ...existing,
    draftMarker: marker,
    draftClient: targetClient,
    draftAt: existing.draftAt || at,
    draftStatus: 'prepared',
    executionStatus: 'running',
    executionNote: `已准备专属排期会话指令（关联码 ${marker}），在 ${clientMeta.name} 发送后将自动绑定。`,
    updatedAt: at,
  };
  store.setSetting(`${SETTING_PREFIX}${version}`, next);
  const prompt = buildScheduleSessionPrompt(next, { isNewSession: true });
  return {
    mode: 'new_draft',
    version,
    client: targetClient,
    marker,
    threadId: null,
    threadTitle: next.threadTitle || `SOM-${version} 自动排期`,
    url: buildDraftOpenUrl(targetClient, prompt),
    prompt,
    record: next,
  };
}

export function reconcileIterationSchedules(store, draftReader, { at = new Date().toISOString() } = {}) {
  if (!draftReader || typeof draftReader.find !== 'function') return listIterationSchedules(store);
  const all = listIterationSchedules(store);
  const pending = Object.values(all).filter(
    (rec) => !rec.threadId && rec.draftMarker && ['prepared', 'waiting'].includes(rec.draftStatus || ''),
  );
  if (!pending.length) return all;

  const query = pending.map((rec) => ({
    requirementId: `schedule:${rec.version}`,
    marker: rec.draftMarker,
    at: rec.draftAt || rec.updatedAt || at,
    client: rec.draftClient || store.getClient(),
  }));
  let matches = {};
  try {
    matches = draftReader.find(query) || {};
  } catch {
    return all;
  }

  for (const rec of pending) {
    const found = matches[`schedule:${rec.version}`] || [];
    if (found.length === 1 && UUID_RE.test(found[0])) {
      all[rec.version] = bindIterationScheduleThread(store, rec.version, found[0], {
        client: rec.draftClient || store.getClient(),
        title: `SOM-${rec.version} 自动排期`,
        at,
      });
    } else if (found.length > 1 && rec.draftStatus !== 'conflict') {
      const conflictRec = { ...rec, draftStatus: 'conflict', updatedAt: at };
      store.setSetting(`${SETTING_PREFIX}${rec.version}`, conflictRec);
      all[rec.version] = conflictRec;
    }
  }
  return all;
}
