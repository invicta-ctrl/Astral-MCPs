import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { PermissionTier } from "../types.js";
import type { ClientContext, McpPolicyService, PolicyResponse } from "./policy.js";

function toToolResult(res: PolicyResponse) {
  return {
    isError: !res.ok,
    content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }],
  };
}

export function createCortexMcpServer(
  policy: McpPolicyService,
  defaultClient: ClientContext = {
    client_id: process.env.ASTRAL_CORTEX_CLIENT_ID ?? "stdio-client",
    tier: (process.env.ASTRAL_CORTEX_CLIENT_TIER as PermissionTier | undefined) ?? "write",
  },
): McpServer {
  const server = new McpServer({ name: "astral-cortex", version: "0.1.0" });

  // Group 1: Search & Retrieve
  server.tool(
    "cortex_search",
    "Zero-AI FTS5 BM25 search across non-private, non-redacted Engrams (title 5x, self 1.3x, kept 1.15x).",
    {
      query: z.string().min(1),
      author_role: z.enum(["self", "ai", "other"]).optional(),
      shelf: z.enum(["kept", "saved", "all"]).optional(),
      project_slug: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async (args) => toToolResult(policy.search(defaultClient, args)),
  );

  server.tool(
    "cortex_get_engram",
    "Retrieve a single non-private, non-redacted Engram by engram_id.",
    { engram_id: z.string().min(1) },
    async ({ engram_id }) => toToolResult(policy.getEngram(defaultClient, engram_id)),
  );

  server.tool(
    "cortex_get_folio",
    "Retrieve a Living Folio by folio_id or slug.",
    { folio_id: z.string().min(1) },
    async ({ folio_id }) => toToolResult(policy.getFolio(defaultClient, folio_id)),
  );

  // Group 2: Graph & Proof Verification
  server.tool(
    "cortex_graph_neighbors",
    "Return typed synapse neighbors (authored, provenance, inferred) for an Engram.",
    {
      engram_id: z.string().min(1),
      relation: z.enum(["authored", "provenance", "inferred"]).optional(),
    },
    async (args) => toToolResult(policy.graphNeighbors(defaultClient, args)),
  );

  server.tool(
    "cortex_verify_proof",
    "Verify SHA-256 partition hash chains across the append-only ledger.",
    { author_role: z.enum(["self", "ai", "other"]).optional() },
    async (args) => toToolResult(policy.verifyProof(defaultClient, args)),
  );

  // Group 3: Memoria 3D UI/Graph Control IPC
  server.tool(
    "cortex_ui_command",
    "Emit a typed IPC command to Memoria 3D Neural Spine.",
    {
      command: z.enum(["focus_node", "highlight_path", "filter_author", "filter_time_range", "refresh_graph"]),
      payload: z.record(z.unknown()),
    },
    async ({ command, payload }) => toToolResult(policy.uiCommand(defaultClient, command, payload)),
  );

  server.tool(
    "cortex_spine_snapshot",
    "Return chronological neural spine nodes and typed synapse edges for Memoria 3D rendering (defaults to shelf='kept').",
    {
      shelf: z.enum(["kept", "saved", "all"]).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    },
    async ({ shelf, limit }) => toToolResult(policy.spineSnapshot(defaultClient, limit ?? 100, shelf ?? "kept")),
  );

  // Group 4: Scenario A & B Append-Only Captures + HITL Gated Proposals
  server.tool(
    "cortex_save_research",
    "Scenario A: Atomically scrub secrets, split user_prompt (self) and research_body+sources (ai) with provenance synapse onto shelf='kept', index in FTS5, mark matching Folios stale, and stage a cited HITL Folio update Proposal.",
    {
      user_prompt: z.string().min(1),
      title: z.string().min(1),
      research_body: z.string().min(1),
      sources: z.array(z.string()).default([]),
      project_slug: z.string().optional(),
      tags: z.array(z.string()).optional(),
      source_app: z.string().min(1),
      idempotency_key: z.string().min(1),
    },
    async (args) => toToolResult(policy.saveResearch(defaultClient, args)),
  );

  server.tool(
    "cortex_ingest_session",
    "Scenario B: Idempotently ingest session turns onto shelf='saved' partitioned strictly by author_role, scrubbing secrets before disk write.",
    {
      session_id: z.string().min(1),
      source_app: z.string().min(1),
      project_slug: z.string().optional(),
      turns: z.array(
        z.object({
          turn_index: z.number().int().min(0),
          author_role: z.enum(["self", "ai", "other"]),
          content: z.string().min(1),
          occurred_at: z.string().min(1),
        }),
      ),
    },
    async (args) => toToolResult(policy.ingestSession(defaultClient, args)),
  );
  server.tool(
    "cortex_propose_engram",
    "Stage a new Engram Proposal for HITL owner approval (never mutates ledger directly).",
    {
      title: z.string().min(1),
      content: z.string().min(1),
      author_role: z.enum(["self", "ai", "other"]),
      project_slug: z.string().optional(),
      tags: z.array(z.string()).optional(),
    },
    async (args) => toToolResult(policy.proposeEngram(defaultClient, args)),
  );

  server.tool(
    "cortex_propose_folio_update",
    "Stage a Living Folio update Proposal with verified inline citations for HITL owner approval.",
    {
      folio_id: z.string().min(1),
      sections: z.array(
        z.object({
          id: z.string().min(1),
          heading: z.string().min(1),
          author_scope: z.enum(["self", "ai", "mixed"]),
          lines: z.array(
            z.object({
              text: z.string().min(1),
              citations: z.array(z.string().min(1)).min(1),
            }),
          ),
        }),
      ),
    },
    async (args) => toToolResult(policy.proposeFolioUpdate(defaultClient, args)),
  );

  server.tool(
    "cortex_list_proposals",
    "List staged HITL Proposals awaiting owner review.",
    { status: z.enum(["pending", "approved", "rejected"]).optional() },
    async ({ status }) => toToolResult(policy.listProposals(defaultClient, status)),
  );

  // Read-only cortex:// MCP Resources (mcpfs compatible)
  const staticResources = [
    { name: "status", uri: "cortex://status", mimeType: "application/json" },
    { name: "engrams", uri: "cortex://engrams", mimeType: "application/json" },
    { name: "folios", uri: "cortex://folios", mimeType: "application/json" },
    { name: "spine", uri: "cortex://graph/spine", mimeType: "application/json" },
  ];

  for (const r of staticResources) {
    server.resource(r.name, r.uri, async () => {
      const res = policy.readResource(defaultClient, r.uri);
      if (!res.ok || !res.data) {
        throw new Error(`${res.error ?? "ERROR"}: ${res.message ?? "Resource read denied"}`);
      }
      return { contents: [{ uri: r.uri, mimeType: res.data.mimeType, text: res.data.text }] };
    });
  }

  server.resource(
    "engram-by-id",
    new ResourceTemplate("cortex://engram/{id}", { list: undefined }),
    async (uri, vars) => {
      const res = policy.readResource(defaultClient, `cortex://engram/${String(vars.id)}`);
      if (!res.ok || !res.data) {
        throw new Error(`${res.error ?? "ERROR"}: ${res.message ?? "Resource read denied"}`);
      }
      return { contents: [{ uri: uri.href, mimeType: res.data.mimeType, text: res.data.text }] };
    },
  );

  server.resource(
    "folio-by-slug",
    new ResourceTemplate("cortex://folio/{slug}", { list: undefined }),
    async (uri, vars) => {
      const res = policy.readResource(defaultClient, `cortex://folio/${String(vars.slug)}`);
      if (!res.ok || !res.data) {
        throw new Error(`${res.error ?? "ERROR"}: ${res.message ?? "Resource read denied"}`);
      }
      return { contents: [{ uri: uri.href, mimeType: res.data.mimeType, text: res.data.text }] };
    },
  );

  return server;
}

export async function runStdioMcpServer(policy: McpPolicyService): Promise<void> {
  const server = createCortexMcpServer(policy);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("astral-cortex: stdio MCP server listening");
}
