import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { safeChmodSync } from './platform.mjs';

export const WHISTLE_HOST = '127.0.0.1';
export const WHISTLE_PORT = 8899;
export const WHISTLE_RULE_NAME = '轻舟测试泳道';

export const DEFAULT_LANE_SERVICES = Object.freeze([
  // 核心前端（GDP / React 壳子 / SOM / ERP Web）
  'som-web.som',
  'erp-web.erp',
  'admin-web.react-web',
  'react-web.react-web',
  'master-web.react-web',
  // SOM + ERP 核心后端
  'som.som',
  'som-mall.som',
  'erp-distribute-som.som',
  'bi-adapter.som',
  'som-dataproc.som',
  'erp-mall.erp',
  'erp.erp',
  'erp-distribute.erp',
  'erp-hub.erp',
  'erp-export.erp',
]);

export function defaultQingzhouLanePath(rootDir) {
  return join(rootDir, '.local', 'qingzhou-lane.json');
}

export function normalizeServiceList(rawServices) {
  const source = Array.isArray(rawServices) && rawServices.length > 0 ? rawServices : DEFAULT_LANE_SERVICES;
  const seen = new Set();
  const result = [];
  for (const item of source) {
    const cleaned = String(item ?? '').trim();
    if (!cleaned || !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result.length > 0 ? result : [...DEFAULT_LANE_SERVICES];
}

export function resolveLaneInput(rawInput, services = DEFAULT_LANE_SERVICES) {
  const trimmed = String(rawInput ?? '').trim().replace(/^baggage\s*:\s*/i, '').trim();
  if (!trimmed) {
    throw new Error('请先输入迭代号（如 i20261221）或完整 baggage。');
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error('泳道配置不能包含换行符。');
  }

  const normalizedServices = normalizeServiceList(services);
  const iterOnlyMatch = trimmed.match(/^[iI]?(\d{6,10})$/);
  if (iterOnlyMatch) {
    const iteration = `i${iterOnlyMatch[1]}`;
    const baggage = normalizedServices.map((svc) => `${svc}=${iteration}`).join(', ');
    return {
      mode: 'iteration',
      input: iteration,
      iteration,
      baggage,
      services: normalizedServices,
      serviceCount: normalizedServices.length,
    };
  }

  const parts = trimmed
    .split(/[,\uFF0C]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('请先输入有效的迭代号或 baggage（如 som.som=i20261221）。');
  }
  const normalizedParts = [];
  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0 || eqIndex === part.length - 1) {
      throw new Error(`泳道项「${part}」格式无效：填迭代号（如 i20261221）或「服务名.命名空间=小写迭代」。`);
    }
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (!/^[a-zA-Z0-9_.-]+$/.test(key) || !/^[a-zA-Z0-9_.-]+$/.test(val)) {
      throw new Error(`泳道项「${part}」包含非法字符。`);
    }
    normalizedParts.push(`${key}=${val}`);
  }
  const baggage = normalizedParts.join(', ');
  return {
    mode: 'custom',
    input: baggage,
    iteration: null,
    baggage,
    services: normalizedServices,
    serviceCount: normalizedParts.length,
  };
}

export function buildWhistleRule(baggage) {
  const safeVal = JSON.stringify(String(baggage ?? '').trim());
  return [
    '# 轻舟测试泳道（仅匹配 *.ali-test.xlbsoft.com 与 *.ali-dev.xlbsoft.com）',
    '# 严禁添加线上域名；暂停泳道时可在工作台点“关闭”或取消勾选本规则',
    '``` lane-headers.json',
    '{',
    `  "baggage": ${safeVal}`,
    '}',
    '```',
    '**.ali-test.xlbsoft.com enable://capture reqHeaders://{lane-headers.json}',
    '**.ali-dev.xlbsoft.com enable://capture reqHeaders://{lane-headers.json}',
  ].join('\n');
}

function whistleHttpRequest(method, path, form, { host = WHISTLE_HOST, port = WHISTLE_PORT, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : '';
    const req = http.request(
      {
        host,
        port,
        path,
        method,
        timeout: timeoutMs,
        headers: form
          ? {
              'Content-Type': 'application/x-www-form-urlencoded',
              'Content-Length': Buffer.byteLength(body),
            }
          : {},
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode || 0, data }));
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Whistle 响应超时'));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function buildExecEnv() {
  const extraPaths = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'];
  const current = process.env.PATH || '';
  const merged = [...new Set([...extraPaths, ...current.split(':').filter(Boolean)])].join(':');
  return { ...process.env, PATH: merged };
}

export function createWhistleClient({ host = WHISTLE_HOST, port = WHISTLE_PORT } = {}) {
  const ensureRunning = async () => {
    try {
      const res = await whistleHttpRequest('GET', '/cgi-bin/init', null, { host, port, timeoutMs: 1800 });
      if (res.status === 200) return true;
    } catch {
      // Not running yet, try starting w2 below.
    }
    try {
      execFileSync('w2', ['start', '-p', String(port), '-H', host], {
        env: buildExecEnv(),
        stdio: 'pipe',
        timeout: 15000,
      });
    } catch (err) {
      throw new Error(`本地 Whistle 代理未运行且自动启动失败，请确认已安装 w2（${err.message}）。`);
    }
    const verify = await whistleHttpRequest('GET', '/cgi-bin/init', null, { host, port, timeoutMs: 2500 });
    if (verify.status !== 200) {
      throw new Error(`本地 Whistle 启动后仍无法连接（HTTP ${verify.status}）。`);
    }
    return true;
  };

  return {
    ensureRunning,
    async applyRule(baggage) {
      await ensureRunning();
      const value = buildWhistleRule(baggage);
      const addRes = await whistleHttpRequest('POST', '/cgi-bin/rules/add', { name: WHISTLE_RULE_NAME, value }, { host, port });
      if (addRes.status !== 200) throw new Error(`写入 Whistle 规则失败（HTTP ${addRes.status}）。`);
      const selRes = await whistleHttpRequest('POST', '/cgi-bin/rules/select', { name: WHISTLE_RULE_NAME, value }, { host, port });
      if (selRes.status !== 200) throw new Error(`启用 Whistle 规则失败（HTTP ${selRes.status}）。`);
    },
    async disableRule(baggage = '') {
      await ensureRunning();
      const value = buildWhistleRule(baggage);
      const res = await whistleHttpRequest('POST', '/cgi-bin/rules/unselect', { name: WHISTLE_RULE_NAME, value }, { host, port });
      if (res.status !== 200) throw new Error(`关闭 Whistle 规则失败（HTTP ${res.status}）。`);
    },
    async readStatus() {
      const res = await whistleHttpRequest('GET', '/cgi-bin/init', null, { host, port, timeoutMs: 1800 });
      const init = JSON.parse(res.data || '{}');
      const rule = (init.rules?.list || []).find((item) => item.name === WHISTLE_RULE_NAME);
      const match = (rule?.data || '').match(/"baggage"\s*:\s*"([^"]*)"/);
      return {
        running: true,
        selected: rule?.selected === true,
        baggage: match ? match[1] : '',
      };
    },
  };
}

export function readQingzhouLaneRecord(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const services = normalizeServiceList(raw.services);
    const baggage = typeof raw.baggage === 'string' ? raw.baggage.trim() : '';
    const input = typeof raw.input === 'string' ? raw.input.trim() : baggage;
    const iteration = typeof raw.iteration === 'string' && raw.iteration.trim() ? raw.iteration.trim() : null;
    const mode = raw.mode === 'iteration' || raw.mode === 'custom' ? raw.mode : (iteration ? 'iteration' : (baggage ? 'custom' : null));
    const serviceCount = baggage ? baggage.split(',').map((s) => s.trim()).filter(Boolean).length : services.length;
    return {
      enabled: raw.enabled === true && Boolean(baggage),
      input,
      iteration,
      mode,
      baggage,
      services,
      serviceCount,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return null;
  }
}

export function summarizeQingzhouLane(record) {
  if (!record) {
    return {
      enabled: false,
      input: '',
      iteration: null,
      mode: null,
      baggage: '',
      services: [...DEFAULT_LANE_SERVICES],
      serviceCount: DEFAULT_LANE_SERVICES.length,
      updatedAt: null,
    };
  }
  return {
    enabled: record.enabled === true && Boolean(record.baggage),
    input: record.input || '',
    iteration: record.iteration || null,
    mode: record.mode || null,
    baggage: record.baggage || '',
    services: normalizeServiceList(record.services),
    serviceCount: record.serviceCount || (record.baggage ? record.baggage.split(',').filter(Boolean).length : DEFAULT_LANE_SERVICES.length),
    updatedAt: record.updatedAt || null,
  };
}

export function readQingzhouLaneSummary(filePath) {
  return summarizeQingzhouLane(readQingzhouLaneRecord(filePath));
}

function writeQingzhouLaneRecord(filePath, record) {
  if (!filePath) return;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  safeChmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  safeChmodSync(filePath, 0o600);
}

export async function applyQingzhouLane(
  filePath,
  rawInput,
  { services, whistle = createWhistleClient(), now = () => new Date().toISOString() } = {}
) {
  const existing = readQingzhouLaneRecord(filePath);
  const targetServices = normalizeServiceList(services ?? existing?.services);
  const resolved = resolveLaneInput(rawInput, targetServices);
  await whistle.applyRule(resolved.baggage);
  const record = {
    enabled: true,
    input: resolved.input,
    iteration: resolved.iteration,
    mode: resolved.mode,
    baggage: resolved.baggage,
    services: targetServices,
    serviceCount: resolved.serviceCount,
    updatedAt: now(),
  };
  writeQingzhouLaneRecord(filePath, record);
  return summarizeQingzhouLane(record);
}

export async function disableQingzhouLane(
  filePath,
  { whistle = createWhistleClient(), now = () => new Date().toISOString() } = {}
) {
  const existing = readQingzhouLaneRecord(filePath);
  const services = normalizeServiceList(existing?.services);
  await whistle.disableRule(existing?.baggage || '');
  const record = {
    enabled: false,
    input: existing?.input || '',
    iteration: existing?.iteration || null,
    mode: existing?.mode || null,
    baggage: existing?.baggage || '',
    services,
    serviceCount: existing?.serviceCount || services.length,
    updatedAt: now(),
  };
  writeQingzhouLaneRecord(filePath, record);
  return summarizeQingzhouLane(record);
}
