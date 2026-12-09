import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { safeChmodSync } from './platform.mjs';

export function defaultTestTokenPath(rootDir) {
  return join(rootDir, '.local', 'test-token.json');
}

export function isSameLocalDay(isoString, now = Date.now()) {
  if (!isoString) return false;
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return false;
  const ref = new Date(now);
  return date.getFullYear() === ref.getFullYear()
    && date.getMonth() === ref.getMonth()
    && date.getDate() === ref.getDate();
}

export function readTestTokenRecord(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const token = typeof raw?.token === 'string' ? raw.token.trim() : '';
    if (!token) return null;
    return {
      token,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return null;
  }
}

export function summarizeTestToken(record, now = Date.now()) {
  if (!record?.token) {
    return {
      configured: false,
      updatedAt: null,
      last4: null,
      isToday: false,
    };
  }
  const token = record.token;
  return {
    configured: true,
    updatedAt: record.updatedAt || null,
    last4: token.length >= 4 ? token.slice(-4) : token,
    isToday: isSameLocalDay(record.updatedAt, now),
  };
}

export function readTestTokenSummary(filePath, now = Date.now()) {
  return summarizeTestToken(readTestTokenRecord(filePath), now);
}

export function writeTestToken(filePath, rawToken, now = () => new Date().toISOString()) {
  const token = String(rawToken ?? '').trim();
  if (!token) {
    clearTestToken(filePath);
    return summarizeTestToken(null);
  }
  if (/[\r\n]/.test(token)) {
    throw new Error('测试环境 Token 不能包含换行符。');
  }
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = { token, updatedAt: now() };
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  safeChmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  safeChmodSync(filePath, 0o600);
  return summarizeTestToken(record);
}

export function clearTestToken(filePath) {
  if (filePath && existsSync(filePath)) {
    unlinkSync(filePath);
  }
  return summarizeTestToken(null);
}
