#!/bin/zsh
set -euo pipefail

# 迭代工作台一键自更新后台脚本（由 menubar-bridge / wb self-update 脱离父进程拉起）
# 用法：zsh scripts/self-update.sh [--force] [--branch main] [--app "$HOME/Applications/迭代工作台.app"]

cd "${0:A:h:h}"
PROJECT_DIR="$PWD"
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

BRANCH="${WORKBENCH_BRANCH:-main}"
INSTALL_APP="${WORKBENCH_APP_PATH:-$HOME/Applications/迭代工作台.app}"
FORCE_REBUILD=0

while (( $# > 0 )); do
  case "$1" in
    --force) FORCE_REBUILD=1; shift ;;
    --branch) BRANCH="${2:-main}"; shift 2 ;;
    --app) INSTALL_APP="${2:-$INSTALL_APP}"; shift 2 ;;
    *) shift ;;
  esac
done

STATUS_DIR="$PROJECT_DIR/.local/menu-bar"
STATUS_FILE="$STATUS_DIR/update-status.json"
LOG_FILE="$STATUS_DIR/self-update.log"
mkdir -p "$STATUS_DIR"

STARTED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
FROM_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo '')"
TO_COMMIT="$FROM_COMMIT"
REBUILT_APP=0
RESTARTED_AGENT=0
UPDATED_DEPS=0

write_status() {
  local st="$1"
  local step="$2"
  local msg="$3"
  local finished="${4:-}"
  python3 - "$STATUS_FILE" "$st" "$step" "$msg" "$FROM_COMMIT" "$TO_COMMIT" "$$" "$STARTED_AT" "$finished" "$REBUILT_APP" "$RESTARTED_AGENT" "$UPDATED_DEPS" "$LOG_FILE" <<'PY'
import json, os, sys
path, st, step, msg, fc, tc, pid, started, finished, rebuilt, restarted, deps, log_path = sys.argv[1:]
payload = {
    "status": st,
    "step": step,
    "message": msg,
    "fromCommit": fc or None,
    "toCommit": tc or None,
    "pid": int(pid),
    "startedAt": started,
    "finishedAt": finished or None,
    "rebuiltApp": rebuilt == "1",
    "restartedAgent": restarted == "1",
    "updatedDeps": deps == "1",
    "logPath": log_path,
}
tmp = f"{path}.tmp.{os.getpid()}"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(payload, f, ensure_ascii=False, indent=2)
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
}

on_error() {
  local code=$?
  local ended="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  local last_line=""
  if [[ -f "$LOG_FILE" ]]; then
    last_line="$(tail -n 3 "$LOG_FILE" | tr '\n' ' ' | sed 's/[[:space:]]\+/ /g' | cut -c1-180)"
  fi
  write_status "failed" "error" "更新失败（退出码 $code）：${last_line:-请查看 self-update.log}" "$ended" || true
  exit "$code"
}
trap on_error ERR

exec >>"$LOG_FILE" 2>&1
print "\n================ [$(date '+%Y-%m-%d %H:%M:%S')] 开始一键更新工作台 ================"

write_status "running" "fetch" "正在从远端拉取最新提交信息…"

if [[ -n "$(git status --porcelain)" ]]; then
  print "检测到本地工作区有未提交修改，终止自动更新以防覆盖。"
  write_status "failed" "dirty" "检测到工作台仓库有未提交的本地修改，已取消自动更新（请先提交或暂存后再试）。" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  exit 0
fi

git fetch origin "$BRANCH"
OLD_FULL="$(git rev-parse HEAD)"
FROM_COMMIT="$(git rev-parse --short HEAD)"
REMOTE_FULL="$(git rev-parse "origin/$BRANCH")"
TO_COMMIT="$(git rev-parse --short "origin/$BRANCH")"
BEHIND="$(git rev-list --count "HEAD..origin/$BRANCH")"

if [[ "$BEHIND" == "0" && "$FORCE_REBUILD" != "1" && -d "$INSTALL_APP" ]]; then
  print "当前已是最新版本 ($FROM_COMMIT)，无需更新。"
  write_status "up_to_date" "done" "当前已是最新版本（$FROM_COMMIT），无需更新。" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  exit 0
fi

CHANGED_FILES=""
if [[ "$BEHIND" != "0" ]]; then
  write_status "running" "pull" "正在快进合并 $BEHIND 个新提交（$FROM_COMMIT → $TO_COMMIT）…"
  CHANGED_FILES="$(git diff --name-only "$OLD_FULL..$REMOTE_FULL" || true)"
  git pull --ff-only origin "$BRANCH"
  TO_COMMIT="$(git rev-parse --short HEAD)"
fi

# 检查是否需要更新 npm 依赖（兼容独立仓与 xlb-ai-kit/workbench 单仓前缀）
if print -- "$CHANGED_FILES" | grep -Eq '^(workbench/)?(package\.json|package-lock\.json)$'; then
  write_status "running" "deps" "检测到依赖变更，正在同步 npm 依赖…"
  if [[ -f "package-lock.json" ]]; then
    npm ci --no-audit --no-fund || npm install --no-audit --no-fund
  else
    npm install --no-audit --no-fund
  fi
  UPDATED_DEPS=1
fi

# 顺手检查并静默补齐 ocr CLI 与 Qoder 委托审查技能（不阻塞主更新）
if ! command -v ocr >/dev/null 2>&1; then
  print "未检测到 ocr CLI，尝试静默安装 @alibaba-group/open-code-review..."
  npm install -g @alibaba-group/open-code-review --no-audit --no-fund || print "ocr 自动安装跳过（可稍后手动安装）"
fi
if [[ ! -f "$HOME/.qoder/skills/open-code-review-delegate/SKILL.md" ]]; then
  mkdir -p "$HOME/.qoder/skills/open-code-review-delegate"
  if [[ -f "$PROJECT_DIR/../open-code-review/skills/open-code-review-delegate/SKILL.md" ]]; then
    cp "$PROJECT_DIR/../open-code-review/skills/open-code-review-delegate/SKILL.md" "$HOME/.qoder/skills/open-code-review-delegate/SKILL.md" || true
  else
    curl -fsSL --max-time 10 "https://raw.githubusercontent.com/alibaba/open-code-review/main/skills/open-code-review-delegate/SKILL.md" -o "$HOME/.qoder/skills/open-code-review-delegate/SKILL.md" || true
  fi
fi

# 智能判断是否需要重编原生 Swift 菜单栏 App
NEED_REBUILD=0
if [[ "$FORCE_REBUILD" == "1" || ! -d "$INSTALL_APP" ]]; then
  NEED_REBUILD=1
elif print -- "$CHANGED_FILES" | grep -Eq '^(workbench/)?(native/MenuBar/|lib/workflow\.mjs$|scripts/build-menubar\.sh$)'; then
  NEED_REBUILD=1
fi

if [[ "$NEED_REBUILD" == "1" ]]; then
  write_status "running" "build" "检测到界面/流程变更，正在编译并安装新版菜单栏应用…"
  zsh "$PROJECT_DIR/scripts/build-menubar.sh" "$INSTALL_APP"
  REBUILT_APP=1
fi

write_status "running" "restart" "正在平滑重启后台执行桥与工作台…"
pkill -f "$PROJECT_DIR/menubar-agent.mjs" 2>/dev/null || true
pkill -f "menubar-agent.mjs" 2>/dev/null || true
sleep 0.5
nohup zsh "$PROJECT_DIR/scripts/start-menubar-agent.sh" >"$STATUS_DIR/agent.log" 2>&1 </dev/null &
RESTARTED_AGENT=1
# 若本地 Web 工作台 server.mjs 正在运行，顺手平滑重启使其同步生效
if pgrep -f "$PROJECT_DIR/server.mjs" >/dev/null 2>&1; then
  pkill -f "$PROJECT_DIR/server.mjs" 2>/dev/null || true
  sleep 0.4
  nohup node "$PROJECT_DIR/server.mjs" >>"$PROJECT_DIR/.local/server.log" 2>&1 </dev/null &
fi
sleep 0.8

if [[ "$REBUILT_APP" == "1" ]]; then
  pkill -x IterationWorkbench 2>/dev/null || true
  sleep 0.4
  open -a "$INSTALL_APP"
fi

FINISHED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
if [[ "$REBUILT_APP" == "1" ]]; then
  SUMMARY_MSG="已升级至最新版（$FROM_COMMIT → $TO_COMMIT）并重启新版菜单栏应用。"
else
  SUMMARY_MSG="已热更新至最新版（$FROM_COMMIT → $TO_COMMIT），后台执行桥已重启生效（无需重编界面）。"
fi
write_status "succeeded" "done" "$SUMMARY_MSG" "$FINISHED_AT"
print "完成：$SUMMARY_MSG"
