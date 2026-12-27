import type { RedactionSummary } from "../types.js";

export interface ScrubResult {
  scrubbed: string;
  summary: RedactionSummary;
}

interface SecretRule {
  type: string;
  pattern: RegExp;
  prefixLen?: number;
}

const SECRET_RULES: SecretRule[] = [
  {
    type: "PEM_PRIVATE_KEY",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    prefixLen: 10,
  },
  {
    type: "OPENAI_KEY",
    pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    prefixLen: 7,
  },
  {
    type: "ANTHROPIC_KEY",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    prefixLen: 10,
  },
  {
    type: "GITHUB_TOKEN",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    prefixLen: 8,
  },
  {
    type: "AWS_ACCESS_KEY",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    prefixLen: 8,
  },
  {
    type: "GOOGLE_API_KEY",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    prefixLen: 8,
  },
  {
    type: "JWT",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    prefixLen: 8,
  },
  {
    type: "BEARER_TOKEN",
    pattern: /(Bearer\s+)([A-Za-z0-9._~+/=-]{20,})/gi,
    prefixLen: 6,
  },
];

export function shannonEntropy(value: string): number {
  if (!value.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const CONTEXTUAL_SECRET_RE = /\b(api[_-]?key|secret|token|password|passwd|private[_-]?key|client[_-]?secret)\s*([:=])\s*(["']?)([A-Za-z0-9+/_=-]{24,})\3/gi;

export function scrubSecrets(input: string): ScrubResult {
  let out = input;
  let secretsScrubbed = 0;
  const types = new Set<string>();

  for (const rule of SECRET_RULES) {
    if (rule.type === "BEARER_TOKEN") {
      out = out.replace(rule.pattern, (_match, prefixWord: string, token: string) => {
        if (token.startsWith("[REDACTED:")) return _match;
        secretsScrubbed++;
        types.add(rule.type);
        const prefix = token.slice(0, rule.prefixLen ?? 6);
        return `${prefixWord}[REDACTED:${rule.type}:${prefix}]`;
      });
      continue;
    }

    out = out.replace(rule.pattern, (match: string) => {
      secretsScrubbed++;
      types.add(rule.type);
      const cleanPrefix = match.replace(/[\r\n]/g, "").slice(0, rule.prefixLen ?? 6);
      return `[REDACTED:${rule.type}:${cleanPrefix}]`;
    });
  }

  // Shannon entropy check for high-entropy credential assignments
  out = out.replace(
    CONTEXTUAL_SECRET_RE,
    (full: string, keyName: string, sep: string, quote: string, val: string) => {
      if (val.startsWith("[REDACTED:")) return full;
      if (shannonEntropy(val) >= 4.0) {
        secretsScrubbed++;
        types.add("HIGH_ENTROPY_SECRET");
        const prefix = val.slice(0, 6);
        return `${keyName}${sep}${quote}[REDACTED:HIGH_ENTROPY_SECRET:${prefix}]${quote}`;
      }
      return full;
    },
  );

  return {
    scrubbed: out,
    summary: {
      secrets_scrubbed: secretsScrubbed,
      types: [...types].sort(),
    },
  };
}
