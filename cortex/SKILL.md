---
name: astral-cortex
description: Query and propose updates to Astral Cortex local-first cryptographic memory, Living Folios, and Memoria 3D Neural Spine over MCP or mcpfs (`cortex://`).
---

# Astral Cortex Skill

Use Astral Cortex as the read-only or HITL-gated local memory engine.

## MCP Resources (`mcpfs` mountable, `<2s` SLA)
- `cortex://status` — Health, router mode (`auto | local | off`), counts, and `reading_off` kill-switch state.
- `cortex://engrams` — Index of non-private, non-redacted Engrams.
- `cortex://engram/{id}` — Full Engram record by `eng_<ulid>`.
- `cortex://folios` — Index of Living Folios (`fol_<slug>`).
- `cortex://folio/{slug}` — Rendered Markdown of a Living Folio with inline `[^eng_...]` citations.
- `cortex://graph/spine` — Chronological 3D Neural Spine nodes and typed synapse edges.

## Tool Groups & Tiers
1. **Search & Retrieve (`read`)**: `cortex_search`, `cortex_get_engram`, `cortex_get_folio`
2. **Graph & Proofs (`read`)**: `cortex_graph_neighbors`, `cortex_verify_proof`
3. **Memoria IPC (`suggest`)**: `cortex_ui_command`, `cortex_spine_snapshot`
4. **HITL Gated Writes (`write`)**: `cortex_propose_engram`, `cortex_propose_folio_update`, `cortex_list_proposals` (always stages Proposals; never mutates disk directly).

## Safety Rules
- Respect `reading_off` fail-closed responses immediately.
- Never request or bypass `private` or `redacted` Engrams.
- Every claim added to a `self` Folio section must cite only `author_role: "self"` Engrams.
