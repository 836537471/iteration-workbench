import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

function windowsAppCandidates(relativePaths) {
  if (process.platform !== 'win32') return [];
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const out = [];
  for (const rel of relativePaths) {
    out.push(join(localAppData, 'Programs', rel));
    out.push(join(localAppData, rel));
    out.push(join(programFiles, rel));
  }
  return out;
}

export const CLIENT_IDS = Object.freeze(['codex', 'antigravity', 'qoder']);
export const DEFAULT_CLIENT = 'codex';

export const CLIENTS = Object.freeze({
  codex: Object.freeze({
    id: 'codex',
    name: 'Codex',
    shortName: 'Codex',
    appName: 'ChatGPT',
    appPaths: Object.freeze([
      join(homedir(), 'software/ChatGPT.app'),
      '/Applications/ChatGPT.app',
      '/Applications/Codex.app',
      ...windowsAppCandidates(['Codex\\Codex.exe', 'ChatGPT\\ChatGPT.exe']),
    ]),
    scheme: 'codex',
    capabilities: Object.freeze({
      directContinue: true,
      deepLinkThread: true,
      deepLinkDraftPrefill: true,
      autoBindDraft: true,
      renameThread: true,
      activityMonitoring: true,
      tokenUsage: true,
    }),
  }),
  antigravity: Object.freeze({
    id: 'antigravity',
    name: 'Antigravity',
    shortName: 'AGY',
    appName: 'Antigravity',
    appPaths: Object.freeze([
      '/Applications/Antigravity.app',
      join(homedir(), 'Applications/Antigravity.app'),
      ...windowsAppCandidates(['Antigravity\\Antigravity.exe']),
    ]),
    scheme: 'antigravity',
    capabilities: Object.freeze({
      directContinue: false,
      deepLinkThread: false,
      deepLinkDraftPrefill: false,
      autoBindDraft: true,
      renameThread: false,
      activityMonitoring: true,
      tokenUsage: true,
    }),
  }),
  qoder: Object.freeze({
    id: 'qoder',
    name: 'Qoder',
    shortName: 'Qoder',
    appName: 'Qoder',
    appPaths: Object.freeze([
      '/Applications/Qoder.app',
      join(homedir(), 'Applications/Qoder.app'),
      ...windowsAppCandidates(['Qoder\\Qoder.exe']),
    ]),
    scheme: 'qoder-app',
    capabilities: Object.freeze({
      directContinue: false,
      deepLinkThread: false,
      deepLinkDraftPrefill: false,
      autoBindDraft: true,
      renameThread: false,
      activityMonitoring: true,
      tokenUsage: true,
    }),
  }),
});

export function isClientId(value) {
  return typeof value === 'string' && Object.hasOwn(CLIENTS, value);
}

export function normalizeClientId(value, fallback = DEFAULT_CLIENT) {
  return isClientId(value) ? value : fallback;
}

export function getClientMeta(clientId) {
  return CLIENTS[normalizeClientId(clientId)];
}

// Legacy requirements with an existing threadId belong to Codex unless explicitly tagged.
export function resolveRequirementClient(item, fallback = DEFAULT_CLIENT) {
  if (isClientId(item?.threadClient)) return item.threadClient;
  if (item?.threadId) return 'codex';
  return normalizeClientId(fallback);
}

export function buildThreadOpenUrl(clientId, threadId) {
  const client = normalizeClientId(clientId);
  if (client === 'codex') {
    return /^[a-f0-9-]{36}$/.test(threadId || '') ? `codex://threads/${threadId}` : 'codex://threads/new?mode=codex';
  }
  if (client === 'antigravity') return 'antigravity://';
  return 'qoder-app://';
}

export function buildDraftOpenUrl(clientId, { prompt, includePrompt = false } = {}) {
  const client = normalizeClientId(clientId);
  if (client === 'codex') {
    const url = new URL('codex://threads/new');
    url.searchParams.set('mode', 'codex');
    if (includePrompt && prompt) url.searchParams.set('prompt', prompt);
    return url.toString();
  }
  if (client === 'antigravity') return 'antigravity://';
  return 'qoder-app://';
}

export function probeClients({
  codexHome = join(homedir(), '.codex'),
  antigravityHome = join(homedir(), '.gemini/antigravity'),
  qoderHome = join(homedir(), '.qoder'),
  pipeDirectory = process.platform === 'win32' ? join(tmpdir(), 'codex-app-tools') : '/tmp/codex-app-tools',
} = {}) {
  return CLIENT_IDS.map((id) => {
    const meta = CLIENTS[id];
    const appPath = meta.appPaths.find((candidate) => existsSync(candidate)) || null;
    let dataAvailable = false;
    let detail = '';
    if (id === 'codex') {
      const hasDb = existsSync(join(codexHome, 'state_5.sqlite'));
      const hasPipe = existsSync(pipeDirectory);
      dataAvailable = hasDb;
      detail = hasDb
        ? (hasPipe ? '本机会话目录与客户端管道已就绪' : '本机会话目录可读，客户端管道待确认')
        : '未检测到本机 Codex 会话目录';
    } else if (id === 'antigravity') {
      const hasDb = existsSync(join(antigravityHome, 'conversation_summaries.db'));
      dataAvailable = hasDb;
      detail = hasDb
        ? '本机 Antigravity 会话库可读，支持状态监控、用量统计与自动关联'
        : (appPath ? '已安装 Antigravity，尚未检测到会话记录' : '未检测到 Antigravity 应用');
    } else if (id === 'qoder') {
      const hasProjects = existsSync(join(qoderHome, 'projects'));
      dataAvailable = hasProjects;
      detail = hasProjects
        ? '本机 Qoder 桌面端会话目录可读，支持状态监控与自动关联'
        : (appPath ? '已安装 Qoder 桌面端，尚未检测到会话记录' : '未检测到 Qoder 桌面端应用');
    }
    return {
      id: meta.id,
      name: meta.name,
      shortName: meta.shortName,
      appName: meta.appName,
      appPath,
      installed: Boolean(appPath || dataAvailable),
      dataAvailable,
      capabilities: meta.capabilities,
      detail,
    };
  });
}
