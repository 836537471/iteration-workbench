#!/bin/zsh
set -euo pipefail

# 迭代工作台（Iteration Workbench）— Qoder 同事一键拉取 / 初始化 / 编译启动脚本
# 用法 1（远程一行直跑，支持重复运行一键升级）：
#   curl -fsSL https://raw.githubusercontent.com/836537471/iteration-workbench/main/scripts/install-qoder.sh | zsh
# 用法 2（传入个人参数免交互，注意环境变量必须放在管道右侧 zsh 前）：
#   curl -fsSL https://raw.githubusercontent.com/836537471/iteration-workbench/main/scripts/install-qoder.sh | NON_INTERACTIVE=1 OWNER="张三" DEPARTMENT="SOM" WORKSPACE_ROOT="$HOME/workspace" zsh

REPO_URL="${WORKBENCH_REPO_URL:-https://github.com/836537471/iteration-workbench.git}"
BRANCH="${WORKBENCH_BRANCH:-main}"
WORKSPACE_ROOT="${WORKSPACE_ROOT:-$HOME/workspace}"
TARGET_DIR="${WORKBENCH_DIR:-$WORKSPACE_ROOT/iteration-workbench}"
INSTALL_APP="${WORKBENCH_APP_PATH:-$HOME/Applications/迭代工作台.app}"
OWNER="${OWNER:-}"
DEPARTMENT="${DEPARTMENT:-SOM}"
FEISHU_FOLDER="${FEISHU_FOLDER:-}"
SKIP_LAUNCH="${SKIP_LAUNCH:-0}"
SKIP_LARK_CLI="${SKIP_LARK_CLI:-0}"
SKIP_OCR="${SKIP_OCR:-0}"
NON_INTERACTIVE="${NON_INTERACTIVE:-0}"

print_step() { print -P "\n%F{cyan}==> $1%f"; }
print_ok()   { print -P "%F{green}✓ $1%f"; }
print_warn() { print -P "%F{yellow}! $1%f"; }
print_err()  { print -P "%F{red}✗ $1%f" >&2; }

# 兼容通过 curl | zsh 执行时 PATH 缺少 Homebrew / nvm 路径的情况
export PATH="$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

print -P "%F{magenta}============================================================%f"
print -P "%F{magenta}  迭代工作台（Iteration Workbench）· Qoder 一键上手脚本%f"
print -P "%F{magenta}============================================================%f"

# 1. 环境前置检查
print_step "1/7 检查本机运行环境"

if [[ "$(uname -s)" != "Darwin" ]]; then
  print_err "当前脚本仅支持 macOS（原生菜单栏应用需要 macOS 14.0+）。"
  exit 1
fi

mac_major="$(sw_vers -productVersion | cut -d. -f1)"
if (( mac_major < 14 )); then
  print_err "当前 macOS 版本 $(sw_vers -productVersion) 低于 14.0，无法编译原生菜单栏应用。"
  exit 1
fi
print_ok "macOS $(sw_vers -productVersion)"

if ! command -v git >/dev/null 2>&1; then
  print_err "未找到 git，请先执行：xcode-select --install"
  exit 1
fi

if ! xcrun swiftc --version >/dev/null 2>&1; then
  print_err "未检测到 Xcode Command Line Tools（swiftc），请先执行：xcode-select --install"
  exit 1
fi
print_ok "Swift 编译器就绪"

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  print_err "未检测到 Node.js，请先安装 Node 22.13+（推荐：brew install node）。"
  exit 1
fi
node_ver="$("$NODE_BIN" -p 'process.versions.node')"
node_major="${node_ver%%.*}"
node_rest="${node_ver#*.}"
node_minor="${node_rest%%.*}"
if (( node_major < 22 || (node_major == 22 && node_minor < 13) )); then
  print_err "当前 Node.js 版本为 v$node_ver，需要 >= 22.13（内置 node:sqlite）。请升级：brew install node"
  exit 1
fi
print_ok "Node.js v$node_ver ($NODE_BIN)"

if [[ -d "/Applications/Qoder.app" || -d "$HOME/Applications/Qoder.app" ]]; then
  print_ok "已检测到 Qoder.app"
else
  print_warn "未在 /Applications 检测到 Qoder.app，安装完 Qoder 后即可直接配合工作台使用。"
fi

if command -v lark-cli >/dev/null 2>&1; then
  print_ok "已检测到 lark-cli（支持飞书文档与发版文档读写）"
else
  print_warn "未检测到 lark-cli，后续步骤将自动尝试安装 @larksuite/cli 与 lark-doc / lark-shared 技能"
fi

if command -v ocr >/dev/null 2>&1; then
  print_ok "已检测到 ocr（支持第 7 步 Qoder × OCR 委托代码审查）"
else
  print_warn "未检测到 ocr，后续步骤将自动尝试安装 @alibaba-group/open-code-review 与 Qoder 委托审查技能"
fi

# 2. 确认代码目录与个人配置（支持 curl | zsh 从 /dev/tty 交互）
print_step "2/7 确认本地目录与个人配置"

git_user_name="$(git config --global user.name 2>/dev/null || true)"
default_owner="${OWNER:-${git_user_name:-}}"

if [[ "$NON_INTERACTIVE" != "1" && -r /dev/tty && -w /dev/tty ]]; then
  if [[ -z "$OWNER" ]]; then
    printf "你的姓名（用于飞书需求筛选与排期提示）[%s]: " "${default_owner:-本人}" > /dev/tty
    IFS= read -r input_owner < /dev/tty || true
    OWNER="${input_owner:-${default_owner:-本人}}"
  fi
  printf "本地业务代码根目录（各微服务仓库所在目录）[%s]: " "$WORKSPACE_ROOT" > /dev/tty
  IFS= read -r input_ws < /dev/tty || true
  if [[ -n "$input_ws" ]]; then
    WORKSPACE_ROOT="${input_ws/#\~/$HOME}"
    TARGET_DIR="$WORKSPACE_ROOT/iteration-workbench"
  fi
  printf "所属部门迭代前缀（默认 SOM）[%s]: " "$DEPARTMENT" > /dev/tty
  IFS= read -r input_dept < /dev/tty || true
  DEPARTMENT="${input_dept:-$DEPARTMENT}"
  if [[ -z "$FEISHU_FOLDER" ]]; then
    printf "飞书发版文档归档目录 token（直接回车则写入你的飞书「我的空间」）: " > /dev/tty
    IFS= read -r input_folder < /dev/tty || true
    FEISHU_FOLDER="${input_folder:-}"
  fi
else
  OWNER="${OWNER:-${default_owner:-本人}}"
fi

print_ok "配置确认：姓名=$OWNER | 部门=$DEPARTMENT | 客户端=qoder | 目录=$TARGET_DIR"

# 3. 克隆或更新仓库
print_step "3/7 拉取 / 更新迭代工作台代码"
mkdir -p "$WORKSPACE_ROOT"

if [[ -d "$TARGET_DIR/.git" ]]; then
  print_ok "检测到已有仓库，尝试 fast-forward 更新：$TARGET_DIR"
  git -C "$TARGET_DIR" fetch origin "$BRANCH"
  if [[ -n "$(git -C "$TARGET_DIR" status --porcelain)" ]]; then
    print_warn "检测到本地有未提交修改，跳过自动 git pull，沿用当前工作区代码继续构建。"
  else
    git -C "$TARGET_DIR" pull --ff-only origin "$BRANCH"
  fi
elif [[ -e "$TARGET_DIR" ]]; then
  print_err "目录已存在但不是 Git 仓库：$TARGET_DIR，请移走或通过 WORKBENCH_DIR 指定其他路径后重试。"
  exit 1
else
  git clone --branch "$BRANCH" "$REPO_URL" "$TARGET_DIR"
fi
print_ok "代码已就绪：$TARGET_DIR"

# 4. 安装依赖并写入本机个人配置
print_step "4/7 安装依赖并初始化 Qoder 配置"
cd "$TARGET_DIR"
if [[ -f "package-lock.json" ]]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

setup_args=(
  scripts/setup.mjs
  --yes
  --owner "$OWNER"
  --department "$DEPARTMENT"
  --client qoder
  --workspace "$WORKSPACE_ROOT"
)
if [[ -n "$FEISHU_FOLDER" ]]; then
  setup_args+=(--feishu-folder "$FEISHU_FOLDER")
fi
"$NODE_BIN" "${setup_args[@]}"

# 5. 安装飞书官方 CLI、OCR 审查 CLI 与 Qoder 配套技能
print_step "5/7 检查并安装 lark-cli、ocr 与 Qoder 配套技能"
if [[ "$SKIP_LARK_CLI" == "1" ]]; then
  print_warn "已设置 SKIP_LARK_CLI=1，跳过飞书 CLI 与技能安装。"
else
  if ! command -v lark-cli >/dev/null 2>&1; then
    print_ok "正在安装 @larksuite/cli..."
    if npm install -g @larksuite/cli --no-audit --no-fund; then
      print_ok "已安装 lark-cli"
    else
      print_warn "自动安装 @larksuite/cli 未成功（可能是全局 npm 权限或网络原因），稍后可手动执行：npm install -g @larksuite/cli"
    fi
  else
    print_ok "lark-cli 已安装，跳过"
  fi

  mkdir -p "$HOME/.qoder/skills"
  if [[ ! -d "$HOME/.agents/skills/lark-doc" || ! -d "$HOME/.agents/skills/lark-shared" ]]; then
    print_ok "正在安装飞书官方 Agent 技能（lark-doc / lark-shared）..."
    if npx --yes skills add larksuite/cli -y -g; then
      print_ok "飞书官方 Agent 技能已拉取"
    else
      print_warn "自动拉取飞书技能未成功，稍后可手动执行：npx skills add larksuite/cli -y -g"
    fi
  fi

  for lark_skill in lark-doc lark-shared; do
    if [[ -d "$HOME/.agents/skills/$lark_skill" ]]; then
      if [[ ! -e "$HOME/.qoder/skills/$lark_skill" ]]; then
        ln -sfn "$HOME/.agents/skills/$lark_skill" "$HOME/.qoder/skills/$lark_skill"
      fi
      print_ok "Qoder 飞书技能已就绪：~/.qoder/skills/$lark_skill"
    fi
  done
fi

if [[ "$SKIP_OCR" == "1" ]]; then
  print_warn "已设置 SKIP_OCR=1，跳过 open-code-review (ocr) 与委托审查技能安装。"
else
  if ! command -v ocr >/dev/null 2>&1; then
    print_ok "正在安装 @alibaba-group/open-code-review (ocr)..."
    if npm install -g @alibaba-group/open-code-review --no-audit --no-fund; then
      print_ok "已安装 ocr CLI"
    else
      print_warn "自动安装 @alibaba-group/open-code-review 未成功，稍后可手动执行：npm install -g @alibaba-group/open-code-review"
    fi
  else
    print_ok "ocr CLI 已安装，跳过"
  fi

  mkdir -p "$HOME/.qoder/skills/open-code-review-delegate"
  if [[ ! -f "$HOME/.qoder/skills/open-code-review-delegate/SKILL.md" ]]; then
    print_ok "正在同步 Qoder 委托审查技能（open-code-review-delegate）..."
    if [[ -f "$WORKSPACE_ROOT/open-code-review/skills/open-code-review-delegate/SKILL.md" ]]; then
      cp "$WORKSPACE_ROOT/open-code-review/skills/open-code-review-delegate/SKILL.md" "$HOME/.qoder/skills/open-code-review-delegate/SKILL.md"
      print_ok "已从本地仓库同步：~/.qoder/skills/open-code-review-delegate"
    elif curl -fsSL "https://raw.githubusercontent.com/alibaba/open-code-review/main/skills/open-code-review-delegate/SKILL.md" -o "$HOME/.qoder/skills/open-code-review-delegate/SKILL.md"; then
      print_ok "已下载 Qoder 委托审查技能：~/.qoder/skills/open-code-review-delegate"
    else
      print_warn "拉取 open-code-review-delegate 技能失败，稍后可手动执行：npx skills add alibaba/open-code-review"
    fi
  else
    print_ok "Qoder 委托审查技能已就绪：~/.qoder/skills/open-code-review-delegate"
  fi
fi

# 6. 编译安装原生菜单栏应用
print_step "6/7 编译安装 macOS 原生菜单栏应用"
zsh scripts/build-menubar.sh "$INSTALL_APP"

# 7. 重启并拉起后台执行桥与菜单栏应用
print_step "7/7 启动后台执行桥与迭代工作台"
if [[ "$SKIP_LAUNCH" == "1" ]]; then
  print_warn "已设置 SKIP_LAUNCH=1，跳过拉起进程。"
else
  pkill -f "$TARGET_DIR/menubar-agent.mjs" 2>/dev/null || true
  pkill -f "menubar-agent.mjs" 2>/dev/null || true
  pkill -f "迭代工作台.app/Contents/MacOS/IterationWorkbench" 2>/dev/null || true
  sleep 0.5
  mkdir -p "$TARGET_DIR/.local/menu-bar"
  nohup zsh "$TARGET_DIR/scripts/start-menubar-agent.sh" >"$TARGET_DIR/.local/menu-bar/agent.log" 2>&1 </dev/null &
  sleep 1
  open -a "$INSTALL_APP"
  print_ok "已启动：$INSTALL_APP"
fi

lark_auth_hint="执行一次登录授权：lark-cli auth login --recommend"
if command -v lark-cli >/dev/null 2>&1 && lark-cli auth status 2>/dev/null | grep -q '"tokenStatus": "valid"'; then
  lark_auth_hint="当前已完成飞书用户态登录（可用）"
fi

print -P "\n%F{green}============================================================%f"
print -P "%F{green}  安装完成！请查看 macOS 顶部菜单栏中的「迭代工作台」图标%f"
print -P "%F{green}============================================================%f"
cat <<EOF

后续两项小配置（按需开启）：
  1) 自动在 Qoder ⌘N 新建会话并 ⌘V 预填指令：
     系统设置 -> 隐私与安全性 -> 辅助功能 -> 点击「+」添加：
       $INSTALL_APP
     （如之前已添加过旧版本，先点「-」移除再重新添加，然后重启工作台即可生效）

  2) 飞书文档读写与「发版总览」一键生成 / 原地更新飞书发版文档：
     $lark_auth_hint

常用更新方式：后续随时重新执行同一条 curl 命令即可一键拉取最新版并重编。
EOF
