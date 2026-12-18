import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const READONLY_DAG_NODES = new Set([
  'n1_sync_base',
  'n2a_prd_review',
  'n2b_prd_confirm',
  'n3a_design_contract',
  'n3a2_design_walkthrough',
  'n3b_design_doc',
  'n4a_test_cases',
  'n6_code_review',
]);

export function inferSessionMode(nodeKey = '', explicitMode = '') {
  const mode = String(explicitMode || '').trim().toLowerCase();
  if (['readonly', 'dev', 'local_write'].includes(mode)) return mode;
  return READONLY_DAG_NODES.has(String(nodeKey || '').trim()) ? 'readonly' : 'dev';
}

export function sanitizeSessionFileName(sessionId) {
  return String(sessionId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function writeXlbSessionContext({
  sessionId,
  reqId = '',
  version = '',
  nodeKey = '',
  mode = '',
  repos = [],
  workspaceRoot = '',
  allowedWriteDirs = ['iterations/', '.xlb-session/', 'evidence/'],
} = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return { ok: false, error: 'missing sessionId', paths: [] };
  const safeName = `${sanitizeSessionFileName(sid)}.json`;
  const effectiveMode = inferSessionMode(nodeKey, mode);
  const normalizedRepos = [...new Set(
    (Array.isArray(repos) ? repos : String(repos || '').split(','))
      .map((r) => String(r || '').trim())
      .filter(Boolean)
  )];
  const payload = {
    sessionId: sid,
    reqId: String(reqId || '').trim(),
    version: String(version || '').trim(),
    nodeKey: String(nodeKey || '').trim(),
    mode: effectiveMode,
    repos: normalizedRepos,
    allowedWriteDirs,
    updatedAt: new Date().toISOString(),
  };

  const dirs = [];
  if (workspaceRoot && existsSync(resolve(workspaceRoot))) {
    dirs.push(join(resolve(workspaceRoot), '.xlb-session'));
  }
  dirs.push(join(homedir(), '.xlb-session'));

  const written = [];
  for (const dir of [...new Set(dirs)]) {
    try {
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, safeName);
      writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      written.push(filePath);
    } catch {
      // ignore non-writable fallback
    }
  }
  return { ok: written.length > 0, payload, paths: written };
}

export function readXlbSessionContext(sessionId, workspaceRoot = '') {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const safeName = `${sanitizeSessionFileName(sid)}.json`;
  const candidates = [];
  if (workspaceRoot) candidates.push(join(resolve(workspaceRoot), '.xlb-session', safeName));
  candidates.push(join(homedir(), '.xlb-session', safeName));
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const data = JSON.parse(readFileSync(filePath, 'utf8'));
      if (data && typeof data === 'object') return { ...data, _filePath: filePath };
    } catch {
      // ignore malformed
    }
  }
  return null;
}

export function assertWritableSession({
  sessionId = '',
  action = '操作',
  workspaceRoot = '',
  interactive = false,
  dryRun = false,
  env = process.env,
} = {}) {
  if (interactive || dryRun || env?.XLB_ALLOW_READONLY_WRITE === '1') return null;
  const sid = String(sessionId || env?.XLB_SESSION_ID || '').trim();
  if (!sid) return null;
  const ctx = readXlbSessionContext(sid, workspaceRoot);
  if (ctx?.mode === 'readonly') {
    throw new Error(
      `[只读会话硬拒绝] 当前会话 (${sid.slice(0, 8)} · 节点 ${ctx.nodeKey || 'readonly'}) 为 mode=readonly，禁止执行「${action}」（不靠 Prompt 叮嘱，由 .xlb-session 机械拦截）。如系用户本轮明确交互授权，请加 --i-am-interactive 或先切换模式 wb bind-session ${ctx.reqId || '<id>'} --mode dev。`
    );
  }
  return ctx;
}
