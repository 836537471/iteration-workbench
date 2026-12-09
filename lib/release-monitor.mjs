import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isInIteration, matchesIteration } from './iterations.mjs';
import { getProfile } from './profile.mjs';
import { resolveLarkCliBin } from './release-doc.mjs';
import { buildCrossPlatformEnv, execOptionsForBinary } from './platform.mjs';
import { normalizeReleaseMeta } from './release-ops.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_SOM_RADAR_URL = 'https://som-radar--som.ali-test.xlbsoft.com';
export const DEFAULT_PREFERRED_BOT_ID = 'som-diagnosis-bot';
export const DEFAULT_PROD_INTERVAL_MINUTES = 30;
export const DEFAULT_GRAY_INTERVAL_MINUTES = 15;

// Extra gray pod prefixes only when a service genuinely shares a gray prefix.
// Note: erp-distribute-gray belongs to legacy erp-distribute (NOT erp-distribute-som) and must NOT be mixed in.
const EXTRA_GRAY_PREFIXES = {};

const GENERIC_CLASS_NAMES = new Set([
  'ServerController',
  'ServerService',
  'ErpService',
  'BaseController',
  'BaseService',
  'CommonService',
  'StoreOrderController',
  'RequestOrderController',
  'RequestOrderService',
  'RequestOrderServerController',
  'OrderController',
  'OrderService',
  'StoreOrderRpc',
  'StoreOrderAppShopRpc',
]);

function isValidApiSignal(token) {
  const s = String(token || '').trim();
  if (!s || s.length < 6) return false;
  if (/xlbsoft\.com|feishu\.cn|\.dto\.|\.res\.|\.req\.|\.vo\.|\.entity\./i.test(s)) return false;
  return /^(?:(?:hxl\.erp|som)\.[a-z0-9._-]+|\/[a-z0-9_-]+(?:\/[a-z0-9._-]+)+)$/i.test(s);
}

function extractMappingValues(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/@(?:Post|Get|Put|Delete|Patch|Request)Mapping\s*\(([^)]*)\)/g)) {
    const args = m[1];
    for (const s of args.matchAll(/"([^"]+)"/g)) {
      const val = s[1].trim();
      if (val) out.push(val);
    }
  }
  return [...new Set(out)];
}

export function parseJavaMethods(source) {
  const lines = String(source || '').split('\n');
  let classPrefix = '';
  const methods = [];
  let braceDepth = 0;
  let classEntered = false;
  let pendingAnnotations = [];
  let currentMethod = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const lineNo = i + 1;

    if (!classEntered) {
      if (/^@(?:Request|Post|Get|Put|Delete|Patch)Mapping\b/.test(trimmed)) {
        const vals = extractMappingValues(trimmed);
        if (vals.length) classPrefix = vals[0];
      }
      if (/\b(?:class|interface)\s+[A-Z]/.test(trimmed) && trimmed.includes('{')) {
        classEntered = true;
      }
    } else if (!currentMethod && braceDepth === 1) {
      if (trimmed.startsWith('@')) {
        pendingAnnotations.push(trimmed);
      } else if (trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')) {
        const sigMatch = trimmed.match(
          /(?:public|protected|private)\s+(?:static\s+)?(?:final\s+)?(?:synchronized\s+)?(?:<[^>]+>\s+)?[\w<>[\], ?]+\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/,
        );
        if (sigMatch && !/^(?:if|for|while|switch|catch|return|new)$/.test(sigMatch[1])) {
          const annText = pendingAnnotations.join(' ');
          const rawPaths = extractMappingValues(annText);
          const apis = rawPaths
            .map((p) => {
              if (!classPrefix) return p.replace(/^\/+/, '');
              const cp = classPrefix.startsWith('/') ? classPrefix.replace(/\/+$/, '') : `/${classPrefix.replace(/\/+$/, '')}`;
              const mp = p.startsWith('/') ? p : `/${p}`;
              return `${cp}${mp}`;
            })
            .filter(isValidApiSignal);
          const jobMatch = annText.match(/@XxlJob\s*\(\s*(?:value\s*=\s*)?"([^"]+)"/);
          currentMethod = {
            name: sigMatch[1],
            startLine: Math.max(1, lineNo - pendingAnnotations.length),
            endLine: lineNo,
            apis,
            xxlJob: jobMatch ? jobMatch[1].trim() : null,
            bodyStartDepth: braceDepth,
            openedBody: false,
          };
          pendingAnnotations = [];
        } else if (trimmed.endsWith(';')) {
          pendingAnnotations = [];
        }
      }
    }

    const cleaned = line
      .replace(/\/\/.*$/, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/'(?:\\.|[^'\\])*'/g, "''");
    for (const ch of cleaned) {
      if (ch === '{') {
        braceDepth++;
        if (currentMethod && !currentMethod.openedBody) currentMethod.openedBody = true;
      } else if (ch === '}') {
        braceDepth--;
        if (currentMethod && currentMethod.openedBody && braceDepth <= currentMethod.bodyStartDepth) {
          currentMethod.endLine = lineNo;
          methods.push(currentMethod);
          currentMethod = null;
        }
      }
    }
    if (currentMethod && !currentMethod.openedBody && cleaned.includes(';')) {
      currentMethod = null;
    }
  }
  if (currentMethod) {
    currentMethod.endLine = lines.length;
    methods.push(currentMethod);
  }
  return { classPrefix, methods };
}

function parseHunksByFile(diffText) {
  const byFile = new Map();
  let cur = null;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+++ b/')) {
      cur = line.slice(6).trim();
      if (!byFile.has(cur)) byFile.set(cur, []);
      continue;
    }
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (m && cur) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      byFile.get(cur).push({ start, end: start + Math.max(1, count) - 1 });
    }
  }
  return byFile;
}

const SKIP_TRACE_METHODS = new Set([
  'get', 'set', 'toString', 'equals', 'hashCode', 'build', 'of', 'from',
  'convert', 'check', 'valid', 'validate', 'init', 'handle', 'apply', 'run', 'call',
]);

async function traceSymbolToApis(cwd, ref, symbol, {
  execImpl = execFileAsync,
  fileMethodCache = new Map(),
  grepCache = new Map(),
  budget = { calls: 0, max: 45 },
  depth = 0,
  visited = new Set(),
  foundApis = new Set(),
} = {}) {
  if (depth > 3 || !symbol || symbol.length < 4 || SKIP_TRACE_METHODS.has(symbol)) return;
  if (budget.calls >= budget.max) return;
  const visitKey = `${symbol}@${depth}`;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);

  const grepKey = `${cwd}::${ref}::${symbol}`;
  let out = grepCache.get(grepKey);
  if (out === undefined) {
    budget.calls += 1;
    try {
      out = await runGit(cwd, ['grep', '-n', '-F', `${symbol}(`, ref, '--', 'src/main/java'], execImpl);
    } catch {
      out = '';
    }
    grepCache.set(grepKey, out);
  }
  const hits = out.split('\n').filter(Boolean);
  if (hits.length === 0 || hits.length > 25) return;

  const byFile = new Map();
  for (const h of hits) {
    const m = h.match(/^[^:]+:([^:]+):(\d+):(.*)$/);
    if (!m) continue;
    const [, file, lnStr] = m;
    if (/Test\.java$|\/test\//i.test(file)) continue;
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(Number(lnStr));
  }

  for (const [file, lineNums] of byFile.entries()) {
    const cacheKey = `${cwd}::${ref}::${file}`;
    let parsed = fileMethodCache.get(cacheKey);
    if (!parsed) {
      try {
        const src = await runGit(cwd, ['show', `${ref}:${file}`], execImpl);
        parsed = parseJavaMethods(src);
      } catch {
        parsed = { classPrefix: '', methods: [] };
      }
      fileMethodCache.set(cacheKey, parsed);
    }
    for (const ln of lineNums) {
      const m = parsed.methods.find((x) => ln >= x.startLine && ln <= x.endLine);
      if (!m || m.name === symbol) continue;
      if (m.apis.length > 0) {
        for (const api of m.apis) foundApis.add(api);
      } else if (depth < 3 && !SKIP_TRACE_METHODS.has(m.name)) {
        await traceSymbolToApis(cwd, ref, m.name, {
          execImpl,
          fileMethodCache,
          grepCache,
          budget,
          depth: depth + 1,
          visited,
          foundApis,
        });
      }
    }
  }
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

function formatCstDate(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const pick = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

export function parseVersionReleaseDate(version) {
  const m = String(version || '').trim().match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

export function resolveDefaultActivation(context, { now = new Date() } = {}) {
  const releaseDate = parseVersionReleaseDate(context.version);
  const todayCst = formatCstDate(now);
  const hasGrayReleased = Boolean(context.hasGrayReleased);
  const hasProdReleased = Boolean(context.hasProdReleased);
  const releaseDateReached = !releaseDate || (todayCst && todayCst >= releaseDate);

  if (hasProdReleased) {
    return {
      isPreRelease: false,
      releaseDate,
      stage: 'full',
      enabled: true,
      activationHint: '已检测到生产发布记录，已自动开启「灰度+生产」全量监控',
    };
  }
  if (hasGrayReleased) {
    return {
      isPreRelease: false,
      releaseDate,
      stage: 'gray',
      enabled: true,
      activationHint: '已检测到灰度发布记录，已开启「仅灰度」监控（发生产后再一键切到全量）',
    };
  }
  if (!releaseDateReached) {
    return {
      isPreRelease: true,
      releaseDate,
      stage: 'standby',
      enabled: false,
      activationHint: `计划上线日为 ${releaseDate}（尚未上线），规则已合并创建并默认暂停，避免推送老版本报错；发灰度点「仅开灰度」，发生产点「全开(灰+生)」`,
    };
  }
  return {
    isPreRelease: false,
    releaseDate,
    stage: 'full',
    enabled: true,
    activationHint: '已到上线日期，已自动开启「灰度+生产」全量监控',
  };
}

const GLOBAL_MONITOR_SETTING_KEY = 'release_monitor:global';

export function resolveFixedMonitorRuleId({ ownerName = null, profile = getProfile() } = {}) {
  const owner = String(ownerName || profile?.owner || '').trim();
  const ownerId = String(profile?.ownerId || '').trim();
  if (owner === '蔡敏' || ownerId === '7532125934061699074') return 'caimin-iter-monitor';
  const ascii = owner.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  return ascii ? `${ascii}-iter-monitor` : 'workbench-iter-monitor';
}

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
  const apiDetails = new Map(); // api -> { api, service, source }
  const bizCodes = new Set();
  const tables = new Set();
  const xxlJobs = new Set();
  if (!workspaceRoot) return { classes: [], apis: [], apiDetails: [], bizCodes: [], tables: [], xxlJobs: [] };

  const fileMethodCache = new Map();
  const grepCache = new Map();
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

        // 1. Extract exact modified APIs from changed Java methods (direct controller annotations + call-chain tracing)
        const hunksByFile = parseHunksByFile(patch);
        const traceBudget = { calls: 0, max: 45 };
        for (const [file, hunks] of hunksByFile.entries()) {
          if (!file.endsWith('.java')) continue;
          if (/DTO\.java$|Enum\.java$|Entity\.java$|CurrentUser\.java$|Interceptor\.java$|Constant[s]?\.java$|Util[s]?\.java$/i.test(file)) continue;
          const cacheKey = `${target.repoDir}::${ref}::${file}`;
          let parsed = fileMethodCache.get(cacheKey);
          if (!parsed) {
            try {
              const src = await runGit(target.repoDir, ['show', `${ref}:${file}`], execImpl);
              parsed = parseJavaMethods(src);
            } catch {
              parsed = { classPrefix: '', methods: [] };
            }
            fileMethodCache.set(cacheKey, parsed);
          }
          const touchedMethods = new Set();
          for (const h of hunks) {
            for (const m of parsed.methods) {
              if (h.end >= m.startLine && h.start <= m.endLine) touchedMethods.add(m);
            }
          }
          for (const m of touchedMethods) {
            if (m.xxlJob) xxlJobs.add(m.xxlJob);
            if (m.apis.length > 0) {
              for (const api of m.apis) {
                apis.add(api);
                if (!apiDetails.has(api)) apiDetails.set(api, { api, service: target.repo, source: 'controller' });
              }
            } else {
              const traced = new Set();
              await traceSymbolToApis(target.repoDir, ref, m.name, {
                execImpl,
                fileMethodCache,
                grepCache,
                budget: traceBudget,
                depth: 0,
                visited: new Set(),
                foundApis: traced,
              });
              for (const api of traced) {
                apis.add(api);
                if (!apiDetails.has(api)) apiDetails.set(api, { api, service: target.repo, source: 'callchain' });
              }
            }
          }
        }

        // 2. Also scan added lines for explicit bizCodes, tables, and StarRocks views
        for (const rawLine of patch.split('\n')) {
          if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) continue;
          const line = rawLine.slice(1);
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
    apiDetails: [...apiDetails.values()],
    bizCodes: [...bizCodes],
    tables: [...tables],
    xxlJobs: [...xxlJobs],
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
  const monitoredApiMap = new Map();
  const tablesSet = new Set();
  const indexesSet = new Set();
  const bizCodesSet = new Set();
  const dataVerifyItems = [];
  const requirements = [];
  let hasStarRocksOrBi = false;
  let hasDbSplit = false;
  let hasGrayReleased = false;
  let hasProdReleased = false;
  let hasJobChanges = false;

  for (const item of scoped) {
    const meta = normalizeReleaseMeta(item.releaseMeta);
    if (meta.grayReleasedAt) hasGrayReleased = true;
    if (meta.prodReleasedAt) hasProdReleased = true;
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
      : { classes: [], apis: [], apiDetails: [], bizCodes: [], tables: [], xxlJobs: [] };

    const reqClasses = [...new Set([...textSignals.classes, ...gitSignals.classes])];
    // Prefer exact Git-extracted APIs; supplement with text-documented APIs when Git had none or added extra
    const reqApis = [...new Set([...gitSignals.apis, ...textSignals.apis])];
    const reqTables = [...new Set([...textSignals.tables, ...gitSignals.tables])];
    const reqIndexes = [...new Set([...textSignals.indexes])];
    const reqBizCodes = [...new Set([...textSignals.bizCodes, ...gitSignals.bizCodes])];

    for (const c of reqClasses) classesSet.add(c);
    for (const detail of gitSignals.apiDetails || []) {
      apisSet.add(detail.api);
      if (!monitoredApiMap.has(detail.api)) {
        monitoredApiMap.set(detail.api, {
          api: detail.api,
          service: detail.service,
          requirementId: item.id,
          requirementTitle: item.title,
          source: detail.source,
        });
      }
    }
    for (const a of textSignals.apis) {
      apisSet.add(a);
      if (!monitoredApiMap.has(a)) {
        monitoredApiMap.set(a, {
          api: a,
          service: [...reqServices][0] || 'unknown',
          requirementId: item.id,
          requirementTitle: item.title,
          source: 'evidence',
        });
      }
    }
    for (const t of reqTables) tablesSet.add(t);
    for (const idx of reqIndexes) indexesSet.add(idx);
    for (const code of reqBizCodes) bizCodesSet.add(code);
    if (textSignals.hasStarRocksOrBi) hasStarRocksOrBi = true;
    if (textSignals.hasDbSplit) hasDbSplit = true;
    if ((gitSignals.xxlJobs || []).length > 0 || reqClasses.some((c) => /Job|Schedule|Worker|Consumer|Listener/i.test(c))) hasJobChanges = true;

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
      apis: reqApis.slice(0, 12),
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
    apis: [...apisSet].slice(0, 30),
    monitoredApis: [...monitoredApiMap.values()].slice(0, 30),
    tables: [...tablesSet].slice(0, 20),
    indexes: [...indexesSet].slice(0, 12),
    bizCodes: [...bizCodesSet].slice(0, 12),
    hasStarRocksOrBi,
    hasDbSplit,
    hasGrayReleased,
    hasProdReleased,
    hasJobChanges,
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

const API_EXTRACT_PIPE = 'extract_regexp "(?P<api>(?:hxl\\\\.erp\\\\.[a-z0-9._-]+|som\\\\.[a-z0-9._-]+|/server/[a-z0-9/_-]+|/bi/[a-z0-9/_-]+))"';

function unifiedSections({ stage = 'full', apiMode = false, dataFilterClause = null } = {}) {
  if (apiMode) {
    const isGray = stage === 'gray';
    const sections = [
      {
        title: isGray ? '全窗口修改接口总览（灰度）' : '全窗口修改接口总览（灰度+生产）',
        pipeline: isGray
          ? 'stats count() if (-_msg:"LogAspect") as failed, count() if (_msg:"LogAspect" OR _msg:~"(?i)(timed.?out|timeout|超时)") as slow, count_uniq(pod) as pods'
          : 'stats count() if (-_msg:"LogAspect") as failed, count() if (_msg:"LogAspect" OR _msg:~"(?i)(timed.?out|timeout|超时)") as slow, count() if (pod:~"gray") as gray_hit, count() if (-pod:~"gray") as prod_hit, count_uniq(pod) as pods',
        columns: isGray
          ? ['failed=报错数', 'slow=慢调用/超时', 'pods=涉及灰度实例']
          : ['failed=报错数', 'slow=慢调用/超时', 'gray_hit=灰度命中', 'prod_hit=生产命中', 'pods=涉及实例'],
        rows: 1,
        hidden: false,
      },
      {
        title: '按修改接口聚合异常与慢调用',
        pipeline: `extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | ${API_EXTRACT_PIPE} | stats by (app, api) count() if (-_msg:"LogAspect") as failed, count() if (_msg:"LogAspect") as slow, count() if (pod:~"gray") as gray_cnt, count() if (-pod:~"gray") as prod_cnt, any(traceId) as sampleTrace | sort by (failed desc, slow desc, app, api)`,
        columns: ['app=应用', 'api=修改接口', 'failed=报错数', 'slow=慢调用(>=3s)', 'gray_cnt=灰度', 'prod_cnt=生产', 'sampleTrace=报错TraceID'],
        rows: 15,
        hidden: false,
      },
    ];
    if (dataFilterClause) {
      sections.push({
        title: '数据核对与落库异常',
        pipeline: `filter -_msg:"LogAspect" ${dataFilterClause} | extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | ${API_EXTRACT_PIPE} | stats by (app, pod, api) count() as failed, any(traceId) as sampleTrace | sort by (failed desc, app, pod)`,
        columns: ['app=应用', 'pod=实例', 'api=相关接口', 'failed=异常数', 'sampleTrace=报错TraceID'],
        rows: 6,
        hidden: false,
      });
    }
    sections.push({
      title: '最新接口异常/慢调用明细（最多 5 条）',
      pipeline: `extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | ${API_EXTRACT_PIPE} | sort by (_time desc) | limit 5 | fields _time, traceId, app, pod, api, _msg`,
      columns: ['_time=时间UTC', 'traceId=TraceID', 'app=应用', 'pod=实例', 'api=接口', '_msg=日志原文'],
      rows: 5,
      hidden: false,
    });
    return sections;
  }

  if (stage === 'gray') {
    const sections = [
      {
        title: '全窗口灰度报错总览',
        pipeline: 'stats count() as failed, count() if (_msg:~"(?i)(timed.?out|timeout|超时|costMs:[5-9][0-9]{2,}|costMs:[0-9]{4,})") as slow, count_uniq(app) as apps, count_uniq(pod) as pods',
        columns: ['failed=灰度报错数', 'slow=超时/慢调用', 'apps=涉及应用', 'pods=涉及实例'],
        rows: 1,
        hidden: false,
      },
      {
        title: '灰度实例报错聚合',
        pipeline: 'extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | extract_regexp "(?:ERROR|WARN)\\\\s+(?P<logger>[A-Za-z0-9_.$]+)" | stats by (app, pod, logger) count() as failed, any(traceId) as sampleTrace | sort by (failed desc, app, pod, logger)',
        columns: ['app=应用', 'pod=灰度实例', 'logger=异常类/Logger', 'failed=报错数', 'sampleTrace=报错TraceID'],
        rows: 8,
        hidden: false,
      },
    ];
    if (dataFilterClause) {
      sections.push({
        title: '数据核对与落库异常',
        pipeline: `filter ${dataFilterClause} | extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | extract_regexp "(?:ERROR|WARN)\\\\s+(?P<logger>[A-Za-z0-9_.$]+)" | stats by (app, pod, logger) count() as failed, any(traceId) as sampleTrace | sort by (failed desc, app, pod)`,
        columns: ['app=应用', 'pod=实例', 'logger=异常类/Logger', 'failed=异常数', 'sampleTrace=报错TraceID'],
        rows: 8,
        hidden: false,
      });
    }
    sections.push({
      title: '最新报错明细（最多 5 条）',
      pipeline: 'extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | sort by (_time desc) | limit 5 | fields _time, traceId, app, pod, _msg',
      columns: ['_time=时间UTC', 'traceId=TraceID', 'app=应用', 'pod=实例', '_msg=日志原文'],
      rows: 5,
      hidden: false,
    });
    return sections;
  }

  const sections = [
    {
      title: '全窗口报错总览',
      pipeline: 'stats count() as failed, count() if (pod:~"gray") as gray_err, count() if (-pod:~"gray") as prod_err, count() if (_msg:~"(?i)(timed.?out|timeout|超时|costMs:[5-9][0-9]{2,}|costMs:[0-9]{4,})") as slow, count_uniq(pod) as pods',
      columns: ['failed=报错总数', 'gray_err=灰度报错', 'prod_err=生产报错', 'slow=超时/慢调用', 'pods=涉及实例'],
      rows: 1,
      hidden: false,
    },
    {
      title: '灰度实例报错聚合',
      pipeline: 'filter pod:~"gray" | extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | extract_regexp "(?:ERROR|WARN)\\\\s+(?P<logger>[A-Za-z0-9_.$]+)" | stats by (app, pod, logger) count() as failed, any(traceId) as sampleTrace | sort by (failed desc, app, pod, logger)',
      columns: ['app=应用', 'pod=灰度实例', 'logger=异常类/Logger', 'failed=报错数', 'sampleTrace=报错TraceID'],
      rows: 6,
      hidden: false,
    },
    {
      title: '生产需求报错聚合',
      pipeline: 'filter -pod:~"gray" | extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | extract_regexp "(?:ERROR|WARN)\\\\s+(?P<logger>[A-Za-z0-9_.$]+)" | stats by (app, logger) count() as failed, count_uniq(pod) as pods, any(traceId) as sampleTrace | sort by (failed desc, app, logger)',
      columns: ['app=应用', 'logger=异常类/Logger', 'failed=报错数', 'pods=实例数', 'sampleTrace=报错TraceID'],
      rows: 6,
      hidden: false,
    },
  ];
  if (dataFilterClause) {
    sections.push({
      title: '数据核对与落库异常',
      pipeline: `filter ${dataFilterClause} | extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | extract_regexp "(?:ERROR|WARN)\\\\s+(?P<logger>[A-Za-z0-9_.$]+)" | stats by (app, pod, logger) count() as failed, any(traceId) as sampleTrace | sort by (failed desc, app, pod)`,
      columns: ['app=应用', 'pod=实例', 'logger=异常类/Logger', 'failed=异常数', 'sampleTrace=报错TraceID'],
      rows: 6,
      hidden: false,
    });
  }
  sections.push({
    title: '最新报错明细（最多 5 条）',
    pipeline: 'extract_regexp "\\\\[(?P<traceId>[a-f0-9]{16,32})-" | sort by (_time desc) | limit 5 | fields _time, traceId, app, pod, _msg',
    columns: ['_time=时间UTC', 'traceId=TraceID', 'app=应用', 'pod=实例', '_msg=日志原文'],
    rows: 5,
    hidden: false,
  });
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

export function buildIterationMonitorRule(context, {
  ruleId = null,
  chatId = '',
  botId = DEFAULT_PREFERRED_BOT_ID,
  sources = ['prod-136'],
  mentionOpenIds = [],
  intervalMinutes = DEFAULT_PROD_INTERVAL_MINUTES,
  grayIntervalMinutes = DEFAULT_GRAY_INTERVAL_MINUTES,
  includeDataVerify = null,
  stage = 'full',
  enabled = null,
  ownerName = null,
} = {}) {
  if (!context.services || context.services.length === 0) {
    throw new Error(`${context.versionLabel} 暂未识别到具体微服务仓库，请先点击「智能识别本迭代」或为需求关联服务仓库后再添加监控。`);
  }

  const normalizedStage = ['standby', 'gray', 'full', 'paused'].includes(stage) ? stage : 'full';
  const effectiveEnabled = typeof enabled === 'boolean'
    ? enabled
    : (normalizedStage === 'gray' || normalizedStage === 'full');
  const isGrayOnly = normalizedStage === 'gray';
  const resolvedOwner = String(ownerName || getProfile().owner || '').trim();
  const ownerTag = resolvedOwner && resolvedOwner !== '本人' ? `·${resolvedOwner}` : '';

  const slug = sanitizeRuleSlug(context.version);
  const label = context.versionLabel;
  const noiseFilter = buildNoiseExclusionFilter();
  const jobNoiseFilter = context.hasJobChanges ? '' : ' -_msg:"ScheduleTaskHandler" -_msg:"xxl-job"';
  const reqBrief = buildRequirementBriefLines(context);
  const errorClause = '(" ERROR " OR "Exception" OR "Read timed out" OR "SocketTimeoutException" OR "ConnectTimeoutException" OR "Unknown table" OR "SQLSyntaxErrorException" OR "success=false")';

  const shouldIncludeDataVerify = (includeDataVerify === null ? context.needsDataVerify : Boolean(includeDataVerify))
    && context.dataVerifyItems.length > 0;

  const scopedDataTerms = [];
  if (context.hasStarRocksOrBi) scopedDataTerms.push('StarRocks', 'starrocks', 'Unknown table');
  if (context.hasDbSplit) scopedDataTerms.push('DB_SPLIT_GRAY');
  const dataTokens = [...new Set([...context.tables, ...context.indexes, ...context.bizCodes, ...scopedDataTerms].map((t) => String(t || '').trim()).filter((t) => t.length >= 3))].slice(0, 14);
  const dataFilterClause = shouldIncludeDataVerify
    ? `_msg:~"${escapeLogsQLString(dataTokens.length > 0 ? dataTokens.map(escapeRegexLiteral).join('|') : 'Unknown table|SQLSyntaxErrorException|BadSqlGrammarException|DataIntegrityViolationException|Duplicate entry|Deadlock')}"`
    : null;

  const apiMode = Array.isArray(context.apis) && context.apis.length > 0;
  const exactApiClause = apiMode ? buildKeywordOrClause(context.apis, 26) : '';
  const slowLogAspectClause = '("LogAspect" _msg:~"耗时([3-9]|[1-9][0-9]+)\\\\.[0-9]+秒")';

  let selector;
  if (apiMode) {
    const podRegex = isGrayOnly ? buildGrayPodRegex(context.services) : buildProdPodRegex(context.services);
    // Strict per-API filtering: ONLY logs mentioning one of the exact modified APIs (plus exact touched tables on SQL/Unknown table errors)
    const tableOnlyErrorClause = (shouldIncludeDataVerify && context.tables.length > 0)
      ? `(${buildKeywordOrClause(context.tables, 10)} (" ERROR " OR "Exception" OR "Unknown table"))`
      : '';
    const apiAlertClause = `(${exactApiClause} (${errorClause} OR ${slowLogAspectClause}))`;
    const combinedMatch = tableOnlyErrorClause ? `(${apiAlertClause} OR ${tableOnlyErrorClause})` : apiAlertClause;
    selector = `{pod=~"${podRegex}"} ${combinedMatch} | filter ${noiseFilter}${jobNoiseFilter}`;
  } else {
    const prodFocusTokens = [
      ...context.classes,
      ...context.tables,
      ...context.bizCodes,
      ...(shouldIncludeDataVerify ? scopedDataTerms : []),
    ];
    const prodFocusClause = buildKeywordOrClause(prodFocusTokens, 18);
    if (isGrayOnly) {
      const grayPodRegex = buildGrayPodRegex(context.services);
      selector = `{pod=~"${grayPodRegex}"} ${errorClause} | filter ${noiseFilter}${jobNoiseFilter}`;
    } else {
      const allPodRegex = buildProdPodRegex(context.services);
      if (prodFocusClause) {
        selector = `{pod=~"${allPodRegex}"} ${errorClause} (pod:~"gray" OR ${prodFocusClause}) | filter ${noiseFilter}${jobNoiseFilter}`;
      } else {
        selector = `{pod=~"${allPodRegex}"} ${errorClause} | filter ${noiseFilter}${jobNoiseFilter}`;
      }
    }
  }

  const modeLabel = isGrayOnly
    ? '仅灰度'
    : (shouldIncludeDataVerify ? '灰度+生产+核数' : '灰度+生产');
  const titlePrefix = apiMode ? `接口监控${ownerTag}（${context.apis.length}个接口｜${modeLabel}）` : `发布监控${ownerTag}（${modeLabel}）`;
  const effectiveMinutes = isGrayOnly ? grayIntervalMinutes : intervalMinutes;

  const focusLines = [
    `本规则精准监控 ${label}${ownerTag}（${context.services.join('、')}）本次迭代实际修改的${apiMode ? ` ${context.apis.length} 个接口` : '核心代码'}在${isGrayOnly ? '灰度实例' : '灰度与生产实例'}的报错、慢调用（>=3秒）${shouldIncludeDataVerify ? '及数据落库异常' : ''}。`,
    ...(resolvedOwner && resolvedOwner !== '本人' ? [`需求负责人：${resolvedOwner}。`] : []),
    ...(apiMode ? [`监控修改接口清单：${context.apis.join('、')}。`] : []),
    '命中告警时请：1）明确区分发生在灰度（-gray）还是生产实例，并将 UTC 换算为北京时间（+8h）；2）按具体修改接口汇报报错数、慢调用数与 TraceID，并对照下方需求清单定位到需求；3）区分代码/SQL 异常、下游超时与慢查询，给出排查或回滚建议。',
    '本次迭代需求清单：',
    reqBrief,
  ];
  if (shouldIncludeDataVerify) {
    const verifyChecklist = context.dataVerifyItems.map((entry) => {
      const details = [];
      if (entry.tables.length) details.push(`库表/视图: ${entry.tables.join('、')}`);
      if (entry.indexes.length) details.push(`索引: ${entry.indexes.join('、')}`);
      if (entry.note) details.push(`核验要点: ${entry.note}`);
      return `- #${entry.id} ${entry.title}（${details.join('；')}）`;
    }).join('\n');
    focusLines.push(
      '本次迭代数据核对清单（发现数据/SQL/StarRocks/切库异常时，请按下方要点给出 DMS/StarRocks 核对建议）：',
      verifyChecklist,
    );
  }

  const fixedRuleId = ruleId || resolveFixedMonitorRuleId({ ownerName: resolvedOwner });
  return {
    ruleId: fixedRuleId,
    kind: 'unified',
    kindLabel: apiMode ? `${context.apis.length}个接口·${modeLabel}` : modeLabel,
    stage: normalizedStage,
    rule: {
      enabled: effectiveEnabled,
      title: `${label} ${titlePrefix}`,
      chatId,
      botId,
      interval: minutesToIsoDuration(effectiveMinutes),
      sendInterval: minutesToIsoDuration(effectiveMinutes),
      lag: 'PT0S',
      sources,
      selector,
      excludeApis: [],
      analysisEnabled: true,
      mentionOpenIds,
      notifyOnNormal: false,
      notifyOnTimeout: true,
      notifyOnError: true,
      focus: focusLines.join('\n'),
      sections: unifiedSections({ stage: isGrayOnly ? 'gray' : 'full', apiMode, dataFilterClause }),
    },
  };
}

export function buildIterationMonitorRules(context, options = {}) {
  return [buildIterationMonitorRule(context, options)];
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
    ...buildCrossPlatformEnv(process.env),
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    LARK_CLI_NO_PROXY_WARN: '1',
  };
  try {
    const { stdout, stderr } = await execImpl(larkCliBin, args, execOptionsForBinary(larkCliBin, {
      timeout: 25000,
      maxBuffer: 4 * 1024 * 1024,
      env,
    }));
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
  existingChatName = null,
  ownerName = null,
  botAppId,
  botName,
  userOpenId,
  userScopes = [],
  recreateChat = false,
  execImpl = execFileAsync,
  larkCliBin = resolveLarkCliBin(),
} = {}) {
  const resolvedOwner = String(ownerName || getProfile().owner || '').trim();
  const ownerTag = resolvedOwner && resolvedOwner !== '本人' ? `·${resolvedOwner}` : '';
  const defaultChatName = `SOM 发布监控告警${ownerTag}`.slice(0, 60);
  if (existingChatId && !recreateChat) {
    return {
      chatId: existingChatId,
      chatName: existingChatName || defaultChatName,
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

  const chatName = defaultChatName;
  const description = `迭代工作台复用群：随发版迭代自动切换监控规则（当前 ${versionLabel}，${botName || 'som-radar'}）`.slice(0, 100);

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
  apis = [],
  rules,
  dataVerifyItems,
  monitorUrl,
  activationHint = null,
  switchedFromVersion = null,
  execImpl = execFileAsync,
  larkCliBin = resolveLarkCliBin(),
} = {}) {
  const ruleLines = rules.map((r) => `- ${r.title}（${r.ruleId} · ${r.interval}，${r.enabled ? '已启用，仅报错/超时推送' : '待上线默认暂停'}）`);
  const header = switchedFromVersion
    ? `🔄 发布监控机器人已从 SOM-${switchedFromVersion} 原地切换至 ${versionLabel}（复用本群与同一条规则）`
    : `✅ ${versionLabel} 发布监控机器人已就绪（${botName}）`;
  const lines = [
    header,
    `监控服务：${services.join('、')}`,
    ...(apis.length > 0 ? [`监控修改接口（${apis.length} 个）：${apis.slice(0, 10).join('、')}${apis.length > 10 ? ' 等' : ''}`] : []),
    ...(activationHint ? [`启停策略：${activationHint}`] : []),
    '监控规则：',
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
  const globalSaved = store?.getSetting?.(GLOBAL_MONITOR_SETTING_KEY, null) || null;
  const saved = store?.getSetting?.(settingKey(clean), null) || null;
  const resolvedBaseUrl = resolveSomRadarBaseUrl({ baseUrl });
  const monitorUrl = somRadarLogMonitorUrl(resolvedBaseUrl);

  // If the single reusable monitor bot is currently bound to another iteration, surface that cleanly
  if (globalSaved?.activeVersion && globalSaved.activeVersion !== clean) {
    return {
      version: clean,
      activeVersion: globalSaved.activeVersion,
      ruleId: globalSaved.ruleId || resolveFixedMonitorRuleId(),
      status: 'other_version',
      stage: 'other_version',
      enabled: false,
      isPreRelease: false,
      releaseDate: parseVersionReleaseDate(clean),
      activationHint: `当前同一条监控规则（${globalSaved.ruleId || resolveFixedMonitorRuleId()}）正监控 SOM-${globalSaved.activeVersion}；点击「一键切换至本迭代」将直接原地覆盖更新，并复用现有飞书告警群`,
      chatId: globalSaved.chatId || null,
      chatName: globalSaved.chatName || null,
      botId: globalSaved.botId ?? '',
      botName: globalSaved.botName || null,
      botAppId: globalSaved.botAppId || null,
      services: [],
      apis: [],
      monitoredApis: [],
      rules: [],
      dataVerifyCount: 0,
      dataVerifyItems: [],
      monitorUrl: globalSaved.monitorUrl || monitorUrl,
      updatedAt: globalSaved.updatedAt || null,
      error: null,
    };
  }

  const effective = saved || (globalSaved && globalSaved.activeVersion === clean ? globalSaved : null);
  if (!effective) {
    return {
      version: clean,
      activeVersion: null,
      ruleId: resolveFixedMonitorRuleId(),
      status: 'unconfigured',
      stage: 'unconfigured',
      enabled: false,
      isPreRelease: false,
      releaseDate: parseVersionReleaseDate(clean),
      activationHint: null,
      chatId: null,
      chatName: null,
      botId: null,
      botName: null,
      botAppId: null,
      services: [],
      apis: [],
      monitoredApis: [],
      rules: [],
      dataVerifyCount: 0,
      dataVerifyItems: [],
      monitorUrl,
      updatedAt: null,
      error: null,
    };
  }
  const rules = Array.isArray(effective.rules) ? effective.rules : [];
  const enabled = rules.some((r) => r.enabled !== false);
  const stage = effective.stage || (enabled ? 'full' : (effective.isPreRelease ? 'standby' : 'paused'));
  return {
    version: clean,
    activeVersion: clean,
    ruleId: effective.ruleId || rules[0]?.ruleId || globalSaved?.ruleId || resolveFixedMonitorRuleId(),
    status: effective.status || (rules.length > 0 ? (enabled ? 'active' : (effective.isPreRelease ? 'standby' : 'paused')) : 'unconfigured'),
    stage,
    enabled,
    isPreRelease: Boolean(effective.isPreRelease),
    releaseDate: effective.releaseDate || parseVersionReleaseDate(clean),
    activationHint: effective.activationHint || null,
    chatId: effective.chatId || globalSaved?.chatId || null,
    chatName: effective.chatName || globalSaved?.chatName || null,
    botId: effective.botId ?? '',
    botName: effective.botName || null,
    botAppId: effective.botAppId || null,
    services: Array.isArray(effective.services) ? effective.services : [],
    apis: Array.isArray(effective.apis) ? effective.apis : [],
    monitoredApis: Array.isArray(effective.monitoredApis) ? effective.monitoredApis : [],
    rules,
    dataVerifyCount: Number(effective.dataVerifyCount ?? (Array.isArray(effective.dataVerifyItems) ? effective.dataVerifyItems.length : 0)),
    dataVerifyItems: Array.isArray(effective.dataVerifyItems) ? effective.dataVerifyItems : [],
    monitorUrl: effective.monitorUrl || monitorUrl,
    updatedAt: effective.updatedAt || null,
    error: effective.error || null,
  };
}

export function saveReleaseMonitor(store, version = 'all', record) {
  const clean = String(version || 'all').trim() || 'all';
  store.setSetting(settingKey(clean), record);
  if (record?.chatId || (Array.isArray(record?.rules) && record.rules.length > 0)) {
    store.setSetting(GLOBAL_MONITOR_SETTING_KEY, {
      activeVersion: clean,
      ruleId: record.ruleId || record.rules?.[0]?.ruleId || resolveFixedMonitorRuleId(),
      chatId: record.chatId || null,
      chatName: record.chatName || null,
      botId: record.botId ?? '',
      botName: record.botName || null,
      botAppId: record.botAppId || null,
      monitorUrl: record.monitorUrl || null,
      updatedAt: record.updatedAt || new Date().toISOString(),
    });
  }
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
  activateNow = null,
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
  const profileOwner = getProfile().owner;
  const ownerName = (profileOwner && profileOwner !== '本人') ? profileOwner : (identity.userName || null);

  const globalSaved = store.getSetting(GLOBAL_MONITOR_SETTING_KEY, null);
  const existingSaved = store.getSetting(settingKey(cleanVersion), null);
  const existingRules = catalogData?.rules || {};
  const slug = sanitizeRuleSlug(cleanVersion);
  const fixedRuleId = globalSaved?.ruleId || resolveFixedMonitorRuleId({ ownerName });
  const legacySelfRule = existingRules[`iter-${slug}`]?.rule || null;
  const reusableChatId = chatId
    || (!recreateChat ? (globalSaved?.chatId || existingSaved?.chatId || existingRules[fixedRuleId]?.rule?.chatId || legacySelfRule?.chatId) : null)
    || null;
  const reusableChatName = globalSaved?.chatName || existingSaved?.chatName || null;
  const switchedFromVersion = globalSaved?.activeVersion && globalSaved.activeVersion !== cleanVersion
    ? globalSaved.activeVersion
    : null;

  // Decide initial stage & enabled state for the single reusable fixed rule:
  const activation = resolveDefaultActivation(context, { now: new Date(at) });
  let targetStage = activation.stage;
  let targetEnabled = activation.enabled;
  if (typeof activateNow === 'boolean') {
    targetEnabled = activateNow;
    targetStage = activateNow ? (activation.stage === 'gray' ? 'gray' : 'full') : (activation.isPreRelease ? 'standby' : 'paused');
  } else if (!switchedFromVersion && existingRules[fixedRuleId]?.rule && !activation.isPreRelease) {
    targetEnabled = Boolean(existingRules[fixedRuleId].rule.enabled);
    targetStage = existingSaved?.stage && ['gray', 'full'].includes(existingSaved.stage)
      ? existingSaved.stage
      : (targetEnabled ? 'full' : 'paused');
  }

  // Build single unified rule plan first so dry-run can return exact rule without side effects
  const planned = buildIterationMonitorRules(context, {
    ruleId: fixedRuleId,
    chatId: reusableChatId || '<pending-feishu-chat-id>',
    botId: selectedBot.botId || '',
    sources: selectedSources,
    mentionOpenIds,
    intervalMinutes,
    grayIntervalMinutes,
    includeDataVerify,
    stage: targetStage,
    enabled: targetEnabled,
    ownerName,
  });

  if (dryRun) {
    return {
      dryRun: true,
      version: cleanVersion,
      versionLabel: context.versionLabel,
      ruleId: fixedRuleId,
      switchedFromVersion,
      monitorUrl,
      activation,
      stage: targetStage,
      bot: {
        botId: selectedBot.botId || '',
        name: selectedBot.name,
        appId: selectedBot.appId,
      },
      sources: selectedSources,
      chat: {
        chatId: reusableChatId,
        action: reusableChatId ? 'reuse' : 'would_create',
        chatName: reusableChatName || `SOM 发布监控告警${ownerName ? `·${ownerName}` : ''}`,
      },
      context,
      rules: planned,
    };
  }

  // 3. Create or reuse the single Feishu group across iterations
  const group = await ensureMonitorFeishuGroup({
    versionLabel: context.versionLabel,
    existingChatId: reusableChatId,
    existingChatName: reusableChatName,
    ownerName,
    botAppId: selectedBot.appId,
    botName: selectedBot.name,
    userOpenId: identity.userOpenId,
    userScopes: identity.userScopes,
    recreateChat,
    execImpl,
    larkCliBin,
  });

  // 4. Upsert the single fixed reusable rule in som-radar (in-place overwrite across versions)
  const finalPlanned = buildIterationMonitorRules(context, {
    ruleId: fixedRuleId,
    chatId: group.chatId,
    botId: selectedBot.botId || '',
    sources: selectedSources,
    mentionOpenIds,
    intervalMinutes,
    grayIntervalMinutes,
    includeDataVerify,
    stage: targetStage,
    enabled: targetEnabled,
    ownerName,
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

  // Clean up any legacy per-version workbench rules (iter-<version>, iter-<version>-gray|prod|data-verify)
  const cleanedLegacyRuleIds = [];
  for (const [remoteId, entry] of Object.entries(existingRules)) {
    if (remoteId === fixedRuleId || entry?.builtIn) continue;
    if (/^iter-(?:\d{8}|all)(?:-(?:gray|prod|data-verify))?$/.test(remoteId)) {
      try {
        await fetchJson(`${resolvedBaseUrl}/api/log-monitors/${encodeURIComponent(remoteId)}`, {
          method: 'DELETE',
          fetchImpl,
        });
        cleanedLegacyRuleIds.push(remoteId);
      } catch {
        // ignore best-effort cleanup error
      }
    }
  }

  // 5. Send notice into the Feishu group on initial creation OR when switching to a new iteration
  let welcomeSent = false;
  if (sendWelcome && (group.action === 'created' || Boolean(switchedFromVersion))) {
    welcomeSent = await sendGroupSetupNotice({
      chatId: group.chatId,
      versionLabel: context.versionLabel,
      botName: selectedBot.name,
      services: context.services,
      apis: context.apis,
      rules: savedRules,
      dataVerifyItems: context.dataVerifyItems,
      monitorUrl,
      activationHint: activation.activationHint,
      switchedFromVersion,
      execImpl,
      larkCliBin,
    });
  }

  // 6. Persist locally in workbench SQLite (both per-version snapshot and global reusable pointer)
  const anyEnabled = savedRules.some((r) => r.enabled);
  const computedStatus = anyEnabled ? 'active' : (activation.isPreRelease ? 'standby' : 'paused');
  const record = saveReleaseMonitor(store, cleanVersion, {
    version: cleanVersion,
    activeVersion: cleanVersion,
    ruleId: fixedRuleId,
    status: computedStatus,
    stage: anyEnabled ? targetStage : (activation.isPreRelease ? 'standby' : 'paused'),
    isPreRelease: activation.isPreRelease,
    releaseDate: activation.releaseDate,
    activationHint: activation.activationHint,
    chatId: group.chatId,
    chatName: group.chatName,
    chatAction: group.action,
    botId: selectedBot.botId || '',
    botName: selectedBot.name,
    botAppId: selectedBot.appId,
    sources: selectedSources,
    services: context.services,
    apis: context.apis,
    monitoredApis: context.monitoredApis || [],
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
    ruleId: fixedRuleId,
    switchedFromVersion,
    chatId: group.chatId,
    chatAction: group.action,
    botId: selectedBot.botId || '',
    ruleIds: savedRules.map((r) => r.ruleId),
    cleanedLegacyRuleIds,
    status: computedStatus,
    stage: record.stage,
  });

  return {
    monitor: record,
    ruleId: fixedRuleId,
    switchedFromVersion,
    chatAction: group.action,
    createdAs: group.createdAs,
    welcomeSent,
    rules: savedRules,
    cleanedLegacyRuleIds,
    dataVerifyCount: context.dataVerifyItems.length,
    isPreRelease: activation.isPreRelease,
    stage: record.stage,
    activationHint: activation.activationHint,
    monitorUrl,
  };
}

export async function toggleIterationReleaseMonitor(store, {
  version = 'all',
  enabled = null,
  stage = null,
  baseUrl = null,
  workspaceRoot = getProfile().workspaceRoot,
  inspectGit = true,
  fetchImpl = globalThis.fetch,
  execImpl = execFileAsync,
  at = new Date().toISOString(),
} = {}) {
  const cleanVersion = String(version || 'all').trim() || 'all';
  const current = getReleaseMonitor(store, cleanVersion, { baseUrl });
  if (!current.rules || current.rules.length === 0) {
    throw new Error(`${cleanVersion === 'all' ? '全部迭代' : `SOM-${cleanVersion}`} 尚未配置监控机器人。`);
  }

  const targetStage = stage && ['gray', 'full', 'paused', 'standby'].includes(stage)
    ? stage
    : (enabled === true ? 'full' : 'paused');
  const targetEnabled = targetStage === 'gray' || targetStage === 'full';

  const resolvedBaseUrl = resolveSomRadarBaseUrl({ baseUrl });
  const catalogData = await fetchJson(`${resolvedBaseUrl}/api/log-monitors`, { fetchImpl });
  const remoteRules = catalogData?.rules || {};
  const primaryRuleId = current.ruleId || current.rules[0]?.ruleId || resolveFixedMonitorRuleId();
  const remote = remoteRules[primaryRuleId];

  // Rebuild selector/sections cleanly when switching between gray-only and full mode
  let nextRulePayload;
  let nextKindLabel = current.rules[0]?.kindLabel || '灰度+生产';
  let rebuiltContext = null;
  if (targetStage === 'gray' || targetStage === 'full') {
    rebuiltContext = await collectIterationMonitorContext(store.list(), {
      version: cleanVersion,
      workspaceRoot,
      inspectGit,
      execImpl,
    });
    const rebuilt = buildIterationMonitorRule(rebuiltContext, {
      ruleId: primaryRuleId,
      chatId: current.chatId || remote?.rule?.chatId || '',
      botId: current.botId ?? remote?.rule?.botId ?? '',
      sources: remote?.rule?.sources || selectSomRadarSources(catalogData?.sources || {}),
      mentionOpenIds: remote?.rule?.mentionOpenIds || [],
      stage: targetStage,
      enabled: true,
      ownerName: getProfile().owner,
    });
    nextRulePayload = rebuilt.rule;
    nextKindLabel = rebuilt.kindLabel;
  } else if (remote?.rule) {
    nextRulePayload = { ...remote.rule, enabled: false };
  } else {
    throw new Error(`som-radar 中未找到规则 ${primaryRuleId}，请先点击「更新规则」。`);
  }

  const currentVersion = remote && Number.isFinite(Number(remote.version)) ? Number(remote.version) : -1;
  const saved = await fetchJson(`${resolvedBaseUrl}/api/log-monitors/${encodeURIComponent(primaryRuleId)}`, {
    method: 'PUT',
    body: {
      version: currentVersion,
      rule: nextRulePayload,
    },
    fetchImpl,
  });

  const updatedRule = {
    ruleId: primaryRuleId,
    kind: 'unified',
    kindLabel: nextKindLabel,
    title: saved?.rule?.title || nextRulePayload.title,
    version: saved?.version ?? (currentVersion < 0 ? 1 : currentVersion + 1),
    enabled: Boolean(saved?.rule?.enabled ?? targetEnabled),
    interval: saved?.rule?.sendInterval || nextRulePayload.sendInterval,
    sources: saved?.rule?.sources || nextRulePayload.sources,
    action: 'updated',
  };

  const record = saveReleaseMonitor(store, cleanVersion, {
    ...current,
    status: targetEnabled ? 'active' : (targetStage === 'standby' ? 'standby' : 'paused'),
    stage: targetEnabled ? targetStage : (targetStage === 'standby' ? 'standby' : 'paused'),
    ...(rebuiltContext ? { services: rebuiltContext.services, apis: rebuiltContext.apis, monitoredApis: rebuiltContext.monitoredApis || [] } : {}),
    rules: [updatedRule],
    updatedAt: at,
    error: null,
  });

  return { monitor: record, enabled: targetEnabled, stage: record.stage, updatedCount: 1 };
}
