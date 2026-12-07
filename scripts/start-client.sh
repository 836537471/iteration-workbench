#!/bin/zsh
set -eu
cd "${0:A:h:h}"
runtime="${CODEX_MCP_NODE_PATH:-}"
if [[ -z "$runtime" ]]; then
  runtime="$(python3 -c 'import json; print(json.load(open(".local/client-bridge.json"))["nodePath"])')"
fi
if [[ ! -x "$runtime" ]]; then
  print -u2 '找不到客户端自带运行时，请在 Codex 会话中重新配置启动路径。'
  exit 1
fi
# Keep this process in the Codex-managed terminal. The desktop verifies both
# code signing and process ancestry; detached daemons cannot use its tools.
exec "$runtime" server.mjs
