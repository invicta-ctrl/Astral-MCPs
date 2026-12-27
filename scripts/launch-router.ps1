param(
  [switch]$Http
)
$ErrorActionPreference = 'Stop'
$root = 'D:\Documents\Projects\Astral\mcps\router'
if ($Http) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$root\start-remote.ps1" -Tunnel
} else {
  & bun run "$root/server.ts"
}
