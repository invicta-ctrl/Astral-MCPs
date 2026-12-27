export type AuthorRole = "self" | "ai" | "other";
export type Shelf = "kept" | "saved";
export type ShelfFilter = "kept" | "saved" | "all";
export type SourcePlatform = "chatgpt" | "claude" | "gemini" | "local" | "memoria" | "manual" | "router" | "antigravity";
export type SynapseRelation = "authored" | "provenance" | "inferred";
export type RouterMode = "auto" | "local" | "off";
export type PermissionTier = "read" | "suggest" | "write";

export type FolioIntent =
  | "decision"
  | "architecture"
  | "project"
  | "preference"
  | "research"
  | "procedure"
  | "journal"
  | "reference"
  | "abstain";

export interface Synapse {
  target_id: string;
  relation: SynapseRelation;
  weight: number;
}

export interface RedactionSummary {
  secrets_scrubbed: number;
  types: string[];
}

export interface EngramCrypto {
  salt: string | null;
  payload_hash: string;
  prev_hash: string;
  envelope_hash: string;
  merkle_batch_id?: string | null;
  ots_proof_path?: string | null;
}

export interface Engram {
  engram_id: string;
  schema_version: "1.0.0" | "1.1.0";
  created_at: string;
  author_role: AuthorRole;
  shelf: Shelf;
  source_platform: SourcePlatform;
  source_app?: string | null;
  source_conversation_id: string | null;
  idempotency_key?: string | null;
  title: string;
  content: string | null;
  redacted: boolean;
  private: boolean;
  pasted_mixed: boolean;
  word_count: number;
  tags: string[];
  project_slug: string | null;
  version_of: string | null;
  redaction_summary?: RedactionSummary;
  crypto: EngramCrypto;
  synapses: Synapse[];
}

export interface FolioLine {
  text: string;
  citations: string[];
}

export interface FolioSection {
  id: string;
  heading: string;
  author_scope: "self" | "ai" | "mixed";
  lines: FolioLine[];
}

export interface Folio {
  folio_id: string;
  schema_version: "1.0.0";
  title: string;
  intent: FolioIntent;
  project_slug: string | null;
  status: "fresh" | "stale";
  updated_at: string;
  linked_engram_ids: string[];
  export_path: string | null;
  sections: FolioSection[];
}

export type IpcCommand =
  | "focus_node"
  | "highlight_path"
  | "filter_author"
  | "filter_time_range"
  | "toggle_reading_off"
  | "stage_proposal"
  | "refresh_graph"
  | "spine_snapshot"
  | "proposal_approve"
  | "proposal_reject";

export interface IpcEnvelope {
  ipc_version: "1.2.0";
  request_id: string;
  timestamp: string;
  command: IpcCommand;
  payload: Record<string, unknown>;
}

export interface SpineSnapshotResponse {
  schema_version: "1.2.0";
  shelf: ShelfFilter;
  generated_at: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  total_nodes: number;
  truncated: boolean;
}

export interface GraphNode {
  engram_id: string;
  title: string;
  author_role: AuthorRole;
  created_at: string;
  project_slug: string | null;
  spine_order: number;
  branch_depth: number;
}

export interface GraphEdge {
  source_id: string;
  target_id: string;
  relation: SynapseRelation;
  weight: number;
}

export interface Proposal {
  proposal_id: string;
  client_id: string;
  action: "append_engram" | "link_synapse" | "update_folio" | "redact_engram";
  status: "pending" | "approved" | "rejected";
  created_at: string;
  decision_note?: string | null;
  decided_at?: string | null;
  payload: Record<string, unknown>;
}

export interface AuditEntry {
  id?: number;
  timestamp: string;
  client_id: string;
  tier: PermissionTier;
  tool_or_resource: string;
  allowed: boolean;
  reason: string;
  returned_ids: string[];
}

export interface SaveResearchInput {
  user_prompt: string;
  title: string;
  research_body: string;
  sources: string[];
  project_slug?: string | null;
  tags?: string[];
  source_app: string;
  idempotency_key: string;
}

export interface SessionTurnInput {
  turn_index: number;
  author_role: AuthorRole;
  content: string;
  occurred_at: string;
}

export interface IngestSessionInput {
  session_id: string;
  source_app: string;
  project_slug?: string | null;
  turns: SessionTurnInput[];
}

export interface CortexConfig {
  homeDir: string;
  ledgerDir: string;
  proofsDir: string;
  dbPath: string;
  vaultDir: string | null;
  keyRef: string | null;
  routerMode: RouterMode;
  bridgeNode: string | null;
  memoriaUrl: string | null;
}
