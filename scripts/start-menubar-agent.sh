#!/bin/zsh
set -eu
cd "${0:A:h:h}"
runtime="${CODEX_MCP_NODE_PATH:-}"
if [[ -z "$runtime" && -f ".local/client-bridge.json" ]]; then
  runtime="$(python3 -c 'import json; print(json.load(open(".local/client-bridge.json")).get("nodePath", ""))' 2>/dev/null || true)"
fi
if [[ -z "$runtime" || ! -x "$runtime" ]]; then
  for candidate in "$(command -v node 2>/dev/null || true)" /usr/local/bin/node /opt/homebrew/bin/node; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      runtime="$candidate"
      break
    fi
  done
fi
if [[ -z "$runtime" || ! -x "$runtime" ]]; then
  print -u2 '找不到可用的 Node.js 运行时，请确认已安装 Node 22.13+ 或在 Codex 会话中配置路径。'
  exit 1
fi
exec "$runtime" menubar-agent.mjs
