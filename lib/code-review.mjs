import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runRepoPreflight } from './repo-preflight.mjs';
import { buildCrossPlatformEnv, execOptionsForBinary, resolveCliBinary } from './platform.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_BASE_CANDIDATES = ['origin/master', 'origin/main', 'origin/prod', 'master', 'main'];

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
  const validRepos = (preflight.repos || []).filter((r) => r.exists && r.isGitRepo);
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
    ['--model', 'GLM-5.4', '-w', prepared.primaryRepoPath, '-p', prepared.prompt],
    { cwd: prepared.primaryRepoPath, timeout: options.timeoutMs || 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 },
  );
  const elapsedMs = Date.now() - startedAt;
  const reviewsDir = join(options.rootDir || process.cwd(), '.local/reviews');
  mkdirSync(reviewsDir, { recursive: true, mode: 0o700 });
  const resultPath = join(reviewsDir, `${item.id}-qoder-result.md`);
  writeFileSync(resultPath, stdout || '', { mode: 0o600 });
  return {
    ...prepared,
    executed: true,
    elapsedMs,
    resultPath,
    output: stdout,
    stderr: stderr || '',
  };
}
