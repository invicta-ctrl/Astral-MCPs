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
      if ($r.StatusCode -ne 200) { $failures += "$($srv.id) returned HTTP $($r.StatusCode)" }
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

Write-Host "=== 2. Scheduled Task, Manifest & ai-sessions Checks ==="
$watchTask = Get-ScheduledTask -TaskName 'Astral Cortex Ingest Watch' -ErrorAction SilentlyContinue
if ($watchTask) {
  $info = Get-ScheduledTaskInfo -TaskName 'Astral Cortex Ingest Watch'
  Write-Host "[OK] Task 'Astral Cortex Ingest Watch': State=$($watchTask.State), LastResult=$($info.LastTaskResult)"
} else {
  Write-Host "[WARN] Task 'Astral Cortex Ingest Watch' not registered yet"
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

Write-Host "=== 3. Public-Repo Tracked-File Safety Audit ==="
$forbiddenPathRe = '(^|/)(ai-sessions/|ingest-cursors\.json|cloudflared.*\.yml|\.env(\.|$))|\.(jsonl|bak-[0-9T-]+)$'
$forbiddenPatterns = @('[A-Za-z]:\\Users\\(?!<user>|example|runner|test)[A-Za-z0-9._-]+')
if ($env:ASTRAL_AUDIT_EXTRA_TERMS) {
  foreach ($term in ($env:ASTRAL_AUDIT_EXTRA_TERMS -split ';')) {
    $trimmed = $term.Trim()
    if ($trimmed) { $forbiddenPatterns += [regex]::Escape($trimmed) }
  }
}
$forbiddenContentRe = ($forbiddenPatterns -join '|')

foreach ($repoName in @('cortex', 'router', 'mcps')) {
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
