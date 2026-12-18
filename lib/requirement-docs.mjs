import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { resolveReqArtifactDir } from './worker-pool.mjs';

const CORE_DOC_META = {
  '01-clarify.md': { title: 'PRD 预审与澄清结论', order: 10 },
  '02-design.md': { title: '全栈技术方案与设计文档', order: 20 },
  '02b-api-contract.md': { title: '接口文档（增量 API 契约）', order: 22 },
  '03-design-review.md': { title: '技术方案评审记录', order: 25 },
  '03-test-cases.md': { title: '精简研发自测清单', order: 30 },
  '04-code-review.md': { title: '全栈代码审查报告', order: 40 },
  '04-verify-report.md': { title: '自测验证留痕报告', order: 45 },
  '05-test-report.md': { title: 'Qoder 自测流程与实测报告', order: 48 },
  '05-smoke-report.md': { title: '测试冒烟验证报告', order: 50 },
  '06-release-notes.md': { title: '发版核对说明', order: 60 },
};

const FEISHU_CATEGORY_ORDER = {
  story: 10,
  prd: 20,
  design: 30,
  api: 32,
  test: 34,
  minutes: 40,
  release: 50,
  wiki: 60,
  doc: 65,
  sheet: 70,
  base: 75,
  board: 80,
  file: 85,
  other: 90,
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const CODE_EXTS = new Set(['.json', '.xml', '.mmd', '.sql', '.yaml', '.yml', '.sh', '.py', '.ts', '.tsx', '.js', '.mjs', '.java']);
const TEXT_EXTS = new Set(['.txt', '.log', '.csv']);
const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db']);

export function sanitizeExternalUrl(raw) {
  let s = String(raw || '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  // 截断中文标点/空白/Markdown 尾随符号
  s = s.replace(/[\s\u3000"'<>`（()）\[\]【】《》「」『』，。；：！？]+.*$/, '');
  s = s.replace(/[.,;!?]+$/, '');
  try {
    const u = new URL(s);
    if (!/^https?:$/i.test(u.protocol)) return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function normalizeFeishuDedupKey(rawUrl) {
  const clean = sanitizeExternalUrl(rawUrl);
  if (!clean) return '';
  try {
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.replace(/\/+$/, '');
    // project.feishu.cn/<project>/story/detail/<id> 归一到 story/<id>
    const storyMatch = path.match(/\/(story|issue)\/detail\/(\d+)/i);
    if (host === 'project.feishu.cn' && storyMatch) {
      return `project:${storyMatch[1].toLowerCase()}:${storyMatch[2]}`;
    }
    return `${host}${path}`;
  } catch {
    return clean;
  }
}

function isFeishuDocUrl(rawUrl) {
  const clean = sanitizeExternalUrl(rawUrl);
  if (!clean) return false;
  try {
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    if (host === 'open.feishu.cn' || host === 'open.larkoffice.com') return false;
    if (!/(^|\.)(feishu\.cn|larkoffice\.com)$/i.test(host)) return false;
    if (host === 'project.feishu.cn') return /\/(story|issue)\/detail\/\d+/i.test(u.pathname);
    return /^\/(wiki|docx|docs|minutes|sheets|base|board|file|mindnotes|slides|drive\/folder)\//i.test(u.pathname);
  } catch {
    return false;
  }
}

function inferFeishuDocMeta(url, hint = {}) {
  const clean = sanitizeExternalUrl(url);
  let pathname = '';
  let host = '';
  try {
    const u = new URL(clean);
    pathname = u.pathname;
    host = u.hostname.toLowerCase();
  } catch { /* ignore */ }

  const token = pathname.split('/').filter(Boolean).pop() || '';
  if (hint.category && hint.label) {
    return { category: hint.category, label: hint.label, badge: hint.badge || hint.label, token };
  }
  if (host === 'project.feishu.cn') {
    return { category: 'story', label: hint.label || '飞书原单', badge: '原单', token };
  }
  if (/^\/minutes\//i.test(pathname)) {
    return { category: 'minutes', label: hint.label || '需求会议妙记', badge: '妙记', token };
  }
  if (/^\/docx\//i.test(pathname) || /^\/docs\//i.test(pathname)) {
    const ctx = `${hint.label || ''} ${hint.context || ''}`;
    if (hint.docType === 'api' || /接口文档|api[\s_-]?doc|api[\s_-]?contract|02b-api/i.test(ctx)) {
      return { category: 'api', label: hint.label || '飞书接口文档', badge: '接口文档', token };
    }
    if (hint.docType === 'test' || /测试文档|自测报告|自测流程|05-test-report/i.test(ctx)) {
      return { category: 'test', label: hint.label || '飞书测试文档', badge: '测试文档', token };
    }
    const isDesign = hint.docType === 'design' || hint.isDesign || /设计|方案|design|n3b/i.test(ctx);
    return {
      category: isDesign ? 'design' : 'doc',
      label: hint.label || (isDesign ? '飞书技术设计文档' : '飞书云文档'),
      badge: isDesign ? '设计文档' : '云文档',
      token,
    };
  }
  if (/^\/wiki\//i.test(pathname)) {
    const isDesign = hint.isDesign || /设计文档|技术方案|写回/i.test(String(hint.context || ''));
    return {
      category: isDesign ? 'design' : 'wiki',
      label: hint.label || (isDesign ? '飞书技术设计文档' : '飞书知识库文档'),
      badge: isDesign ? '设计文档' : '知识库',
      token,
    };
  }
  if (/^\/sheets\//i.test(pathname)) {
    return { category: 'sheet', label: hint.label || '飞书电子表格', badge: '表格', token };
  }
  if (/^\/base\//i.test(pathname)) {
    return { category: 'base', label: hint.label || '飞书多维表格', badge: '多维表', token };
  }
  if (/^\/board\//i.test(pathname)) {
    return { category: 'board', label: hint.label || '飞书画板', badge: '画板', token };
  }
  if (/^\/file\//i.test(pathname)) {
    return { category: 'file', label: hint.label || '飞书云文件', badge: '文件', token };
  }
  return { category: 'other', label: hint.label || '飞书关联文档', badge: '飞书', token };
}

function extractUrlsFromTextWithContext(text) {
  const results = [];
  const lines = String(text || '').split(/\r?\n/);
  const urlRe = /https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g;
  for (const line of lines) {
    if (!line.includes('http')) continue;
    let m;
    while ((m = urlRe.exec(line)) !== null) {
      const clean = sanitizeExternalUrl(m[0]);
      if (clean && isFeishuDocUrl(clean)) {
        // 如果行内存在 Markdown 链接 [标题](url)，优先提取标题
        const escaped = m[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const mdMatch = line.match(new RegExp(`\\[([^\\]]{2,48})\\]\\(${escaped}`));
        results.push({
          url: clean,
          context: line.slice(0, 140),
          linkText: mdMatch ? mdMatch[1].trim() : '',
        });
      }
    }
  }
  return results;
}

function classifyLocalFileKind(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === '.md' || e === '.markdown') return 'markdown';
  if (IMAGE_EXTS.has(e)) return 'image';
  if (CODE_EXTS.has(e)) return 'code';
  if (TEXT_EXTS.has(e)) return 'text';
  return 'binary';
}

function humanTitleForFile(name, group, repo = '') {
  if (CORE_DOC_META[name]) return CORE_DOC_META[name].title;
  if (group === 'iteration' && name === '02-cross-impact-matrix.md') return '跨需求关联与防冲突矩阵';
  if (group === 'feishu_assets') {
    if (name === 'design-doc.xml') return '飞书设计文档源稿 (XML)';
    if (name.endsWith('.mmd')) return `架构/流程图源码 (${name.replace(/\.mmd$/i, '')})`;
    if (/^preview_/i.test(name)) return `飞书画板预览图 (${name.replace(/^preview_/i, '')})`;
    if (name === 'gen_doc.py') return '飞书文档生成脚本';
  }
  if (group === 'worktree') {
    const stem = basename(name, extname(name));
    return repo ? `[${repo}] ${stem}` : stem;
  }
  if (/^prd[_-]?(raw|fetch)/i.test(name)) return `PRD 原始抓取 (${name})`;
  if (/^wb[_-]?status/i.test(name)) return `工作台状态快照 (${name})`;
  return name;
}

function listChangedMarkdownInWorktree(repoDir) {
  if (!repoDir || !existsSync(repoDir)) return [];
  const relSet = new Set();
  const runGit = (args) => {
    try {
      return execFileSync('git', args, {
        cwd: repoDir,
        encoding: 'utf8',
        timeout: 1800,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return '';
    }
  };
  // 1) 未提交的新增/修改 .md 文件
  const statusOut = runGit(['status', '--porcelain', '--', '*.md', '**/*.md']);
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const flag = line.slice(0, 2);
    if (flag.includes('D')) continue;
    let filePart = line.slice(3).trim();
    if (filePart.includes(' -> ')) filePart = filePart.split(' -> ').pop().trim();
    filePart = filePart.replace(/^"|"$/g, '');
    if (filePart.endsWith('.md')) relSet.add(filePart);
  }
  // 2) 本分支相对 prod / main 新增或修改的 .md 文件
  const baseCandidates = ['origin/prod', 'origin/main', 'origin/master'];
  for (const base of baseCandidates) {
    const check = runGit(['rev-parse', '--verify', '--quiet', base]).trim();
    if (!check) continue;
    const diffOut = runGit(['diff', '--name-only', '--diff-filter=AMR', `${base}...HEAD`, '--', '*.md', '**/*.md']);
    for (const line of diffOut.split(/\r?\n/)) {
      const rel = line.trim();
      if (rel && rel.endsWith('.md')) relSet.add(rel);
    }
    break;
  }
  return [...relSet].sort();
}

function buildLocalDocRecord({ key, fullPath, name, relPath, group, groupLabel, repo = '', order = 100, includePreview = true }) {
  let st;
  try {
    st = statSync(fullPath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  const ext = extname(name).toLowerCase();
  const kind = classifyLocalFileKind(ext);
  let preview = '';
  let rawTextForUrlScan = '';
  if (kind === 'markdown' || kind === 'code' || kind === 'text') {
    try {
      const content = readFileSync(fullPath, 'utf8');
      rawTextForUrlScan = content;
      if (includePreview) preview = content.slice(0, 16000);
    } catch { /* ignore */ }
  }
  return {
    record: {
      key,
      name,
      title: humanTitleForFile(name, group, repo),
      group,
      groupLabel,
      repo: repo || null,
      ext,
      kind,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      relPath,
      path: fullPath,
      order,
      preview,
    },
    rawTextForUrlScan,
  };
}

function loadArchivedFeishuDocs({ rootDir = '', version = '', reqId = '' } = {}) {
  if (!rootDir || !version || !reqId) return [];
  const candidates = [
    join(rootDir, '.local', 'document-archive.json'),
    join(rootDir, 'data', 'document-archive.json'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const archive = JSON.parse(readFileSync(p, 'utf8'));
      const reqEntry = archive?.iterations?.[version]?.requirements?.[reqId];
      if (reqEntry && Array.isArray(reqEntry.documents)) {
        return reqEntry.documents.filter((d) => d && (d.url || d.token));
      }
    } catch { /* ignore */ }
  }
  return [];
}

export function collectRequirementDocs({ item, workspaceRoot, releaseDoc = null, rootDir = '' } = {}) {
  const reqId = String(item?.id || '').trim();
  const version = String(item?.version || '').trim();
  const dir = workspaceRoot && reqId ? resolveReqArtifactDir(workspaceRoot, version, reqId) : '';
  const localDocs = [];
  const scannedTexts = [];
  const seenLocalKeys = new Set();

  const pushLocal = (built) => {
    if (!built || !built.record || seenLocalKeys.has(built.record.key)) return;
    seenLocalKeys.add(built.record.key);
    localDocs.push(built.record);
    if (built.rawTextForUrlScan && (built.record.group === 'core' || built.record.group === 'worktree')) {
      scannedTexts.push({ source: built.record.name, text: built.rawTextForUrlScan });
    }
  };

  // 1. 需求根目录：iterations/<ver>/reqs/<id>/
  if (dir && existsSync(dir)) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (IGNORED_FILES.has(entry.name) || entry.name.startsWith('.')) continue;
        const fullPath = join(dir, entry.name);
        if (entry.isFile()) {
          const isCore = Boolean(CORE_DOC_META[entry.name]) || entry.name.endsWith('.md');
          const group = isCore ? 'core' : 'aux';
          const groupLabel = isCore ? '核心交付文档' : '过程与附件';
          const order = CORE_DOC_META[entry.name]?.order ?? (isCore ? 70 : 200);
          pushLocal(buildLocalDocRecord({
            key: `req:${entry.name}`,
            fullPath,
            name: entry.name,
            relPath: entry.name,
            group,
            groupLabel,
            order,
            includePreview: isCore || entry.name.endsWith('.json'),
          }));
        } else if (entry.isDirectory() && entry.name === 'feishu') {
          // 2. feishu/ 子目录（飞书设计稿 XML、Mermaid 图、预览图）
          try {
            for (const sub of readdirSync(fullPath, { withFileTypes: true })) {
              if (!sub.isFile() || IGNORED_FILES.has(sub.name) || sub.name.startsWith('.')) continue;
              const subFull = join(fullPath, sub.name);
              const subExt = extname(sub.name).toLowerCase();
              const subOrder = sub.name === 'design-doc.xml'
                ? 110
                : IMAGE_EXTS.has(subExt)
                  ? 115
                  : subExt === '.mmd'
                    ? 120
                    : 140;
              pushLocal(buildLocalDocRecord({
                key: `req:feishu/${sub.name}`,
                fullPath: subFull,
                name: sub.name,
                relPath: `feishu/${sub.name}`,
                group: 'feishu_assets',
                groupLabel: '飞书设计稿与图表',
                order: subOrder,
                includePreview: false,
              }));
            }
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  // 3. Worktree 本分支新增/修改的 Markdown 设计文档（.worktrees/<reqId>/<repo>/）
  if (workspaceRoot && reqId) {
    const wtRoot = join(workspaceRoot, '.worktrees', reqId);
    if (existsSync(wtRoot)) {
      try {
        for (const repoEntry of readdirSync(wtRoot, { withFileTypes: true })) {
          if (!repoEntry.isDirectory() || repoEntry.name.startsWith('.')) continue;
          const repoName = repoEntry.name;
          const repoDir = join(wtRoot, repoName);
          const changedMds = listChangedMarkdownInWorktree(repoDir);
          for (const relMd of changedMds) {
            const fullPath = join(repoDir, relMd);
            if (!existsSync(fullPath)) continue;
            pushLocal(buildLocalDocRecord({
              key: `wt:${repoName}:${relMd}`,
              fullPath,
              name: basename(relMd),
              relPath: `${repoName}/${relMd}`,
              group: 'worktree',
              groupLabel: '仓库内设计文档',
              repo: repoName,
              order: 85,
              includePreview: true,
            }));
          }
        }
      } catch { /* ignore */ }
    }
  }

  // 4. 迭代级共享文档（如 iterations/<ver>/02-cross-impact-matrix.md）
  if (workspaceRoot && version) {
    const iterDir = join(workspaceRoot, 'iterations', version);
    const matrixPath = join(iterDir, '02-cross-impact-matrix.md');
    if (existsSync(matrixPath)) {
      pushLocal(buildLocalDocRecord({
        key: 'iter:02-cross-impact-matrix.md',
        fullPath: matrixPath,
        name: '02-cross-impact-matrix.md',
        relPath: `iterations/${version}/02-cross-impact-matrix.md`,
        group: 'iteration',
        groupLabel: '迭代共享文档',
        order: 160,
        includePreview: false,
      }));
    }
  }

  localDocs.sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name));

  // === 飞书文档全量聚合 ===
  const feishuMap = new Map();
  const addFeishuDoc = (rawUrl, hint = {}) => {
    const clean = sanitizeExternalUrl(rawUrl);
    if (!clean || !isFeishuDocUrl(clean)) return;
    const dedupKey = normalizeFeishuDedupKey(clean);
    if (!dedupKey) return;
    const meta = inferFeishuDocMeta(clean, hint);
    const existing = feishuMap.get(dedupKey);
    const priority = FEISHU_CATEGORY_ORDER[meta.category] ?? 90;
    if (existing) {
      // 如果新来源语义更精准（如 PRD / 设计文档 优于通用 wiki / doc），升级标签
      const prevPriority = FEISHU_CATEGORY_ORDER[existing.category] ?? 90;
      if (priority < prevPriority) {
        existing.category = meta.category;
        existing.label = meta.label;
        existing.badge = meta.badge;
        if (hint.source) existing.source = hint.source;
      }
      return;
    }
    feishuMap.set(dedupKey, {
      url: clean,
      category: meta.category,
      label: meta.label,
      badge: meta.badge,
      token: meta.token,
      source: hint.source || '需求上下文',
      order: priority,
    });
  };

  // (a) 飞书原单
  const sourceUrl = item?.source?.url || (reqId ? `https://project.feishu.cn/xlb/story/detail/${reqId}` : '');
  addFeishuDoc(sourceUrl, { category: 'story', label: `飞书需求原单 #${reqId}`, badge: '原单', source: '飞书项目' });

  // (b) 产品 PRD
  const prdUrl = item?.prdReview?.prdUrl || item?.productDoc || item?.source?.productDoc || '';
  if (prdUrl && !/project\.feishu\.cn\/.+\/detail\//i.test(prdUrl)) {
    const isMinutes = /\/minutes\//i.test(prdUrl);
    addFeishuDoc(prdUrl, isMinutes
      ? { category: 'minutes', label: '需求会议妙记', badge: '妙记', source: '飞书原单' }
      : { category: 'prd', label: '产品需求文档 (PRD)', badge: 'PRD', source: '飞书原单' });
  }

  // (c) 技术设计文档（来自轻舟 / 飞书原单字段）
  const techDoc = item?.techDoc || item?.source?.techDoc || item?.deliveryContext?.techDoc || '';
  if (techDoc) {
    addFeishuDoc(techDoc, { category: 'design', label: '飞书技术设计文档', badge: '设计文档', source: '轻舟/飞书' });
  }

  // (d) 会议妙记（过滤掉原单链接误填）
  const minutesUrl = item?.minutesUrl || item?.source?.minutesUrl || '';
  if (minutesUrl && !/project\.feishu\.cn\/.+\/detail\//i.test(minutesUrl)) {
    addFeishuDoc(minutesUrl, {
      category: /\/minutes\//i.test(minutesUrl) ? 'minutes' : undefined,
      label: /\/minutes\//i.test(minutesUrl) ? '需求会议妙记' : undefined,
      badge: /\/minutes\//i.test(minutesUrl) ? '妙记' : undefined,
      source: '飞书原单',
    });
  }

  // (e) 迭代发版文档
  const relDocUrl = releaseDoc?.url || releaseDoc?.docUrl || '';
  if (relDocUrl) {
    addFeishuDoc(relDocUrl, {
      category: 'release',
      label: `SOM-${version} 飞书发版文档`,
      badge: '发版文档',
      source: '发版总览',
    });
  }

  // (e2) 飞书文档归档库登记的该需求多篇文档（设计文档 / 接口文档 / 测试文档）
  for (const archived of loadArchivedFeishuDocs({ rootDir, version, reqId })) {
    const docUrl = archived.url || (archived.token ? `https://gaor4awyz1u.feishu.cn/docx/${archived.token}` : '');
    const title = String(archived.title || '').trim();
    const docType = String(archived.docType || '').trim().toLowerCase()
      || (/接口|api/i.test(title) ? 'api' : (/测试|自测|报告/i.test(title) ? 'test' : 'design'));
    const badgeMap = { design: '设计文档', api: '接口文档', test: '测试文档' };
    addFeishuDoc(docUrl, {
      category: badgeMap[docType] ? docType : 'design',
      docType,
      label: title || `飞书${badgeMap[docType] || '设计文档'}`,
      badge: badgeMap[docType] || '设计文档',
      source: '飞书归档',
    });
  }

  // (f) 扫描 DAG 节点 evidence / note 中记录的飞书文档链接
  for (const [nodeKey, nodeVal] of Object.entries(item?.dag?.nodes || {})) {
    const blob = `${nodeVal?.evidence || ''}\n${nodeVal?.note || ''}`;
    if (!blob.includes('http')) continue;
    for (const found of extractUrlsFromTextWithContext(blob)) {
      const isDesignNode = nodeKey === 'n3b_design_doc' || nodeKey === 'n3a_design_contract';
      addFeishuDoc(found.url, {
        isDesign: isDesignNode,
        context: `${nodeKey} ${found.context}`,
        label: found.linkText && found.linkText.length >= 3 && !/^https?:/i.test(found.linkText) ? found.linkText : undefined,
        source: `节点 ${nodeKey}`,
      });
    }
  }

  // (g) 扫描本地生成文档（如 02-design.md / 01-clarify.md / worktree 设计文档）中的飞书链接
  for (const scanned of scannedTexts) {
    for (const found of extractUrlsFromTextWithContext(scanned.text)) {
      const isDesignSource = /design/i.test(scanned.source);
      const cleanLabel = found.linkText && found.linkText.length >= 3 && !/^https?:/i.test(found.linkText)
        ? found.linkText
        : undefined;
      addFeishuDoc(found.url, {
        isDesign: isDesignSource && /\/(docx|docs)\//i.test(found.url),
        context: `${scanned.source} ${found.context}`,
        label: cleanLabel,
        source: scanned.source,
      });
    }
  }

  const feishuDocs = [...feishuMap.values()].sort((a, b) => (a.order - b.order) || a.label.localeCompare(b.label));

  // 向后兼容旧字段 files（保留核心 markdown/json 供旧调用方）
  const files = localDocs
    .filter((d) => d.group === 'core' || d.group === 'worktree' || (d.group === 'aux' && d.ext === '.json'))
    .map((d) => ({
      key: d.key,
      name: d.group === 'worktree' ? `${d.repo}/${d.name}` : d.name,
      title: d.title,
      group: d.group,
      groupLabel: d.groupLabel,
      kind: d.kind,
      path: d.path,
      size: d.size,
      mtimeMs: d.mtimeMs,
      preview: d.preview,
    }));

  return {
    dir,
    exists: Boolean(dir && existsSync(dir)),
    feishuDocs,
    localDocs: localDocs.map(({ preview: _preview, ...meta }) => meta),
    files,
    counts: {
      feishu: feishuDocs.length,
      local: localDocs.length,
    },
  };
}

export function resolveRequirementLocalFile({ item, workspaceRoot, key, releaseDoc = null, rootDir = '' } = {}) {
  const targetKey = String(key || '').trim();
  if (!targetKey) return null;
  const collected = collectRequirementDocs({ item, workspaceRoot, releaseDoc, rootDir });
  const matched = collected.localDocs.find((d) => d.key === targetKey);
  if (!matched || !matched.path || !existsSync(matched.path)) return null;
  return matched;
}

export function mimeTypeForExt(ext) {
  switch (String(ext || '').toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.gif': return 'image/gif';
    case '.svg': return 'image/svg+xml; charset=utf-8';
    case '.pdf': return 'application/pdf';
    case '.xlsx': return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case '.json': return 'application/json; charset=utf-8';
    case '.xml': return 'application/xml; charset=utf-8';
    case '.md': return 'text/markdown; charset=utf-8';
    default: return 'text/plain; charset=utf-8';
  }
}
