#Requires -Version 5.1
<#
  迭代工作台（Iteration Workbench）— Windows 10/11 一键安装 / 升级脚本
  用法 1（交互式一键安装 / 升级）：
    irm "https://raw.githubusercontent.com/836537471/iteration-workbench/main/scripts/install-windows.ps1" | iex
  用法 2（免交互传参）：
    $env:NON_INTERACTIVE="1"; $env:OWNER="张三"; $env:DEPARTMENT="SOM"; $env:WORKSPACE_ROOT="$HOME\workspace"; irm "https://raw.githubusercontent.com/836537471/iteration-workbench/main/scripts/install-windows.ps1" | iex
#>

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try { Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force -ErrorAction SilentlyContinue } catch {}

# 确保全局 npm 目录在当前进程 PATH 中
$npmGlobalDir = Join-Path $env:APPDATA "npm"
if ($npmGlobalDir -and ($env:PATH -notlike "*$npmGlobalDir*")) {
  $env:PATH = "$npmGlobalDir;$env:PATH"
}

$RepoUrl        = if ($env:WORKBENCH_REPO_URL) { $env:WORKBENCH_REPO_URL } else { "https://github.com/836537471/iteration-workbench.git" }
$Branch         = if ($env:WORKBENCH_BRANCH) { $env:WORKBENCH_BRANCH } else { "main" }
$WorkspaceRoot  = if ($env:WORKSPACE_ROOT) { $env:WORKSPACE_ROOT } else { Join-Path $HOME "workspace" }
$TargetDir      = if ($env:WORKBENCH_DIR) { $env:WORKBENCH_DIR } else { Join-Path $WorkspaceRoot "iteration-workbench" }
$Owner          = if ($env:OWNER) { $env:OWNER } else { "" }
$Department     = if ($env:DEPARTMENT) { $env:DEPARTMENT } else { "SOM" }
$FeishuFolder   = if ($env:FEISHU_FOLDER) { $env:FEISHU_FOLDER } else { "" }
$SkipLaunch     = $env:SKIP_LAUNCH -eq "1"
$SkipLarkCli    = $env:SKIP_LARK_CLI -eq "1"
$SkipOcr        = $env:SKIP_OCR -eq "1"
$NonInteractive = $env:NON_INTERACTIVE -eq "1"

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "✓ $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "! $msg" -ForegroundColor Yellow }
function Fail($msg) { Write-Host "✗ $msg" -ForegroundColor Red; exit 1 }

# 优先使用 .cmd / .exe，避免在默认 Restricted 策略下命中 .ps1 包装脚本报错
function Resolve-Cmd([string]$Name) {
  foreach ($candidate in @("$Name.cmd", "$Name.exe", $Name)) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
  }
  return $null
}

# 安全执行外部命令（防止 PowerShell 5.1 将 git/npm 的 stderr 进度输出误判为终止异常）
function Invoke-Native([string]$FilePath, [string[]]$Arguments, [switch]$AllowFail) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $FilePath @Arguments
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  if (-not $AllowFail -and $code -ne 0) {
    Fail "命令执行失败（退出码 $code）：$FilePath $($Arguments -join ' ')"
  }
  return $code
}

Write-Host "============================================================" -ForegroundColor Magenta
Write-Host "  迭代工作台（Iteration Workbench）· Windows 一键上手脚本" -ForegroundColor Magenta
Write-Host "============================================================" -ForegroundColor Magenta

Step "1/6 检查本机运行环境"

$GitBin = Resolve-Cmd "git"
if (-not $GitBin) {
  Fail "未检测到 Git，请先安装 Git for Windows (>= 2.41)：winget install Git.Git"
}
Ok ("Git " + ((& $GitBin --version) -join ""))

$NodeBin = Resolve-Cmd "node"
if (-not $NodeBin) {
  Fail "未检测到 Node.js，请先安装 Node 22.13+：winget install OpenJS.NodeJS"
}
$nodeVer = (& $NodeBin -p "process.versions.node").Trim()
$parts = $nodeVer.Split(".")
if ([int]$parts[0] -lt 22 -or ([int]$parts[0] -eq 22 -and [int]$parts[1] -lt 13)) {
  Fail "当前 Node.js 版本为 v$nodeVer，需要 >= 22.13（内置 node:sqlite）。请升级 Node.js。"
}
Ok "Node.js v$nodeVer"

$NpmBin = Resolve-Cmd "npm"
if (-not $NpmBin) {
  Fail "未检测到 npm（请确认 Node.js 安装完整且 npm.cmd 在 PATH 中）。"
}
$NpxBin = Resolve-Cmd "npx"

Step "2/6 确认本地目录与个人配置"
$gitUserName = (& $GitBin config --global user.name 2>$null | Out-String).Trim()
$defaultOwner = if ($Owner) { $Owner } elseif ($gitUserName) { $gitUserName } else { "本人" }

if (-not $NonInteractive) {
  if (-not $Owner) {
    $ans = Read-Host "你的姓名（用于飞书需求筛选与排期提示）[$defaultOwner]"
    $Owner = if ($ans) { $ans.Trim() } else { $defaultOwner }
  }
  $ansWs = Read-Host "本地业务代码根目录（各微服务仓库所在目录）[$WorkspaceRoot]"
  if ($ansWs) {
    $WorkspaceRoot = $ansWs.Trim()
    $TargetDir = Join-Path $WorkspaceRoot "iteration-workbench"
  }
  $ansDept = Read-Host "所属部门迭代前缀（默认 SOM）[$Department]"
  if ($ansDept) { $Department = $ansDept.Trim() }
  if (-not $FeishuFolder) {
    $ansFolder = Read-Host "飞书发版文档归档目录 token（直接回车则写入你的飞书「我的空间」）"
    if ($ansFolder) { $FeishuFolder = $ansFolder.Trim() }
  }
} else {
  $Owner = $defaultOwner
}
Ok "配置确认：姓名=$Owner | 部门=$Department | 客户端=qoder | 目录=$TargetDir"

Step "3/6 拉取 / 更新迭代工作台代码"
New-Item -ItemType Directory -Path $WorkspaceRoot -Force | Out-Null
if (Test-Path (Join-Path $TargetDir ".git")) {
  Ok "检测到已有仓库，尝试 fast-forward 更新：$TargetDir"
  Invoke-Native $GitBin @("-C", $TargetDir, "fetch", "origin", $Branch) | Out-Null
  $dirty = (& $GitBin -C $TargetDir status --porcelain | Out-String).Trim()
  if ($dirty) {
    Warn "检测到本地有未提交修改，跳过自动 git pull，沿用当前工作区继续。"
  } else {
    Invoke-Native $GitBin @("-C", $TargetDir, "pull", "--ff-only", "origin", $Branch) | Out-Null
  }
} elseif (Test-Path $TargetDir) {
  Fail "目录已存在但不是 Git 仓库：$TargetDir"
} else {
  Invoke-Native $GitBin @("clone", "--branch", $Branch, $RepoUrl, $TargetDir) | Out-Null
}
Ok "代码已就绪：$TargetDir"

Step "4/6 安装依赖并初始化配置"
Set-Location $TargetDir
if (Test-Path "package-lock.json") {
  $ciCode = Invoke-Native $NpmBin @("ci", "--no-audit", "--no-fund") -AllowFail
  if ($ciCode -ne 0) {
    Warn "npm ci 未通过，自动回退为 npm install..."
    Invoke-Native $NpmBin @("install", "--no-audit", "--no-fund") | Out-Null
  }
} else {
  Invoke-Native $NpmBin @("install", "--no-audit", "--no-fund") | Out-Null
}

$setupArgs = @("scripts/setup.mjs", "--yes", "--owner", $Owner, "--department", $Department, "--client", "qoder", "--workspace", $WorkspaceRoot)
if ($FeishuFolder) { $setupArgs += @("--feishu-folder", $FeishuFolder) }
Invoke-Native $NodeBin $setupArgs | Out-Null

Step "5/6 检查并安装 lark-cli、ocr 与 Qoder 配套技能"
$qoderSkillsDir = Join-Path $HOME ".qoder\skills"
New-Item -ItemType Directory -Path $qoderSkillsDir -Force | Out-Null

if (-not $SkipLarkCli) {
  if (-not (Resolve-Cmd "lark-cli")) {
    Ok "正在安装 @larksuite/cli..."
    $code = Invoke-Native $NpmBin @("install", "-g", "@larksuite/cli", "--no-audit", "--no-fund") -AllowFail
    if ($code -ne 0) { Warn "自动安装 @larksuite/cli 未成功，可稍后手动执行：npm.cmd install -g @larksuite/cli" }
  } else {
    Ok "lark-cli 已安装，跳过"
  }
  if (-not (Test-Path (Join-Path $HOME ".agents\skills\lark-doc")) -and $NpxBin) {
    $code = Invoke-Native $NpxBin @("--yes", "skills", "add", "larksuite/cli", "-y", "-g") -AllowFail
    if ($code -ne 0) { Warn "自动拉取飞书技能未成功，可稍后手动执行：npx.cmd skills add larksuite/cli -y -g" }
  }
  foreach ($s in @("lark-doc", "lark-shared")) {
    $src = Join-Path $HOME ".agents\skills\$s"
    $dst = Join-Path $qoderSkillsDir $s
    if ((Test-Path $src) -and (-not (Test-Path $dst))) {
      Copy-Item -Path $src -Destination $dst -Recurse -Force
      Ok "Qoder 飞书技能已就绪：$dst"
    }
  }
}

if (-not $SkipOcr) {
  if (-not (Resolve-Cmd "ocr")) {
    Ok "正在安装 @alibaba-group/open-code-review (ocr)..."
    $code = Invoke-Native $NpmBin @("install", "-g", "@alibaba-group/open-code-review", "--no-audit", "--no-fund") -AllowFail
    if ($code -ne 0) { Warn "自动安装 ocr 未成功，可稍后手动执行：npm.cmd install -g @alibaba-group/open-code-review" }
  } else {
    Ok "ocr CLI 已安装，跳过"
  }
  $ocrSkillDir = Join-Path $qoderSkillsDir "open-code-review-delegate"
  $ocrSkillFile = Join-Path $ocrSkillDir "SKILL.md"
  if (-not (Test-Path $ocrSkillFile)) {
    New-Item -ItemType Directory -Path $ocrSkillDir -Force | Out-Null
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 -Uri "https://raw.githubusercontent.com/alibaba/open-code-review/main/skills/open-code-review-delegate/SKILL.md" -OutFile $ocrSkillFile
      Ok "Qoder 委托审查技能已就绪：$ocrSkillDir"
    } catch {
      Warn "自动下载 open-code-review-delegate 失败，可稍后手动执行：npx.cmd skills add alibaba/open-code-review"
    }
  } else {
    Ok "Qoder 委托审查技能已就绪：$ocrSkillDir"
  }
}

Step "6/6 创建桌面快捷方式并启动 Windows 托盘工作台"
try {
  $wsh = New-Object -ComObject WScript.Shell
  $startScript = Join-Path $TargetDir "scripts\start-windows.ps1"
  foreach ($shortcutDir in @(
    [Environment]::GetFolderPath("Desktop"),
    (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs")
  )) {
    if ($shortcutDir -and (Test-Path $shortcutDir)) {
      $sc = $wsh.CreateShortcut((Join-Path $shortcutDir "迭代工作台.lnk"))
      $sc.TargetPath = "powershell.exe"
      $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startScript`""
      $sc.WorkingDirectory = $TargetDir
      $sc.Description = "迭代工作台（Windows 托盘 + 本地独立窗口）"
      $sc.Save()
    }
  }
  Ok "已在桌面和开始菜单创建「迭代工作台」快捷方式"
} catch {
  Warn "创建快捷方式跳过：$($_.Exception.Message)"
}

if (-not $SkipLaunch) {
  Start-Process -FilePath "powershell.exe" -ArgumentList @(
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
    "-File", (Join-Path $TargetDir "scripts\start-windows.ps1")
  ) -WorkingDirectory $TargetDir
  Ok "已启动 Windows 系统托盘与双栏插件工作台窗口（http://127.0.0.1:4318/panel）"
}

Write-Host "`n============================================================" -ForegroundColor Green
Write-Host "  Windows 安装完成！可点击桌面「迭代工作台」或右下角托盘图标打开" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
Write-Host "  • 日常更新：点击工作台右上角「一键更新」或右键托盘「一键更新工作台」即可"
Write-Host "  • 飞书授权（首次）：lark-cli.cmd auth login --recommend"
