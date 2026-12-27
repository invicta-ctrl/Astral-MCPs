import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { Engram } from "../types.js";

export const GENESIS_PREV_HASH = "0".repeat(64);

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function generateSalt(): string {
  return randomBytes(16).toString("hex");
}

export function canonicalHeader(engram: Omit<Engram, "content" | "crypto" | "redacted">): string {
  return JSON.stringify({
    engram_id: engram.engram_id,
    schema_version: engram.schema_version,
    created_at: engram.created_at,
    author_role: engram.author_role,
    shelf: engram.shelf ?? "kept",
    source_platform: engram.source_platform,
    source_conversation_id: engram.source_conversation_id,
    title: engram.title,
    private: engram.private,
    pasted_mixed: engram.pasted_mixed,
    word_count: engram.word_count,
    tags: [...engram.tags].sort(),
    project_slug: engram.project_slug,
    version_of: engram.version_of,
  });
}

export function computePayloadHash(salt: string, content: string): string {
  return sha256Hex(`${salt}:${content}`);
}

export function computeEnvelopeHash(
  prevHash: string,
  engram: Omit<Engram, "content" | "crypto" | "redacted">,
  payloadHash: string,
): string {
  return sha256Hex(`${prevHash}:${canonicalHeader(engram)}:${payloadHash}`);
}

/**
 * Encryption-at-rest hook backed by Windows DPAPI (CurrentUser scope) when available,
 * with a local AES-256-GCM fallback derived from keyRef for non-Windows or headless tests.
 */
export interface AtRestCipher {
  protect(plaintext: string): string;
  unprotect(ciphertext: string): string;
}

export function createAtRestCipher(keyRef: string | null, useDpapi = process.platform === "win32"): AtRestCipher {
  if (!keyRef) {
    return {
      protect: (p) => p,
      unprotect: (c) => c,
    };
  }
  if (useDpapi && process.platform === "win32" && keyRef.startsWith("dpapi:")) {
    return {
      protect(plaintext: string): string {
        const b64 = Buffer.from(plaintext, "utf8").toString("base64");
        const script = `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${b64}'); $e=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($e)`;
        return "dpapi:" + execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8" }).trim();
      },
      unprotect(ciphertext: string): string {
        if (!ciphertext.startsWith("dpapi:")) return ciphertext;
        const b64 = ciphertext.slice(6);
        const script = `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${b64}'); $d=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [System.Text.Encoding]::UTF8.GetString($d)`;
        return execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8" }).trimEnd();
      },
    };
  }

  const key = createHash("sha256").update(`astral-cortex-at-rest:${keyRef}`).digest();
  return {
    protect(plaintext: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `aes256gcm:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
    },
    unprotect(ciphertext: string): string {
      if (!ciphertext.startsWith("aes256gcm:")) return ciphertext;
      const [, ivHex, tagHex, dataHex] = ciphertext.split(":");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
      decipher.setAuthTag(Buffer.from(tagHex, "hex"));
      const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]);
      return dec.toString("utf8");
    },
  };
}
