param(
  [switch]$Http
)
$ErrorActionPreference = 'Stop'
$root = if ($env:ASTRAL_BRIDGE_DIR) { $env:ASTRAL_BRIDGE_DIR } else { 'D:\Documents\Projects\Astral\bridge' }
if ($Http) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$root\start-remote.ps1" -Tunnel
} else {
  $extraArgs = @()
  if ($env:ASTRAL_EXTRA_ALLOW_ROOTS) {
    foreach ($r in ($env:ASTRAL_EXTRA_ALLOW_ROOTS -split ';')) {
      if ($r.Trim()) { $extraArgs += @('--allow-root', $r.Trim()) }
    }
  }
  & bun "--env-file=$root/.env" run "$root/server.ts" `
    --root 'D:\Documents\Projects' `
    --allow-root 'D:\Documents\Projects' `
    --allow-root 'D:\Documents\Projects\Astral\mcps' `
    @extraArgs `
    --tool-mode full --write workspace --bash full
}
