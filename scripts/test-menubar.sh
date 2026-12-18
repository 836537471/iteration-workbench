#!/bin/zsh
set -eu
cd "${0:A:h:h}"
build_dir="$PWD/.local/menu-bar/test-build"
mkdir -p "$build_dir"
trap 'rm -f "$build_dir/native-tests" "$build_dir/workflow.json"' EXIT
node --input-type=module - "$build_dir/workflow.json" <<'JS'
import {writeFileSync} from 'node:fs';
import {STEPS} from './lib/workflow.mjs';
writeFileSync(process.argv[2],JSON.stringify(STEPS));
JS
xcrun swiftc -swift-version 5 -parse-as-library -lsqlite3 \
  -module-cache-path "$PWD/.local/menu-bar/build/module-cache" \
  native/MenuBar/Model.swift native/MenuBar/BridgeClient.swift native/MenuBar/Tests.swift \
  -o "$build_dir/native-tests"
"$build_dir/native-tests" "$build_dir/workflow.json" "$@"
