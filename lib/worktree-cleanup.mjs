import { execFile } from 'node:child_process';
import { getProfile } from './profile.mjs';
import { existsSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function canonicalPath(value) {
  const abs = resolve(String(value));
  try { return realpathSync(abs); } catch { return abs; }
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
  return stdout.trim();
}

function parseWorktreeList(raw) {
  const blocks = String(raw || '').split(/\n\n+/).filter(Boolean);
  const result = [];
  for (const block of blocks) {
    const entry = { path: null, branch: null, head: null, bare: false };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) entry.path = canonicalPath(line.slice('worktree '.length).trim());
      else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch refs/heads/')) entry.branch = line.slice('branch refs/heads/'.length).trim();
      else if (line === 'bare') entry.bare = true;
    }
    if (entry.path) result.push(entry);
  }
  return result;
}

async function isBranchMergedIntoBase(repoDir, branchName, baseHint) {
  const candidates = [
    baseHint ? `origin/${baseHint}` : null,
    baseHint || null,
    'origin/prod',
    'origin/master',
    'origin/main',
    'prod',
    'master',
    'main',
  ].filter(Boolean);
  for (const ref of [...new Set(candidates)]) {
    try {
      await git(repoDir, ['rev-parse', '--verify', '--quiet', ref]);
      await git(repoDir, ['merge-base', '--is-ancestor', branchName, ref]);
      return { merged: true, mergedInto: ref };
    } catch { /* Try next ref. */ }
  }
  return { merged: false, mergedInto: null };
}

function collectRepoContexts(item, workspaceRoot) {
  const byName = new Map();
  for (const repoPath of item.repos || []) {
    const abs = resolve(String(repoPath));
    const name = basename(abs);
    if (!byName.has(name)) byName.set(name, { repo: name, repoDir: abs, branches: [] });
  }
  for (const raw of item.branches || []) {
    const b = typeof raw === 'string' ? { name: raw } : (raw || {});
    if (!b.name) continue;
    let name = b.repo ? basename(String(b.repo)) : null;
    if (!name && byName.size === 1) name = [...byName.keys()][0];
    if (!name) continue;
    const repoDir = b.repo && String(b.repo).startsWith('/')
      ? resolve(String(b.repo))
      : (byName.get(name)?.repoDir || (workspaceRoot ? resolve(workspaceRoot, name) : null));
    if (!byName.has(name)) byName.set(name, { repo: name, repoDir, branches: [] });
    byName.get(name).branches.push({
      name: String(b.name).trim(),
      base: b.base ? String(b.base).trim() : null,
      iteration: b.iteration ? String(b.iteration).trim() : null,
      worktree: b.worktree ? canonicalPath(String(b.worktree)) : null,
    });
  }
  return [...byName.values()];
}

export async function scanCleanupCandidates(item, { workspaceRoot = getProfile().workspaceRoot } = {}) {
  const contexts = collectRepoContexts(item, workspaceRoot);
  const worktrees = [];
  const branches = [];
  const skipped = [];

  for (const ctx of contexts) {
    if (!ctx.repoDir || !existsSync(ctx.repoDir)) continue;
    let mainTop;
    let list;
    try {
      mainTop = resolve(await git(ctx.repoDir, ['rev-parse', '--show-toplevel']));
      list = parseWorktreeList(await git(ctx.repoDir, ['worktree', 'list', '--porcelain']));
    } catch {
      continue;
    }
    const primaryWorktreePath = list[0]?.path || mainTop;

    for (const b of ctx.branches) {
      // Find any linked worktree checked out to this branch or matching recorded worktree path
      const wt = list.find((entry) => entry.path !== primaryWorktreePath && (
        (b.worktree && entry.path === b.worktree) || entry.branch === b.name
      ));

      let branchExists = false;
      try {
        await git(mainTop, ['show-ref', '--verify', '--quiet', `refs/heads/${b.name}`]);
        branchExists = true;
      } catch { /* Branch may already be deleted locally. */ }

      const mergeTarget = b.iteration || b.base;
      const mergeCheck = branchExists
        ? await isBranchMergedIntoBase(mainTop, b.name, mergeTarget)
        : { merged: false, mergedInto: null };

      if (wt) {
        let dirtyCount = 0;
        try {
          const porcelain = await git(wt.path, ['status', '--porcelain']);
          dirtyCount = porcelain ? porcelain.split('\n').filter(Boolean).length : 0;
        } catch {
          dirtyCount = -1;
        }
        const safe = dirtyCount === 0 && mergeCheck.merged;
        worktrees.push({
          repo: ctx.repo,
          repoDir: primaryWorktreePath,
          path: wt.path,
          branch: wt.branch || b.name,
          dirtyCount,
          merged: mergeCheck.merged,
          mergedInto: mergeCheck.mergedInto,
          safeToClean: safe,
          reason: dirtyCount !== 0
            ? `存在 ${dirtyCount < 0 ? '未知' : dirtyCount} 处未提交改动，禁止自动清理`
            : (!mergeCheck.merged ? '尚未合入目标分支，建议先核对再手动处理' : `已合入 ${mergeCheck.mergedInto} 且工作区干净`),
        });
      } else if (branchExists) {
        const checkedOutInPrimary = list.some((entry) => entry.path === primaryWorktreePath && entry.branch === b.name);
        if (checkedOutInPrimary) {
          skipped.push({ repo: ctx.repo, branch: b.name, reason: '当前主仓库正检出此分支，跳过自动删除' });
        } else {
          branches.push({
            repo: ctx.repo,
            repoDir: primaryWorktreePath,
            branch: b.name,
            merged: mergeCheck.merged,
            mergedInto: mergeCheck.mergedInto,
            safeToClean: mergeCheck.merged,
            reason: mergeCheck.merged ? `已合入 ${mergeCheck.mergedInto}，可安全删除本地分支` : '尚未合入基线/迭代分支，跳过自动删除',
          });
        }
      }
    }
  }

  return {
    requirementId: item.id,
    checkedAt: new Date().toISOString(),
    worktrees,
    branches,
    skipped,
    safeCount: worktrees.filter((w) => w.safeToClean).length + branches.filter((b) => b.safeToClean).length,
  };
}

export async function executeWorktreeCleanup(item, { worktrees: targetWorktrees = [], branches: targetBranches = [], workspaceRoot = getProfile().workspaceRoot } = {}) {
  // Always re-scan immediately before deleting so stale scan results can never remove dirty/unmerged work.
  const fresh = await scanCleanupCandidates(item, { workspaceRoot });
  const wantWorktrees = new Set(targetWorktrees.map((p) => canonicalPath(String(p))));
  const wantBranches = new Set(targetBranches.map((b) => String(b)));
  const cleanedWorktrees = [];
  const cleanedBranches = [];
  const errors = [];

  const hasExplicitTargets = wantWorktrees.size > 0 || wantBranches.size > 0;
  for (const wt of fresh.worktrees) {
    if (hasExplicitTargets && !wantWorktrees.has(wt.path)) continue;
    if (!wt.safeToClean) {
      errors.push(`${wt.path}: ${wt.reason}`);
      continue;
    }
    try {
      await git(wt.repoDir, ['worktree', 'remove', wt.path]);
      cleanedWorktrees.push({ repo: wt.repo, path: wt.path, branch: wt.branch || '' });
      // Also safely delete the merged local branch with -d (never -D)
      if (wt.branch) {
        try {
          await git(wt.repoDir, ['branch', '-d', wt.branch]);
          cleanedBranches.push({ repo: wt.repo, branch: wt.branch });
        } catch { /* Leave branch if git -d refuses. */ }
      }
    } catch (error) {
      errors.push(`${wt.path}: ${error.message}`);
    }
  }

  for (const br of fresh.branches) {
    if (hasExplicitTargets && !wantBranches.has(br.branch)) continue;
    if (!br.safeToClean) {
      errors.push(`${br.branch}: ${br.reason}`);
      continue;
    }
    try {
      await git(br.repoDir, ['branch', '-d', br.branch]);
      cleanedBranches.push({ repo: br.repo, branch: br.branch });
    } catch (error) {
      errors.push(`${br.branch}: ${error.message}`);
    }
  }

  return {
    requirementId: item.id,
    cleanedAt: new Date().toISOString(),
    cleanedWorktrees,
    cleanedBranches,
    errors,
  };
}
