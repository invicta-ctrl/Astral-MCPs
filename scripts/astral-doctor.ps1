# Turnkey single-command read-only health & setup doctor for the Astral stack.
# Zero hardcoded personal paths: derives all defaults from $PSScriptRoot and env vars.
# Read-only by default. -Fix prints concrete safe remediation commands without mutating memoria/, contracts/, or NDJSON ledgers.
[CmdletBinding()]
param(
  [switch]$Fix,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$astralRoot = if ($env:ASTRAL_ROOT) {
  [System.IO.Path]::GetFullPath($env:ASTRAL_ROOT)
} else {
  Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
}
$aiSessionsDir = if ($env:ASTRAL_AI_SESSIONS_DIR) {
  [System.IO.Path]::GetFullPath($env:ASTRAL_AI_SESSIONS_DIR)
} else {
  Join-Path $astralRoot 'ai-sessions'
}
$routerHealthUrl = if ($env:ASTRAL_ROUTER_HEALTH_URL) { $env:ASTRAL_ROUTER_HEALTH_URL } else { 'http://127.0.0.1:8791/health' }
$bridgeHealthUrl = if ($env:ASTRAL_BRIDGE_HEALTH_URL) { $env:ASTRAL_BRIDGE_HEALTH_URL } else { 'http://127.0.0.1:8788/health' }

$criticalFailures = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]
$remediations = New-Object System.Collections.Generic.List[string]

function Add-Remediation([string]$cmd) {
  if ($cmd -and -not $remediations.Contains($cmd)) {
    $remediations.Add($cmd)
  }
}

function Invoke-GitReadOnly([string]$repoPath, [string[]]$gitArgs) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & git --no-optional-locks -C $repoPath @gitArgs 2>$null
    return [PSCustomObject]@{
      exit_code = $LASTEXITCODE
      output    = @($out)
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Test-HttpHealth([string]$url, [switch]$CheckRouterProxy) {
  $result = [ordered]@{
    url         = $url
    status_code = $null
    ok          = $false
    error       = $null
  }
  if ($CheckRouterProxy) {
    $result.router_proxy = $null
  }
  try {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 4
    $code = [int]$resp.StatusCode
    $result.status_code = $code
    $result.ok = ($code -eq 200)
    if ($CheckRouterProxy -and $result.ok -and $resp.Content) {
      try {
        $body = $resp.Content | ConvertFrom-Json
        if ($null -ne $body.router_proxy) {
          $result.router_proxy = [bool]($body.router_proxy.router_connected)
        }
      } catch {
        # Leave router_proxy null if health response is non-JSON.
      }
    }
  } catch {
    $result.error = $_.Exception.Message
  }
  return [PSCustomObject]$result
}

# 1. Sibling repos (read-only git inspection) + forbidden root .git check
$rootGitExists = Test-Path -LiteralPath (Join-Path $astralRoot '.git')
if ($rootGitExists) {
  $criticalFailures.Add("Forbidden .git found at ASTRAL_ROOT ($astralRoot)")
  Add-Remediation "Inspect and remove forbidden repository metadata at '$astralRoot\.git' after verifying no unique commits exist."
}

$repoNames = @('cortex', 'router', 'mcps', 'bridge', 'contracts', 'memoria')
$repos = foreach ($name in $repoNames) {
  $repoPath = Join-Path $astralRoot $name
  $exists = Test-Path -LiteralPath $repoPath
  $isGit = $exists -and (Test-Path -LiteralPath (Join-Path $repoPath '.git'))
  $branch = $null
  $head = $null
  $dirtyCount = $null
  $ahead = $null
  $behind = $null
  $status = 'ok'

  if (-not $exists) {
    $status = 'fail'
    $criticalFailures.Add("Missing sibling repo: $name")
  } elseif (-not $isGit) {
    $status = 'fail'
    $criticalFailures.Add("Sibling repo is not a git repository: $name")
  } else {
    $branchRes = Invoke-GitReadOnly $repoPath @('branch', '--show-current')
    if ($branchRes.exit_code -eq 0 -and $branchRes.output.Count -gt 0) {
      $branch = [string]$branchRes.output[0]
    }
    $headRes = Invoke-GitReadOnly $repoPath @('rev-parse', '--short', 'HEAD')
    if ($headRes.exit_code -eq 0 -and $headRes.output.Count -gt 0) {
      $head = [string]$headRes.output[0]
    }
    $porcelainRes = Invoke-GitReadOnly $repoPath @('status', '--porcelain')
    if ($porcelainRes.exit_code -eq 0) {
      $dirtyLines = @($porcelainRes.output | Where-Object { $_ -and ([string]$_).Trim().Length -gt 0 })
      $dirtyCount = $dirtyLines.Count
    } else {
      $status = 'warn'
      $warnings.Add("Unable to read git status for $name")
    }
    $abRes = Invoke-GitReadOnly $repoPath @('rev-list', '--left-right', '--count', '@{upstream}...HEAD')
    if ($abRes.exit_code -eq 0 -and $abRes.output.Count -gt 0) {
      $parts = ([string]$abRes.output[0]).Trim() -split '\s+'
      if ($parts.Count -eq 2) {
        $behind = [int]$parts[0]
        $ahead = [int]$parts[1]
      }
    }
    if ($dirtyCount -gt 0 -and $status -eq 'ok') {
      $status = 'warn'
      $warnings.Add("Repo $name has $dirtyCount uncommitted path(s)")
    }
  }

  [PSCustomObject]@{
    name        = $name
    exists      = $exists
    is_git      = $isGit
    branch      = $branch
    head        = $head
    dirty_count = $dirtyCount
    ahead       = $ahead
    behind      = $behind
    status      = $status
  }
}

# 2. Windows Scheduled Tasks
$taskSpecs = @(
  @{ name = 'Astral Bridge'; expect_running = $true; required = $true },
  @{ name = 'Astral Router'; expect_running = $true; required = $true },
  @{ name = 'Astral Telemetry Watchdog'; expect_running = $true; required = $true },
  @{ name = 'Astral Watchdog Heartbeat Guard'; expect_running = $false; required = $false }
)
$scheduledTasks = foreach ($spec in $taskSpecs) {
  $tName = $spec.name
  $task = Get-ScheduledTask -TaskName $tName -ErrorAction SilentlyContinue
  if (-not $task) {
    $tStatus = if ($spec.required) { 'fail' } else { 'warn' }
    $msg = "Scheduled task '\$tName' is not registered"
    if ($spec.required) {
      $criticalFailures.Add($msg)
    } else {
      $warnings.Add($msg)
    }
    Add-Remediation "Register scheduled task '\$tName' using the Astral setup scripts."
    [PSCustomObject]@{
      name          = $tName
      path          = "\$tName"
      state         = 'Missing'
      last_result   = $null
      last_run_time = $null
      status        = $tStatus
    }
    continue
  }

  $info = Get-ScheduledTaskInfo -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction SilentlyContinue
  $state = [string]$task.State
  $lastResult = if ($info) { $info.LastTaskResult } else { $null }
  $lastRun = if ($info -and $info.LastRunTime -and $info.LastRunTime.Year -gt 2000) {
    $info.LastRunTime.ToUniversalTime().ToString('o')
  } else {
    $null
  }

  $tStatus = 'ok'
  if ($spec.expect_running -and $state -ne 'Running') {
    $tStatus = if ($state -eq 'Disabled') { 'fail' } else { 'warn' }
    $msg = "Scheduled task '\$tName' state is '$state' (expected Running)"
    if ($tStatus -eq 'fail') {
      $criticalFailures.Add($msg)
      Add-Remediation "Enable-ScheduledTask -TaskName '$tName'; Start-ScheduledTask -TaskName '$tName'"
    } else {
      $warnings.Add($msg)
      Add-Remediation "Start-ScheduledTask -TaskName '$tName'"
    }
  } elseif (-not $spec.expect_running -and $state -eq 'Disabled') {
    $tStatus = 'warn'
    $warnings.Add("Scheduled task '\$tName' is Disabled")
    Add-Remediation "Enable-ScheduledTask -TaskName '$tName'"
  }

  [PSCustomObject]@{
    name          = $tName
    path          = "$($task.TaskPath)$($task.TaskName)"
    state         = $state
    last_result   = $lastResult
    last_run_time = $lastRun
    status        = $tStatus
  }
}

# 3. Single cloudflared tunnel matching Astral root/config
$astralRootNorm = $astralRoot.Replace('/', '\').ToLowerInvariant()
$allCloudflared = @(Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue)
$astralCloudflared = @(
  $allCloudflared | Where-Object {
    $cmd = ([string]$_.CommandLine).Replace('/', '\').ToLowerInvariant()
    $cmd -and (
      $cmd.Contains($astralRootNorm) -or
      $cmd -match 'cloudflared-named\.yml'
    )
  }
)
$astralTunnelPids = @($astralCloudflared | ForEach-Object { [int]$_.ProcessId })
$cfStatus = 'ok'
if ($astralTunnelPids.Count -eq 0) {
  $cfStatus = 'fail'
  $criticalFailures.Add('No running cloudflared.exe process matches the Astral tunnel')
  Add-Remediation "Start the Astral cloudflared tunnel service/task and verify only one Astral tunnel PID runs."
} elseif ($astralTunnelPids.Count -gt 1) {
  $cfStatus = 'warn'
  $warnings.Add("Multiple Astral cloudflared.exe processes running (PIDs: $($astralTunnelPids -join ', '))")
  Add-Remediation "Inspect duplicate Astral cloudflared PIDs ($($astralTunnelPids -join ', ')) and stop the redundant instance."
}
$cloudflared = [PSCustomObject]@{
  astral_count = $astralTunnelPids.Count
  astral_pids  = $astralTunnelPids
  total_count  = $allCloudflared.Count
  status       = $cfStatus
}

# 4. Local HTTP Health (Router + Bridge)
$routerHealth = Test-HttpHealth -url $routerHealthUrl
$bridgeHealth = Test-HttpHealth -url $bridgeHealthUrl -CheckRouterProxy
$httpStatus = 'ok'
if (-not $routerHealth.ok) {
  $httpStatus = 'fail'
  $criticalFailures.Add("Router health check failed ($routerHealthUrl): $(if ($routerHealth.error) { $routerHealth.error } else { "HTTP $($routerHealth.status_code)" })")
  Add-Remediation "Start-ScheduledTask -TaskName 'Astral Router'"
}
if (-not $bridgeHealth.ok) {
  $httpStatus = 'fail'
  $criticalFailures.Add("Bridge health check failed ($bridgeHealthUrl): $(if ($bridgeHealth.error) { $bridgeHealth.error } else { "HTTP $($bridgeHealth.status_code)" })")
  Add-Remediation "Start-ScheduledTask -TaskName 'Astral Bridge'"
}
$httpHealth = [PSCustomObject]@{
  router_health = $routerHealth
  bridge_health = $bridgeHealth
  status        = $httpStatus
}

# 5. Cortex SHA-256 Chain Integrity (read-only audit --json)
$cortexCli = Join-Path $astralRoot 'cortex\dist\src\cli.js'
$cortexAudit = [ordered]@{
  available       = (Test-Path -LiteralPath $cortexCli)
  accuracy_ok     = $null
  chains_valid    = $null
  issues_count    = $null
  issues          = @()
  engrams_total   = $null
  untracked_files = $null
  status          = 'fail'
  error           = $null
}
if (-not $cortexAudit.available) {
  $cortexAudit.error = "Missing CLI: $cortexCli"
  $criticalFailures.Add("Cortex CLI missing at $cortexCli")
  Add-Remediation "Build cortex dist before running doctor (npm --prefix `"$astralRoot\cortex`" run build)."
} else {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $auditRaw = & node $cortexCli audit --json 2>$null
    $auditText = ($auditRaw | Out-String).Trim()
    if (-not $auditText) {
      throw 'Empty output from cortex audit --json'
    }
    $auditObj = $auditText | ConvertFrom-Json
    $issuesList = @($auditObj.issues | Where-Object { $_ })
    $cortexAudit.accuracy_ok = [bool]$auditObj.accuracy_ok
    $cortexAudit.chains_valid = [bool]$auditObj.chains_valid
    $cortexAudit.issues_count = $issuesList.Count
    $cortexAudit.issues = $issuesList
    $cortexAudit.engrams_total = $auditObj.engrams_total
    $cortexAudit.untracked_files = $auditObj.untracked_files
    if (-not $cortexAudit.chains_valid) {
      $cortexAudit.status = 'fail'
      $criticalFailures.Add('Cortex SHA-256 chain verification failed (chains_valid=false)')
      Add-Remediation "Do NOT mutate NDJSON ledgers manually; inspect with: node `"$cortexCli`" verify"
    } elseif ((-not $cortexAudit.accuracy_ok) -or ($cortexAudit.issues_count -gt 0)) {
      $cortexAudit.status = 'warn'
      $warnings.Add("Cortex audit reported $($cortexAudit.issues_count) issue(s) (accuracy_ok=$($cortexAudit.accuracy_ok), chains_valid=true)")
      Add-Remediation "Wait for the next watchdog ingest cycle or run: node `"$cortexCli`" audit --json"
    } else {
      $cortexAudit.status = 'ok'
    }
  } catch {
    $cortexAudit.status = 'fail'
    $cortexAudit.error = $_.Exception.Message
    $criticalFailures.Add("Cortex audit failed: $($_.Exception.Message)")
  } finally {
    $ErrorActionPreference = $prevEap
  }
}
$cortexAuditObj = [PSCustomObject]$cortexAudit

# 6. ai-sessions/ Disk & Runtime Health
$aiSessionsExists = Test-Path -LiteralPath $aiSessionsDir
$aiSessionsGitExists = Test-Path -LiteralPath (Join-Path $aiSessionsDir '.git')
if ($aiSessionsGitExists) {
  $criticalFailures.Add("Forbidden .git found inside ai-sessions/ ($aiSessionsDir)")
  Add-Remediation "Inspect and remove forbidden repository metadata at '$aiSessionsDir\.git'."
}

$driveRoot = [System.IO.Path]::GetPathRoot($astralRoot)
$driveName = $driveRoot.TrimEnd('\').TrimEnd(':')
$freeGb = $null
try {
  $psDrive = Get-PSDrive -Name $driveName -ErrorAction Stop
  $freeGb = [math]::Round($psDrive.Free / 1GB, 2)
} catch {
  $warnings.Add("Could not determine free disk space for drive ${driveName}:")
}
$aiStatus = 'ok'
if ($aiSessionsGitExists) {
  $aiStatus = 'fail'
}
if ($null -ne $freeGb) {
  if ($freeGb -lt 5) {
    $aiStatus = 'fail'
    $criticalFailures.Add("Critically low disk space on ${driveName}: (${freeGb} GB free, min 5 GB)")
  } elseif ($freeGb -lt 15) {
    if ($aiStatus -eq 'ok') { $aiStatus = 'warn' }
    $warnings.Add("Low disk space on ${driveName}: (${freeGb} GB free, recommended >= 15 GB)")
  }
}

$nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

# watchdog.heartbeat (< 300s)
$hbPath = Join-Path $aiSessionsDir 'state\watchdog.heartbeat'
$hbInfo = [ordered]@{
  exists  = (Test-Path -LiteralPath $hbPath)
  age_sec = $null
  pid     = $null
  rss_mb  = $null
  fresh   = $false
  status  = 'fail'
}
if (-not $hbInfo.exists) {
  $aiStatus = 'fail'
  $criticalFailures.Add('watchdog.heartbeat is missing')
  Add-Remediation "powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'watchdog-heartbeat-guard.ps1')`""
} else {
  try {
    $hb = Get-Content -LiteralPath $hbPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $hbAge = [math]::Round(($nowMs - [int64]$hb.ts) / 1000.0, 1)
    $hbInfo.age_sec = $hbAge
    $hbInfo.pid = $hb.pid
    $hbInfo.rss_mb = $hb.rss_mb
    if ($hbAge -ge -60 -and $hbAge -lt 300) {
      $hbInfo.fresh = $true
      $hbInfo.status = 'ok'
    } else {
      $aiStatus = 'fail'
      $criticalFailures.Add("watchdog.heartbeat is stale (${hbAge}s old, limit < 300s)")
      Add-Remediation "powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'watchdog-heartbeat-guard.ps1')`""
    }
  } catch {
    $aiStatus = 'fail'
    $criticalFailures.Add("watchdog.heartbeat unreadable: $($_.Exception.Message)")
    Add-Remediation "powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'watchdog-heartbeat-guard.ps1')`""
  }
}

# handoff-pack.md (<= 2048 B)
$handoffPath = Join-Path $aiSessionsDir 'digests\handoff-pack.md'
$handoffInfo = [ordered]@{
  exists = (Test-Path -LiteralPath $handoffPath)
  bytes  = $null
  limit  = 2048
  ok     = $false
  status = 'warn'
}
if ($handoffInfo.exists) {
  $hBytes = (Get-Item -LiteralPath $handoffPath).Length
  $handoffInfo.bytes = [int]$hBytes
  if ($hBytes -le 2048) {
    $handoffInfo.ok = $true
    $handoffInfo.status = 'ok'
  } else {
    if ($aiStatus -eq 'ok') { $aiStatus = 'warn' }
    $warnings.Add("handoff-pack.md exceeds 2048 B (${hBytes} B)")
  }
} else {
  if ($aiStatus -eq 'ok') { $aiStatus = 'warn' }
  $warnings.Add('ai-sessions/digests/handoff-pack.md is missing')
}

# telemetry-latest.json freshness (< 300s)
$telPath = Join-Path $aiSessionsDir 'state\telemetry-latest.json'
$telInfo = [ordered]@{
  exists  = (Test-Path -LiteralPath $telPath)
  age_sec = $null
  bytes   = $null
  fresh   = $false
  status  = 'warn'
}
if ($telInfo.exists) {
  $tItem = Get-Item -LiteralPath $telPath
  $tAge = [math]::Round(((Get-Date).ToUniversalTime() - $tItem.LastWriteTimeUtc).TotalSeconds, 1)
  $telInfo.age_sec = $tAge
  $telInfo.bytes = [int]$tItem.Length
  if ($tAge -ge -60 -and $tAge -lt 300) {
    $telInfo.fresh = $true
    $telInfo.status = 'ok'
  } else {
    if ($aiStatus -eq 'ok') { $aiStatus = 'warn' }
    $warnings.Add("telemetry-latest.json is stale (${tAge}s old, limit < 300s)")
  }
} else {
  if ($aiStatus -eq 'ok') { $aiStatus = 'warn' }
  $warnings.Add('ai-sessions/state/telemetry-latest.json is missing')
}

$aiSessionsObj = [PSCustomObject]@{
  exists                 = $aiSessionsExists
  ai_sessions_git_exists = $aiSessionsGitExists
  drive                  = "${driveName}:"
  free_gb                = $freeGb
  watchdog_heartbeat     = [PSCustomObject]$hbInfo
  handoff_pack           = [PSCustomObject]$handoffInfo
  telemetry_latest       = [PSCustomObject]$telInfo
  status                 = $aiStatus
}

# Verdict
$verdict = if ($criticalFailures.Count -gt 0) {
  'FAIL'
} elseif ($warnings.Count -gt 0) {
  'DEGRADED'
} else {
  'HEALTHY'
}

$report = [PSCustomObject]@{
  verdict           = $verdict
  ok                = ($criticalFailures.Count -eq 0)
  checked_at        = [DateTimeOffset]::UtcNow.ToString('o')
  astral_root       = $astralRoot
  root_git_exists   = $rootGitExists
  critical_failures = @($criticalFailures)
  warnings          = @($warnings)
  repos             = @($repos)
  scheduled_tasks   = @($scheduledTasks)
  cloudflared       = $cloudflared
  http_health       = $httpHealth
  cortex_audit      = $cortexAuditObj
  ai_sessions       = $aiSessionsObj
  remediations      = @($remediations)
}

if ($Json) {
  $report | ConvertTo-Json -Depth 6
} else {
  Write-Host "=== Astral Doctor ==="
  Write-Host "Root: $astralRoot | root .git: $rootGitExists"

  Write-Host "`n--- 1. Sibling Repos ---"
  $repos | Select-Object @{N='Repo';E={$_.name}}, @{N='Branch';E={$_.branch}}, @{N='HEAD';E={$_.head}}, @{N='Dirty';E={$_.dirty_count}}, @{N='Ahead';E={$_.ahead}}, @{N='Behind';E={$_.behind}}, @{N='Status';E={$_.status}} | Format-Table -AutoSize

  Write-Host "--- 2. Scheduled Tasks ---"
  $scheduledTasks | Select-Object @{N='Task';E={$_.path}}, @{N='State';E={$_.state}}, @{N='LastResult';E={$_.last_result}}, @{N='Status';E={$_.status}} | Format-Table -AutoSize

  Write-Host "--- 3. Cloudflared Tunnel ---"
  Write-Host ("Astral tunnels: {0} (PIDs: {1}) | Total cloudflared.exe: {2} [{3}]" -f $cloudflared.astral_count, ($cloudflared.astral_pids -join ','), $cloudflared.total_count, $cloudflared.status)

  Write-Host "`n--- 4. Local HTTP Health ---"
  @(
    [PSCustomObject]@{ Service = 'router'; Url = $routerHealth.url; HTTP = $routerHealth.status_code; Ok = $routerHealth.ok; Note = $routerHealth.error },
    [PSCustomObject]@{ Service = 'bridge'; Url = $bridgeHealth.url; HTTP = $bridgeHealth.status_code; Ok = $bridgeHealth.ok; Note = $(if ($bridgeHealth.error) { $bridgeHealth.error } else { "router_connected=$($bridgeHealth.router_proxy)" }) }
  ) | Format-Table -AutoSize

  Write-Host "--- 5. Cortex SHA-256 Chain Audit ---"
  Write-Host ("chains_valid={0} | accuracy_ok={1} | issues={2} | engrams={3} | untracked={4} [{5}]" -f $cortexAuditObj.chains_valid, $cortexAuditObj.accuracy_ok, $cortexAuditObj.issues_count, $cortexAuditObj.engrams_total, $cortexAuditObj.untracked_files, $cortexAuditObj.status)

  Write-Host "`n--- 6. ai-sessions/ Disk & Runtime ---"
  Write-Host ("ai-sessions .git={0} | drive {1} free={2} GB | heartbeat age={3}s (fresh={4}) | handoff-pack={5} B | telemetry age={6}s [{7}]" -f `
    $aiSessionsObj.ai_sessions_git_exists, `
    $aiSessionsObj.drive, `
    $aiSessionsObj.free_gb, `
    $aiSessionsObj.watchdog_heartbeat.age_sec, `
    $aiSessionsObj.watchdog_heartbeat.fresh, `
    $aiSessionsObj.handoff_pack.bytes, `
    $aiSessionsObj.telemetry_latest.age_sec, `
    $aiSessionsObj.status)

  if ($criticalFailures.Count -gt 0) {
    Write-Host "`nCritical Failures:" -ForegroundColor Red
    foreach ($cf in $criticalFailures) { Write-Host " - $cf" -ForegroundColor Red }
  }
  if ($warnings.Count -gt 0) {
    Write-Host "`nWarnings:" -ForegroundColor Yellow
    foreach ($w in $warnings) { Write-Host " - $w" -ForegroundColor Yellow }
  }
  if ($Fix) {
    Write-Host "`n--- Remediation (safe, read-only advice; no memoria/contracts/NDJSON mutation) ---"
    if ($remediations.Count -eq 0) {
      Write-Host "No remediation needed."
    } else {
      foreach ($rem in $remediations) { Write-Host " > $rem" }
    }
  }

  $color = switch ($verdict) {
    'HEALTHY'  { 'Green' }
    'DEGRADED' { 'Yellow' }
    default    { 'Red' }
  }
  Write-Host "`nVERDICT: $verdict" -ForegroundColor $color
}

if ($criticalFailures.Count -gt 0) {
  exit 1
}
exit 0
