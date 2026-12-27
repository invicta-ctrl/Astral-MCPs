# Astral Router (`mcps/router/`)

Fast, deterministic skill router and MCP proxy for the [Astral Ecosystem](../README.md).

## What It Does
- **Zero-LLM Skill Routing (`route_task`):** Scores installed skill packs and drop-in custom skills in milliseconds with facet-aware synergy chains and conflict suppression.
- **Drop-In Custom Skills (`custom/`):** Drop any `<skill-name>/SKILL.md` into `router/custom/` and Astral Router hot-reloads and routes it automatically—no `packs.json` edits required.
- **Unified Memory Proxy (`src/memory/register.ts`):** Routes `memory_save` and `memory_search` straight to **Astral Cortex** (`kept` / `saved` shelves), enforces fail-closed `READING_OFF` / `WRITING_OFF` / `PERMISSION_DENIED` short-circuits with zero fallback leakage, and fires non-blocking Scenario B session auto-ingest in the background.
- **Bundled MCP Proxy (`packs.json`):** Starts child MCP servers lazily on demand, using `${ASTRAL_BRIDGE_DIR}` and `${ASTRAL_EXTRA_ALLOW_ROOTS}` env overrides so no personal paths are hardcoded.

## Quickstart
```bash
bun install --frozen-lockfile
bun test src/cortex-and-custom.test.ts
ASTRAL_CORTEX_DISABLED=1 bun test src/memory/memory.test.ts src/proxy/proxy.test.ts
```
