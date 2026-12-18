import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getProfile } from './profile.mjs';
import { buildCrossPlatformEnv, execOptionsForBinary, resolveCliBinary } from './platform.mjs';

const execFileAsync = promisify(execFile);

export function resolveMeegleBinary({ env = process.env } = {}) {
  return resolveCliBinary('meegle', { env, envVar: 'MEEGLE_BIN' });
}

function extractVersionsFromFields(fields, department = 'SOM') {
  const found = new Set();
  const raw = JSON.stringify(fields || []);
  const re = new RegExp(`(?:${department}[-_]|I|\\b)(20\\d{6})\\b`, 'gi');
  for (const m of raw.matchAll(re)) {
    found.add(m[1]);
  }
  return [...found].sort().reverse();
}

function extractOwnerId(roleMembers, ownerName) {
  if (!Array.isArray(roleMembers) || !ownerName) return '';
  for (const role of roleMembers) {
    for (const m of role?.members || []) {
      if (m?.name === ownerName && m?.key) return String(m.key);
    }
  }
  return '';
}

export function detectSurfacesFromMeegleData(data) {
  const roles = data?.work_item_attribute?.role_members || [];
  const hasMembers = (re) => roles.some((r) => re.test(String(r?.name || '')) && Array.isArray(r?.members) && r.members.length > 0);
  const fieldsStr = JSON.stringify(data?.work_item_fields || []);
  const java = hasMembers(/后端|Server/i);
  const pc = hasMembers(/前端|PC|Web/i);
  const rn = hasMembers(/APP|RN|移动|客户端|Android|iOS|小程序/i) || /remote-app-|React\s*Native|掌柜APP/i.test(fieldsStr);
  return {
    java: java || (!pc && !rn),
    pc,
    rn,
    suggestedMode: !java && (pc || rn) ? 'frontend' : (java && !pc && !rn ? 'backend' : 'fullstack'),
    source: 'meegle_roles',
    detectedAt: new Date().toISOString(),
  };
}

async function execMeegleJson(args, { meegleBin = resolveMeegleBinary() } = {}) {
  if (!meegleBin) {
    throw new Error('未检测到 meegle CLI，请先安装并执行 meegle auth login 后重试。');
  }
  const opts = execOptionsForBinary(meegleBin, {
    timeout: 25000,
    maxBuffer: 8 * 1024 * 1024,
    env: buildCrossPlatformEnv(),
  });
  const { stdout } = await execFileAsync(meegleBin, args, opts);
  return JSON.parse(stdout);
}

export async function fetchMeegleWorkItem(workItemId, { projectKey = 'xlb', meegleBin = resolveMeegleBinary() } = {}) {
  return execMeegleJson(
    ['workitem', 'get', '--project-key', projectKey, '--work-item-id', String(workItemId), '--fields', '["_all"]', '--format', 'json'],
    { meegleBin },
  );
}

function parseMoqlField(fieldList, key) {
  const f = (fieldList || []).find((x) => x.key === key);
  if (!f || !f.value) return null;
  if (f.value.long_value !== undefined) return String(f.value.long_value);
  if (f.value.string_value !== undefined) return String(f.value.string_value);
  if (Array.isArray(f.value.key_label_value_list)) {
    return f.value.key_label_value_list.map((v) => v.label || v.key).filter(Boolean);
  }
  if (Array.isArray(f.value.work_item_value_list)) {
    return f.value.work_item_value_list.map((v) => v.name || String(v.id)).filter(Boolean);
  }
  return f.value;
}

export async function queryMyStoriesFromMeegle({
  projectKey = 'xlb',
  limit = 40,
  meegleBin = resolveMeegleBinary(),
} = {}) {
  const mql = `SELECT work_item_id, name, work_item_status, field_4e9b7d FROM ${projectKey}.story WHERE array_contains(\`__后端负责人\`, current_login_user()) ORDER BY updated_at DESC LIMIT ${limit}`;
  const resp = await execMeegleJson(
    ['workitem', 'query', '--project-key', projectKey, '--mql', mql, '--format', 'json'],
    { meegleBin },
  );
  if (resp?.error) {
    throw new Error(resp.error.message || 'meegle MQL 查询失败');
  }
  const rows = resp?.data?.['1'] || Object.values(resp?.data || {}).flat();
  const items = [];
  for (const row of rows) {
    const fl = row?.moql_field_list || [];
    const id = parseMoqlField(fl, 'work_item_id');
    const title = parseMoqlField(fl, 'name') || '';
    const statusArr = parseMoqlField(fl, 'work_item_status');
    const statusLabel = Array.isArray(statusArr) ? statusArr[0] || '' : String(statusArr || '');
    const verRaw = parseMoqlField(fl, 'field_4e9b7d');
    const versions = extractVersionsFromFields(verRaw);
    if (!id) continue;
    items.push({
      id: String(id),
      title: String(title),
      statusLabel,
      version: versions[0] || '',
      versions,
    });
  }
  return items;
}

/**
 * 替代 ChromeRequirementReader：点击菜单栏「刷新/一键同步」时直接走 meegle CLI API 静默拉取，
 * 无需开启 Chrome 远程调试，无 Allow 弹窗；若本机未装/未登录 meegle 则自动回退到 fallbackReader。
 */
export class MeegleRequirementReader {
  constructor({ projectKey = 'xlb', fallbackReader = null } = {}) {
    this.projectKey = projectKey;
    this.fallbackReader = fallbackReader;
  }

  async read(onProgress = () => {}, context = {}) {
    const meegleBin = resolveMeegleBinary();
    if (!meegleBin && this.fallbackReader) {
      return this.fallbackReader.read(onProgress, context);
    }
    const profile = getProfile();
    const department = profile.department || 'SOM';
    const ownerId = profile.ownerId || '';
    const recordedAt = new Date().toISOString();

    onProgress('正在通过飞书 Meegle CLI 静默拉取你的研发需求（免 Chrome）…');
    let rawItems;
    try {
      rawItems = await queryMyStoriesFromMeegle({ projectKey: this.projectKey, meegleBin });
    } catch (err) {
      if (this.fallbackReader) {
        onProgress(`Meegle 拉取失败（${err.message}），尝试回退轻舟 MCP / Chrome…`);
        return this.fallbackReader.read(onProgress, context);
      }
      throw err;
    }

    const active = rawItems.filter((it) => /^\d{8}$/.test(it.version));
    const skippedItems = rawItems
      .filter((it) => !/^\d{8}$/.test(it.version))
      .map((it) => ({ id: it.id, title: it.title, reason: '未分配8位规划迭代版本' }));

    const versions = [...new Set(active.flatMap((it) => (it.versions.length ? it.versions : [it.version])))].sort().reverse();
    const items = active.map((it) => ({
      id: it.id,
      title: it.title,
      version: it.version,
      ...(it.versions.length > 1 ? { versions: it.versions } : {}),
      department,
      ownerId,
      statusLabel: it.statusLabel,
      source: {
        url: `https://project.feishu.cn/${this.projectKey}/story/detail/${it.id}`,
        projectKey: this.projectKey,
        selectionMode: 'meegle_cli',
        recordedAt,
      },
    }));

    return {
      scope: {
        version: versions[0] || '20261221',
        versions: versions.length ? versions : ['20261221'],
        ownerId,
        selectionMode: 'meegle_cli',
      },
      completeVersions: versions,
      coverage: 'meegle_api',
      recordedAt,
      items,
      qaChecks: [],
      qaWarnings: [],
      skippedItems,
    };
  }

  async close() {
    if (this.fallbackReader?.close) await this.fallbackReader.close();
  }
}

export async function syncMeegleToStore(store, {
  ids = [],
  projectKey = 'xlb',
  version = '',
  department,
  owner,
} = {}) {
  const profile = getProfile();
  const effDept = department || profile.department || 'SOM';
  const effOwner = owner || profile.owner || '本人';
  const now = new Date().toISOString();
  const cleanIds = ids
    .flatMap((v) => String(v || '').split(','))
    .map((s) => s.trim())
    .filter((s) => /^\d{6,20}$/.test(s));

  // 若不传 --id，直接批量同步当前登录用户的全部活跃需求！
  if (!cleanIds.length) {
    const reader = new MeegleRequirementReader({ projectKey });
    const snap = await reader.read();
    const imported = [];
    for (const row of snap.items) {
      const existing = store.get(row.id);
      const patch = {
        ...(existing || {}),
        ...row,
        iterationMembership: { status: 'active', version: row.version, checkedAt: now },
        steps: {
          ...(existing?.steps || {}),
          sync: existing?.steps?.sync?.status === 'done'
            ? existing.steps.sync
            : {
                status: 'done',
                evidence: `${now} 通过 meegle CLI 无头批量静默同步（${effDept}-${row.version}，状态：${row.statusLabel || '已核实'}），免 Chrome 远程调试。`,
                completedAt: now,
              },
        },
      };
      store.import([patch]);
      imported.push({ id: row.id, title: row.title, version: row.version, statusLabel: row.statusLabel });
    }
    return { mode: 'meegle_cli_batch', syncedAt: now, count: imported.length, imported, skipped: snap.skippedItems.length, errors: [] };
  }

  const imported = [];
  const errors = [];

  for (const id of cleanIds) {
    try {
      const data = await fetchMeegleWorkItem(id, { projectKey });
      const attr = data?.work_item_attribute || {};
      const title = attr.work_item_name || `需求 #${id}`;
      const statusLabel = attr.work_item_status?.name || '';
      const detectedVersions = extractVersionsFromFields(data?.work_item_fields, effDept);
      const primaryVersion = (version && /^\d{8}$/.test(version) ? version : detectedVersions[0]) || '20261221';
      const ownerId = extractOwnerId(attr.role_members, effOwner) || profile.ownerId || '';
      const detectedSurfaces = detectSurfacesFromMeegleData(data);
      const url = `https://project.feishu.cn/${projectKey}/story/detail/${id}`;
      const existing = store.get(id);

      const patch = {
        ...(existing || {}),
        id,
        title,
        version: primaryVersion,
        ...(detectedVersions.length > 1 ? { versions: detectedVersions } : {}),
        department: effDept,
        ownerId,
        statusLabel,
        detectedSurfaces,
        source: {
          ...(existing?.source || {}),
          url,
          projectKey,
          selectionMode: 'meegle_cli',
          recordedAt: now,
        },
        iterationMembership: {
          status: 'active',
          version: primaryVersion,
          checkedAt: now,
        },
        steps: {
          ...(existing?.steps || {}),
          sync: existing?.steps?.sync?.status === 'done'
            ? existing.steps.sync
            : {
                status: 'done',
                evidence: `${now} 通过 meegle CLI 无头静默同步飞书需求 #${id}（${effDept}-${primaryVersion}，状态：${statusLabel || '已核实'}），免 Chrome 远程调试。`,
                completedAt: now,
              },
        },
      };
      store.import([patch]);
      imported.push({ id, title, version: primaryVersion, statusLabel, url });
    } catch (err) {
      errors.push({ id, error: err?.stderr?.trim() || err?.message || String(err) });
    }
  }

  return {
    mode: 'meegle_cli_headless',
    syncedAt: now,
    count: imported.length,
    imported,
    errors,
  };
}
