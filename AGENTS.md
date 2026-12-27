# Astral MCPs Governance (`AGENTS.md`)

**Repository Root:** `D:\Documents\Projects\Astral\mcps\`  
**Remote:** `https://github.com/invicta-ctrl/Astral-MCPs`  
**Scope:** Consolidated Astral MCP repository containing `router/`, `cortex/`, `contracts/`, `manifests/`, and `scripts/`.

## Strict 1-Active-Worktree Policy
1. **Maximum 1 active worktree:** At any time, at most **one** secondary Git worktree may exist under `mcps/worktrees/` (in addition to `main`).
2. **Mandatory cleanup on completion:** Immediately after a branch merges into `main` or a task finishes:
   - Record the merged commit SHA and one-line summary in `ARCHIVE-INDEX.md`.
   - Run `git worktree remove <path>` followed by `git worktree prune`.
   - Verify `git worktree list` shows strictly `main` with zero dangling worktrees.
3. **Top-level workspace hygiene:** `D:\Documents\Projects\Astral\` contains only `mcps/`, `bridge/`, `memoria/`, `STATUS-AGY.md`, and `STATUS-CLAUDE.md`, with NO root `.git` directory.

## Boundaries & Contracts
- **Strict Write Boundary:** Never create, edit, move, or delete anything inside `D:\Documents\Projects\Astral\memoria\`, `D:\Documents\Astral Knowledge Vault\`, `%LOCALAPPDATA%\Astral*` live user data, or `~/.claude*`.
- **Frozen Shared Contract:** `contracts/CORTEX_CONTRACT.md` (`v1.2.0 FROZEN`) is read-only law for both `cortex/` and `memoria/`.
- **Security:** Never track `.env*`, `cloudflared*.yml`, tunnel UUIDs, tokens, or personal local paths. Cortex Desktop <-> Memoria IPC runs strictly over local newline-delimited JSON-RPC (`cortex ipc` child-process `stdio` or Windows Named Pipe `\\.\pipe\astral-cortex-ipc`) — zero open localhost TCP ports.
- **Naming:** Use `folio` everywhere; never use forbidden legacy tool names in paths, filenames, or shell commands.
