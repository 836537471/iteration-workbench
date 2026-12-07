import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isInIteration, matchesIteration } from './iterations.mjs';
import { getProfile } from './profile.mjs';
import { resolveLarkCliBin } from './release-doc.mjs';
import { normalizeReleaseMeta } from './release-ops.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_SOM_RADAR_URL = 'https://som-radar--som.ali-test.xlbsoft.com';
export const DEFAULT_PREFERRED_BOT_ID = 'som-diagnosis-bot';
export const DEFAULT_PROD_INTERVAL_MINUTES = 30;
export const DEFAULT_GRAY_INTERVAL_MINUTES = 15;

// Extra gray pod prefixes observed in prod-136 where gray deployment name drops a suffix
// (e.g. erp-distribute-som has gray pods named erp-distribute-gray-* as well as erp-distribute-som-gray-*).
const EXTRA_GRAY_PREFIXES = {
  'erp-distribute-som': ['erp-distribute'],
  'som-mall': ['som'],
};

const GENERIC_CLASS_NAMES = new Set([
  'ServerController',
  'ServerService',
  'ErpService',
  'BaseController',
  'BaseService',
  'CommonService',
]);

function isValidApiSignal(token) {
  const s = String(token || '').trim();
  if (!s || s.length < 8) return false;
  if (/xlbsoft\.com|feishu\.cn|\.dto\.|\.res\.|\.req\.|\.vo\.|\.entity\./i.test(s)) return false;
  return /^(?:hxl\.erp|som)\.[a-z0-9._-]+$/i.test(s);
}

function isValidTableSignal(token) {
  const s = String(token || '').trim();
  if (!s || s.length < 6 || s.endsWith('_')) return false;
  return /^[a-z][a-z0-9_]+$/i.test(s);
}

const NOISY_LOG_EXCLUSIONS = [
  'ServletOutputStream failed',
  'ClientAbortException',
  'Broken pipe',
];

function settingKey(version) {
  const clean = String(version || 'all').trim() || 'all';
  return `release_monitor:${clean}`;
}

export function resolveSomRadarBaseUrl({ baseUrl = null, env = process.env, profile = getProfile() } = {}) {
  const raw = baseUrl || env.SOM_RADAR_URL || profile.somRadarUrl || DEFAULT_SOM_RADAR_URL;
  return String(raw).trim().replace(/\/+$/, '');
}

export function somRadarLogMonitorUrl(baseUrl = resolveSomRadarBaseUrl()) {
  return `${String(baseUrl).replace(/\/+$/, '')}/#/log-monitor`;
}

export function normalizeServiceName(raw) {
  if (!raw) return null;
  let value = typeof raw === 'object'
    ? (raw.app || raw.service || raw.repo || raw.name || raw.path || '')
    : String(raw);
  value = basename(String(value).trim());
  if (!value || value === '待核对仓库') return null;
  // Normalize repo names with underscores (e.g. bi_adapter -> bi-adapter)
  return value.replace(/_/g, '-');
}

function escapeRegexLiteral(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeLogsQLString(text) {
  return String(text || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function sanitizeRuleSlug(version) {
  const raw = String(version || 'all').trim().toLowerCase();
  const slug = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'all';
  return slug.slice(0, 40);
}

function minutesToIsoDuration(minutes) {
  const n = Math.max(1, Math.min(10080, Math.round(Number(minutes) || 30)));
  if (n % 60 === 0 && n >= 60) return `PT${n / 60}H`;
  return `PT${n}M`;
}

function collectStepEvidenceText(item) {
  const steps = Array.isArray(item.steps)
    ? item.steps
    : Object.entries(item.steps || {}).map(([key, val]) => ({ key, ...(val || {}) }));
  return steps
    .map((s) => `${s.key}: ${s.evidence || ''} ${s.note || ''}`.trim())
    .filter(Boolean)
    .join('\n');
}

function resolveRepoDir(raw, workspaceRoot) {
  if (!raw || !workspaceRoot) return null;
  if (typeof raw === 'object') {
    for (const key of ['workdir', 'worktree', 'path']) {
      if (typeof raw[key] === 'string' && existsSync(raw[key])) return resolve(raw[key]);
    }
  }
  const str = typeof raw === 'string' ? raw.trim() : (raw.repo || raw.name || '');
  if (!str) return null;
  if (str.startsWith('/') && existsSync(str)) return resolve(str);
  const direct = join(workspaceRoot, basename(str));
  if (existsSync(direct)) return resolve(direct);
  const underscore = join(workspaceRoot, basename(str).replace(/-/g, '_'));
  if (existsSync(underscore)) return resolve(underscore);
  return null;
}

async function runGit(cwd, args, execImpl = execFileAsync) {
  const { stdout } = await execImpl('git', args, {
    cwd,
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return String(stdout || '');
}

async function resolveGitTargetsForItem(item, workspaceRoot, execImpl = execFileAsync) {
  const targets = [];
  const seen = new Set();
  const push = (repo, dir, ref, base = 'prod') => {
    if (!repo || !dir || !existsSync(dir)) return;
    const key = `${repo}::${dir}::${ref || 'HEAD'}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ repo, repoDir: dir, ref: ref || 'HEAD', base: base || 'prod' });
  };

  for (const b of item.branches || []) {
    if (typeof b === 'string') {
      const repo = normalizeServiceName(item.repos?.[0]);
      const dir = resolveRepoDir(item.repos?.[0], workspaceRoot);
      if (repo && dir) push(repo, dir, b, 'prod');
    } else if (b && typeof b === 'object' && b.name) {
      const repo = normalizeServiceName(b.app || b.repo || item.repos?.[0]);
      const dir = resolveRepoDir(b, workspaceRoot) || resolveRepoDir(b.repo || item.repos?.[0], workspaceRoot);
      if (repo && dir) push(repo, dir, b.name, b.base || b.baseRef || 'prod');
    }
  }

  for (const entry of item.releaseMeta?.analysis?.repos || []) {
    const repo = normalizeServiceName(entry?.repo);
    const dir = resolveRepoDir(entry?.repo, workspaceRoot);
    if (repo && dir && entry?.branch) push(repo, dir, entry.branch, 'prod');
  }

  const wtRoot = workspaceRoot ? join(workspaceRoot, '.iteration-worktrees', String(item.id)) : null;
  if (wtRoot && existsSync(wtRoot)) {
    try {
      for (const entry of readdirSync(wtRoot)) {
        const dir = join(wtRoot, entry);
        if (existsSync(join(dir, '.git'))) push(normalizeServiceName(entry), dir, 'HEAD', 'prod');
      }
    } catch {
      // ignore unreadable worktree dir
    }
  }

  if (targets.length === 0 && /^\d{6,}$/.test(String(item.id))) {
    for (const r of item.repos || []) {
      const repo = normalizeServiceName(r);
      const dir = resolveRepoDir(r, workspaceRoot);
      if (!repo || !dir) continue;
      try {
        const out = await runGit(dir, ['branch', '-a', '--list', `*R${item.id}*`], execImpl);
        const branch = out
          .split('\n')
          .map((line) => line.replace(/^[\s*+]+/, '').replace(/^remotes\//, '').trim())
          .find(Boolean);
        if (branch) push(repo, dir, branch, 'prod');
      } catch {
        // ignore non-git dir
      }
    }
  }

  const dedupByRepo = new Map();
  for (const t of targets) {
    if (!dedupByRepo.has(t.repo)) dedupByRepo.set(t.repo, t);
  }
  return [...dedupByRepo.values()];
}

async function resolveExistingRef(cwd, candidates, execImpl = execFileAsync) {
  for (const ref of [...new Set(candidates.filter(Boolean))]) {
    try {
      await runGit(cwd, ['rev-parse', '--verify', '--quiet', ref], execImpl);
      return ref;
    } catch {
      // try next ref
    }
  }
  return null;
}

async function extractGitSignaturesForItem(item, { workspaceRoot, execImpl = execFileAsync } = {}) {
  const classes = new Set();
  const apis = new Set();
  const bizCodes = new Set();
  const tables = new Set();
  if (!workspaceRoot) return { classes: [], apis: [], bizCodes: [], tables: [] };

  const targets = await resolveGitTargetsForItem(item, workspaceRoot, execImpl);
  for (const target of targets) {
    const ref = await resolveExistingRef(target.repoDir, [target.ref, `origin/${target.ref}`], execImpl);
    const baseRef = await resolveExistingRef(
      target.repoDir,
      [`origin/${target.base}`, target.base, 'origin/prod', 'prod', 'origin/master', 'master'],
      execImpl,
    );
    if (!ref || !baseRef) continue;
    try {
      const nameOut = await runGit(
        target.repoDir,
        ['log', '--first-parent', '--no-merges', '--name-only', '--format=', `${baseRef}..${ref}`],
        execImpl,
      );
      let files = [...new Set(nameOut.split('\n').map((l) => l.trim()).filter(Boolean))];
      if (files.length === 0) {
        const diffNames = await runGit(target.repoDir, ['diff', '--name-only', `${baseRef}...${ref}`], execImpl);
        files = [...new Set(diffNames.split('\n').map((l) => l.trim()).filter(Boolean))];
      }
      const codeFiles = [];
      for (const file of files) {
        if (/Test\.java$|\/test\/|__tests__/i.test(file)) continue;
        const javaMatch = file.match(/([A-Z][A-Za-z0-9_]+(?:Controller|ServiceImpl|Service|Handler|Job|Worker|Consumer|Listener|Rpc|Client|Processor|Manager|Facade|Adapter|Repository|Mapper))\.java$/);
        if (javaMatch) {
          if (!GENERIC_CLASS_NAMES.has(javaMatch[1])) classes.add(javaMatch[1]);
          codeFiles.push(file);
        } else if (/\.(?:java|py|xml|sql)$/i.test(file)) {
          codeFiles.push(file);
        }
      }
      if (codeFiles.length > 0) {
        const subset = codeFiles.slice(0, 40);
        const patch = await runGit(
          target.repoDir,
          ['diff', '-U0', `${baseRef}...${ref}`, '--', ...subset],
          execImpl,
        );
        for (const rawLine of patch.split('\n')) {
          if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) continue;
          const line = rawLine.slice(1);
          for (const m of line.matchAll(/\b((?:hxl\.erp|som)\.[a-z0-9._-]{4,80})\b/gi)) {
            if (isValidApiSignal(m[1])) apis.add(m[1]);
          }
          for (const m of line.matchAll(/DB_SPLIT_GRAY[^\n]*?bizCode[=:"'\s]+([A-Z0-9_]{3,40})/g)) {
            bizCodes.add(m[1]);
          }
          for (const m of line.matchAll(/\b(?:ALTER|CREATE)\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"]?([a-zA-Z0-9_]+)[`"]?/gi)) {
            if (isValidTableSignal(m[1])) tables.add(m[1]);
          }
          for (const m of line.matchAll(/\b((?:dwd|ods|dim|ads)_[a-z0-9_]{4,80})\b/gi)) {
            if (isValidTableSignal(m[1])) tables.add(m[1]);
          }
        }
      }
    } catch {
      // ignore transient git diff errors
    }
  }

  return {
    classes: [...classes],
    apis: [...apis],
    bizCodes: [...bizCodes],
    tables: [...tables],
  };
}

function extractTextSignals(item) {
  const meta = normalizeReleaseMeta(item.releaseMeta);
  const text = [
    item.title || '',
    meta.sqlNote || '',
    meta.configNote || '',
    meta.prodVerifyNote || '',
    meta.orderNote || '',
    collectStepEvidenceText(item),
  ].join('\n');

  const classes = new Set();
  for (const m of text.matchAll(/\b([A-Z][A-Za-z0-9_]{3,60}(?:Controller|ServiceImpl|Service|Handler|Job|Worker|Consumer|Listener|Rpc|Client|Processor|Manager|Adapter|Mapper))\b/g)) {
    if (!GENERIC_CLASS_NAMES.has(m[1])) classes.add(m[1]);
  }

  const apis = new Set();
  for (const m of text.matchAll(/\b((?:hxl\.erp|som)\.[a-z0-9._-]{4,80})\b/gi)) {
    if (isValidApiSignal(m[1])) apis.add(m[1]);
  }

  const tables = new Set((meta.analysis?.tables || []).filter(isValidTableSignal));
  for (const m of text.matchAll(/\b((?:dwd|ods|dim|ads|som|erp|store_order)[a-z0-9_]{3,80})\b/gi)) {
    const candidate = m[1];
    if (isValidTableSignal(candidate) && /(?:_di|_df|_snapshot|_task|_order|_item|_relation|_record|_config|_flow|_log|store_order|dwd_|ods_|dim_)/i.test(candidate)) {
      tables.add(candidate);
    }
  }

  const indexes = new Set(meta.analysis?.indexes || []);
  for (const m of text.matchAll(/\b((?:uk|idx)_[a-z0-9_]{3,60})\b/gi)) {
    indexes.add(m[1]);
  }

  const bizCodes = new Set();
  for (const m of text.matchAll(/\b(ORDER_FLOW|DIRECT_POINT|OA_TASK|CROSS_DOCK|LEMON_MARK|FORCE_DELIVERY_RESULT|STOCK_LOCK|RECEIVE_RATE|STORE_ORDER)\b/g)) {
    bizCodes.add(m[1]);
  }

  const hasStarRocksOrBi = /StarRocks|BI底表|BI视图|bi-adapter|bi_adapter|som库|报表/i.test(text);
  const hasDbSplit = /DB_SPLIT_GRAY|独立库|切库|切源/i.test(text);
  const hasSqlOrDdl = Boolean(
    meta.analysis?.sqlNeeded
    || (meta.sqlCheck !== 'na' && meta.sqlNote && !/无\s*SQL|无\s*DDL|无需提\s*DMS/i.test(meta.sqlNote))
    || (meta.analysis?.tables || []).length > 0
    || (meta.analysis?.indexes || []).length > 0
    || hasStarRocksOrBi,
  );

  return {
    classes: [...classes],
    apis: [...apis],
    tables: [...tables],
    indexes: [...indexes],
    bizCodes: [...bizCodes],
    hasStarRocksOrBi,
    hasDbSplit,
    hasSqlOrDdl,
  };
}

function inferServicesFromTitle(item) {
  const title = `${item.title || ''} ${item.releaseMeta?.configNote || ''} ${item.releaseMeta?.sqlNote || ''}`;
  const found = [];
  for (const known of ['erp-distribute-som', 'erp-mall', 'bi-adapter', 'som-dataproc', 'som-mall']) {
    if (title.toLowerCase().includes(known) || title.toLowerCase().includes(known.replace(/-/g, '_'))) {
      found.push(known);
    }
  }
  return found;
}

export async function collectIterationMonitorContext(items = [], {
  version = 'all',
  workspaceRoot = getProfile().workspaceRoot,
  inspectGit = true,
  execImpl = execFileAsync,
} = {}) {
  const scoped = items
    .filter(isInIteration)
    .filter((item) => matchesIteration(item, version));

  const servicesSet = new Set();
  const classesSet = new Set();
  const apisSet = new Set();
  const tablesSet = new Set();
  const indexesSet = new Set();
  const bizCodesSet = new Set();
  const dataVerifyItems = [];
  const requirements = [];
  let hasStarRocksOrBi = false;
  let hasDbSplit = false;

  for (const item of scoped) {
    const meta = normalizeReleaseMeta(item.releaseMeta);
    const reqServices = new Set();
    for (const r of item.repos || []) {
      const name = normalizeServiceName(r);
      if (name) reqServices.add(name);
    }
    for (const b of item.branches || []) {
      if (b && typeof b === 'object') {
        const name = normalizeServiceName(b.app || b.repo);
        if (name) reqServices.add(name);
      }
    }
    for (const r of meta.analysis?.repos || []) {
      const name = normalizeServiceName(r?.repo);
      if (name) reqServices.add(name);
    }
    for (const inferred of inferServicesFromTitle(item)) {
      reqServices.add(inferred);
    }
    for (const svc of reqServices) servicesSet.add(svc);

    const textSignals = extractTextSignals(item);
    const gitSignals = inspectGit
      ? await extractGitSignaturesForItem(item, { workspaceRoot, execImpl })
      : { classes: [], apis: [], bizCodes: [], tables: [] };

    const reqClasses = [...new Set([...textSignals.classes, ...gitSignals.classes])];
    const reqApis = [...new Set([...textSignals.apis, ...gitSignals.apis])];
    const reqTables = [...new Set([...textSignals.tables, ...gitSignals.tables])];
    const reqIndexes = [...new Set([...textSignals.indexes])];
    const reqBizCodes = [...new Set([...textSignals.bizCodes, ...gitSignals.bizCodes])];

    for (const c of reqClasses) classesSet.add(c);
    for (const a of reqApis) apisSet.add(a);
    for (const t of reqTables) tablesSet.add(t);
    for (const idx of reqIndexes) indexesSet.add(idx);
    for (const code of reqBizCodes) bizCodesSet.add(code);
    if (textSignals.hasStarRocksOrBi) hasStarRocksOrBi = true;
    if (textSignals.hasDbSplit) hasDbSplit = true;

    const itemNeedsDataVerify = Boolean(
      meta.needsProdVerify
      || textSignals.hasSqlOrDdl
      || textSignals.hasDbSplit
      || (meta.analysis?.conflicts || []).length > 0,
    );

    if (itemNeedsDataVerify) {
      dataVerifyItems.push({
        id: item.id,
        title: item.title,
        services: [...reqServices],
        tables: reqTables.slice(0, 8),
        indexes: reqIndexes.slice(0, 6),
        note: meta.prodVerifyNote || meta.sqlNote || (textSignals.hasDbSplit ? '核对独立库/切库落库与回读一致性' : '上线后经 DMS/Grafana 核对落库数据与异常'),
        hasStarRocksOrBi: textSignals.hasStarRocksOrBi,
        hasDbSplit: textSignals.hasDbSplit,
      });
    }

    requirements.push({
      id: item.id,
      title: item.title,
      version: item.version,
      services: [...reqServices],
      classes: reqClasses.slice(0, 8),
      apis: reqApis.slice(0, 6),
      tables: reqTables.slice(0, 6),
      needsDataVerify: itemNeedsDataVerify,
    });
  }

  return {
    version: String(version || 'all').trim() || 'all',
    versionLabel: version && version !== 'all' ? `SOM-${version}` : '全部迭代',
    requirementCount: scoped.length,
    services: [...servicesSet].sort(),
    classes: [...classesSet].slice(0, 24),
    apis: [...apisSet].slice(0, 20),
    tables: [...tablesSet].slice(0, 20),
    indexes: [...indexesSet].slice(0, 12),
    bizCodes: [...bizCodesSet].slice(0, 12),
    hasStarRocksOrBi,
    hasDbSplit,
    needsDataVerify: dataVerifyItems.length > 0,
    dataVerifyItems,
    requirements,
  };
}

function buildGrayPodRegex(services) {
  const prefixes = new Set();
  for (const svc of services) {
    prefixes.add(svc);
    for (const extra of EXTRA_GRAY_PREFIXES[svc] || []) {
      prefixes.add(extra);
    }
  }
  return [...prefixes].map((p) => `${escapeRegexLiteral(p)}-gray.*`).join('|');
}

function buildProdPodRegex(services) {
  return services.map((svc) => `${escapeRegexLiteral(svc)}.*`).join('|');
}

function buildNoiseExclusionFilter() {
  return NOISY_LOG_EXCLUSIONS
    .map((phrase) => `-_msg:"${escapeLogsQLString(phrase)}"`)
    .join(' ');
}

function buildKeywordOrClause(tokens, limit = 18) {
  const unique = [...new Set(tokens.map((t) => String(t || '').trim()).filter((t) => t.length >= 3))].slice(0, limit);
  if (unique.length === 0) return '';
  return `(${unique.map((t) => `_msg:"${escapeLogsQLString(t)}"`).join(' OR ')})`;
}

function standardErrorSections({ includeEnvBreakdown = false } = {}) {
  const sections = [
    {
      title: '全窗口报错总览',
      pipeline: 'stats count() as failed, count() if (_msg:~"(?i)(timed.?out|timeout|超时|costMs:[5-9][0-9]{2,}|costMs:[0-9]{4,})") as slow, count_uniq(app) as apps, count_uniq(pod) as pods',
      columns: ['failed=报错数', 'slow=超时/慢调用', 'apps=涉及应用', 'pods=涉及实例'],
      rows: 1,
      hidden: false,
    },
    {
      title: '高频报错聚合',
      pipeline: 'extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | extract_regexp "(?:ERROR|WARN)\\\\s+(?P<logger>[A-Za-z0-9_.$]+)" | stats by (app, logger) count() as failed, count_uniq(pod) as pods, any(traceId) as sampleTrace | sort by (failed desc, app, logger)',
      columns: ['app=应用', 'logger=异常类/Logger', 'failed=报错数', 'pods=实例数', 'sampleTrace=报错TraceID'],
      rows: 8,
      hidden: false,
    },
    {
      title: '最新报错明细（最多 5 条）',
      pipeline: 'extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | sort by (_time desc) | limit 5 | fields _time, traceId, app, pod, _msg',
      columns: ['_time=时间UTC', 'traceId=TraceID', 'app=应用', 'pod=实例', '_msg=日志原文'],
      rows: 5,
      hidden: false,
    },
  ];
  if (includeEnvBreakdown) {
    sections.push({
      title: '按实例分布（灰度与生产）',
      pipeline: 'stats by (app, pod) count() as failed | sort by (failed desc, app, pod)',
      columns: ['app=应用', 'pod=实例', 'failed=异常数'],
      rows: 10,
      hidden: false,
    });
  }
  return sections;
}

function buildRequirementBriefLines(context, maxItems = 12) {
  return context.requirements.slice(0, maxItems).map((r) => {
    const bits = [];
    if (r.services.length) bits.push(`服务:${r.services.join('/')}`);
    if (r.classes.length) bits.push(`关键类:${r.classes.slice(0, 3).join(',')}`);
    if (r.apis.length) bits.push(`接口:${r.apis.slice(0, 2).join(',')}`);
    return `- #${r.id} ${r.title}${bits.length ? `（${bits.join('；')}）` : ''}`;
  }).join('\n');
}

export function buildIterationMonitorRules(context, {
  chatId = '',
  botId = DEFAULT_PREFERRED_BOT_ID,
  sources = ['prod-136'],
  mentionOpenIds = [],
  intervalMinutes = DEFAULT_PROD_INTERVAL_MINUTES,
  grayIntervalMinutes = DEFAULT_GRAY_INTERVAL_MINUTES,
  includeDataVerify = null,
  enabled = true,
} = {}) {
  if (!context.services || context.services.length === 0) {
    throw new Error(`${context.versionLabel} 暂未识别到具体微服务仓库，请先点击「智能识别本迭代」或为需求关联服务仓库后再添加监控。`);
  }

  const slug = sanitizeRuleSlug(context.version);
  const label = context.versionLabel;
  const noiseFilter = buildNoiseExclusionFilter();
  const reqBrief = buildRequirementBriefLines(context);
  const errorClause = '(" ERROR " OR "Exception" OR "Read timed out" OR "SocketTimeoutException" OR "ConnectTimeoutException" OR "Unknown table" OR "SQLSyntaxErrorException")';

  const rules = [];

  // 1. Gray environment monitor rule (covers all gray pods for iteration services)
  const grayPodRegex = buildGrayPodRegex(context.services);
  const graySelector = `{pod=~"${grayPodRegex}"} ${errorClause} | filter ${noiseFilter}`;
  rules.push({
    ruleId: `iter-${slug}-gray`,
    kind: 'gray',
    kindLabel: '灰度日志',
    rule: {
      enabled,
      title: `${label} 灰度日志监控`,
      chatId,
      botId,
      interval: minutesToIsoDuration(grayIntervalMinutes),
      sendInterval: minutesToIsoDuration(grayIntervalMinutes),
      lag: 'PT0S',
      sources,
      selector: graySelector,
      excludeApis: [],
      analysisEnabled: true,
      mentionOpenIds,
      notifyOnNormal: false,
      notifyOnTimeout: true,
      notifyOnError: true,
      focus: [
        `本规则监控 ${label} 灰度实例（${context.services.join('、')}）的报错与超时日志。`,
        '出现异常时请：1）将 UTC 时间换算为北京时间（+8h）；2）对照下方本次迭代需求清单判断属于哪项需求变更引发的异常；3）区分代码/SQL 异常、下游超时与环境配置问题，给出明确排查/回滚建议。',
        '本次迭代需求清单：',
        reqBrief,
      ].join('\n'),
      sections: standardErrorSections({ includeEnvBreakdown: false }),
    },
  });

  // 2. Prod requirement monitor rule (excludes gray pods; narrowed to touched classes/APIs/tables to prevent legacy noise)
  const prodPodRegex = buildProdPodRegex(context.services);
  const prodFocusTokens = [
    ...context.classes,
    ...context.apis,
    ...context.tables,
    ...context.bizCodes,
  ];
  const prodFocusClause = buildKeywordOrClause(prodFocusTokens, 18);
  const prodSelectorParts = [
    `{pod=~"${prodPodRegex}"}`,
    errorClause,
  ];
  if (prodFocusClause) {
    prodSelectorParts.push(prodFocusClause);
  }
  const prodSelector = `${prodSelectorParts.join(' ')} | filter -pod:~"gray" ${noiseFilter}`;

  rules.push({
    ruleId: `iter-${slug}-prod`,
    kind: 'prod',
    kindLabel: '生产需求日志',
    rule: {
      enabled,
      title: `${label} 生产需求日志监控`,
      chatId,
      botId,
      interval: minutesToIsoDuration(intervalMinutes),
      sendInterval: minutesToIsoDuration(intervalMinutes),
      lag: 'PT0S',
      sources,
      selector: prodSelector,
      excludeApis: [],
      analysisEnabled: true,
      mentionOpenIds,
      notifyOnNormal: false,
      notifyOnTimeout: true,
      notifyOnError: true,
      focus: [
        `本规则监控 ${label} 生产环境（已排除灰度实例，按本迭代改动类/接口/表精准过滤）的需求相关报错与慢调用。`,
        prodFocusTokens.length > 0
          ? `重点命中特征：${prodFocusTokens.slice(0, 14).join('、')}。`
          : '当前迭代暂未提取到具体类/接口特征，按涉及服务核心报错监控（建议后续点一次「智能识别本迭代」后再更新规则以进一步降噪）。',
        '出现异常时请：1）将 UTC 时间换算为北京时间（+8h）；2）定位到具体需求、应用、TraceID 与根因；3）说明影响范围并给出修复或回滚建议。',
        '本次迭代需求清单：',
        reqBrief,
      ].join('\n'),
      sections: standardErrorSections({ includeEnvBreakdown: false }),
    },
  });

  // 3. Conditional Data Verification & Consistency Monitor (only when iteration has data-verify / SQL / BI / DB-split items)
  const shouldIncludeDataVerify = includeDataVerify === null
    ? context.needsDataVerify
    : Boolean(includeDataVerify);

  if (shouldIncludeDataVerify && context.dataVerifyItems.length > 0) {
    const allPodRegex = buildProdPodRegex([
      ...context.services,
      ...context.services.flatMap((s) => EXTRA_GRAY_PREFIXES[s] || []),
    ]);
    const dataErrorTerms = [
      'Unknown table',
      'SQLSyntaxErrorException',
      'BadSqlGrammarException',
      'DataIntegrityViolationException',
      'Duplicate entry',
      'Deadlock',
      'Data truncation',
      'MyBatisSystemException',
      'CannotGetJdbcConnectionException',
    ];
    if (context.hasStarRocksOrBi) {
      dataErrorTerms.push('StarRocks', 'starrocks', 'bi-adapter');
    }
    if (context.hasDbSplit) {
      dataErrorTerms.push('DB_SPLIT_GRAY');
    }
    const tableAndIndexClause = buildKeywordOrClause([...context.tables, ...context.indexes, ...context.bizCodes], 14);
    const dataErrorClause = `(${dataErrorTerms.map((t) => `_msg:"${escapeLogsQLString(t)}"`).join(' OR ')})`;

    let dataSelector = `{pod=~"${allPodRegex}"} ${dataErrorClause}`;
    if (context.hasDbSplit && !tableAndIndexClause) {
      dataSelector += ' (" ERROR " OR "Exception" OR "success=false")';
    } else if (tableAndIndexClause) {
      dataSelector = `{pod=~"${allPodRegex}"} (" ERROR " OR "Exception" OR "success=false" OR "Unknown table") (${dataErrorClause} OR ${tableAndIndexClause})`;
    }
    dataSelector += ` | filter ${noiseFilter}`;

    const verifyChecklist = context.dataVerifyItems.map((entry) => {
      const details = [];
      if (entry.tables.length) details.push(`库表/视图: ${entry.tables.join('、')}`);
      if (entry.indexes.length) details.push(`索引: ${entry.indexes.join('、')}`);
      if (entry.note) details.push(`核验要点: ${entry.note}`);
      return `- #${entry.id} ${entry.title}（${details.join('；')}）`;
    }).join('\n');

    rules.push({
      ruleId: `iter-${slug}-data-verify`,
      kind: 'data-verify',
      kindLabel: '数据核对与落库异常',
      rule: {
        enabled,
        title: `${label} 灰度/生产数据核对异常监控`,
        chatId,
        botId,
        interval: minutesToIsoDuration(intervalMinutes),
        sendInterval: minutesToIsoDuration(intervalMinutes),
        lag: 'PT0S',
        sources,
        selector: dataSelector,
        excludeApis: [],
        analysisEnabled: true,
        mentionOpenIds,
        notifyOnNormal: false,
        notifyOnTimeout: true,
        notifyOnError: true,
        focus: [
          `本规则覆盖 ${label} 灰度与生产实例的数据层、SQL/DDL、StarRocks/BI 及独立库落库一致性异常。`,
          '命中告警时请务必：1）区分发生在灰度（-gray）还是生产实例，并将 UTC 换算为北京时间（+8h）；2）提取报错中的商户 companyId、门店、单号、表/视图名与 TraceID；3）结合下方待核对数据清单，给出可直接去 DMS / StarRocks 核对落库数据一致性的具体排查项。',
          '本次迭代数据核对清单：',
          verifyChecklist,
        ].join('\n'),
        sections: standardErrorSections({ includeEnvBreakdown: true }),
      },
    });
  }

  return rules;
}

async function fetchJson(url, { method = 'GET', body = null, fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: body == null ? undefined : { 'Content-Type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`som-radar 返回非 JSON 响应（HTTP ${res.status}）`);
  }
  if (!res.ok || data?.ok === false) {
    const msg = data?.error || data?.message || `HTTP ${res.status}`;
    throw new Error(`som-radar 接口失败（${method} ${url}）：${msg}`);
  }
  return data;
}

function parseLarkCliJson(stdout, stderr = '') {
  const combined = [stdout, stderr].filter(Boolean).join('\n');
  const start = combined.indexOf('{');
  if (start < 0) return null;
  const end = combined.lastIndexOf('}');
  if (end < start) return null;
  try {
    return JSON.parse(combined.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function runLarkCli(args, { execImpl = execFileAsync, larkCliBin = resolveLarkCliBin() } = {}) {
  const env = {
    ...process.env,
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    LARK_CLI_NO_PROXY_WARN: '1',
  };
  try {
    const { stdout, stderr } = await execImpl(larkCliBin, args, {
      timeout: 25000,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    const parsed = parseLarkCliJson(stdout, stderr);
    return { exitCode: 0, parsed, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (err) {
    const stdout = String(err?.stdout || '');
    const stderr = String(err?.stderr || '');
    const parsed = parseLarkCliJson(stdout, stderr);
    return {
      exitCode: Number.isFinite(err?.code) ? err.code : 1,
      parsed,
      stdout,
      stderr,
      error: err,
    };
  }
}

export async function readLarkIdentity({ execImpl = execFileAsync, larkCliBin = resolveLarkCliBin() } = {}) {
  const res = await runLarkCli(['auth', 'status', '--json'], { execImpl, larkCliBin });
  const data = res.parsed;
  if (!data) {
    throw new Error(`无法读取 lark-cli 登录状态：${res.stderr || res.error?.message || '请确认已安装并登录 lark-cli'}`);
  }
  const user = data.identities?.user || {};
  const bot = data.identities?.bot || {};
  const scopes = String(user.scope || '').split(/\s+/).filter(Boolean);
  return {
    userOpenId: user.openId || null,
    userName: user.userName || null,
    userScopes: scopes,
    botAvailable: Boolean(bot.available),
    cliBotAppId: data.appId || null,
    cliBotOpenId: bot.openId || null,
  };
}

export function selectSomRadarBot(bots = [], preferredBotId = DEFAULT_PREFERRED_BOT_ID) {
  const list = Array.isArray(bots) ? bots : [];
  if (preferredBotId !== null && preferredBotId !== undefined) {
    const exact = list.find((b) => String(b.botId || '') === String(preferredBotId) && b.hasSecret !== false);
    if (exact) return exact;
  }
  const preferred = list.find((b) => b.botId === DEFAULT_PREFERRED_BOT_ID && b.hasSecret !== false);
  if (preferred) return preferred;
  const defaultBot = list.find((b) => b.isDefault && b.hasSecret !== false);
  if (defaultBot) return defaultBot;
  const anyReady = list.find((b) => b.hasSecret !== false && b.appId);
  if (anyReady) return anyReady;
  throw new Error('som-radar 中暂无可用的飞书机器人配置，请先在 som-radar 日志监控页面配置机器人。');
}

export function selectSomRadarSources(catalogSources = {}) {
  const keys = Object.keys(catalogSources || {});
  if (keys.includes('prod-136')) return ['prod-136'];
  const prodKeys = keys.filter((k) => catalogSources[k] === 'prod');
  if (prodKeys.length > 0) return [prodKeys[0]];
  if (keys.length > 0) return [keys[0]];
  return ['prod-136'];
}

export async function ensureMonitorFeishuGroup({
  versionLabel,
  existingChatId = null,
  botAppId,
  botName,
  userOpenId,
  userScopes = [],
  recreateChat = false,
  execImpl = execFileAsync,
  larkCliBin = resolveLarkCliBin(),
} = {}) {
  if (existingChatId && !recreateChat) {
    return {
      chatId: existingChatId,
      chatName: `${versionLabel} 发布监控告警`,
      action: 'reused',
      createdAs: null,
    };
  }
  if (!botAppId) {
    throw new Error('无法拉群：som-radar 机器人缺少飞书 App ID。');
  }
  if (!userOpenId) {
    throw new Error('无法拉群：未获取到当前用户飞书 open_id，请先执行 lark-cli auth login。');
  }

  const chatName = `${versionLabel} 发布监控告警`.slice(0, 60);
  const description = `迭代工作台自动创建：${versionLabel} 灰度/生产日志与数据核对异常监控（${botName || 'som-radar'}）`.slice(0, 100);

  const canCreateAsUser = userScopes.includes('im:chat:create_by_user');
  const attempts = canCreateAsUser
    ? [
      {
        as: 'user',
        args: ['im', '+chat-create', '--as', 'user', '--name', chatName, '--description', description, '--bots', botAppId, '--json'],
      },
      {
        as: 'bot',
        args: ['im', '+chat-create', '--as', 'bot', '--name', chatName, '--description', description, '--owner', userOpenId, '--users', userOpenId, '--bots', botAppId, '--json'],
      },
    ]
    : [
      {
        as: 'bot',
        args: ['im', '+chat-create', '--as', 'bot', '--name', chatName, '--description', description, '--owner', userOpenId, '--users', userOpenId, '--bots', botAppId, '--json'],
      },
      {
        as: 'user',
        args: ['im', '+chat-create', '--as', 'user', '--name', chatName, '--description', description, '--bots', botAppId, '--json'],
      },
    ];

  const errors = [];
  for (const attempt of attempts) {
    const res = await runLarkCli(attempt.args, { execImpl, larkCliBin });
    const chatId = res.parsed?.data?.chat_id || res.parsed?.data?.chatId;
    if (res.exitCode === 0 && res.parsed?.ok === true && chatId) {
      return {
        chatId,
        chatName: res.parsed?.data?.name || chatName,
        action: 'created',
        createdAs: attempt.as,
      };
    }
    const errMsg = res.parsed?.error?.message || res.stderr || res.error?.message || '建群失败';
    const errCode = res.parsed?.error?.code ? ` (code=${res.parsed.error.code})` : '';
    errors.push(`[--as ${attempt.as}] ${errMsg}${errCode}`);
  }

  throw new Error(
    `自动拉飞书监控群失败：${errors.join('；')}。`
    + '如需通过本人身份建群，请先执行 `lark-cli auth login --scope "im:chat:create_by_user"` 授权，或在 CLI 传 `--chat-id <oc_xxx>` 复用已有群。',
  );
}

async function sendGroupSetupNotice({
  chatId,
  versionLabel,
  botName,
  services,
  rules,
  dataVerifyItems,
  monitorUrl,
  execImpl = execFileAsync,
  larkCliBin = resolveLarkCliBin(),
} = {}) {
  const ruleLines = rules.map((r) => `- ${r.kindLabel}：${r.title}（${r.interval}，仅报错/超时推送）`);
  const lines = [
    `✅ ${versionLabel} 发布监控机器人已就绪（${botName}）`,
    `监控服务：${services.join('、')}`,
    '已配置规则：',
    ...ruleLines,
  ];
  if (dataVerifyItems.length > 0) {
    lines.push(`需关注数据核对项（${dataVerifyItems.length} 项）：`);
    for (const item of dataVerifyItems.slice(0, 6)) {
      lines.push(`- #${item.id} ${item.title}：${item.note}`);
    }
  }
  lines.push(`配置地址：${monitorUrl}`);

  const res = await runLarkCli(
    ['im', '+messages-send', '--as', 'user', '--chat-id', chatId, '--text', lines.join('\n'), '--json'],
    { execImpl, larkCliBin },
  );
  return Boolean(res.exitCode === 0 && res.parsed?.ok === true);
}

export function getReleaseMonitor(store, version = 'all', { baseUrl = null } = {}) {
  const clean = String(version || 'all').trim() || 'all';
  const saved = store?.getSetting?.(settingKey(clean), null) || null;
  const resolvedBaseUrl = resolveSomRadarBaseUrl({ baseUrl });
  const monitorUrl = somRadarLogMonitorUrl(resolvedBaseUrl);
  if (!saved) {
    return {
      version: clean,
      status: 'unconfigured',
      enabled: false,
      chatId: null,
      chatName: null,
      botId: null,
      botName: null,
      botAppId: null,
      services: [],
      rules: [],
      dataVerifyCount: 0,
      dataVerifyItems: [],
      monitorUrl,
      updatedAt: null,
      error: null,
    };
  }
  const rules = Array.isArray(saved.rules) ? saved.rules : [];
  const enabled = rules.some((r) => r.enabled !== false);
  return {
    version: clean,
    status: saved.status || (rules.length > 0 ? (enabled ? 'active' : 'paused') : 'unconfigured'),
    enabled,
    chatId: saved.chatId || null,
    chatName: saved.chatName || null,
    botId: saved.botId ?? '',
    botName: saved.botName || null,
    botAppId: saved.botAppId || null,
    services: Array.isArray(saved.services) ? saved.services : [],
    rules,
    dataVerifyCount: Number(saved.dataVerifyCount ?? (Array.isArray(saved.dataVerifyItems) ? saved.dataVerifyItems.length : 0)),
    dataVerifyItems: Array.isArray(saved.dataVerifyItems) ? saved.dataVerifyItems : [],
    monitorUrl: saved.monitorUrl || monitorUrl,
    updatedAt: saved.updatedAt || null,
    error: saved.error || null,
  };
}

export function saveReleaseMonitor(store, version = 'all', record) {
  const clean = String(version || 'all').trim() || 'all';
  store.setSetting(settingKey(clean), record);
  return getReleaseMonitor(store, clean);
}

export async function setupIterationReleaseMonitor(store, {
  version = 'all',
  botId = null,
  chatId = null,
  includeDataVerify = null,
  intervalMinutes = DEFAULT_PROD_INTERVAL_MINUTES,
  grayIntervalMinutes = DEFAULT_GRAY_INTERVAL_MINUTES,
  recreateChat = false,
  dryRun = false,
  sendWelcome = true,
  baseUrl = null,
  workspaceRoot = getProfile().workspaceRoot,
  inspectGit = true,
  fetchImpl = globalThis.fetch,
  execImpl = execFileAsync,
  larkCliBin = resolveLarkCliBin(),
  at = new Date().toISOString(),
} = {}) {
  const cleanVersion = String(version || 'all').trim() || 'all';
  const resolvedBaseUrl = resolveSomRadarBaseUrl({ baseUrl });
  const monitorUrl = somRadarLogMonitorUrl(resolvedBaseUrl);
  const items = store.list();

  const context = await collectIterationMonitorContext(items, {
    version: cleanVersion,
    workspaceRoot,
    inspectGit,
    execImpl,
  });

  if (context.requirementCount === 0) {
    throw new Error(`${context.versionLabel} 当前没有在迭代中的需求。`);
  }
  if (context.services.length === 0) {
    throw new Error(`${context.versionLabel} 暂未识别到涉及的微服务，请先点击「智能识别本迭代」后再一键添加监控机器人。`);
  }

  // 1. Read som-radar live status, bots, and existing rule catalog
  const [statusData, botsData, catalogData] = await Promise.all([
    fetchJson(`${resolvedBaseUrl}/api/log-monitors/status`, { fetchImpl }),
    fetchJson(`${resolvedBaseUrl}/api/log-monitors/bots`, { fetchImpl }),
    fetchJson(`${resolvedBaseUrl}/api/log-monitors`, { fetchImpl }),
  ]);

  if (statusData?.storageAvailable === false) {
    throw new Error('som-radar 日志监控存储暂不可用，请先检查 som-radar 数据库状态。');
  }

  const selectedBot = selectSomRadarBot(botsData?.bots || [], botId);
  const selectedSources = selectSomRadarSources(catalogData?.sources || {});

  // 2. Read current user identity from lark-cli
  const identity = await readLarkIdentity({ execImpl, larkCliBin });
  const mentionOpenIds = identity.userOpenId ? [identity.userOpenId] : [];

  const existingSaved = store.getSetting(settingKey(cleanVersion), null);
  const reusableChatId = chatId || (!recreateChat ? existingSaved?.chatId : null) || null;

  // Build rule plan first so dry-run can return exact rules without side effects
  const planned = buildIterationMonitorRules(context, {
    chatId: reusableChatId || '<pending-feishu-chat-id>',
    botId: selectedBot.botId || '',
    sources: selectedSources,
    mentionOpenIds,
    intervalMinutes,
    grayIntervalMinutes,
    includeDataVerify,
    enabled: true,
  });

  if (dryRun) {
    return {
      dryRun: true,
      version: cleanVersion,
      versionLabel: context.versionLabel,
      monitorUrl,
      bot: {
        botId: selectedBot.botId || '',
        name: selectedBot.name,
        appId: selectedBot.appId,
      },
      sources: selectedSources,
      chat: {
        chatId: reusableChatId,
        action: reusableChatId ? 'reuse' : 'would_create',
        chatName: `${context.versionLabel} 发布监控告警`,
      },
      context,
      rules: planned,
    };
  }

  // 3. Create or reuse Feishu group with user + monitor bot
  const group = await ensureMonitorFeishuGroup({
    versionLabel: context.versionLabel,
    existingChatId: reusableChatId,
    botAppId: selectedBot.appId,
    botName: selectedBot.name,
    userOpenId: identity.userOpenId,
    userScopes: identity.userScopes,
    recreateChat,
    execImpl,
    larkCliBin,
  });

  // 4. Upsert all rules in som-radar
  const existingRules = catalogData?.rules || {};
  const finalPlanned = buildIterationMonitorRules(context, {
    chatId: group.chatId,
    botId: selectedBot.botId || '',
    sources: selectedSources,
    mentionOpenIds,
    intervalMinutes,
    grayIntervalMinutes,
    includeDataVerify,
    enabled: true,
  });

  const savedRules = [];
  for (const item of finalPlanned) {
    const existingEntry = existingRules[item.ruleId];
    const currentVersion = existingEntry && Number.isFinite(Number(existingEntry.version))
      ? Number(existingEntry.version)
      : -1;
    const saved = await fetchJson(`${resolvedBaseUrl}/api/log-monitors/${encodeURIComponent(item.ruleId)}`, {
      method: 'PUT',
      body: { version: currentVersion, rule: item.rule },
      fetchImpl,
    });
    savedRules.push({
      ruleId: item.ruleId,
      kind: item.kind,
      kindLabel: item.kindLabel,
      title: saved?.rule?.title || item.rule.title,
      version: saved?.version ?? (currentVersion < 0 ? 1 : currentVersion + 1),
      enabled: Boolean(saved?.rule?.enabled ?? item.rule.enabled),
      interval: saved?.rule?.sendInterval || item.rule.sendInterval,
      sources: saved?.rule?.sources || item.rule.sources,
      action: currentVersion < 0 ? 'created' : 'updated',
    });
  }

  // 5. Optionally send initialization summary to the newly created Feishu group
  let welcomeSent = false;
  if (sendWelcome && group.action === 'created') {
    welcomeSent = await sendGroupSetupNotice({
      chatId: group.chatId,
      versionLabel: context.versionLabel,
      botName: selectedBot.name,
      services: context.services,
      rules: savedRules,
      dataVerifyItems: context.dataVerifyItems,
      monitorUrl,
      execImpl,
      larkCliBin,
    });
  }

  // 6. Persist locally in workbench SQLite
  const record = saveReleaseMonitor(store, cleanVersion, {
    version: cleanVersion,
    status: 'active',
    chatId: group.chatId,
    chatName: group.chatName,
    chatAction: group.action,
    botId: selectedBot.botId || '',
    botName: selectedBot.name,
    botAppId: selectedBot.appId,
    sources: selectedSources,
    services: context.services,
    rules: savedRules,
    dataVerifyCount: context.dataVerifyItems.length,
    dataVerifyItems: context.dataVerifyItems.map((d) => ({
      id: d.id,
      title: d.title,
      note: d.note,
      tables: d.tables,
    })),
    monitorUrl,
    updatedAt: at,
    error: null,
  });

  store.event?.('release_monitor_configured', {
    version: cleanVersion,
    chatId: group.chatId,
    chatAction: group.action,
    botId: selectedBot.botId || '',
    ruleIds: savedRules.map((r) => r.ruleId),
  });

  return {
    monitor: record,
    chatAction: group.action,
    createdAs: group.createdAs,
    welcomeSent,
    rules: savedRules,
    dataVerifyCount: context.dataVerifyItems.length,
    monitorUrl,
  };
}

export async function toggleIterationReleaseMonitor(store, {
  version = 'all',
  enabled = false,
  baseUrl = null,
  fetchImpl = globalThis.fetch,
  at = new Date().toISOString(),
} = {}) {
  const cleanVersion = String(version || 'all').trim() || 'all';
  const current = getReleaseMonitor(store, cleanVersion, { baseUrl });
  if (!current.rules || current.rules.length === 0) {
    throw new Error(`${cleanVersion === 'all' ? '全部迭代' : `SOM-${cleanVersion}`} 尚未配置监控机器人。`);
  }

  const resolvedBaseUrl = resolveSomRadarBaseUrl({ baseUrl });
  const catalogData = await fetchJson(`${resolvedBaseUrl}/api/log-monitors`, { fetchImpl });
  const remoteRules = catalogData?.rules || {};
  const updatedRules = [];

  for (const r of current.rules) {
    const remote = remoteRules[r.ruleId];
    if (!remote?.rule) continue;
    const saved = await fetchJson(`${resolvedBaseUrl}/api/log-monitors/${encodeURIComponent(r.ruleId)}`, {
      method: 'PUT',
      body: {
        version: remote.version,
        rule: { ...remote.rule, enabled: Boolean(enabled) },
      },
      fetchImpl,
    });
    updatedRules.push({
      ...r,
      version: saved?.version ?? remote.version + 1,
      enabled: Boolean(saved?.rule?.enabled ?? enabled),
    });
  }

  const record = saveReleaseMonitor(store, cleanVersion, {
    ...current,
    status: enabled ? 'active' : 'paused',
    rules: updatedRules.length > 0 ? updatedRules : current.rules.map((r) => ({ ...r, enabled: Boolean(enabled) })),
    updatedAt: at,
    error: null,
  });

  return { monitor: record, enabled: Boolean(enabled), updatedCount: updatedRules.length };
}
