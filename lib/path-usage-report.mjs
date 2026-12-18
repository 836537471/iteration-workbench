import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { getProfile } from './profile.mjs';

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: 15000, maxBuffer: 12 * 1024 * 1024 });
  return stdout;
}

function extractMappings(annotationText) {
  const paths = [];
  const re = /@(?:Request|Get|Post|Put|Delete|Patch)Mapping\s*\(([^)]*)\)/g;
  for (const m of String(annotationText || '').matchAll(re)) {
    const args = m[1];
    for (const s of args.matchAll(/"([^"]+)"/g)) {
      if (s[1].trim()) paths.push(s[1].trim());
    }
  }
  return [...new Set(paths)];
}

function joinApiPath(prefix, sub) {
  const p = String(prefix || '').trim().replace(/\/+$/, '');
  const s = String(sub || '').trim().replace(/^\/+/, '');
  if (!p) return s.startsWith('/') ? s : `/${s}`;
  if (!s) return p.startsWith('/') ? p : `/${p}`;
  const np = p.startsWith('/') ? p : `/${p}`;
  return `${np}/${s}`;
}

export function extractControllerPaths(source, filePath = '') {
  const lines = String(source || '').split('\n');
  let classPrefix = '';
  let classComment = '';
  let entered = false;
  let pendingAnn = [];
  let pendingComment = '';
  const result = [];

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!entered) {
      if (t.startsWith('*') && !t.startsWith('*/') && !t.includes('@')) {
        const clean = t.replace(/^\*+\s*/, '').trim();
        if (clean && !classComment) classComment = clean;
      }
      if (/^@(?:Request|Get|Post|Put|Delete|Patch)Mapping\b/.test(t)) {
        const vals = extractMappings(t);
        if (vals.length) classPrefix = vals[0];
      }
      if (/\bclass\s+[A-Z]/.test(t)) entered = true;
      continue;
    }

    if (t.startsWith('//')) {
      pendingComment = t.replace(/^\/\/\s*/, '').trim();
      continue;
    }
    if (t.startsWith('*') && !t.startsWith('*/') && !t.includes('@')) {
      const clean = t.replace(/^\*+\s*/, '').trim();
      if (clean && !pendingComment) pendingComment = clean;
      continue;
    }
    if (t.startsWith('@')) {
      pendingAnn.push(t);
      continue;
    }
    if (pendingAnn.length && /(?:public|protected)\s+/.test(t) && t.includes('(')) {
      const annText = pendingAnn.join(' ');
      const mappings = extractMappings(annText);
      const methodMatch = t.match(/\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
      const methodName = methodMatch ? methodMatch[1] : 'unknown';
      const moduleName = classComment || basename(filePath, '.java').replace(/Controller$/i, '');
      for (const mp of mappings) {
        result.push({
          path: joinApiPath(classPrefix, mp),
          methodName,
          module: moduleName,
          description: pendingComment || methodName,
          file: filePath,
          line: i + 1,
        });
      }
      pendingAnn = [];
      pendingComment = '';
    } else if (t && !t.startsWith('/*') && !t.startsWith('*/')) {
      pendingAnn = [];
      pendingComment = '';
    }
  }
  return result;
}

function walkJavaControllers(dir, baseDir = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.name === 'target' || ent.name === 'node_modules') continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkJavaControllers(full, baseDir, out);
    else if (ent.name.endsWith('Controller.java')) out.push(relative(baseDir, full));
  }
  return out;
}

export function buildVictoriaLogsSql(namespace, pathPrefix, paths) {
  if (!paths.length) return '# 本次无新增或变更 path';
  const normPrefix = pathPrefix ? `/${pathPrefix.replace(/^\/|\/$/g, '')}` : '';
  const clauses = paths.map((p) => {
    const clean = p.startsWith('/') ? p : `/${p}`;
    const full = normPrefix && !clean.startsWith(`${normPrefix}/`) ? `${normPrefix}${clean}` : clean;
    return `path:="${full}"`;
  });
  return `{namespace="${namespace}", app="waypoint"} (${clauses.join(' or ')}) | unpack_json | stats by (path) count_uniq(request_id) as cnt`;
}

/**
 * 通用迭代增量/变更 Path 统计与每日三环境使用报告生成器（对齐 Wiki NwnHw85FTi7zn6kfRTrc3STynOh）
 * 支持任意 Java 微服务（SOM / SCM / Market / WMS / ERP）
 */
export async function generateDailyPathReport({
  repos = ['som', 'som-mall'],
  baseRef = 'origin/prod',
  targetRef = 'HEAD',
  namespace = 'som',
  pathPrefix = 'som',
  version = '',
  saveToIterations = true,
} = {}) {
  const profile = getProfile();
  const ws = profile.workspaceRoot;
  const today = new Date().toISOString().slice(0, 10);
  const addedPaths = [];
  const changedPaths = [];
  const repoSummaries = [];

  for (const repo of repos) {
    const repoDir = join(ws, repo);
    if (!existsSync(join(repoDir, '.git'))) continue;

    let effectiveTarget = targetRef;
    if (targetRef === 'AUTO_ITER') {
      try {
        const refs = (await git(repoDir, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/remotes/origin']))
          .split('\n')
          .map((s) => s.trim())
          .filter((r) => /^origin\/iter-.*-I\d{8}$/i.test(r) && !/-bak-/i.test(r));
        effectiveTarget = refs[0] || 'HEAD';
      } catch { effectiveTarget = 'HEAD'; }
    }

    let baseSha = '';
    let headSha = '';
    try {
      baseSha = (await git(repoDir, ['rev-parse', '--short', baseRef])).trim();
      headSha = (await git(repoDir, ['rev-parse', '--short', effectiveTarget])).trim();
    } catch { continue; }

    let diffFiles = [];
    try {
      diffFiles = (await git(repoDir, ['diff', '--name-status', `${baseRef}...${effectiveTarget}`]))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const [status, ...rest] = l.split(/\t+/);
          return { status, file: rest.join('\t') };
        });
    } catch { continue; }

    const changedControllers = diffFiles.filter((d) => d.file.endsWith('Controller.java'));
    const changedDtos = diffFiles
      .filter((d) => /(?:DTO|Req|Res|VO|Param|Command|Query)\.java$/i.test(d.file))
      .map((d) => basename(d.file, '.java'));

    const seenInRepo = new Set();

    // 1. 直接改动的 Controller：对比 baseRef vs effectiveTarget 区分新增 vs 变更
    for (const d of changedControllers) {
      let baseSrc = '';
      let headSrc = '';
      try { baseSrc = await git(repoDir, ['show', `${baseRef}:${d.file}`]); } catch { baseSrc = ''; }
      try { headSrc = await git(repoDir, ['show', `${effectiveTarget}:${d.file}`]); } catch { headSrc = ''; }
      const baseMap = new Map(extractControllerPaths(baseSrc, d.file).map((x) => [x.path, x]));
      const headList = extractControllerPaths(headSrc, d.file);

      for (const item of headList) {
        if (seenInRepo.has(item.path)) continue;
        seenInRepo.add(item.path);
        const row = {
          repo,
          path: item.path,
          status: baseMap.has(item.path) ? '变更' : '新增',
          changeType: baseMap.has(item.path) ? 'Controller 改动' : '新增接口',
          module: item.module,
          description: item.description,
          changeDetail: baseMap.has(item.path) ? `方法 ${item.methodName} 实现/注解改动` : `新增方法 ${item.methodName}`,
          testHits: null,
          grayHits: null,
          prodHits: null,
          verifyConclusion: '待 AI 查 VictoriaLogs 补齐',
        };
        if (row.status === '新增') addedPaths.push(row);
        else changedPaths.push(row);
      }
    }

    // 2. 间接因 DTO 改动影响的 Controller（扫描工作区 Controller 中引用到变更 DTO 的接口）
    if (changedDtos.length > 0) {
      const dtoRe = new RegExp(`\\b(${changedDtos.slice(0, 40).join('|')})\\b`);
      const allControllers = walkJavaControllers(repoDir);
      for (const relFile of allControllers) {
        let src = '';
        try { src = readFileSync(join(repoDir, relFile), 'utf8'); } catch { continue; }
        const matchedDto = src.match(dtoRe);
        if (!matchedDto) continue;
        for (const item of extractControllerPaths(src, relFile)) {
          if (seenInRepo.has(item.path)) continue;
          seenInRepo.add(item.path);
          changedPaths.push({
            repo,
            path: item.path,
            status: '变更',
            changeType: '请求/响应结构',
            module: item.module,
            description: item.description,
            changeDetail: `请求/响应结构变更：${matchedDto[1]}`,
            testHits: null,
            grayHits: null,
            prodHits: null,
            verifyConclusion: '待 AI 查 VictoriaLogs 补齐',
          });
        }
      }
    }

    repoSummaries.push({
      repo,
      baseRef,
      baseSha,
      targetRef: effectiveTarget,
      headSha,
      changedControllerCount: changedControllers.length,
      changedDtoCount: changedDtos.length,
    });
  }

  const allPaths = [...addedPaths, ...changedPaths].map((x) => x.path);
  const logsQlTest = buildVictoriaLogsSql(namespace, pathPrefix, allPaths);
  const logsQlGray = buildVictoriaLogsSql(namespace, pathPrefix, allPaths);
  const logsQlProd = buildVictoriaLogsSql(namespace, pathPrefix, allPaths);

  const mdLines = [
    `# ${today} 迭代增量与变更 Path 使用验证日报${version ? `（${version}）` : ''}`,
    '',
    `> 对比基线：${repoSummaries.map((r) => `\`${r.repo}\` (${r.baseRef} \`${r.baseSha}\` → \`${r.targetRef}\` \`${r.headSha}\`)`).join('；') || '无'}`,
    `> 汇总：新增 **${addedPaths.length}** 个 path，变更 **${changedPaths.length}** 个 path，合计 **${allPaths.length}** 个。`,
    '',
    '## 一、新增与变更 Path 清单（测试 / 灰度 / 生产使用情况）',
    '',
    '| 仓库 | path | 状态 | 变更类型 | 模块 | 功能说明 | 改动点 | 测试访问(7d) | 灰度/staging(7d) | 生产访问(7d) | 验证结论 |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    ...[...addedPaths, ...changedPaths].map((r) =>
      `| ${r.repo} | \`${r.path}\` | ${r.status} | ${r.changeType} | ${r.module} | ${r.description} | ${r.changeDetail} | ${r.testHits ?? '待查'} | ${r.grayHits ?? '待查'} | ${r.prodHits ?? '待查'} | ${r.verifyConclusion} |`
    ),
    '',
    '## 二、VictoriaLogs 三环境查询语句（交由 AI 调 `observability-mcp` 自动回填）',
    '',
    '```logsql',
    logsQlProd,
    '```',
  ];
  const markdown = mdLines.join('\n') + '\n';

  let savedPath = null;
  if (saveToIterations) {
    const outDir = join(ws, 'iterations', version || today.replace(/-/g, ''), 'daily-reports');
    mkdirSync(outDir, { recursive: true });
    savedPath = join(outDir, `path-usage-report-${today.replace(/-/g, '')}.md`);
    writeFileSync(savedPath, markdown, 'utf8');
  }

  return {
    date: today,
    version: version || 'current',
    namespace,
    pathPrefix,
    repoSummaries,
    addedCount: addedPaths.length,
    changedCount: changedPaths.length,
    totalCount: allPaths.length,
    addedPaths,
    changedPaths,
    logsQl: { test: logsQlTest, gray: logsQlGray, prod: logsQlProd },
    savedPath,
    markdown,
  };
}
