import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { runRepoPreflight } from './repo-preflight.mjs';
import { buildCrossPlatformEnv, execOptionsForBinary, resolveCliBinary } from './platform.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_BASE_CANDIDATES = ['origin/prod', 'origin/master', 'origin/main', 'prod', 'master', 'main'];

export function resolveOcrBinary({ env = process.env, exists = existsSync, platform = process.platform, home = homedir() } = {}) {
  return resolveCliBinary('ocr', { env, envVar: 'OCR_BIN', platform, exists, home });
}

export function resolveQoderCliBinary({ env = process.env, exists = existsSync, platform = process.platform, home = homedir() } = {}) {
  return resolveCliBinary('qodercli', { env, envVar: 'QODER_CLI_BIN', platform, exists, home });
}

export function probeOcrRuntime({ exists = existsSync, home = homedir(), platform = process.platform } = {}) {
  const ocrPath = resolveOcrBinary({ exists, platform, home });
  const qoderCliPath = resolveQoderCliBinary({ exists, platform, home });
  const qoderSkillPath = join(home, '.qoder/skills/open-code-review-delegate/SKILL.md');
  const qoderSkillInstalled = exists(qoderSkillPath);
  return {
    installed: Boolean(ocrPath),
    ocrPath,
    qoderCliInstalled: Boolean(qoderCliPath),
    qoderCliPath,
    qoderSkillInstalled,
    qoderSkillPath,
    readyForQoderDelegate: Boolean(ocrPath && qoderSkillInstalled),
  };
}

async function defaultExec(file, args, options = {}) {
  const opts = execOptionsForBinary(file, {
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
    env: buildCrossPlatformEnv(),
    ...options,
  });
  return execFileAsync(file, args, opts);
}

async function detectBaseRef(repoPath, execFn) {
  for (const ref of DEFAULT_BASE_CANDIDATES) {
    try {
      await execFn('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: repoPath, timeout: 4000 });
      return ref;
    } catch {
      // try next ref
    }
  }
  return null;
}

async function countCommitsAhead(repoPath, baseRef, toRef, execFn) {
  if (!baseRef) return 0;
  try {
    const { stdout } = await execFn('git', ['rev-list', '--count', `${baseRef}..${toRef}`], { cwd: repoPath, timeout: 4000 });
    return Number.parseInt(stdout.trim(), 10) || 0;
  } catch {
    return 0;
  }
}

async function runOcrJson(ocrBin, args, cwd, execFn) {
  const { stdout } = await execFn(ocrBin, args, { cwd, timeout: 30000 });
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  return JSON.parse(trimmed);
}

export function buildQoderDelegatePrompt(item, repoReports, { background = '' } = {}) {
  const lines = [];
  lines.push(`请使用 open-code-review-delegate 技能（GLM-5.4 模型），对需求「${item.title}」（#${item.id}，迭代 SOM-${item.version}）执行唯一一轮对照需求的代码审查。`);
  lines.push('');
  lines.push('## 需求上下文');
  if (item.source?.url) lines.push(`- 飞书需求：${item.source.url}`);
  const docLinks = (item.links || []).filter((l) => l?.url).slice(0, 4);
  for (const link of docLinks) {
    lines.push(`- 相关文档（${link.name || '文档'}）：${link.url}`);
  }
  if (background.trim()) {
    lines.push(`- 需求背景补充：${background.trim()}`);
  }
  lines.push('');
  lines.push('## OCR 确定性待审范围（已通过 ocr delegate preview/rule 生成，严禁漏审）');

  for (const rep of repoReports) {
    lines.push('');
    lines.push(`### 仓库：${rep.repo}（\`${rep.path}\`）`);
    lines.push(`- 模式：\`${rep.mode}\`${rep.from ? ` · 基线 \`${rep.from}..${rep.to || 'HEAD'}\`` : ''}${rep.mergeBase ? `（merge-base: \`${rep.mergeBase.slice(0, 12)}\`）` : ''}`);
    lines.push(`- 统计：待审 ${rep.reviewableCount} 个文件（+${rep.totalInsertions}/-${rep.totalDeletions}），排除 ${rep.excludedCount} 个文件`);
    if (rep.uncommittedNote) lines.push(`- 注意：${rep.uncommittedNote}`);
    if (rep.error) {
      lines.push(`- 异常：${rep.error}`);
      continue;
    }
    if (!rep.reviewableFiles.length) {
      lines.push('- 本仓库当前范围内无可审查代码变更。');
      continue;
    }
    lines.push('- Diff 获取命令：');
    if (rep.mode === 'range' && rep.mergeBase) {
      lines.push(`  \`git -C "${rep.path}" --no-pager diff --no-ext-diff --no-textconv --no-color ${rep.mergeBase}..${rep.to || 'HEAD'} -- "<path>"\``);
    } else {
      lines.push(`  \`git -C "${rep.path}" --no-pager diff --no-ext-diff --no-textconv --no-color HEAD -- "<path>"\``);
    }
    lines.push('- 待审文件清单（必须逐一标记 reviewed 或 skipped+原因）：');
    for (const file of rep.reviewableFiles) {
      lines.push(`  - \`${file.path}\` (${file.status}, +${file.insertions}/-${file.deletions})`);
    }
    if (rep.ruleGroups.length) {
      lines.push('- 匹配到的 OCR 规则分组：');
      for (const group of rep.ruleGroups) {
        lines.push(`  - **[Group ${group.groupId}]** \`${group.pattern || group.source}\`（${group.files.length} 个文件：${group.files.slice(0, 6).join(', ')}${group.files.length > 6 ? ' ...' : ''}）`);
      }
      lines.push('');
      lines.push('#### 命中规则摘要');
      for (const group of rep.ruleGroups) {
        lines.push(`##### Group ${group.groupId} (${group.pattern || group.source})`);
        lines.push(group.rule);
        lines.push('');
      }
    }
  }

  lines.push('## 审查要求与输出格式');
  lines.push('1. 严格遵循 `open-code-review-delegate` 协议：只审查以上待审文件，对照需求、调用链与代码事实核验，不发送登录 Token 或私有凭据，不凭空臆测。');
  lines.push('2. 对每条缺陷给出：`severity (critical/high/medium/low)`、`category`、`file:line`、问题原因与具体修改建议；疑似误报直接静默丢弃。');
  lines.push('3. 如有实质性行为变更（影响既有调用方/用户流程），单独列出“行为影响”。');
  lines.push('4. 【CRITICAL 专项必查 · JPA 脏检查误写主表】若仓库使用 JPA/Hibernate（存在 `@Entity`）：① 严禁将 `@Entity`（含 `ShortItem` 等精简查询实体）当作临时 DTO 原地调用 `.setXxx()` 做属性覆盖/单位价格折算而不落库（必须先转为独立 DTO 再修改，纯 MyBatis 无 `@Entity` 项目除外）；② 当读写事务方法（`@Transactional` 或命中 `transactionConfig.xml` 的 `audit`/`save*`/`batch*`）调用 `find*`/`query*`/`page*`/选品/校验链路时，内层 `@Transactional(readOnly = true)` 在默认 `REQUIRED` 传播下会并入外层读写事务使 `readOnly` 失效，必须穿透调用链核查内部是否存在对受管 `@Entity` 的原地 `.setXxx()` 导致 Auto-Flush/提交时静默 `UPDATE` 污染主表。');
  lines.push('5. 结尾必须给出覆盖率汇总（`total_files / reviewed_files / skipped_files / coverage_rate`），方便主会话逐条确认采纳或忽略。');
  return lines.join('\n');
}

export async function prepareRequirementReview(item, {
  rootDir = process.cwd(),
  from = null,
  to = 'HEAD',
  workspaceOnly = false,
  background = '',
  rulePath = null,
  preflightFn = runRepoPreflight,
  execFn = defaultExec,
  ocrBin = resolveOcrBinary(),
} = {}) {
  const runtime = probeOcrRuntime();
  const effectiveOcr = ocrBin || runtime.ocrPath;
  if (!effectiveOcr) {
    throw new Error('未检测到 ocr CLI。请先运行 `npm install -g @alibaba-group/open-code-review` 安装。');
  }

  const preflight = await preflightFn(item);
  let validRepos = (preflight.repos || []).filter((r) => r.exists && r.isGitRepo);
  // 若该需求已建立隔离 Worktree（.worktrees/<reqId>/...），优先仅审查隔离 Worktree 内的仓库，避免混入主工作区无关旧分支脏改动
  const wtRepos = validRepos.filter((r) => r.path && (r.path.includes(`/.worktrees/${item.id}/`) || r.path.includes(`\\.worktrees\\${item.id}\\`) || r.pathSource === 'worktree'));
  if (wtRepos.length > 0) {
    validRepos = wtRepos;
  }
  if (!validRepos.length) {
    throw new Error(`需求 ${item.id} 未找到可用的本地 Git 仓库（请先核对第 5 步分支与仓库登记）。`);
  }

  const repoReports = [];
  for (const repo of validRepos) {
    const baseRef = workspaceOnly ? null : (from || await detectBaseRef(repo.path, execFn));
    const targetTo = to || 'HEAD';
    const commitsAhead = baseRef ? await countCommitsAhead(repo.path, baseRef, targetTo, execFn) : 0;
    const hasDirty = (repo.trackedDirty || 0) + (repo.untracked || 0) > 0;
    const useRange = Boolean(!workspaceOnly && baseRef && (commitsAhead > 0 || !hasDirty));

    const previewArgs = ['delegate', 'preview', '--format', 'json', '--repo', repo.path];
    if (useRange) {
      previewArgs.push('--from', baseRef, '--to', targetTo);
    }
    if (rulePath) previewArgs.push('--rule', rulePath);

    try {
      const preview = await runOcrJson(effectiveOcr, previewArgs, repo.path, execFn);
      const reviewableFiles = Array.isArray(preview?.reviewable_files) ? preview.reviewable_files : [];
      const excludedFiles = Array.isArray(preview?.excluded_files) ? preview.excluded_files : [];
      let ruleGroups = [];
      if (reviewableFiles.length > 0) {
        const ruleArgs = ['delegate', 'rule', '--format', 'json', '--repo', repo.path];
        if (useRange) {
          ruleArgs.push('--from', baseRef, '--to', targetTo);
        }
        if (rulePath) ruleArgs.push('--rule', rulePath);
        ruleArgs.push(...reviewableFiles.map((f) => f.path));
        const ruleResp = await runOcrJson(effectiveOcr, ruleArgs, repo.path, execFn);
        ruleGroups = (ruleResp?.groups || []).map((g) => ({
          groupId: g.group_id,
          source: g.source,
          pattern: g.pattern || '',
          files: Array.isArray(g.files) ? g.files : [],
          rule: g.rule || '',
        }));
      }
      repoReports.push({
        repo: repo.repo,
        path: repo.path,
        branch: repo.currentBranch || repo.expectedBranch || null,
        mode: preview?.mode || (useRange ? 'range' : 'workspace'),
        from: preview?.from || (useRange ? baseRef : null),
        to: preview?.to || (useRange ? targetTo : null),
        mergeBase: preview?.merge_base || null,
        totalFiles: preview?.total_files ?? (reviewableFiles.length + excludedFiles.length),
        reviewableCount: preview?.reviewable_count ?? reviewableFiles.length,
        excludedCount: preview?.excluded_count ?? excludedFiles.length,
        totalInsertions: preview?.total_insertions ?? 0,
        totalDeletions: preview?.total_deletions ?? 0,
        reviewableFiles,
        excludedFiles,
        ruleGroups,
        uncommittedNote: useRange && hasDirty
          ? `检测到工作区还有 ${repo.trackedDirty || 0} 个已跟踪修改、${repo.untracked || 0} 个未跟踪文件（Range 模式只审已提交内容；如需审工作区请先提交或加 --workspace）。`
          : null,
        error: null,
      });
    } catch (error) {
      repoReports.push({
        repo: repo.repo,
        path: repo.path,
        branch: repo.currentBranch || repo.expectedBranch || null,
        mode: useRange ? 'range' : 'workspace',
        from: useRange ? baseRef : null,
        to: useRange ? targetTo : null,
        mergeBase: null,
        totalFiles: 0,
        reviewableCount: 0,
        excludedCount: 0,
        totalInsertions: 0,
        totalDeletions: 0,
        reviewableFiles: [],
        excludedFiles: [],
        ruleGroups: [],
        uncommittedNote: null,
        error: error.stderr?.trim() || error.message || 'ocr delegate 执行失败',
      });
    }
  }

  const totalReviewable = repoReports.reduce((sum, r) => sum + r.reviewableCount, 0);
  const totalExcluded = repoReports.reduce((sum, r) => sum + r.excludedCount, 0);
  const totalInsertions = repoReports.reduce((sum, r) => sum + r.totalInsertions, 0);
  const totalDeletions = repoReports.reduce((sum, r) => sum + r.totalDeletions, 0);
  const rulePatterns = [...new Set(repoReports.flatMap((r) => r.ruleGroups.map((g) => g.pattern || g.source)).filter(Boolean))];
  const prompt = buildQoderDelegatePrompt(item, repoReports, { background });
  const primaryRepoPath = validRepos[0].path;
  const generatedAt = new Date().toISOString();

  const reviewsDir = join(rootDir, '.local/reviews');
  mkdirSync(reviewsDir, { recursive: true, mode: 0o700 });
  const packetPath = join(reviewsDir, `${item.id}-ocr-packet.json`);
  const promptPath = join(reviewsDir, `${item.id}-qoder-prompt.md`);

  const qoderCliBin = runtime.qoderCliPath || 'qodercli';
  const qoderCommand = `${qoderCliBin} --model GLM-5.4 -w "${primaryRepoPath}" -p "$(cat "${promptPath}")"`;

  const result = {
    requirementId: item.id,
    title: item.title,
    version: item.version,
    engine: 'qoder-ocr-delegate',
    model: 'GLM-5.4',
    generatedAt,
    ocrPath: effectiveOcr,
    qoderSkillInstalled: runtime.qoderSkillInstalled,
    qoderCliInstalled: runtime.qoderCliInstalled,
    totalReviewable,
    totalExcluded,
    totalInsertions,
    totalDeletions,
    rulePatterns,
    primaryRepoPath,
    packetPath,
    promptPath,
    qoderCommand,
    prompt,
    repos: repoReports,
    summary: totalReviewable > 0
      ? `OCR 已锁定 ${repoReports.length} 个仓库共 ${totalReviewable} 个待审文件（+${totalInsertions}/-${totalDeletions}），命中 ${rulePatterns.length} 类规则，可交给 Qoder（GLM-5.4）审查。`
      : `当前基线范围内暂未检测到待审代码变更（排除 ${totalExcluded} 个文件）。`,
  };

  writeFileSync(packetPath, JSON.stringify(result, null, 2), { mode: 0o600 });
  writeFileSync(promptPath, prompt, { mode: 0o600 });
  return result;
}

export async function runQoderOcrReview(item, options = {}) {
  const prepared = await prepareRequirementReview(item, options);
  if (prepared.totalReviewable === 0) {
    return { ...prepared, executed: false, skippedReason: '没有待审文件，跳过 Qoder 调用。' };
  }
  const qoderBin = options.qoderCliBin || resolveQoderCliBinary();
  if (!qoderBin) {
    throw new Error('未检测到 qodercli，请使用返回的 prompt 在 Qoder 桌面端（GLM-5.4）执行审查。');
  }
  const execFn = options.execFn || defaultExec;
  const startedAt = Date.now();
  const { stdout, stderr } = await execFn(
    qoderBin,
    ['--model', 'GLM-5.4', '--permission-mode', 'auto', '--disallowed-tools', 'Edit,Write', '-w', prepared.primaryRepoPath, '-p', prepared.prompt],
    { cwd: prepared.primaryRepoPath, timeout: options.timeoutMs || 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 },
  );
  const elapsedMs = Date.now() - startedAt;
  const reviewsDir = join(options.rootDir || process.cwd(), '.local/reviews');
  mkdirSync(reviewsDir, { recursive: true, mode: 0o700 });
  const resultPath = join(reviewsDir, `${item.id}-qoder-result.md`);
  writeFileSync(resultPath, stdout || '', { mode: 0o600 });
  if (options.artifactDir) {
    try {
      mkdirSync(options.artifactDir, { recursive: true });
      writeFileSync(join(options.artifactDir, '04-code-review.md'), stdout || '', 'utf8');
    } catch { /* non-fatal */ }
  }
  return {
    ...prepared,
    executed: true,
    elapsedMs,
    resultPath,
    artifactPath: options.artifactDir ? join(options.artifactDir, '04-code-review.md') : resultPath,
    output: stdout,
    stderr: stderr || '',
  };
}

const INTERROGATE_RISK_RULES = [
  { id: 'tx', label: '事务边界 (@Transactional / tx)', re: /@Transactional|transactionTemplate|Propagation\./i },
  { id: 'money', label: '资金/精度 (BigDecimal / price / amount)', re: /\bBigDecimal\b|SpecialPrice|unitPrice|totalAmount|sale_ratio|exchangeRate/i },
  { id: 'state_machine', label: '单据状态机变更', re: /\b(INIT|PAID|PENDING|AUDIT|AUDIT_ING|INVALID|EXPIRE|HANDLE|APPROVE|ConfirmState)\b|setStatus\s*\(/ },
  { id: 'ddl', label: 'DDL / 表结构迁移', re: /\b(ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+COLUMN|ADD\s+INDEX)\b|V\d+__.*\.sql/i },
  { id: 'auth', label: '权限 / 鉴权注解', re: /@(Auth|PreAuthorize|RequiresPermissions|Secured)\b|permissionCode|dataScope/i },
  { id: 'jpa_entity', label: 'JPA @Entity 受管对象修改', re: /@Entity\b|\.set[A-Z][A-Za-z0-9_]*\s*\(/ },
];

export function detectInterrogateRiskTriggers(diffText = '') {
  const src = String(diffText || '');
  return INTERROGATE_RISK_RULES.filter((r) => r.re.test(src)).map(({ id, label }) => ({ id, label }));
}

function safeGit(repoDir, args) {
  try {
    return execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 12 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

export function buildBlindInterrogatePacket(item, {
  workspaceRoot = '',
  rootDir = process.cwd(),
  baseRef = 'origin/prod',
  worktrees = [],
  diffText = '',
} = {}) {
  const version = String(item?.version || '').replace(/^SOM-/i, '') || 'current';
  const reqDir = workspaceRoot ? join(workspaceRoot, 'iterations', version, 'reqs', String(item.id)) : '';
  let clarifyCriteria = '';
  if (reqDir && existsSync(join(reqDir, '01-clarify.md'))) {
    // 仅提取验收标准与已确认业务口径，剥离开发自评与实现辩解
    clarifyCriteria = readFileSync(join(reqDir, '01-clarify.md'), 'utf8').slice(0, 4500);
  }

  // 收集纯净 git diff（仅来自 worktrees 或已知仓，严禁附带开发模型总结）
  const repoDirs = [];
  for (const wt of (Array.isArray(worktrees) ? worktrees : [])) {
    if (wt?.path && existsSync(wt.path)) repoDirs.push({ name: wt.repo || wt.path, dir: wt.path });
  }
  if (!repoDirs.length && workspaceRoot) {
    const wtRoot = join(workspaceRoot, '.worktrees', String(item.id));
    if (existsSync(wtRoot)) {
      for (const repo of (item?.repos || [])) {
        const p = join(wtRoot, repo);
        if (existsSync(p)) repoDirs.push({ name: repo, dir: p });
      }
    }
  }

  const diffChunks = [];
  const repoShas = {};
  for (const r of repoDirs) {
    const headSha = safeGit(r.dir, ['rev-parse', '--short', 'HEAD']).trim();
    if (headSha) repoShas[r.name] = headSha;
    let diff = safeGit(r.dir, ['diff', '--unified=3', `${baseRef}...HEAD`]);
    if (!diff.trim()) diff = safeGit(r.dir, ['diff', '--unified=3', 'HEAD']);
    if (diff.trim()) {
      diffChunks.push(`### 仓库：${r.name} (HEAD=${headSha || 'unknown'})\n\`\`\`diff\n${diff.slice(0, 18000)}\n\`\`\``);
    }
  }

  const combinedDiff = diffText && String(diffText).trim()
    ? `\`\`\`diff\n${String(diffText).slice(0, 24000)}\n\`\`\``
    : diffChunks.join('\n\n');
  const riskTriggers = detectInterrogateRiskTriggers(combinedDiff);

  const prompt = [
    `你是独立只读双盲代码评审员（Adversarial Blind Interrogator）。`,
    `★ 盲评铁律：下面没有任何开发作者的解释或自评，请勿猜测作者善意，你的唯一目标是构造 ≥1 个具体边界输入/并发时序/权限账号击穿本次改动！`,
    ``,
    `## 1. 需求与验收标准（节选自 01-clarify.md）`,
    `需求：#${item.id} ${item.title || ''}（SOM-${version}）`,
    clarifyCriteria || '（未找到 01-clarify.md，请直接按业务不变量与代码红线审查纯净 diff）',
    ``,
    `## 2. 必查红线与 13 条核心不变量`,
    `- JPA @Entity 禁止原地 setXxx() 触发隐式脏检查写主表；读写事务内调 find*/query* 核查 readOnly=true 因 REQUIRED 传播失效`,
    `- 价格换算单点（元/袋 vs 元/箱、sale_ratio 除回、BigDecimal 精度）；价格权限仅管可见不管写`,
    `- 订单 6 态/直供双态 & 退货 8 态禁止绕过状态机；WMS 回调防乱序重复；持久幂等 ≠ 瞬时锁；四态保真与四处视野恒等`,
    `- OceanBase SQL 红线（无索引全表扫、深分页、大事务、大表 DDL 锁表）`,
    ``,
    `## 3. 自动识别的高风险触点`,
    riskTriggers.length ? riskTriggers.map((t) => `- ${t.label}`).join('\n') : '- 常规代码变更（按标准红线审查）',
    ``,
    `## 4. 纯净代码差异（git diff ${baseRef}...HEAD）`,
    combinedDiff || '（当前 Worktree 无未合入 diff）',
    ``,
    `## 5. 输出要求（严格输出 JSON，置于 \`\`\`json 代码块中）`,
    `\`\`\`json`,
    `{`,
    `  "consensus_must_fix": [`,
    `    { "severity": "CRITICAL|HIGH", "file": "路径:行号", "rule": "触犯的红线/不变量", "counterexample": "可复现的边界输入或时序", "fix": "最小修复方案" }`,
    `  ],`,
    `  "disputed_decisions": [`,
    `    { "topic": "需人工终审的权衡点", "risk": "潜在风险", "options": ["选项A", "选项B"] }`,
    `  ],`,
    `  "summary": "一句话盲评结论"`,
    `}`,
    `\`\`\``,
  ].join('\n');

  const outDir = reqDir ? join(reqDir, 'evidence') : join(rootDir, '.local', 'reviews', String(item.id));
  let packetPath = '';
  try {
    mkdirSync(outDir, { recursive: true });
    packetPath = join(outDir, '06-interrogate-packet.md');
    writeFileSync(packetPath, `${prompt}\n`, 'utf8');
  } catch { /* non-fatal */ }

  return {
    id: item.id,
    repoShas,
    riskTriggers,
    hasDiff: Boolean(combinedDiff.trim()),
    packetPath,
    prompt,
  };
}

function parseInterrogateJson(stdout = '') {
  const txt = String(stdout || '');
  const fenced = txt.match(/```json\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt.trim();
  try {
    const obj = JSON.parse(candidate);
    if (obj && typeof obj === 'object') {
      return {
        consensus_must_fix: Array.isArray(obj.consensus_must_fix) ? obj.consensus_must_fix : [],
        disputed_decisions: Array.isArray(obj.disputed_decisions) ? obj.disputed_decisions : [],
        summary: String(obj.summary || '').trim(),
      };
    }
  } catch { /* fallback */ }
  return {
    consensus_must_fix: [],
    disputed_decisions: [],
    summary: txt.slice(0, 240).trim() || '盲评完成（未解析出标准 JSON）',
  };
}

export async function runBlindInterrogate(item, options = {}) {
  const packet = buildBlindInterrogatePacket(item, options);
  const qoderBin = options.qoderCliBin || resolveQoderCliBinary();
  if (options.dryRun || !packet.hasDiff || !qoderBin) {
    return {
      ...packet,
      executed: false,
      dryRun: Boolean(options.dryRun),
      skippedReason: !packet.hasDiff
        ? '当前 Worktree 无待审 diff，仅生成盲评包。'
        : (!qoderBin ? '未检测到 qodercli，已生成纯净盲评包可手工粘贴至独立只读会话。' : 'dry-run 模式已生成纯净盲评包。'),
      consensus_must_fix: [],
      disputed_decisions: [],
      summary: '',
    };
  }
  const execFn = options.execFn || defaultExec;
  const model = options.model || 'GLM-5.4';
  const workDir = options.workspaceRoot || options.rootDir || process.cwd();
  const startedAt = Date.now();
  const { stdout, stderr } = await execFn(
    qoderBin,
    ['--model', model, '--permission-mode', 'auto', '--disallowed-tools', 'Edit,Write', '-w', workDir, '-p', packet.prompt],
    { cwd: workDir, timeout: options.timeoutMs || 8 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 },
  );
  const parsed = parseInterrogateJson(stdout);
  const resultObj = {
    ...packet,
    executed: true,
    model,
    elapsedMs: Date.now() - startedAt,
    ...parsed,
    rawOutput: stdout || '',
    stderr: stderr || '',
    recordedAt: new Date().toISOString(),
  };
  if (packet.packetPath) {
    try {
      const jsonPath = join(dirname(packet.packetPath), '06-interrogate.json');
      writeFileSync(jsonPath, `${JSON.stringify({
        id: item.id,
        model,
        repoShas: packet.repoShas,
        riskTriggers: packet.riskTriggers,
        ...parsed,
        recordedAt: resultObj.recordedAt,
      }, null, 2)}\n`, 'utf8');
      resultObj.resultPath = jsonPath;
    } catch { /* non-fatal */ }
  }
  return resultObj;
}
