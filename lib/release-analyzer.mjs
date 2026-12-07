import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isInIteration, matchesIteration, requirementVersions } from './iterations.mjs';
import { updateReleaseMeta } from './release-ops.mjs';
import { getProfile } from './profile.mjs';

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 12000,
    maxBuffer: 12 * 1024 * 1024,
  });
  return stdout;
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

function extractRepoBasename(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return basename(raw.trim());
  if (typeof raw === 'object') {
    if (typeof raw.name === 'string' && raw.name.trim()) return basename(raw.name.trim());
    if (typeof raw.path === 'string' && raw.path.trim()) return basename(raw.path.trim());
    if (typeof raw.repo === 'string' && raw.repo.trim()) return basename(raw.repo.trim());
  }
  return null;
}

function resolveRepoDir(raw, workspaceRoot) {
  if (!raw) return null;
  if (typeof raw === 'object') {
    if (typeof raw.workdir === 'string' && existsSync(raw.workdir)) return resolve(raw.workdir);
    if (typeof raw.worktree === 'string' && existsSync(raw.worktree)) return resolve(raw.worktree);
    if (typeof raw.path === 'string' && existsSync(raw.path)) return resolve(raw.path);
  }
  const str = typeof raw === 'string' ? raw.trim() : (raw.repo || raw.name || '');
  if (!str) return null;
  if (str.startsWith('/') && existsSync(str)) return resolve(str);
  const candidate = join(workspaceRoot, basename(str));
  return existsSync(candidate) ? resolve(candidate) : null;
}

async function resolveGitRefs(item, workspaceRoot) {
  const evidence = collectStepEvidenceText(item);
  const targets = [];
  const seen = new Set();
  const pushTarget = (repo, repoDir, ref, base = 'prod') => {
    if (!repoDir || !existsSync(repoDir)) return;
    const key = `${repo}::${repoDir}::${ref || 'AUTO'}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ repo, repoDir, ref, base: base || 'prod' });
  };

  // 1. Explicit branches recorded on requirement
  for (const b of item.branches || []) {
    if (typeof b === 'string') {
      const repo = extractRepoBasename(item.repos?.[0]);
      const dir = resolveRepoDir(item.repos?.[0], workspaceRoot);
      if (repo && dir) pushTarget(repo, dir, b, 'prod');
    } else if (b && typeof b === 'object') {
      const repo = extractRepoBasename(b.repo || b.app || item.repos?.[0]);
      const dir = resolveRepoDir(b, workspaceRoot) || resolveRepoDir(b.repo || item.repos?.[0], workspaceRoot);
      if (repo && dir && b.name) pushTarget(repo, dir, b.name, b.base || b.baseRef || 'prod');
    }
  }

  // 2. Explicit worktrees recorded in repos array or standard worktree roots
  for (const r of item.repos || []) {
    if (r && typeof r === 'object' && typeof r.path === 'string' && existsSync(r.path)) {
      const repo = extractRepoBasename(r);
      const ref = r.branch || r.observedBranch || 'HEAD';
      pushTarget(repo, resolve(r.path), ref === 'detached' ? 'HEAD' : ref, r.base || 'prod');
    }
  }
  const managedWtRoot = join(workspaceRoot, '.iteration-worktrees', String(item.id));
  if (existsSync(managedWtRoot)) {
    try {
      for (const entry of readdirSync(managedWtRoot)) {
        const wtDir = join(managedWtRoot, entry);
        if (existsSync(join(wtDir, '.git'))) pushTarget(entry, wtDir, 'HEAD', 'prod');
      }
    } catch { /* ignore unreadable dir */ }
  }

  // 3. Feature branch names mentioned in step evidence (e.g., feature-som-som-mall-R7177913749-1202)
  const branchMatches = [...evidence.matchAll(/feature-[a-zA-Z0-9._/-]+/g)].map((m) => m[0]);
  for (const bm of [...new Set(branchMatches)]) {
    const mRepo = bm.match(/^feature-(?:som|erp)-([a-z0-9_-]+)-R\d+/);
    let repo = mRepo ? mRepo[1] : extractRepoBasename(item.repos?.[0]);
    if (repo === 'bi-adapter') repo = 'bi_adapter';
    if (repo) {
      const dir = resolveRepoDir(repo, workspaceRoot);
      if (dir) pushTarget(repo, dir, bm, 'prod');
    }
  }

  // 4. Fallback: search local git branches matching *R<id>* inside item.repos
  if (targets.length === 0 && /^\d{6,}$/.test(String(item.id))) {
    for (const r of item.repos || []) {
      const repo = extractRepoBasename(r);
      const dir = resolveRepoDir(r, workspaceRoot);
      if (!repo || !dir) continue;
      try {
        const out = await git(dir, ['branch', '-a', '--list', `*R${item.id}*`]);
        const branch = out
          .split('\n')
          .map((line) => line.replace(/^[\s*+]+/, '').replace(/^remotes\//, '').trim())
          .find(Boolean);
        if (branch) pushTarget(repo, dir, branch, 'prod');
      } catch { /* not a git repo */ }
    }
  }

  // Deduplicate by repo (prefer explicit worktree/feature ref)
  const byRepo = new Map();
  for (const t of targets) {
    if (!byRepo.has(t.repo)) byRepo.set(t.repo, t);
  }
  return [...byRepo.values()];
}

async function resolveExistingRef(cwd, candidates) {
  for (const ref of [...new Set(candidates.filter(Boolean))]) {
    try {
      await git(cwd, ['rev-parse', '--verify', '--quiet', ref]);
      return ref;
    } catch { /* try next */ }
  }
  return null;
}

function parseSqlMetadata(sqlFiles, addedLines) {
  const tables = new Set();
  const indexes = new Set();
  const indexDefs = new Map(); // indexName -> Set(normalizedColumns)
  const operations = new Set();
  let mergedSingleTicketHint = false;

  for (const raw of addedLines) {
    const line = raw.slice(1).trim();
    if (!line) continue;
    if (line.startsWith('--') || line.startsWith('//') || line.startsWith('*')) {
      if (/(合并增量\s*DDL|单条生产\s*DMS\s*工单|合并单条\s*DMS\s*工单|已合并进[^\n]*patch\.sql)/i.test(line)) {
        mergedSingleTicketHint = true;
      }
      continue;
    }
    const alterTable = line.match(/\bALTER\s+TABLE\s+[`"]?([a-zA-Z0-9_]+)[`"]?/i);
    if (alterTable) { tables.add(alterTable[1]); operations.add('ALTER TABLE'); }
    const createTable = line.match(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"]?([a-zA-Z0-9_]+)[`"]?/i);
    if (createTable) { tables.add(createTable[1]); operations.add('CREATE TABLE'); }
    const idxMatch = line.match(/\b(?:DROP\s+INDEX|ADD\s+(?:UNIQUE\s+)?(?:INDEX|KEY)|CREATE\s+(?:UNIQUE\s+)?INDEX)\s+[`"]?([a-zA-Z0-9_]+)[`"]?/i);
    if (idxMatch) { indexes.add(idxMatch[1]); operations.add('INDEX'); }
    const idxDefMatch = line.match(/\b(?:ADD\s+)?(?:UNIQUE\s+)?(?:INDEX|KEY)\s+[`"]?([a-zA-Z0-9_]+)[`"]?\s*\(([^)]+)\)/i);
    if (idxDefMatch) {
      const idxName = idxDefMatch[1];
      const cols = idxDefMatch[2]
        .split(',')
        .map((c) => c.replace(/[`"\s]/g, '').toLowerCase())
        .filter(Boolean)
        .join(',');
      if (cols) {
        if (!indexDefs.has(idxName)) indexDefs.set(idxName, new Set());
        indexDefs.get(idxName).add(cols);
      }
    }
    if (/\bADD\s+COLUMN\b/i.test(line)) operations.add('ADD COLUMN');
    if (/\bDROP\s+COLUMN\b/i.test(line)) operations.add('DROP COLUMN');
  }

  return {
    files: [...sqlFiles],
    tables: [...tables],
    indexes: [...indexes],
    indexDefs: Object.fromEntries([...indexDefs.entries()].map(([k, v]) => [k, [...v].sort()])),
    mergedSingleTicketHint,
    operations: [...operations],
  };
}

function parseConfigMetadata(configFiles, addedLines, evidenceText) {
  const envVars = new Map(); // name -> { defaultValue, optional }
  const propKeys = new Set();

  for (const raw of addedLines) {
    const line = raw.slice(1).trim();
    if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith('*')) continue;

    // ${ENV_VAR:default} or ${ENV_VAR}
    for (const m of line.matchAll(/\$\{([A-Z][A-Z0-9_]{2,})(?::([^}]*))?\}/g)) {
      const name = m[1];
      const hasDefault = m[2] !== undefined;
      const defaultVal = hasDefault ? m[2] : null;
      if (!envVars.has(name) || !hasDefault) {
        envVars.set(name, { name, defaultValue: defaultVal, optional: hasDefault });
      }
    }
    // System.getenv("FOO_BAR")
    for (const m of line.matchAll(/System\.getenv\(\s*"([A-Z][A-Z0-9_]{2,})"\s*\)/g)) {
      envVars.set(m[1], { name: m[1], defaultValue: null, optional: false });
    }
    // @Value("${som-mall.xxx:100}")
    for (const m of line.matchAll(/@(?:Nacos)?Value\(\s*"\$\{([a-zA-Z0-9_.-]+)(?::([^}]*))?\}"\s*\)/g)) {
      const key = m[1];
      const hasDefault = m[2] !== undefined;
      if (/^[A-Z][A-Z0-9_]{2,}$/.test(key)) {
        envVars.set(key, { name: key, defaultValue: hasDefault ? m[2] : null, optional: hasDefault });
      } else {
        propKeys.add(hasDefault ? `${key} (默认 ${m[2]})` : `${key} (必填)`);
      }
    }
  }

  // Check evidence text for explicit runtime env vars like BI_ADAPTER_URL (must contain underscore)
  const requiredHints = [];
  for (const m of evidenceText.matchAll(/(?:环境变量|Nacos|env)[^。\n;；,，]{0,24}?([A-Z][A-Z0-9]*_[A-Z0-9_]{2,})/gi)) {
    const varName = m[1];
    if (/^[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}$/.test(varName)) {
      if (!envVars.has(varName)) {
        envVars.set(varName, { name: varName, defaultValue: null, optional: false });
      }
      requiredHints.push(varName);
    }
  }

  const allVars = [...envVars.values()];
  const requiredVars = allVars.filter((v) => !v.optional);
  const optionalVars = allVars.filter((v) => v.optional);

  return {
    files: [...configFiles],
    envVars: allVars,
    requiredVars,
    optionalVars,
    propKeys: [...propKeys],
    requiredHints: [...new Set(requiredHints)],
  };
}

async function collectOwnBranchDiff(repoDir, baseRef, ref) {
  const mergeCountRaw = (await git(repoDir, ['rev-list', '--first-parent', '--merges', '--count', `${baseRef}..${ref}`])).trim();
  const hasBackMerge = Number(mergeCountRaw) > 0;
  if (!hasBackMerge) {
    const nameStatus = (await git(repoDir, ['diff', '--name-status', `${baseRef}...${ref}`])).trim();
    if (!nameStatus) return { nameStatus: '', patch: '', hasBackMerge: false };
    const patch = await git(repoDir, ['diff', '-U0', `${baseRef}...${ref}`]);
    return { nameStatus, patch, hasBackMerge: false };
  }

  // Branch contains back-merge commit(s) (e.g. merging iter-* or prod to resolve conflicts).
  // Restrict file scope to files touched by this branch's own first-parent non-merge commits
  // so colleagues' DDL / config / code pulled in via back-merge are never attributed to this requirement.
  const ownLog = (await git(repoDir, ['log', '--first-parent', '--no-merges', '--name-status', '--format=', `${baseRef}..${ref}`])).trim();
  const ownFiles = new Set();
  for (const line of ownLog.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    const file = parts[parts.length - 1];
    if (file) ownFiles.add(file);
  }
  if (ownFiles.size === 0) return { nameStatus: '', patch: '', hasBackMerge: true };

  const allOwn = [...ownFiles];
  const chunkSize = 80;
  const nameStatusParts = [];
  for (let i = 0; i < allOwn.length; i += chunkSize) {
    const chunk = allOwn.slice(i, i + chunkSize);
    const out = (await git(repoDir, ['diff', '--name-status', `${baseRef}...${ref}`, '--', ...chunk])).trim();
    if (out) nameStatusParts.push(out);
  }
  const nameStatus = nameStatusParts.join('\n').trim();
  if (!nameStatus) return { nameStatus: '', patch: '', hasBackMerge: true };

  const liveFiles = nameStatus
    .split('\n')
    .map((line) => line.split('\t').at(-1))
    .filter(Boolean);
  const sqlOwnFiles = liveFiles.filter((f) => /\.sql$/i.test(f) || /db\/migration\//i.test(f));
  const nonSqlOwnFiles = liveFiles.filter((f) => !(/\.sql$/i.test(f) || /db\/migration\//i.test(f)));

  const patchParts = [];
  // For own SQL files, use net diff against baseRef so superseded intermediate commits don't pollute final DDL.
  for (let i = 0; i < sqlOwnFiles.length; i += chunkSize) {
    const chunk = sqlOwnFiles.slice(i, i + chunkSize);
    const out = await git(repoDir, ['diff', '-U0', `${baseRef}...${ref}`, '--', ...chunk]);
    if (out) patchParts.push(out);
  }
  // For shared non-SQL files (e.g. application.yml), read only own first-parent non-merge commits
  // so colleague env vars/annotations merged into the same file are excluded.
  for (let i = 0; i < nonSqlOwnFiles.length; i += chunkSize) {
    const chunk = nonSqlOwnFiles.slice(i, i + chunkSize);
    const out = await git(repoDir, ['log', '--first-parent', '--no-merges', '-p', '-U0', '--format=', `${baseRef}..${ref}`, '--', ...chunk]);
    if (out) patchParts.push(out);
  }

  return { nameStatus, patch: patchParts.join('\n'), hasBackMerge: true };
}

export async function analyzeRequirementReleasePrep(item, { workspaceRoot = getProfile().workspaceRoot, at = new Date().toISOString() } = {}) {
  const evidenceText = collectStepEvidenceText(item);
  const gitTargets = await resolveGitRefs(item, workspaceRoot);

  const inspectedRepos = [];
  const changedFiles = [];
  const sqlFiles = new Set();
  const sqlFileDetails = [];
  const seenSqlFileKeys = new Set();
  const configFiles = new Set();
  const addedSqlLines = [];
  const addedCfgLines = [];
  let hasWriteLogic = false;
  let hasAsyncOrJob = false;
  let hasExternalBiOrSr = false;
  let hasControllerOrApi = false;
  let hasNonEmptyDiff = false;
  let checkedDiffCount = 0;
  let emptyDiffCount = 0;

  for (const target of gitTargets) {
    const ref = await resolveExistingRef(target.repoDir, [target.ref, `origin/${target.ref}`]);
    const baseRef = await resolveExistingRef(target.repoDir, [
      `origin/${target.base}`,
      target.base,
      'origin/prod',
      'prod',
      'origin/master',
      'master',
      'origin/main',
      'main',
    ]);
    if (!ref || !baseRef) continue;
    try {
      const { nameStatus, patch } = await collectOwnBranchDiff(target.repoDir, baseRef, ref);
      checkedDiffCount += 1;
      inspectedRepos.push({ repo: target.repo, ref, baseRef, empty: !nameStatus });
      if (!nameStatus) {
        emptyDiffCount += 1;
        continue;
      }
      hasNonEmptyDiff = true;
      const lines = nameStatus.split('\n').filter(Boolean);
      for (const line of lines) {
        const parts = line.split('\t');
        const status = parts[0];
        const file = parts[parts.length - 1];
        changedFiles.push({ repo: target.repo, status, file });
        if (/\.sql$/i.test(file) || /db\/migration\//i.test(file)) {
          sqlFiles.add(`${target.repo}:${basename(file)}`);
          const key = `${target.repo}::${file}`;
          if (!seenSqlFileKeys.has(key) && status !== 'D') {
            seenSqlFileKeys.add(key);
            sqlFileDetails.push({
              repo: target.repo,
              repoDir: target.repoDir,
              ref,
              path: file,
              name: basename(file),
              status,
            });
          }
        }
        if (/(?:^|\/)(?:application|bootstrap)[^/]*\.(?:ya?ml|properties)$/i.test(file)) {
          configFiles.add(`${target.repo}:${basename(file)}`);
        }
        if (/Controller\.java$|Api\.java$/i.test(file)) hasControllerOrApi = true;
        if (/Worker|Job|Consumer|Listener|ExecutorConfig|Async/i.test(file)) hasAsyncOrJob = true;
        if (/bi_adapter|BiAdapter|StarRocks|DwdScm/i.test(file)) hasExternalBiOrSr = true;
      }

      let currentFile = '';
      for (const line of patch.split('\n')) {
        if (line.startsWith('+++ b/')) {
          currentFile = line.slice(6);
          continue;
        }
        if (!line.startsWith('+') || line.startsWith('+++')) continue;
        if (/\.sql$/i.test(currentFile) || /\b(ALTER\s+TABLE|CREATE\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|ADD\s+COLUMN)\b/i.test(line)) {
          if (!/Test\.java$/i.test(currentFile)) addedSqlLines.push(line);
        }
        if (!/Test\.java$/i.test(currentFile)) {
          if (/(?:application|bootstrap)[^/]*\.(?:ya?ml|properties)$/i.test(currentFile) ||
            /(@(?:Nacos)?Value|@ConfigurationProperties|System\.getenv|environment\.getProperty|\$\{[A-Z][A-Z0-9_]{2,})/i.test(line)) {
            addedCfgLines.push(line);
          }
          if (/(@XxlJob|@RocketMQMessageListener|@RabbitListener|@KafkaListener|@Scheduled)/i.test(line)) {
            hasAsyncOrJob = true;
          }
          if (/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|\.save\(|\.saveAll\(|\.updateById\()/i.test(line)) {
            hasWriteLogic = true;
          }
        }
      }
    } catch { /* ignore transient git errors */ }
  }

  const sqlMeta = parseSqlMetadata(sqlFiles, addedSqlLines);
  const cfgMeta = parseConfigMetadata(configFiles, addedCfgLines, evidenceText);

  // Also check explicit evidence mentions for StarRocks/BI tables or DDL when diff wasn't reachable
  const evidenceSaysNoDdl = /(无\s*DDL|无需\s*SQL|无\s*SQL\s*变更|无数据库结构变更)/i.test(evidenceText);
  const evidenceSaysNeedsDdl = /(增量\s*DDL|需\s*DMS|索引\s*DDL|租户库\s*DDL|新增上下文表|环境\s*DDL.*未执行)/i.test(evidenceText);
  const evidenceMentionsStarRocks = /StarRocks|BI底表|som库6张表|6张BI底表/i.test(evidenceText);
  const evidenceMentionsFrontend = /(前端开发|前端节点|前端\s*APP|APP\s*前端|前端-PC|前端\s*\()/i.test(evidenceText);
  const evidenceSaysPureBackend = /纯后端需求无前端/i.test(evidenceText);

  const hasImplementedCode = hasNonEmptyDiff || (Array.isArray(item.steps)
    ? item.steps.some((s) => ['implement', 'deploy', 'curl'].includes(s.key) && s.status === 'done')
    : ['implement', 'deploy', 'curl'].some((k) => item.steps?.[k]?.status === 'done'));

  const mergedToProd = checkedDiffCount > 0 && emptyDiffCount === checkedDiffCount && hasImplementedCode;

  // 1. SQL / DMS judgment
  let sqlNeeded = sqlMeta.files.length > 0 || sqlMeta.tables.length > 0 || (evidenceSaysNeedsDdl && !evidenceSaysNoDdl);
  let sqlStatus = 'pending';
  let sqlNote = '';
  if (!hasImplementedCode && !sqlNeeded) {
    sqlStatus = 'pending';
    sqlNote = '尚未完成编码，待实现后复核是否涉及 DMS / SQL';
  } else if (sqlNeeded) {
    sqlStatus = 'pending';
    const fileList = sqlMeta.files.map((f) => f.split(':')[1] || f).join('、');
    const tblList = sqlMeta.tables.join('、');
    const idxList = sqlMeta.indexes.join('、');
    const bits = [];
    if (fileList) bits.push(`需先执行 DMS DDL：${fileList}`);
    else bits.push('需先执行 DMS DDL（见实现记录）');
    if (tblList) bits.push(`表 ${tblList}`);
    if (idxList) bits.push(`索引 ${idxList}`);
    if (sqlMeta.mergedSingleTicketHint) bits.push('已合并单条生产 DMS 工单');
    sqlNote = bits.join(' | ');
  } else if (evidenceMentionsStarRocks) {
    sqlNeeded = true;
    sqlStatus = 'pending';
    sqlNote = '无 MySQL DMS 变更，但需确认生产 StarRocks som 库 BI 底表已落地且有数据';
  } else {
    sqlStatus = 'na';
    sqlNote = mergedToProd
      ? '分支已合入 prod，无待执行 SQL/DDL'
      : '代码差异与实现记录均无 SQL/DDL 变更，无需提 DMS 工单';
  }

  // 2. Config / Env Vars judgment
  let configNeeded = cfgMeta.requiredVars.length > 0 || cfgMeta.optionalVars.length > 0 || cfgMeta.propKeys.length > 0;
  let configStatus = 'pending';
  let configNote = '';
  if (!hasImplementedCode && !configNeeded) {
    configStatus = 'pending';
    configNote = '尚未完成编码，待实现后复核环境变量与 Nacos 配置';
  } else if (cfgMeta.requiredVars.length > 0) {
    configStatus = 'pending';
    const reqNames = cfgMeta.requiredVars.map((v) => v.name).join('、');
    const optNames = cfgMeta.optionalVars.map((v) => `${v.name}(默认${v.defaultValue})`).join('、');
    configNote = `必查环境变量：${reqNames}${optNames ? ` | 可选(带默认值)：${optNames}` : ''}`;
  } else if (cfgMeta.optionalVars.length > 0) {
    configStatus = 'done';
    const optNames = cfgMeta.optionalVars.map((v) => `${v.name}(默认${v.defaultValue})`).join('、');
    configNote = `新增可选环境变量（已带默认值，按默认运行无需额外交配）：${optNames}`;
  } else if (cfgMeta.propKeys.length > 0) {
    configStatus = 'pending';
    configNote = `新增配置项：${cfgMeta.propKeys.slice(0, 4).join('、')}`;
  } else {
    configStatus = 'na';
    configNote = '无新增环境变量或 Nacos 配置';
  }

  // 3. Release Order judgment
  const repoNames = [...new Set([
    ...inspectedRepos.map((r) => r.repo),
    ...(item.repos || []).map(extractRepoBasename).filter(Boolean),
    ...(item.branches || []).map((b) => extractRepoBasename(b?.repo || b?.app)).filter(Boolean),
  ])];
  const hasFrontendDep = evidenceMentionsFrontend && !evidenceSaysPureBackend;
  const orderChain = [];
  if (sqlNeeded && !evidenceMentionsStarRocks) orderChain.push('先执行 DMS DDL');
  if (evidenceMentionsStarRocks) orderChain.push('确认 StarRocks 底表就绪');
  if (repoNames.includes('bi_adapter')) {
    orderChain.push('发 bi-adapter');
    for (const r of repoNames.filter((x) => x !== 'bi_adapter')) orderChain.push(`发 ${r}`);
  } else if (repoNames.length > 0) {
    orderChain.push(`发 ${repoNames.join(' + ')}`);
  }
  if (hasFrontendDep) orderChain.push('最后发前端');

  let orderNeeded = false;
  let orderStatus = 'na';
  let orderNote = '单服务独立发布，无特殊依赖顺序';
  if (!hasImplementedCode) {
    orderStatus = 'pending';
    orderNote = '待开发完成后确认多服务与前端发版顺序';
  } else if (repoNames.length > 1 || sqlNeeded || hasFrontendDep) {
    orderNeeded = true;
    orderStatus = (repoNames.length > 1 || sqlNeeded) ? 'pending' : 'done';
    orderNote = orderChain.join(' -> ');
  }

  // 4. Rollback judgment
  let rollbackStatus = 'done';
  let rollbackNote = '无库表破坏性变更，轻舟直接回滚上一稳定版本即可';
  if (!hasImplementedCode) {
    rollbackStatus = 'pending';
    rollbackNote = '待开发完成后评估回滚方案';
  } else if (sqlMeta.operations.includes('DROP COLUMN') || sqlMeta.operations.includes('INDEX')) {
    rollbackStatus = 'pending';
    rollbackNote = '涉及表结构/索引变更：应用可经轻舟回滚，需注意新列向后兼容及唯一索引回退策略';
  } else if (sqlNeeded && !evidenceMentionsStarRocks) {
    rollbackStatus = 'done';
    rollbackNote = '增量加列向后兼容旧版，应用异常可直接经轻舟回滚上一版本';
  }

  // 5. Post-release Prod Verify (Step 14) recommendation
  let needsProdVerify = false;
  let prodVerifyReason = '纯查询或小范围兼容逻辑，上线后可按需免检';
  if (sqlNeeded && !evidenceMentionsStarRocks) {
    needsProdVerify = true;
    prodVerifyReason = sqlMeta.indexes.length
      ? `上线后经 DMS 只读核验表结构与索引（${sqlMeta.indexes.join('、')}），并在 Grafana 确认无写入/查询异常`
      : '上线后经 DMS 只读抽检新字段写入正常，并在 Grafana 确认无报错';
  } else if (evidenceMentionsStarRocks || hasExternalBiOrSr) {
    needsProdVerify = true;
    prodVerifyReason = '上线后在生产验证 StarRocks / BI 查询无 Unknown table 或 500，核对汇总数据与原报表一致';
  } else if (hasAsyncOrJob || /性能优化|线程池|导出性能/i.test(item.title)) {
    needsProdVerify = true;
    prodVerifyReason = '上线后通过 Grafana 巡检接口耗时、内存与异步任务/BI 调用错误率';
  } else if (hasWriteLogic && hasControllerOrApi) {
    needsProdVerify = false;
    prodVerifyReason = '常规业务改造，如无需专门核数可在上线后直接标记免检';
  }

  return {
    requirementId: item.id,
    title: item.title,
    version: item.version,
    versions: requirementVersions(item),
    analyzedAt: at,
    hasImplementedCode,
    mergedToProd,
    inspectedRepos,
    changedFileCount: changedFiles.length,
    sql: {
      needed: sqlNeeded,
      status: sqlStatus,
      note: sqlNote,
      files: sqlMeta.files,
      fileDetails: sqlFileDetails,
      tables: sqlMeta.tables,
      indexes: sqlMeta.indexes,
      indexDefs: sqlMeta.indexDefs,
      mergedSingleTicketHint: sqlMeta.mergedSingleTicketHint,
    },
    config: {
      needed: configNeeded,
      requiredCount: cfgMeta.requiredVars.length,
      optionalCount: cfgMeta.optionalVars.length,
      status: configStatus,
      note: configNote,
      envVars: cfgMeta.envVars,
    },
    order: {
      needed: orderNeeded,
      status: orderStatus,
      note: orderNote,
    },
    rollback: {
      status: rollbackStatus,
      note: rollbackNote,
    },
    prodVerify: {
      recommended: needsProdVerify,
      note: prodVerifyReason,
    },
    conflicts: [],
  };
}

export function detectIterationDdlConflicts(analyses) {
  // Group by version + table name across distinct requirements
  const byVersionTable = new Map();
  for (const a of analyses) {
    const aVersions = Array.isArray(a.versions) && a.versions.length ? a.versions : [a.version];
    for (const ver of aVersions) {
      for (const table of a.sql?.tables || []) {
        const key = `${ver}::${table}`;
        if (!byVersionTable.has(key)) byVersionTable.set(key, []);
        if (!byVersionTable.get(key).some((existing) => existing.requirementId === a.requirementId)) {
          byVersionTable.get(key).push(a);
        }
      }
    }
  }
  const conflicts = [];
  for (const [key, list] of byVersionTable.entries()) {
    if (list.length < 2) continue;
    const [version, table] = key.split('::');
    const sharedIndexes = [];
    const idxCounts = new Map();
    for (const item of list) {
      for (const idx of item.sql.indexes || []) {
        idxCounts.set(idx, (idxCounts.get(idx) || 0) + 1);
      }
    }
    for (const [idx, count] of idxCounts.entries()) {
      if (count >= 2) sharedIndexes.push(idx);
    }
    const indexDefMismatch = sharedIndexes.some((idx) => {
      const defs = new Set();
      for (const item of list) {
        for (const d of item.sql?.indexDefs?.[idx] || []) defs.add(d);
      }
      return defs.size > 1;
    });
    const allMergedSingleTicket = list.every((item) => Boolean(item.sql?.mergedSingleTicketHint));
    if (!indexDefMismatch && allMergedSingleTicket) continue;
    const reqNames = list.map((a) => `#${a.requirementId} ${a.title}`).join(' 与 ');
    const message = sharedIndexes.length
      ? `同迭代(SOM-${version})跨需求 DDL 冲突：${reqNames} 同时修改表 ${table} 及同一索引 ${sharedIndexes.join('、')}，请务必确认 DMS 执行顺序或合并单条工单！`
      : `同迭代(SOM-${version})跨需求 DDL 提醒：${reqNames} 同时修改表 ${table}，请合并或确认 DMS 执行顺序。`;
    const conflict = {
      version,
      table,
      indexes: sharedIndexes,
      requirementIds: list.map((a) => a.requirementId),
      message,
    };
    conflicts.push(conflict);
    for (const a of list) {
      a.conflicts.push(message);
    }
  }
  return conflicts;
}

export async function analyzeAndApplyReleasePrep(store, {
  id = null,
  version = 'all',
  apply = true,
  overwrite = false,
  workspaceRoot = getProfile().workspaceRoot,
  at = new Date().toISOString(),
} = {}) {
  const allItems = store.list().filter(isInIteration);
  let targetItems;
  let peerItems;
  if (id) {
    const target = allItems.find((i) => i.id === id);
    if (!target) throw new Error(`未找到需求 ${id}`);
    targetItems = [target];
    // Also inspect peers in the same iteration so cross-requirement DDL conflicts are caught even on single-item scan!
    const targetVersions = requirementVersions(target);
    peerItems = allItems.filter((i) => requirementVersions(i).some((v) => targetVersions.includes(v)) && i.category !== 'completed' && !i.manualCompletion);
    if (!peerItems.some((i) => i.id === target.id)) peerItems.push(target);
  } else {
    targetItems = allItems
      .filter((i) => matchesIteration(i, version))
      .filter((i) => i.category !== 'completed' && !i.manualCompletion);
    peerItems = targetItems;
  }

  const analyses = [];
  for (const item of peerItems) {
    analyses.push(await analyzeRequirementReleasePrep(item, { workspaceRoot, at }));
  }
  const conflicts = detectIterationDdlConflicts(analyses);
  const byId = new Map(analyses.map((a) => [a.requirementId, a]));

  const results = [];
  for (const item of targetItems) {
    const analysis = byId.get(item.id);
    if (!analysis) continue;
    let updated = null;
    if (apply && analysis.hasImplementedCode) {
      const existing = item.releaseMeta || {};
      const patch = {
        analysis: {
          analyzedAt: analysis.analyzedAt,
          mergedToProd: analysis.mergedToProd,
          sqlNeeded: analysis.sql.needed,
          configNeeded: analysis.config.needed,
          configRequiredCount: analysis.config.requiredCount,
          orderNeeded: analysis.order.needed,
          prodVerifyRecommended: analysis.prodVerify.recommended,
          conflicts: analysis.conflicts,
          tables: analysis.sql.tables,
          indexes: analysis.sql.indexes,
          sqlFiles: analysis.sql.fileDetails || [],
          repos: (analysis.inspectedRepos || []).map((r) => ({ repo: r.repo, branch: r.ref })),
          envVars: analysis.config.envVars.map((v) => v.optional ? `${v.name}=${v.defaultValue}` : `${v.name}(必填)`),
        },
      };
      const conflictSuffix = analysis.conflicts.length ? ` ⚠ ${analysis.conflicts[0]}` : '';
      if (overwrite || !existing.sqlCheck || existing.sqlCheck === 'pending') {
        patch.sqlCheck = analysis.sql.status;
        patch.sqlNote = (analysis.sql.note + conflictSuffix).slice(0, 320);
      }
      if (overwrite || !existing.configCheck || existing.configCheck === 'pending') {
        patch.configCheck = analysis.config.status;
        patch.configNote = analysis.config.note.slice(0, 320);
      }
      if (overwrite || !existing.orderCheck || existing.orderCheck === 'pending') {
        patch.orderCheck = analysis.order.status;
        patch.orderNote = analysis.order.note.slice(0, 320);
      }
      if (overwrite || !existing.rollbackCheck || existing.rollbackCheck === 'pending') {
        patch.rollbackCheck = analysis.rollback.status;
        patch.rollbackNote = analysis.rollback.note.slice(0, 320);
      }
      if (overwrite || existing.needsProdVerify === undefined || existing.needsProdVerify === null || !existing.prodVerifyNote) {
        if (analysis.prodVerify.recommended) {
          patch.needsProdVerify = true;
          if (overwrite || !existing.prodVerifyNote) {
            patch.prodVerifyNote = analysis.prodVerify.note.slice(0, 320);
          }
        }
      }
      updated = updateReleaseMeta(store, item.id, patch, { at });
    }
    results.push({ analysis, applied: Boolean(updated), item: updated });
  }

  return {
    analyzedAt: at,
    count: results.length,
    conflicts,
    results,
  };
}
