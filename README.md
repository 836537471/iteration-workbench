# 迭代工作台（Iteration Workbench）

一款面向 macOS 与 Windows 的 **AI 辅助研发迭代交付工作台**（macOS 原生菜单栏宽屏双栏 App / Windows 系统托盘独立窗口），原生支持 **Qoder 桌面端**、**Antigravity** 与 **Codex**，打通「需求同步 → 方案澄清 → 开发/OCR审查/部署 → 测试泳道与免弹窗冒烟回填 → 飞书发版文档与监控 → 线上核验」14 步全链路。

> 架构与完整 CLI 手册另见 [WORKBENCH.md](WORKBENCH.md)。

---

## 一、核心能力

1. **macOS 原生菜单栏常驻**：点击顶部菜单栏图标随时查看当前迭代需求进度、阻塞项、代码分支与执行依据；后台通过本机 Unix Socket 执行桥运行，不暴露 HTTP 端口，个人数据仅存在本地 `.local/` 目录。
2. **Qoder 桌面端开箱即用**：
   - 自动探测本机 `Qoder.app` 与 `~/.qoder/projects/*/*.jsonl`，**无需安装或运行 Codex**；
   - 点击「创建会话」自动复制精简提示词并唤起 Qoder（授予 macOS 辅助功能权限后自动 `⌘N` + `⌘V` 预填），你发送首条消息后每 15 秒按唯一 `工作台关联码` 自动绑定会话；
   - 实时监控 Qoder 会话运行/结束/停滞状态，并在发版总览中按 **Credits** 自动汇总 Qoder 用量。
3. **发版总览 & 智能识别本迭代**：
   - 自动扫描本迭代全部未完结需求的 Git 差异与证据，识别 **DMS/SQL 变更、Nacos/环境变量、发版顺序、回滚预案与跨需求 DDL / 索引冲突**；
   - **反合并隔离**：特性分支解冲突时反合并了迭代分支（`iter-*`）或 `prod`，自动按 `--first-parent --no-merges` 仅识别本分支自身提交，**不会把其他同事的 DDL 或环境变量误写入你的清单**；
   - **一键生成 / 原地更新飞书发版文档**：点击「智能识别本迭代」自动通过 `lark-cli` 生成结构化飞书发版文档（并在「上线前 SQL / DMS 工单清单」下直接输出去重后的 **`sql` 代码块** 供直接复制提单）；重复点击时原地更新同一篇文档，链接永久不变；
   - 在发版总览顶部直接展示飞书发版文档卡片，支持一键打开或复制链接。
4. **轻舟 MCP 直连、90h 迭代自动排期、OCR 审查、发布监控 & Worktree 清理**：
   - **轻舟 MCP 全链路自动化（零外部 Chrome）**：本机配置 `~/.config/efficiency-mcp/pat` 后，菜单栏「刷新需求」优先直连轻舟 MCP（1～2 秒完成、零 Allow 弹窗，无 PAT 自动回退 Chrome）；配套 `wb qingzhou-sync / qingzhou-add-task / qingzhou-branch / qingzhou-deploy / qingzhou-deploy-status / qingzhou-refresh` L0 CLI，支持幂等新增后端任务、建需求分支并追加绑定迭代、合并部署测试与自动恢复 `release_test`；
   - **Qoder × OCR 委托审查**：一键确定性锁定待审文件与语言规则，内置 **JPA `@Entity` 脏检查误写主表** CRITICAL 专项必查；
   - **som-radar 发布监控**：按本迭代 Java diff 反向追踪改动接口，单规则跨迭代复用，支持「暂停 / 仅灰度 / 全开」三阶段切换；
   - **顶部测试环境快捷栏**：并排内置 **测试 Token** 与 **轻舟测试泳道**（填迭代号如 `i20261221` 自动覆盖 15 个核心前后端服务，或直接贴完整 `baggage`，经本机 Whistle + Clash 仅对 `*.ali-test / *.ali-dev` 生效，不影响线上与外网）；
   - **坚果截图免弹窗剪贴板直贴**：`wb.mjs copy-image`（支持 `--merge` 多图竖向拼接）将脱敏 PNG 写入系统剪贴板，在内置浏览器直接 `Meta+v` 连续贴图；
   - **一键更新 & 自动排期 & Worktree 安全清理**：顶部一键热更执行桥或按需重编重启，支持 90h 自动排期与安全清理临时分支。

---

## 二、Qoder 同事 3 分钟快速上手

### 前置依赖（macOS）

| 依赖 | 要求 | 检查方式 |
| --- | --- | --- |
| macOS | macOS 14.0+ | `sw_vers` |
| Node.js | **22.13+**（使用内置 `node:sqlite`，推荐 Node 24） | `node -v` |
| Xcode Command Line Tools | 用于编译原生 Swift 菜单栏 App | `xcode-select -p`（未安装则执行 `xcode-select --install`） |
| Qoder 桌面端 | 已安装 `/Applications/Qoder.app` | 打开 Qoder 即可 |
| `lark-cli`（可选） | 如需「智能识别本迭代」自动生成/更新飞书发版文档 | `lark-cli --version` |

### 一键安装 / 升级脚本（推荐，一行命令搞定）

**macOS 终端**：

```bash
curl -fsSL https://raw.githubusercontent.com/836537471/iteration-workbench/main/scripts/install-qoder.sh | zsh
```

**Windows PowerShell（无需管理员权限与编译工具）**：

```powershell
irm "https://raw.githubusercontent.com/836537471/iteration-workbench/main/scripts/install-windows.ps1" | iex
```

> - 日常升级直接点击工作台右上角 **「一键更新」** 即可（也可重复执行同一条安装命令，完整保留 `.local/` 数据和配置）。
> - 如需免交互静默安装（macOS），请将环境变量放在管道右侧 `zsh` 前：
>   ```bash
>   curl -fsSL https://raw.githubusercontent.com/836537471/iteration-workbench/main/scripts/install-qoder.sh | NON_INTERACTIVE=1 OWNER="张三" DEPARTMENT="SOM" WORKSPACE_ROOT="$HOME/workspace" zsh
>   ```

---

### 手动分步安装（如需自定义步骤）

#### 1. 拉取仓库并安装依赖

建议将本仓库克隆到你存放各业务服务代码的同一根目录（例如 `~/workspace`），工作台会自动将该父目录识别为默认代码根目录：

```bash
cd ~/workspace
git clone https://github.com/836537471/iteration-workbench.git iteration-workbench
cd iteration-workbench
npm ci
```

### 2. 运行一键初始化向导（配置姓名、代码目录与默认客户端 Qoder）

```bash
npm run setup
```

交互向导会检测本机环境，并把你的个人配置保存到 **`.local/profile.json`**（已被 `.gitignore` 忽略，绝不会提交到 Git）：

- **你的姓名**：用于飞书需求筛选与排期提示；
- **部门前缀**：默认 `SOM`；
- **代码仓库根目录**：默认自动识别为 `~/workspace`；
- **默认 AI 客户端**：选择 `qoder`（未安装 Codex 时默认自动选中 `qoder`）；
- **飞书发版文档归档目录 token**：可留空（留空时自动创建到你自己的飞书云盘「我的空间」，不会产生权限冲突）；
- **飞书项目用户 ID**：可留空（留空时刷新需求自动按浏览器中的「当前登录用户」识别）。

> 也支持非交互一行命令初始化：
> ```bash
> node scripts/setup.mjs --yes --owner "张三" --department SOM --client qoder --workspace ~/workspace
> ```
> 配置字段参考 [config/profile.example.json](config/profile.example.json)。

### 3. 编译原生菜单栏应用并启动

```bash
# 编译并安装到 ~/Applications/迭代工作台.app
npm run build:menubar

# 启动后台执行桥（也可直接打开 App，点击操作时会自动按需拉起）
npm run start:agent &

# 打开菜单栏工作台
open -a ~/Applications/迭代工作台.app
```

打开后，macOS 顶部菜单栏会出现工作台图标：
- 顶栏客户端切换器确认处于 **Qoder**；
- （可选）若希望在 Qoder 点「创建会话」时自动执行 `⌘N` 新建并 `⌘V` 粘贴提示词，请在 **系统设置 → 隐私与安全性 → 辅助功能** 中勾选 `~/Applications/迭代工作台.app`（不授权也可正常使用：工作台会自动复制到剪贴板并唤起 Qoder，手动粘贴即可）。

---

## 三、日常使用流（Qoder 版）

### 1. 同步飞书需求列表（推荐配置轻舟 MCP PAT，免开 Chrome）
1. **推荐（轻舟 MCP 零弹窗直连）**：在轻舟左下角个人菜单 →「MCP 接入」→「访问令牌」新建个人 PAT，复制后在终端执行：
   ```bash
   mkdir -p ~/.config/efficiency-mcp && chmod 700 ~/.config/efficiency-mcp && pbpaste > ~/.config/efficiency-mcp/pat && chmod 600 ~/.config/efficiency-mcp/pat
   ```
   随后在菜单栏点击 **「刷新需求」** 即可秒级拉取本人当期迭代需求（无需打开 Chrome）；同时支持 `scripts/efficiency-mcp-bridge.mjs` 零明文桥接接入 AI 客户端（Antigravity / Codex / Cursor 等）。
2. **兼容模式（未配 PAT 时自动回退 Chrome）**：在 Google Chrome 开启远程调试，打开飞书项目研发需求列表并筛选好自己的需求，再点击 **「刷新需求」**（首次连接 Chrome 弹窗点击 Allow 即可）；
3. 顶部切换迭代版本即可查看本迭代所有需求。

### 2. 用 Qoder 推进需求（自动绑定会话）
1. 点击未关联需求卡片上的 **「创建会话」**，工作台自动生成带唯一 `工作台关联码` 的精简指令并唤起 `Qoder.app`；
2. 在 Qoder 新会话中粘贴并发送首条消息；
3. 后台每 15 秒只读扫描 `~/.qoder/projects/*/*.jsonl`，匹配到关联码后自动绑定该会话，此后卡片自动展示 **执行中 / 本轮已结束 / Credits 用量**；
4. 需要推进下一步时点击 **「继续」**，自动复制当前步骤的精简恢复指令并切回 Qoder。

### 3. 发版总览与自动生成飞书发版文档
1. 如需自动生成飞书云文档，请先确认已安装并登录用户态 `lark-cli`（`lark-cli auth login`）；
2. 在菜单栏顶部点击 **「发版总览」**，再点击右上角 **「智能识别本迭代」**：
   - 自动扫描本迭代所有需求的本地 Git 仓库/Worktree 分支差异（自动过滤反合并拉入的同事 DDL 与环境变量）；
   - 检出跨需求同表/同索引 DDL 冲突并标红提醒；
   - 自动在飞书云盘生成 **`SOM-<迭代号>-发版总览与上线清单`**（内含可直接复制提 DMS 工单的 `sql` 代码块），并在发版总览顶部展示飞书文档卡片与打开/复制链接按钮；
   - **后续任何时候重复点击「智能识别本迭代」**，都会原地刷新同一篇飞书文档，链接不变、不产生重复文档。

---

## 四、Qoder 支持能力边界说明

| 能力 | Qoder | Antigravity | Codex |
| --- | --- | --- | --- |
| 创建会话自动复制指令 + 唤起应用 | ✅（配辅助功能可自动 `⌘N`+`⌘V`） | ✅ | ✅（`codex://` 深链直填） |
| 按关联码自动绑定会话 | ✅（扫描 `~/.qoder/projects`） | ✅ | ✅ |
| 实时活动监控（执行中 / 已结束） | ✅ | ✅ | ✅ |
| 用量统计（发版总览汇总） | ✅（原生汇总 **Credits**） | ✅（Token / 估算 USD） | ✅（Token / 网关实扣） |
| 点击「继续」直接发消息到客户端 | 复制指令并唤起 Qoder 手动粘贴 | 复制指令并唤起手动粘贴 | ✅（经本地管道直发） |
| 90h 自动排期 / 发版总览 / 飞书发版文档 | ✅ | ✅ | ✅ |

---

## 五、常用命令与测试

```bash
# 运行全部 Node 单元测试
npm test

# 运行 Swift 原生模型与桥接测试
npm run test:menubar

# 重新编译并安装菜单栏应用
npm run build:menubar

# CLI 快速查看需求状态 / 发版汇总 / 测试泳道 / 轻舟 MCP / 剪贴板贴图
npm run wb -- list
npm run wb -- status <需求ID>
npm run wb -- release-summary <迭代号>
npm run wb -- qingzhou-refresh
npm run wb -- qingzhou-sync <需求ID> --apply
npm run wb -- qingzhou-add-task <需求ID> --service <微服务名>
npm run wb -- qingzhou-branch <需求ID> --service <微服务名> --iteration <迭代号>
npm run wb -- qingzhou-deploy <需求ID> --service <微服务名>
npm run wb -- qingzhou-deploy-status <需求ID> --service <微服务名> --lanes
node scripts/qingzhou-lane.mjs set "i20261221"
node scripts/qingzhou-lane.mjs off
npm run wb -- copy-image <脱敏图片路径>
npm run wb -- copy-image --merge <图1> <图2>
```

---

## 六、常见问题排查

1. **Qoder 新发了消息但工作台超过 30 秒还没自动绑定？**
   - 确认粘贴到 Qoder 的首条消息完整保留了 `工作台关联码：<uuid>` 这一行；
   - 确认 `~/.qoder/projects/` 目录存在且有最新 `.jsonl` 文件；
   - 在菜单栏 `•••` → **检查连接** 可查看 Qoder 会话目录检测状态。
2. **点「智能识别本迭代」提示飞书文档同步失败？**
   - 确认本机已安装 `lark-cli` 并以用户身份完成授权（`lark-cli auth status`）；
   - 若 `.local/profile.json` 填了 `feishuArchiveRootToken`，请确保自己对该目录有编辑权限；留空则自动写入飞书「我的空间」。
3. **重新编译 App 后自动 `⌘N`+`⌘V` 不生效？**
   - 本地编译采用 ad-hoc 签名，重编后请在 **系统设置 → 隐私与安全性 → 辅助功能** 中删除旧的「迭代工作台」条目再重新添加即可。
4. **敏感数据安全说明**
   - 所有个人配置（`.local/profile.json`）、本地 SQLite（`.local/workbench.sqlite`）、测试 Token（`.local/test-token.json`）及业务历史归档（`data/`、`docs/`）均在 `.gitignore` 中排除，不会随 Git 提交。
