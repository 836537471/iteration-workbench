# 迭代工作台架构与使用说明

> 项目路径：`<你的workspace>/iteration-workbench`
> 安装应用：`~/Applications/迭代工作台.app`
> 配套 Skill：`iteration-delivery`（按你所用的 AI 客户端配置加载）

---

## 1. 系统定位与整体架构

**迭代工作台**是一套面向研发交付的 **Harness + Agent（工作流控制面 + 垂直执行智能体）** 本地系统。它把“状态记忆、人工确认卡点、多客户端调度、确定性脚本校验”与“大模型推理编码”解耦，避免纯对话式 Agent 容易失忆、跳步、重复造轮子或误操作的问题。

```mermaid
flowchart TB
  User["蔡敏（开发者 / 确认决策者）"]

  subgraph ControlPlane["工作台控制面（iteration-workbench）"]
    MenuBar["macOS 菜单栏应用<br/>迭代工作台.app (Swift/AppKit)"]
    Bridge["本机 Unix 执行桥<br/>menubar-agent.mjs"]
    SQLite[("SQLite 状态库<br/>.local/workbench.sqlite")]
    WBCLI["L0 确定性 CLI<br/>scripts/wb.mjs"]
    Archive[("飞书归档索引<br/>data/document-archive.json")]
  end

  subgraph Clients["多客户端执行 Agent（按需切换，需求各自归属）"]
    Codex["Codex<br/>codex:// 深链 + app-tools 直发"]
    AGY["Antigravity<br/>自动 ⌘N/⌘V 预填 + 磁盘自动绑定"]
    Qoder["Qoder 桌面端<br/>自动 ⌘N/⌘V 预填 + JSONL 绑定"]
  end

  subgraph Knowledge["唯一规则源（SOP 知识库）"]
    Skill["iteration-delivery/SKILL.md"]
    Refs["references/01~16.md<br/>按当前步骤按需加载"]
  end

  User --> MenuBar
  MenuBar <-->|"Unix Socket IPC"| Bridge
  MenuBar -.只读.-> SQLite
  Bridge <--> SQLite
  Bridge --> Clients
  Clients <--> WBCLI
  WBCLI <--> SQLite
  WBCLI <--> Archive
  Clients -.按当前步骤读取.-> Skill
  Skill --> Refs
```

### 三层职责分工
1. **工作台控制面（本仓库）**：维护 12 步持久化进度、阻塞分类（等你确认 / 等前端 / 等 Token / 等 QA / 其他阻塞）、多客户端状态监控、分支预检、Token/Credits 统计以及「创建会话 / 继续」入口。
2. **执行 Agent（Codex / Antigravity / Qoder 原会话）**：一个需求对应一个长期原会话，在上下文内承接讨论、代码实现、浏览器验证与交付。
3. **SOP 知识库（`iteration-delivery` Skill）**：唯一的流程规则源，12 个阶段分别拆分在 `references/*.md` 中，按当前焦点步骤按需加载。

---

## 2. 多客户端接入（Codex / Antigravity / Qoder）

菜单栏顶部与 `•••` 菜单（以及旧网页版顶栏）支持随时切换默认接入客户端，采用 **「全局默认 + 需求各自记住客户端」** 策略：
- **全局默认**（存入 SQLite `settings.activeClient`）：决定新建会话默认打开哪个客户端，以及“检查连接”的目标；
- **需求级归属**（存入需求 `threadClient`）：每条已关联需求独立记住所属客户端（历史旧需求自动兼容归属 `codex`），切换全局客户端不会影响旧需求的打开、继续或监控；卡片与详情页会显示 `Codex` / `AGY` / `Qoder` 来源徽章。

### 三端能力矩阵

| 能力 | Codex | Antigravity | Qoder 桌面端（`Qoder.app`） |
|---|---|---|---|
| **打开原会话** | `codex://threads/<id>` 直达 | 激活 `Antigravity.app` 并提示会话名 | 激活 `Qoder.app` 并提示会话名 |
| **创建会话** | `codex://threads/new` 预填草稿 | 自动收起浮窗、激活窗口，授权辅助功能后自动 `⌘N` 新建 + `⌘V` 预填（绝不自动回车） | 自动收起浮窗、激活窗口，授权辅助功能后自动 `⌘N` 新建 + `⌘V` 预填（绝不自动回车） |
| **自动绑定会话** | 每 15 秒只读 `~/.codex/state_5.sqlite` 按关联码绑定并尝试重命名 | 每 15 秒只读 `conversation_summaries.db` + `brain/*/transcript.jsonl` 按关联码自动绑定 | 每 15 秒只读 `~/.qoder/projects/*/*.jsonl` 按关联码自动绑定 |
| **点击「继续」** | 校验空闲后通过 `codex-app-tools` 直发原会话（防重回执） | 校验未运行后复制极简继续指令并唤起客户端手动发送 | 校验未运行后复制极简继续指令并唤起客户端手动发送 |
| **实时活动监控** | 只读 `thread_history_1.sqlite` + `state_5.sqlite` | 只读 `conversation_summaries.db` + `transcript.jsonl` mtime | 只读 `~/.qoder/projects/*/*.jsonl` 尾部事件与 mtime |
| **用量统计** | 本机 JSONL + 网关自动同步（Token / 速度 / 估值） | 本机 `transcript.jsonl` 增量累计 Token | 本机 `.jsonl` 累计 Credits / Token |
| **运行时依赖** | 优先 Codex 自带 Node | 独立系统 Node 22.13+（不依赖 Codex） | 独立系统 Node 22.13+（不依赖 Codex） |

> **关于 macOS 辅助功能权限**：在 Antigravity / Qoder 下如需点「创建会话」自动执行 `⌘N` + `⌘V`，需在 **系统设置 → 隐私与安全性 → 辅助功能** 中勾选「迭代工作台」（在工作台 `•••` 菜单可查看是否显示 **已生效**）。由于应用使用本地 ad-hoc 签名，**每次重新运行 `scripts/build-menubar.sh` 后**，若发现状态变为“未生效”，在辅助功能列表中点 `-` 移除旧条目并重新 `+` 添加 `~/Applications/迭代工作台.app` 即可。

---

## 3. 极简动态提示词设计（薄指令 + 按步渐进加载）

早期版本每次点「创建会话」或「继续」都会在提示词里全量拼接 12 步细则（约 1,800～2,100 字），带来三个问题：输入 Token 浪费、长文导致模型注意力稀释、规则在 JS / Swift / Skill 多处重复维护。

重构后改为 **薄指令架构（约 250～350 字，缩减 85%+）**：
- **唯一真相源**：所有长期不变的细则只保存在 `iteration-delivery/SKILL.md` 及 `references/*.md` 中；
- **动态上下文注入**：工作台仅在提示词中放入：
  1. 需求身份（名称 / ID / 迭代 / 合并任务成员）与原会话约束 / 唯一关联码；
  2. 当前焦点步骤、阻塞状态与下一步；
  3. **精确到单步的 `reference` 路径**（例如卡在第 9 步时仅指向 `references/08-curl.md`，不再塞入第 3 步讲解或第 11 步坚果规则）；
  4. 该步骤的 **执行层级建议（L0 / L1 / L2）与客观验收门禁**；
  5. `scripts/wb.mjs` 工具入口与防误确认安全护栏（“此次点击继续不代表用户确认任何未确认细节”）。

---

## 4. 12 步交付流程与 L0 / L1 / L2 分层执行策略

为了在 **严格保证准确性** 的前提下降低成本与耗时，工作台将 12 个步骤按确定性划分为 3 个执行层级，并在菜单栏详情页、网页端和继续指令中显式标注：

- **L0 确定性脚本（0 模型）**：通过代码 / CLI / 连接器直接执行，天然无幻觉、带 Schema 与断言校验。
- **L1 轻量模型 + 硬核验**：固定操作路径的步骤可交由轻量高速模型（如 Flash 档 / `browser` 子代理）按单步 reference 执行，但**必须凭客观证据过关**；连续 2 次无进展或遇异常立刻停止并升级交回主模型。
- **L2 高阶强模型（严禁降级）**：涉及业务语义澄清、复杂代码/SQL 实现、审查意见甄别与疑难排查，必须由主会话强模型亲自把关。

| 序号 | 步骤键 | 名称 | 分层 | 对应 Reference | 客观验收门禁（Hard Gate） |
|---:|---|---|---|---|---|
| 01 | `sync` | 同步需求 | **L0 脚本** | `references/01-sync.md` | 核实需求 ID、规划迭代、来源链接与原会话绑定 |
| 02 | `confirm` | 澄清需求与方案 | **L2 强模型** | `references/02-confirm.md` | 逐项白话举例并获用户明确确认结论 |
| 03 | `documents` | 文档与逐步讲解确认 | **L2 强模型** | `references/03-documents.md` | 飞书文档可打开、全部讲解获确认且奥卡姆精简后读回一致 |
| 04 | `designFormat` | Qoder 规范化设计文档 | **L1 轻量** | `references/03a-qoder-design.md` | Qoder 返回生成并写入成功回执及原飞书文档链接 |
| 05 | `branch` | 准备分支 | **L0 脚本** | `references/04-branch.md` | 通过 `wb preflight` 确认仓库目录、需求分支、基线与工作区状态 |
| 06 | `implement` | 实现与本地测试 | **L2 强模型** | `references/05-implement.md` | 代码差异、本地编译/单测通过及必要测试 SQL 执行依据 |
| 07 | `review` | Qoder 审查一次 | **L2 强模型** | `references/06-review.md` | 唯一一轮 Qoder 审查反馈及逐项采纳/忽略依据 |
| 08 | `deploy` | 测试环境部署 | **L1 轻量** | `references/07-deploy.md` | 合并记录、测试环境实际部署版本号及健康状态核验 |
| 09 | `curl` | curl 接口验证 | **L0 脚本** | `references/08-curl.md` | 使用 `wb verify-curl` 完成脱敏请求/响应与断言留档（Token 不落盘） |
| 10 | `ready` | 前端与用例就绪 | **L1 轻量** | `references/09-ready.md` | 实读同需求同迭代前端节点已完成 + 本人已发布研发冒烟用例清单 |
| 11 | `cases` | PC 用例与截图 | **L1 轻量** | `references/10-cases.md` | 本人研发冒烟用例全部执行、截图内嵌正文且刷新重开可见 |
| 12 | `qa` | 测试收尾 | **L0 脚本** | `references/11-qa.md` | 飞书同需求同迭代“QA测试”节点明确显示“已完成”及核对时间 |

---

## 5. L0 确定性 CLI 工具手册（`scripts/wb.mjs`）

所有高频、机械化的工作台查询与校验操作均已下沉为 0-LLM 命令行工具，输出标准 JSON，供任何客户端的 Agent 或人工直接调用：

```bash
# 查看帮助
node scripts/wb.mjs help

# 1. 查看某需求完整状态、当前焦点步骤、推荐模型层级(L0/L1/L2)与验收门禁
node scripts/wb.mjs status 7171152641

# 2. 列出指定迭代的待推进需求
node scripts/wb.mjs list --version 20261209 --pending

# 3. 带 Schema 校验更新步骤状态（done/exempt 必须提供 --evidence，否则拒绝写入）
node scripts/wb.mjs step 7171152641 curl --status done --evidence "wb verify-curl 返回 HTTP 200 且 code=0"

# 4. 本地仓库目录、当前分支与未提交改动预检
node scripts/wb.mjs preflight 7171152641

# 5. 查询飞书文档归档目录与已有文档 token（零幻觉查重）
node scripts/wb.mjs archive-lookup 20261209 7171152641

# 6. 幂等登记新建/核对后的飞书目录与文档 token
node scripts/wb.mjs archive-record 20261209 7171152641 \
  --title "统配售后：近一年补货关系逻辑调整" \
  --folder-token "<folderToken>" \
  --doc-title "统配售后：近一年补货关系逻辑调整-后端设计" \
  --doc-token "<docToken>" --revision 1

# 7. 轻舟 MCP 直连（免外部 Chrome 刷新需求、建分支、部署与状态查询）
node scripts/wb.mjs qingzhou-refresh [--versions 20261225,20261228]
node scripts/wb.mjs qingzhou-sync 7195094458 --apply
node scripts/wb.mjs qingzhou-add-task 7195094458 --service som-mall --namespace som
node scripts/wb.mjs qingzhou-branch 7195094458 --service som-mall --iteration 20261228
node scripts/wb.mjs qingzhou-deploy 7195094458 --service som-mall --message "feat: xxx"
node scripts/wb.mjs qingzhou-deploy-status 7195094458 --service som-mall --lanes

# 8. 执行 HTTP 接口校验与 JSON 路径断言（自动将 Authorization / Token / Cookie 脱敏为 <REDACTED>）
node scripts/wb.mjs verify-curl \
  --url "https://api-test.example.com/v1/demo" \
  --method POST \
  --token "$TEST_TOKEN" \
  --header "baggage: erp-distribute-som.som=i20261209" \
  --body '{"storeId":1001}' \
  --expect-status 200 \
  --expect-json "code=0" \
  --expect-json "success=true"
```

---

## 6. 核心目录与模块索引

```text
iteration-workbench/
├── WORKBENCH.md                 # 本文档：完整架构、分层策略与使用说明
├── README.md                    # 精简入口与历史演进记录
├── menubar-agent.mjs            # 本地 Unix IPC 执行桥主进程（无 HTTP 端口）
├── server.mjs                   # 历史网页版服务（127.0.0.1:4318，按需启动）
├── lib/
│   ├── workflow.mjs             # 12 步定义、L0/L1/L2 分层元数据、状态派生与阻塞分类
│   ├── store.mjs                # SQLite 持久化（需求、事件、延续回执、草稿、设置）
│   ├── client-providers.mjs     # Codex / Antigravity / Qoder 注册表与本地探测
│   ├── client-activity.mjs      # 多客户端只读活动监控聚合器
│   ├── conversation-drafts.mjs  # 极简建会话草稿与三端关联码自动绑定
│   ├── continuation.mjs         # 极简继续指令生成与三端路由分发
│   ├── wb-cli.mjs               # L0 确定性 CLI 核心逻辑
│   ├── repo-preflight.mjs       # 本地仓库目录与 Git 分支预检
│   ├── token-usage.mjs          # Codex / Antigravity / Qoder 用量与费用聚合
│   ├── menubar-bridge.mjs       # 本地 Unix Socket IPC 协议分发
│   └── requirement-refresh.mjs  # Chrome 飞书列表读取与 QA 节点收尾核验
├── scripts/
│   ├── wb.mjs                   # L0 确定性 CLI 入口（npm run wb）
│   ├── build-menubar.sh         # 编译、签名并安装 macOS 菜单栏应用
│   ├── test-menubar.sh          # 运行 Swift 原生模型与可选实库 IPC 测试
│   └── start-menubar-agent.sh   # 启动本机执行桥（自动回退系统 Node）
├── native/MenuBar/
│   ├── Model.swift              # 原生数据模型、多客户端归属、状态派生与只读 SQLite
│   ├── App.swift                # 菜单栏浮窗 UI、客户端切换、自动 ⌘N/⌘V 预填与详情视图
│   ├── BridgeClient.swift       # Swift Unix Socket IPC 客户端
│   ├── Appearance.swift         # 玻璃拟态视觉样式与组件
│   └── Tests.swift              # 原生模型与实库只读验证用例
├── data/
│   ├── requirements.json        # 初始快照种子
│   └── document-archive.json    # 飞书文档归档目录与文档 token 账本
└── test/                        # Node 全量单元测试
```

---

## 7. 构建、测试与日常维护

```bash
# 运行全部 Node 单元测试
npm test

# 运行 Swift 原生模型测试
zsh scripts/test-menubar.sh

# 联调实库与运行中的执行桥（只读，不改业务数据）
zsh scripts/test-menubar.sh .local/menu-bar/bridge.json .local/workbench.sqlite

# 编译、签名并安装 macOS 菜单栏应用到 ~/Applications/迭代工作台.app
zsh scripts/build-menubar.sh

# 手动启动/恢复执行桥（菜单栏打开时通常会自动拉起）
zsh scripts/start-menubar-agent.sh
```

### 常见排查
- **Antigravity / Qoder 点击「创建会话」未自动 `⌘N` + `⌘V`**：
  1. 点菜单栏 `•••` 确认显示 **「自动新建会话并预填（已生效）」**；若为“未生效”，打开系统设置 → 隐私与安全性 → 辅助功能，将列表里的「迭代工作台」先 `-` 移除再 `+` 重新添加。
  2. 查看轻量诊断日志 `.local/menu-bar/auto-compose.log`（不含任何提示词正文），确认执行停在哪一步。
- **Codex 模式下点击「继续」提示来源校验或未就绪**：
  - 点击菜单栏 `••• → 恢复执行连接…`，按提示回到 Codex 原会话内托管运行 `scripts/start-menubar-agent.sh`；切换到 Antigravity / Qoder 时无需依赖 Codex 托管。
- **需求刷新未同步最新迭代**：
  - 确认 Chrome 已开启远程调试并停留在已筛选好的飞书需求列表页，再点底部的「刷新需求」（首次连接需在 Chrome 弹窗点 Allow）。
