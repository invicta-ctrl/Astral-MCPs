# Astral MCPs (`D:\Documents\Projects\Astral\mcps`)

Consolidated Astral MCP ecosystem repository (`invicta-ctrl/Astral-MCPs`) housing `router/`, `cortex/`, `contracts/`, `manifests/`, and `scripts/`.
`astral-bridge` lives separately as a standalone private repository at `D:\Documents\Projects\Astral\bridge\` (`invicta-ctrl/Astral-Bridge`).
Live runtime state remains safely outside Git in `%LOCALAPPDATA%\Astral*`.

## Components
- **`router/`** (`astral-router`): Skill router, `custom/` drop-in skills pack, and MCP proxy (HTTP `:8791` / stdio)
- **`cortex/`** (`astral-cortex`): Local-first cryptographic memory engine (`dist/src/cli.js mcp`, `dist/src/cli.js ipc`, `cortex://` MCP resources)
- **`contracts/`**: Frozen `v1.2.0` shared integration contract (`CORTEX_CONTRACT.md`, JSON schemas, MCP tool catalog)
- **`manifests/` & `scripts/`**: Registry manifest, health verifier (`verify-mcps.ps1`), and launch wrappers

## Local Overrides
Set `ASTRAL_BRIDGE_DIR` (defaults to `D:/Documents/Projects/Astral/bridge`) and optional semicolon-separated `ASTRAL_EXTRA_ALLOW_ROOTS` in your local environment instead of hardcoding machine-specific paths in tracked files.

## Claude Code / Claude Desktop MCP Snippet (Ready-to-Paste)
```json
"astral-router": {
  "command": "bun",
  "args": ["run", "D:/Documents/Projects/Astral/mcps/router/server.ts"]
},
"astral-cortex": {
  "command": "node",
  "args": ["D:/Documents/Projects/Astral/mcps/cortex/dist/src/cli.js", "mcp"],
  "env": {
    "ASTRAL_ROUTER_MODE": "auto"
  }
}
```
