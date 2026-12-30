# Astral Infrastructure Archive Index (`ARCHIVE-INDEX.md`)

Tracks all active Astral repositories under `${ASTRAL_ROOT}` (zero root `.git`), verified `main` SHAs, local-only runtime storage, and removed obsolete local copies.

## Active Independent Repositories (`${ASTRAL_ROOT}/`)
| Repo Dir | GitHub Repo | Verified `main` SHA | Role |
| :--- | :--- | :--- | :--- |
| `mcps/` | `invicta-ctrl/Astral-MCPs` | `main` (this repo) | Indexed catalog, registry manifest & launch/health control layer |
| `router/` | `invicta-ctrl/Astral-Router` | `2c2b118` | Skill router (24 packs / 2,492 skills, fixed 5-tier hierarchy, zero-empty-route, deterministic differentiation, v6 hook cache & fast path), priority-prepended bus hook, backend delta, UCB1/epsilon job bandit, `idleTtlMs` proxy reaping, `verify_math` & MCPFS |
| `cortex/` | `invicta-ctrl/Astral-Cortex` | `0d2e2c2` | Local-first cryptographic memory engine (`v1.2.0` + `v1.2.1`), streaming zip/rar unpacker, switchable `OneAtATime` jobs, CPU-only subprocess ONNX `int8` embeddings, Option A tagger, 2-hop recursive learning, `reorg-guard` & `eval-golden` |
| `contracts/` | `invicta-ctrl/Astral-Contracts` | `0973374` | Frozen `v1.2.0` + additive `v1.2.1` shared contract & JSON schemas |
| `bridge/` | `invicta-ctrl/Astral-Bridge` (private) | `4c1f092` | Standalone PC workspace, AB-002 `gitOps` (Astral Suite retired), persistent `routerProxy` & REA proxies with ring-buffer adaptive circuit breakers, `cortex_call` & `memory_checkpoint` |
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
