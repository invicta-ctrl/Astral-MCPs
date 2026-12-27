import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../ledger/crypto.js";
import { makeBatchId } from "../ledger/ulid.js";

// Standard OpenTimestamps v1 binary file header magic bytes
export const OTS_HEADER_MAGIC = Buffer.from([
  0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73,
  0x00, 0x00, 0x50, 0x72, 0x6f, 0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94,
]);
const OTS_VERSION = Buffer.from([0x01]);
const OTS_OP_SHA256 = Buffer.from([0x08]);

export interface MerkleProofStep {
  position: "left" | "right";
  hash: string;
}

export interface MerkleBatchResult {
  batch_id: string;
  created_at: string;
  leaf_count: number;
  merkle_root: string;
  ots_path: string;
  manifest_path: string;
  leaves: string[];
}

export function computeMerkleRoot(hashes: string[]): string {
  if (hashes.length === 0) {
    throw new Error("Cannot compute Merkle root of empty batch");
  }
  let level = [...hashes];
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      next.push(sha256Hex(`${left}:${right}`));
    }
    level = next;
  }
  return level[0];
}

export function generateInclusionProof(hashes: string[], targetIndex: number): MerkleProofStep[] {
  if (targetIndex < 0 || targetIndex >= hashes.length) {
    throw new Error(`Invalid targetIndex ${targetIndex} for batch size ${hashes.length}`);
  }
  const steps: MerkleProofStep[] = [];
  let level = [...hashes];
  let idx = targetIndex;

  while (level.length > 1) {
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : Math.min(idx + 1, level.length - 1);
    steps.push({
      position: isRight ? "left" : "right",
      hash: level[siblingIdx],
    });
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      next.push(sha256Hex(`${left}:${right}`));
    }
    level = next;
    idx = Math.floor(idx / 2);
  }
  return steps;
}

export function verifyInclusionProof(leafHash: string, proof: MerkleProofStep[], expectedRoot: string): boolean {
  let current = leafHash;
  for (const step of proof) {
    current = step.position === "left"
      ? sha256Hex(`${step.hash}:${current}`)
      : sha256Hex(`${current}:${step.hash}`);
  }
  return current === expectedRoot;
}

/**
 * Anchors a batch of envelope_hash digests into a local OpenTimestamps (.ots) commitment file
 * with zero content upload. The .ots file contains the OTS v1 magic header, SHA-256 hash op,
 * and raw 32-byte Merkle root digest.
 */
export function createOtsBatch(envelopeHashes: string[], proofsDir: string): MerkleBatchResult {
  mkdirSync(proofsDir, { recursive: true });
  const batchId = makeBatchId();
  const createdAt = new Date().toISOString();
  const merkleRoot = computeMerkleRoot(envelopeHashes);

  const rootBytes = Buffer.from(merkleRoot, "hex");
  const otsBytes = Buffer.concat([OTS_HEADER_MAGIC, OTS_VERSION, OTS_OP_SHA256, rootBytes]);
  const otsPath = join(proofsDir, `${batchId}.ots`);
  writeFileSync(otsPath, otsBytes);

  const manifestPath = join(proofsDir, `${batchId}.manifest.json`);
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        batch_id: batchId,
        created_at: createdAt,
        merkle_root: merkleRoot,
        ots_path: otsPath,
        leaves: envelopeHashes,
      },
      null,
      2,
    ),
    "utf8",
  );

  return {
    batch_id: batchId,
    created_at: createdAt,
    leaf_count: envelopeHashes.length,
    merkle_root: merkleRoot,
    ots_path: otsPath,
    manifest_path: manifestPath,
    leaves: envelopeHashes,
  };
}

export function verifyOtsFile(otsPath: string, expectedMerkleRoot: string): boolean {
  const bytes = readFileSync(otsPath);
  const minLen = OTS_HEADER_MAGIC.length + 2 + 32;
  if (bytes.length < minLen) return false;
  if (!bytes.subarray(0, OTS_HEADER_MAGIC.length).equals(OTS_HEADER_MAGIC)) return false;
  const version = bytes[OTS_HEADER_MAGIC.length];
  const op = bytes[OTS_HEADER_MAGIC.length + 1];
  if (version !== 0x01 || op !== 0x08) return false;
  const digestHex = bytes.subarray(OTS_HEADER_MAGIC.length + 2, OTS_HEADER_MAGIC.length + 34).toString("hex");
  return digestHex === expectedMerkleRoot;
}
