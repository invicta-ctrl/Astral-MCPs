import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthorRole, Engram, RedactionSummary, Shelf, SourcePlatform, Synapse } from "../types.js";
import {
  GENESIS_PREV_HASH,
  computeEnvelopeHash,
  computePayloadHash,
  createAtRestCipher,
  generateSalt,
  type AtRestCipher,
} from "./crypto.js";
import { makeEngramId } from "./ulid.js";

export const PARTITION_FILES: Record<AuthorRole, string> = {
  self: "engrams_self.ndjson",
  ai: "engrams_ai.ndjson",
  other: "engrams_other.ndjson",
};

export interface AppendEngramInput {
  author_role: AuthorRole;
  shelf?: Shelf;
  source_platform: SourcePlatform;
  source_app?: string | null;
  source_conversation_id?: string | null;
  idempotency_key?: string | null;
  title: string;
  content: string;
  created_at?: string;
  private?: boolean;
  tags?: string[];
  project_slug?: string | null;
  version_of?: string | null;
  synapses?: Synapse[];
  redaction_summary?: RedactionSummary;
}

export interface ChainVerificationResult {
  author_role: AuthorRole;
  valid: boolean;
  count: number;
  redacted_count: number;
  head_hash: string;
  errors: string[];
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export class PartitionedLedger {
  private readonly cipher: AtRestCipher;

  constructor(private readonly ledgerDir: string, keyRef: string | null = null) {
    mkdirSync(this.ledgerDir, { recursive: true });
    this.cipher = createAtRestCipher(keyRef);
  }

  partitionPath(role: AuthorRole): string {
    return join(this.ledgerDir, PARTITION_FILES[role]);
  }

  readPartition(role: AuthorRole): Engram[] {
    const filePath = this.partitionPath(role);
    if (!existsSync(filePath)) return [];
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.map((line) => JSON.parse(this.cipher.unprotect(line)) as Engram);
  }

  readAll(): Engram[] {
    return [
      ...this.readPartition("self"),
      ...this.readPartition("ai"),
      ...this.readPartition("other"),
    ];
  }

  getById(engramId: string): Engram | null {
    for (const role of ["self", "ai", "other"] as const) {
      const found = this.readPartition(role).find((e) => e.engram_id === engramId);
      if (found) return found;
    }
    return null;
  }

  append(input: AppendEngramInput): Engram {
    const existing = this.readPartition(input.author_role);
    const prevHash = existing.length > 0 ? existing[existing.length - 1].crypto.envelope_hash : GENESIS_PREV_HASH;

    if (input.version_of) {
      const prior = this.getById(input.version_of);
      if (!prior) {
        throw new Error(`Cannot create version_of nonexistent engram: ${input.version_of}`);
      }
    }

    const wordCount = countWords(input.content);
    const pastedMixed = input.author_role === "self" && wordCount > 500;
    const engramId = makeEngramId();
    const createdAt = input.created_at ?? new Date().toISOString();
    const salt = generateSalt();
    const payloadHash = computePayloadHash(salt, input.content);

    const headerBase = {
      engram_id: engramId,
      schema_version: "1.1.0" as const,
      created_at: createdAt,
      author_role: input.author_role,
      shelf: (input.shelf ?? "kept") as Shelf,
      source_platform: input.source_platform,
      source_app: input.source_app ?? null,
      source_conversation_id: input.source_conversation_id ?? null,
      idempotency_key: input.idempotency_key ?? null,
      title: input.title,
      private: Boolean(input.private),
      pasted_mixed: pastedMixed,
      word_count: wordCount,
      tags: input.tags ?? [],
      project_slug: input.project_slug ?? null,
      version_of: input.version_of ?? null,
      synapses: input.synapses ?? [],
      ...(input.redaction_summary ? { redaction_summary: input.redaction_summary } : {}),
    };

    const envelopeHash = computeEnvelopeHash(prevHash, headerBase, payloadHash);
    const engram: Engram = {
      ...headerBase,
      content: input.content,
      redacted: false,
      crypto: {
        salt,
        payload_hash: payloadHash,
        prev_hash: prevHash,
        envelope_hash: envelopeHash,
        merkle_batch_id: null,
        ots_proof_path: null,
      },
    };

    const encoded = this.cipher.protect(JSON.stringify(engram));
    appendFileSync(this.partitionPath(input.author_role), encoded + "\n", "utf8");
    return engram;
  }

  /**
   * Local cryptographic redaction: wipes content and salt while preserving payload_hash and envelope_hash,
   * keeping the entire partition hash chain 100% verifiable without exposing redacted bytes.
   */
  redact(engramId: string): Engram {
    for (const role of ["self", "ai", "other"] as const) {
      const items = this.readPartition(role);
      const idx = items.findIndex((e) => e.engram_id === engramId);
      if (idx === -1) continue;

      const updated: Engram = {
        ...items[idx],
        content: null,
        redacted: true,
        crypto: {
          ...items[idx].crypto,
          salt: null,
        },
      };
      items[idx] = updated;
      const serialized = items.map((e) => this.cipher.protect(JSON.stringify(e))).join("\n") + "\n";
      writeFileSync(this.partitionPath(role), serialized, "utf8");
      return updated;
    }
    throw new Error(`Engram not found for redaction: ${engramId}`);
  }

  attachProof(engramIds: string[], batchId: string, otsProofPath: string): number {
    const idSet = new Set(engramIds);
    let updatedCount = 0;
    for (const role of ["self", "ai", "other"] as const) {
      const items = this.readPartition(role);
      let changed = false;
      for (const item of items) {
        if (idSet.has(item.engram_id)) {
          item.crypto.merkle_batch_id = batchId;
          item.crypto.ots_proof_path = otsProofPath;
          changed = true;
          updatedCount++;
        }
      }
      if (changed) {
        const serialized = items.map((e) => this.cipher.protect(JSON.stringify(e))).join("\n") + "\n";
        writeFileSync(this.partitionPath(role), serialized, "utf8");
      }
    }
    return updatedCount;
  }

  verifyPartition(role: AuthorRole): ChainVerificationResult {
    const items = this.readPartition(role);
    const errors: string[] = [];
    let prevHash = GENESIS_PREV_HASH;
    let redactedCount = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.author_role !== role) {
        errors.push(`Row ${i} (${item.engram_id}): author_role=${item.author_role} in ${role} partition`);
      }
      if (item.crypto.prev_hash !== prevHash) {
        errors.push(`Row ${i} (${item.engram_id}): prev_hash mismatch`);
      }

      if (item.redacted) {
        redactedCount++;
        if (item.content !== null || item.crypto.salt !== null) {
          errors.push(`Row ${i} (${item.engram_id}): redacted entry still holds content or salt`);
        }
      } else {
        if (item.content === null || item.crypto.salt === null) {
          errors.push(`Row ${i} (${item.engram_id}): non-redacted entry missing content or salt`);
        } else {
          const expectedPayload = computePayloadHash(item.crypto.salt, item.content);
          if (expectedPayload !== item.crypto.payload_hash) {
            errors.push(`Row ${i} (${item.engram_id}): payload_hash mismatch`);
          }
        }
      }

      const expectedEnvelope = computeEnvelopeHash(prevHash, item, item.crypto.payload_hash);
      if (expectedEnvelope !== item.crypto.envelope_hash) {
        errors.push(`Row ${i} (${item.engram_id}): envelope_hash mismatch`);
      }
      prevHash = item.crypto.envelope_hash;
    }

    return {
      author_role: role,
      valid: errors.length === 0,
      count: items.length,
      redacted_count: redactedCount,
      head_hash: prevHash,
      errors,
    };
  }

  verifyAll(): ChainVerificationResult[] {
    return (["self", "ai", "other"] as const).map((r) => this.verifyPartition(r));
  }
}
