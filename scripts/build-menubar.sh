#!/bin/zsh
set -eu
cd "${0:A:h:h}"
project_dir="$PWD"
build_dir="$project_dir/.local/menu-bar/build"
bundle_dir="$build_dir/迭代工作台.app"
install_dir="${1:-$HOME/Applications/迭代工作台.app}"
mkdir -p "$bundle_dir/Contents/MacOS" "$bundle_dir/Contents/Resources" "$build_dir/module-cache"
# The credential helper has its own stable signature so UI updates do not
# repeatedly change the identity authorized by macOS Keychain.
credential_helper="$project_dir/.local/menu-bar/bin/GatewayCredentialHelper"
mkdir -p "${credential_helper:h}"
if [[ ! -f "$credential_helper" ]]; then
  MACOSX_DEPLOYMENT_TARGET=14.0 xcrun swiftc -O -swift-version 5 -parse-as-library \
    -module-cache-path "$build_dir/module-cache" -framework Security \
    native/MenuBar/GatewayCredentials.swift native/MenuBar/CredentialHelperMain.swift -o "$credential_helper"
  codesign --force --sign - --identifier com.caimin.iteration-workbench.gateway-credentials "$credential_helper"
fi
codesign --verify --strict "$credential_helper"
python3 - "$bundle_dir" "$project_dir" <<'PY'
import json, os, plistlib, sys
from pathlib import Path
bundle, root = map(Path, sys.argv[1:])
client_file = root / '.local/client-bridge.json'
client = json.loads(client_file.read_text()) if client_file.exists() else {}
(bundle / 'Contents/Resources/configuration.json').write_text(json.dumps({
    'workspace': str(root), 'callerThreadId': client.get('callerThreadId', ''),
}))
with (bundle / 'Contents/Info.plist').open('wb') as file:
    preview = os.environ.get('WORKBENCH_UI_PREVIEW') == '1'
    plistlib.dump({'CFBundleExecutable':'IterationWorkbench','CFBundleIdentifier':'com.caimin.iteration-workbench.menubar' + ('.preview' if preview else ''),
                  'CFBundleName':'迭代工作台','CFBundleDisplayName':'迭代工作台','CFBundlePackageType':'APPL',
                  'CFBundleVersion':'1','CFBundleShortVersionString':'1.0','LSMinimumSystemVersion':'14.0',
                  'LSUIElement':not preview,'NSHighResolutionCapable':True,'WorkbenchUIPreview':preview}, file)
PY
node --input-type=module - "$bundle_dir/Contents/Resources/workflow.json" <<'JS'
import {writeFileSync} from 'node:fs';
import {STEPS} from './lib/workflow.mjs';
writeFileSync(process.argv[2],JSON.stringify(STEPS));
JS
sdk_ver="$(xcrun --show-sdk-version 2>/dev/null || echo 14.0)"
sdk_major="${sdk_ver%%.*}"
swift_extra_flags=()
if [[ "$sdk_major" == <-> ]] && (( sdk_major >= 26 )); then
  swift_extra_flags+=(-DHAS_MACOS26_GLASS)
fi
MACOSX_DEPLOYMENT_TARGET=14.0 xcrun swiftc -O -swift-version 5 -parse-as-library \
  "${swift_extra_flags[@]}" \
  -module-cache-path "$build_dir/module-cache" -framework Cocoa -framework ApplicationServices -framework Security -lsqlite3 \
  native/MenuBar/Model.swift native/MenuBar/BridgeClient.swift native/MenuBar/Appearance.swift native/MenuBar/App.swift \
  -o "$bundle_dir/Contents/MacOS/IterationWorkbench"
codesign --force --sign - --identifier com.caimin.iteration-workbench.menubar "$bundle_dir"
codesign --verify --strict "$bundle_dir"
python3 - "$install_dir" <<'PY'
from pathlib import Path
import plistlib, sys
target=Path(sys.argv[1])
if target.exists():
    with (target/'Contents/Info.plist').open('rb') as file:
        if not plistlib.load(file).get('CFBundleIdentifier', '').startswith('com.caimin.iteration-workbench.menubar'):
            raise SystemExit('目标已存在其他应用，已保留。请指定另一个安装路径。')
target.parent.mkdir(parents=True, exist_ok=True)
PY
if [[ "$install_dir" != "$bundle_dir" ]]; then
  /usr/bin/ditto "$bundle_dir" "$install_dir"
fi
codesign --verify --strict "$install_dir"
print "已构建：$install_dir"
