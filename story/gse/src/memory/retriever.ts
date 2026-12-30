import type { ChronicleRow, GseDatabase, NpcMemoryRow } from "./database.js";

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 10);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export interface RetrievalQuery {
  text: string;
  tags?: string[];
  queryVector?: number[];
  limit?: number;
  /** undefined = all chronicle rows (legacy); null = ambient rows only; string = that case. */
  caseId?: string | null;
}

/**
 * Lightweight hybrid RAG retriever combining:
 * 1) SQLite FTS5 BM25 keyword search
 * 2) Optional Float32 cosine similarity over stored embeddings
 * 3) Recency & tag boosts fused via Reciprocal Rank Fusion (RRF)
 * Runs cleanly offline with zero external vector database.
 */
export class HybridRetriever {
  constructor(private readonly db: GseDatabase) {}

  searchChronicle(query: RetrievalQuery): ChronicleRow[] {
    const limit = query.limit ?? 6;
    const ftsQuery = sanitizeFtsQuery(query.text);
    const rrf = new Map<number, number>();
    const byId = new Map<number, ChronicleRow>();
    const k = 60;

    // 1) FTS5 lexical ranking
    if (ftsQuery) {
      try {
        const base = `
          SELECT c.*, bm25(chronicle_fts) as rank
          FROM chronicle_fts f
          JOIN chronicle c ON c.id = f.rowid
          WHERE chronicle_fts MATCH ?`;
        const tail = " ORDER BY rank LIMIT ?";
        const rows = query.caseId === undefined
          ? this.db.db.prepare(`${base}${tail}`).all(ftsQuery, limit * 3) as Array<Record<string, unknown>>
          : query.caseId === null
            ? this.db.db.prepare(`${base} AND c.case_id IS NULL${tail}`).all(ftsQuery, limit * 3) as Array<Record<string, unknown>>
            : this.db.db.prepare(`${base} AND c.case_id = ?${tail}`).all(ftsQuery, query.caseId, limit * 3) as Array<Record<string, unknown>>;
        rows.forEach((r, idx) => {
          const item = this.rowToChronicle(r);
          byId.set(item.id, item);
          rrf.set(item.id, (rrf.get(item.id) ?? 0) + 1 / (k + idx + 1));
        });
      } catch {
        // Malformed query fallback to recency below
      }
    }

    // 2) Optional vector cosine ranking
    if (query.queryVector && query.queryVector.length > 0) {
      const qVec = new Float32Array(query.queryVector);
      const base = `
        SELECT c.*, e.vector_blob
        FROM embeddings e
        JOIN chronicle c ON c.id = e.chronicle_id
        WHERE e.dims = ?`;
      const rows = query.caseId === undefined
        ? this.db.db.prepare(base).all(qVec.length) as Array<Record<string, unknown>>
        : query.caseId === null
          ? this.db.db.prepare(`${base} AND c.case_id IS NULL`).all(qVec.length) as Array<Record<string, unknown>>
          : this.db.db.prepare(`${base} AND c.case_id = ?`).all(qVec.length, query.caseId) as Array<Record<string, unknown>>;
      const scored = rows
        .map((r) => {
          const blob = r.vector_blob as Uint8Array;
          const vec = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
          return { item: this.rowToChronicle(r), sim: cosineSimilarity(qVec, vec) };
        })
        .filter((s) => s.sim > 0.1)
        .sort((a, b) => b.sim - a.sim)
        .slice(0, limit * 3);
      scored.forEach(({ item }, idx) => {
        byId.set(item.id, item);
        rrf.set(item.id, (rrf.get(item.id) ?? 0) + 1.2 / (k + idx + 1));
      });
    }

    // 3) Recency & tag boost
    const recent = this.db.recentChronicle(limit * 3, query.caseId);
    const desiredTags = new Set((query.tags ?? []).map((t) => t.toLowerCase()));
    recent.slice().reverse().forEach((item, idx) => {
      byId.set(item.id, item);
      let boost = 0.6 / (k + idx + 1);
      if (desiredTags.size > 0) {
        const hits = item.tags.filter((t) => desiredTags.has(t.toLowerCase())).length;
        boost += hits * 0.01;
      }
      rrf.set(item.id, (rrf.get(item.id) ?? 0) + boost);
    });

    return [...rrf.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id]) => byId.get(id)!)
      .sort((a, b) => a.id - b.id);
  }

  searchNpcMemory(npcId: string, queryText: string, limit = 8): NpcMemoryRow[] {
    const ftsQuery = sanitizeFtsQuery(queryText);
    const selected = new Map<number, NpcMemoryRow>();
    if (ftsQuery) {
      try {
        const rows = this.db.db.prepare(`
          SELECT m.*, bm25(npc_memory_fts) as rank
          FROM npc_memory_fts f
          JOIN npc_memory m ON m.id = f.rowid
          WHERE npc_memory_fts MATCH ? AND m.npc_id = ?
          ORDER BY rank
          LIMIT ?
        `).all(ftsQuery, npcId, limit) as Array<Record<string, unknown>>;
        for (const r of rows) {
          const item = this.rowToNpcMemory(r);
          selected.set(item.id, item);
        }
      } catch {
        // Fallback to recent memory only
      }
    }
    for (const item of this.db.recentNpcMemory(npcId, limit)) {
      selected.set(item.id, item);
    }
    return [...selected.values()]
      .sort((a, b) => a.id - b.id)
      .slice(-limit);
  }

  private rowToChronicle(r: Record<string, unknown>): ChronicleRow {
    return {
      id: Number(r.id),
      timestamp: Number(r.timestamp),
      act: Number(r.act),
      kind: String(r.kind),
      summary: String(r.summary),
      tags: JSON.parse(String(r.tags_json)),
      nodeId: r.node_id ? String(r.node_id) : null,
      playerIds: JSON.parse(String(r.player_ids_json)),
      caseId: r.case_id ? String(r.case_id) : null,
    };
  }

  private rowToNpcMemory(r: Record<string, unknown>): NpcMemoryRow {
    return {
      id: Number(r.id),
      npcId: String(r.npc_id),
      timestamp: Number(r.timestamp),
      kind: r.kind as NpcMemoryRow["kind"],
      playerId: r.player_id ? String(r.player_id) : null,
      content: String(r.content),
      tags: JSON.parse(String(r.tags_json)),
    };
  }
}
