# Astral MCPs Governance (`AGENTS.md`)

**Repository Root:** `D:\Documents\Projects\Astral\mcps\`  
**Remote:** `https://github.com/invicta-ctrl/Astral-MCPs`  
**Role:** Indexed catalog, registry manifest (`manifests/mcp-registry.json`), launch scripts, and health verification control layer ONLY.

## Strict 1-Active-Worktree Policy
1. At most **1 active secondary worktree** may exist under `mcps/worktrees/` at any time.
2. On branch merge or task completion, record the merged commit SHA in `ARCHIVE-INDEX.md`, run `git worktree remove <path>` and `git worktree prune`, and verify `git worktree list` shows strictly `main`.

## Catalog-Only Boundary
- Never duplicate `router/`, `cortex/`, `contracts/`, or `bridge/` source code inside `mcps/`. Each service lives in its own independent Git repo under `D:\Documents\Projects\Astral\`.
- Never commit `.env*`, `cloudflared*.yml`, tunnel UUIDs, tokens, or personal machine paths.
