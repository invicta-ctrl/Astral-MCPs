import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AuditEntry,
  AuthorRole,
  Engram,
  Folio,
  GraphEdge,
  GraphNode,
  PermissionTier,
  Proposal,
  Shelf,
  ShelfFilter,
  SpineSnapshotResponse,
  SynapseRelation,
} from "../types.js";
import { cosineSimilarity, NullEmbeddingProvider, type EmbeddingProvider } from "./embeddings.js";

export interface SearchQuery {
  query: string;
  author_role?: AuthorRole;
  shelf?: ShelfFilter;
  project_slug?: string;
  from?: string;
  to?: string;
  limit?: number;
}

export interface SearchHit {
  engram_id: string;
  title: string;
  snippet: string;
  author_role: AuthorRole;
  shelf: Shelf;
  source_platform: string;
  created_at: string;
  project_slug: string | null;
  pasted_mixed: boolean;
  score: number;
}

export class CortexIndex {
  private readonly db: DatabaseSync;
  private embeddingProvider: EmbeddingProvider;

  constructor(dbPath: string, embeddingProvider: EmbeddingProvider = new NullEmbeddingProvider()) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.embeddingProvider = embeddingProvider;
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  setEmbeddingProvider(provider: EmbeddingProvider): void {
    this.embeddingProvider = provider;
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS engrams (
        engram_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        author_role TEXT NOT NULL CHECK (author_role IN ('self', 'ai', 'other')),
        shelf TEXT NOT NULL DEFAULT 'kept' CHECK (shelf IN ('kept', 'saved')),
        source_platform TEXT NOT NULL,
        source_app TEXT,
        source_conversation_id TEXT,
        idempotency_key TEXT,
        title TEXT NOT NULL,
        content TEXT,
        redacted INTEGER NOT NULL DEFAULT 0,
        private INTEGER NOT NULL DEFAULT 0,
        pasted_mixed INTEGER NOT NULL DEFAULT 0,
        word_count INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        project_slug TEXT,
        version_of TEXT,
        payload_hash TEXT NOT NULL,
        envelope_hash TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_engrams_created_at ON engrams(created_at);
      CREATE INDEX IF NOT EXISTS idx_engrams_project_role ON engrams(project_slug, author_role, source_platform);
      CREATE INDEX IF NOT EXISTS idx_engrams_visibility ON engrams(private, redacted);

      CREATE VIRTUAL TABLE IF NOT EXISTS engrams_fts USING fts5(
        engram_id UNINDEXED,
        title,
        content,
        tags,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS synapses (
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        relation TEXT NOT NULL CHECK (relation IN ('authored', 'provenance', 'inferred')),
        weight REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (source_id, target_id, relation)
      );
      CREATE INDEX IF NOT EXISTS idx_synapses_target ON synapses(target_id);

      CREATE TABLE IF NOT EXISTS embeddings (
        engram_id TEXT PRIMARY KEY,
        backend TEXT NOT NULL,
        vector_blob BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS folios (
        folio_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        intent TEXT NOT NULL,
        project_slug TEXT,
        status TEXT NOT NULL CHECK (status IN ('fresh', 'stale')),
        updated_at TEXT NOT NULL,
        export_path TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_folios_project ON folios(project_slug);

      CREATE TABLE IF NOT EXISTS proposals (
        proposal_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        created_at TEXT NOT NULL,
        decision_note TEXT,
        decided_at TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        client_id TEXT NOT NULL,
        tier TEXT NOT NULL,
        tool_or_resource TEXT NOT NULL,
        allowed INTEGER NOT NULL,
        reason TEXT NOT NULL,
        returned_ids_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.ensureV11Columns();
  }

  private ensureV11Columns(): void {
    const cols = this.db.prepare("PRAGMA table_info(engrams)").all() as Array<Record<string, unknown>>;
    const names = new Set(cols.map((c) => String(c.name)));
    if (!names.has("shelf")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN shelf TEXT NOT NULL DEFAULT 'kept' CHECK (shelf IN ('kept', 'saved'));");
    }
    if (!names.has("source_app")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN source_app TEXT;");
    }
    if (!names.has("idempotency_key")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN idempotency_key TEXT;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_engrams_shelf ON engrams(shelf, private, redacted);");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_engrams_idempotency ON engrams(idempotency_key) WHERE idempotency_key IS NOT NULL;");

    const pCols = this.db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>;
    const pNames = new Set(pCols.map((c) => String(c.name)));
    if (!pNames.has("decision_note")) {
      this.db.exec("ALTER TABLE proposals ADD COLUMN decision_note TEXT;");
    }
    if (!pNames.has("decided_at")) {
      this.db.exec("ALTER TABLE proposals ADD COLUMN decided_at TEXT;");
    }
  }

  hasIdempotencyKey(key: string): string | null {
    const row = this.db
      .prepare("SELECT engram_id FROM engrams WHERE idempotency_key = ?")
      .get(key) as Record<string, unknown> | undefined;
    return row ? String(row.engram_id) : null;
  }

  indexEngram(engram: Engram): void {
    const upsert = this.db.prepare(`
      INSERT INTO engrams (
        engram_id, created_at, author_role, shelf, source_platform, source_app,
        source_conversation_id, idempotency_key, title, content, redacted, private,
        pasted_mixed, word_count, tags_json, project_slug, version_of, payload_hash, envelope_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(engram_id) DO UPDATE SET
        content = excluded.content,
        redacted = excluded.redacted,
        private = excluded.private,
        shelf = excluded.shelf,
        tags_json = excluded.tags_json,
        project_slug = excluded.project_slug
    `);

    upsert.run(
      engram.engram_id,
      engram.created_at,
      engram.author_role,
      engram.shelf ?? "kept",
      engram.source_platform,
      engram.source_app ?? null,
      engram.source_conversation_id,
      engram.idempotency_key ?? null,
      engram.title,
      engram.redacted ? null : engram.content,
      engram.redacted ? 1 : 0,
      engram.private ? 1 : 0,
      engram.pasted_mixed ? 1 : 0,
      engram.word_count,
      JSON.stringify(engram.tags),
      engram.project_slug,
      engram.version_of,
      engram.crypto.payload_hash,
      engram.crypto.envelope_hash,
    );

    // Keep FTS5 strictly free of redacted or private payloads
    this.db.prepare("DELETE FROM engrams_fts WHERE engram_id = ?").run(engram.engram_id);
    if (!engram.redacted && !engram.private && engram.content !== null) {
      this.db
        .prepare("INSERT INTO engrams_fts (engram_id, title, content, tags) VALUES (?, ?, ?, ?)")
        .run(engram.engram_id, engram.title, engram.content, engram.tags.join(" "));
    }

    const insSynapse = this.db.prepare(`
      INSERT OR REPLACE INTO synapses (source_id, target_id, relation, weight)
      VALUES (?, ?, ?, ?)
    `);
    for (const s of engram.synapses) {
      insSynapse.run(engram.engram_id, s.target_id, s.relation, s.weight);
    }

    // Deterministically mark any Folio linked to this project_slug as stale
    if (engram.project_slug) {
      this.markFoliosStaleForProject(engram.project_slug);
    }
  }

  async indexEmbeddingIfAvailable(engram: Engram): Promise<boolean> {
    if (engram.redacted || engram.private || !engram.content) return false;
    const vec = await this.embeddingProvider.embed(`${engram.title}\n${engram.content}`);
    if (!vec) return false;
    const blob = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    this.db
      .prepare("INSERT OR REPLACE INTO embeddings (engram_id, backend, vector_blob) VALUES (?, ?, ?)")
      .run(engram.engram_id, this.embeddingProvider.backend, blob);
    return true;
  }

  markRedacted(engramId: string): void {
    this.db.prepare("UPDATE engrams SET content = NULL, redacted = 1 WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM engrams_fts WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM embeddings WHERE engram_id = ?").run(engramId);
  }

  /**
   * Zero-AI FTS5 BM25 search with title 5x boost and self (non-pasted_mixed) 1.3x boost.
   * Strictly excludes private = 1 and redacted = 1.
   */
  search(q: SearchQuery): SearchHit[] {
    const limit = q.limit ?? 20;
    const safeQuery = q.query
      .replace(/["*^():]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => `"${t}"`)
      .join(" OR ");
    if (!safeQuery) return [];

    const conditions = ["e.private = 0", "e.redacted = 0"];
    const params: Array<string | number> = [safeQuery];

    if (q.author_role) {
      conditions.push("e.author_role = ?");
      params.push(q.author_role);
    }
    if (q.shelf && q.shelf !== "all") {
      conditions.push("e.shelf = ?");
      params.push(q.shelf);
    }
    if (q.project_slug) {
      conditions.push("e.project_slug = ?");
      params.push(q.project_slug);
    }
    if (q.from) {
      conditions.push("e.created_at >= ?");
      params.push(q.from);
    }
    if (q.to) {
      conditions.push("e.created_at <= ?");
      params.push(q.to);
    }

    params.push(limit);

    // SQLite bm25() returns negative scores (more negative = better match).
    // Multiply by -1 to get positive relevance, weighting title=5.0, content=1.0, tags=2.0,
    // and boost author_role='self' (when pasted_mixed=0) by 1.3x.
    const sql = `
      SELECT
        e.engram_id,
        e.title,
        COALESCE(substr(e.content, 1, 240), '') AS snippet,
        e.author_role,
        e.shelf,
        e.source_platform,
        e.created_at,
        e.project_slug,
        e.pasted_mixed,
        (-bm25(engrams_fts, 0.0, 5.0, 1.0, 2.0) + 1.0) *
          CASE WHEN e.author_role = 'self' AND e.pasted_mixed = 0 THEN 1.3 ELSE 1.0 END *
          CASE WHEN e.shelf = 'kept' THEN 1.15 ELSE 1.0 END AS score
      FROM engrams_fts
      JOIN engrams e ON e.engram_id = engrams_fts.engram_id
      WHERE engrams_fts MATCH ?
        AND ${conditions.join(" AND ")}
      ORDER BY score DESC, e.created_at DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      snippet: String(r.snippet),
      author_role: r.author_role as AuthorRole,
      shelf: (r.shelf as Shelf) ?? "kept",
      source_platform: String(r.source_platform),
      created_at: String(r.created_at),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      pasted_mixed: Boolean(r.pasted_mixed),
      score: Number(r.score),
    }));
  }

  async hybridSearch(q: SearchQuery): Promise<SearchHit[]> {
    const ftsHits = this.search(q);
    if (this.embeddingProvider.backend === "none") return ftsHits;
    const qVec = await this.embeddingProvider.embed(q.query);
    if (!qVec) return ftsHits;

    const embRows = this.db
      .prepare(`
        SELECT emb.engram_id, emb.vector_blob, e.author_role, e.pasted_mixed
        FROM embeddings emb
        JOIN engrams e ON e.engram_id = emb.engram_id
        WHERE e.private = 0 AND e.redacted = 0
      `)
      .all() as Array<Record<string, unknown>>;

    const vecScores = new Map<string, number>();
    for (const r of embRows) {
      const buf = r.vector_blob as Uint8Array;
      const vec = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
      const sim = cosineSimilarity(qVec, vec);
      const boost = r.author_role === "self" && !r.pasted_mixed ? 1.3 : 1.0;
      vecScores.set(String(r.engram_id), sim * boost);
    }

    return ftsHits
      .map((h) => ({ ...h, score: h.score + (vecScores.get(h.engram_id) ?? 0) }))
      .sort((a, b) => b.score - a.score);
  }

  queryChronological(options?: { from?: string; to?: string; author_role?: AuthorRole; project_slug?: string; limit?: number }): Array<Record<string, unknown>> {
    const conditions = ["private = 0", "redacted = 0"];
    const params: Array<string | number> = [];
    if (options?.from) { conditions.push("created_at >= ?"); params.push(options.from); }
    if (options?.to) { conditions.push("created_at <= ?"); params.push(options.to); }
    if (options?.author_role) { conditions.push("author_role = ?"); params.push(options.author_role); }
    if (options?.project_slug) { conditions.push("project_slug = ?"); params.push(options.project_slug); }
    params.push(options?.limit ?? 100);

    return this.db
      .prepare(`
        SELECT engram_id, created_at, author_role, source_platform, title, project_slug, pasted_mixed, word_count
        FROM engrams
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at ASC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;
  }

  countByProject(projectSlug: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE project_slug = ? AND redacted = 0")
      .get(projectSlug) as Record<string, unknown>;
    return Number(row?.cnt ?? 0);
  }

  getPublicEngram(engramId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT * FROM engrams WHERE engram_id = ? AND private = 0 AND redacted = 0")
      .get(engramId) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  getNeighbors(engramId: string, relation?: SynapseRelation): GraphEdge[] {
    const relClause = relation ? "AND s.relation = ?" : "";
    const params = relation ? [engramId, engramId, relation] : [engramId, engramId];
    const rows = this.db
      .prepare(`
        SELECT s.source_id, s.target_id, s.relation, s.weight
        FROM synapses s
        JOIN engrams e1 ON e1.engram_id = s.source_id AND e1.private = 0 AND e1.redacted = 0
        JOIN engrams e2 ON e2.engram_id = s.target_id AND e2.private = 0 AND e2.redacted = 0
        WHERE (s.source_id = ? OR s.target_id = ?) ${relClause}
      `)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      source_id: String(r.source_id),
      target_id: String(r.target_id),
      relation: r.relation as SynapseRelation,
      weight: Number(r.weight),
    }));
  }

  getSpineSnapshot(limit = 100, shelf: ShelfFilter = "kept"): SpineSnapshotResponse {
    const shelfClause = shelf === "all" ? "" : "AND shelf = ?";
    const countRow = (shelf === "all"
      ? this.db.prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE private = 0 AND redacted = 0").get()
      : this.db.prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE private = 0 AND redacted = 0 AND shelf = ?").get(shelf)) as Record<string, unknown>;
    const totalNodes = Number(countRow?.cnt ?? 0);

    const params: Array<string | number> = shelf === "all" ? [limit] : [shelf, limit];
    const rows = this.db
      .prepare(`
        SELECT engram_id, title, author_role, created_at, project_slug
        FROM engrams
        WHERE private = 0 AND redacted = 0 ${shelfClause}
        ORDER BY created_at ASC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;

    const idSet = new Set(rows.map((r) => String(r.engram_id)));
    const nodes: GraphNode[] = rows.map((r, idx) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      author_role: r.author_role as AuthorRole,
      created_at: String(r.created_at),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      spine_order: idx,
      branch_depth: r.author_role === "self" ? 0 : 1,
    }));

    const edgeRows = this.db
      .prepare("SELECT source_id, target_id, relation, weight FROM synapses")
      .all() as Array<Record<string, unknown>>;

    const edges: GraphEdge[] = edgeRows
      .filter((e) => idSet.has(String(e.source_id)) && idSet.has(String(e.target_id)))
      .map((e) => ({
        source_id: String(e.source_id),
        target_id: String(e.target_id),
        relation: e.relation as SynapseRelation,
        weight: Number(e.weight),
      }));

    return {
      schema_version: "1.2.0",
      shelf,
      generated_at: new Date().toISOString(),
      nodes,
      edges,
      total_nodes: totalNodes,
      truncated: totalNodes > nodes.length,
    };
  }

  // --- Folios ---
  saveFolio(folio: Folio): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO folios (folio_id, title, intent, project_slug, status, updated_at, export_path, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        folio.folio_id,
        folio.title,
        folio.intent,
        folio.project_slug,
        folio.status,
        folio.updated_at,
        folio.export_path,
        JSON.stringify(folio),
      );
  }

  getFolio(folioIdOrSlug: string): Folio | null {
    const fid = folioIdOrSlug.startsWith("fol_") ? folioIdOrSlug : `fol_${folioIdOrSlug}`;
    const row = this.db.prepare("SELECT payload_json FROM folios WHERE folio_id = ?").get(fid) as Record<string, unknown> | undefined;
    return row ? (JSON.parse(String(row.payload_json)) as Folio) : null;
  }

  listFolios(): Folio[] {
    const rows = this.db.prepare("SELECT payload_json FROM folios ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>;
    return rows.map((r) => JSON.parse(String(r.payload_json)) as Folio);
  }

  markFoliosStaleForProject(projectSlug: string): number {
    const rows = this.db
      .prepare("SELECT folio_id, payload_json FROM folios WHERE project_slug = ? AND status = 'fresh'")
      .all(projectSlug) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const f = JSON.parse(String(r.payload_json)) as Folio;
      f.status = "stale";
      this.saveFolio(f);
    }
    return rows.length;
  }

  // --- Staged HITL Proposals ---
  saveProposal(p: Proposal): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO proposals (proposal_id, client_id, action, status, created_at, decision_note, decided_at, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        p.proposal_id,
        p.client_id,
        p.action,
        p.status,
        p.created_at,
        p.decision_note ?? null,
        p.decided_at ?? null,
        JSON.stringify(p.payload),
      );
  }

  getProposal(proposalId: string): Proposal | null {
    const r = this.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(proposalId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      proposal_id: String(r.proposal_id),
      client_id: String(r.client_id),
      action: r.action as Proposal["action"],
      status: r.status as Proposal["status"],
      created_at: String(r.created_at),
      decision_note: r.decision_note ? String(r.decision_note) : null,
      decided_at: r.decided_at ? String(r.decided_at) : null,
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
    };
  }

  updateProposalStatus(proposalId: string, status: "approved" | "rejected", note?: string | null): Proposal {
    const existing = this.getProposal(proposalId);
    if (!existing) throw new Error(`Proposal not found: ${proposalId}`);
    const updated: Proposal = {
      ...existing,
      status,
      decision_note: note ?? null,
      decided_at: new Date().toISOString(),
    };
    this.saveProposal(updated);
    return updated;
  }

  listProposals(status?: "pending" | "approved" | "rejected"): Proposal[] {
    const rows = status
      ? (this.db.prepare("SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC").all(status) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT * FROM proposals ORDER BY created_at DESC").all() as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      proposal_id: String(r.proposal_id),
      client_id: String(r.client_id),
      action: r.action as Proposal["action"],
      status: r.status as Proposal["status"],
      created_at: String(r.created_at),
      decision_note: r.decision_note ? String(r.decision_note) : null,
      decided_at: r.decided_at ? String(r.decided_at) : null,
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
    }));
  }

  // --- Agent Audit ("Given to Agents") ---
  logAudit(entry: Omit<AuditEntry, "id">): void {
    this.db
      .prepare(`
        INSERT INTO agent_audit (timestamp, client_id, tier, tool_or_resource, allowed, reason, returned_ids_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.timestamp,
        entry.client_id,
        entry.tier,
        entry.tool_or_resource,
        entry.allowed ? 1 : 0,
        entry.reason,
        JSON.stringify(entry.returned_ids),
      );
  }

  listAudit(limit = 100): AuditEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_audit ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      timestamp: String(r.timestamp),
      client_id: String(r.client_id),
      tier: r.tier as PermissionTier,
      tool_or_resource: String(r.tool_or_resource),
      allowed: Boolean(r.allowed),
      reason: String(r.reason),
      returned_ids: JSON.parse(String(r.returned_ids_json)) as string[],
    }));
  }

  // --- Settings (Kill Switch & Client Permissions) ---
  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Record<string, unknown> | undefined;
    return row ? String(row.value) : null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
  }

  getReadingOff(): boolean {
    return this.getSetting("reading_off") === "true";
  }

  setReadingOff(off: boolean): void {
    this.setSetting("reading_off", off ? "true" : "false");
  }

  getWritingOff(): boolean {
    return this.getSetting("writing_off") === "true";
  }

  setWritingOff(off: boolean): void {
    this.setSetting("writing_off", off ? "true" : "false");
  }

  getCounts(): { total: number; public: number; private: number; redacted: number; folios: number; proposals: number } {
    const e = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN private = 0 AND redacted = 0 THEN 1 ELSE 0 END) AS pub,
          SUM(CASE WHEN private = 1 THEN 1 ELSE 0 END) AS priv,
          SUM(CASE WHEN redacted = 1 THEN 1 ELSE 0 END) AS red
        FROM engrams
      `)
      .get() as Record<string, unknown>;
    const f = this.db.prepare("SELECT COUNT(*) AS cnt FROM folios").get() as Record<string, unknown>;
    const p = this.db.prepare("SELECT COUNT(*) AS cnt FROM proposals WHERE status = 'pending'").get() as Record<string, unknown>;
    return {
      total: Number(e.total ?? 0),
      public: Number(e.pub ?? 0),
      private: Number(e.priv ?? 0),
      redacted: Number(e.red ?? 0),
      folios: Number(f.cnt ?? 0),
      proposals: Number(p.cnt ?? 0),
    };
  }
}
