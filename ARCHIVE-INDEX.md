# Astral Infrastructure Archive Index (`ARCHIVE-INDEX.md`)

Tracks all active Astral repositories under `${ASTRAL_ROOT}` (zero root `.git`), verified `main` SHAs, local-only runtime storage, and removed obsolete local copies.

## Active Independent Repositories (`${ASTRAL_ROOT}/`)
| Repo Dir | GitHub Repo | Verified `main` SHA | Role |
| :--- | :--- | :--- | :--- |
| `mcps/` | `invicta-ctrl/Astral-MCPs` | `main` (this repo) | Indexed catalog, registry manifest & launch/health control layer |
| `router/` | `invicta-ctrl/Astral-Router` | `7a84266` | Skill router, drop-in `custom/` skills, detached hooks & unified MCP proxy |
| `cortex/` | `invicta-ctrl/Astral-Cortex` | `ac30c85` | Local-first cryptographic memory engine (`v1.2.0`), session adapters & digests |
| `contracts/` | `invicta-ctrl/Astral-Contracts` | `b29671c` | Frozen `v1.2.0` shared contract & JSON schemas |
| `bridge/` | `invicta-ctrl/Astral-Bridge` (private) | `96e090b` | Standalone PC workspace & REA bridge |
| `memoria/` | `invicta-ctrl/Memoria` | tracked separately | PWA, Cloudflare Worker & Desktop 3D Neural Spine |

## Local-Only Runtime Storage (Strictly Outside Git)
- `${ASTRAL_ROOT}/ai-sessions/` — local-only runtime folder outside all `.git` repositories and cloud drives:
  - `cortex-home/` — Cortex append-only cryptographic ledger & OpenTimestamps proofs
  - `state/` — incremental cursors (`ingest-cursors.json`) and rotated `ingest-watch.log`
  - `digests/` — zero-LLM `< 2 KB` Markdown/JSON rollups (`sessions-index.json`, `project-activity.md`, `tool-friction.md`)
  - `archive/` — cold folder for optional rotated raw archives
- `%LOCALAPPDATA%\Astral\Cortex\index\` — rebuildable SQLite FTS5 index (never inside Git or cloud-synced folders)

## Removed Obsolete Copies
- `D:\Download\Astral-Bridge`, `D:\Download\astral-router-next`, `D:\Download\MCPFS` (all removed)
- Rolled back temporary `mcps/{router,cortex,contracts}` monorepo copies back into independent sibling repos (preserving all `v1.2.0` commits & tests).
