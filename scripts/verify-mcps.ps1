$ErrorActionPreference = 'Stop'
$registry = Get-Content (Join-Path $PSScriptRoot '..\manifests\mcp-registry.json') -Raw | ConvertFrom-Json
$rows = foreach ($srv in $registry.servers) {
  $exists = Test-Path $srv.repoPath
  $health = 'n/a'
  if ($srv.healthUrl) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri $srv.healthUrl -TimeoutSec 3
      $health = "HTTP $($r.StatusCode)"
    } catch {
      $health = "ERR: $($_.Exception.Message)"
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
