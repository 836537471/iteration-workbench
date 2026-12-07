import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORKBENCH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_WORKSPACE_ROOT = dirname(WORKBENCH_ROOT);
export const PROFILE_PATH = join(WORKBENCH_ROOT, '.local/profile.json');

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function readProfileFile(profilePath = PROFILE_PATH) {
  if (!existsSync(profilePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(profilePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function getProfile({ profilePath, env = process.env } = {}) {
  const resolvedProfilePath = profilePath ?? cleanString(env.WORKBENCH_PROFILE_PATH) ?? PROFILE_PATH;
  const file = readProfileFile(resolvedProfilePath);
  const workspaceRoot = cleanString(env.WORKBENCH_WORKSPACE_ROOT)
    || cleanString(file.workspaceRoot)
    || DEFAULT_WORKSPACE_ROOT;
  return {
    owner: cleanString(env.WORKBENCH_OWNER) || cleanString(file.owner) || '本人',
    ownerId: cleanString(env.WORKBENCH_OWNER_ID) || cleanString(file.ownerId) || '',
    department: cleanString(env.WORKBENCH_DEPARTMENT) || cleanString(file.department) || 'SOM',
    defaultClient: cleanString(env.WORKBENCH_DEFAULT_CLIENT) || cleanString(file.defaultClient) || null,
    workspaceRoot: resolve(workspaceRoot),
    workbenchRoot: WORKBENCH_ROOT,
    wbCliCommand: `node ${join(WORKBENCH_ROOT, 'scripts/wb.mjs')}`,
    feishuProjectUrl: cleanString(env.WORKBENCH_FEISHU_PROJECT_URL)
      || cleanString(file.feishuProjectUrl)
      || 'https://project.feishu.cn/xlb/story/homepage',
    feishuHost: cleanString(env.WORKBENCH_FEISHU_HOST)
      || cleanString(file.feishuHost)
      || null,
    feishuArchiveRootToken: cleanString(env.WORKBENCH_FEISHU_ARCHIVE_ROOT_TOKEN)
      || cleanString(file.feishuArchiveRootToken)
      || null,
    feishuArchiveRootUrl: cleanString(env.WORKBENCH_FEISHU_ARCHIVE_ROOT_URL)
      || cleanString(file.feishuArchiveRootUrl)
      || null,
    gatewayOrigin: cleanString(env.WORKBENCH_GATEWAY_ORIGIN)
      || cleanString(file.gatewayOrigin)
      || null,
    somRadarUrl: cleanString(env.WORKBENCH_SOM_RADAR_URL)
      || cleanString(env.SOM_RADAR_URL)
      || cleanString(file.somRadarUrl)
      || null,
  };
}

export function saveProfile(patch = {}, { profilePath = PROFILE_PATH } = {}) {
  const current = readProfileFile(profilePath);
  const next = { ...current, ...patch };
  for (const key of Object.keys(next)) {
    if (next[key] === undefined) delete next[key];
  }
  mkdirSync(dirname(profilePath), { recursive: true, mode: 0o700 });
  writeFileSync(profilePath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return getProfile({ profilePath });
}
