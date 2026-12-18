import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getProfile } from './profile.mjs';
import { DAG_NODE_MAP, detectSurfacesFromItem, resolveNodeKey } from './dag-workflow.mjs';
import { buildCrossPlatformEnv, isWindows, resolveCliBinary } from './platform.mjs';
import { buildLastEvidenceDigest } from './seams-ledger.mjs';
import { writeXlbSessionContext } from './session-context.mjs';

export function resolveReqArtifactDir(workspaceRoot, version, reqId) {
  const iterRoot = join(workspaceRoot, 'iterations', String(version || '20270111'), 'reqs');
  if (existsSync(iterRoot)) {
    try {
      const hit = readdirSync(iterRoot, { withFileTypes: true })
        .find((d) => d.isDirectory() && d.name.startsWith(String(reqId)));
      if (hit) return join(iterRoot, hit.name);
    } catch { /* ignore */ }
  }
  return join(iterRoot, String(reqId));
}

export function findWorkspaceFile(workspaceRoot, reqId) {
  const wtDir = join(workspaceRoot, '.worktrees', String(reqId));
  const candidate = join(wtDir, `${reqId}.code-workspace`);
  if (existsSync(candidate)) return candidate;
  return null;
}

export function buildNodeWorkerPrompt(item, rawNodeKey, { workspaceRoot, wbCliCommand, track = 'fast', deliveryMode = 'fullstack', savedDagNodes = null } = {}) {
  const nodeKey = resolveNodeKey(rawNodeKey);
  const node = DAG_NODE_MAP[nodeKey];
  const version = item.version || '20270111';
  const reqDir = resolveReqArtifactDir(workspaceRoot, version, item.id);
  const xlbWt = `node "${join(workspaceRoot, 'scripts/xlb-wt.mjs')}"`;
  const surfaces = detectSurfacesFromItem({ ...item, deliveryMode });
  const surfaceTags = [surfaces.java && 'Java后端', surfaces.pc && 'PC前端(xlb_som_web)', (surfaces.app || surfaces.rn) && 'APP移动端(remote-app-erp)'].filter(Boolean).join(' + ') || 'Java后端';
  const qzTasks = Array.isArray(item.deliveryContext?.tasks) ? item.deliveryContext.tasks : [];
  const qzLine = qzTasks.length
    ? `\n轻舟已同步服务：${qzTasks.map((t) => `${t.application}(${t.ownerSide || 'BACKEND'}${t.branchName ? ` / ${t.branchName}` : ''})`).join('、')}`
    : '';
  const prdUrl = item.prdReview?.prdUrl || item.productDoc || '';
  const pmName = item.prdReview?.pmName || item.productManager || '';
  const prdLine = prdUrl ? `\n飞书 PRD：${prdUrl}${pmName ? `（产品：${pmName}）` : ''}` : '';
  const lastEvidence = buildLastEvidenceDigest(item, savedDagNodes || {}, workspaceRoot);
  const evidenceBlock = lastEvidence ? `\n${lastEvidence}` : '';
  const header = `${item.title}（#${item.id} · SOM-${version}）\n当前阶段：${node?.name || nodeKey}（${track.toUpperCase()} / ${deliveryMode}）\n本人负责端：${surfaceTags}${prdLine}${qzLine}\n飞书链接：${item.source?.url || `https://project.feishu.cn/xlb/story/detail/${item.id}`}\n契约目录：${reqDir}${evidenceBlock}\n★ 铁律：① 严格按作战台顺序推进，进/出节点必回写 \`${wbCliCommand} dag ${item.id} ${nodeKey} --status <running|waiting_human|blocked_external|done> --evidence "<结论>"\`；遇到外部供数/宿主/权限/第三方契约缺口 5 分钟内执行 \`${wbCliCommand} block ${item.id} --seam "<接缝名>" --owner "<责任人>" --need "<缺什么>"\` 升级，任何缩小交付范围须先向研发确认；② **高效省 Token（不降质量）**：大文件先 Grep 定位再区间 Read（≤150 行），Bash 尽量 \`&&\` 合并且长日志加 \`| tail -n 35\`，发测必加 \`--wait\` 本地等待（严禁自己循环 sleep 轮询），契约/测试文档严控精简（≤5~8KB）。`;

  switch (nodeKey) {
    case 'n1_sync_base':
      return `${header}\n1) 运行 \`${wbCliCommand} qingzhou-sync ${item.id} --apply\` 同步轻舟前后端任务、PRD 链接、产品/QA 负责人与分支上下文；\n2) 对涉及的后端/前端子仓执行 \`git -C "<子仓>" fetch origin prod --quiet\` 拉取远端最新 \`origin/prod\`（不改动本地工作区），并扫描上一未发版迭代分支 \`origin/iter-*\`，记录最新 \`origin/prod\` 基线 SHA 与增量改动文件；\n3) 完成后必须执行 \`${wbCliCommand} dag ${item.id} n1_sync_base --status done --evidence "已完成轻舟上下文与最新 origin/prod 双基线扫描"\` 回写作战台。`;
    case 'n2a_prd_review':
      return `${header}\n请严格按 \`store-ops-prd-review\`（最新 \`origin/prod\` 只读基线 + 门店营运 23 专题 + 订单/退货 13 不变量）审阅 PRD：\n**★ 代码基线铁律（必守）**：严禁直接用文件工具读本地工作区磁盘（本地工作区常停留在数周/数月前的旧分支）！查每个子仓前必须先 \`git -C "<子仓>" fetch origin prod --quiet\`，一律通过 \`git -C "<子仓>" grep ... origin/prod\` 与 \`git -C "<子仓>" show origin/prod:<相对路径>\` 只读核对最新线上代码（并顺查未合入的 \`origin/iter-*\` 增量）！\n**★ 评论写作铁律**：1）必须用**小学生都能听懂的大白话**写评论，严禁堆砌代码类名、方法名、表名、英文字段原名或技术黑话；2）**能举例说明的尽量举例说明**，用具体生活化/业务小例子把问题讲透，让产品 3 秒看懂拍板；3）**遵循奥卡姆剃刀定律（如无必要，勿增实体）**：只评真正卡住开发或导致算错账的硬伤，不凑数、废话全删、建议给改动最小的最简方案！\n1) 运行 \`lark-cli docs +fetch --doc "${prdUrl || '<PRD链接>'}" --detail with-ids\` 获取带 \`block_id\` 原文，自动判定涉及端（Java/PC/APP）与主后端服务仓名（如 \`som\` / \`erp-mall\` / \`som-dataproc\`），并执行 \`${wbCliCommand} surfaces ${item.id} [--java] [--pc] [--app] [--repo <主后端仓名>] --source prd_analysis\`（若 Qoder 侧栏存在该后端工作区将自动把会话移入，没有则不动）；\n2) **若发现明确问题**：对每处问题行直接执行 \`${wbCliCommand} prd-comment ${item.id} --block-id "<block_id>" --quote "<原文片段>" --tag "【待确认·口径不一致】" --problem "<大白话描述 + 具体小例子>" --suggestion "<直白明确的建议>" --mention-pm\` 打点对点评论，并执行 \`${wbCliCommand} prd-sync ${item.id}\`；**拉群（\`${wbCliCommand} prd-notify ${item.id}\`）仅在用户本轮明确要求拉群时执行**（未要求不私自建群，产品负责人：${pmName || '产研评审产品负责人'}）；\n3) **若未发现问题**：无需强行评论或拉群，直接执行 \`${wbCliCommand} prd-pass ${item.id} --note "PRD 预审口径清晰无阻塞问题，直接放行"\` 自动完结预审与确认节点；\n4) 结论、各仓最新 \`origin/prod\` SHA 与进入设计前待拍板的 2~4 个决策问题写入 \`${reqDir}/01-clarify.md\`，并确认 \`${wbCliCommand} dag ${item.id} n2a_prd_review --status done --evidence "PRD 预审与结论已落盘"\` 已回写作战台。`;
    case 'n2b_prd_confirm':
      return `${header}\n运行 \`${wbCliCommand} prd-sync ${item.id}\` 核查产品对所有 PRD 点对点评论的回复：\n**★ 回复写作铁律**：1）必须用**小学生都能听懂的大白话**，严禁堆砌代码类名/表名/字段原名；2）**能举例说明的尽量举具体业务小例子**；3）**遵循奥卡姆剃刀定律**：只抓真卡点、废话全删、能直接确认闭环的绝不额外发散！\n1) 对产品已回复且口径无歧义的评论：用大白话复述最终拍板规则（附简短例子），执行 \`${wbCliCommand} prd-resolve ${item.id} <commentId> --note "<大白话确认结论 + 例子>"\` 完成二次确认并关闭；\n2) 对仍有歧义或尚未回复的评论：用大白话+具体例子在原评论楼下通过 \`${wbCliCommand} prd-reply ${item.id} <commentId> --text "<大白话补充/追问 + 例子>"\` 讲清楚，等产品确认；全部解决后执行 \`${wbCliCommand} dag ${item.id} n2b_prd_confirm --status done --evidence "全部 PRD 评论二次确认定稿"\` 回写作战台。`;
    case 'n3a_design_contract':
      return track === 'fast'
        ? `${header}\n阅读 \`${reqDir}/01-clarify.md\`：先就仓库归属、复用/新建接口、外部依赖兜底与交付终点向研发**一次性抛出 2~5 个带推荐默认项的拍板问题**；拍板后按 Fast 快车道输出「一页纸全栈决策卡」到 \`${reqDir}/02-design.md\`，**必须包含**：\n1) Mermaid 流程/时序小图与核心表/索引/回滚策略；\n2) **全栈共享 API 契约**（每个接口的 Path、Method、Request/Response DTO 精确字段名与类型、枚举值、错误码、权限码、JSON Mock 样例）；\n3) PC/APP 页面入口、路由/菜单权限与交互校验清单；\n4) 明确默认建议。\n完成后执行 \`${wbCliCommand} dag ${item.id} n3a_design_contract --status done --evidence "已输出 02-design.md 全栈方案与共享 API 契约"\`，进入下一步 \`n3a2_design_walkthrough\` 逐项讲解（或由研发在工作台点跳过直通写回飞书设计文档）。`
        : `${header}\n阅读 \`${reqDir}/01-clarify.md\`：先向研发一次性问清关键架构/仓库/契约拍板问题；拍板后按 SDD 重保道输出完整全栈设计与**全栈共享 API 契约**到 \`${reqDir}/02-design.md\`，并做独立只读设计评审写入 \`${reqDir}/03-design-review.md\`。完成后执行 \`${wbCliCommand} dag ${item.id} n3a_design_contract --status done --evidence "SDD 全栈设计已落盘 02-design.md"\`。`;
    case 'n3a2_design_walkthrough':
      return `${header}\n复刻 Mac 工作台「逐步讲解确认」机制，带研发一步一步过完 \`${reqDir}/02-design.md\` 的核心设计内容（**支持研发随时跳过**）：\n**★ 讲解铁律（必守）**：\n1) **只讲本次新增或修改到的逻辑（增量优先）**：**原来线上已经存在且本次未改动的存量逻辑一律不要讲解、不要科普背景**，只聚焦本次「改了什么、加了什么、和原来有什么区别」；\n2) **严禁一次把整篇文档全抛出来**：只把**本次有改动的部分**拆成 2～5 个清晰小节（如：业务规则改动 / 新增或变更接口契约 / 表与索引改动 / 前端页面新增交互 / 改动带来的风险兜底）；\n3) **一次只讲 1 个小节**！用通俗大白话 + 简短业务小例子把这一节改了什么讲透，并给出默认建议，末尾明确询问「这项改动 OK 吗，有没有要调整的地方？」后**停下来等研发回复确认**，再讲下一小节；\n4) 开始讲解时先标记：\`${wbCliCommand} dag ${item.id} n3a2_design_walkthrough --status waiting_human --evidence "方案逐项讲解确认中（仅讲改动逻辑，一次一项）"\`；\n5) 全部改动小节确认完毕（若有调整同步更新 \`02-design.md\`）后，立即执行 \`${wbCliCommand} dag ${item.id} n3a2_design_walkthrough --status done --evidence "已完成 02-design.md 改动逻辑逐项讲解并拍板确认"\` 回写作战台；若研发明确说「跳过讲解」，则执行 \`${wbCliCommand} dag ${item.id} n3a2_design_walkthrough --status skipped --evidence "研发确认跳过逐项讲解，直通写回飞书设计文档"\`。`;
    case 'n3b_design_doc':
      return `${header}\n将已拍板的 \`${reqDir}/02-design.md\` **严格遵循奥卡姆剃刀定律（如无必要，勿增实体；只写本次增量改动，不抄存量代码、不凑模板废话、文档间不重复复制）**，严格按 Mac 工作台飞书归档路径生成并写回 1~2 篇精简飞书云文档：\n★ **飞书上传目录铁律（与 Mac 工作台完全一致）**：\n- 归档路径固定为 **\`云盘/我的文件夹/日常需求/${version}/${item.title}\`**（日期直接取 8 位规划版本 \`${version}\`，**不带 \`SOM-\` 前缀，严禁创建「具体文档」子文件夹**）；\n- 创建/更新前**必先执行 \`${wbCliCommand} archive-lookup ${version} ${item.id}\`** 读取已登记的根目录（\`日常需求\`）、迭代日期目录（\`${version}\`）与需求目录 \`folder_token\`；同一迭代共用一个日期目录、同一需求复用同一个需求目录，不存在时再在父目录下创建；新建飞书文档**必须传 \`--parent-token <需求目录token>\`**（严禁散落云盘根目录），已有文档原地 \`lark-cli docs +update --as user --doc <原token>\` 更新保留原链接；\n1) **《${item.title}-设计文档》**（必出，用 \`xlb-design-doc\` 或 \`lark-cli docs +create --as user --parent-token <需求目录token>\`）：只写增量改动范围、PRD 拍板结论（3~5 行精简表）、表/索引 DDL 增量（无变更写“无”）、1~2 张核心改动流程/时序图、上线依赖表（DDL/轻舟配置/OSS/发布顺序）与回滚点；**不贴接口字段明细（改为附《接口文档》链接）、不贴测试用例**；写完登记 \`${wbCliCommand} archive-record ${version} ${item.id} --title "${item.title}" --iteration-token <迭代目录tok> --folder-token <需求目录tok> --doc-type design --doc-title "${item.title}-设计文档" --doc-token <tok> --doc-url <url>\`；\n2) **《${item.title}-接口文档》**（**按需生成**：仅当本次有新增或修改后端/对外接口时生成；纯前端无接口变更直接跳过不建空文档）：同步落盘 \`${reqDir}/02b-api-contract.md\` 并建在同一需求目录下（\`--parent-token <需求目录token>\`），每个接口只写三项——**方法和 URL（含权限码/必要请求头）、入参 JSON、出参 JSON**（字段含义、必填、枚举与增量标记直接用 \`//\` 注释写在最简完整示例里，存量老字段标“沿用”，附关键错误码）；写完登记 \`${wbCliCommand} archive-record ${version} ${item.id} --title "${item.title}" --iteration-token <迭代目录tok> --folder-token <需求目录tok> --doc-type api --doc-title "${item.title}-接口文档" --doc-token <tok> --doc-url <url>\`；\n3) 将可点击的飞书《设计文档》与《接口文档》URL 写入 \`${reqDir}/02-design.md\` 顶部，拿到写入成功回执后立即执行 \`${wbCliCommand} dag ${item.id} n3b_design_doc --status done --evidence "已按奥卡姆剃刀写回飞书《设计文档》与《接口文档》（日常需求/${version}/${item.title}）"\` 回写作战台（本步完成前不得进入编码阶段）。`;
    case 'n4a_test_cases':
      return `${header}\n阅读 \`${reqDir}/01-clarify.md\`、\`${reqDir}/02-design.md\`，**遵循奥卡姆剃刀定律**提炼 Qoder 实跑自测所需的关键验证清单落盘至 \`${reqDir}/03-test-cases.md\`（**篇幅严控 ≤ 4KB**，研发不导坚果，严禁凑几十条重复废话）：\n1) 只列高价值必测项：主流程正向 + 关键边界（上限/空值/重复/非法入参）+ 核心权限/异常 + PC/APP 关键交互回填；\n2) 每条一行「验证目标 | 输入/操作 | 预期结果」，方便阶段 5 直接写成批跑脚本；\n3) 完成后回写 \`${wbCliCommand} dag ${item.id} n4a_test_cases --status done --evidence "已按奥卡姆剃刀落盘精简自测清单 03-test-cases.md"\`。`;
    case 'n4b_branch_wt': {
      const isoIterDate = /^\d{8}$/.test(String(version || ''))
        ? `${String(version).slice(0, 4)}-${String(version).slice(4, 6)}-${String(version).slice(6, 8)}`
        : String(version || '');
      return `${header}\n按前后端自闭环**优先走轻舟 MCP（零网页操作）**准备轻舟任务、需求分支、迭代绑定与隔离 Worktree：\n**★ 迭代分支日期铁律（严防把 \`${version}\` 误建成次日分支！）**：轻舟迭代分支的 \`expected_release_date\` **必须严格取规划版本号日期 \`${isoIterDate}\`（即分支后缀 \`I${version}\`）**！**严禁**拿飞书/轻舟发版规划里比版本号晚 1 天的「发版日」去建迭代分支；若已存在 \`I${version}\` 迭代分支必须直接复用绑定，绝不新建次日迭代分支！\n1) \`${wbCliCommand} qingzhou-sync ${item.id} --apply\`；\n2) 对涉及的前后端服务直接执行 \`${wbCliCommand} qingzhou-branch ${item.id} --service <服务名> --owner-side BACKEND|PC|APP --auto-add-task --iteration ${version}\`（内置调用轻舟 MCP \`create_code_tasks\` + \`create_branch\` + \`create_iteration_branch\`/\`update_iteration_branch_scope\`，自动核对并锚定 \`${isoIterDate}\` / \`I${version}\`；仅当非后端负责人被平台拒绝新增任务时才退回内置浏览器补任务，任务就绪后仍走 \`qingzhou-branch\` 建分支）；\n3) 执行 \`${xlbWt} create ${item.id} <分支名> ${version} <子仓...>\` 拉起隔离 Worktree；\n4) 完成后执行 \`${wbCliCommand} dag ${item.id} n4b_branch_wt --status done --evidence "前后端轻舟分支（I${version}）与隔离 Worktree 已就绪"\` 回写作战台。`;
    }
    case 'n5a_dev_java':
      return `${header}\n（💡 跨大阶段省 Token 提示：全部设计已落盘 \`02-design.md\` / \`02b-api-contract.md\`，若当前会话历史较长建议先执行 \`/compact\` 轻装进入编码。）\n在隔离 Worktree 中按共享 API 契约连续完成真实 Java Controller + Service + Mapper/Feign 编码、\`junit-skill\` 单测与 \`oceanbase-sql-review\` SQL 检查（不启本地服务；**CRITICAL**：严守 JPA \`@Entity\` 脏检查红线）。\n★ 省 Token 执行：读存量类先 \`Grep\` 定位行号再区间读取（≤150 行）；跑单测仅执行改动相关类并截尾（\`mvn test -Dtest=相关Test类 | tail -n 35\`），禁止全模块反复全量编译与裸吐数千行日志。完成后回写 \`${wbCliCommand} dag ${item.id} n5a_dev_java --status done --evidence "Java 后端编码与单测已完成"\`。`;
    case 'n5b_dev_pc':
      return `${header}\n（💡 跨大阶段省 Token 提示：契约已落盘 \`02-design.md\` / \`02b-api-contract.md\`，会话较长时建议先 \`/compact\`。）\n在隔离 Worktree 的 PC 前端仓中按共享契约连续完成真实 PC 页面、路由菜单与接口编码，精确对齐接口 URL、请求/响应字段名与权限码（先 \`Grep\` 定位同类组件再按区间读，不整篇吞大文件）。\n**★ 严禁启动本地 dev server 或强行重装私服依赖**：完成静态自查后交轻舟构建发测。完成后回写 \`${wbCliCommand} dag ${item.id} n5b_dev_pc --status done --evidence "PC 前端编码与契约静态自查已完成"\`。`;
    case 'n5c_dev_app':
      return `${header}\n在隔离 Worktree 的 \`remote-app-erp\` 中按 \`${reqDir}/02-design.md\` 的「全栈共享 API 契约」连续完成真实 APP 移动端页面、路由入口与接口编码及静态自查（**不启动本地服务**，统一交轻舟发测）。完成后执行 \`${wbCliCommand} dag ${item.id} n5c_dev_app --status done --evidence "APP 移动端编码已完成"\` 回写作战台。`;
    case 'n6_code_review':
      return `${header}\n执行**全栈联合审查（直接走 Mac 工作台 OCR + qodercli GLM-5.4 独立只读审查机制）**：\n1) 运行 \`${wbCliCommand} review ${item.id} --run\`（自动扫描需求隔离 Worktree 下全部后端 + PC/APP 仓，生成 OCR 确定性审查包并调 \`qodercli --model GLM-5.4 --disallowed-tools Edit,Write\` 独立审查 JPA \`@Entity\` 脏检查 CRITICAL、\`oceanbase-sql-review\`、13 条不变量与前后端契约一致）；\n2) 查看落盘的 \`${reqDir}/04-code-review.md\`，如有 CRITICAL/HIGH 缺陷直接修复；\n3) **接口文档保真回刷**：若编码阶段微调了接口路径、字段名、响应码或错误码，同步更新 \`${reqDir}/02b-api-contract.md\` 与飞书《${item.title}-接口文档》，确保接口文档与真实代码 100% 一致；\n4) 净室门禁：运行 \`xlb-gate.mjs stop-check\`；\n5) 全部无阻塞缺陷后执行 \`${wbCliCommand} dag ${item.id} n6_code_review --status done --evidence "OCR + qodercli (GLM-5.4) 全栈联合审查已通过并完成接口文档保真核对"\` 回写作战台。`;
    case 'n7a_deploy_be':
      return `${header}\n（💡 跨大阶段省 Token 提示：编码审查已收口，进入发测调试前建议先 \`/compact\` 甩掉源码 diff 上下文。）\n推送后端分支代码后，直接运行 \`${wbCliCommand} qingzhou-deploy ${item.id} --service <后端服务> --wait\` 合并并发布到 test 且由 CLI 本地 0-Token 静默等待流水线结束（**严禁大模型自己循环 \`sleep\` 轮询！** 若 dev 故障或需直发 test 加 \`--skip-dev\`）。就绪后回写 \`${wbCliCommand} dag ${item.id} n7a_deploy_be --status done --evidence "后端已发布 test 且泳道就绪"\`。`;
    case 'n7b_deploy_fe':
      return `${header}\n推送前端分支代码后，运行 \`${wbCliCommand} qingzhou-deploy ${item.id} --service <前端服务> --wait\`（需跳过 dev 时加 \`--skip-dev\`，CLI 本地 0-Token 等待发布完成，严禁自己 \`sleep\` 轮询），并确认轻舟测试泳道已切至 \`i${version}\`。就绪后回写 \`${wbCliCommand} dag ${item.id} n7b_deploy_fe --status done --evidence "前端已发 test 且已切轻舟测试泳道 i${version}"\`。`;
    case 'n7c_test_debug_loop': {
      const hasFrontend = Boolean(surfaces.pc || surfaces.app || surfaces.rn);
      const frontendHardGate = hasFrontend
        ? `\n2) **★ 前端页面必开内置浏览器实测（硬门禁：严禁只测完接口就把页面甩给 QA；同时严守批量省 Token 写法！）**：\n   - 先确认轻舟测试泳道已切到 \`i${version}\`（仅作用于测试环境）；\n   - **必须主动打开内置浏览器**访问测试环境 PC 统一入口 **\`https://gdp.ali-test.xlbsoft.com/\`**（未登录自动跳登录页；旧基座 \`https://react-web.react-web.ali-test.xlbsoft.com/\`），进入本需求真实页面；\n   - **若停在登录页**：严禁跳过或绕过登录！停在登录页并执行 \`${wbCliCommand} dag ${item.id} n7c_test_debug_loop --status waiting_human --evidence "内置浏览器待登录：请在 https://gdp.ali-test.xlbsoft.com/ 完成一次登录，随后继续前端页面实测"\`，一句话提醒研发登录一次；\n   - **登录就绪后批量高效实测（省 75% Token）**：把同一页面的连贯动作（打开弹窗→选分类/标签→查询→断言结果与接口码）尽量打包成 **1~3 次批量操作/脚本**完成，**严禁每点一个控件都拉整页 DOM 快照或反复截屏**！平时只读目标区域文本 + 检查 **Console 0 报错** + **Network 关键请求 HTTP 200 & 业务码正常**，仅在最终关键通过态截 **2~3 张**证据图存入 \`${reqDir}/evidence/screenshots/\`；`
        : `\n2) **上游联动与日志确认**：本需求为纯后端改动，确认下游及 \`observability-mcp\` test 日志/Trace 0 报错；`;
      return `${header}\n执行**【测试环境自测调试 → 修复重发 test → 复测】闭环**，跑通后按奥卡姆剃刀写回飞书**《${item.title}-测试文档》**（仅保留 Qoder 实跑的自测流程与报告）：\n1) **接口批量自测（单脚本一次跑完）**：用今日测试 Token（单接口可直接 \`${wbCliCommand} verify-curl --url ... --use-test-token\`，多用例写成 **1 个轻量临时脚本**一次跑完 \`03-test-cases.md\` 全部关键接口用例），只输出精简汇总（如 \`PASS 9/9\` 或仅打印失败用例），严禁逐条拆成几十次零碎 Bash；${frontendHardGate}\n3) **发现任何问题立即修复重发 test**：回写 \`running\` → Worktree 修改并 push → \`${wbCliCommand} qingzhou-deploy ${item.id} --service <服务> --wait\`（dev 故障加 \`--skip-dev\`，严禁自己 sleep 轮询）→ 复测直到前后端 0 报错！\n4) **★ 生成极简《${item.title}-测试文档》（硬门禁：未写回前不得标 done！篇幅 ≤ 5KB，只留有用关键的东西）**：\n   - 先跑 \`${wbCliCommand} archive-lookup ${version} ${item.id}\` 取 \`云盘/我的文件夹/日常需求/${version}/${item.title}\` 目录 \`folder_token\`；\n   - 落盘 \`${reqDir}/05-test-report.md\` 并写回飞书《${item.title}-测试文档》（新建必传 \`--parent-token <需求目录token>\`，顶部附《设计文档》《接口文档》链接），**仅保留 5 块**：① 环境前置（3~5 行）；② Qoder 实跑流程与结果表（接口${hasFrontend ? ' + 内置浏览器页面/Console/Network/截图' : ''}）；③ 问题与修复闭环；④ 精简关键证据（禁贴大段原始 JSON/日志）；⑤ QA 关注点（≤3 条）；\n   - 登记 \`${wbCliCommand} archive-record ${version} ${item.id} --title "${item.title}" --iteration-token <迭代目录tok> --folder-token <需求目录tok> --doc-type test --doc-title "${item.title}-测试文档" --doc-token <tok> --doc-url <url>\`；\n5) 全部通过且《测试文档》写回后，执行 \`${wbCliCommand} dag ${item.id} n7c_test_debug_loop --status done --evidence "测试环境${hasFrontend ? '接口与内置浏览器前端页面' : '接口'}自测闭环 0 报错通过，已写回飞书《测试文档》"\`。`;
    }
    case 'n7d_smoke_cases':
      return `${header}\n通过内置浏览器进入 轻舟→坚果→执行计划→「研发冒烟」拉取本人已发布用例，完成 PC/APP 冒烟并调用 \`${wbCliCommand} copy-image --dir <截图目录>\` 免弹窗贴图提交，写入真实 \`trace_id\` 至 \`${reqDir}/04-verify-report.md\`。全部提交并刷新核实持久化后，执行 \`${wbCliCommand} dag ${item.id} n7d_smoke_cases --status done --evidence "坚果研发冒烟用例已全部提交并留档"\` 回写作战台。`;
    case 'n8a_qa_done':
      return `${header}\n刷新核实飞书同需求同迭代「QA测试」节点明确显示「已完成」并记录核对时间。确认完成后执行 \`${wbCliCommand} dag ${item.id} n8a_qa_done --status done --evidence "飞书 QA 测试节点已确认完成"\` 回写作战台。`;
    case 'n8b_release_verify':
      return `${header}\n核对发版总览中的 SQL/DMS、轻舟配置确认与 DDL 冲突，结合 \`observability-mcp\` 补齐每日 Path 验证报告并同步飞书作战总盘（\`${wbCliCommand} team-sync ${item.id}\`）。完成后执行 \`${wbCliCommand} dag ${item.id} n8b_release_verify --status done --evidence "发版准备、轻舟配置确认与 Path 核验已收口"\` 回写作战台。`;
    default:
      return `${header}\n请按 \`store-ops-delivery\` 推进节点 ${nodeKey}，完成后执行 \`${wbCliCommand} dag ${item.id} ${nodeKey} --status done --evidence "节点 ${nodeKey} 已完成"\` 回写作战台。`;
  }
}

export class WorkerPool extends EventEmitter {
  constructor({ store, rootDir, maxConcurrency = 2 } = {}) {
    super();
    this.store = store;
    this.rootDir = rootDir;
    this.maxConcurrency = Math.max(1, Math.min(4, maxConcurrency));
    this.active = new Map(); // sessionId -> { proc, logStream }
    this.queue = [];
    this.logsDir = join(rootDir, '.local', 'logs', 'sessions');
    mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
  }

  getStatus() {
    return {
      maxConcurrency: this.maxConcurrency,
      runningCount: this.active.size,
      queuedCount: this.queue.length,
      activeSessionIds: [...this.active.keys()],
    };
  }

  setMaxConcurrency(n) {
    const val = Number.parseInt(n, 10);
    if (Number.isFinite(val) && val >= 1 && val <= 4) {
      this.maxConcurrency = val;
      this._drainQueue();
    }
    return this.getStatus();
  }

  dispatchNodes(item, nodeKeys = [], { client = 'qoder_cli', workspacePath = null, extraContext = '' } = {}) {
    const profile = getProfile();
    const created = [];
    for (const rawNodeKey of nodeKeys) {
      const nodeKey = resolveNodeKey(rawNodeKey);
      const node = DAG_NODE_MAP[nodeKey];
      if (!node) continue;
      const sessionId = `s-${item.id}-${nodeKey}-${randomUUID().slice(0, 6)}`;
      const logPath = join(this.logsDir, `${sessionId}.log`);
      const reqWtDir = join(profile.workspaceRoot, '.worktrees', String(item.id));
      const effWorkspace = workspacePath || (existsSync(reqWtDir) ? reqWtDir : profile.workspaceRoot);
      const savedDagNodes = this.store.getDagNodes(item.id);
      const basePrompt = buildNodeWorkerPrompt(item, nodeKey, {
        workspaceRoot: profile.workspaceRoot,
        wbCliCommand: profile.wbCliCommand,
        track: item.track || 'fast',
        deliveryMode: item.deliveryMode || 'fullstack',
        savedDagNodes,
      });
      writeXlbSessionContext({
        sessionId: item.threadId || sessionId,
        reqId: item.id,
        version: item.version || '',
        nodeKey,
        repos: Array.isArray(item.repos) ? item.repos : [],
        workspaceRoot: profile.workspaceRoot,
      });
      const prompt = extraContext ? `${basePrompt}\n\n## 同迭代跨需求关联与防冲突上下文\n${extraContext}` : basePrompt;

      const isManualClient = client !== 'qoder_cli';
      const clientLabel = client === 'antigravity'
        ? 'Antigravity'
        : client === 'codex'
          ? 'Codex'
          : 'Qoder IDE';

      const session = this.store.upsertSession({
        sessionId,
        requirementId: item.id,
        role: node.role,
        nodeKey,
        client,
        workspacePath: effWorkspace,
        status: isManualClient ? 'waiting_human' : 'queued',
        logPath,
        prompt,
        summary: isManualClient ? `已为 ${clientLabel} 生成完整指令，可直接复制执行` : '排队等待并发槽位…',
      });

      this.store.upsertDagNode(item.id, nodeKey, { status: 'running' });
      this.emit('session_update', session);
      created.push(session);

      if (client === 'qoder_cli') {
        this.queue.push(session);
      }
    }
    this._drainQueue();
    return created;
  }

  dispatchRequirementContinue(item, nodeKeys = [], { extraContext = '', preserveBinding = false } = {}) {
    const normalizedKeys = [...new Set((nodeKeys || []).map((k) => resolveNodeKey(k)).filter((k) => DAG_NODE_MAP[k]))];
    if (!normalizedKeys.length) return [];
    const profile = getProfile();
    const reqWtDir = join(profile.workspaceRoot, '.worktrees', String(item.id));
    const effWorkspace = existsSync(reqWtDir) ? reqWtDir : profile.workspaceRoot;

    const savedDagNodes = this.store.getDagNodes(item.id);
    const prompts = normalizedKeys.map((nodeKey) => buildNodeWorkerPrompt(item, nodeKey, {
      workspaceRoot: profile.workspaceRoot,
      wbCliCommand: profile.wbCliCommand,
      track: item.track || 'fast',
      deliveryMode: item.deliveryMode || 'fullstack',
      savedDagNodes,
    }));
    if (item.threadId) {
      writeXlbSessionContext({
        sessionId: item.threadId,
        reqId: item.id,
        version: item.version || '',
        nodeKey: normalizedKeys[0],
        repos: Array.isArray(item.repos) ? item.repos : [],
        workspaceRoot: profile.workspaceRoot,
      });
    }
    const combinedPrompt = [
      prompts.join('\n\n---\n\n'),
      extraContext ? `## 同迭代跨需求关联与防冲突上下文\n${extraContext}` : '',
    ].filter(Boolean).join('\n\n');

    const primaryKey = normalizedKeys[0];
    const primaryNode = DAG_NODE_MAP[primaryKey];
    const sessionId = `s-${item.id}-${primaryKey}-${randomUUID().slice(0, 6)}`;
    const logPath = join(this.logsDir, `${sessionId}.log`);

    const existingUuid = typeof item.threadId === 'string' && /^[a-f0-9-]{36}$/.test(item.threadId) ? item.threadId : null;
    const isBoundQoder = existingUuid && item.threadClient === 'qoder';
    let resumeThreadId = null;
    let bindSessionId = null;
    let bindSessionName = null;

    if (isBoundQoder) {
      resumeThreadId = existingUuid;
    } else if (!existingUuid && !preserveBinding) {
      bindSessionId = randomUUID();
      bindSessionName = `${item.title || ''}（#${item.id}）`.trim().slice(0, 72);
      const latest = this.store.get(item.id);
      if (latest && !latest.threadId) {
        this.store.import([{
          ...latest,
          threadId: bindSessionId,
          threadClient: 'qoder',
          threadTitle: bindSessionName,
        }]);
      }
    }

    const stepNames = normalizedKeys.map((k) => DAG_NODE_MAP[k]?.shortName || k).join(' + ');
    const session = this.store.upsertSession({
      sessionId,
      requirementId: item.id,
      role: primaryNode.role,
      nodeKey: primaryKey,
      client: 'qoder_cli',
      workspacePath: effWorkspace,
      status: 'queued',
      logPath,
      prompt: combinedPrompt,
      summary: resumeThreadId
        ? `排队续发原 Qoder 会话 → ${stepNames}`
        : `排队新建并关联 Qoder 会话 → ${stepNames}`,
    });

    session._targetNodeKeys = normalizedKeys;
    session._resumeThreadId = resumeThreadId;
    session._bindSessionId = bindSessionId;
    session._bindSessionName = bindSessionName;

    for (const nk of normalizedKeys) {
      this.store.upsertDagNode(item.id, nk, { status: 'running' });
    }
    this.emit('session_update', session);
    this.queue.push(session);
    this._drainQueue();
    return [session];
  }

  _drainQueue() {
    while (this.active.size < this.maxConcurrency && this.queue.length > 0) {
      const session = this.queue.shift();
      this._startWorker(session);
    }
  }

  _startWorker(session) {
    const qoderBin = resolveCliBinary('qodercli', { envVar: 'QODER_CLI_BIN' });
    const logStream = createWriteStream(session.logPath, { flags: 'a' });
    const writeLog = (chunk) => {
      const text = String(chunk);
      logStream.write(text);
      this.emit('log_chunk', { sessionId: session.sessionId, requirementId: session.requirementId, text });
    };

    if (!qoderBin) {
      writeLog('[ERROR] 未检测到 qodercli，请先安装 qodercli 或改用 Qoder IDE 独立窗口模式。\n');
      logStream.end();
      const failed = this.store.upsertSession({
        ...session,
        status: 'failed',
        summary: '未检测到 qodercli',
        finishedAt: new Date().toISOString(),
      });
      this.store.upsertDagNode(session.requirementId, session.nodeKey, { status: 'failed' });
      this.emit('session_update', failed);
      this._drainQueue();
      return;
    }

    const profile = getProfile();
    const args = ['-p', '-o', 'stream-json', '--permission-mode', 'auto'];
    if (session._resumeThreadId) {
      args.push('-r', session._resumeThreadId);
    } else if (session._bindSessionId) {
      args.push('--session-id', session._bindSessionId);
      if (session._bindSessionName) args.push('-n', session._bindSessionName);
    }
    args.push('-w', session.workspacePath || profile.workspaceRoot);
    const targetNodeKeys = Array.isArray(session._targetNodeKeys) && session._targetNodeKeys.length
      ? session._targetNodeKeys
      : [session.nodeKey];
    const readOnlyOnly = targetNodeKeys.every((k) => k === 'n6_code_review');
    if (readOnlyOnly) {
      args.push('--disallowed-tools', 'Edit,Write');
    }
    args.push(session.prompt);

    writeLog(`==> [${new Date().toISOString()}] 启动 Qoder CLI 会话 (${targetNodeKeys.join(', ')})\n`);
    if (session._resumeThreadId) writeLog(`==> 续聊原会话 ID: ${session._resumeThreadId}\n`);
    else if (session._bindSessionId) writeLog(`==> 新建并关联会话 ID: ${session._bindSessionId} (${session._bindSessionName || ''})\n`);
    writeLog(`==> 工作目录: ${session.workspacePath || profile.workspaceRoot}\n`);
    writeLog(`==> 终端接管命令: qodercli -w "${session.workspacePath || profile.workspaceRoot}" -r ${session._resumeThreadId || session._bindSessionId || ''}\n\n`);

    const proc = spawn(qoderBin, args, {
      cwd: session.workspacePath || profile.workspaceRoot,
      env: buildCrossPlatformEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const running = this.store.upsertSession({
      ...session,
      status: 'running',
      pid: proc.pid || null,
      startedAt: new Date().toISOString(),
      summary: `并发运行中 (PID ${proc.pid || 'n/a'})`,
    });
    this.active.set(session.sessionId, { proc, logStream });
    this.emit('session_update', running);

    let stdoutBuf = '';
    const handleStreamLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (!trimmed.startsWith('{')) {
        writeLog(`${line}\n`);
        return;
      }
      try {
        const evt = JSON.parse(trimmed);
        if (evt.type === 'system' && evt.subtype === 'init') {
          writeLog(`[初始化] 模型=${evt.model || 'auto'} · 会话=${evt.session_id || ''}\n`);
          return;
        }
        if (evt.type === 'assistant') {
          const blocks = Array.isArray(evt.message?.content) ? evt.message.content : [];
          for (const blk of blocks) {
            if (blk?.type === 'tool_use') {
              const rawInput = typeof blk.input === 'object' && blk.input !== null
                ? (blk.input.command || blk.input.file_path || blk.input.description || blk.input.pattern || JSON.stringify(blk.input))
                : String(blk.input || '');
              const brief = String(rawInput).replace(/\s+/g, ' ').slice(0, 120);
              writeLog(`[工具] ${blk.name}: ${brief}\n`);
              const nextSum = `执行 ${blk.name}: ${brief.slice(0, 48)}`;
              const patched = this.store.upsertSession({ ...running, status: 'running', summary: nextSum });
              this.emit('session_update', patched);
            } else if (blk?.type === 'text' && blk.text) {
              writeLog(`[AI] ${blk.text}\n`);
            }
          }
          return;
        }
        if (evt.type === 'result') {
          const sec = Number.isFinite(evt.duration_ms) ? `${(evt.duration_ms / 1000).toFixed(1)}s` : '';
          writeLog(`\n[结果] ${evt.is_error ? '失败' : '完成'} ${sec} · 轮次 ${evt.num_turns ?? '-'}\n`);
          if (evt.result && typeof evt.result === 'string') {
            writeLog(`${evt.result.slice(0, 1500)}\n`);
          }
        }
      } catch {
        writeLog(`${line}\n`);
      }
    };

    proc.stdout.on('data', (d) => {
      stdoutBuf += d.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) handleStreamLine(line);
    });
    proc.stderr.on('data', (d) => writeLog(d.toString('utf8')));

    proc.on('close', (code) => {
      if (stdoutBuf.trim()) handleStreamLine(stdoutBuf);
      writeLog(`\n==> [${new Date().toISOString()}] Worker 退出 (exitCode=${code})\n`);
      logStream.end();
      this.active.delete(session.sessionId);
      const finalStatus = code === 0 ? 'done' : 'failed';
      const updated = this.store.upsertSession({
        ...running,
        status: finalStatus,
        pid: null,
        finishedAt: new Date().toISOString(),
        summary: code === 0 ? '执行完成，请核验产物' : `异常退出 (code=${code})`,
      });
      for (const nk of targetNodeKeys) {
        this.store.upsertDagNode(session.requirementId, nk, {
          status: code === 0 ? (['n2b_prd_confirm', 'n3a_design_contract'].includes(nk) ? 'waiting_human' : 'done') : 'failed',
          evidence: code === 0 ? `会话 ${session.sessionId} 完成 (${updated.finishedAt})` : `会话异常退出 (code=${code})`,
        });
      }
      this.emit('session_update', updated);
      this._drainQueue();
    });

    proc.on('error', (err) => {
      writeLog(`\n[ERROR] 进程启动失败: ${err.message}\n`);
      logStream.end();
      this.active.delete(session.sessionId);
      const updated = this.store.upsertSession({
        ...running,
        status: 'failed',
        pid: null,
        finishedAt: new Date().toISOString(),
        summary: `启动失败: ${err.message}`,
      });
      this.store.upsertDagNode(session.requirementId, session.nodeKey, { status: 'failed' });
      this.emit('session_update', updated);
      this._drainQueue();
    });
  }

  stopSession(sessionId) {
    const entry = this.active.get(sessionId);
    if (entry?.proc) {
      try { entry.proc.kill('SIGTERM'); } catch { /* ignore */ }
      return { stopped: true, sessionId };
    }
    const qIdx = this.queue.findIndex((s) => s.sessionId === sessionId);
    if (qIdx >= 0) {
      const [removed] = this.queue.splice(qIdx, 1);
      const updated = this.store.upsertSession({ ...removed, status: 'failed', summary: '已人工取消排队', finishedAt: new Date().toISOString() });
      this.emit('session_update', updated);
      return { stopped: true, sessionId, wasQueued: true };
    }
    return { stopped: false, sessionId };
  }

  readLog(sessionId, maxChars = 24000) {
    const session = this.store.getSession(sessionId);
    if (!session?.logPath || !existsSync(session.logPath)) return '';
    const raw = readFileSync(session.logPath, 'utf8');
    return raw.length > maxChars ? raw.slice(-maxChars) : raw;
  }

  openQoderWorkspace(reqId) {
    const profile = getProfile();
    const wsFile = findWorkspaceFile(profile.workspaceRoot, reqId);
    const target = wsFile || join(profile.workspaceRoot, '.worktrees', String(reqId));
    const openTarget = existsSync(target) ? target : profile.workspaceRoot;
    // Qoder App (Electron 桌面端) 传入目录路径会被当成聊天附件导致「仅支持可读取的文件」报错，因此仅纯净激活应用本身
    if (isWindows()) {
      spawn('cmd.exe', ['/c', 'start', '', 'qoder-app://'], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('open', ['-a', 'Qoder'], { detached: true, stdio: 'ignore' }).unref();
    }
    return { opened: openTarget, isWorkspaceFile: Boolean(wsFile) };
  }
}
