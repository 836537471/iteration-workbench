import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getProfile } from './profile.mjs';
import { resolveLarkCliBin } from './release-doc.mjs';
import { buildCrossPlatformEnv, execOptionsForBinary } from './platform.mjs';
import { deriveRequirementState } from './workflow.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_SOM_BOARD = {
  baseToken: 'ZzdSbn9j4aZmBasw4uRcqFDLnte',
  tableId: 'tblt0tJVgM6Ws6Y7',
  url: 'https://gaor4awyz1u.feishu.cn/base/ZzdSbn9j4aZmBasw4uRcqFDLnte',
};

export function loadTeamBoardConfig(rootDir) {
  const packPath = join(rootDir, 'config', 'packs', 'som.json');
  if (existsSync(packPath)) {
    try {
      const pack = JSON.parse(readFileSync(packPath, 'utf8'));
      if (pack?.teamBoard?.baseToken && pack?.teamBoard?.tableId) {
        return pack.teamBoard;
      }
    } catch { /* fallback to default */ }
  }
  return DEFAULT_SOM_BOARD;
}

function mapStageLabel(item) {
  const derived = item.derived || deriveRequirementState(item);
  if (derived.complete) return '8-已上线核验';
  const key = derived.focusStepKey || 'confirm';
  const map = {
    sync: '1-需求澄清',
    confirm: '1-需求澄清',
    documents: '2-技术设计',
    designFormat: '2-技术设计',
    branch: '3-并行开发中',
    implement: '3-并行开发中',
    review: '4-代码审查',
    deploy: '5-测试部署与冒烟',
    curl: '5-测试部署与冒烟',
    ready: '5-测试部署与冒烟',
    cases: '5-测试部署与冒烟',
    qa: '6-QA验收中',
    releasePrep: '7-待发版',
    prodVerify: '8-已上线核验',
  };
  return map[key] || '1-需求澄清';
}

async function runLarkBase(args) {
  const larkBin = resolveLarkCliBin();
  if (!larkBin) throw new Error('未检测到 lark-cli，无法同步到飞书团队作战总盘。');
  const opts = execOptionsForBinary(larkBin, {
    timeout: 25000,
    maxBuffer: 8 * 1024 * 1024,
    env: buildCrossPlatformEnv(),
  });
  const { stdout } = await execFileAsync(larkBin, ['base', ...args], opts);
  return JSON.parse(stdout);
}

function parseRecordRows(resp) {
  const fields = resp?.data?.fields || [];
  const dataRows = resp?.data?.data || [];
  const recordIds = resp?.data?.record_id_list || [];
  return dataRows.map((row, idx) => {
    const map = {};
    fields.forEach((f, i) => { map[f] = row[i]; });
    return { recordId: recordIds[idx] || null, fields: map };
  });
}

export async function listTeamBoardRecords(board) {
  const resp = await runLarkBase([
    '+record-list',
    '--as', 'user',
    '--base-token', board.baseToken,
    '--table-id', board.tableId,
    '--format', 'json',
    '--limit', '200',
  ]);
  return parseRecordRows(resp);
}

export async function syncWorkbenchToTeamBoard(store, {
  rootDir,
  id = null,
  version = null,
  mode = '全栈自闭环(Java+PC/RN)',
} = {}) {
  const profile = getProfile();
  const board = loadTeamBoardConfig(rootDir);
  let items = store.list();
  if (id) items = items.filter((it) => it.id === String(id));
  if (version) items = items.filter((it) => String(it.version || '').includes(String(version).replace(/^SOM-/i, '')));

  if (!items.length) {
    return { ok: true, boardUrl: board.url, synced: 0, records: [], message: '没有匹配的需求可同步。' };
  }

  const existingRows = await listTeamBoardRecords(board);
  const byReqId = new Map();
  for (const r of existingRows) {
    const reqId = String(r.fields['需求ID'] || '').trim();
    if (reqId && r.recordId) byReqId.set(reqId, r.recordId);
  }

  const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
  const synced = [];

  for (const item of items) {
    const derived = item.derived || deriveRequirementState(item);
    const repoSummary = (item.branches || []).length
      ? item.branches.map((b) => (typeof b === 'string' ? b : `${b.repo || ''}:${b.name || ''}`)).join('; ')
      : (item.repos || []).map((r) => (typeof r === 'string' ? r : `${r.name || r.repo || ''}:${r.branch || ''}`)).join('; ');
    const rm = item.releaseMeta || {};
    const fieldMap = {
      '需求ID': String(item.id),
      '需求名称': String(item.title || ''),
      '规划迭代': `${item.department || profile.department || 'SOM'}-${item.version || ''}`,
      '负责人': String(profile.owner || '本人'),
      '交付模式': [mode],
      '当前阶段': [mapStageLabel(item)],
      '阻塞/卡点': String(derived.blocker?.reason || derived.blocker?.label || '无'),
      '涉及服务与分支': repoSummary || '待登记',
      'SQL/DDL与DMS工单': String(rm.sqlNote || (rm.sqlCheck === 'na' ? '无' : '待核对')),
      'Nacos/灰度配置': String(rm.configNote || (rm.configCheck === 'na' ? '无' : '待核对')),
      '跨人分支冲突预警': '已接入 scan-iter 扫描',
      '飞书需求链接': String(item.source?.url || `https://project.feishu.cn/xlb/story/detail/${item.id}`),
      '最后同步时间': now,
    };

    const existingRecId = byReqId.get(String(item.id));
    const upsertArgs = [
      '+record-upsert',
      '--as', 'user',
      '--base-token', board.baseToken,
      '--table-id', board.tableId,
      '--json', JSON.stringify(fieldMap),
    ];
    if (existingRecId) upsertArgs.push('--record-id', existingRecId);

    const res = await runLarkBase(upsertArgs);
    synced.push({
      id: item.id,
      title: item.title,
      action: existingRecId ? 'updated' : 'created',
      recordId: res?.data?.record_id || existingRecId || null,
      stage: mapStageLabel(item),
    });
  }

  return {
    ok: true,
    boardUrl: board.url,
    synced: synced.length,
    records: synced,
  };
}
