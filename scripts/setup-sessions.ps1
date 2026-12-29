<#
.SYNOPSIS
  Idempotent setup for Astral Zero-Token Unified AI Sessions (Claude Code, Gemini CLI, Antigravity).
.DESCRIPTION
  Creates <ASTRAL_ROOT>\ai-sessions\ outside all .git repos, safely relocates
  Astral Cortex home via `cortex home move`, registers the hidden 15-minute `Astral Cortex Ingest Watch`
  Windows Scheduled Task (which also runs `cortex digest` to refresh handoff-pack.md and workspace-index.md),
  and wires zero-token detached hooks + retention across Claude Code, Gemini CLI, and Antigravity.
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
$handoffsDir = Join-Path $aiSessionsDir 'handoffs'
$archiveDir = Join-Path $aiSessionsDir 'archive'
$accountsExamplePath = Join-Path $stateDir 'accounts.example.json'
$cortexCli = Join-Path $astralRoot 'cortex\dist\src\cli.js'
$routerSetup = Join-Path $astralRoot 'router\plugin\setup.mjs'
$watchdogScript = Join-Path $PSScriptRoot 'astral-watchdog.mjs'
$taskName = 'Astral Cortex Ingest Watch'
$watchdogTaskName = 'Astral Telemetry Watchdog'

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
- ``state/`` — Incremental ingest cursors (``ingest-cursors.json``), rotated ``ingest-watch.log``, ``telemetry-latest.json``, ``telemetry.jsonl``, and optional local-only ``watchdog.env``.
- ``digests/`` — Zero-LLM deterministic Markdown/JSON rollups (``handoff-pack.md``, ``workspace-index.md``, ``< 2 KB`` each).
- ``handoffs/`` — Local-only cross-agent handoff briefs and notes.
- ``archive/`` — Reserved cold folder for optional rotated raw archives.
- ``state/accounts.example.json`` — Template for optional local-only multi-account labels (copy to ``state/accounts.json``, never commit).

## Optional Local Watchdog Config (``state/watchdog.env``)
Never commit ``watchdog.env`` to Git. Copy ``state/watchdog.env.example`` to ``state/watchdog.env`` to enable:
- ``MEMORIA_WORKER_URL`` — Memoria Worker base URL for ``POST /api/desktop/telemetry``
- ``ASTRAL_TELEMETRY_TOKEN`` — Shared ``X-Telemetry-Token`` header for Memoria telemetry push
- ``ASTRAL_ALERT_WEBHOOK_URL`` — Optional webhook URL for outage/recovery transition alerts

> **WARNING:** Never initialize Git here, never commit raw transcripts or cursors, and never move this folder into a cloud-synced drive. The SQLite index stays under ``%LOCALAPPDATA%\Astral\Cortex\index\``.
"@

$watchdogEnvExample = @"
# Optional local-only config for Astral Telemetry Watchdog (never commit)
# MEMORIA_WORKER_URL=https://memoria.example.workers.dev
# ASTRAL_TELEMETRY_TOKEN=replace-with-shared-telemetry-token
# ASTRAL_ALERT_WEBHOOK_URL=https://hooks.example.com/astral-alerts
"@

$accountsExample = @"
{
  "`$comment": "Template for local-only ai-sessions/state/accounts.json (outside Git). Never add emails, tokens, or credentials.",
  "claude": {
    "claude-1": {
      "config_dir": "<USERPROFILE>\\.claude",
      "role": "flagship-repo-lead",
      "status": "active"
    },
    "claude-2": {
      "config_dir": "<USERPROFILE>\\.claude-2",
      "role": "hot-swap-overflow-parallel-builder",
      "status": "unconfigured"
    }
  },
  "gemini": {
    "gemini-1": {
      "config_dir": "<USERPROFILE>\\.gemini",
      "role": "architect-verifier",
      "status": "active"
    },
    "gemini-2": {
      "config_dir": "<USERPROFILE>\\.gemini-2",
      "role": "overflow-verifier",
      "status": "unconfigured"
    }
  },
  "antigravity": {
    "agy": {
      "config_dir": "<USERPROFILE>\\.gemini\\antigravity",
      "role": "multi-repo-backend-orchestrator",
      "status": "active"
    }
  },
  "web_tools": [
    "gemini-web",
    "duet-1",
    "duet-2"
  ]
}
"@

if ($Apply) {
  foreach ($d in @($aiSessionsDir, $stateDir, $digestsDir, $handoffsDir, $archiveDir)) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
  }
  if (-not (Test-Path $readmePath)) {
    Set-Content -Path $readmePath -Value $readmeContent -Encoding UTF8
    Write-Host "[OK] Created $readmePath"
  } else {
    Write-Host "[OK] Kept existing $readmePath"
  }
  Set-Content -Path (Join-Path $stateDir 'watchdog.env.example') -Value $watchdogEnvExample -Encoding UTF8
  if (-not (Test-Path $accountsExamplePath)) {
    Set-Content -Path $accountsExamplePath -Value $accountsExample -Encoding UTF8
    Write-Host "[OK] Seeded $accountsExamplePath"
  }
  Write-Host "[OK] Ensured $aiSessionsDir\{state,digests,handoffs,archive} and watchdog.env.example"
} else {
  Write-Host "[DRY-RUN] Would ensure $aiSessionsDir\{state,digests,handoffs,archive} and watchdog.env.example"
  if (-not (Test-Path $readmePath)) {
    Write-Host "[DRY-RUN] Would create $readmePath"
  } else {
    Write-Host "[DRY-RUN] Would keep existing $readmePath"
  }
  if (-not (Test-Path $accountsExamplePath)) {
    Write-Host "[DRY-RUN] Would seed $accountsExamplePath"
  }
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

# 4. Register zero-flash hidden Windows Scheduled Tasks via wscript.exe + run-hidden.vbs
$nodeExe = (Get-Command node -ErrorAction Stop).Source
$bunCmd = Get-Command bun -ErrorAction SilentlyContinue
$bunExe = if ($bunCmd) { $bunCmd.Source } else { $null }
$routerSyncScript = Join-Path $astralRoot 'router\scripts\sync-cloud.ts'
$wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
$runHiddenVbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
$cloudSyncSnippet = "try { & '$nodeExe' '$cortexCli' sync-cloud | Out-Null } catch {};"
if ($bunExe -and (Test-Path $routerSyncScript)) {
  $cloudSyncSnippet += " try { & '$bunExe' '$routerSyncScript' | Out-Null } catch {};"
}
$psCommand = "`$ErrorActionPreference = 'Stop'; & '$nodeExe' '$cortexCli' ingest-watch --source all --once; if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }; & '$nodeExe' '$cortexCli' digest; if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }; $cloudSyncSnippet"
$encodedCmd = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($psCommand))

if ($Apply) {
  $action = New-ScheduledTaskAction -Execute $wscriptExe -Argument "//B //NoLogo `"$runHiddenVbs`" powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encodedCmd"
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -MultipleInstances IgnoreNew -Hidden
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Zero-token incremental AI session ingestion and cortex digest rollup (handoff-pack.md, workspace-index.md) for Astral Cortex.' -Force | Out-Null
  Write-Host "[OK] Registered zero-flash Scheduled Task: $taskName (every 15 min)"

  # 4b. Register resident silent Astral Telemetry Watchdog daemon (0 console flashes, 0 per-minute process spawns)
  Stop-ScheduledTask -TaskName $watchdogTaskName -ErrorAction SilentlyContinue
  $wdAction = New-ScheduledTaskAction -Execute $wscriptExe -Argument "//B //NoLogo `"$runHiddenVbs`" `"$nodeExe`" `"$watchdogScript`" --daemon --interval 60"
  $wdLogonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $wdKeepaliveTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
  $wdSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -Hidden
  Register-ScheduledTask -TaskName $watchdogTaskName -Action $wdAction -Trigger @($wdLogonTrigger, $wdKeepaliveTrigger) -Settings $wdSettings -Description 'Zero-token resident 60s health watchdog, auto-restart self-heal, and Memoria Core telemetry push.' -Force | Out-Null
  Start-ScheduledTask -TaskName $watchdogTaskName -ErrorAction SilentlyContinue
  Write-Host "[OK] Registered & started resident zero-flash daemon: $watchdogTaskName"

  # 4c. Ensure Astral Bridge & Astral Router tasks also launch via run-hidden.vbs (zero console window flash on boot/restart)
  foreach ($svcTask in @('Astral Bridge', 'Astral Router')) {
    $existing = Get-ScheduledTask -TaskName $svcTask -ErrorAction SilentlyContinue
    if ($existing -and $existing.Actions.Count -gt 0) {
      $curExe = [string]$existing.Actions[0].Execute
      $curArgs = [string]$existing.Actions[0].Arguments
      if ($curExe -notlike '*wscript.exe*') {
        $wrappedAction = New-ScheduledTaskAction -Execute $wscriptExe -Argument "//B //NoLogo `"$runHiddenVbs`" $curExe $curArgs"
        $existing.Settings.Hidden = $true
        Set-ScheduledTask -TaskName $svcTask -Action $wrappedAction -Settings $existing.Settings | Out-Null
        Write-Host "[OK] Wrapped '$svcTask' with run-hidden.vbs (zero console flash on next start)"
      } else {
        Write-Host "[OK] '$svcTask' already uses zero-flash wscript launcher"
      }
    }
  }
} else {
  Write-Host "[DRY-RUN] Would register zero-flash Scheduled Task: $taskName (every 15 min)"
  Write-Host "[DRY-RUN] Would register zero-flash resident daemon: $watchdogTaskName"
  Write-Host "[DRY-RUN] Would wrap Astral Bridge & Astral Router tasks with run-hidden.vbs if needed"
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
