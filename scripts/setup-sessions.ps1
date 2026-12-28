<#
.SYNOPSIS
  Idempotent setup for Astral Zero-Token Unified AI Sessions (Claude Code, Gemini CLI, Antigravity).
.DESCRIPTION
  Creates D:\Documents\Projects\Astral\ai-sessions\ outside all .git repos, safely relocates
  Astral Cortex home via `cortex home move`, registers the hidden 15-minute `Astral Cortex Ingest Watch`
  Windows Scheduled Task, and wires zero-token detached hooks + retention across Claude Code,
  Gemini CLI, and Antigravity.
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'

if ($DryRun -and $Apply) {
  throw "Specify either -DryRun or -Apply, not both."
}
if (-not $DryRun -and -not $Apply) {
  $DryRun = $true
}

$astralRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$aiSessionsDir = Join-Path $astralRoot 'ai-sessions'
$cortexHomeTarget = Join-Path $aiSessionsDir 'cortex-home'
$stateDir = Join-Path $aiSessionsDir 'state'
$digestsDir = Join-Path $aiSessionsDir 'digests'
$archiveDir = Join-Path $aiSessionsDir 'archive'
$cortexCli = Join-Path $astralRoot 'cortex\dist\src\cli.js'
$routerSetup = Join-Path $astralRoot 'router\plugin\setup.mjs'
$taskName = 'Astral Cortex Ingest Watch'

Write-Host "=== Astral AI Sessions Setup ($(if ($Apply) { 'APPLY' } else { 'DRY-RUN' })) ==="

# 1. Verify Astral root has NO .git
$rootHasGit = Test-Path (Join-Path $astralRoot '.git')
if ($rootHasGit) {
  throw "Refusing to create ai-sessions: $astralRoot contains a .git directory."
}
Write-Host "[OK] Root .git check: False ($astralRoot)"

if (-not (Test-Path $cortexCli)) {
  throw "Cortex CLI not built: $cortexCli (run 'npm run build' in cortex/)"
}

# 2. Folders & README
$readmePath = Join-Path $aiSessionsDir 'README.md'
$readmeContent = @"
# Astral AI Sessions (Local-Only Runtime Data)

This folder holds local-only runtime data outside all Git repositories and cloud-synced drives:

- ``cortex-home/`` — Astral Cortex append-only cryptographic ledger and OpenTimestamps proofs.
- ``state/`` — Incremental ingest cursors (``ingest-cursors.json``), rotated ``ingest-watch.log``, and single-instance lock.
- ``digests/`` — Zero-LLM deterministic Markdown/JSON rollups (``< 2 KB`` each).
- ``archive/`` — Reserved cold folder for optional rotated raw archives.

> **WARNING:** Never initialize Git here, never commit raw transcripts or cursors, and never move this folder into a cloud-synced drive. The SQLite index stays under ``%LOCALAPPDATA%\Astral\Cortex\index\``.
"@

if ($Apply) {
  foreach ($d in @($aiSessionsDir, $stateDir, $digestsDir, $archiveDir)) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
  }
  Set-Content -Path $readmePath -Value $readmeContent -Encoding UTF8
  Write-Host "[OK] Created $aiSessionsDir\{state,digests,archive} and README.md"
} else {
  Write-Host "[DRY-RUN] Would create $aiSessionsDir\{state,digests,archive} and README.md"
}

# 3. Relocate Cortex home safely if not already moved
$homeInfo = (& node $cortexCli home) | ConvertFrom-Json
$currentHome = [string]$homeInfo.home
Write-Host "Current Cortex home: $currentHome"
if ($currentHome.TrimEnd('\').ToLowerInvariant() -ne $cortexHomeTarget.TrimEnd('\').ToLowerInvariant()) {
  if ($Apply) {
    Write-Host "Relocating Cortex home via 'cortex home move'..."
    & node $cortexCli home move $cortexHomeTarget
    if ($LASTEXITCODE -ne 0) { throw "cortex home move failed with exit code $LASTEXITCODE" }
  } else {
    Write-Host "[DRY-RUN] Would run: node `"$cortexCli`" home move `"$cortexHomeTarget`""
  }
} else {
  Write-Host "[OK] Cortex home already at $cortexHomeTarget"
}

# 4. Register hidden Windows Scheduled Task (every 15 min)
$nodeExe = (Get-Command node -ErrorAction Stop).Source
$psCommand = "`$ErrorActionPreference = 'Stop'; & '$nodeExe' '$cortexCli' ingest-watch --source all --once; if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }; & '$nodeExe' '$cortexCli' digest; if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }"
$encodedCmd = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($psCommand))

if ($Apply) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encodedCmd"
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -Hidden
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Zero-token incremental AI session ingestion and digest rollup for Astral Cortex.' -Force | Out-Null
  Write-Host "[OK] Registered hidden Scheduled Task: $taskName (every 15 min)"
} else {
  Write-Host "[DRY-RUN] Would register hidden Scheduled Task: $taskName (every 15 min)"
}

# 5. Wire Router hooks + Claude retention safely
$claudeRunning = Get-Process -Name 'claude' -ErrorAction SilentlyContinue
if ($claudeRunning) {
  Write-Warning "Claude process detected (PID: $($claudeRunning.Id -join ', ')). Proceeding with atomic backup + verify-and-rename on ~/.claude/settings.json."
}

$setupFlags = if ($Apply) {
  @('--apply', '--antigravity', '--gemini', '--retention')
} else {
  @('--check')
}

Write-Host "Running router/plugin/setup.mjs $($setupFlags -join ' ')..."
& node $routerSetup $setupFlags
if ($LASTEXITCODE -ne 0) { throw "router/plugin/setup.mjs failed with exit code $LASTEXITCODE" }

# 6. Verify Cortex hash chains
Write-Host "Running cortex verify..."
$verifyOut = & node $cortexCli verify
if ($LASTEXITCODE -ne 0) { throw "cortex verify failed" }
Write-Host $verifyOut
Write-Host "=== Setup complete ==="
