$ErrorActionPreference = 'Stop'
$astralRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$registry = Get-Content (Join-Path $PSScriptRoot '..\manifests\mcp-registry.json') -Raw | ConvertFrom-Json
$failures = @()

Write-Host "=== 1. MCP Server & HTTP Health ==="
$rows = foreach ($srv in $registry.servers) {
  $resolvedRepoPath = ([string]$srv.repoPath).Replace('${ASTRAL_ROOT}', $astralRoot.Path).Replace('/', '\')
  $exists = Test-Path $resolvedRepoPath
  if (-not $exists) { $failures += "Missing repo: $resolvedRepoPath" }
  $health = 'n/a'
  if ($srv.healthUrl) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri $srv.healthUrl -TimeoutSec 3
      $health = "HTTP $($r.StatusCode)"
      if ($r.StatusCode -ne 200) {
        $failures += "$($srv.id) returned HTTP $($r.StatusCode)"
      } elseif ($srv.id -eq 'astral-bridge') {
        $bj = $r.Content | ConvertFrom-Json
        if ($null -eq $bj.router_proxy) {
          $failures += "astral-bridge /health missing router_proxy status"
        } else {
          $health = "HTTP 200 (router_proxy=ready)"
        }
      }
    } catch {
      $health = "ERR: $($_.Exception.Message)"
      $failures += "$($srv.id) health check failed: $($_.Exception.Message)"
    }
  } elseif ($srv.id -eq 'astral-cortex') {
    $cli = Join-Path $resolvedRepoPath $srv.entry
    if (Test-Path $cli) {
      try {
        $st = (& node $cli status) | ConvertFrom-Json
        $ver = (& node $cli verify) | ConvertFrom-Json
        if ($ver.all_valid) {
          $health = "CLI OK (engrams=$($st.counts.total), chains=valid)"
        } else {
          $health = "ERR: invalid chain"
          $failures += "astral-cortex verify failed"
        }
      } catch {
        $health = "ERR: $($_.Exception.Message)"
        $failures += "astral-cortex CLI check failed: $($_.Exception.Message)"
      }
    } else {
      $health = "ERR: CLI not built"
      $failures += "astral-cortex CLI missing: $cli"
    }
  }
  [PSCustomObject]@{
    Id = $srv.id
    RepoExists = $exists
    Health = $health
    Task = $srv.scheduledTask
  }
}
$rows | Format-Table -AutoSize

Write-Host "=== 2. Scheduled Tasks, Audit, Telemetry & ai-sessions Checks ==="
$watchTask = Get-ScheduledTask -TaskName 'Astral Cortex Ingest Watch' -ErrorAction SilentlyContinue
if ($watchTask) {
  $info = Get-ScheduledTaskInfo -TaskName 'Astral Cortex Ingest Watch'
  if ([string]$watchTask.State -eq 'Disabled') {
    Write-Host "[OK] Legacy task 'Astral Cortex Ingest Watch': Disabled (consolidated into resident watchdog)"
  } else {
    Write-Host "[WARN] Legacy task 'Astral Cortex Ingest Watch': State=$($watchTask.State), LastResult=$($info.LastTaskResult) (expected Disabled)"
  }
} else {
  Write-Host "[OK] Legacy task 'Astral Cortex Ingest Watch' removed (consolidated into resident watchdog)"
}

$guardTask = Get-ScheduledTask -TaskName 'Astral Watchdog Heartbeat Guard' -ErrorAction SilentlyContinue
if ($guardTask) {
  $gInfo = Get-ScheduledTaskInfo -TaskName 'Astral Watchdog Heartbeat Guard'
  Write-Host "[OK] Task 'Astral Watchdog Heartbeat Guard': State=$($guardTask.State), LastResult=$($gInfo.LastTaskResult)"
} else {
  Write-Host "[WARN] Task 'Astral Watchdog Heartbeat Guard' is not registered"
}

$wdTask = Get-ScheduledTask -TaskName 'Astral Telemetry Watchdog' -ErrorAction SilentlyContinue
if ($wdTask) {
  $wdInfo = Get-ScheduledTaskInfo -TaskName 'Astral Telemetry Watchdog'
  Write-Host "[OK] Task 'Astral Telemetry Watchdog': State=$($wdTask.State), LastResult=$($wdInfo.LastTaskResult)"
} else {
  $failures += "Task 'Astral Telemetry Watchdog' is not registered"
}

$heartbeatFile = Join-Path $astralRoot 'ai-sessions\state\watchdog.heartbeat'
if (Test-Path -LiteralPath $heartbeatFile) {
  try {
    $hb = Get-Content -LiteralPath $heartbeatFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $hbAgeSec = [math]::Round(($nowMs - [int64]$hb.ts) / 1000.0, 1)
    if ($hbAgeSec -gt 300) {
      $failures += "watchdog.heartbeat is stale (${hbAgeSec}s old, limit 300s)"
    } else {
      $hbProc = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$hb.pid)" -ErrorAction SilentlyContinue
      if (-not $hbProc -or $hbProc.Name -ne 'node.exe' -or ($hbProc.CommandLine -notlike '*astral-watchdog.mjs*')) {
        $failures += "watchdog.heartbeat PID $($hb.pid) is not a running astral-watchdog.mjs node process"
      } else {
        Write-Host "[OK] watchdog.heartbeat fresh (pid=$($hb.pid), age=${hbAgeSec}s, rss=$($hb.rss_mb)MB)"
      }
    }
  } catch {
    $failures += "watchdog.heartbeat unreadable: $($_.Exception.Message)"
  }
} else {
  $failures += "ai-sessions/state/watchdog.heartbeat is missing"
}

$cortexCliPath = Join-Path $astralRoot 'cortex\dist\src\cli.js'
if (Test-Path $cortexCliPath) {
  $auditRaw = & node $cortexCliPath audit
  if ($LASTEXITCODE -ne 0) {
    $failures += "cortex audit reported issues"
  } else {
    $auditObj = $auditRaw | ConvertFrom-Json
    Write-Host "[OK] cortex audit: accuracy_ok=$($auditObj.accuracy_ok), tracked=$($auditObj.files_tracked), subagents=$($auditObj.subagents_tracked), issues=$($auditObj.issues.Count)"
  }
  $maintRaw = & node $cortexCliPath maintain
  if ($LASTEXITCODE -ne 0) {
    $failures += "cortex maintain reported SQLite integrity failure"
  } else {
    $maintObj = $maintRaw | ConvertFrom-Json
    $walB = if ($null -ne $maintObj.wal_bytes_after) { $maintObj.wal_bytes_after } else { $maintObj.wal_bytes }
    $artC = if ($null -ne $maintObj.artifacts_count) { $maintObj.artifacts_count } else { $maintObj.artifact_count }
    Write-Host "[OK] cortex maintain: quick_check=$($maintObj.quick_check.ok), db=$([math]::Round($maintObj.db_bytes / 1MB, 1))MB, wal=$([math]::Round($walB / 1KB, 1))KB, artifacts=$artC"
  }
  $engineUrl = "file:///$($astralRoot.Path.Replace('\','/'))/cortex/dist/src/engine.js"
  $mcpfsScript = "import { CortexEngine } from '$engineUrl'; const e = new CortexEngine(); try { const r = e.policy.readResource({ client_id: 'verify', tier: 'read' }, 'cortex://projects'); if (!r.ok || !r.data) process.exit(2); const p = JSON.parse(r.data.text); if (!Array.isArray(p.projects)) process.exit(3); console.log('projects=' + p.projects.length); } finally { e.close(); }"
  $mcpfsCheck = & node --input-type=module -e $mcpfsScript
  if ($LASTEXITCODE -ne 0) {
    $failures += "MCPFS cortex://projects resource check failed"
  } else {
    Write-Host "[OK] MCPFS cortex://projects readable ($mcpfsCheck)"
  }
}

$routerDirPath = Join-Path $astralRoot 'router'
if (Test-Path (Join-Path $routerDirPath 'src\math\verifyMath.ts')) {
  $mathMod = "$($routerDirPath.Replace('\','/'))/src/math/verifyMath.ts"
  $mathScript = "import { verifyMath } from '$mathMod'; const r = verifyMath({ expression: 'sqrt(9) + 2^3', expected: 11, convert: { value: 1000, from: 'mm', to: 'm' } }); if (!r.ok || r.computed !== 11 || r.conversion?.converted !== 1) process.exit(2); console.log('ok computed=' + r.computed + ' conv=' + r.conversion.converted + r.conversion.to);"
  $mathOut = & bun -e $mathScript
  if ($LASTEXITCODE -ne 0) {
    $failures += "router verify_math self-test failed"
  } else {
    Write-Host "[OK] router verify_math self-test ($mathOut)"
  }
}

$telemetryLatest = Join-Path $astralRoot 'ai-sessions\state\telemetry-latest.json'
if (Test-Path $telemetryLatest) {
  $tItem = Get-Item $telemetryLatest
  $ageMin = [math]::Round(((Get-Date) - $tItem.LastWriteTime).TotalMinutes, 1)
  if ($ageMin -gt 5) {
    $failures += "telemetry-latest.json is stale (${ageMin}m old)"
  } else {
    Write-Host "[OK] telemetry-latest.json fresh (age=${ageMin}m, size=$($tItem.Length) bytes)"
  }
} else {
  $failures += "ai-sessions/state/telemetry-latest.json is missing"
}

$manifestPath = Join-Path $astralRoot 'router\tool-manifest.json'
if (Test-Path $manifestPath) {
  $mItem = Get-Item $manifestPath
  Write-Host "[OK] tool-manifest.json present (size=$($mItem.Length) bytes, updated=$($mItem.LastWriteTime.ToString('s')))"
} else {
  $failures += "router/tool-manifest.json is missing"
}

$aiSessionsGit = Join-Path $astralRoot 'ai-sessions\.git'
if (Test-Path $aiSessionsGit) {
  $failures += "Forbidden .git found inside ai-sessions/"
} else {
  Write-Host "[OK] Zero .git inside ai-sessions/"
}

# Check configured always-on Cloudflare Workers (derived from local .env / watchdog.env; zero hardcoded domains)
$cloudHealthUrls = @()
foreach ($cfgPath in @(
  (Join-Path $astralRoot 'bridge\.env'),
  (Join-Path $astralRoot 'router\.env'),
  (Join-Path $astralRoot 'ai-sessions\state\watchdog.env')
)) {
  if (Test-Path $cfgPath) {
    foreach ($line in Get-Content $cfgPath) {
      if ($line -match '^\s*(ASTRAL_ROUTER_PUBLIC_HOST|ASTRAL_BRIDGE_PUBLIC_HOST|HUB_PUBLIC_HOST)\s*=\s*(\S+)\s*$') {
        $cloudHealthUrls += "https://$($Matches[2].Trim('"').Trim("'"))/health"
      } elseif ($line -match '^\s*(ASTRAL_CORTEX_CLOUD_URL|ASTRAL_ROUTER_CLOUD_URL)\s*=\s*(\S+)\s*$') {
        $cloudHealthUrls += "$($Matches[2].Trim('"').Trim("'").TrimEnd('/'))/health"
      }
    }
  }
}
foreach ($cw in ($cloudHealthUrls | Sort-Object -Unique)) {
  try {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri $cw -TimeoutSec 6
    if ($resp.StatusCode -eq 200) {
      Write-Host "[OK] Cloud Worker $cw -> HTTP 200"
    } else {
      $failures += "Cloud Worker $cw returned HTTP $($resp.StatusCode)"
    }
  } catch {
    $failures += "Cloud Worker $cw check failed: $($_.Exception.Message)"
  }
}

Write-Host "=== 3. Public-Repo Tracked-File Safety Audit ==="
$forbiddenPathRe = '(^|/)(ai-sessions/|ingest-cursors\.json|cloudflared.*\.yml|\.env(\.(?!example$)|$))|\.(jsonl|bak-[0-9T-]+)$'
$forbiddenPatterns = @('[A-Za-z]:\\Users\\(?!<user>|example|runner|test)[A-Za-z0-9._-]+')
if ($env:ASTRAL_AUDIT_EXTRA_TERMS) {
  foreach ($term in ($env:ASTRAL_AUDIT_EXTRA_TERMS -split ';')) {
    $trimmed = $term.Trim()
    if ($trimmed) { $forbiddenPatterns += [regex]::Escape($trimmed) }
  }
}
$forbiddenContentRe = ($forbiddenPatterns -join '|')

foreach ($repoName in @('cortex', 'router', 'mcps', 'contracts')) {
  $repoDir = Join-Path $astralRoot $repoName
  if (-not (Test-Path (Join-Path $repoDir '.git'))) { continue }
  $tracked = & git -C $repoDir ls-files
  $staged = & git -C $repoDir diff --cached --name-only
  $files = @($tracked) + @($staged) | Where-Object { $_ } | Sort-Object -Unique
  $badFiles = @()
  $badContent = @()
  foreach ($f in $files) {
    if ($f -match $forbiddenPathRe) {
      $badFiles += $f
      continue
    }
    $full = Join-Path $repoDir $f
    if ((Test-Path $full) -and $f -notmatch '\.(png|jpg|jpeg|gif|ico|zip|rar|sqlite|db|lock)$') {
      $raw = Get-Content -Path $full -Raw -ErrorAction SilentlyContinue
      if ($raw -and ($raw -match $forbiddenContentRe)) {
        $badContent += $f
      }
    }
  }
  if ($badFiles.Count -gt 0) {
    $failures += "$repoName has forbidden tracked/staged files: $($badFiles -join ', ')"
  }
  if ($badContent.Count -gt 0) {
    $failures += "$repoName has personal path/content in tracked files: $($badContent -join ', ')"
  }
  if ($badFiles.Count -eq 0 -and $badContent.Count -eq 0) {
    Write-Host "[OK] $repoName public-repo safety audit clean ($($files.Count) files checked)"
  }
}

if ($failures.Count -gt 0) {
  Write-Host "`n=== VERIFY FAILED ===" -ForegroundColor Red
  foreach ($f in $failures) { Write-Host " - $f" -ForegroundColor Red }
  exit 1
}

Write-Host "`n=== ALL CHECKS PASSED ===" -ForegroundColor Green
