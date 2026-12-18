import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { deriveRequirementState } from './workflow.mjs';
import { getProfile } from './profile.mjs';

const execFileAsync = promisify(execFile);

function normalizeRepoEntries(item) {
  const map = new Map();
  const upsert = (name, patch) => {
    const key = basename(String(name || '').trim());
    if (!key) return;
    const prev = map.get(key) || { repo: key, explicitPath: null, expectedBranch: null, iterationBranch: null };
    map.set(key, {
      repo: key,
      explicitPath: patch.explicitPath || prev.explicitPath,
      expectedBranch: patch.expectedBranch || prev.expectedBranch,
      iterationBranch: patch.iterationBranch || prev.iterationBranch,
    });
  };

  for (const entry of item.repos || []) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      upsert(trimmed, { explicitPath: isAbsolute(trimmed) ? trimmed : null });
    } else if (entry && typeof entry === 'object') {
      const name = entry.name || (entry.path ? basename(entry.path) : '');
      const expected = entry.branch || entry.observedBranch || null;
      upsert(name, {
        explicitPath: entry.worktree || entry.path || null,
        expectedBranch: expected,
      });
    }
  }

  const ctx = item.deliveryContext || {};
  if (ctx.repo) {
    upsert(ctx.repo, {
      explicitPath: ctx.worktree || (isAbsolute(String(ctx.repo)) ? ctx.repo : null),
      expectedBranch: ctx.featureBranch || ctx.featureBranchName || null,
      iterationBranch: ctx.iterationBranch || ctx.iterationBranchName || null,
    });
  }

    for (const branch of item.branches || []) {
    if (!branch || typeof branch !== 'object') continue;
    const name = branch.repo || (branch.worktree ? basename(branch.worktree) : '');
    if (!name) continue;
    upsert(name, {
      explicitPath: branch.worktree || (branch.repo && isAbsolute(branch.repo) ? branch.repo : null),
      expectedBranch: branch.name || null,
      iterationBranch: branch.iteration || branch.iterationName || null,
    });
  }

  return [...map.values()];
}

function findMatchingWorktree(worktreesRoots, requirementId, repoName) {
  const roots = Array.isArray(worktreesRoots) ? worktreesRoots : [worktreesRoots];
  if (!requirementId || !/^\d{6,20}$/.test(requirementId)) return null;
  for (const worktreesRoot of roots) {
    if (!worktreesRoot || !existsSync(worktreesRoot)) continue;
    let entries;
    try { entries = readdirSync(worktreesRoot); } catch { continue; }
    for (const dir of entries) {
      if (!dir.includes(requirementId)) continue;
      const candidate = join(worktreesRoot, dir, repoName);
      try {
        if (statSync(candidate).isDirectory()) return candidate;
      } catch { /* ignore */ }
    }
  }
  return null;
}

function discoverAllRequirementWorktrees(worktreesRoots, requirementId) {
  const roots = Array.isArray(worktreesRoots) ? worktreesRoots : [worktreesRoots];
  if (!requirementId || !/^\d{6,20}$/.test(String(requirementId))) return [];
  const found = [];
  const seen = new Set();
  for (const worktreesRoot of roots) {
    if (!worktreesRoot || !existsSync(worktreesRoot)) continue;
    let dirs;
    try { dirs = readdirSync(worktreesRoot); } catch { continue; }
    for (const dir of dirs) {
      if (!dir.includes(String(requirementId))) continue;
      const reqDir = join(worktreesRoot, dir);
      let subRepos;
      try { subRepos = readdirSync(reqDir); } catch { continue; }
      for (const repoName of subRepos) {
        if (seen.has(repoName) || repoName.startsWith('.')) continue;
        const candidate = join(reqDir, repoName);
        try {
          if (statSync(candidate).isDirectory() && existsSync(join(candidate, '.git'))) {
            seen.add(repoName);
            found.push({ repo: repoName, path: candidate });
          }
        } catch { /* ignore */ }
      }
    }
  }
  return found;
}

async function runGit(cwd, args, timeout = 4000) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, timeout, maxBuffer: 256 * 1024 });
    return { ok: true, stdout: stdout.trimEnd() };
  } catch (error) {
    return { ok: false, stdout: (error.stdout || '').trimEnd(), stderr: (error.stderr || error.message || '').trim() };
  }
}

async function inspectOneRepo(entry, { requirementId, workspaceRoot, worktreesRoot }) {
  const warnings = [];
  const errors = [];

  let path = null;
  let pathSource = 'workspace';
  if (entry.explicitPath && existsSync(entry.explicitPath)) {
    path = entry.explicitPath;
    pathSource = 'recorded';
  } else {
    const discovered = findMatchingWorktree(worktreesRoot, requirementId, entry.repo);
    if (discovered) {
      path = discovered;
      pathSource = 'worktree';
    } else if (entry.explicitPath) {
      path = entry.explicitPath;
      pathSource = 'recorded_missing';
    } else {
      path = join(workspaceRoot, entry.repo);
      pathSource = 'workspace';
    }
  }

  const exists = Boolean(path && existsSync(path));
  if (!exists) {
    errors.push(`目录不存在：${path}`);
    return {
      repo: entry.repo,
      path,
      pathSource,
      exists: false,
      isGitRepo: false,
      expectedBranch: entry.expectedBranch,
      currentBranch: null,
      detached: false,
      head: null,
      trackedDirty: 0,
      untracked: 0,
      dirtySample: [],
      status: 'error',
      warnings,
      errors,
    };
  }

  const inside = await runGit(path, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    errors.push('目录不是有效的 Git 仓库');
    return {
      repo: entry.repo,
      path,
      pathSource,
      exists: true,
      isGitRepo: false,
      expectedBranch: entry.expectedBranch,
      currentBranch: null,
      detached: false,
      head: null,
      trackedDirty: 0,
      untracked: 0,
      dirtySample: [],
      status: 'error',
      warnings,
      errors,
    };
  }

  const [branchRes, headRes, statusRes] = await Promise.all([
    runGit(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    runGit(path, ['rev-parse', '--short', 'HEAD']),
    runGit(path, ['status', '--porcelain']),
  ]);

  const detached = !branchRes.ok || !branchRes.stdout.trim();
  const currentBranch = detached ? null : branchRes.stdout.trim();
  const head = headRes.ok ? headRes.stdout.trim() : null;

  const lines = statusRes.ok && statusRes.stdout ? statusRes.stdout.split('\n').filter(Boolean) : [];
  let trackedDirty = 0;
  let untracked = 0;
  for (const line of lines) {
    if (line.startsWith('??')) untracked++;
    else trackedDirty++;
  }
  const dirtySample = lines.slice(0, 5).map(line => line.trim());

  const expected = entry.expectedBranch?.trim() || null;
  if (expected && expected !== 'detached') {
    if (detached) {
      errors.push(`当前处于游离 HEAD（${head || 'unknown'}），预期分支 ${expected}`);
    } else if (currentBranch !== expected) {
      errors.push(`分支不匹配：当前 ${currentBranch}，预期 ${expected}`);
    }
  } else if (expected === 'detached') {
    if (!detached) {
      warnings.push(`当前在分支 ${currentBranch}，记录为游离 HEAD`);
    } else {
      warnings.push(`当前处于游离 HEAD（${head || 'unknown'}），尚未绑定命名分支`);
    }
  } else {
    if (detached) {
      warnings.push(`未记录预期分支，且当前处于游离 HEAD（${head || 'unknown'}）`);
    } else {
      const branchReq = currentBranch.match(/R(\d{6,20})/);
      if (branchReq && requirementId && branchReq[1] !== requirementId) {
        errors.push(`当前分支属于其他需求 #${branchReq[1]}（${currentBranch}），切勿直接修改`);
      } else if (!(branchReq && requirementId && branchReq[1] === requirementId)) {
        warnings.push(`未记录预期需求分支，当前在 ${currentBranch}`);
      }
    }
  }

  if (trackedDirty > 0 || untracked > 0) {
    const parts = [];
    if (trackedDirty > 0) parts.push(`${trackedDirty} 个已跟踪改动`);
    if (untracked > 0) parts.push(`${untracked} 个未跟踪文件`);
    warnings.push(`存在未提交改动：${parts.join('、')}`);
  }

  const status = errors.length ? 'error' : warnings.length ? 'warn' : 'ok';
  return {
    repo: entry.repo,
    path,
    pathSource,
    exists: true,
    isGitRepo: true,
    expectedBranch: expected,
    currentBranch,
    detached,
    head,
    trackedDirty,
    untracked,
    dirtySample,
    status,
    warnings,
    errors,
  };
}

export async function runRepoPreflight(item, options = {}) {
  const workspaceRoot = options.workspaceRoot || getProfile().workspaceRoot;
  const worktreesRoot = options.worktreesRoot ?? [
    join(workspaceRoot, '.worktrees'),
    join(workspaceRoot, '.iteration-worktrees'),
    join(homedir(), '.codex', 'worktrees'),
  ];
  const checkedAt = new Date().toISOString();
  const entries = normalizeRepoEntries(item || {});
  // 自动发现 .worktrees/<requirementId>/ 下的全部隔离仓库（含前后端如 erp-mall + xlb_som_web）
  const discoveredWts = discoverAllRequirementWorktrees(worktreesRoot, item?.id);
  if (discoveredWts.length) {
    const byName = new Map(entries.map((e) => [e.repo, e]));
    for (const wt of discoveredWts) {
      const existing = byName.get(wt.repo);
      if (existing) {
        if (!existing.explicitPath) existing.explicitPath = wt.path;
      } else {
        const nextEntry = { repo: wt.repo, explicitPath: wt.path, expectedBranch: null, iterationBranch: null };
        entries.push(nextEntry);
        byName.set(wt.repo, nextEntry);
      }
    }
  }

  const derived = item?.derived || (item ? deriveRequirementState(item) : null);
  const focusStepNumber = derived?.focusStepNumber ?? null;
  const focusStepKey = derived?.focusStepKey ?? null;
  const codeStageStarted = focusStepNumber != null && focusStepNumber >= 5;

  if (!entries.length) {
    return {
      requirementId: item?.id || null,
      status: 'empty',
      checkedAt,
      focusStepKey,
      focusStepNumber,
      shouldPromptBeforeContinue: codeStageStarted,
      summary: codeStageStarted
        ? '已进入开发/验证阶段但尚未登记代码仓库与需求分支，继续前建议先核对涉及服务。'
        : '当前处于需求澄清/文档阶段，尚未登记代码仓库与需求分支。',
      repos: [],
    };
  }

  const repos = await Promise.all(
    entries.map(entry => inspectOneRepo(entry, { requirementId: item.id, workspaceRoot, worktreesRoot }))
  );

  const errorCount = repos.filter(repo => repo.status === 'error').length;
  const warnCount = repos.filter(repo => repo.status === 'warn').length;
  const status = errorCount > 0 ? 'error' : warnCount > 0 ? 'warn' : 'ok';

  let summary;
  if (status === 'ok') {
    summary = `全部 ${repos.length} 个服务目录、分支与工作区状态正常。`;
  } else if (status === 'error') {
    summary = `${errorCount}/${repos.length} 个服务存在目录或分支异常${warnCount ? `，另 ${warnCount} 个需留意` : ''}。`;
  } else {
    summary = `${warnCount}/${repos.length} 个服务存在未提交改动或分支待核对。`;
  }

  return {
    requirementId: item.id,
    status,
    checkedAt,
    focusStepKey,
    focusStepNumber,
    shouldPromptBeforeContinue: status === 'error' || status === 'warn',
    summary,
    repos,
  };
}
