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
    `);
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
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
  event(kind, data) { this.db.prepare('INSERT INTO events(at,kind,data) VALUES(?,?,?)').run(new Date().toISOString(), kind, JSON.stringify(data)); }
  events() { return this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 30').all().map(row => ({ ...row, data: JSON.parse(row.data) })); }
  lastEvent(kind) { const row = this.db.prepare('SELECT * FROM events WHERE kind=? ORDER BY id DESC LIMIT 1').get(kind); return row ? { ...row, data: JSON.parse(row.data) } : null; }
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
