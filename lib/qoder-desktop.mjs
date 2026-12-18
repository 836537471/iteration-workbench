import { execFile, spawn } from 'node:child_process';
import { writeXlbSessionContext } from './session-context.mjs';
import { getProfile } from './profile.mjs';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const execFileAsync = promisify(execFile);

let serialTail = Promise.resolve();

function runSerialized(fn) {
  const next = serialTail.then(fn, fn);
  serialTail = next.catch(() => {});
  return next;
}

export function resolveQoderAppDbPath({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  const candidates = platform === 'win32'
    ? [
        join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'com.qoder.app.stable', 'main.sqlite'),
        join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Qoder', 'main.sqlite'),
        join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'com.qoder.app.stable', 'main.sqlite'),
      ]
    : [
        join(home, 'Library', 'Application Support', 'com.qoder.app.stable', 'main.sqlite'),
        join(home, 'Library', 'Application Support', 'Qoder', 'main.sqlite'),
      ];
  return candidates.find((p) => existsSync(p)) || null;
}

export function listQoderDesktopWorkspaces(opts = {}) {
  const dbPath = resolveQoderAppDbPath(opts);
  if (!dbPath) return [];
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      'SELECT workspace_id, name, root_paths_json FROM workspaces WHERE deleted_at IS NULL AND archived = 0 ORDER BY updated_at DESC',
    ).all();
    return rows.map((r) => {
      let rootPaths = [];
      try {
        const parsed = JSON.parse(r.root_paths_json || '[]');
        if (Array.isArray(parsed)) rootPaths = parsed.map(String);
      } catch { /* ignore */ }
      return {
        workspaceId: r.workspace_id,
        name: String(r.name || '').trim(),
        rootPaths,
      };
    }).filter((w) => w.name);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function normalizeRepoKey(name) {
  return String(name || '').trim().toLowerCase().replace(/^.*[/\\]/, '').replace(/_/g, '-');
}

const FRONTEND_REPO_RE = /^(xlb[_-]?som[_-]?web|som[_-]?web|remote[_-]?app[_-]?erp|.*[_-](web|admin|app|rn|h5|mini))$/i;

export function extractBackendRepoCandidates(item = {}, explicitRepo = '') {
  const out = [];
  const push = (v) => {
    const clean = String(v || '').trim().replace(/^.*[/\\]/, '');
    if (!clean || FRONTEND_REPO_RE.test(clean)) return;
    if (!out.includes(clean)) out.push(clean);
  };
  if (explicitRepo) push(explicitRepo);
  for (const t of item.deliveryContext?.tasks || []) {
    if (String(t.ownerSide || 'BACKEND').toUpperCase() === 'BACKEND') {
      push(t.repo || t.application);
    }
  }
  for (const r of item.repos || []) {
    push(typeof r === 'string' ? r : (r?.name || r?.repo || ''));
  }
  const title = String(item.title || '');
  const knownHints = ['erp-distribute-som', 'erp-mall-read', 'som-dataproc', 'campus-order', 'bi_adapter', 'bi-adapter', 'erp-mall', 'som-mall', 'gearfront', 'som', 'erp'];
  for (const h of knownHints) {
    if (new RegExp(`(?:^|[^a-zA-Z0-9_-])${h}(?:$|[^a-zA-Z0-9_-])`, 'i').test(title)) {
      push(h);
    }
  }
  return out;
}

export function resolveBackendWorkspaceForItem(item = {}, { explicitRepo = '', workspaces = null, ...opts } = {}) {
  const wsList = Array.isArray(workspaces) ? workspaces : listQoderDesktopWorkspaces(opts);
  if (!wsList.length) return null;
  const candidates = extractBackendRepoCandidates(item, explicitRepo);
  for (const cand of candidates) {
    const norm = normalizeRepoKey(cand);
    const hit = wsList.find((w) => {
      if (normalizeRepoKey(w.name) === norm) return true;
      return (w.rootPaths || []).some((p) => normalizeRepoKey(p) === norm);
    });
    if (hit) return hit;
  }
  return null;
}

let _sessionHealthCache = { at: 0, key: '', map: new Map() };

export function readQoderSessionHealthBatch(sessionIds = [], opts = {}) {
  const cleanIds = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((s) => String(s || '').trim()).filter(Boolean))];
  if (!cleanIds.length) return new Map();
  const cacheKey = cleanIds.slice().sort().join(',');
  const now = Date.now();
  if (!opts.noCache && _sessionHealthCache.key === cacheKey && (now - _sessionHealthCache.at) < 15000) {
    return _sessionHealthCache.map;
  }
  const dbPath = resolveQoderAppDbPath(opts);
  const result = new Map();
  if (!dbPath) return result;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const placeholders = cleanIds.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT session_id, payload_json FROM chat_session_messages WHERE session_id IN (${placeholders})`,
    ).all(...cleanIds);
    const agg = new Map();
    for (const r of rows) {
      const sid = String(r.session_id || '');
      let p = null;
      try { p = JSON.parse(r.payload_json || '{}'); } catch { continue; }
      if (p?.role !== 'assistant') continue;
      const cur = agg.get(sid) || { assistantTurns: 0, toolCalls: 0 };
      const tools = Array.isArray(p.tools) ? p.tools : [];
      if (tools.length || (p.turnMetrics && Object.keys(p.turnMetrics).length)) {
        cur.assistantTurns += 1;
        cur.toolCalls += tools.length;
        agg.set(sid, cur);
      }
    }
    for (const sid of cleanIds) {
      const stat = agg.get(sid) || { assistantTurns: 0, toolCalls: 0 };
      const level = stat.toolCalls >= 250 ? 'high' : stat.toolCalls >= 140 ? 'warn' : 'ok';
      const advice = level === 'high'
        ? '单会话工具调用过多、上下文较重，建议在 Qoder 敲 /compact 压缩后再续推（可省 60%+ Token）'
        : level === 'warn'
          ? '会话上下文渐长，跨大阶段前建议在 Qoder 敲 /compact 轻装续跑'
          : '会话上下文健康';
      result.set(sid, { sessionId: sid, ...stat, level, advice });
    }
    _sessionHealthCache = { at: now, key: cacheKey, map: result };
  } catch {
    return result;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return result;
}

export function listRecentQoderDesktopSessions(limit = 30, opts = {}) {
  const dbPath = resolveQoderAppDbPath(opts);
  if (!dbPath) return [];
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      'SELECT session_id, title, cwd, updated_at FROM chat_sessions WHERE deleted_at IS NULL AND COALESCE(archived, 0) = 0 ORDER BY updated_at DESC LIMIT ?',
    ).all(limit);
    return rows.map((r) => ({
      sessionId: r.session_id,
      title: r.title || '',
      cwd: r.cwd || '',
      updatedAt: r.updated_at || null,
    }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

let lastAutoDiscoverAt = 0;

export function matchRequirementIdFromQoderTitle(title, activeItems = []) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) return null;
  const byId = new Map(activeItems.map((it) => [String(it.id), it]));
  // 1) 精确匹配提示词首行自带的 #需求号（如 #7157974474 或 7157974474）
  const idMatches = cleanTitle.match(/(?:#|R)?(\d{7,15})/g) || [];
  for (const raw of idMatches) {
    const digits = raw.replace(/^[#R]/, '');
    if (byId.has(digits)) return digits;
  }
  // 2) 标题前缀匹配（Qoder 桌面端截断长标题时，匹配 ≥8 字前缀）
  const normalized = cleanTitle.replace(/…$/, '').trim();
  if (normalized.length >= 8) {
    const prefixHits = activeItems.filter((it) => {
      const t = String(it.title || '').trim();
      return t.length >= 8 && (t.startsWith(normalized) || normalized.startsWith(t.slice(0, Math.min(t.length, 14))));
    });
    if (prefixHits.length === 1) return prefixHits[0].id;
  }
  return null;
}

export function extractExplicitBindReqId(text, activeById) {
  const s = String(text || '');
  if (!s) return null;
  const patterns = [
    /\[WB-BIND:#?(\d{7,15})\]/gi,
    /(?:绑定工作台|绑定作战台|绑定需求|wb\s+bind-session|bind-session)\s*[:：#R\s]*(\d{7,15})/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(s)) !== null) {
      if (activeById.has(m[1])) return m[1];
    }
  }
  return null;
}

export function listRecentQoderUserMessages(limit = 80, opts = {}) {
  const dbPath = resolveQoderAppDbPath(opts);
  if (!dbPath) return [];
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      `SELECT m.session_id, m.sequence, m.payload_json, m.updated_at AS msg_updated_at,
              s.title AS session_title, s.updated_at AS session_updated_at
         FROM chat_session_messages m
         JOIN chat_sessions s ON m.session_id = s.session_id
        WHERE s.deleted_at IS NULL AND COALESCE(s.archived, 0) = 0
        ORDER BY m.updated_at DESC
        LIMIT ?`,
    ).all(limit);
    const out = [];
    for (const r of rows) {
      try {
        const payload = JSON.parse(r.payload_json || '{}');
        if (payload.role !== 'user' || !payload.text) continue;
        out.push({
          sessionId: r.session_id,
          sequence: Number(r.sequence || 0),
          text: String(payload.text || ''),
          messageAt: Number(r.msg_updated_at || r.session_updated_at || 0),
          sessionTitle: String(r.session_title || ''),
          sessionUpdatedAt: Number(r.session_updated_at || 0),
        });
      } catch { /* ignore malformed json */ }
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function autoDiscoverQoderDesktopSessions(store, { force = false, sessions = null, userMessages = null, now = Date.now(), minIntervalMs = 3000 } = {}) {
  if (!store || typeof store.rebindRequirementThread !== 'function') return [];
  if (!force && now - lastAutoDiscoverAt < minIntervalMs) return [];
  lastAutoDiscoverAt = now;

  const allItems = store.list();
  const activeItems = allItems.filter((it) => it.iterationMembership?.status !== 'out_of_scope');
  const activeById = new Map(activeItems.map((it) => [String(it.id), it]));
  const bound = [];
  const claimedReqIds = new Set();

  // 1) 最高优先级：显式绑定口令（在任意 Qoder 会话里发「绑定工作台 #需求号」或「[WB-BIND:#需求号]」即可按 UUID 强绑定/换绑，无视标题改动）
  const messages = Array.isArray(userMessages) ? userMessages : listRecentQoderUserMessages(80);
  for (const msg of messages) {
    if (!msg?.sessionId || !/^[a-f0-9-]{36}$/i.test(msg.sessionId)) continue;
    const reqId = extractExplicitBindReqId(msg.text, activeById);
    if (!reqId || claimedReqIds.has(reqId)) continue;
    const item = activeById.get(reqId);
    if (!item) continue;
    const prevBindAt = Number(item.qoderBindMessageAt || 0);
    // 同一条绑定消息已处理过且当前仍绑定在此会话，跳过；若是更新的显式绑定口令则立即换绑
    if (item.qoderDesktopSessionId === msg.sessionId && item.threadId === msg.sessionId && prevBindAt >= msg.messageAt) {
      claimedReqIds.add(reqId);
      continue;
    }
    if (prevBindAt > msg.messageAt) {
      claimedReqIds.add(reqId);
      continue;
    }
    claimedReqIds.add(reqId);
    store.rebindRequirementThread(reqId, {
      threadId: msg.sessionId,
      threadClient: 'qoder',
      threadSurface: 'desktop',
      threadTitle: item.threadTitle || `${item.title}（#${item.id}）`,
      qoderBindMessageAt: msg.messageAt || now,
    });
    bound.push({ id: reqId, sessionId: msg.sessionId, title: msg.sessionTitle, by: 'explicit_bind_message' });
  }

  // 2) 次优先级：未显式绑定过的需求，按会话标题或首条用户消息中的 #需求号 自动关联（防倒退覆盖）
  const recent = Array.isArray(sessions) ? sessions : listRecentQoderDesktopSessions(50);
  const firstMsgBySession = new Map();
  for (const msg of messages) {
    const prev = firstMsgBySession.get(msg.sessionId);
    if (!prev || msg.sequence < prev.sequence) firstMsgBySession.set(msg.sessionId, msg);
  }

  for (const sess of recent) {
    if (!sess?.sessionId || !/^[a-f0-9-]{36}$/i.test(sess.sessionId)) continue;
    let reqId = matchRequirementIdFromQoderTitle(sess.title, activeItems);
    if (!reqId) {
      const firstMsg = firstMsgBySession.get(sess.sessionId);
      if (firstMsg?.text) {
        reqId = matchRequirementIdFromQoderTitle(firstMsg.text.slice(0, 200), activeItems);
      }
    }
    if (!reqId || claimedReqIds.has(reqId)) continue;
    claimedReqIds.add(reqId);

    const item = activeById.get(reqId);
    if (!item) continue;
    if (item.qoderDesktopSessionId === sess.sessionId && item.threadId === sess.sessionId) continue;
    if (item.threadClient && item.threadClient !== 'qoder' && item.threadId) continue;
    // 防倒退：如果当前已绑定一个有效的 Qoder 桌面端会话（可能已被 Qoder 自动改短标题），绝不用更老的会话覆盖它
    const curDesktopId = item.qoderDesktopSessionId || (item.threadSurface === 'desktop' ? item.threadId : '');
    if (curDesktopId && curDesktopId !== sess.sessionId) {
      const curInfo = readQoderDesktopSessionInfo(curDesktopId);
      if (curInfo && Number(curInfo.updatedAt || 0) >= Number(sess.updatedAt || 0)) {
        continue;
      }
    }

    store.rebindRequirementThread(reqId, {
      threadId: sess.sessionId,
      threadClient: 'qoder',
      threadSurface: 'desktop',
      threadTitle: item.threadTitle || item.title,
    });
    bound.push({ id: reqId, sessionId: sess.sessionId, title: sess.title, by: 'title_or_first_msg' });
  }
  return bound;
}

export function bindQoderDesktopSession(store, reqId, { sessionId = '', opts = {} } = {}) {
  const item = store.get(String(reqId));
  if (!item) throw new Error(`未找到需求：${reqId}`);
  const activeById = new Map([[String(item.id), item]]);
  let targetSid = String(sessionId || '').trim();
  let matchedBy = 'explicit_session_id';

  if (!targetSid) {
    const msgs = listRecentQoderUserMessages(80, opts);
    const explicitHit = msgs.find((m) => extractExplicitBindReqId(m.text, activeById) === String(item.id));
    if (explicitHit) {
      targetSid = explicitHit.sessionId;
      matchedBy = 'explicit_bind_message';
    } else {
      const recent = listRecentQoderDesktopSessions(40, opts);
      const titleHit = recent.find((s) => matchRequirementIdFromQoderTitle(s.title, [item]) === String(item.id));
      if (titleHit) {
        targetSid = titleHit.sessionId;
        matchedBy = 'title_match';
      } else if (recent[0]?.sessionId) {
        targetSid = recent[0].sessionId;
        matchedBy = 'latest_active_session';
      }
    }
  }

  if (!targetSid) throw new Error('未检测到运行中的 Qoder 桌面端会话，请先在 Qoder 打开对应会话或传 --session <uuid>');
  const info = readQoderDesktopSessionInfo(targetSid, opts);
  const finalTitle = item.threadTitle || `${item.title}（#${item.id}）`;
  store.rebindRequirementThread(item.id, {
    threadId: targetSid,
    threadClient: 'qoder',
    threadSurface: 'desktop',
    threadTitle: finalTitle,
    qoderBindMessageAt: Date.now(),
  });
  // 门禁绑定：工作台绑了会话就一定写 .xlb-session（否则 Stop Hook 全仓扫，脏仓即拦）
  // 节点 / 模式：从 DAG 当前焦点步推断；没有则默认 readonly（宁严勿松）
  let sessionContext = null;
  try {
    const savedNodes = typeof store.getDagNodes === 'function' ? store.getDagNodes(item.id) : {};
    const nodes = savedNodes && typeof savedNodes === 'object' ? Object.values(savedNodes) : [];
    const running = nodes.find((n) => n && n.status === 'running');
    const nodeKey = running?.key || running?.nodeKey || '';
    const mode = /n5[abc]|n7[ab]/.test(nodeKey) ? 'dev' : 'readonly';
    sessionContext = writeXlbSessionContext({
      sessionId: targetSid,
      reqId: item.id,
      version: item.version || '',
      nodeKey: nodeKey || (mode === 'dev' ? 'n5a_dev_java' : 'n3a_design_contract'),
      mode,
      repos: Array.isArray(item.repos) ? item.repos : [],
      workspaceRoot: opts.workspaceRoot || getProfile().workspaceRoot || '',
    });
  } catch { /* session 写失败不影响工作台绑定 */ }
  return {
    requirementId: item.id,
    sessionId: targetSid,
    qoderTitle: info?.title || '',
    workspaceName: info?.workspaceName || '',
    threadTitle: finalTitle,
    matchedBy,
    sessionContext: sessionContext ? { ok: sessionContext.ok, mode: sessionContext.payload?.mode, nodeKey: sessionContext.payload?.nodeKey } : null,
  };
}

export function readQoderDesktopSessionInfo(sessionId, opts = {}) {
  if (!sessionId || !/^[a-f0-9-]{36}$/i.test(sessionId)) return null;
  const dbPath = resolveQoderAppDbPath(opts);
  if (!dbPath) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(
      `SELECT s.session_id, s.title, s.cwd, s.updated_at, w.name AS workspace_name
         FROM chat_sessions s
         LEFT JOIN workspaces w ON s.workspace_id = w.workspace_id
        WHERE s.session_id = ? AND s.deleted_at IS NULL AND COALESCE(s.archived, 0) = 0 LIMIT 1`,
    ).get(sessionId);
    return row
      ? {
          sessionId: row.session_id,
          title: row.title || '',
          cwd: row.cwd || '',
          updatedAt: row.updated_at || null,
          workspaceName: row.workspace_name || '',
        }
      : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function isQoderDesktopSession(sessionId, opts = {}) {
  return Boolean(readQoderDesktopSessionInfo(sessionId, opts));
}

export function buildQoderDeepLinkChatUrl(prompt, { mode = 'agent', isNewChat = true } = {}) {
  const url = new URL('qoder://aicoding.aicoding-deeplink/chat');
  url.searchParams.set('text', String(prompt || ''));
  url.searchParams.set('mode', mode);
  url.searchParams.set('isNewChat', isNewChat ? 'true' : 'false');
  return url.toString();
}

export function resolveQoderDesktopCtl(rootDir) {
  const binPath = join(rootDir, '.local', 'bin', 'qoder-desktop-ctl');
  if (existsSync(binPath)) return { bin: binPath, prefixArgs: [] };
  const swiftSrc = join(rootDir, 'native', 'QoderDesktopCtl.swift');
  if (existsSync(swiftSrc)) return { bin: 'swift', prefixArgs: [swiftSrc] };
  return null;
}

async function ensureMacCtlCompiled(rootDir) {
  const binPath = join(rootDir, '.local', 'bin', 'qoder-desktop-ctl');
  if (existsSync(binPath)) return { bin: binPath, prefixArgs: [] };
  const swiftSrc = join(rootDir, 'native', 'QoderDesktopCtl.swift');
  if (!existsSync(swiftSrc)) return null;
  try {
    mkdirSync(join(rootDir, '.local', 'bin'), { recursive: true, mode: 0o700 });
    await execFileAsync('swiftc', ['-O', swiftSrc, '-o', binPath], { timeout: 25000 });
    if (existsSync(binPath)) return { bin: binPath, prefixArgs: [] };
  } catch {
    // Fall back to direct swift interpreter if swiftc compilation fails.
  }
  return { bin: 'swift', prefixArgs: [swiftSrc] };
}

async function execMacCtl(rootDir, args, { timeoutMs = 25000 } = {}) {
  const ctl = await ensureMacCtlCompiled(rootDir);
  if (!ctl) throw new Error('未找到 QoderDesktopCtl 辅助程序');
  let rawOut = '';
  try {
    const { stdout } = await execFileAsync(ctl.bin, [...ctl.prefixArgs, ...args], {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    rawOut = String(stdout || '').trim();
  } catch (err) {
    const errStdout = String(err?.stdout || '').trim();
    if (errStdout.startsWith('{')) {
      try {
        const parsedErr = JSON.parse(errStdout);
        if (parsedErr?.error) throw new Error(parsedErr.error);
      } catch (inner) {
        if (inner instanceof Error && inner.message && !inner.message.includes('JSON')) throw inner;
      }
    }
    const errStderr = String(err?.stderr || '').trim();
    throw new Error(errStderr || err?.message || 'Qoder 桌面端控制程序执行失败');
  }
  const parsed = JSON.parse(rawOut);
  if (!parsed.ok) throw new Error(parsed.error || 'Qoder 桌面端操作失败');
  return parsed;
}

async function runWindowsPowerShell(script, { timeoutMs = 25000 } = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encoded,
    ], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
    return String(stdout || '').trim();
  } catch (err) {
    const detail = String(err?.stderr || err?.stdout || err?.message || '').trim();
    throw new Error(`Windows PowerShell 控制 Qoder 失败：${detail.slice(0, 260)}`);
  }
}

const WIN32_QODER_HELPERS_PS = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32Focus {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  public static bool ForceFocus(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    uint pid;
    uint fgThread = GetWindowThreadProcessId(fg, out pid);
    uint curThread = GetCurrentThreadId();
    if (fgThread != curThread) AttachThreadInput(curThread, fgThread, true);
    bool ok = SetForegroundWindow(hWnd);
    if (fgThread != curThread) AttachThreadInput(curThread, fgThread, false);
    return ok;
  }
}
"@

function Find-QoderWindow {
  Get-Process -ErrorAction SilentlyContinue |
    Where-Object { ($_.ProcessName -match '^Qoder') -and $_.MainWindowHandle -ne 0 } |
    Sort-Object StartTime -Descending |
    Select-Object -First 1
}

function Ensure-QoderWindow {
  $p = Find-QoderWindow
  if (-not $p) {
    $candidates = @(
      (Join-Path $env:LOCALAPPDATA "Programs\\Qoder\\Qoder.exe"),
      (Join-Path $env:LOCALAPPDATA "Qoder\\Qoder.exe"),
      "C:\\Program Files\\Qoder\\Qoder.exe",
      "C:\\Program Files (x86)\\Qoder\\Qoder.exe"
    )
    $exe = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($exe) {
      Start-Process -FilePath $exe
    } else {
      Start-Process "qoder-app://" -ErrorAction SilentlyContinue
    }
    for ($i = 0; $i -lt 20; $i++) {
      Start-Sleep -Milliseconds 300
      $p = Find-QoderWindow
      if ($p) { break }
    }
  }
  if (-not $p) {
    throw "未找到运行中的 Qoder 桌面端窗口，请先手动打开 Qoder 桌面端（或切换为 qodercli 后台模式）"
  }
  [void][Win32Focus]::ForceFocus($p.MainWindowHandle)
  Start-Sleep -Milliseconds 350
  return $p
}
`;

async function focusQoderDesktopWindows({ sessionId = '', title = '' } = {}) {
  const info = sessionId ? readQoderDesktopSessionInfo(sessionId) : null;
  const searchQuery = String(info?.title || title || sessionId || '').trim();
  const escaped = searchQuery.replace(/'/g, "''");
  const ps = `
${WIN32_QODER_HELPERS_PS}
$proc = Ensure-QoderWindow
if ('${escaped}'.Length -gt 0) {
  Set-Clipboard -Value '${escaped}'
  Start-Sleep -Milliseconds 80
  [System.Windows.Forms.SendKeys]::SendWait('^g')
  Start-Sleep -Milliseconds 320
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 350
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
}
Write-Output 'OK'
`;
  await runWindowsPowerShell(ps);
  return {
    ok: true,
    action: 'focus',
    focused: true,
    sessionId: info?.sessionId || sessionId || null,
    title: searchQuery,
    matchedBy: 'win32_search',
  };
}

async function sendPromptToQoderDesktopWindows({ prompt, sessionId = '', title = '' } = {}) {
  const beforeIds = new Set(listRecentQoderDesktopSessions(40).map((s) => s.sessionId));
  const existingInfo = sessionId ? readQoderDesktopSessionInfo(sessionId) : null;

  const tmpDir = join(tmpdir(), 'wb-qoder-prompts');
  mkdirSync(tmpDir, { recursive: true });
  const promptPath = join(tmpDir, `prompt-${randomUUID()}.txt`);
  writeFileSync(promptPath, String(prompt), 'utf8');

  try {
    const escapedPath = promptPath.replace(/'/g, "''");
    const escapedTitle = String(existingInfo?.title || title || '').replace(/'/g, "''");
    const isResume = Boolean(existingInfo);

    const ps = `
${WIN32_QODER_HELPERS_PS}
$promptText = Get-Content -Path '${escapedPath}' -Raw -Encoding UTF8
$prevClip = $null
try { $prevClip = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch {}
$proc = Ensure-QoderWindow
if (${isResume ? '$true' : '$false'} -and '${escapedTitle}'.Length -gt 0) {
  Set-Clipboard -Value '${escapedTitle}'
  Start-Sleep -Milliseconds 80
  [System.Windows.Forms.SendKeys]::SendWait('^g')
  Start-Sleep -Milliseconds 320
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 420
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Start-Sleep -Milliseconds 480
} else {
  [System.Windows.Forms.SendKeys]::SendWait('^n')
  Start-Sleep -Milliseconds 650
}
[void][Win32Focus]::ForceFocus($proc.MainWindowHandle)
Start-Sleep -Milliseconds 120
Set-Clipboard -Value $promptText
Start-Sleep -Milliseconds 120
[System.Windows.Forms.SendKeys]::SendWait('^v')
Start-Sleep -Milliseconds 320
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
Start-Sleep -Milliseconds 250
if ($null -ne $prevClip) {
  try { Set-Clipboard -Value $prevClip -ErrorAction SilentlyContinue } catch {}
}
Write-Output 'OK'
`;
    await runWindowsPowerShell(ps, { timeoutMs: 25000 });

    let resolvedSid = existingInfo?.sessionId || null;
    if (!resolvedSid) {
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 350));
        const recent = listRecentQoderDesktopSessions(15);
        const createdHit = recent.find((s) => !beforeIds.has(s.sessionId));
        if (createdHit) {
          resolvedSid = createdHit.sessionId;
          break;
        }
      }
    }
    return {
      ok: true,
      action: 'send',
      focused: true,
      sent: true,
      created: !isResume,
      sessionId: resolvedSid,
      title: existingInfo?.title || title || '',
    };
  } finally {
    try { unlinkSync(promptPath); } catch { /* ignore */ }
  }
}

export async function focusQoderDesktopSession(rootDir, { sessionId = '', title = '' } = {}) {
  return runSerialized(async () => {
    const liveInfo = sessionId ? readQoderDesktopSessionInfo(sessionId) : null;
    const effectiveTitle = String(liveInfo?.title || title || '').trim();
    const sessionWs = String(liveInfo?.workspaceName || '').trim();
    if (process.platform === 'win32') {
      return focusQoderDesktopWindows({ sessionId, title: effectiveTitle });
    }
    if (process.platform === 'darwin') {
      const args = ['focus'];
      if (sessionId) args.push('--session-id', sessionId);
      if (effectiveTitle) args.push('--title', effectiveTitle);
      if (sessionWs) args.push('--session-workspace', sessionWs);
      return execMacCtl(rootDir, args);
    }
    throw new Error(`当前平台 (${process.platform}) 暂不支持自动控制 Qoder 桌面端`);
  });
}

export async function sendPromptToQoderDesktop(rootDir, { prompt, sessionId = '', title = '', workspace = '' } = {}) {
  if (!prompt || !String(prompt).trim()) throw new Error('缺少发送给 Qoder 桌面端的提示词');
  return runSerialized(async () => {
    const liveInfo = sessionId ? readQoderDesktopSessionInfo(sessionId) : null;
    const effectiveTitle = String(liveInfo?.title || title || '').trim();
    const sessionWs = String(liveInfo?.workspaceName || '').trim();
    if (process.platform === 'win32') {
      return sendPromptToQoderDesktopWindows({ prompt, sessionId, title: effectiveTitle });
    }
    if (process.platform === 'darwin') {
      const tmpDir = join(tmpdir(), 'wb-qoder-prompts');
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      const promptPath = join(tmpDir, `prompt-${randomUUID()}.txt`);
      writeFileSync(promptPath, String(prompt), { encoding: 'utf8', mode: 0o600 });
      try {
        const args = ['send', '--prompt-file', promptPath];
        if (sessionId) args.push('--session-id', sessionId);
        if (effectiveTitle) args.push('--title', effectiveTitle);
        if (sessionWs) args.push('--session-workspace', sessionWs);
        if (workspace) args.push('--workspace', workspace);
        return await execMacCtl(rootDir, args, { timeoutMs: 25000 });
      } finally {
        try { unlinkSync(promptPath); } catch { /* ignore */ }
      }
    }
    throw new Error(`当前平台 (${process.platform}) 暂不支持自动控制 Qoder 桌面端`);
  });
}

export async function moveQoderDesktopSessionToWorkspace(rootDir, { sessionId = '', title = '', workspaceName = '' } = {}) {
  const cleanWs = String(workspaceName || '').trim();
  if (!cleanWs) return { ok: true, moved: false, skipped: true, reason: '未指定目标后端工作区' };
  const wsList = listQoderDesktopWorkspaces();
  const matchedWs = wsList.find((w) => normalizeRepoKey(w.name) === normalizeRepoKey(cleanWs));
  if (!matchedWs) {
    return { ok: true, moved: false, skipped: true, reason: `Qoder 侧栏未配置工作区「${cleanWs}」，保持原位置不移动` };
  }
  if (sessionId) {
    const info = readQoderDesktopSessionInfo(sessionId);
    if (info?.cwd && matchedWs.rootPaths.some((p) => info.cwd.toLowerCase() === p.toLowerCase() || info.cwd.toLowerCase().startsWith(`${p.toLowerCase()}/`) || info.cwd.toLowerCase().startsWith(`${p.toLowerCase()}\\`))) {
      return { ok: true, moved: false, skipped: true, workspace: matchedWs.name, reason: `会话已在后端工作区「${matchedWs.name}」内` };
    }
  }
  return runSerialized(async () => {
    if (process.platform === 'darwin') {
      const args = ['move', '--workspace', matchedWs.name];
      if (sessionId) args.push('--session-id', sessionId);
      if (title) args.push('--title', title);
      return execMacCtl(rootDir, args, { timeoutMs: 20000 });
    }
    return {
      ok: true,
      moved: false,
      skipped: true,
      workspace: matchedWs.name,
      reason: `当前平台 (${process.platform}) 暂不支持自动移动既有会话，新建会话时会自动落在目标工作区`,
    };
  });
}

export async function activateQoderDesktopOnly() {
  if (process.platform === 'win32') {
    const ps = `
${WIN32_QODER_HELPERS_PS}
$null = Ensure-QoderWindow
Write-Output 'OK'
`;
    await runWindowsPowerShell(ps);
    return { ok: true, activated: true };
  }
  if (process.platform === 'darwin') {
    spawn('open', ['-a', 'Qoder'], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, activated: true };
  }
  return { ok: false, activated: false };
}

export function openQoderCliInTerminal(cwd, sessionId) {
  if (process.platform === 'win32') {
    const cmd = `cd /d "${String(cwd).replace(/"/g, '""')}" && qodercli -r ${sessionId}`;
    spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/k', cmd], { detached: true, stdio: 'ignore' }).unref();
    return cmd;
  }
  const cmd = `cd "${String(cwd).replace(/"/g, '\\"')}" && qodercli -r ${sessionId}`;
  const script = `tell application "Terminal"\nactivate\ndo script "${cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\nend tell`;
  spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' }).unref();
  return cmd;
}
