import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { validateRequirement, withProgress } from './workflow.mjs';
import { DEFAULT_CLIENT, isClientId, normalizeClientId, probeClients } from './client-providers.mjs';
import { getProfile } from './profile.mjs';

export class Store {
  constructor(filename) {
    this.isMemory = filename === ':memory:';
    if (!this.isMemory) mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS requirements (id TEXT PRIMARY KEY, thread_id TEXT UNIQUE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS continuations (request_id TEXT PRIMARY KEY, requirement_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation_drafts (requirement_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requirement_sessions (
        session_id TEXT PRIMARY KEY,
        requirement_id TEXT NOT NULL,
        role TEXT NOT NULL,
        node_key TEXT,
        client TEXT NOT NULL DEFAULT 'qoder_cli',
        workspace_path TEXT,
        branch TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        pid INTEGER,
        log_path TEXT,
        prompt TEXT,
        summary TEXT,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_req_sessions_req ON requirement_sessions(requirement_id);
      CREATE TABLE IF NOT EXISTS requirement_dag_nodes (
        requirement_id TEXT NOT NULL,
        node_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        evidence TEXT,
        artifact_path TEXT,
        gate_receipt TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (requirement_id, node_key)
      );
      CREATE TABLE IF NOT EXISTS requirement_worktrees (
        requirement_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        repo_type TEXT NOT NULL DEFAULT 'java',
        branch TEXT,
        base_ref TEXT DEFAULT 'origin/prod',
        worktree_path TEXT NOT NULL,
        port INTEGER,
        workspace_file TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (requirement_id, repo)
      );
    `);
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }

  getChangeToken() {
    try {
      const dv = this.db.prepare('PRAGMA data_version').get()?.data_version ?? 0;
      const dag = this.db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS t FROM requirement_dag_nodes").get();
      const wt = this.db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS t FROM requirement_worktrees").get();
      return `${dv}|${dag?.c || 0}:${dag?.t || ''}|${wt?.c || 0}:${wt?.t || ''}`;
    } catch {
      return '';
    }
  }

  setSetting(key, value) {
    this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(value));
    return value;
  }

  getClient() {
    const saved = this.getSetting('activeClient', null);
    if (isClientId(saved)) return saved;
    if (this.isMemory) return DEFAULT_CLIENT;
    const configured = getProfile().defaultClient;
    if (isClientId(configured)) return configured;
    const probed = probeClients();
    const detected = probed.find((c) => c.id === 'qoder' && c.installed)?.id
      || probed.find((c) => c.id === 'antigravity' && c.installed)?.id
      || probed.find((c) => c.installed)?.id;
    return normalizeClientId(detected, DEFAULT_CLIENT);
  }

  setClient(clientId) {
    if (!isClientId(clientId)) throw new Error('不支持的接入客户端类型');
    const previous = this.getClient();
    this.setSetting('activeClient', clientId);
    if (previous !== clientId) this.event('client_changed', { from: previous, to: clientId });
    return clientId;
  }

  import(items) {
    items.forEach(validateRequirement);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const old = this.db.prepare('SELECT data FROM requirements WHERE id=?').get(item.id);
        const previous = old && JSON.parse(old.data);
        if (previous?.threadId && item.threadId && previous.threadId !== item.threadId) throw new Error('原需求已经关联其他会话，必须显式处理后再导入');
        const resolvedThreadClient = previous?.threadClient || item.threadClient;
        const merged = previous
          ? {
              ...previous,
              ...item,
              threadId: previous.threadId || item.threadId,
              ...(resolvedThreadClient ? { threadClient: resolvedThreadClient } : {}),
              steps: { ...previous.steps, ...item.steps },
            }
          : item;
        validateRequirement(merged);
        if (previous && JSON.stringify(previous) === JSON.stringify(merged)) continue;
        this.db.prepare('INSERT INTO requirements(id,thread_id,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id,data=excluded.data')
          .run(item.id, merged.threadId || null, JSON.stringify(merged));
        this.event('requirement_imported', { id: item.id, title: item.title, source: item.progressReconciliation?.source || item.source.method || '需求记录导入' });
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  list() { return this.db.prepare('SELECT data FROM requirements ORDER BY rowid').all().map(row => withProgress(JSON.parse(row.data))); }
  get(id) { const row=this.db.prepare('SELECT data FROM requirements WHERE id=?').get(id);return row && JSON.parse(row.data); }
  rebindRequirementThread(id, { threadId, threadClient = 'qoder', threadSurface = null, threadTitle = '', qoderBindMessageAt = null } = {}) {
    const existing = this.get(id);
    if (!existing || !threadId) return null;
    const next = {
      ...existing,
      threadId: String(threadId),
      threadClient: String(threadClient || 'qoder'),
      ...(threadSurface ? { threadSurface: String(threadSurface) } : {}),
      ...(threadTitle ? { threadTitle: String(threadTitle) } : {}),
      ...(threadSurface === 'desktop' ? { qoderDesktopSessionId: String(threadId) } : {}),
      ...(qoderBindMessageAt ? { qoderBindMessageAt: Number(qoderBindMessageAt) } : {}),
    };
    this.db.prepare('UPDATE requirements SET thread_id=?, data=? WHERE id=?')
      .run(next.threadId, JSON.stringify(next), String(id));
    return next;
  }
  event(kind, data) { this.db.prepare('INSERT INTO events(at,kind,data) VALUES(?,?,?)').run(new Date().toISOString(), kind, JSON.stringify(data)); }
  events() { return this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 30').all().map(row => ({ ...row, data: JSON.parse(row.data) })); }
  lastEvent(kind) { const row = this.db.prepare('SELECT * FROM events WHERE kind=? ORDER BY id DESC LIMIT 1').get(kind); return row ? { ...row, data: JSON.parse(row.data) } : null; }

  // === V2: 1:N 多角色并发会话管理 ===
  upsertSession(session) {
    const now = new Date().toISOString();
    const s = {
      session_id: session.sessionId || session.session_id,
      requirement_id: String(session.requirementId || session.requirement_id),
      role: session.role || 'backend',
      node_key: session.nodeKey || session.node_key || null,
      client: session.client || 'qoder_cli',
      workspace_path: session.workspacePath || session.workspace_path || null,
      branch: session.branch || null,
      status: session.status || 'queued',
      pid: session.pid ?? null,
      log_path: session.logPath || session.log_path || null,
      prompt: session.prompt || null,
      summary: session.summary || null,
      started_at: session.startedAt || session.started_at || null,
      finished_at: session.finishedAt || session.finished_at || null,
      updated_at: now,
    };
    this.db.prepare(`
      INSERT INTO requirement_sessions (
        session_id, requirement_id, role, node_key, client, workspace_path, branch,
        status, pid, log_path, prompt, summary, started_at, finished_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET
        role=excluded.role, node_key=excluded.node_key, client=excluded.client,
        workspace_path=excluded.workspace_path, branch=excluded.branch, status=excluded.status,
        pid=excluded.pid, log_path=excluded.log_path, prompt=COALESCE(excluded.prompt, requirement_sessions.prompt),
        summary=COALESCE(excluded.summary, requirement_sessions.summary),
        started_at=COALESCE(excluded.started_at, requirement_sessions.started_at),
        finished_at=COALESCE(excluded.finished_at, requirement_sessions.finished_at),
        updated_at=excluded.updated_at
    `).run(
      s.session_id, s.requirement_id, s.role, s.node_key, s.client, s.workspace_path, s.branch,
      s.status, s.pid, s.log_path, s.prompt, s.summary, s.started_at, s.finished_at, s.updated_at,
    );
    return this.getSession(s.session_id);
  }

  getSession(sessionId) {
    const r = this.db.prepare('SELECT * FROM requirement_sessions WHERE session_id=?').get(sessionId);
    return r ? this._formatSession(r) : null;
  }

  listSessions(requirementId = null) {
    const rows = requirementId
      ? this.db.prepare('SELECT * FROM requirement_sessions WHERE requirement_id=? ORDER BY updated_at DESC').all(String(requirementId))
      : this.db.prepare('SELECT * FROM requirement_sessions ORDER BY updated_at DESC LIMIT 100').all();
    return rows.map((r) => this._formatSession(r));
  }

  _formatSession(r) {
    return {
      sessionId: r.session_id,
      requirementId: r.requirement_id,
      role: r.role,
      nodeKey: r.node_key,
      client: r.client,
      workspacePath: r.workspace_path,
      branch: r.branch,
      status: r.status,
      pid: r.pid,
      logPath: r.log_path,
      prompt: r.prompt,
      summary: r.summary,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      updatedAt: r.updated_at,
    };
  }

  // === V2: DAG 节点持久化 ===
  upsertDagNode(requirementId, nodeKey, patch = {}) {
    const now = new Date().toISOString();
    const prev = this.db.prepare('SELECT * FROM requirement_dag_nodes WHERE requirement_id=? AND node_key=?').get(String(requirementId), nodeKey);
    const status = patch.status || prev?.status || 'pending';
    const evidence = patch.evidence !== undefined ? patch.evidence : (prev?.evidence || null);
    const artifactPath = patch.artifactPath !== undefined ? patch.artifactPath : (prev?.artifact_path || null);
    const gateReceipt = patch.gateReceipt !== undefined
      ? (typeof patch.gateReceipt === 'string' ? patch.gateReceipt : JSON.stringify(patch.gateReceipt))
      : (prev?.gate_receipt || null);
    this.db.prepare(`
      INSERT INTO requirement_dag_nodes (requirement_id, node_key, status, evidence, artifact_path, gate_receipt, updated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(requirement_id, node_key) DO UPDATE SET
        status=excluded.status, evidence=excluded.evidence, artifact_path=excluded.artifact_path,
        gate_receipt=excluded.gate_receipt, updated_at=excluded.updated_at
    `).run(String(requirementId), nodeKey, status, evidence, artifactPath, gateReceipt, now);
    return this.getDagNodes(requirementId)[nodeKey];
  }

  getDagNodes(requirementId) {
    const rows = this.db.prepare('SELECT * FROM requirement_dag_nodes WHERE requirement_id=?').all(String(requirementId));
    const map = {};
    for (const r of rows) {
      let receipt = null;
      if (r.gate_receipt) {
        try { receipt = JSON.parse(r.gate_receipt); } catch { receipt = r.gate_receipt; }
      }
      map[r.node_key] = {
        key: r.node_key,
        status: r.status,
        evidence: r.evidence,
        artifactPath: r.artifact_path,
        gateReceipt: receipt,
        updatedAt: r.updated_at,
      };
    }
    return map;
  }

  // === V2: 全栈 Worktree 绑定 ===
  upsertWorktree(requirementId, wt) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO requirement_worktrees (requirement_id, repo, repo_type, branch, base_ref, worktree_path, port, workspace_file, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(requirement_id, repo) DO UPDATE SET
        repo_type=excluded.repo_type, branch=excluded.branch, base_ref=excluded.base_ref,
        worktree_path=excluded.worktree_path, port=excluded.port, workspace_file=excluded.workspace_file,
        updated_at=excluded.updated_at
    `).run(
      String(requirementId), wt.repo, wt.repoType || 'java', wt.branch || null,
      wt.baseRef || 'origin/prod', wt.worktreePath, wt.port ?? null, wt.workspaceFile || null, now,
    );
  }

  listWorktrees(requirementId = null) {
    const rows = requirementId
      ? this.db.prepare('SELECT * FROM requirement_worktrees WHERE requirement_id=? ORDER BY repo').all(String(requirementId))
      : this.db.prepare('SELECT * FROM requirement_worktrees ORDER BY updated_at DESC').all();
    return rows.map((r) => ({
      requirementId: r.requirement_id,
      repo: r.repo,
      repoType: r.repo_type,
      branch: r.branch,
      baseRef: r.base_ref,
      worktreePath: r.worktree_path,
      port: r.port,
      workspaceFile: r.workspace_file,
      updatedAt: r.updated_at,
    }));
  }

  setRequirementMeta(requirementId, patch = {}) {
    const existing = this.get(requirementId);
    if (!existing) throw new Error(`未找到需求：${requirementId}`);
    const next = { ...existing, ...patch };
    this.import([next]);
    return next;
  }
  timestamps() {
    const refresh = this.lastEvent('requirements_refreshed');
    const local = this.db.prepare("SELECT at FROM events WHERE kind='requirement_imported' ORDER BY id DESC LIMIT 1").get()
      || this.db.prepare("SELECT at FROM events WHERE kind!='requirements_refreshed' ORDER BY id DESC LIMIT 1").get();
    return {
      feishuVerifiedAt: refresh?.data?.recordedAt || refresh?.at || null,
      localUpdatedAt: local?.at || null,
    };
  }
  close() { this.db.close(); }
}
