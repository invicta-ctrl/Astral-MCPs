// Owner-only Desktop <-> Cortex IPC over newline-delimited JSON-RPC 2.0 on child-process stdio.
// Zero open localhost TCP ports. Handles owner-only proposal_approve / proposal_reject.
import { createInterface } from "node:readline";
import type { CortexEngine } from "../engine.js";
import type { AuthorRole, FolioIntent, FolioSection, ShelfFilter } from "../types.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export function handleIpcRequest(engine: CortexEngine, req: JsonRpcRequest): JsonRpcResponse {
  const params = req.params ?? {};

  try {
    switch (req.method) {
      case "proposal_approve": {
        const proposalId = String(params.proposal_id ?? "");
        const note = typeof params.note === "string" ? params.note : null;
        if (!/^prop_[0-9A-HJKMNP-TV-Z]{26}$/.test(proposalId)) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid proposal_id" } };
        }
        const prop = engine.index.getProposal(proposalId);
        if (!prop) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32004, message: `Proposal not found: ${proposalId}` } };
        }
        if (prop.status !== "pending") {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32009, message: `Proposal ${proposalId} is already ${prop.status}` } };
        }

        let applied: Record<string, unknown> = {};
        if (prop.action === "append_engram") {
          const p = prop.payload as {
            title: string;
            content: string;
            author_role: AuthorRole;
            project_slug?: string;
            tags?: string[];
          };
          const eng = engine.append({
            author_role: p.author_role,
            shelf: "kept",
            source_platform: "memoria",
            title: p.title,
            content: p.content,
            project_slug: p.project_slug ?? null,
            tags: p.tags ?? [],
          });
          applied = { engram_id: eng.engram_id };
        } else if (prop.action === "update_folio") {
          const p = prop.payload as {
            folio_id: string;
            title?: string;
            intent?: FolioIntent;
            project_slug?: string | null;
            sections: FolioSection[];
          };
          const slug = p.folio_id.replace(/^fol_/, "");
          const folio = engine.createFolio({
            slug,
            title: p.title ?? slug,
            intent: p.intent ?? "research",
            project_slug: p.project_slug ?? null,
            sections: p.sections,
          });
          applied = { folio_id: folio.folio_id, status: folio.status, export_path: folio.export_path };
        } else if (prop.action === "redact_engram") {
          const engramId = String(prop.payload.engram_id ?? "");
          const red = engine.redact(engramId);
          applied = { engram_id: red.engram_id, redacted: red.redacted };
        }

        const updated = engine.index.updateProposalStatus(proposalId, "approved", note);
        engine.index.logAudit({
          timestamp: new Date().toISOString(),
          client_id: "owner-desktop-ipc",
          tier: "write",
          tool_or_resource: "ipc:proposal_approve",
          allowed: true,
          reason: note ?? "APPROVED",
          returned_ids: [proposalId],
        });
        return { jsonrpc: "2.0", id: req.id, result: { proposal: updated, applied } };
      }

      case "proposal_reject": {
        const proposalId = String(params.proposal_id ?? "");
        const reason = typeof params.reason === "string" ? params.reason : null;
        if (!/^prop_[0-9A-HJKMNP-TV-Z]{26}$/.test(proposalId)) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid proposal_id" } };
        }
        const prop = engine.index.getProposal(proposalId);
        if (!prop) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32004, message: `Proposal not found: ${proposalId}` } };
        }
        if (prop.status !== "pending") {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32009, message: `Proposal ${proposalId} is already ${prop.status}` } };
        }
        const updated = engine.index.updateProposalStatus(proposalId, "rejected", reason);
        engine.index.logAudit({
          timestamp: new Date().toISOString(),
          client_id: "owner-desktop-ipc",
          tier: "write",
          tool_or_resource: "ipc:proposal_reject",
          allowed: true,
          reason: reason ?? "REJECTED",
          returned_ids: [proposalId],
        });
        return { jsonrpc: "2.0", id: req.id, result: { proposal: updated } };
      }

      case "spine_snapshot": {
        const shelf = (params.shelf as ShelfFilter | undefined) ?? "kept";
        const limit = typeof params.limit === "number" ? params.limit : 100;
        return { jsonrpc: "2.0", id: req.id, result: engine.index.getSpineSnapshot(limit, shelf) };
      }

      case "toggle_reading_off": {
        if (typeof params.reading_off === "boolean") engine.index.setReadingOff(params.reading_off);
        if (typeof params.writing_off === "boolean") engine.index.setWritingOff(params.writing_off);
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            reading_off: engine.index.getReadingOff(),
            writing_off: engine.index.getWritingOff(),
          },
        };
      }

      case "focus_node":
      case "highlight_path":
      case "filter_author":
      case "filter_time_range":
      case "refresh_graph": {
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            ipc_version: "1.2.0",
            command: req.method,
            acknowledged: true,
            payload: params,
          },
        };
      }

      default:
        return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Unknown IPC method: ${req.method}` } };
    }
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export async function runStdioIpcServer(engine: CortexEngine): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  console.error("astral-cortex: owner Desktop IPC listening on stdio (newline-delimited JSON-RPC 2.0, zero TCP ports)");
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let resp: JsonRpcResponse;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      resp = handleIpcRequest(engine, req);
    } catch (err) {
      resp = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
      };
    }
    process.stdout.write(JSON.stringify(resp) + "\n");
  }
}
