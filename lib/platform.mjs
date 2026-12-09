import { chmodSync, existsSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export function isWindows(platform = process.platform) {
  return platform === 'win32';
}

export function defaultBinDirs({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (isWindows(platform)) {
    const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');
    const localAppData = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return [
      join(appData, 'npm'),
      join(home, '.npm-global'),
      join(home, '.npm-global', 'bin'),
      join(home, '.local', 'bin'),
      join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      join(localAppData, 'Programs', 'Qoder'),
      join(localAppData, 'Programs', 'Qoder', 'resources', 'app', 'bin'),
    ];
  }
  return [
    join(home, '.npm-global', 'bin'),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
}

export function buildCrossPlatformEnv(env = process.env, {
  extraDirs = [],
  platform = process.platform,
  home = homedir(),
} = {}) {
  const sep = isWindows(platform) ? ';' : delimiter;
  const pathKey = Object.keys(env || {}).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const existing = String(env?.[pathKey] || '')
    .split(sep)
    .map((p) => p.trim())
    .filter(Boolean);
  const dirs = [
    ...extraDirs.filter(Boolean),
    ...defaultBinDirs({ platform, env, home }),
    ...existing,
  ];
  const deduped = [];
  const seen = new Set();
  for (const dir of dirs) {
    const key = isWindows(platform) ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(dir);
  }
  const mergedPath = deduped.join(sep);
  return { ...env, [pathKey]: mergedPath, PATH: mergedPath };
}

export function resolveCliBinary(name, {
  env = process.env,
  envVar = null,
  extraCandidates = [],
  platform = process.platform,
  exists = existsSync,
  home = homedir(),
} = {}) {
  const win = isWindows(platform);
  const direct = envVar && env?.[envVar] ? String(env[envVar]).trim() : '';
  if (direct && exists(direct)) return direct;

  const extensions = win ? ['.cmd', '.exe', '.bat', ''] : [''];
  const candidates = [...extraCandidates.filter(Boolean)];
  const dirs = [
    ...defaultBinDirs({ platform, env, home }),
    ...String(env?.PATH || env?.Path || '').split(win ? ';' : delimiter).filter(Boolean),
  ];

  const seenDir = new Set();
  for (const dir of dirs) {
    const norm = win ? dir.toLowerCase() : dir;
    if (seenDir.has(norm)) continue;
    seenDir.add(norm);
    for (const ext of extensions) {
      candidates.push(join(dir, `${name}${ext}`));
    }
  }

  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate;
  }
  return null;
}

export function needsWindowsShell(binPath, platform = process.platform) {
  if (!isWindows(platform)) return false;
  return /\.(cmd|bat)$/i.test(String(binPath || '')) || !/[\\/]/.test(String(binPath || ''));
}

export function execOptionsForBinary(binPath, options = {}, { platform = process.platform } = {}) {
  const next = { ...options };
  if (needsWindowsShell(binPath, platform) && next.shell === undefined) {
    next.shell = true;
  }
  return next;
}

export function safeChmodSync(filePath, mode, platform = process.platform) {
  if (isWindows(platform)) return;
  try { chmodSync(filePath, mode); } catch { /* ignore on unsupported fs */ }
}

export async function safeChmod(filePath, mode, platform = process.platform) {
  if (isWindows(platform)) return;
  try { await chmod(filePath, mode); } catch { /* ignore on unsupported fs */ }
}
