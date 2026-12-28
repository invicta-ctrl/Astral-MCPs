# Astral Infrastructure Archive Index (`ARCHIVE-INDEX.md`)

Tracks all active Astral repositories under `D:\Documents\Projects\Astral\` (zero root `.git`), merged worktree logs, and removed obsolete local copies.

## Active Independent Repositories (`D:\Documents\Projects\Astral\`)
| Local Path | GitHub Repo | Role |
| :--- | :--- | :--- |
| `D:\Documents\Projects\Astral\mcps` | `invicta-ctrl/Astral-MCPs` | Indexed catalog, registry manifest & launch/health control layer |
| `D:\Documents\Projects\Astral\router` | `invicta-ctrl/Astral-Router` | Skill router, drop-in `custom/` skills & unified MCP proxy |
| `D:\Documents\Projects\Astral\cortex` | `invicta-ctrl/Astral-Cortex` | Local-first cryptographic memory engine (`v1.2.0`) |
| `D:\Documents\Projects\Astral\contracts` | `invicta-ctrl/Astral-Contracts` | Frozen `v1.2.0` shared contract & JSON schemas |
| `D:\Documents\Projects\Astral\bridge` | `invicta-ctrl/Astral-Bridge` (private) | Standalone PC workspace & REA bridge |
| `D:\Documents\Projects\Astral\memoria` | `invicta-ctrl/Memoria` | PWA, Cloudflare Worker & Desktop 3D Neural Spine |

## Removed Obsolete Copies
- `D:\Download\Astral-Bridge`, `D:\Download\astral-router-next` (and `D:\Download\MCPFS` emptied)
- Rolled back temporary `mcps/{router,cortex,contracts}` monorepo copies back into independent sibling repos (preserving all `v1.2.0` commits & tests).
