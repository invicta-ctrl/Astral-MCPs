# Astral Cortex (`mcps/cortex/`)

Clean-room, local-first, cryptographic living-files memory engine implementing [Astral Cortex Contract v1.2.0](../contracts/CORTEX_CONTRACT.md).

## Core Capabilities
- **Cryptographic Ledger (`src/ledger/`):** Append-only 3-way authorship-partitioned NDJSON (`engrams_self.ndjson`, `engrams_ai.ndjson`, `engrams_other.ndjson`), ULID `eng_*` IDs, salted SHA-256 hash chains, immutable `version_of`, local cryptographic redaction without breaking chain verification, and Windows DPAPI / AES-256-GCM at-rest hooks.
- **Two Shelves (`kept` vs `saved`):**
  - `kept`: explicit notes, `cortex_save_research` captures (Scenario A), and Living Folios (shown in Memoria's 3D Brainstem).
  - `saved`: idempotently auto-ingested sessions via `cortex_ingest_session` or `cortex ingest-hook` (Scenario B; searchable everywhere, hidden from Memoria's default 3D graph).
- **Zero-AI Multi-Layer Index (`src/index/`):** Built-in `node:sqlite` FTS5 BM25 (`title` 5x, `self` 1.3x, `kept` 1.15x), chronological B-tree, typed `synapses` graph, and pluggable local embedding hooks—degrades seamlessly to `<200 ms` zero-AI search when `ASTRAL_ROUTER_MODE=off`.
- **Living Folios (`src/folio/`):** Closed-vocabulary intent taxonomy (`abstain` supported), mandatory inline `[^eng_...]` citations, strict `self`/`ai` section segregation, and deterministic `stale` flagging.
- **Offline Proofs (`src/proofs/`):** Binary SHA-256 Merkle batching + OpenTimestamps (`.ots`) anchoring with zero content upload.
- **Universal MCP & Owner Desktop IPC (`src/mcp/`, `src/ipc/`):** Stdio MCP server + `cortex://` resources (`<2s` SLA for `mcpfs`), fail-closed `reading_off`/`writing_off` kill switches, `agent_audit` logging, and owner-only Desktop IPC (`cortex ipc` over stdio JSON-RPC 2.0, zero TCP ports) for `proposal_approve` / `proposal_reject`.

## Quickstart
```bash
npm ci
npm test
node dist/src/cli.js status
```
