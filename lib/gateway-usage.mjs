import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { getProfile } from './profile.mjs';

export const GATEWAY_ORIGIN = getProfile().gatewayOrigin || '';

export class GatewayError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export class GatewayKeychain {
  constructor({executable = fileURLToPath(new URL('../.local/menu-bar/bin/GatewayCredentialHelper', import.meta.url))} = {}) { this.executable = executable; }
  async command(action, value) {
    return await new Promise((resolve, reject) => {
      const child = spawn(this.executable, ['--gateway-credential', action], {stdio: ['pipe', 'pipe', 'pipe']});
      let output = ''; const timer = setTimeout(() => child.kill(), 30000);
      const fail = () => reject(new GatewayError('KEYCHAIN_UNAVAILABLE', '无法访问 macOS 钥匙串中的网关凭据。'));
      child.on('error', fail); child.stdin.on('error', () => {}); child.stderr.on('data', () => {});
      child.stdout.on('data', data => { output += data; if (output.length > 32768) child.kill(); });
      child.on('close', code => {
        clearTimeout(timer);
        try { const result = JSON.parse(output); if (code !== 0 || result.error) return fail(); resolve(result); }
        catch { fail(); }
      });
      child.stdin.end(value ? JSON.stringify(value) : undefined);
    });
  }
  async read() { const value = await this.command('read'); return value.configured ? value : null; }
  async write(value) { await this.command('store', value); }
}

export function normalizeGatewayRecord(value) {
  if (value.inbound_endpoint !== '/v1/responses') return null;
  const timestamp = Date.parse(value.created_at), durationMs = value.duration_ms, firstTokenMs = value.first_token_ms;
  const numbers = [value.input_tokens, value.output_tokens, value.cache_read_tokens ?? 0, value.cache_creation_tokens ?? 0];
  if (!Number.isFinite(timestamp) || numbers.some(n => !Number.isSafeInteger(n) || n < 0)) return null;
  const [uncached, outputTokens, cachedInputTokens, cacheWriteInputTokens] = numbers;
  if (value.id === undefined || value.id === null) return null;
  return {id: String(value.id), threadId: typeof value.session_id === 'string' && /^[a-f0-9-]{36}$/.test(value.session_id) ? value.session_id : null,
    timestamp, inputTokens: uncached + cachedInputTokens + cacheWriteInputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens,
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null,
    firstTokenMs: Number.isFinite(firstTokenMs) && firstTokenMs >= 0 && firstTokenMs <= durationMs ? firstTokenMs : null,
    model: typeof value.model === 'string' ? value.model.slice(0, 100) : null,
    actualUSD: typeof value.actual_cost === 'number' && Number.isFinite(value.actual_cost) && value.actual_cost >= 0 ? value.actual_cost : null,
    responseId: [value.response_id, value.upstream_request_id, value.request_id].find(id => typeof id === 'string' && id.startsWith('resp_')) ?? null};
}

const chinaDate = timestamp => new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10);

// Gateway credentials stay in Keychain. Only safe counters, USD costs, model names, timestamps and IDs
// are written to the workbench's existing metric cache.
export class GatewayUsageSync {
  constructor({client, directory, now = () => Date.now()} = {}) { this.client = client; this.directory = directory; this.now = now; }
  async sync(db, {earliest, threadIDs}) {
    const settings = JSON.parse(await readFile(join(this.directory, 'gateway-settings.json'), 'utf8'));
    if (settings.origin !== GATEWAY_ORIGIN || !Number.isSafeInteger(settings.keyID) || settings.keyID <= 0) throw new GatewayError('INVALID_SETTINGS', '网关连接配置无法识别。');
    const saved = db.prepare("SELECT data FROM usage_meta WHERE key='gateway-live'").get();
    const state = saved ? JSON.parse(saved.data) : {};
    const startDate = chinaDate(earliest ?? this.now()), yesterday = chinaDate(this.now() - 86400000), today = chinaDate(this.now());
    if (state.schemaVersion !== 2 || state.keyID !== settings.keyID || !state.startDate || startDate < state.startDate) {
      Object.assign(state, {schemaVersion: 2, keyID: settings.keyID, startDate, backfillPage: 1, backfillComplete: false, backfillEnd: null,
        backfillLoaded: 0, backfillTotal: null, head: null});
    }
    if (!state.backfillEnd || (state.backfillComplete && state.backfillEnd < yesterday)) {
      state.backfillStart = state.backfillEnd ? chinaDate(Date.parse(state.backfillEnd + 'T00:00:00+08:00') + 86400000) : state.startDate;
      state.backfillEnd = yesterday; state.backfillPage = 1; state.backfillComplete = false;
    }
    const insert = db.prepare('INSERT OR REPLACE INTO gateway_live_records VALUES(?,?,?)');
    const saveState = () => db.prepare("INSERT OR REPLACE INTO usage_meta VALUES('gateway-live',?)").run(JSON.stringify(state));
    const ingest = rows => {
      const metrics = rows.filter(row => row.api_key_id === settings.keyID).map(normalizeGatewayRecord)
        .filter(row => row && (!row.threadId || threadIDs.has(row.threadId)));
      db.exec('BEGIN IMMEDIATE');
      try { for (const row of metrics) insert.run(`${settings.keyID}:${row.id}`, row.timestamp, JSON.stringify(row)); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    };
    // Newest requests first. The overlap includes late-arriving gateway entries.
    let head = state.head, caughtUp = false;
    for (let page = 1; page <= (state.head ? 4 : 8); page++) {
      const data = await this.client.page({api_key_id: settings.keyID, page, page_size: 1000, start_date: chinaDate(this.now() - 86400000), end_date: today});
      ingest(data.items);
      if (page === 1) head = data.items.length ? Math.max(...data.items.map(row => Date.parse(row.created_at)).filter(Number.isFinite)) : state.head;
      if (data.items.length < data.page_size || page * data.page_size >= data.total || (state.head && data.items.some(row => Date.parse(row.created_at) < state.head - 60000))) { caughtUp = true; break; }
    }
    if (caughtUp) state.head = head;
    state.catchingUp = !caughtUp; state.lastSyncAt = new Date(this.now()).toISOString();
    saveState();
    // Historical pages exclude today, so live insertions cannot move offsets.
    if (state.startDate > yesterday) state.backfillComplete = true;
    for (let batch = 0; !state.backfillComplete && batch < 2; batch++) {
      const data = await this.client.page({api_key_id: settings.keyID, page: state.backfillPage, page_size: 1000, start_date: state.backfillStart, end_date: state.backfillEnd});
      ingest(data.items);
      state.backfillTotal = data.total; state.backfillLoaded = Math.min(state.backfillPage * data.page_size, data.total);
      state.backfillComplete = state.backfillPage * data.page_size >= data.total || data.items.length < data.page_size;
      state.backfillPage++; saveState();
    }
    saveState(); return {...state, status: 'connected', keyName: settings.keyName};
  }
}

export class GatewayUsageClient {
  constructor({credentials = new GatewayKeychain(), fetchImpl = fetch, now = () => Date.now()} = {}) {
    this.credentials = credentials; this.fetch = fetchImpl; this.now = now;
    this.stop = new AbortController();
  }
  close() { this.stop.abort(); }
  async call(path, {body, accessToken, parameters} = {}) {
    if (!GATEWAY_ORIGIN) throw new GatewayError('NOT_CONFIGURED', '未配置第三方网关地址。');
    const url = new URL('/api/v1' + path, GATEWAY_ORIGIN);
    for (const [key, value] of Object.entries(parameters ?? {})) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const headers = {'Content-Type': 'application/json', 'Accept-Language': 'zh-CN'};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    let response;
    try { response = await this.fetch(url, {method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(15000)])}); }
    catch { throw new GatewayError('NETWORK_UNAVAILABLE', '网关连接暂不可用，保留上次统计。'); }
    if (response.status === 401 || response.status === 403) throw new GatewayError('AUTH_EXPIRED', '网关登录已失效，需要重新连接。');
    if (response.status === 429) throw new GatewayError('RATE_LIMITED', '网关请求受限，稍后自动重试。');
    if (!response.ok) throw new GatewayError('GATEWAY_UNAVAILABLE', `网关暂不可用（HTTP ${response.status}）。`);
    let data;
    try { const text = await response.text(); if (text.length > 4 * 1024 * 1024) throw new Error(); data = JSON.parse(text); }
    catch { throw new GatewayError('INVALID_RESPONSE', '网关返回格式无法识别，保留上次统计。'); }
    if (data.code !== 0 || !data.data) throw new GatewayError('INVALID_RESPONSE', '网关未返回有效数据。');
    return data.data;
  }
  acceptSession(data, userID) {
    if (typeof data.access_token !== 'string' || !data.access_token || typeof data.refresh_token !== 'string' || !data.refresh_token || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
      throw new GatewayError('LOGIN_INCOMPLETE', '登录未完成；如账号启用了二次验证，需要先完成验证。');
    }
    if (userID && data.user?.id && data.user.id !== userID) throw new GatewayError('ACCOUNT_MISMATCH', '网关续期返回的账号不匹配，已停止同步。');
    this.session = {accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: this.now() + data.expires_in * 1000, userID: data.user?.id ?? userID};
    if (!Number.isSafeInteger(this.session.userID) || this.session.userID <= 0) throw new GatewayError('LOGIN_INCOMPLETE', '网关未返回有效账号。');
  }
  async persistSession() { await this.credentials.write({refreshToken: this.session.refreshToken, userID: this.session.userID}); }
  async login({email, password}) {
    const data = await this.call('/auth/login', {body: {email, password}});
    this.acceptSession(data); return {userID: this.session.userID};
  }
  async ensureAccess(force = false) {
    if (!force && this.session?.expiresAt > this.now() + 30000) return this.session.accessToken;
    if (!this.authPending) {
      this.authPending = (async () => {
        const saved = this.session ?? await this.credentials.read();
        if (!saved?.refreshToken) throw new GatewayError('NOT_CONFIGURED', '网关尚未连接。');
        const data = await this.call('/auth/refresh', {body: {refresh_token: saved.refreshToken}});
        this.acceptSession(data, saved.userID); await this.persistSession(); return this.session.accessToken;
      })().finally(() => { this.authPending = null; });
    }
    return this.authPending;
  }
  async request(path, parameters) {
    let token = await this.ensureAccess();
    try { return await this.call(path, {accessToken: token, parameters}); }
    catch (error) {
      if (error.code !== 'AUTH_EXPIRED') throw error;
      token = await this.ensureAccess(token === this.session?.accessToken); return await this.call(path, {accessToken: token, parameters});
    }
  }
  async page(parameters = {}) {
    const data = await this.request('/usage', {page: 1, page_size: 100, sort_by: 'created_at', sort_order: 'desc', timezone: 'Asia/Shanghai', ...parameters});
    if (!Array.isArray(data.items) || !Number.isFinite(data.total)) throw new GatewayError('INVALID_RESPONSE', '网关明细格式无法识别。');
    return data;
  }
}
