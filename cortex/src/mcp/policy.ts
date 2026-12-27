import type {
  AuthorRole,
  CortexConfig,
  FolioSection,
  IngestSessionInput,
  IpcCommand,
  IpcEnvelope,
  PermissionTier,
  Proposal,
  SaveResearchInput,
  ShelfFilter,
  SynapseRelation,
} from "../types.js";
import type { PartitionedLedger } from "../ledger/store.js";
import type { CortexIndex } from "../index/sqlite.js";
import type { CortexEngine } from "../engine.js";
import { makeProposalId } from "../ledger/ulid.js";
import { renderFolioMarkdown, verifyFolioCitations } from "../folio/folio.js";

const TIER_RANK: Record<PermissionTier, number> = {
  read: 1,
  suggest: 2,
  write: 3,
};

export interface ClientContext {
  client_id: string;
  tier: PermissionTier;
}

export interface PolicyResponse<T = unknown> {
  ok: boolean;
  error?: string;
  message?: string;
  data?: T;
}

export class McpPolicyService {
  private readonly ipcLog: IpcEnvelope[] = [];

  constructor(
    private readonly config: CortexConfig,
    private readonly ledger: PartitionedLedger,
    private readonly index: CortexIndex,
    private readonly engine?: CortexEngine,
  ) {}

  getIpcLog(): IpcEnvelope[] {
    return [...this.ipcLog];
  }

  private guard(
    ctx: ClientContext,
    requiredTier: PermissionTier,
    target: string,
    mode: "read" | "write" = "read",
  ): PolicyResponse | null {
    if (mode === "read" && this.index.getReadingOff()) {
      this.index.logAudit({
        timestamp: new Date().toISOString(),
        client_id: ctx.client_id,
        tier: ctx.tier,
        tool_or_resource: target,
        allowed: false,
        reason: "READING_OFF",
        returned_ids: [],
      });
      return {
        ok: false,
        error: "READING_OFF",
        message: "Cortex reading is globally disabled (fail-closed kill switch active).",
      };
    }

    if (mode === "write" && this.index.getWritingOff()) {
      this.index.logAudit({
        timestamp: new Date().toISOString(),
        client_id: ctx.client_id,
        tier: ctx.tier,
        tool_or_resource: target,
        allowed: false,
        reason: "WRITING_OFF",
        returned_ids: [],
      });
      return {
        ok: false,
        error: "WRITING_OFF",
        message: "Cortex writing is globally disabled (fail-closed kill switch active).",
      };
    }

    if (TIER_RANK[ctx.tier] < TIER_RANK[requiredTier]) {
      this.index.logAudit({
        timestamp: new Date().toISOString(),
        client_id: ctx.client_id,
        tier: ctx.tier,
        tool_or_resource: target,
        allowed: false,
        reason: `INSUFFICIENT_TIER: requires ${requiredTier}, client has ${ctx.tier}`,
        returned_ids: [],
      });
      return {
        ok: false,
        error: "INSUFFICIENT_TIER",
        message: `Client "${ctx.client_id}" tier "${ctx.tier}" lacks required tier "${requiredTier}".`,
      };
    }

    return null;
  }

  private recordAllow(ctx: ClientContext, target: string, returnedIds: string[] = []): void {
    this.index.logAudit({
      timestamp: new Date().toISOString(),
      client_id: ctx.client_id,
      tier: ctx.tier,
      tool_or_resource: target,
      allowed: true,
      reason: "OK",
      returned_ids: returnedIds,
    });
  }

  // --- Group 1: Search & Retrieve (read) ---
  search(
    ctx: ClientContext,
    args: { query: string; author_role?: AuthorRole; shelf?: ShelfFilter; project_slug?: string; from?: string; to?: string; limit?: number },
  ): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_search", "read");
    if (denied) return denied;
    const hits = this.index.search(args);
    this.recordAllow(ctx, "cortex_search", hits.map((h) => h.engram_id));
    return { ok: true, data: { hits, count: hits.length } };
  }

  getEngram(ctx: ClientContext, engramId: string): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_get_engram");
    if (denied) return denied;
    const row = this.index.getPublicEngram(engramId);
    if (!row) {
      this.recordAllow(ctx, "cortex_get_engram", []);
      return { ok: false, error: "NOT_FOUND_OR_RESTRICTED", message: "Engram not found, private, or redacted." };
    }
    this.recordAllow(ctx, "cortex_get_engram", [engramId]);
    return { ok: true, data: row };
  }

  getFolio(ctx: ClientContext, folioId: string): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_get_folio");
    if (denied) return denied;
    const folio = this.index.getFolio(folioId);
    if (!folio) {
      this.recordAllow(ctx, "cortex_get_folio", []);
      return { ok: false, error: "NOT_FOUND", message: `Folio "${folioId}" not found.` };
    }
    this.recordAllow(ctx, "cortex_get_folio", [folio.folio_id]);
    return { ok: true, data: { folio, markdown: renderFolioMarkdown(folio) } };
  }

  // --- Group 2: Graph & Proof Verification (read) ---
  graphNeighbors(ctx: ClientContext, args: { engram_id: string; relation?: SynapseRelation }): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_graph_neighbors");
    if (denied) return denied;
    const edges = this.index.getNeighbors(args.engram_id, args.relation);
    const ids = [...new Set(edges.flatMap((e) => [e.source_id, e.target_id]))];
    this.recordAllow(ctx, "cortex_graph_neighbors", ids);
    return { ok: true, data: { engram_id: args.engram_id, edges } };
  }

  verifyProof(ctx: ClientContext, args?: { author_role?: AuthorRole }): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_verify_proof");
    if (denied) return denied;
    const results = args?.author_role ? [this.ledger.verifyPartition(args.author_role)] : this.ledger.verifyAll();
    this.recordAllow(ctx, "cortex_verify_proof", []);
    return { ok: true, data: { all_valid: results.every((r) => r.valid), partitions: results } };
  }

  // --- Group 3: Memoria 3D UI/Graph Control IPC (suggest) ---
  uiCommand(ctx: ClientContext, command: IpcCommand, payload: Record<string, unknown>): PolicyResponse {
    const denied = this.guard(ctx, "suggest", "cortex_ui_command");
    if (denied) return denied;
    const env: IpcEnvelope = {
      ipc_version: "1.2.0",
      request_id: makeProposalId(),
      timestamp: new Date().toISOString(),
      command,
      payload,
    };
    this.ipcLog.push(env);
    this.recordAllow(ctx, "cortex_ui_command", []);
    return { ok: true, data: env };
  }

  spineSnapshot(ctx: ClientContext, limit = 100, shelf: ShelfFilter = "kept"): PolicyResponse {
    const denied = this.guard(ctx, "suggest", "cortex_spine_snapshot", "read");
    if (denied) return denied;
    const snap = this.index.getSpineSnapshot(limit, shelf);
    this.recordAllow(ctx, "cortex_spine_snapshot", snap.nodes.map((n) => n.engram_id));
    return { ok: true, data: snap };
  }

  // --- Group 4: Append-Only Captures (Scenario A & B) + HITL Gated Proposals ---
  saveResearch(ctx: ClientContext, input: SaveResearchInput): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_save_research", "write");
    if (denied) return denied;
    if (!this.engine) {
      return { ok: false, error: "ENGINE_UNAVAILABLE", message: "Cortex engine reference not bound." };
    }
    const res = this.engine.saveResearch(input, ctx.client_id);
    this.recordAllow(ctx, "cortex_save_research", [res.self_engram_id, res.ai_engram_id]);
    return { ok: true, data: res };
  }

  ingestSession(ctx: ClientContext, input: IngestSessionInput): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_ingest_session", "write");
    if (denied) return denied;
    if (!this.engine) {
      return { ok: false, error: "ENGINE_UNAVAILABLE", message: "Cortex engine reference not bound." };
    }
    const res = this.engine.ingestSession(input);
    this.recordAllow(ctx, "cortex_ingest_session", res.ingested_ids);
    return { ok: true, data: res };
  }

  proposeEngram(
    ctx: ClientContext,
    payload: { title: string; content: string; author_role: AuthorRole; project_slug?: string; tags?: string[] },
  ): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_propose_engram", "write");
    if (denied) return denied;
    const proposal: Proposal = {
      proposal_id: makeProposalId(),
      client_id: ctx.client_id,
      action: "append_engram",
      status: "pending",
      created_at: new Date().toISOString(),
      payload,
    };
    this.index.saveProposal(proposal);
    this.recordAllow(ctx, "cortex_propose_engram", [proposal.proposal_id]);
    return { ok: true, data: proposal };
  }

  proposeFolioUpdate(ctx: ClientContext, payload: { folio_id: string; sections: FolioSection[] }): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_propose_folio_update", "write");
    if (denied) return denied;
    const check = verifyFolioCitations(payload.sections, (id) => this.ledger.getById(id));
    if (!check.valid) {
      this.index.logAudit({
        timestamp: new Date().toISOString(),
        client_id: ctx.client_id,
        tier: ctx.tier,
        tool_or_resource: "cortex_propose_folio_update",
        allowed: false,
        reason: `CITATION_REJECTED: ${check.errors[0]}`,
        returned_ids: [],
      });
      return { ok: false, error: "CITATION_REJECTED", message: check.errors.join("; ") };
    }
    const proposal: Proposal = {
      proposal_id: makeProposalId(),
      client_id: ctx.client_id,
      action: "update_folio",
      status: "pending",
      created_at: new Date().toISOString(),
      payload,
    };
    this.index.saveProposal(proposal);
    this.recordAllow(ctx, "cortex_propose_folio_update", [proposal.proposal_id]);
    return { ok: true, data: proposal };
  }

  listProposals(ctx: ClientContext, status?: "pending" | "approved" | "rejected"): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_list_proposals");
    if (denied) return denied;
    const proposals = this.index.listProposals(status);
    this.recordAllow(ctx, "cortex_list_proposals", proposals.map((p) => p.proposal_id));
    return { ok: true, data: { proposals } };
  }

  // --- Read-Only cortex:// MCP Resources (mcpfs compatible, <2s SLA) ---
  readResource(ctx: ClientContext, uri: string): PolicyResponse<{ mimeType: string; text: string }> {
    const denied = this.guard(ctx, "read", uri);
    if (denied) return denied as PolicyResponse<{ mimeType: string; text: string }>;

    if (uri === "cortex://status") {
      const payload = {
        status: "ok",
        router_mode: this.config.routerMode,
        reading_off: this.index.getReadingOff(),
        writing_off: this.index.getWritingOff(),
        counts: this.index.getCounts(),
      };
      this.recordAllow(ctx, uri, []);
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(payload, null, 2) } };
    }

    if (uri === "cortex://engrams") {
      const rows = this.index.queryChronological({ limit: 200 });
      this.recordAllow(ctx, uri, rows.map((r) => String(r.engram_id)));
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(rows, null, 2) } };
    }

    if (uri.startsWith("cortex://engram/")) {
      const id = uri.slice("cortex://engram/".length);
      const row = this.index.getPublicEngram(id);
      if (!row) {
        this.recordAllow(ctx, uri, []);
        return { ok: false, error: "NOT_FOUND_OR_RESTRICTED", message: "Engram not found, private, or redacted." };
      }
      this.recordAllow(ctx, uri, [id]);
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(row, null, 2) } };
    }

    if (uri === "cortex://folios") {
      const folios = this.index.listFolios().map((f) => ({
        folio_id: f.folio_id,
        title: f.title,
        intent: f.intent,
        status: f.status,
        project_slug: f.project_slug,
        updated_at: f.updated_at,
      }));
      this.recordAllow(ctx, uri, folios.map((f) => f.folio_id));
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(folios, null, 2) } };
    }

    if (uri.startsWith("cortex://folio/")) {
      const slug = uri.slice("cortex://folio/".length);
      const folio = this.index.getFolio(slug);
      if (!folio) {
        this.recordAllow(ctx, uri, []);
        return { ok: false, error: "NOT_FOUND", message: `Folio "${slug}" not found.` };
      }
      this.recordAllow(ctx, uri, [folio.folio_id]);
      return { ok: true, data: { mimeType: "text/markdown", text: renderFolioMarkdown(folio) } };
    }

    if (uri === "cortex://graph/spine") {
      const snap = this.index.getSpineSnapshot(200);
      this.recordAllow(ctx, uri, snap.nodes.map((n) => n.engram_id));
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(snap, null, 2) } };
    }

    return { ok: false, error: "UNKNOWN_RESOURCE", message: `Unsupported resource URI: ${uri}` };
  }
}
