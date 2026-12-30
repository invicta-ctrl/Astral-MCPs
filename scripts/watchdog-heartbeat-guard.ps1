# Anti-hang guard for the resident Astral Telemetry Watchdog daemon.
# Checks watchdog.heartbeat freshness and verifies PID matches a running node.exe running astral-watchdog.mjs --daemon.
# Zero hardcoded personal paths: derives all defaults from $PSScriptRoot and env vars.
[CmdletBinding()]
param(
  [string]$HeartbeatPath,
  [int]$MaxAgeSeconds = 300,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$astralRoot = if ($env:ASTRAL_ROOT) { $env:ASTRAL_ROOT } else { (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }
$aiSessionsDir = if ($env:ASTRAL_AI_SESSIONS_DIR) { $env:ASTRAL_AI_SESSIONS_DIR } else { Join-Path $astralRoot 'ai-sessions' }
$defaultStateDir = [System.IO.Path]::GetFullPath((Join-Path $aiSessionsDir 'state'))

if ($HeartbeatPath) {
  if (-not [System.IO.Path]::IsPathRooted($HeartbeatPath)) {
    $HeartbeatPath = Join-Path (Get-Location).ProviderPath $HeartbeatPath
  }
  $HeartbeatPath = [System.IO.Path]::GetFullPath($HeartbeatPath)
  $stateDir = Split-Path -Parent $HeartbeatPath
} else {
  $stateDir = $defaultStateDir
  $HeartbeatPath = Join-Path $stateDir 'watchdog.heartbeat'
}

$lockPath = Join-Path $stateDir 'watchdog.lock'
$watchdogScript = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'astral-watchdog.mjs'))
$watchdogScriptNorm = $watchdogScript.Replace('/', '\').ToLowerInvariant()
$runHiddenVbs = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'run-hidden.vbs'))
$wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'

function Test-WatchdogDaemonProcess($proc) {
  if (-not $proc -or $proc.Name -ne 'node.exe' -or -not $proc.CommandLine) { return $false }
  $cmdNorm = ([string]$proc.CommandLine).Replace('/', '\').ToLowerInvariant()
  return $cmdNorm.Contains($watchdogScriptNorm) -and ($cmdNorm -match '(^|\s)--daemon(\s|$)')
}

$nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$reason = $null
$hbPid = $null
$ageSec = $null
$rssMb = $null

if (-not (Test-Path -LiteralPath $HeartbeatPath)) {
  $reason = 'missing'
} else {
  try {
    $raw = Get-Content -LiteralPath $HeartbeatPath -Raw -Encoding UTF8
    $hb = $raw | ConvertFrom-Json
    if ($null -eq $hb -or $null -eq $hb.pid -or $null -eq $hb.ts) {
      $reason = 'corrupt'
    } else {
      $hbPid = [int]$hb.pid
      $hbTs = [int64]$hb.ts
      $ageSec = [math]::Round(($nowMs - $hbTs) / 1000.0, 1)
      $rssMb = $hb.rss_mb
      if ($hbPid -le 0 -or $hbTs -le 0) {
        $reason = 'corrupt'
      } elseif ($ageSec -lt -60) {
        $reason = 'future_timestamp'
      } elseif ($ageSec -gt $MaxAgeSeconds) {
        $reason = 'stale'
      } else {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$hbPid" -ErrorAction SilentlyContinue
        if (-not (Test-WatchdogDaemonProcess $proc)) {
          $reason = 'pid_mismatch_or_dead'
        }
      }
    }
  } catch {
    $reason = 'corrupt'
  }
}

if (-not $reason) {
  [PSCustomObject]@{
    healthy = $true
    action  = 'none'
    pid     = $hbPid
    age_sec = $ageSec
    rss_mb  = $rssMb
    path    = $HeartbeatPath
  } | ConvertTo-Json -Compress
  exit 0
}

if ($DryRun) {
  [PSCustomObject]@{
    healthy = $false
    action  = 'would_restart'
    reason  = $reason
    pid     = $hbPid
    age_sec = $ageSec
    path    = $HeartbeatPath
  } | ConvertTo-Json -Compress
  exit 0
}

if (-not (Test-Path -LiteralPath $runHiddenVbs)) {
  [PSCustomObject]@{
    healthy  = $false
    action   = 'error'
    reason   = 'missing_launcher'
    launcher = $runHiddenVbs
  } | ConvertTo-Json -Compress
  exit 1
}

# Stop only hung/orphaned node.exe processes matching BOTH the resolved watchdog script path AND --daemon
$stoppedPids = @()
$existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { Test-WatchdogDaemonProcess $_ }
foreach ($p in @($existing)) {
  if ($p -and $p.ProcessId) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    $stoppedPids += [int]$p.ProcessId
  }
}

# Clear stale lock file before relaunching
if (Test-Path -LiteralPath $lockPath) {
  Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
}

$nodeCmd = Get-Command node -ErrorAction Stop
$nodeExe = $nodeCmd.Source
$stateDirArg = ''
if ($stateDir.TrimEnd('\').ToLowerInvariant() -ne $defaultStateDir.TrimEnd('\').ToLowerInvariant()) {
  $stateDirArg = " --state-dir `"$stateDir`""
}
$argList = "//B //NoLogo `"$runHiddenVbs`" `"$nodeExe`" `"$watchdogScript`" --daemon --interval 60$stateDirArg"
Start-Process -FilePath $wscriptExe -ArgumentList $argList -WindowStyle Hidden | Out-Null

[PSCustomObject]@{
  healthy      = $false
  action       = 'restarted'
  reason       = $reason
  old_pid      = $hbPid
  stopped_pids = $stoppedPids
  age_sec      = $ageSec
  path         = $HeartbeatPath
} | ConvertTo-Json -Compress
exit 0
