# Astral MCPs — Catalog & Registry Control Layer

The lightweight **indexed catalog, registry manifest, launch wrappers, and health verification control layer** for the **Astral Ecosystem** (`invicta-ctrl/Astral-MCPs`). Each Astral service lives in its own independent Git repository so auto-updaters (`update.ps1`), webhooks, and CI stay cleanly isolated.

## How the Astral Ecosystem Fits Together

```text
   +---------------------------------------------------------------+
   |  Astral MCPs (this repo: invicta-ctrl/Astral-MCPs)            |
   |  - Indexed catalog, registry manifest & launch/health control |
   +--------+------------------------+--------------------+--------+
            |                        |                    |
            v                        v                    v
   +-----------------+    +---------------------+   +--------------------+
   | Astral Router   |--->| Astral Cortex       |   | Astral Bridge      |
   | (skills + proxy)|    | (3-way ledger, FTS5)|   | (PRIVATE PC mesh)  |
   +-----------------+    +----------+----------+   +--------------------+
                                     | governed by Astral-Contracts (v1.2.0)
                                     | Desktop: cortex ipc (stdio, 0 TCP ports)
                                     v
                          +---------------------+
                          | Memoria (PWA/Worker |
                          | + 3D Neural Spine)  |
                          +---------------------+
```

## Indexed Repositories
- **[Astral Router](https://github.com/invicta-ctrl/Astral-Router)** (`D:\Documents\Projects\Astral\router`) — Zero-LLM skill router, drop-in `custom/` skills, unified memory proxy, and Scenario B auto-ingest.
- **[Astral Cortex](https://github.com/invicta-ctrl/Astral-Cortex)** (`D:\Documents\Projects\Astral\cortex`) — Local-first cryptographic memory engine (3-way `self | ai | other` ledger, Two Shelves `kept | saved`, zero-AI SQLite FTS5, Living Folios, `.ots` Merkle proofs, `cortex ipc`).
- **[Astral Contracts](https://github.com/invicta-ctrl/Astral-Contracts)** (`D:\Documents\Projects\Astral\contracts`) — Frozen `v1.2.0` shared integration contract (`CORTEX_CONTRACT.md`, JSON schemas, `mcp/tools.json`).
- **[Memoria](https://github.com/invicta-ctrl/Memoria)** (`D:\Documents\Projects\Astral\memoria`) — Visual & capture front end (PWA + Cloudflare Worker + Desktop 3D Neural Spine).
- **Astral Bridge** (`invicta-ctrl/Astral-Bridge`, **PRIVATE**, `D:\Documents\Projects\Astral\bridge`) — Private PC workspace & REA bridge.

## Usage
```powershell
# Verify all registered Astral MCP repos, Cortex health, scheduled task & public-repo safety
.\scripts\verify-mcps.ps1

# Set up zero-token unified AI sessions (Claude Code, Gemini CLI, Antigravity)
.\scripts\setup-sessions.ps1 -DryRun
.\scripts\setup-sessions.ps1 -Apply

# Launch individual stdio/HTTP servers
.\scripts\launch-router.ps1
.\scripts\launch-cortex.ps1
.\scripts\launch-bridge.ps1
```

See `..\cortex\docs\SESSION-ADAPTERS.md` for the `SessionAdapter` contract, Codex `v1.3.0` blueprint, and the 3-step recipe to register any new MCP in `astral-router`.

## Claude Code / Claude Desktop MCP Snippet (Ready-to-Paste)
```json
"astral-router": {
  "command": "bun",
  "args": ["run", "D:/Documents/Projects/Astral/router/server.ts"]
},
"astral-cortex": {
  "command": "node",
  "args": ["D:/Documents/Projects/Astral/cortex/dist/src/cli.js", "mcp"],
  "env": {
    "ASTRAL_ROUTER_MODE": "auto"
  }
}
```

See [SECURITY.md](SECURITY.md) and [AGENTS.md](AGENTS.md).
