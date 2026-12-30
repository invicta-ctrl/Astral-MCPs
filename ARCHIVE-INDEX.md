# Astral Infrastructure Archive Index (`ARCHIVE-INDEX.md`)

Tracks all active Astral repositories under `${ASTRAL_ROOT}` (zero root `.git`), verified `main` SHAs, local-only runtime storage, and removed obsolete local copies.

## Active Independent Repositories (`${ASTRAL_ROOT}/`)
| Repo Dir | GitHub Repo | Verified `main` SHA | Role |
| :--- | :--- | :--- | :--- |
| `mcps/` | `invicta-ctrl/Astral-MCPs` | `main` (this repo) | Indexed catalog, registry manifest & launch/health control layer |
| `router/` | `invicta-ctrl/Astral-Router` | `b58b1aa` | Skill router, authed remote unlock, Inter-Agent Bus, `verify_math`, incremental learn cache, MCPFS & MCP proxy |
| `cortex/` | `invicta-ctrl/Astral-Cortex` | `09af3b1` | Local-first cryptographic memory engine (`v1.2.0` + `v1.2.1`), tuned SQLite/LRU cache, `<1 KB` artifact pointers, MCPFS & `maintain` CLI |
| `contracts/` | `invicta-ctrl/Astral-Contracts` | `0973374` | Frozen `v1.2.0` + additive `v1.2.1` shared contract & JSON schemas |
| `bridge/` | `invicta-ctrl/Astral-Bridge` (private) | `7e60fb9` | Standalone PC workspace, persistent `routerProxy` pool, `cortex_call`, `memory_checkpoint`, auto-artifact hooks & REA bridge |
| `memoria/` | `invicta-ctrl/Memoria` | tracked separately | PWA, Cloudflare Worker & Desktop 3D Neural Spine |

## Local-Only Runtime Storage (Strictly Outside Git)
- `${ASTRAL_ROOT}/ai-sessions/` — local-only runtime folder outside all `.git` repositories and cloud drives:
  - `cortex-home/` — Cortex append-only cryptographic ledger & OpenTimestamps proofs
  - `state/` — incremental cursors (`ingest-cursors.json`), local `accounts.json` (`accounts.example.json`), telemetry (`telemetry-latest.json`, `telemetry-local.json`, `telemetry.jsonl`), and rotated `ingest-watch.log`
  - `bus/` — local Inter-Agent Bus SQLite store (`bus.sqlite`, WAL + secret scrubbing)
  - `artifacts/` — watched local directory for `<1 KB` auto-indexed artifact pointers
  - `handoffs/` — zero-LLM per-project checkpoints (`<slug>.json`) with owner slot lock leases
  - `digests/` — zero-LLM compact rollups (`sessions-index.json`, `project-activity.md`, `tool-friction.md`, `handoff-pack.md`, `workspace-index.md`)
  - `archive/` — cold folder for optional rotated raw archives
- `%LOCALAPPDATA%\Astral\Cortex\index\` — rebuildable SQLite FTS5 index (never inside Git or cloud-synced folders)

## Removed Obsolete Copies
- `D:\Download\Astral-Bridge`, `D:\Download\astral-router-next`, `D:\Download\MCPFS` (all removed)
- Rolled back temporary `mcps/{router,cortex,contracts}` monorepo copies back into independent sibling repos (preserving all `v1.2.0` commits & tests).
