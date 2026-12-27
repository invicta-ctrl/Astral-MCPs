# Astral Cortex Integration Contract (`v1.2.0` — FROZEN)

**Status:** FROZEN (Read-Only Law for `astral-cortex` and `memoria` — will not break without coordinated version bump)  
**Canonical Path:** `D:\Documents\Projects\Astral\mcps\contracts\CORTEX_CONTRACT.md`  
**Provider:** `D:\Documents\Projects\Astral\mcps\cortex\` (`astral-cortex`)  
**Consumer:** `D:\Documents\Projects\Astral\memoria\` (`memoria` — PWA, Cloudflare Worker + `OwnerObject`, Windows Tauri v2)  
**Contract Version:** `1.2.0`

---

## 1. Canonical Environment Variables & CLI
- CLI binary: `cortex`
- `ASTRAL_CORTEX_HOME`: Runtime root for ledger, proofs, audit logs, and staged proposals. Default: `%LOCALAPPDATA%\Astral\Cortex`
- `ASTRAL_CORTEX_VAULT`: Target Markdown vault root for Living File Folio exports (`05-Folio/`). Never mutated during automated tests.
- `ASTRAL_CORTEX_DB`: Path to local SQLite index (`cortex.sqlite`). Default: `%LOCALAPPDATA%\Astral\Cortex\index\cortex.sqlite` (strictly outside Git and outside the Markdown vault).
- `ASTRAL_CORTEX_KEY_REF`: Reference key name in Windows Credential Manager / DPAPI for encryption-at-rest.
- `ASTRAL_ROUTER_MODE`: `auto | local | off`. When `off`, Cortex operates 100% deterministically with zero network calls and zero AI dependencies.
- `ASTRAL_BRIDGE_NODE`: Optional Astral Bridge node identifier (e.g., `makina`).
- `ASTRAL_MEMORIA_URL`: Optional Memoria endpoint / IPC target URL.

---

## 2. Engram & Authorship Partitioning (`schemas/engram.schema.json`)
- Every memory unit is an immutable **Engram** with ID `eng_<ULID>` (`^eng_[0-9A-HJKMNP-TV-Z]{26}$`).
- **Hard 3-Way Authorship Partitioning:**
  - `self` -> stored exclusively in `ledger/engrams_self.ndjson`
  - `ai` -> stored exclusively in `ledger/engrams_ai.ndjson`
  - `other` -> stored exclusively in `ledger/engrams_other.ndjson`
- **Two Shelves (`shelf: "kept" | "saved"`):**
  - `kept` = explicit user notes, explicit *"research & save this"* captures (`cortex_save_research`), pinned items, and Living Folios. Shown unasked in Memoria's 3D Brainstem & Pulse (`cortex_spine_snapshot` defaults to `shelf: "kept"`).
  - `saved` = auto-ingested conversations/turns (`cortex_ingest_session`). 100% searchable across all AI tools (`cortex_search` defaults to `shelf: "all"` with `self` + `kept` boosted), hidden from Memoria's 3D graph by default so raw chats never create a hairball.
- **Pasted-Mixed Guard:** Any `self` message exceeding 500 words is flagged `pasted_mixed: true` and excluded from `self` BM25 ranking boosts.
- **Secret Scrubbing Before Write:** API keys, JWTs, PEM blocks, bearer tokens, and high-entropy secrets are scrubbed deterministically before hitting disk as `[REDACTED:<TYPE>:<prefix>]`. Zero raw secret bytes may enter the ledger or SQLite index.
- **Cryptographic Hash Chain:**
  - `payload_hash = SHA-256(salt + ":" + canonical_payload)`
  - `envelope_hash = SHA-256(prev_hash + ":" + canonical_header_json + ":" + payload_hash)`
  - First record in a partition uses `prev_hash = "0".repeat(64)`.
- **Immutable Versioning:** Updates never overwrite prior Engrams; they append a new Engram referencing `version_of: "<prior_engram_id>"`.
- **Local Cryptographic Redaction:** Redacting an Engram wipes `content = null`, `crypto.salt = null`, and sets `redacted = true` while preserving `crypto.payload_hash` and `crypto.envelope_hash`, keeping the hash chain 100% verifiable.
- **Public Timestamps:** Batches of `envelope_hash` values form a binary SHA-256 Merkle tree whose root is anchored via OpenTimestamps (`.ots`) with zero content upload.

---

## 3. Living Files / Folios (`schemas/folio.schema.json`)
- Identifier: `fol_<slug>` (`^fol_[a-z0-9][a-z0-9-]{1,63}$`), exported to `<ASTRAL_CORTEX_VAULT>/05-Folio/<slug>.md`.
- **Closed-Vocabulary Intent Taxonomy:** `decision | architecture | project | preference | research | procedure | journal | reference | abstain`.
- **Project Folder Threshold:** A dedicated project folder is created only when `>= 3` linked Engrams share a `project_slug`.
- **Mandatory Citation & Section Segregation:**
  - Every synthesized line in a Folio MUST carry at least one verified inline citation (`[^eng_...]`) referencing an existing, non-redacted Engram.
  - Sections with `author_scope: "self"` MUST reject any citation whose referenced Engram has `author_role !== "self"` (specifically rejecting `ai` and `other`).
- **Staleness:** Any newly appended Engram linked to a Folio's `project_slug` or `folio_id` deterministically flips the Folio to `status: "stale"`.

---

## 4. Memoria 3D Neural Spine IPC (`schemas/ipc.schema.json`)
- **Canonical Desktop <-> Cortex Transport (Zero Open TCP Ports):**
  - Local newline-delimited JSON-RPC 2.0 over child-process `stdio` (`node D:\Documents\Projects\Astral\mcps\cortex\dist\src\cli.js ipc` or `cortex ipc`).
  - Optional Windows Named Pipe: `\\.\pipe\astral-cortex-ipc`.
  - **Strictly zero open localhost TCP/HTTP ports** for Desktop IPC.
- **Typed IPC Commands:**
  - `focus_node`: `{ engram_id: string, animate?: boolean }`
  - `highlight_path`: `{ engram_ids: string[], relation?: "authored" | "provenance" | "inferred" }`
  - `filter_author`: `{ author_roles: ("self" | "ai" | "other")[] }`
  - `filter_time_range`: `{ from?: string | null, to?: string | null }`
  - `refresh_graph`: `{ shelf?: "kept" | "saved" | "all", reason?: string }`
  - `toggle_reading_off`: `{ reading_off?: boolean, writing_off?: boolean }`
  - `stage_proposal`: `{ client_id: string, action: "append_engram" | "link_synapse" | "update_folio" | "redact_engram", payload: object }`
  - `spine_snapshot`: `{ shelf?: "kept" | "saved" | "all", limit?: number }`
  - **Owner-Only Proposal Decisions (STRICTLY FORBIDDEN IN `mcp/tools.json`):**
    - `proposal_approve`: `{ proposal_id: string, note?: string }` — approves a pending `Proposal`, applies it atomically to the ledger/index/Folio, and records decision metadata.
    - `proposal_reject`: `{ proposal_id: string, reason?: string }` — rejects a pending `Proposal` with zero ledger/vault mutation.
- **Exact `spine_snapshot` / `cortex_spine_snapshot` Response Shape (`SpineSnapshotResponse`):**
  - `{ schema_version: "1.2.0", shelf: "kept" | "saved" | "all", generated_at: "<ISO-8601>", nodes: GraphNode[], edges: GraphEdge[], total_nodes: number, truncated: boolean }`
- **HITL Staged Proposals:** No MCP client may ever mutate the ledger/vault directly or call `proposal_approve`/`proposal_reject`. All external write requests create a staged `Proposal` (`prop_<ULID>`, `status: "pending"`) requiring explicit owner approval over the Desktop IPC channel.

---

## 5. Universal Local Memory MCP & `mcpfs` Compatibility (`mcp/tools.json`)
- **Global Fail-Closed Kill Switches:**
  - `reading_off === true`: ALL read/search/graph/resource MCP calls fail closed immediately with `{ error: "READING_OFF" }`.
  - `writing_off === true`: ALL write/ingest/save/proposal MCP calls (`cortex_save_research`, `cortex_ingest_session`, `cortex_propose_engram`, `cortex_propose_folio_update`) fail closed immediately with `{ error: "WRITING_OFF" }`.
- **Scenario A (`cortex_save_research`):** Atomically scrubs secrets, writes `user_prompt` strictly to `engrams_self.ndjson` and `research_body` + `sources` strictly to `engrams_ai.ndjson` linked by a `provenance` synapse, stamps both `shelf: "kept"`, indexes immediately in FTS5, flips matching Living Folios to `status: "stale"`, and stages a cited HITL Folio update `Proposal` without mutating Folio markdown directly.
- **Scenario B (`cortex_ingest_session`):** Idempotently deduplicates by `(session_id, turn_index, content_hash)`, scrubs secrets, partitions strictly by `author_role`, stamps `shelf: "saved"`, and indexes immediately into SQLite FTS5.
- **Privacy & Redaction Isolation:** Engrams with `private: true` or `redacted: true` NEVER leak through search, retrieve, graph, or resource endpoints.
- **3-Tier Per-Client Permissions:** `read` (Group 1 & 2) < `suggest` (+ Group 3 IPC) < `write` (+ Group 4 staged Proposals & append-only capture tools).
- **Audit Trail ("Given to Agents"):** Every MCP tool/resource invocation is appended to `agent_audit` (recording `timestamp`, `client_id`, `tier`, `tool_or_resource`, `allowed`, `reason`, `returned_ids`).
- **`mcpfs` Compatibility:** Read-only `cortex://` MCP Resources (`cortex://engrams`, `cortex://engram/{id}`, `cortex://folios`, `cortex://folio/{slug}`, `cortex://graph/spine`, `cortex://status`) MUST respond in `<2000 ms` with deterministic JSON/Markdown payloads.
