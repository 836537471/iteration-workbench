#Requires -Version 5.1
param(
  [string]$Branch = $(if ($env:WORKBENCH_BRANCH) { $env:WORKBENCH_BRANCH } else { "main" }),
  [switch]$Force
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try { Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force -ErrorAction SilentlyContinue } catch {}
$npmGlobalDir = Join-Path $env:APPDATA "npm"
if ($npmGlobalDir -and ($env:PATH -notlike "*$npmGlobalDir*")) { $env:PATH = "$npmGlobalDir;$env:PATH" }

function Resolve-Cmd([string]$Name) {
  foreach ($candidate in @("$Name.cmd", "$Name.exe", $Name)) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
  }
  return $Name
}

$GitBin = Resolve-Cmd "git"
$NpmBin = Resolve-Cmd "npm"

$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $ProjectDir

$StatusDir = Join-Path $ProjectDir ".local\menu-bar"
$StatusFile = Join-Path $StatusDir "update-status.json"
$LogFile = Join-Path $StatusDir "self-update.log"
$ServerPidFile = Join-Path $StatusDir "server.pid"
New-Item -ItemType Directory -Path $StatusDir -Force | Out-Null

$StartedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
$FromCommit = (& $GitBin rev-parse --short HEAD 2>$null | Out-String).Trim()
$ToCommit = $FromCommit
$UpdatedDeps = $false
$RestartedAgent = $false

function Write-Log([string]$Msg) {
  $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  Add-Content -Path $LogFile -Value "[$ts] $Msg" -Encoding UTF8
}

function Write-UpdateStatus([string]$Status, [string]$Step, [string]$Message, [string]$FinishedAt = "") {
  $payload = [ordered]@{
    status         = $Status
    step           = $Step
    message        = $Message
    fromCommit     = $(if ($FromCommit) { $FromCommit } else { $null })
    toCommit       = $(if ($ToCommit) { $ToCommit } else { $null })
    pid            = $PID
    startedAt      = $StartedAt
    finishedAt     = $(if ($FinishedAt) { $FinishedAt } else { $null })
    rebuiltApp     = $false
    restartedAgent = $RestartedAgent
    updatedDeps    = $UpdatedDeps
    logPath        = $LogFile
  }
  $tmp = "$StatusFile.tmp.$PID"
  $payload | ConvertTo-Json -Depth 4 | Set-Content -Path $tmp -Encoding UTF8
  Move-Item -Path $tmp -Destination $StatusFile -Force
}

function Stop-WorkbenchServer {
  if (Test-Path $ServerPidFile) {
    $rawPid = (Get-Content -Path $ServerPidFile -ErrorAction SilentlyContinue | Out-String).Trim()
    if ($rawPid -match '^\d+$') {
      Stop-Process -Id ([int]$rawPid) -Force -ErrorAction SilentlyContinue
    }
  }
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -like "*server.mjs*" -and $_.CommandLine -like "*iteration-workbench*" }
    foreach ($p in $procs) {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
  } catch {}
}

function Start-WorkbenchServer {
  $webLog = Join-Path $StatusDir "web.log"
  $webErr = Join-Path $StatusDir "web.err.log"
  $serverScript = Join-Path $ProjectDir "server.mjs"
  $proc = Start-Process -FilePath "node" -ArgumentList @($serverScript) -WorkingDirectory $ProjectDir -WindowStyle Hidden -RedirectStandardOutput $webLog -RedirectStandardError $webErr -PassThru
  Set-Content -Path $ServerPidFile -Value "$($proc.Id)" -Encoding ASCII
  return $proc.Id
}

try {
  Write-Log "================ 开始 Windows 一键更新工作台 ================"
  Write-UpdateStatus "running" "fetch" "正在从远端拉取最新提交信息…"

  $dirty = (& $GitBin status --porcelain | Out-String).Trim()
  if ($dirty) {
    Write-Log "检测到未提交本地修改，取消更新。"
    Write-UpdateStatus "failed" "dirty" "检测到工作台仓库有未提交的本地修改，已取消自动更新（请先提交或暂存后再试）。" ((Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"))
    exit 0
  }

  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & $GitBin fetch origin $Branch *>> $LogFile
  $fetchCode = $LASTEXITCODE
  $ErrorActionPreference = $prevPref
  if ($fetchCode -ne 0) { throw "git fetch origin $Branch 失败" }

  $oldFull = (& $GitBin rev-parse HEAD | Out-String).Trim()
  $FromCommit = (& $GitBin rev-parse --short HEAD | Out-String).Trim()
  $remoteFull = (& $GitBin rev-parse "origin/$Branch" | Out-String).Trim()
  $ToCommit = (& $GitBin rev-parse --short "origin/$Branch" | Out-String).Trim()
  $behind = [int]((& $GitBin rev-list --count "HEAD..origin/$Branch" | Out-String).Trim())

  if ($behind -eq 0 -and -not $Force) {
    Write-Log "当前已是最新版本 ($FromCommit)，无需更新。"
    Write-UpdateStatus "up_to_date" "done" "当前已是最新版本（$FromCommit），无需更新。" ((Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"))
    exit 0
  }

  $changedFiles = @()
  if ($behind -gt 0) {
    Write-UpdateStatus "running" "pull" "正在快进合并 $behind 个新提交（$FromCommit → $ToCommit）…"
    $changedFiles = @((& $GitBin diff --name-only "$oldFull..$remoteFull") -split "`r?`n" | Where-Object { $_ })
    $ErrorActionPreference = "Continue"
    & $GitBin pull --ff-only origin $Branch *>> $LogFile
    $pullCode = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    if ($pullCode -ne 0) { throw "git pull --ff-only 失败" }
    $ToCommit = (& $GitBin rev-parse --short HEAD | Out-String).Trim()
  }

  if ($changedFiles -contains "package.json" -or $changedFiles -contains "package-lock.json") {
    Write-UpdateStatus "running" "deps" "检测到依赖变更，正在同步 npm 依赖…"
    $ErrorActionPreference = "Continue"
    & $NpmBin ci --no-audit --no-fund *>> $LogFile
    if ($LASTEXITCODE -ne 0) {
      & $NpmBin install --no-audit --no-fund *>> $LogFile
    }
    $ErrorActionPreference = "Stop"
    $UpdatedDeps = $true
  }

  # 静默检查补齐 ocr CLI 与 Qoder 委托审查技能（不阻塞主更新）
  if (-not (Get-Command ocr.cmd, ocr.exe, ocr -ErrorAction SilentlyContinue)) {
    Write-Log "未检测到 ocr，尝试静默安装 @alibaba-group/open-code-review..."
    $ErrorActionPreference = "Continue"
    try { & $NpmBin install -g @alibaba-group/open-code-review --no-audit --no-fund *>> $LogFile } catch {}
    $ErrorActionPreference = "Stop"
  }
  $qoderSkillDir = Join-Path $env:USERPROFILE ".qoder\skills\open-code-review-delegate"
  $qoderSkillFile = Join-Path $qoderSkillDir "SKILL.md"
  if (-not (Test-Path $qoderSkillFile)) {
    New-Item -ItemType Directory -Path $qoderSkillDir -Force | Out-Null
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 -Uri "https://raw.githubusercontent.com/alibaba/open-code-review/main/skills/open-code-review-delegate/SKILL.md" -OutFile $qoderSkillFile
    } catch {}
  }

  Write-UpdateStatus "running" "restart" "正在重启本地工作台服务…"
  Stop-WorkbenchServer
  Start-Sleep -Milliseconds 450
  $newPid = Start-WorkbenchServer
  $RestartedAgent = $true
  Write-Log "已重启 server.mjs (PID=$newPid)"

  $finishedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  $summary = "已升级至最新版（$FromCommit → $ToCommit），本地工作台服务已热重启生效。"
  Write-UpdateStatus "succeeded" "done" $summary $finishedAt
  Write-Log "完成：$summary"

  if ($changedFiles -contains "scripts/start-windows.ps1" -or $changedFiles -contains "public/panel.html") {
    $startScript = Join-Path $ProjectDir "scripts\start-windows.ps1"
    if (Test-Path $startScript) {
      Start-Process -FilePath "powershell.exe" -ArgumentList @(
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
        "-File", $startScript, "-NoTray"
      ) -WorkingDirectory $ProjectDir
    }
  }
} catch {
  $errMsg = $_.Exception.Message
  Write-Log "更新失败：$errMsg"
  Write-UpdateStatus "failed" "error" "更新失败：$errMsg（详情见 self-update.log）" ((Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"))
  exit 1
}
