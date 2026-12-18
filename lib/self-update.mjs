import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { buildCrossPlatformEnv, isWindows } from './platform.mjs';

const execFileAsync = promisify(execFile);

const REBUILD_PATTERNS = [
  /^(?:workbench\/)?native\/MenuBar\//,
  /^(?:workbench\/)?lib\/workflow\.mjs$/,
  /^(?:workbench\/)?scripts\/build-menubar\.sh$/,
];

async function defaultExec(file, args, options = {}) {
  return execFileAsync(file, args, {
    timeout: 20000,
    maxBuffer: 2 * 1024 * 1024,
    env: buildCrossPlatformEnv(),
    ...options,
  });
}

export function defaultUpdateStatusPath(rootDir = process.cwd()) {
  return join(rootDir, '.local/menu-bar/update-status.json');
}

export function defaultUpdateLogPath(rootDir = process.cwd()) {
  return join(rootDir, '.local/menu-bar/self-update.log');
}

export function analyzeChangedFiles(files = [], { platform = process.platform } = {}) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  const needsRebuildApp = !isWindows(platform) && list.some((file) => REBUILD_PATTERNS.some((re) => re.test(file)));
  const needsNpmInstall = list.some((file) => /^(?:workbench\/)?package(?:-lock)?\.json$/.test(file));
  return { needsRebuildApp, needsNpmInstall, changedCount: list.length };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readSelfUpdateStatus(rootDir = process.cwd(), { statusPath = defaultUpdateStatusPath(rootDir), pidCheck = isPidAlive } = {}) {
  if (!existsSync(statusPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(statusPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.status === 'running' && parsed.pid && !pidCheck(parsed.pid)) {
      return {
        ...parsed,
        status: 'failed',
        step: 'interrupted',
        message: '上次更新进程意外中断，可重新点击「一键更新」重试。',
      };
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function checkWorkbenchUpdate({
  rootDir = process.cwd(),
  branch = process.env.WORKBENCH_BRANCH || 'main',
  fetchRemote = true,
  platform = process.platform,
  execFn = defaultExec,
} = {}) {
  const checkedAt = new Date().toISOString();
  const git = (args) => execFn('git', args, { cwd: rootDir, timeout: 15000 });

  if (fetchRemote) {
    await git(['fetch', 'origin', branch]);
  }

  const [
    branchRes,
    localRes,
    remoteRes,
    behindRes,
    aheadRes,
    statusRes,
  ] = await Promise.all([
    git(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => ({ stdout: '' })),
    git(['rev-parse', '--short', 'HEAD']),
    git(['rev-parse', '--short', `origin/${branch}`]),
    git(['rev-list', '--count', `HEAD..origin/${branch}`]),
    git(['rev-list', '--count', `origin/${branch}..HEAD`]),
    git(['status', '--porcelain']),
  ]);

  const currentBranch = branchRes.stdout.trim() || 'HEAD';
  const currentCommit = localRes.stdout.trim();
  const remoteCommit = remoteRes.stdout.trim();
  const behindCount = Number.parseInt(behindRes.stdout.trim(), 10) || 0;
  const aheadCount = Number.parseInt(aheadRes.stdout.trim(), 10) || 0;
  const dirtyLines = statusRes.stdout.trim() ? statusRes.stdout.trim().split('\n').filter(Boolean) : [];
  const dirty = dirtyLines.length > 0;

  let commits = [];
  let changedFiles = [];
  if (behindCount > 0) {
    const [logRes, diffRes] = await Promise.all([
      git(['log', '--oneline', '-n', '8', `HEAD..origin/${branch}`]),
      git(['diff', '--name-only', `HEAD..origin/${branch}`]),
    ]);
    commits = logRes.stdout.trim() ? logRes.stdout.trim().split('\n').filter(Boolean) : [];
    changedFiles = diffRes.stdout.trim() ? diffRes.stdout.trim().split('\n').filter(Boolean) : [];
  }

  const impact = analyzeChangedFiles(changedFiles, { platform });
  const updateAvailable = behindCount > 0;
  const canFastForward = !dirty && currentBranch === branch && aheadCount === 0;

  let summary;
  if (!updateAvailable) {
    summary = `当前已是最新版本（${currentCommit}）。`;
  } else if (dirty) {
    summary = `远端有 ${behindCount} 个新提交（${currentCommit} → ${remoteCommit}），但本地有 ${dirtyLines.length} 项未提交修改，请先处理后再更新。`;
  } else if (aheadCount > 0) {
    summary = `远端有 ${behindCount} 个新提交，但本地也领先 ${aheadCount} 个提交，无法自动快进，请手动合并。`;
  } else {
    summary = impact.needsRebuildApp
      ? `发现 ${behindCount} 个新提交（${currentCommit} → ${remoteCommit}），本次含界面/流程更新，将自动重编并重启工作台（约 20 秒）。`
      : `发现 ${behindCount} 个新提交（${currentCommit} → ${remoteCommit}），仅更新后台逻辑，将 3 秒热重启生效（不改 App 签名）。`;
  }

  return {
    checkedAt,
    branch,
    currentBranch,
    currentCommit,
    remoteCommit,
    behindCount,
    aheadCount,
    updateAvailable,
    dirty,
    dirtySample: dirtyLines.slice(0, 6).map((l) => l.trim()),
    canFastForward,
    needsRebuildApp: impact.needsRebuildApp,
    needsNpmInstall: impact.needsNpmInstall,
    commits,
    summary,
    lastRun: readSelfUpdateStatus(rootDir),
  };
}

export async function startSelfUpdate({
  rootDir = process.cwd(),
  branch = process.env.WORKBENCH_BRANCH || 'main',
  force = false,
  platform = process.platform,
  installApp = process.env.WORKBENCH_APP_PATH || join(homedir(), 'Applications/迭代工作台.app'),
  execFn = defaultExec,
  spawnFn = spawn,
  pidCheck = isPidAlive,
} = {}) {
  const statusPath = defaultUpdateStatusPath(rootDir);
  const logPath = defaultUpdateLogPath(rootDir);
  const existing = readSelfUpdateStatus(rootDir, { statusPath, pidCheck });
  if (existing?.status === 'running') {
    return {
      accepted: false,
      alreadyRunning: true,
      status: existing,
      message: existing.message || '已有更新任务正在执行中，请稍候。',
    };
  }

  const check = await checkWorkbenchUpdate({ rootDir, branch, fetchRemote: true, platform, execFn });
  if (check.dirty) {
    throw new Error(`工作台仓库存在 ${check.dirtySample.length} 项未提交修改，为防覆盖已取消更新（可先 git status 核对）。`);
  }
  if (check.currentBranch !== branch) {
    throw new Error(`当前位于分支 ${check.currentBranch}（非 ${branch}），请切回 ${branch} 后再一键更新。`);
  }
  if (check.aheadCount > 0) {
    throw new Error(`本地领先远端 ${check.aheadCount} 个提交，无法自动 fast-forward，请先推送或手动合并。`);
  }
  if (!check.updateAvailable && !force) {
    return {
      accepted: false,
      upToDate: true,
      check,
      message: check.summary,
    };
  }

  const win = isWindows(platform);
  const scriptPath = join(rootDir, win ? 'scripts/self-update.ps1' : 'scripts/self-update.sh');
  if (!existsSync(scriptPath)) {
    throw new Error(`未找到自更新脚本：${scriptPath}`);
  }

  const command = win ? 'powershell.exe' : 'zsh';
  const args = win
    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath, '-Branch', branch, ...(force ? ['-Force'] : [])]
    : [scriptPath, '--branch', branch, '--app', installApp, ...(force ? ['--force'] : [])];

  mkdirSync(join(rootDir, '.local/menu-bar'), { recursive: true, mode: 0o700 });
  const initialStatus = {
    status: 'running',
    step: 'starting',
    message: win
      ? `正在拉取 ${check.behindCount} 个新提交并重启本地工作台服务…`
      : (force
        ? '已启动强制重编与更新，请稍候…'
        : (check.needsRebuildApp
          ? `正在更新 ${check.behindCount} 个提交并重编菜单栏应用，完成后将自动重启…`
          : `正在热更新 ${check.behindCount} 个提交并重启后台执行桥…`)),
    fromCommit: check.currentCommit,
    toCommit: check.remoteCommit,
    pid: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    rebuiltApp: false,
    restartedAgent: false,
    updatedDeps: false,
    logPath,
  };

  const child = spawnFn(command, args, {
    cwd: rootDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: buildCrossPlatformEnv(process.env, { platform }),
  });
  initialStatus.pid = child?.pid || null;
  writeFileSync(statusPath, JSON.stringify(initialStatus, null, 2), { mode: 0o600 });
  child?.unref?.();

  return {
    accepted: true,
    check,
    status: initialStatus,
    message: initialStatus.message,
  };
}
