import { readFileSync } from "node:fs";
import { extname } from "node:path";
import AdmZip from "adm-zip";
import { createExtractorFromData } from "node-unrar-js";
import type { AuthorRole, Engram, SourcePlatform, Synapse } from "../types.js";
import type { PartitionedLedger } from "../ledger/store.js";
import { scrubSecrets } from "./scrubber.js";

export interface NormalizedMessage {
  source_platform: SourcePlatform;
  source_conversation_id: string | null;
  title: string;
  author_role: AuthorRole;
  content: string;
  created_at: string;
  project_slug: string | null;
  tags: string[];
}

export interface IngestReport {
  platform: SourcePlatform;
  archive_type: "zip" | "rar" | "json";
  ingested: Engram[];
  secrets_scrubbed: number;
  by_role: Record<AuthorRole, number>;
}

function mapRole(raw: string | undefined | null): AuthorRole {
  const r = (raw ?? "").toLowerCase().trim();
  if (r === "user" || r === "human" || r === "self" || r === "author") return "self";
  if (r === "assistant" || r === "model" || r === "ai" || r === "claude" || r === "gemini" || r === "chatgpt") {
    return "ai";
  }
  return "other";
}

function toIso(ts: unknown): string {
  if (typeof ts === "number" && Number.isFinite(ts)) {
    const ms = ts < 1e12 ? ts * 1000 : ts;
    return new Date(ms).toISOString();
  }
  if (typeof ts === "string" && ts.trim()) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

export function parseChatGptExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const convs = Array.isArray(data) ? data : [];
  const out: NormalizedMessage[] = [];
  for (const conv of convs) {
    if (!conv || typeof conv !== "object") continue;
    const c = conv as Record<string, unknown>;
    const title = typeof c.title === "string" && c.title.trim() ? c.title.trim() : "ChatGPT Conversation";
    const convId = typeof c.id === "string" ? c.id : (typeof c.conversation_id === "string" ? c.conversation_id : null);
    const mapping = c.mapping && typeof c.mapping === "object" ? (c.mapping as Record<string, Record<string, unknown>>) : {};

    const nodes = Object.values(mapping)
      .map((n) => n?.message as Record<string, unknown> | undefined)
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"));

    nodes.sort((a, b) => Number(a.create_time ?? 0) - Number(b.create_time ?? 0));

    for (const msg of nodes) {
      const author = msg.author as Record<string, unknown> | undefined;
      const role = mapRole(typeof author?.role === "string" ? author.role : "other");
      const contentObj = msg.content as Record<string, unknown> | undefined;
      const parts = Array.isArray(contentObj?.parts) ? contentObj.parts : [];
      const text = parts.filter((p): p is string => typeof p === "string").join("\n").trim();
      if (!text) continue;
      out.push({
        source_platform: "chatgpt",
        source_conversation_id: convId,
        title,
        author_role: role,
        content: text,
        created_at: toIso(msg.create_time ?? c.create_time),
        project_slug: projectSlug,
        tags: ["chatgpt"],
      });
    }
  }
  return out;
}

export function parseClaudeExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const convs = Array.isArray(data) ? data : [];
  const out: NormalizedMessage[] = [];
  for (const conv of convs) {
    if (!conv || typeof conv !== "object") continue;
    const c = conv as Record<string, unknown>;
    const title = typeof c.name === "string" && c.name.trim() ? c.name.trim() : "Claude Conversation";
    const convId = typeof c.uuid === "string" ? c.uuid : null;
    const msgs = Array.isArray(c.chat_messages) ? c.chat_messages : [];

    for (const rawMsg of msgs) {
      if (!rawMsg || typeof rawMsg !== "object") continue;
      const m = rawMsg as Record<string, unknown>;
      const role = mapRole(typeof m.sender === "string" ? m.sender : "other");
      let text = typeof m.text === "string" ? m.text.trim() : "";
      if (!text && Array.isArray(m.content)) {
        text = m.content
          .map((part) => (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string" ? (part as Record<string, unknown>).text : ""))
          .filter(Boolean)
          .join("\n")
          .trim();
      }
      if (!text) continue;
      out.push({
        source_platform: "claude",
        source_conversation_id: convId,
        title,
        author_role: role,
        content: text,
        created_at: toIso(m.created_at ?? c.created_at),
        project_slug: projectSlug,
        tags: ["claude"],
      });
    }
  }
  return out;
}

export function parseGeminiExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const items = Array.isArray(data)
    ? data
    : (data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).conversations)
      ? (data as Record<string, unknown>).conversations as unknown[]
      : []);
  const out: NormalizedMessage[] = [];

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;

    // Format A: Structured Gemini conversations with messages[]
    if (Array.isArray(row.messages)) {
      const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : "Gemini Conversation";
      const convId = typeof row.id === "string" ? row.id : null;
      for (const rawMsg of row.messages) {
        if (!rawMsg || typeof rawMsg !== "object") continue;
        const m = rawMsg as Record<string, unknown>;
        const role = mapRole(typeof m.role === "string" ? m.role : (typeof m.author === "string" ? m.author : "other"));
        const text = typeof m.text === "string" ? m.text.trim() : (typeof m.content === "string" ? m.content.trim() : "");
        if (!text) continue;
        out.push({
          source_platform: "gemini",
          source_conversation_id: convId,
          title,
          author_role: role,
          content: text,
          created_at: toIso(m.timestamp ?? m.created_at ?? row.time),
          project_slug: projectSlug,
          tags: ["gemini"],
        });
      }
      continue;
    }

    // Format B: Google Takeout MyActivity.json entries
    const title = typeof row.title === "string" ? row.title.replace(/^Prompted\s+/i, "").trim() : "Gemini Activity";
    const time = toIso(row.time);
    const prompt = typeof row.prompt === "string" ? row.prompt.trim() : (typeof row.title === "string" ? row.title.replace(/^Prompted\s+/i, "").trim() : "");
    if (prompt) {
      out.push({
        source_platform: "gemini",
        source_conversation_id: typeof row.id === "string" ? row.id : null,
        title: title || "Gemini Activity",
        author_role: "self",
        content: prompt,
        created_at: time,
        project_slug: projectSlug,
        tags: ["gemini"],
      });
    }
    const response = typeof row.response === "string"
      ? row.response.trim()
      : (Array.isArray(row.safeHtmlItem) && row.safeHtmlItem[0] && typeof (row.safeHtmlItem[0] as Record<string, unknown>).html === "string"
        ? String((row.safeHtmlItem[0] as Record<string, unknown>).html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
        : "");
    if (response) {
      out.push({
        source_platform: "gemini",
        source_conversation_id: typeof row.id === "string" ? row.id : null,
        title: title || "Gemini Activity",
        author_role: "ai",
        content: response,
        created_at: time,
        project_slug: projectSlug,
        tags: ["gemini"],
      });
    }
  }
  return out;
}

async function extractJsonFilesFromArchive(archivePath: string): Promise<{ archiveType: "zip" | "rar" | "json"; files: Array<{ name: string; text: string }> }> {
  const ext = extname(archivePath).toLowerCase();
  const buf = readFileSync(archivePath);

  if (ext === ".json") {
    return { archiveType: "json", files: [{ name: archivePath, text: buf.toString("utf8") }] };
  }

  if (ext === ".zip") {
    const zip = new AdmZip(buf);
    const files: Array<{ name: string; text: string }> = [];
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      if (entry.entryName.toLowerCase().endsWith(".json")) {
        files.push({ name: entry.entryName, text: entry.getData().toString("utf8") });
      }
    }
    return { archiveType: "zip", files };
  }

  if (ext === ".rar") {
    const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const extractor = await createExtractorFromData({ data: arrayBuffer });
    const extracted = extractor.extract();
    const files: Array<{ name: string; text: string }> = [];
    for (const file of extracted.files) {
      if (file.fileHeader.flags.directory) continue;
      if (file.fileHeader.name.toLowerCase().endsWith(".json") && file.extraction) {
        files.push({
          name: file.fileHeader.name,
          text: Buffer.from(file.extraction).toString("utf8"),
        });
      }
    }
    return { archiveType: "rar", files };
  }

  throw new Error(`Unsupported archive extension: ${ext} (expected .zip, .rar, or .json)`);
}

export async function ingestOfficialExport(
  archivePath: string,
  platform: "chatgpt" | "claude" | "gemini",
  ledger: PartitionedLedger,
  options?: { project_slug?: string | null; onEngram?: (engram: Engram) => void },
): Promise<IngestReport> {
  const { archiveType, files } = await extractJsonFilesFromArchive(archivePath);
  const projectSlug = options?.project_slug ?? null;
  const normalized: NormalizedMessage[] = [];

  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch {
      continue;
    }
    if (platform === "chatgpt") normalized.push(...parseChatGptExport(parsed, projectSlug));
    else if (platform === "claude") normalized.push(...parseClaudeExport(parsed, projectSlug));
    else if (platform === "gemini") normalized.push(...parseGeminiExport(parsed, projectSlug));
  }

  const ingested: Engram[] = [];
  const byRole: Record<AuthorRole, number> = { self: 0, ai: 0, other: 0 };
  let totalSecretsScrubbed = 0;

  // Track last engram per conversation to wire provenance synapses cleanly
  const lastByConv = new Map<string, string>();

  for (const msg of normalized) {
    // Scrub secrets strictly BEFORE hitting disk
    const titleScrub = scrubSecrets(msg.title);
    const bodyScrub = scrubSecrets(msg.content);
    const combinedTypes = [...new Set([...titleScrub.summary.types, ...bodyScrub.summary.types])].sort();
    const count = titleScrub.summary.secrets_scrubbed + bodyScrub.summary.secrets_scrubbed;
    totalSecretsScrubbed += count;

    const synapses: Synapse[] = [];
    const convKey = msg.source_conversation_id ?? msg.title;
    const prevInConv = lastByConv.get(convKey);
    if (prevInConv) {
      synapses.push({
        target_id: prevInConv,
        relation: msg.author_role === "self" ? "authored" : "provenance",
        weight: 1.0,
      });
    }

    const engram = ledger.append({
      author_role: msg.author_role,
      source_platform: msg.source_platform,
      source_conversation_id: msg.source_conversation_id,
      title: titleScrub.scrubbed,
      content: bodyScrub.scrubbed,
      created_at: msg.created_at,
      project_slug: msg.project_slug,
      tags: msg.tags,
      synapses,
      redaction_summary: {
        secrets_scrubbed: count,
        types: combinedTypes,
      },
    });

    lastByConv.set(convKey, engram.engram_id);
    byRole[engram.author_role]++;
    ingested.push(engram);
    options?.onEngram?.(engram);
  }

  return {
    platform,
    archive_type: archiveType,
    ingested,
    secrets_scrubbed: totalSecretsScrubbed,
    by_role: byRole,
  };
}
