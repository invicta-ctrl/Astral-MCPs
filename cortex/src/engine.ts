import type {
  CortexConfig,
  Engram,
  Folio,
  IngestSessionInput,
  Proposal,
  SaveResearchInput,
  SourcePlatform,
} from "./types.js";
import { ensureCortexDirs, resolveCortexConfig } from "./config.js";
import { sha256Hex } from "./ledger/crypto.js";
import { makeProposalId } from "./ledger/ulid.js";
import { PartitionedLedger, type AppendEngramInput, type ChainVerificationResult } from "./ledger/store.js";
import { CortexIndex } from "./index/sqlite.js";
import { scrubSecrets } from "./ingest/scrubber.js";
import { ingestOfficialExport, type IngestReport } from "./ingest/unpacker.js";
import { createOtsBatch, type MerkleBatchResult } from "./proofs/merkle.js";
import { buildAndSaveFolio, type BuildFolioInput } from "./folio/folio.js";
import { McpPolicyService } from "./mcp/policy.js";

export class CortexEngine {
  readonly config: CortexConfig;
  readonly ledger: PartitionedLedger;
  readonly index: CortexIndex;
  readonly policy: McpPolicyService;

  constructor(overrides?: Partial<CortexConfig>) {
    this.config = resolveCortexConfig(overrides);
    ensureCortexDirs(this.config);
    this.ledger = new PartitionedLedger(this.config.ledgerDir, this.config.keyRef);
    this.index = new CortexIndex(this.config.dbPath);
    this.policy = new McpPolicyService(this.config, this.ledger, this.index, this);
  }

  close(): void {
    this.index.close();
  }

  append(input: AppendEngramInput): Engram {
    const titleScrub = scrubSecrets(input.title);
    const bodyScrub = scrubSecrets(input.content);
    const types = [...new Set([...titleScrub.summary.types, ...bodyScrub.summary.types])].sort();
    const count = titleScrub.summary.secrets_scrubbed + bodyScrub.summary.secrets_scrubbed;

    const engram = this.ledger.append({
      ...input,
      title: titleScrub.scrubbed,
      content: bodyScrub.scrubbed,
      redaction_summary: { secrets_scrubbed: count, types },
    });
    this.index.indexEngram(engram);
    return engram;
  }

  redact(engramId: string): Engram {
    const updated = this.ledger.redact(engramId);
    this.index.markRedacted(engramId);
    return updated;
  }

  async ingest(
    archivePath: string,
    platform: "chatgpt" | "claude" | "gemini",
    projectSlug: string | null = null,
  ): Promise<IngestReport> {
    return ingestOfficialExport(archivePath, platform, this.ledger, {
      project_slug: projectSlug,
      onEngram: (eng) => this.index.indexEngram(eng),
    });
  }

  anchorBatch(engramIds?: string[]): MerkleBatchResult {
    const targets = engramIds
      ? engramIds.map((id) => this.ledger.getById(id)).filter((e): e is Engram => Boolean(e))
      : this.ledger.readAll();
    if (targets.length === 0) {
      throw new Error("No Engrams available to anchor in Merkle batch");
    }
    const hashes = targets.map((e) => e.crypto.envelope_hash);
    const batch = createOtsBatch(hashes, this.config.proofsDir);
    this.ledger.attachProof(targets.map((e) => e.engram_id), batch.batch_id, batch.ots_path);
    return batch;
  }

  createFolio(input: BuildFolioInput): Folio {
    return buildAndSaveFolio(input, this.ledger, this.index, this.config.vaultDir);
  }

  verifyChains(): ChainVerificationResult[] {
    return this.ledger.verifyAll();
  }

  /**
   * Scenario A: Explicit "research & save" onto the `kept` shelf.
   * Atomically scrubs secrets, hard-separates user_prompt (self) and research_body+sources (ai)
   * linked by a provenance synapse, indexes in FTS5, flips matching Living Folios to stale,
   * and stages a cited HITL Folio update Proposal (never mutates Folio markdown directly).
   */
  saveResearch(
    input: SaveResearchInput,
    clientId = "cortex-engine",
  ): {
    deduplicated: boolean;
    self_engram_id: string;
    ai_engram_id: string;
    secrets_scrubbed: number;
    stale_folios: number;
    proposal: Proposal | null;
  } {
    const selfKey = `research:${input.idempotency_key}:self`;
    const aiKey = `research:${input.idempotency_key}:ai`;
    const existingSelf = this.index.hasIdempotencyKey(selfKey);
    const existingAi = this.index.hasIdempotencyKey(aiKey);
    if (existingSelf && existingAi) {
      return {
        deduplicated: true,
        self_engram_id: existingSelf,
        ai_engram_id: existingAi,
        secrets_scrubbed: 0,
        stale_folios: 0,
        proposal: null,
      };
    }

    const platform = mapSourceAppToPlatform(input.source_app);
    const baseTags = [...new Set([...(input.tags ?? []), "research", "kept"])];

    const selfEng = this.append({
      author_role: "self",
      shelf: "kept",
      source_platform: platform,
      source_app: input.source_app,
      idempotency_key: selfKey,
      title: input.title,
      content: input.user_prompt,
      project_slug: input.project_slug ?? null,
      tags: baseTags,
    });

    const sourcesBlock = input.sources.length > 0
      ? `\n\nSources:\n${input.sources.map((s) => `- ${s}`).join("\n")}`
      : "";
    const aiEng = this.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: platform,
      source_app: input.source_app,
      idempotency_key: aiKey,
      title: input.title,
      content: `${input.research_body}${sourcesBlock}`,
      project_slug: input.project_slug ?? null,
      tags: baseTags,
      synapses: [{ target_id: selfEng.engram_id, relation: "provenance", weight: 1.0 }],
    });

    const staleFolios = input.project_slug ? this.index.markFoliosStaleForProject(input.project_slug) : 0;

    // Stage a cited HITL Folio update Proposal without touching any Folio .md file on disk
    const targetFolioSlug = (input.project_slug ?? input.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48)) || "research";
    const proposal: Proposal = {
      proposal_id: makeProposalId(),
      client_id: clientId,
      action: "update_folio",
      status: "pending",
      created_at: new Date().toISOString(),
      payload: {
        folio_id: `fol_${targetFolioSlug}`,
        project_slug: input.project_slug ?? null,
        title: input.title,
        sections: [
          {
            id: "research-prompt",
            heading: "Owner Question",
            author_scope: "self",
            lines: [{ text: selfEng.title, citations: [selfEng.engram_id] }],
          },
          {
            id: "research-findings",
            heading: "AI Research Findings",
            author_scope: "ai",
            lines: [{ text: `${aiEng.title} (${input.sources.length} source(s))`, citations: [aiEng.engram_id] }],
          },
        ],
      },
    };
    this.index.saveProposal(proposal);

    const totalScrubbed =
      (selfEng.redaction_summary?.secrets_scrubbed ?? 0) +
      (aiEng.redaction_summary?.secrets_scrubbed ?? 0);

    return {
      deduplicated: false,
      self_engram_id: selfEng.engram_id,
      ai_engram_id: aiEng.engram_id,
      secrets_scrubbed: totalScrubbed,
      stale_folios: staleFolios,
      proposal,
    };
  }

  /**
   * Scenario B: Auto-ingest conversation turns onto the `saved` shelf.
   * Idempotently deduplicates by (session_id, turn_index, content_hash), scrubs secrets,
   * partitions strictly by author_role, and indexes immediately into FTS5.
   */
  ingestSession(input: IngestSessionInput): {
    session_id: string;
    shelf: "saved";
    ingested_ids: string[];
    skipped_duplicates: number;
    secrets_scrubbed: number;
  } {
    const platform = mapSourceAppToPlatform(input.source_app);
    const ingestedIds: string[] = [];
    let skippedDuplicates = 0;
    let secretsScrubbed = 0;
    let prevEngramId: string | null = null;

    const sorted = [...input.turns].sort((a, b) => a.turn_index - b.turn_index);
    for (const turn of sorted) {
      const contentHash = sha256Hex(turn.content);
      const idempKey = `session:${input.session_id}:${turn.turn_index}:${contentHash}`;
      const existingId = this.index.hasIdempotencyKey(idempKey);
      if (existingId) {
        skippedDuplicates++;
        prevEngramId = existingId;
        continue;
      }

      const synapses = prevEngramId
        ? [{ target_id: prevEngramId, relation: turn.author_role === "self" ? ("authored" as const) : ("provenance" as const), weight: 1.0 }]
        : [];

      const eng = this.append({
        author_role: turn.author_role,
        shelf: "saved",
        source_platform: platform,
        source_app: input.source_app,
        source_conversation_id: input.session_id,
        idempotency_key: idempKey,
        title: `${input.source_app} session ${input.session_id} #${turn.turn_index}`,
        content: turn.content,
        created_at: turn.occurred_at,
        project_slug: input.project_slug ?? null,
        tags: ["auto-ingest", input.source_app],
        synapses,
      });

      prevEngramId = eng.engram_id;
      ingestedIds.push(eng.engram_id);
      secretsScrubbed += eng.redaction_summary?.secrets_scrubbed ?? 0;
    }

    return {
      session_id: input.session_id,
      shelf: "saved",
      ingested_ids: ingestedIds,
      skipped_duplicates: skippedDuplicates,
      secrets_scrubbed: secretsScrubbed,
    };
  }
}

function mapSourceAppToPlatform(sourceApp: string): SourcePlatform {
  const s = sourceApp.toLowerCase();
  if (s.includes("chatgpt") || s.includes("openai")) return "chatgpt";
  if (s.includes("claude")) return "claude";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("memoria")) return "memoria";
  if (s.includes("router")) return "router";
  if (s.includes("antigravity")) return "antigravity";
  return "local";
}
