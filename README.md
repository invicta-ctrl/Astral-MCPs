# Astral MCPs

Local-first AI routing, cryptographic personal memory, and frozen integration contracts for the **Astral Ecosystem**.

## How the Astral Ecosystem Fits Together

```text
   +-------------------------------------------------------------+
   |   AI Clients (Claude, Antigravity, Cursor, Local Scripts)   |
   +------------------------------+------------------------------+
                                  | MCP (stdio / OAuth HTTP)
                                  v
   +-------------------------------------------------------------+
   |  Astral Router (mcps/router/)                               |
   |  - Deterministic skill routing + drop-in custom/ skills     |
   |  - Unified memory proxy + fail-safe Scenario B auto-ingest  |
   +--------------+-------------------------------+--------------+
                  | MCP / mcpfs                   | Private Node Mesh
                  v                               v
   +-------------------------------+   +-------------------------+
   |  Astral Cortex (mcps/cortex/) |   | Astral Bridge (PRIVATE) |
   |  - 3-way ledger (self/ai/oth) |   | invicta-ctrl/           |
   |  - Two Shelves: kept | saved  |   | Astral-Bridge           |
   |  - Zero-AI SQLite FTS5 + .ots |   +-------------------------+
   +--------------+----------------+
                  | cortex ipc (local stdio JSON-RPC, 0 TCP ports)
                  | governed by mcps/contracts/ (v1.2.0 FROZEN)
                  v
   +-------------------------------------------------------------+
   |  Memoria (invicta-ctrl/Memoria)                             |
   |  - PWA + Cloudflare Worker + Desktop 3D Neural Spine        |
   |  - Renders `kept` memories & owner-only proposal approvals  |
   +-------------------------------------------------------------+
```

## What Each Component Achieves
- **[`router/`](router/README.md) (`astral-router`)** — *Decides.* Routes tasks to non-competing skills (including drop-in `router/custom/<skill>/SKILL.md` skills), proxies MCP servers, and unifies memory calls into Astral Cortex.
- **[`cortex/`](cortex/README.md) (`astral-cortex`)** — *Remembers.* Clean-room, local-first, cryptographic memory engine with append-only SHA-256 hash-chained NDJSON partitions, zero-AI SQLite FTS5 search, OpenTimestamps (`.ots`) Merkle proofs, Living Folios, and `cortex://` MCP resources.
- **[`contracts/`](contracts/README.md)** — *Aligns.* The frozen **`v1.2.0`** integration contract (`CORTEX_CONTRACT.md`, JSON schemas, and MCP tool catalog) treated as read-only law by both `astral-cortex` and `Memoria`.
- **[`manifests/`](manifests/mcp-registry.json) & `scripts/`** — Launch wrappers and health verification (`scripts/verify-mcps.ps1`).

## How They Work in Sync
- **Scenario A — Explicit Research Save (`cortex_save_research`):** Tell any connected agent *"research this and save it"*. Cortex scrubs secrets before disk write, splits your prompt (`self`) from AI research (`ai`) linked by a `provenance` synapse, saves both to the **`kept`** shelf, flags matching Living Folios as `stale`, and stages a cited proposal for owner approval.
- **Scenario B — Auto-Ingest (`cortex_ingest_session`):** Conversations brokered through Astral Router (or `cortex ingest-hook`) are deduplicated idempotently and captured in the background onto the **`saved`** shelf—instantly searchable across all tools in milliseconds, without cluttering Memoria's 3D Brainstem graph (`kept` by default).
- **PC-On vs. PC-Off:** On desktop, Memoria talks directly to `cortex ipc` over local child-process `stdio` (zero open TCP ports). On mobile/PC-off, Memoria runs on Cloudflare Workers + Durable Objects against the exact same `v1.2.0` contract.

## Security & Zero-AI Guarantees
- **100% Zero-AI Capable:** Set `ASTRAL_ROUTER_MODE=off` and every search, chronological lookup, graph traversal, and proof check still runs locally in `<200 ms` with zero network calls.
- **Strict Authorship Separation:** `self`, `ai`, and `other` live in separate append-only NDJSON partitions; `self` Folio sections reject `ai` citations.
- **Fail-Closed Kill Switches:** `reading_off` and `writing_off` immediately deny all MCP reads/writes with zero fallback leakage, logged to `agent_audit`.
- **Zero Secrets in Git:** Runtime databases, `.env`, and `cloudflared*.yml` stay strictly outside Git in `%LOCALAPPDATA%\Astral*`. See [SECURITY.md](SECURITY.md).

## Quickstart
```bash
# 1. Build & test Astral Cortex (Node >= 22.13)
cd cortex && npm ci && npm test

# 2. Install & test Astral Router (Bun >= 1.2)
cd ../router && bun install --frozen-lockfile && bun test src/cortex-and-custom.test.ts
```

## Local Overrides
Set `ASTRAL_BRIDGE_DIR` (defaults to `D:/Documents/Projects/Astral/bridge`) and optional semicolon-separated `ASTRAL_EXTRA_ALLOW_ROOTS` in your local environment rather than editing tracked config files.
