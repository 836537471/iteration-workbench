import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { isInIteration } from './iterations.mjs';
import { buildReleaseSummary, normalizeReleaseMeta } from './release-ops.mjs';
import { getProfile } from './profile.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_ROOT = join(dirname(new URL(import.meta.url).pathname), '..');

function settingKey(version) {
  const clean = String(version || 'all').trim() || 'all';
  return `release_doc:${clean}`;
}

export function resolveLarkCliBin() {
  const candidates = [
    process.env.LARK_CLI_BIN,
    join(homedir(), '.npm-global/bin/lark-cli'),
    '/opt/homebrew/bin/lark-cli',
    '/usr/local/bin/lark-cli',
    'lark-cli',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (bin === 'lark-cli') return bin;
    if (existsSync(bin)) return bin;
  }
  return 'lark-cli';
}

export function readArchiveFolder(version, { rootDir = DEFAULT_ROOT, archivePath = null } = {}) {
  const profile = getProfile();
  const feishuHost = profile.feishuHost || 'feishu.cn';
  const candidates = [
    archivePath,
    join(rootDir, '.local/document-archive.json'),
    join(rootDir, 'data/document-archive.json'),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const cleanVersion = String(version || '').trim();
      if (cleanVersion && cleanVersion !== 'all' && raw?.iterations?.[cleanVersion]?.token) {
        const iter = raw.iterations[cleanVersion];
        return {
          token: iter.token,
          url: iter.url || `https://${feishuHost}/drive/folder/${iter.token}`,
          name: cleanVersion,
        };
      }
      if (raw?.root?.token) {
        return {
          token: raw.root.token,
          url: raw.root.url || `https://${feishuHost}/drive/folder/${raw.root.token}`,
          name: raw.root.name || '日常需求',
        };
      }
    } catch {
      // ignore malformed archive file
    }
  }
  if (profile.feishuArchiveRootToken) {
    return {
      token: profile.feishuArchiveRootToken,
      url: profile.feishuArchiveRootUrl || `https://${feishuHost}/drive/folder/${profile.feishuArchiveRootToken}`,
      name: '飞书归档目录',
    };
  }
  return { token: null, url: null, name: null };
}

export function getReleaseDoc(store, version = 'all', { rootDir = DEFAULT_ROOT, archivePath = null } = {}) {
  const clean = String(version || 'all').trim() || 'all';
  const saved = store?.getSetting?.(settingKey(clean), null) || null;
  const folder = readArchiveFolder(clean, { rootDir, archivePath });
  if (!saved) {
    if (!folder.url) return null;
    return {
      version: clean,
      title: releaseDocTitle(clean),
      token: null,
      url: null,
      folderToken: folder.token,
      folderUrl: folder.url,
      revisionId: null,
      updatedAt: null,
      status: 'pending',
      error: null,
    };
  }
  return {
    version: clean,
    title: saved.title || releaseDocTitle(clean),
    token: saved.token || null,
    url: saved.url || (saved.token ? `https://gaor4awyz1u.feishu.cn/docx/${saved.token}` : null),
    folderToken: saved.folderToken || folder.token || null,
    folderUrl: saved.folderUrl || folder.url || null,
    revisionId: Number.isFinite(Number(saved.revisionId)) ? Number(saved.revisionId) : null,
    updatedAt: saved.updatedAt || null,
    status: saved.status || (saved.url ? 'synced' : 'pending'),
    error: saved.error || null,
  };
}

export function saveReleaseDoc(store, version = 'all', doc) {
  const clean = String(version || 'all').trim() || 'all';
  store.setSetting(settingKey(clean), doc);
  return doc;
}

export function releaseDocTitle(version = 'all') {
  const clean = String(version || 'all').trim() || 'all';
  return clean === 'all' ? '全部迭代-发版总览与上线清单' : `SOM-${clean}-发版总览与上线清单`;
}

function escapeMdInline(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/</g, '\\<')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function escapeMdCell(text) {
  return escapeMdInline(text).replace(/\|/g, '\\|');
}

function formatCstTime(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return String(iso || '');
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const pick = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')} CST`;
}

async function readSqlContent(entry) {
  if (typeof entry.content === 'string' && entry.content.trim()) return entry.content.trim();
  if (entry.repoDir && entry.ref && entry.path && existsSync(entry.repoDir)) {
    try {
      const { stdout } = await execFileAsync('git', ['show', `${entry.ref}:${entry.path}`], {
        cwd: entry.repoDir,
        timeout: 8000,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (stdout.trim()) return stdout.trim();
    } catch {
      // fall back to local working tree file
    }
  }
  if (entry.repoDir && entry.path) {
    const abs = join(entry.repoDir, entry.path);
    if (existsSync(abs)) {
      try {
        const text = readFileSync(abs, 'utf8').trim();
        if (text) return text;
      } catch {
        // ignore unreadable file
      }
    }
  }
  return null;
}

function classifySqlScript(name, content) {
  const raw = String(content || '');
  const codeLines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('--'));
  const code = codeLines.join('\n');
  const comments = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('--'))
    .join('\n');

  const mergedMatch = comments.match(/(?:已合并进|并入)[^\n]*?([a-zA-Z0-9_.-]+\.sql)/i);
  const mergedInto = mergedMatch ? basename(mergedMatch[1]) : null;
  const hasAlterOrDml = /\b(ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(code);
  const createTableMatch = code.match(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"]?([a-zA-Z0-9_]+)[`"]?/i);
  const alterTables = [...code.matchAll(/\bALTER\s+TABLE\s+[`"]?([a-zA-Z0-9_]+)[`"]?/gi)].map((m) => m[1]);
  const tables = [...new Set([
    ...(createTableMatch ? [createTableMatch[1]] : []),
    ...alterTables,
  ])];
  const isPatchByName = /(patch|alter|migrate|migration|v\d+__)/i.test(String(name || ''));
  const isPureSchemaCreate = Boolean(createTableMatch) && !hasAlterOrDml && !isPatchByName;
  return {
    mergedInto: mergedInto && mergedInto !== basename(String(name || '')) ? mergedInto : null,
    isPatch: hasAlterOrDml || isPatchByName,
    isPureSchemaCreate,
    tables,
  };
}

export async function loadReleaseSqlSnippets(items = [], { version = 'all' } = {}) {
  const scoped = items
    .filter(isInIteration)
    .filter((item) => !version || version === 'all' || item.version === version);
  const byKey = new Map();
  for (const item of scoped) {
    const files = item?.releaseMeta?.analysis?.sqlFiles || [];
    for (const f of files) {
      const repo = String(f?.repo || 'unknown').trim();
      const filePath = String(f?.path || f?.name || '').trim();
      if (!filePath) continue;
      const key = `${repo}::${filePath}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          repo,
          repoDir: f.repoDir || null,
          ref: f.ref || null,
          path: filePath,
          name: f.name || basename(filePath),
          content: f.content || null,
          requirements: [],
        });
      }
      const label = `#${item.id} ${item.title}`;
      if (!byKey.get(key).requirements.includes(label)) {
        byKey.get(key).requirements.push(label);
      }
    }
  }

  const loaded = [];
  for (const entry of byKey.values()) {
    const content = await readSqlContent(entry);
    if (!content) continue;
    const meta = classifySqlScript(entry.name, content);
    loaded.push({ ...entry, content, ...meta });
  }

  const presentFileNames = new Set(loaded.map((e) => e.name));
  const patchedTables = new Set();
  for (const entry of loaded) {
    if (entry.isPatch) {
      for (const tbl of entry.tables) patchedTables.add(tbl);
    }
  }

  const executable = [];
  const notes = [];
  for (const entry of loaded) {
    if (entry.mergedInto && presentFileNames.has(entry.mergedInto)) {
      notes.push(`\`${entry.name}\` 已并入 \`${entry.mergedInto}\` 单条工单，生产同发无需重复执行（测试库如需单独补跑可按需执行）。`);
      continue;
    }
    if (entry.isPureSchemaCreate && entry.tables.some((t) => patchedTables.has(t))) {
      notes.push(`\`${entry.name}\` 为新库全量建表基线，老库上线直接执行上方增量补丁即可。`);
      continue;
    }
    executable.push(entry);
  }

  return { executable, notes };
}

export function buildReleaseDocMarkdown(summary, items = [], { generatedAt = new Date().toISOString(), sqlSnippets = null } = {}) {
  const versionLabel = summary.version && summary.version !== 'all' ? `SOM-${summary.version}` : '全部迭代';
  const scoped = items
    .filter(isInIteration)
    .filter((item) => !summary.version || summary.version === 'all' || item.version === summary.version);
  const itemById = new Map(scoped.map((item) => [item.id, item]));

  const zhNums = ['一', '二', '三', '四', '五', '六', '七', '八'];
  let secIdx = 0;
  const heading = (name) => `## ${zhNums[secIdx++] || secIdx}、${name}`;

  const lines = [
    `> 自动生成于 **${formatCstTime(generatedAt)}**（迭代工作台「智能识别本迭代」同步维护，重复点击原地更新本文档）`,
    '',
    heading('发版概览'),
    '',
    '| 指标 | 当前状态 |',
    '| --- | --- |',
    `| 迭代版本 | ${escapeMdCell(versionLabel)} |`,
    `| 迭代需求 | 共 ${summary.totalRequirements} 项（已完成 ${summary.completedCount} 项） |`,
    `| QA / 上线前准备 | QA 完成 ${summary.qaDoneCount} 项 / 上线前准备完成 ${summary.prepDoneCount} 项 |`,
    `| 待线上核验 / 停滞 | 待核验 ${summary.prodVerifyPendingCount} 项 / 停滞 >= 2 天 ${summary.stagnantCount} 项 |`,
    `| 跨需求 DDL / 索引冲突 | ${summary.conflicts?.length ? `发现 ${summary.conflicts.length} 项高危冲突，必须发版前解决` : '无冲突'} |`,
    '',
  ];

  if (summary.conflicts?.length) {
    lines.push(heading('高危提醒：跨需求 DDL / 索引冲突'), '');
    for (const msg of summary.conflicts) {
      lines.push(`> ⚠️ ${escapeMdInline(msg)}`);
    }
    lines.push('');
  }

  lines.push(heading('上线前 SQL / DMS 工单清单'), '');
  if (summary.sqlItems?.length) {
    lines.push('| 需求 | 状态 | 涉及表 / 索引 | DMS 工单与执行说明 |');
    lines.push('| --- | --- | --- | --- |');
    for (const row of summary.sqlItems) {
      const item = itemById.get(row.id);
      const analysis = item?.releaseMeta?.analysis || {};
      const tables = Array.isArray(analysis.tables) && analysis.tables.length ? analysis.tables.join(', ') : '-';
      const indexes = Array.isArray(analysis.indexes) && analysis.indexes.length ? analysis.indexes.join(', ') : '';
      const target = indexes ? `${tables}（索引：${indexes}）` : tables;
      const statusText = row.status === 'done' ? '已备齐' : '待核对';
      lines.push(`| #${escapeMdCell(row.id)} ${escapeMdCell(row.title)} | ${statusText} | \`${escapeMdCell(target)}\` | ${escapeMdCell(row.note)} |`);
    }
  } else {
    lines.push('- 本迭代暂无需执行的 SQL / DMS 变更。');
  }

  if (sqlSnippets?.executable?.length) {
    lines.push('', '### 本次上线执行 SQL（可直接复制提 DMS 工单）', '');
    const combinedSql = sqlSnippets.executable
      .map((entry) => [
        `-- =====================================================================`,
        `-- 服务：${entry.repo} | 脚本：${entry.path}`,
        `-- 关联需求：${entry.requirements.join('、')}`,
        `-- =====================================================================`,
        entry.content.trim(),
      ].join('\n'))
      .join('\n\n');
    const fence = combinedSql.includes('```') ? '````' : '```';
    lines.push(`${fence}sql`, combinedSql, fence);
  }
  if (sqlSnippets?.notes?.length) {
    lines.push('');
    for (const note of sqlSnippets.notes) {
      lines.push(`> 说明：${note}`);
    }
  }
  lines.push('');

  lines.push(heading('Nacos / 环境变量与灰度配置清单'), '');
  if (summary.configItems?.length) {
    lines.push('| 需求 | 状态 | 配置项与说明 |');
    lines.push('| --- | --- | --- |');
    for (const row of summary.configItems) {
      const statusText = row.status === 'done' ? '已备齐' : '待核对';
      lines.push(`| #${escapeMdCell(row.id)} ${escapeMdCell(row.title)} | ${statusText} | ${escapeMdCell(row.note)} |`);
    }
  } else {
    lines.push('- 本迭代无新增 Nacos 或环境变量配置变更。');
  }
  lines.push('');

  const orderAndRollbackRows = scoped
    .map((item) => {
      const meta = normalizeReleaseMeta(item.releaseMeta);
      if (meta.orderCheck === 'na' && meta.rollbackCheck === 'na') return null;
      if (!meta.orderNote && !meta.rollbackNote) return null;
      return {
        id: item.id,
        title: item.title,
        orderNote: meta.orderNote || '无特殊顺序要求',
        rollbackNote: meta.rollbackNote || '常规轻舟回滚',
      };
    })
    .filter(Boolean);

  lines.push(heading('发版顺序与回滚预案'), '');
  if (orderAndRollbackRows.length) {
    lines.push('| 需求 | 发版顺序 | 回滚预案 |');
    lines.push('| --- | --- | --- |');
    for (const row of orderAndRollbackRows) {
      lines.push(`| #${escapeMdCell(row.id)} ${escapeMdCell(row.title)} | ${escapeMdCell(row.orderNote)} | ${escapeMdCell(row.rollbackNote)} |`);
    }
  } else {
    lines.push('- 暂无需要特殊编排的发版顺序或回滚注意事项。');
  }
  lines.push('');

  lines.push(heading('涉及微服务与需求分支'), '');
  for (const svc of summary.services || []) {
    lines.push(`### ${escapeMdInline(svc.service)}（${svc.count} 项）`, '');
    lines.push('| 需求 | 分支 | 当前状态 | 生产版本 |');
    lines.push('| --- | --- | --- | --- |');
    for (const row of svc.items || []) {
      const item = itemById.get(row.id);
      const reqUrl = item?.source?.url;
      const reqLabel = reqUrl
        ? `[#${escapeMdCell(row.id)} ${escapeMdCell(row.title)}](${reqUrl})`
        : `#${escapeMdCell(row.id)} ${escapeMdCell(row.title)}`;
      const branchLabel = row.branch ? `\`${escapeMdCell(row.branch)}\`` : '-';
      const flags = [
        row.complete ? '已完结' : (row.qaDone ? 'QA完成' : 'QA未完'),
        row.prepDone ? '上线前已核对' : '待上线前准备',
        row.needsProdVerify ? (row.verifyDone ? '线上已核验' : '待线上核验') : null,
      ].filter(Boolean).join(' / ');
      const prodVer = row.prodVersion ? `\`${escapeMdCell(row.prodVersion)}\`` : '-';
      lines.push(`| ${reqLabel} | ${branchLabel} | ${escapeMdCell(flags)} | ${prodVer} |`);
    }
    lines.push('');
  }

  lines.push(heading('上线后数据与监控核验清单'), '');
  if (summary.prodVerifyQueue?.length) {
    lines.push('| 需求 | 复查时间 | 核验要点 |');
    lines.push('| --- | --- | --- |');
    for (const row of summary.prodVerifyQueue) {
      lines.push(`| #${escapeMdCell(row.id)} ${escapeMdCell(row.title)} | ${escapeMdCell(row.remindAt || '上线后')} | ${escapeMdCell(row.note || 'DMS 只读核数与 Grafana 指标巡检')} |`);
    }
  } else {
    lines.push('- 当前无待线上核验项。');
  }
  lines.push('');

  return lines.join('\n');
}

function parseJsonEnvelope(stdout, stderr) {
  const raw = String(stdout || '').trim();
  const idx = raw.indexOf('{');
  if (idx >= 0) {
    try {
      return JSON.parse(raw.slice(idx));
    } catch {
      // fall through
    }
  }
  const errText = String(stderr || raw || '飞书 CLI 无 JSON 返回').trim().slice(0, 260);
  throw new Error(errText);
}

export async function runLarkCli(args, { stdin = null, cwd = DEFAULT_ROOT, timeoutMs = 40000 } = {}) {
  const bin = resolveLarkCliBin();
  const extraPaths = [
    bin !== 'lark-cli' ? dirname(bin) : null,
    join(homedir(), '.npm-global/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    process.env.PATH || '',
  ].filter(Boolean);
  const env = {
    ...process.env,
    PATH: [...new Set(extraPaths.join(':').split(':').filter(Boolean))].join(':'),
    LARK_CLI_NO_PROXY_WARN: '1',
  };

  return await new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error('调用飞书文档 CLI 超时，请稍后重试。'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`启动 lark-cli 失败：${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let envelope;
      try {
        envelope = parseJsonEnvelope(stdout, stderr);
      } catch (parseErr) {
        reject(new Error(`飞书 CLI 执行失败（exit ${code}）：${parseErr.message}`));
        return;
      }
      if (code === 0 && envelope?.ok === true) {
        resolve(envelope);
        return;
      }
      const msg = envelope?.error?.message || envelope?.error?.hint || stderr.trim() || `exit ${code}`;
      const err = new Error(msg);
      err.code = envelope?.error?.code || envelope?.error?.subtype || code;
      err.envelope = envelope;
      reject(err);
    });

    if (stdin !== null && stdin !== undefined) {
      child.stdin.write(String(stdin), 'utf8');
    }
    child.stdin.end();
  });
}

function isMissingDocError(error) {
  const msg = `${error?.message || ''} ${JSON.stringify(error?.envelope || '')}`.toLowerCase();
  return /not\s*found|does\s*not\s*exist|deleted|invalid\s*document|1770002|1770003|文档不存在|已删除/.test(msg);
}

export async function syncIterationReleaseDoc(store, {
  version = 'all',
  usage = null,
  rootDir = DEFAULT_ROOT,
  archivePath = null,
  runner = runLarkCli,
  at = new Date().toISOString(),
} = {}) {
  const cleanVersion = String(version || 'all').trim() || 'all';
  const items = store.list();
  const existing = getReleaseDoc(store, cleanVersion, { rootDir, archivePath });
  const folder = readArchiveFolder(cleanVersion, { rootDir, archivePath });
  const summary = buildReleaseSummary(items, usage, { version: cleanVersion, releaseDoc: existing });
  const sqlSnippets = await loadReleaseSqlSnippets(items, { version: cleanVersion });
  const markdown = buildReleaseDocMarkdown(summary, items, { generatedAt: at, sqlSnippets });
  const title = existing?.title || releaseDocTitle(cleanVersion);

  const createNewDoc = async () => {
    const args = ['docs', '+create', '--as', 'user', '--doc-format', 'markdown', '--title', title];
    if (folder.token) args.push('--parent-token', folder.token);
    else args.push('--parent-position', 'my_library');
    args.push('--content', '-');
    const resp = await runner(args, { stdin: markdown, cwd: rootDir });
    const docData = resp?.data?.document || {};
    const token = docData.document_id || null;
    const fallbackHost = getProfile().feishuHost || 'feishu.cn';
    const url = docData.url || (token ? `https://${fallbackHost}/docx/${token}` : null);
    if (!token || !url) throw new Error('飞书文档创建成功但未返回 document_id / url');
    const saved = saveReleaseDoc(store, cleanVersion, {
      version: cleanVersion,
      title,
      token,
      url,
      folderToken: folder.token || null,
      folderUrl: folder.url || null,
      revisionId: Number.isFinite(Number(docData.revision_id)) ? Number(docData.revision_id) : 1,
      updatedAt: at,
      status: 'created',
      error: null,
    });
    store.event('release_doc_synced', { version: cleanVersion, action: 'created', token, url, at });
    return { action: 'created', doc: saved };
  };

  if (existing?.token) {
    try {
      const resp = await runner(
        ['docs', '+update', '--as', 'user', '--doc', existing.token, '--command', 'overwrite', '--doc-format', 'markdown', '--content', '-'],
        { stdin: markdown, cwd: rootDir },
      );
      const docData = resp?.data?.document || {};
      const revisionId = Number.isFinite(Number(docData.revision_id))
        ? Number(docData.revision_id)
        : (existing.revisionId ? existing.revisionId + 1 : 2);
      const saved = saveReleaseDoc(store, cleanVersion, {
        ...existing,
        version: cleanVersion,
        title,
        folderToken: existing.folderToken || folder.token || null,
        folderUrl: existing.folderUrl || folder.url || null,
        revisionId,
        updatedAt: at,
        status: 'updated',
        error: null,
      });
      store.event('release_doc_synced', { version: cleanVersion, action: 'updated', token: saved.token, url: saved.url, revisionId, at });
      return { action: 'updated', doc: saved };
    } catch (err) {
      if (isMissingDocError(err)) {
        return await createNewDoc();
      }
      throw err;
    }
  }

  return await createNewDoc();
}
