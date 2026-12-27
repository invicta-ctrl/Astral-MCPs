# Astral Cortex

Clean-room, local-first, cryptographic living-files memory engine for the Astral ecosystem.

## Architecture
- `src/types.ts` & `src/config.ts` — Frozen v1.0.0 contract types (`D:\Documents\Projects\Astral\contracts\`) and canonical env vars (`ASTRAL_CORTEX_HOME`, `ASTRAL_CORTEX_VAULT`, `ASTRAL_CORTEX_DB`, `ASTRAL_CORTEX_KEY_REF`, `ASTRAL_ROUTER_MODE`, `ASTRAL_BRIDGE_NODE`, `ASTRAL_MEMORIA_URL`).
- `src/ledger/` — Append-only 3-way authorship-partitioned NDJSON ledger (`engrams_self.ndjson`, `engrams_ai.ndjson`, `engrams_other.ndjson`), ULID `eng_*` IDs, salted SHA-256 hash chain, immutable `version_of`, local cryptographic redaction, and Windows DPAPI / Credential Manager encryption-at-rest hook.
- `src/ingest/` — Official `.zip` and `.rar` unpacker for ChatGPT, Claude, and Gemini exports; deterministic regex + Shannon entropy secret scrubber (`[REDACTED:<TYPE>:<prefix>]`) before disk write; hard 3-way `author_role` separation + `pasted_mixed` (>500 words) guard.
- `src/index/` — Zero-AI SQLite (`node:sqlite`) multi-layer index stored strictly outside Git and outside the Markdown vault (`%LOCALAPPDATA%\Astral\Cortex\index\cortex.sqlite`): FTS5 BM25 (title 5x, self 1.3x), chronological B-tree, metadata/project filing, typed `synapses` graph (`authored`, `provenance`, `inferred`), and pluggable local ONNX/CUDA/DirectML/CPU embedding interface with seamless FTS5 fallback.
- `src/proofs/` — Binary SHA-256 Merkle root batching + OpenTimestamps (`.ots`) anchoring with zero content upload.
- `src/folio/` — Autonomous filing schema (closed-vocabulary intents + `abstain`, project folder threshold `>= 3`), Living File Folios (`fol_<slug>` -> `05-Folio/`), strict inline citation (`[^eng_...]`) & `self` section segregation verifier, and deterministic `status: stale` flagging.
- `src/mcp/` — Universal local stdio MCP server with 4 tool groups, global fail-closed kill switch (`reading_off`), 3-tier per-client permissions (`read | suggest | write`), `agent_audit` ("Given to Agents"), HITL staged `Proposals`, and `cortex://` MCP Resources (`<2s` SLA for `mcpfs`).

## Quickstart
```bash
npm install
npm run build
npm test
```
