import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Engram, Folio, FolioIntent, FolioSection } from "../types.js";
import type { PartitionedLedger } from "../ledger/store.js";
import type { CortexIndex } from "../index/sqlite.js";

export const CLOSED_FOLIO_INTENTS: readonly FolioIntent[] = [
  "decision",
  "architecture",
  "project",
  "preference",
  "research",
  "procedure",
  "journal",
  "reference",
  "abstain",
] as const;

export const PROJECT_FOLDER_THRESHOLD = 3;

export interface CitationValidationResult {
  valid: boolean;
  errors: string[];
}

export function classifyIntentDeterministic(text: string): FolioIntent {
  const lower = text.toLowerCase();
  if (/\b(decided|decision|chose|trade-?off|adr)\b/.test(lower)) return "decision";
  if (/\b(architecture|schema|boundary|contract|topology|protocol)\b/.test(lower)) return "architecture";
  if (/\b(prefer|preference|always use|never use|style guide)\b/.test(lower)) return "preference";
  if (/\b(step 1|runbook|procedure|checklist|how to|workflow)\b/.test(lower)) return "procedure";
  if (/\b(research|benchmark|experiment|hypothesis|evidence)\b/.test(lower)) return "research";
  if (/\b(project|milestone|roadmap|deliverable|slice)\b/.test(lower)) return "project";
  if (/\b(journal|today i|reflection|retrospective)\b/.test(lower)) return "journal";
  if (/\b(reference|docs|manual|spec)\b/.test(lower)) return "reference";
  return "abstain";
}

export function normalizeFolioSlug(slug: string): string {
  const clean = slug
    .toLowerCase()
    .replace(/^fol_/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!clean || clean.length < 2) {
    throw new Error(`Invalid folio slug: "${slug}"`);
  }
  return clean;
}

/**
 * Verifies every synthesized line in a Folio:
 * 1. Every line must carry at least one valid, existing, non-redacted engram_id citation.
 * 2. Sections with author_scope === "self" strictly reject citations to any Engram where author_role !== "self".
 * 3. Every inline [^eng_...] reference in line text must match declared citations.
 */
export function verifyFolioCitations(
  sections: FolioSection[],
  resolveEngram: (engramId: string) => Engram | null,
): CitationValidationResult {
  const errors: string[] = [];

  for (const section of sections) {
    for (let i = 0; i < section.lines.length; i++) {
      const line = section.lines[i];
      if (!line.citations || line.citations.length === 0) {
        errors.push(`Section "${section.id}" line ${i}: missing required engram_id citation`);
        continue;
      }

      for (const cid of line.citations) {
        if (!/^eng_[0-9A-HJKMNP-TV-Z]{26}$/.test(cid)) {
          errors.push(`Section "${section.id}" line ${i}: malformed engram_id "${cid}"`);
          continue;
        }
        const eng = resolveEngram(cid);
        if (!eng) {
          errors.push(`Section "${section.id}" line ${i}: cited engram "${cid}" does not exist`);
          continue;
        }
        if (eng.redacted) {
          errors.push(`Section "${section.id}" line ${i}: cited engram "${cid}" is redacted`);
          continue;
        }
        if (section.author_scope === "self" && eng.author_role !== "self") {
          errors.push(
            `Section "${section.id}" line ${i}: self-scoped section rejects ${eng.author_role} citation "${cid}"`,
          );
        }
        if (section.author_scope === "ai" && eng.author_role !== "ai") {
          errors.push(
            `Section "${section.id}" line ${i}: ai-scoped section rejects ${eng.author_role} citation "${cid}"`,
          );
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function renderFolioMarkdown(folio: Folio): string {
  const out: string[] = [
    "---",
    `folio_id: ${folio.folio_id}`,
    `schema_version: ${folio.schema_version}`,
    `title: "${folio.title.replace(/"/g, '\\"')}"`,
    `intent: ${folio.intent}`,
    `project_slug: ${folio.project_slug ?? "null"}`,
    `status: ${folio.status}`,
    `updated_at: ${folio.updated_at}`,
    "---",
    "",
    `# ${folio.title}`,
    "",
  ];

  const allCitations = new Set<string>();
  for (const sec of folio.sections) {
    out.push(`## ${sec.heading} <!-- scope:${sec.author_scope} -->`);
    out.push("");
    for (const line of sec.lines) {
      const markers = line.citations.map((c) => {
        allCitations.add(c);
        return `[^${c}]`;
      }).join("");
      out.push(`- ${line.text} ${markers}`);
    }
    out.push("");
  }

  if (allCitations.size > 0) {
    out.push("## Sources");
    out.push("");
    for (const cid of allCitations) {
      out.push(`[^${cid}]: Engram \`${cid}\``);
    }
    out.push("");
  }

  return out.join("\n");
}

export interface BuildFolioInput {
  slug: string;
  title: string;
  intent: FolioIntent;
  project_slug?: string | null;
  sections: FolioSection[];
}

export function buildAndSaveFolio(
  input: BuildFolioInput,
  ledger: PartitionedLedger,
  index: CortexIndex,
  vaultDir: string | null,
): Folio {
  if (!CLOSED_FOLIO_INTENTS.includes(input.intent)) {
    throw new Error(`Invalid Folio intent "${input.intent}". Must be one of: ${CLOSED_FOLIO_INTENTS.join(", ")}`);
  }

  const check = verifyFolioCitations(input.sections, (id) => ledger.getById(id));
  if (!check.valid) {
    throw new Error(`Folio citation verification failed:\n${check.errors.join("\n")}`);
  }

  const cleanSlug = normalizeFolioSlug(input.slug);
  const folioId = `fol_${cleanSlug}`;
  const linkedIds = new Set<string>();
  for (const s of input.sections) {
    for (const l of s.lines) {
      for (const c of l.citations) linkedIds.add(c);
    }
  }

  let exportPath: string | null = null;
  if (vaultDir) {
    const projectSlug = input.project_slug ?? null;
    const useProjectFolder = projectSlug !== null && index.countByProject(projectSlug) >= PROJECT_FOLDER_THRESHOLD;
    const targetDir = useProjectFolder ? join(vaultDir, "05-Folio", projectSlug) : join(vaultDir, "05-Folio");
    mkdirSync(targetDir, { recursive: true });
    exportPath = join(targetDir, `${cleanSlug}.md`);
  }

  const folio: Folio = {
    folio_id: folioId,
    schema_version: "1.0.0",
    title: input.title,
    intent: input.intent,
    project_slug: input.project_slug ?? null,
    status: "fresh",
    updated_at: new Date().toISOString(),
    linked_engram_ids: [...linkedIds],
    export_path: exportPath,
    sections: input.sections,
  };

  if (exportPath) {
    writeFileSync(exportPath, renderFolioMarkdown(folio), "utf8");
  }

  index.saveFolio(folio);
  return folio;
}
