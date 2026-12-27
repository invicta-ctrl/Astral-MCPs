# Astral Contracts (`mcps/contracts/`)

**Status:** **`v1.2.0 (FROZEN)`** — Read-only integration law shared by [Astral Cortex](../cortex/README.md) (provider) and [Memoria](https://github.com/invicta-ctrl/Memoria) (consumer).

## Frozen Artifacts
- **[`CORTEX_CONTRACT.md`](CORTEX_CONTRACT.md)** — Normative specification covering canonical env vars, 3-way authorship partitioning, Two Shelves (`kept | saved`), Living Folios, Desktop `cortex ipc` transport (zero TCP ports), and fail-closed kill switches.
- **[`schemas/engram.schema.json`](schemas/engram.schema.json)** — JSON Schema Draft 2020-12 for immutable Engram records.
- **[`schemas/folio.schema.json`](schemas/folio.schema.json)** — JSON Schema Draft 2020-12 for Living File Folios (`fol_<slug>`).
- **[`schemas/ipc.schema.json`](schemas/ipc.schema.json)** — Strict typed payloads for all Desktop IPC commands, owner-only `proposal_approve`/`proposal_reject`, and `SpineSnapshotResponse`.
- **[`mcp/tools.json`](mcp/tools.json)** — Machine-readable catalog of MCP tool groups, permission tiers, `cortex://` resources, and `owner_only_ipc_forbidden_in_mcp`.
