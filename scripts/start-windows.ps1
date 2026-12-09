#Requires -Version 5.1
param(
  [int]$Port = $(if ($env:WORKBENCH_PORT) { [int]$env:WORKBENCH_PORT } else { 4318 }),
  [switch]$NoBrowser,
  [switch]$NoTray
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $ProjectDir

$StatusDir = Join-Path $ProjectDir ".local\menu-bar"
$ServerPidFile = Join-Path $StatusDir "server.pid"
$WebLog = Join-Path $StatusDir "web.log"
$WebErr = Join-Path $StatusDir "web.err.log"
New-Item -ItemType Directory -Path $StatusDir -Force | Out-Null

$BaseUrl = "http://127.0.0.1:$Port"
$WorkbenchUrl = "$BaseUrl/panel"

function Test-ServerReady {
  try {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/api/panel/snapshot" -TimeoutSec 2
    return $resp.StatusCode -eq 200
  } catch {
    return $false
  }
}

function Ensure-WorkbenchServer {
  if (Test-ServerReady) { return }
  $env:WORKBENCH_PORT = "$Port"
  $proc = Start-Process -FilePath "node" -ArgumentList @((Join-Path $ProjectDir "server.mjs")) -WorkingDirectory $ProjectDir -WindowStyle Hidden -RedirectStandardOutput $WebLog -RedirectStandardError $WebErr -PassThru
  Set-Content -Path $ServerPidFile -Value "$($proc.Id)" -Encoding ASCII
  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-ServerReady) { return }
  }
}

function Open-WorkbenchWindow {
  Ensure-WorkbenchServer
  $appBrowsers = @(
    "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles(x86)\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  )
  foreach ($browser in $appBrowsers) {
    if ($browser -and (Test-Path $browser)) {
      Start-Process -FilePath $browser -ArgumentList @("--app=$WorkbenchUrl", "--window-size=1120,820")
      return
    }
  }
  Start-Process $WorkbenchUrl
}

function Stop-WorkbenchServer {
  if (Test-Path $ServerPidFile) {
    $rawPid = (Get-Content -Path $ServerPidFile -ErrorAction SilentlyContinue | Out-String).Trim()
    if ($rawPid -match '^\d+$') {
      Stop-Process -Id ([int]$rawPid) -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -Path $ServerPidFile -Force -ErrorAction SilentlyContinue
  }
}

Ensure-WorkbenchServer
if (-not $NoBrowser) {
  Open-WorkbenchWindow
}

if ($NoTray) {
  Write-Host "迭代工作台已运行：$WorkbenchUrl"
  exit 0
}

# 单实例互斥锁，避免重复生成多个系统托盘图标
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\IterationWorkbenchTray", [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing

  $notifyIcon = New-Object System.Windows.Forms.NotifyIcon
  $notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
  $notifyIcon.Text = "迭代工作台 ($WorkbenchUrl)"
  $notifyIcon.Visible = $true

  $menu = New-Object System.Windows.Forms.ContextMenuStrip

  $openItem = $menu.Items.Add("打开迭代工作台")
  $openItem.Add_Click({ Open-WorkbenchWindow })

  $updateItem = $menu.Items.Add("一键更新工作台")
  $updateItem.Add_Click({
    $notifyIcon.ShowBalloonTip(2500, "迭代工作台", "正在拉取最新代码并重启工作台服务…", [System.Windows.Forms.ToolTipIcon]::Info)
    Start-Process -FilePath "powershell.exe" -ArgumentList @(
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
      "-File", (Join-Path $ProjectDir "scripts\self-update.ps1")
    ) -WorkingDirectory $ProjectDir
  })

  $logItem = $menu.Items.Add("打开日志目录")
  $logItem.Add_Click({ Start-Process explorer.exe $StatusDir })

  $menu.Items.Add("-") | Out-Null

  $exitItem = $menu.Items.Add("退出迭代工作台")
  $exitItem.Add_Click({
    $notifyIcon.Visible = $false
    $notifyIcon.Dispose()
    Stop-WorkbenchServer
    [System.Windows.Forms.Application]::Exit()
  })

  $notifyIcon.ContextMenuStrip = $menu
  $notifyIcon.Add_MouseClick({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
      Open-WorkbenchWindow
    }
  })

  $notifyIcon.ShowBalloonTip(2500, "迭代工作台已就绪", "左键托盘图标随时打开工作台，右键可一键更新。", [System.Windows.Forms.ToolTipIcon]::Info)
  [System.Windows.Forms.Application]::Run()
} finally {
  $mutex.ReleaseMutex() | Out-Null
  $mutex.Dispose()
}
