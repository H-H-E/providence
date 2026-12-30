import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type FactKind = "canon" | "declared" | "emergent";

export interface WorldRow {
  worldId: string;
  storyId: string;
  storyVersion: string;
  act: number;
  clockSec: number;
  activeNodeIds: string[];
  completedNodeIds: string[];
  nodeEnteredAt: Record<string, number>;
  escalationTiers: Record<string, number>;
}

export interface PlayerAdvancement {
  id: string;
  title: string;
  at: number;
}

export interface PlayerCraftEntry {
  itemId: string;
  count: number;
  lastAt: number;
}

export interface PlayerThreadRow {
  playerId: string;
  name: string;
  zoneId: string | null;
  party: Array<{ species: string; level: number; types: string[]; hpRatio: number }>;
  pokedexSeen: number;
  pokedexCaught: number;
  tags: string[];
  clues: string[];
  badges: string[];
  advancements: PlayerAdvancement[];
  craftHistory: PlayerCraftEntry[];
  /** Generic adapter-agnostic numeric counters (e.g. from core:player_stat). */
  stats: Record<string, number>;
  updatedAt: number;
}

export interface NpcStateRow {
  npcId: string;
  zoneId: string;
  movementMode: "anchored" | "patrol" | "wandering";
  agenda: string;
  mood: string;
  beliefs: string[];
  relationships: Record<string, number>;
  updatedAt: number;
}

export interface ChronicleRow {
  id: number;
  timestamp: number;
  act: number;
  kind: string;
  summary: string;
  tags: string[];
  nodeId: string | null;
  playerIds: string[];
  caseId: string | null;
}

export interface CaseRow {
  caseId: string;
  adapterWorldId: string;
  leadId: string | null;
  title: string | null;
  createdAt: number;
  closedAt: number | null;
}

export interface CaseDoneRow {
  caseId: string;
  seq: number;
  kind: string;
  title: string;
  description: string | null;
  createdAt: number;
}

export interface CompanionshipRow {
  adapterWorldId: string;
  playerA: string;
  playerB: string;
  seconds: number;
  lastSeenAt: number | null;
  nearUntil: number;
  near: boolean;
}

export interface CaseNpcZoneRow {
  caseId: string;
  actorId: string;
  zoneId: string;
  updatedAt: number;
}

export interface PlayerProgressRow {
  caseId: string;
  playerId: string;
  activeNodeIds: string[];
  completedNodeIds: string[];
  nodeEnteredAt: Record<string, number>;
  updatedAt: number;
}

export interface PlayerNodeChoiceRow {
  caseId: string;
  playerId: string;
  nodeId: string;
  choiceId: string;
  chosenAt: number;
}

export interface NpcMemoryRow {
  id: number;
  npcId: string;
  timestamp: number;
  kind: "conversation" | "witnessed" | "overheard" | "directive";
  playerId: string | null;
  content: string;
  tags: string[];
}

export interface LlmUsageRow {
  id: number;
  timestamp: number;
  day: string;
  slot: "macro" | "micro" | string;
  purpose: string;
  provider: string;
  model: string;
  playerId: string | null;
  caseId: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimated: boolean;
  durationMs: number;
  ok: boolean;
}

export interface LlmUsageInsert {
  timestamp?: number;
  day: string;
  slot: "macro" | "micro" | string;
  purpose: string;
  provider: string;
  model: string;
  playerId?: string | null;
  caseId?: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimated?: boolean;
  durationMs?: number;
  ok?: boolean;
}

export interface LlmUsageBreakdown {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface LlmUsageSummary {
  totals: LlmUsageBreakdown & {
    okCalls: number;
    failedCalls: number;
    estimatedCalls: number;
  };
  byDay: Array<LlmUsageBreakdown & { day: string }>;
  bySlot: Record<string, LlmUsageBreakdown>;
  byPurpose: Record<string, { calls: number; totalTokens: number }>;
  byModel: Record<string, { calls: number; totalTokens: number }>;
  byPlayer: Array<LlmUsageBreakdown & { playerId: string }>;
  blocks: Array<{ day: string; count: number }>;
}

export interface DialogueCacheRow {
  cacheKey: string;
  scope: "global" | "player";
  worldId: string;
  caseId: string | null;
  playerId: string | null;
  npcId: string;
  npcSchemaHash: string;
  signatureJson: string;
  payloadJson: string;
  payloadBytes: number;
  createdAt: number;
  lastUsedAt: number;
  hits: number;
}

/**
 * Single-file SQLite persistence using Node 22 built-in node:sqlite + FTS5.
 * Tuned for low memory footprint inside a Docker sidecar.
 */
export class GseDatabase {
  readonly db: DatabaseSync;

  constructor(filePath: string) {
    if (filePath !== ":memory:") {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -8000;
      PRAGMA foreign_keys = ON;
    `);
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS councils_v1 (world_id TEXT PRIMARY KEY, state TEXT NOT NULL);

      CREATE TABLE IF NOT EXISTS cases_v1 (
        case_id TEXT PRIMARY KEY,
        adapter_world_id TEXT NOT NULL,
        lead_id TEXT,
        title TEXT,
        created_at INTEGER NOT NULL,
        closed_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS case_members_v1 (
        case_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, player_id)
      );

      CREATE TABLE IF NOT EXISTS worlds (
        world_id TEXT PRIMARY KEY,
        story_id TEXT NOT NULL,
        story_version TEXT NOT NULL,
        act INTEGER NOT NULL DEFAULT 1,
        clock_sec INTEGER NOT NULL DEFAULT 0,
        active_nodes_json TEXT NOT NULL DEFAULT '[]',
        completed_nodes_json TEXT NOT NULL DEFAULT '[]',
        node_entered_at_json TEXT NOT NULL DEFAULT '{}',
        escalation_tiers_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS facts (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        kind TEXT NOT NULL,
        value_json TEXT NOT NULL,
        reason TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      );

      CREATE TABLE IF NOT EXISTS player_threads (
        player_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        zone_id TEXT,
        party_json TEXT NOT NULL DEFAULT '[]',
        pokedex_seen INTEGER NOT NULL DEFAULT 0,
        pokedex_caught INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        clues_json TEXT NOT NULL DEFAULT '[]',
        badges_json TEXT NOT NULL DEFAULT '[]',
        advancements_json TEXT NOT NULL DEFAULT '[]',
        crafts_json TEXT NOT NULL DEFAULT '[]',
        stats_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chronicle (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        act INTEGER NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        node_id TEXT,
        player_ids_json TEXT NOT NULL DEFAULT '[]',
        case_id TEXT
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS chronicle_fts USING fts5(
        summary,
        tags,
        content='chronicle',
        content_rowid='id'
      );

      CREATE TRIGGER IF NOT EXISTS chronicle_ai AFTER INSERT ON chronicle BEGIN
        INSERT INTO chronicle_fts(rowid, summary, tags)
        VALUES (new.id, new.summary, new.tags_json);
      END;

      CREATE TABLE IF NOT EXISTS embeddings (
        chronicle_id INTEGER PRIMARY KEY,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        FOREIGN KEY (chronicle_id) REFERENCES chronicle(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS npc_state (
        npc_id TEXT PRIMARY KEY,
        zone_id TEXT NOT NULL,
        movement_mode TEXT NOT NULL,
        agenda TEXT NOT NULL,
        mood TEXT NOT NULL DEFAULT 'calm',
        beliefs_json TEXT NOT NULL DEFAULT '[]',
        relationships_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS npc_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        npc_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        kind TEXT NOT NULL,
        player_id TEXT,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS npc_memory_fts USING fts5(
        content,
        tags,
        content='npc_memory',
        content_rowid='id'
      );

      CREATE TRIGGER IF NOT EXISTS npc_memory_ai AFTER INSERT ON npc_memory BEGIN
        INSERT INTO npc_memory_fts(rowid, content, tags)
        VALUES (new.id, new.content, new.tags_json);
      END;

      CREATE TABLE IF NOT EXISTS budget_counters (
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bucket, key)
      );

      CREATE TABLE IF NOT EXISTS llm_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        day TEXT NOT NULL,
        slot TEXT NOT NULL,
        purpose TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        player_id TEXT,
        case_id TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        estimated INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        ok INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_llm_usage_day ON llm_usage(day);
      CREATE INDEX IF NOT EXISTS idx_llm_usage_day_player ON llm_usage(day, player_id);
      CREATE INDEX IF NOT EXISTS idx_llm_usage_day_slot ON llm_usage(day, slot);

      CREATE TABLE IF NOT EXISTS event_bindings_v1 (
        scope_key TEXT NOT NULL,
        binding_key TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        last_at INTEGER,
        PRIMARY KEY (scope_key, binding_key)
      );

      CREATE TABLE IF NOT EXISTS case_done_v1 (
        case_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, seq)
      );

      CREATE TABLE IF NOT EXISTS companionship_v1 (
        adapter_world_id TEXT NOT NULL,
        player_a TEXT NOT NULL,
        player_b TEXT NOT NULL,
        seconds REAL NOT NULL DEFAULT 0,
        last_seen_at INTEGER,
        near_until INTEGER,
        PRIMARY KEY (adapter_world_id, player_a, player_b)
      );

      CREATE TABLE IF NOT EXISTS case_npc_zone_v1 (
        case_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        zone_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, actor_id)
      );

      CREATE TABLE IF NOT EXISTS case_player_progress_v1 (
        case_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        active_nodes_json TEXT NOT NULL DEFAULT '[]',
        completed_nodes_json TEXT NOT NULL DEFAULT '[]',
        node_entered_at_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, player_id)
      );

      CREATE TABLE IF NOT EXISTS player_node_choices_v1 (
        case_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        choice_id TEXT NOT NULL,
        chosen_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, player_id, node_id)
      );

      CREATE TABLE IF NOT EXISTS dialogue_cache_v1 (
        cache_key TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        world_id TEXT NOT NULL,
        case_id TEXT,
        player_id TEXT,
        npc_id TEXT NOT NULL,
        npc_schema_hash TEXT NOT NULL,
        signature_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        payload_bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_dialogue_cache_lru ON dialogue_cache_v1(last_used_at);
    `);
    this.ensurePlayerColumns();
    this.ensureChronicleColumns();
  }

  /** Idempotent column migrations for databases created before case-scoped chronicle existed. */
  private ensureChronicleColumns(): void {
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(chronicle)").all() as Array<Record<string, unknown>>)
        .map((r) => String(r.name)),
    );
    if (!cols.has("case_id")) {
      this.db.exec("ALTER TABLE chronicle ADD COLUMN case_id TEXT");
    }
  }

  /** Idempotent column migrations for databases created before advancements/craft history existed. */
  private ensurePlayerColumns(): void {
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(player_threads)").all() as Array<Record<string, unknown>>)
        .map((r) => String(r.name)),
    );
    if (!cols.has("advancements_json")) {
      this.db.exec("ALTER TABLE player_threads ADD COLUMN advancements_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!cols.has("crafts_json")) {
      this.db.exec("ALTER TABLE player_threads ADD COLUMN crafts_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!cols.has("stats_json")) {
      this.db.exec("ALTER TABLE player_threads ADD COLUMN stats_json TEXT NOT NULL DEFAULT '{}'");
    }
  }

  private parseStats(raw: unknown): Record<string, number> {
    try {
      const parsed = JSON.parse(String(raw ?? "{}")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, number> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
      }
      return out;
    } catch {
      return {};
    }
  }

  close(): void {
    this.db.close();
  }

  // --- World ---
  getWorld(worldId: string): WorldRow | null {
    const row = this.db.prepare("SELECT * FROM worlds WHERE world_id = ?").get(worldId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      worldId: String(row.world_id),
      storyId: String(row.story_id),
      storyVersion: String(row.story_version),
      act: Number(row.act),
      clockSec: Number(row.clock_sec),
      activeNodeIds: JSON.parse(String(row.active_nodes_json)),
      completedNodeIds: JSON.parse(String(row.completed_nodes_json)),
      nodeEnteredAt: JSON.parse(String(row.node_entered_at_json)),
      escalationTiers: JSON.parse(String(row.escalation_tiers_json)),
    };
  }

  upsertWorld(w: WorldRow): void {
    this.db.prepare(`
      INSERT INTO worlds (world_id, story_id, story_version, act, clock_sec, active_nodes_json, completed_nodes_json, node_entered_at_json, escalation_tiers_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(world_id) DO UPDATE SET
        story_id = excluded.story_id,
        story_version = excluded.story_version,
        act = excluded.act,
        clock_sec = excluded.clock_sec,
        active_nodes_json = excluded.active_nodes_json,
        completed_nodes_json = excluded.completed_nodes_json,
        node_entered_at_json = excluded.node_entered_at_json,
        escalation_tiers_json = excluded.escalation_tiers_json
    `).run(
      w.worldId,
      w.storyId,
      w.storyVersion,
      w.act,
      w.clockSec,
      JSON.stringify(w.activeNodeIds),
      JSON.stringify(w.completedNodeIds),
      JSON.stringify(w.nodeEnteredAt),
      JSON.stringify(w.escalationTiers),
    );
  }

  // --- Cases (additive mode) ---
  private rowToCase(row: Record<string, unknown>): CaseRow {
    return {
      caseId: String(row.case_id),
      adapterWorldId: String(row.adapter_world_id),
      leadId: row.lead_id ? String(row.lead_id) : null,
      title: row.title ? String(row.title) : null,
      createdAt: Number(row.created_at),
      closedAt: row.closed_at !== null && row.closed_at !== undefined ? Number(row.closed_at) : null,
    };
  }

  createCase(c: CaseRow): void {
    this.db.prepare(`
      INSERT INTO cases_v1 (case_id, adapter_world_id, lead_id, title, created_at, closed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(c.caseId, c.adapterWorldId, c.leadId, c.title, c.createdAt, c.closedAt);
  }

  getCase(caseId: string): CaseRow | null {
    const row = this.db.prepare("SELECT * FROM cases_v1 WHERE case_id = ?").get(caseId) as Record<string, unknown> | undefined;
    return row ? this.rowToCase(row) : null;
  }

  listCasesForWorld(adapterWorldId: string): CaseRow[] {
    const rows = this.db.prepare("SELECT * FROM cases_v1 WHERE adapter_world_id = ? ORDER BY created_at").all(adapterWorldId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToCase(r));
  }

  listOpenCasesForWorld(adapterWorldId: string): CaseRow[] {
    const rows = this.db.prepare("SELECT * FROM cases_v1 WHERE adapter_world_id = ? AND closed_at IS NULL ORDER BY created_at").all(adapterWorldId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToCase(r));
  }

  findOpenCaseForPlayer(adapterWorldId: string, playerId: string): CaseRow | null {
    const row = this.db.prepare(`
      SELECT c.* FROM cases_v1 c
      JOIN case_members_v1 m ON m.case_id = c.case_id
      WHERE c.adapter_world_id = ? AND m.player_id = ? AND c.closed_at IS NULL
      ORDER BY c.created_at DESC LIMIT 1
    `).get(adapterWorldId, playerId) as Record<string, unknown> | undefined;
    return row ? this.rowToCase(row) : null;
  }

  /** Most recent case a player belongs to, preferring an open case; used to keep final journal state readable. */
  findLatestCaseForPlayer(adapterWorldId: string, playerId: string): CaseRow | null {
    const row = this.db.prepare(`
      SELECT c.* FROM cases_v1 c
      JOIN case_members_v1 m ON m.case_id = c.case_id
      WHERE c.adapter_world_id = ? AND m.player_id = ?
      ORDER BY (c.closed_at IS NULL) DESC, c.created_at DESC LIMIT 1
    `).get(adapterWorldId, playerId) as Record<string, unknown> | undefined;
    return row ? this.rowToCase(row) : null;
  }

  findOpenCaseByLead(adapterWorldId: string, leadId: string): CaseRow | null {
    const row = this.db.prepare(`
      SELECT * FROM cases_v1
      WHERE adapter_world_id = ? AND lead_id = ? AND closed_at IS NULL
      ORDER BY created_at ASC LIMIT 1
    `).get(adapterWorldId, leadId) as Record<string, unknown> | undefined;
    return row ? this.rowToCase(row) : null;
  }

  closeCase(caseId: string, at = Date.now()): void {
    this.db.prepare("UPDATE cases_v1 SET closed_at = ? WHERE case_id = ? AND closed_at IS NULL").run(at, caseId);
  }

  addCaseMember(caseId: string, playerId: string, joinedAt = Date.now()): void {
    this.db.prepare(`
      INSERT INTO case_members_v1 (case_id, player_id, joined_at)
      VALUES (?, ?, ?)
      ON CONFLICT(case_id, player_id) DO NOTHING
    `).run(caseId, playerId, joinedAt);
  }

  removeCaseMember(caseId: string, playerId: string): void {
    this.db.prepare("DELETE FROM case_members_v1 WHERE case_id = ? AND player_id = ?").run(caseId, playerId);
  }

  listCaseMembers(caseId: string): string[] {
    const rows = this.db.prepare("SELECT player_id FROM case_members_v1 WHERE case_id = ? ORDER BY joined_at, player_id").all(caseId) as Array<Record<string, unknown>>;
    return rows.map((r) => String(r.player_id));
  }

  // --- Case Done / To-do journal (additive mode) ---
  private rowToCaseDone(row: Record<string, unknown>): CaseDoneRow {
    return {
      caseId: String(row.case_id),
      seq: Number(row.seq),
      kind: String(row.kind),
      title: String(row.title),
      description: row.description !== null && row.description !== undefined ? String(row.description) : null,
      createdAt: Number(row.created_at),
    };
  }

  /** Appends a done entry if an identical (kind, title, description) entry does not already exist for the case. */
  addCaseDone(
    caseId: string,
    kind: string,
    title: string,
    description: string | null = null,
    at = Date.now(),
  ): CaseDoneRow {
    const existing = this.db.prepare(`
      SELECT * FROM case_done_v1
      WHERE case_id = ? AND kind = ? AND title = ? AND COALESCE(description, '') = COALESCE(?, '')
      ORDER BY seq LIMIT 1
    `).get(caseId, kind, title, description) as Record<string, unknown> | undefined;
    if (existing) return this.rowToCaseDone(existing);
    const nextRow = this.db.prepare(
      "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM case_done_v1 WHERE case_id = ?",
    ).get(caseId) as Record<string, unknown> | undefined;
    const seq = Number(nextRow?.next_seq ?? 1);
    this.db.prepare(`
      INSERT INTO case_done_v1 (case_id, seq, kind, title, description, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(caseId, seq, kind, title, description, at);
    return { caseId, seq, kind, title, description, createdAt: at };
  }

  listCaseDone(caseId: string): CaseDoneRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM case_done_v1 WHERE case_id = ? ORDER BY seq",
    ).all(caseId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToCaseDone(r));
  }

  // --- Companionship ledger ---
  bumpCompanionship(
    adapterWorldId: string,
    a: string,
    b: string,
    windowSec: number,
    now: number,
  ): void {
    if (!adapterWorldId || !a || !b || a === b) return;
    const [playerA, playerB] = a < b ? [a, b] : [b, a];
    const seconds = Number.isFinite(windowSec) && windowSec > 0 ? windowSec : 0;
    const nearUntil = now + Math.max(0, seconds) * 1000;
    const existing = this.db.prepare(`
      SELECT * FROM companionship_v1 WHERE adapter_world_id = ? AND player_a = ? AND player_b = ?
    `).get(adapterWorldId, playerA, playerB) as Record<string, unknown> | undefined;
    if (existing) {
      const prevSeconds = Number(existing.seconds ?? 0);
      const prevNear = Number(existing.near_until ?? 0);
      this.db.prepare(`
        UPDATE companionship_v1
        SET seconds = ?, last_seen_at = ?, near_until = ?
        WHERE adapter_world_id = ? AND player_a = ? AND player_b = ?
      `).run(prevSeconds + seconds, now, Math.max(prevNear, nearUntil), adapterWorldId, playerA, playerB);
    } else {
      this.db.prepare(`
        INSERT INTO companionship_v1 (adapter_world_id, player_a, player_b, seconds, last_seen_at, near_until)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(adapterWorldId, playerA, playerB, seconds, now, nearUntil);
    }
  }

  getCompanionship(
    adapterWorldId: string,
    a: string,
    b: string,
    now = Date.now(),
  ): CompanionshipRow | null {
    if (!adapterWorldId || !a || !b || a === b) return null;
    const [playerA, playerB] = a < b ? [a, b] : [b, a];
    const row = this.db.prepare(`
      SELECT * FROM companionship_v1 WHERE adapter_world_id = ? AND player_a = ? AND player_b = ?
    `).get(adapterWorldId, playerA, playerB) as Record<string, unknown> | undefined;
    if (!row) return null;
    const lastSeenAt = row.last_seen_at !== null && row.last_seen_at !== undefined ? Number(row.last_seen_at) : null;
    const nearUntil = Number(row.near_until ?? 0);
    const stale = lastSeenAt === null || now - lastSeenAt > 30 * 60 * 1000;
    return {
      adapterWorldId,
      playerA,
      playerB,
      seconds: stale ? 0 : Number(row.seconds ?? 0),
      lastSeenAt,
      nearUntil,
      near: !stale && nearUntil >= now,
    };
  }

  listCompanions(
    adapterWorldId: string,
    playerId: string,
    now = Date.now(),
    thresholdSec = 180,
  ): Array<{ playerId: string; seconds: number; near: boolean; lastSeenAt: number; nearUntil: number }> {
    const rows = this.db.prepare(`
      SELECT * FROM companionship_v1
      WHERE adapter_world_id = ? AND (player_a = ? OR player_b = ?)
    `).all(adapterWorldId, playerId, playerId) as Array<Record<string, unknown>>;
    const out: Array<{ playerId: string; seconds: number; near: boolean; lastSeenAt: number; nearUntil: number }> = [];
    for (const row of rows) {
      const lastSeenAt = row.last_seen_at !== null && row.last_seen_at !== undefined ? Number(row.last_seen_at) : null;
      if (lastSeenAt === null || now - lastSeenAt > 30 * 60 * 1000) continue;
      const seconds = Number(row.seconds ?? 0);
      if (seconds < thresholdSec) continue;
      const other = String(row.player_a) === playerId ? String(row.player_b) : String(row.player_a);
      const nearUntil = Number(row.near_until ?? 0);
      out.push({ playerId: other, seconds, near: nearUntil >= now, lastSeenAt, nearUntil });
    }
    return out.sort((x, y) => y.seconds - x.seconds);
  }

  // --- Case NPC/zone bindings (guardrail conflict detection) ---
  upsertCaseNpcZone(caseId: string, actorId: string, zoneId: string, at = Date.now()): void {
    this.db.prepare(`
      INSERT INTO case_npc_zone_v1 (case_id, actor_id, zone_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(case_id, actor_id) DO UPDATE SET
        zone_id = excluded.zone_id,
        updated_at = excluded.updated_at
    `).run(caseId, actorId, zoneId, at);
  }

  listCaseNpcZones(caseId: string): CaseNpcZoneRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM case_npc_zone_v1 WHERE case_id = ? ORDER BY actor_id",
    ).all(caseId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      caseId: String(r.case_id),
      actorId: String(r.actor_id),
      zoneId: String(r.zone_id),
      updatedAt: Number(r.updated_at),
    }));
  }

  // --- Per-player case progress (R6) and author-chosen node decisions (R7) ---
  private rowToPlayerProgress(row: Record<string, unknown>): PlayerProgressRow {
    return {
      caseId: String(row.case_id),
      playerId: String(row.player_id),
      activeNodeIds: JSON.parse(String(row.active_nodes_json ?? "[]")),
      completedNodeIds: JSON.parse(String(row.completed_nodes_json ?? "[]")),
      nodeEnteredAt: JSON.parse(String(row.node_entered_at_json ?? "{}")),
      updatedAt: Number(row.updated_at),
    };
  }

  getPlayerProgress(caseId: string, playerId: string): PlayerProgressRow | null {
    const row = this.db.prepare(
      "SELECT * FROM case_player_progress_v1 WHERE case_id = ? AND player_id = ?",
    ).get(caseId, playerId) as Record<string, unknown> | undefined;
    return row ? this.rowToPlayerProgress(row) : null;
  }

  upsertPlayerProgress(progress: PlayerProgressRow): void {
    this.db.prepare(`
      INSERT INTO case_player_progress_v1 (case_id, player_id, active_nodes_json, completed_nodes_json, node_entered_at_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(case_id, player_id) DO UPDATE SET
        active_nodes_json = excluded.active_nodes_json,
        completed_nodes_json = excluded.completed_nodes_json,
        node_entered_at_json = excluded.node_entered_at_json,
        updated_at = excluded.updated_at
    `).run(
      progress.caseId,
      progress.playerId,
      JSON.stringify(progress.activeNodeIds),
      JSON.stringify(progress.completedNodeIds),
      JSON.stringify(progress.nodeEnteredAt),
      progress.updatedAt,
    );
  }

  listPlayerProgress(caseId: string): PlayerProgressRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM case_player_progress_v1 WHERE case_id = ? ORDER BY player_id",
    ).all(caseId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToPlayerProgress(row));
  }

  getPlayerNodeChoice(caseId: string, playerId: string, nodeId: string): PlayerNodeChoiceRow | null {
    const row = this.db.prepare(
      "SELECT * FROM player_node_choices_v1 WHERE case_id = ? AND player_id = ? AND node_id = ?",
    ).get(caseId, playerId, nodeId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      caseId: String(row.case_id),
      playerId: String(row.player_id),
      nodeId: String(row.node_id),
      choiceId: String(row.choice_id),
      chosenAt: Number(row.chosen_at),
    };
  }

  setPlayerNodeChoice(caseId: string, playerId: string, nodeId: string, choiceId: string, at = Date.now()): void {
    this.db.prepare(`
      INSERT INTO player_node_choices_v1 (case_id, player_id, node_id, choice_id, chosen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(case_id, player_id, node_id) DO UPDATE SET
        choice_id = excluded.choice_id,
        chosen_at = excluded.chosen_at
    `).run(caseId, playerId, nodeId, choiceId, at);
  }

  listPlayerNodeChoices(caseId: string): PlayerNodeChoiceRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM player_node_choices_v1 WHERE case_id = ? ORDER BY player_id, node_id",
    ).all(caseId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      caseId: String(r.case_id),
      playerId: String(r.player_id),
      nodeId: String(r.node_id),
      choiceId: String(r.choice_id),
      chosenAt: Number(r.chosen_at),
    }));
  }

  // --- Fact Ledger ---
  getFact(scope: string, key: string): { kind: FactKind; value: unknown } | null {
    const row = this.db.prepare("SELECT kind, value_json FROM facts WHERE scope = ? AND key = ?").get(scope, key) as Record<string, unknown> | undefined;
    if (!row) return null;
    return { kind: row.kind as FactKind, value: JSON.parse(String(row.value_json)) };
  }

  setFact(scope: string, key: string, kind: FactKind, value: unknown, reason?: string): void {
    this.db.prepare(`
      INSERT INTO facts (scope, key, kind, value_json, reason, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, key) DO UPDATE SET
        kind = excluded.kind,
        value_json = excluded.value_json,
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `).run(scope, key, kind, JSON.stringify(value), reason ?? null, Date.now());
  }

  listFacts(scope?: string): Array<{ scope: string; key: string; kind: FactKind; value: unknown }> {
    const rows = scope
      ? (this.db.prepare("SELECT scope, key, kind, value_json FROM facts WHERE scope = ? ORDER BY key").all(scope) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT scope, key, kind, value_json FROM facts ORDER BY scope, key").all() as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      scope: String(r.scope),
      key: String(r.key),
      kind: r.kind as FactKind,
      value: JSON.parse(String(r.value_json)),
    }));
  }

  countEmergentKeys(): number {
    const row = this.db.prepare("SELECT COUNT(DISTINCT key) as c FROM facts WHERE kind = 'emergent'").get() as Record<string, unknown>;
    return Number(row.c ?? 0);
  }

  // --- Player Threads ---
  getPlayer(playerId: string): PlayerThreadRow | null {
    const row = this.db.prepare("SELECT * FROM player_threads WHERE player_id = ?").get(playerId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      playerId: String(row.player_id),
      name: String(row.name),
      zoneId: row.zone_id ? String(row.zone_id) : null,
      party: JSON.parse(String(row.party_json)),
      pokedexSeen: Number(row.pokedex_seen),
      pokedexCaught: Number(row.pokedex_caught),
      tags: JSON.parse(String(row.tags_json)),
      clues: JSON.parse(String(row.clues_json)),
      badges: JSON.parse(String(row.badges_json)),
      advancements: JSON.parse(String(row.advancements_json ?? "[]")),
      craftHistory: JSON.parse(String(row.crafts_json ?? "[]")),
      stats: this.parseStats(row.stats_json),
      updatedAt: Number(row.updated_at),
    };
  }

  upsertPlayer(p: PlayerThreadRow): void {
    this.db.prepare(`
      INSERT INTO player_threads (player_id, name, zone_id, party_json, pokedex_seen, pokedex_caught, tags_json, clues_json, badges_json, advancements_json, crafts_json, stats_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(player_id) DO UPDATE SET
        name = excluded.name,
        zone_id = excluded.zone_id,
        party_json = excluded.party_json,
        pokedex_seen = excluded.pokedex_seen,
        pokedex_caught = excluded.pokedex_caught,
        tags_json = excluded.tags_json,
        clues_json = excluded.clues_json,
        badges_json = excluded.badges_json,
        advancements_json = excluded.advancements_json,
        crafts_json = excluded.crafts_json,
        stats_json = excluded.stats_json,
        updated_at = excluded.updated_at
    `).run(
      p.playerId,
      p.name,
      p.zoneId,
      JSON.stringify(p.party),
      p.pokedexSeen,
      p.pokedexCaught,
      JSON.stringify(p.tags),
      JSON.stringify(p.clues),
      JSON.stringify(p.badges),
      JSON.stringify(p.advancements ?? []),
      JSON.stringify(p.craftHistory ?? []),
      JSON.stringify(p.stats ?? {}),
      p.updatedAt,
    );
  }

  listPlayers(): PlayerThreadRow[] {
    const rows = this.db.prepare("SELECT * FROM player_threads ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      playerId: String(row.player_id),
      name: String(row.name),
      zoneId: row.zone_id ? String(row.zone_id) : null,
      party: JSON.parse(String(row.party_json)),
      pokedexSeen: Number(row.pokedex_seen),
      pokedexCaught: Number(row.pokedex_caught),
      tags: JSON.parse(String(row.tags_json)),
      clues: JSON.parse(String(row.clues_json)),
      badges: JSON.parse(String(row.badges_json)),
      advancements: JSON.parse(String(row.advancements_json ?? "[]")),
      craftHistory: JSON.parse(String(row.crafts_json ?? "[]")),
      stats: this.parseStats(row.stats_json),
      updatedAt: Number(row.updated_at),
    }));
  }

  // --- NPC State & Memory ---
  getNpc(npcId: string): NpcStateRow | null {
    const row = this.db.prepare("SELECT * FROM npc_state WHERE npc_id = ?").get(npcId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      npcId: String(row.npc_id),
      zoneId: String(row.zone_id),
      movementMode: row.movement_mode as NpcStateRow["movementMode"],
      agenda: String(row.agenda),
      mood: String(row.mood),
      beliefs: JSON.parse(String(row.beliefs_json)),
      relationships: JSON.parse(String(row.relationships_json)),
      updatedAt: Number(row.updated_at),
    };
  }

  upsertNpc(n: NpcStateRow): void {
    this.db.prepare(`
      INSERT INTO npc_state (npc_id, zone_id, movement_mode, agenda, mood, beliefs_json, relationships_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(npc_id) DO UPDATE SET
        zone_id = excluded.zone_id,
        movement_mode = excluded.movement_mode,
        agenda = excluded.agenda,
        mood = excluded.mood,
        beliefs_json = excluded.beliefs_json,
        relationships_json = excluded.relationships_json,
        updated_at = excluded.updated_at
    `).run(
      n.npcId,
      n.zoneId,
      n.movementMode,
      n.agenda,
      n.mood,
      JSON.stringify(n.beliefs),
      JSON.stringify(n.relationships),
      n.updatedAt,
    );
  }

  listNpcs(): NpcStateRow[] {
    const rows = this.db.prepare("SELECT * FROM npc_state ORDER BY npc_id").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      npcId: String(row.npc_id),
      zoneId: String(row.zone_id),
      movementMode: row.movement_mode as NpcStateRow["movementMode"],
      agenda: String(row.agenda),
      mood: String(row.mood),
      beliefs: JSON.parse(String(row.beliefs_json)),
      relationships: JSON.parse(String(row.relationships_json)),
      updatedAt: Number(row.updated_at),
    }));
  }

  addNpcMemory(
    npcId: string,
    kind: NpcMemoryRow["kind"],
    content: string,
    playerId: string | null = null,
    tags: string[] = [],
  ): number {
    const result = this.db.prepare(`
      INSERT INTO npc_memory (npc_id, timestamp, kind, player_id, content, tags_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(npcId, Date.now(), kind, playerId, content, JSON.stringify(tags));
    return Number(result.lastInsertRowid);
  }

  recentNpcMemory(npcId: string, limit = 12): NpcMemoryRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM npc_memory WHERE npc_id = ? ORDER BY id DESC LIMIT ?
    `).all(npcId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      npcId: String(r.npc_id),
      timestamp: Number(r.timestamp),
      kind: r.kind as NpcMemoryRow["kind"],
      playerId: r.player_id ? String(r.player_id) : null,
      content: String(r.content),
      tags: JSON.parse(String(r.tags_json)),
    }));
  }

  // --- Chronicle & Embeddings ---
  addChronicle(
    act: number,
    kind: string,
    summary: string,
    tags: string[] = [],
    nodeId: string | null = null,
    playerIds: string[] = [],
    caseId: string | null = null,
  ): number {
    const result = this.db.prepare(`
      INSERT INTO chronicle (timestamp, act, kind, summary, tags_json, node_id, player_ids_json, case_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(Date.now(), act, kind, summary, JSON.stringify(tags), nodeId, JSON.stringify(playerIds), caseId);
    return Number(result.lastInsertRowid);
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

  /**
   * Recent chronicle rows. With no case argument all rows are returned (legacy council mode);
   * a string filters to that case; null filters to ambient (uncased) rows only.
   */
  recentChronicle(limit = 12, caseId?: string | null): ChronicleRow[] {
    let rows: Array<Record<string, unknown>>;
    if (caseId === undefined) {
      rows = this.db.prepare("SELECT * FROM chronicle ORDER BY id DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>;
    } else if (caseId === null) {
      rows = this.db.prepare("SELECT * FROM chronicle WHERE case_id IS NULL ORDER BY id DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db.prepare("SELECT * FROM chronicle WHERE case_id = ? ORDER BY id DESC LIMIT ?").all(caseId, limit) as Array<Record<string, unknown>>;
    }
    return rows.reverse().map((r) => this.rowToChronicle(r));
  }

  saveEmbedding(chronicleId: number, model: string, vector: number[]): void {
    const buf = Buffer.from(new Float32Array(vector).buffer);
    this.db.prepare(`
      INSERT INTO embeddings (chronicle_id, model, dims, vector_blob)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(chronicle_id) DO UPDATE SET
        model = excluded.model,
        dims = excluded.dims,
        vector_blob = excluded.vector_blob
    `).run(chronicleId, model, vector.length, buf);
  }

  // --- Budgets ---
  getBudget(bucket: string, key: string): number {
    const row = this.db.prepare("SELECT count FROM budget_counters WHERE bucket = ? AND key = ?").get(bucket, key) as Record<string, unknown> | undefined;
    return Number(row?.count ?? 0);
  }

  incrementBudget(bucket: string, key: string, by = 1): number {
    const next = this.getBudget(bucket, key) + by;
    this.db.prepare(`
      INSERT INTO budget_counters (bucket, key, count, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(bucket, key) DO UPDATE SET
        count = excluded.count,
        updated_at = excluded.updated_at
    `).run(bucket, key, next, Date.now());
    return next;
  }

  // --- LLM usage telemetry ---
  recordLlmUsage(row: LlmUsageInsert): number {
    const result = this.db.prepare(`
      INSERT INTO llm_usage (
        timestamp, day, slot, purpose, provider, model, player_id, case_id,
        input_tokens, output_tokens, total_tokens, estimated, duration_ms, ok
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.timestamp ?? Date.now(),
      row.day,
      row.slot,
      row.purpose,
      row.provider,
      row.model,
      row.playerId ?? null,
      row.caseId ?? null,
      Math.max(0, Math.round(row.inputTokens)),
      Math.max(0, Math.round(row.outputTokens)),
      Math.max(0, Math.round(row.totalTokens)),
      row.estimated ? 1 : 0,
      Math.max(0, Math.round(row.durationMs ?? 0)),
      row.ok === false ? 0 : 1,
    );
    return Number(result.lastInsertRowid);
  }

  private rowToLlmUsage(row: Record<string, unknown>): LlmUsageRow {
    return {
      id: Number(row.id),
      timestamp: Number(row.timestamp),
      day: String(row.day),
      slot: String(row.slot),
      purpose: String(row.purpose),
      provider: String(row.provider),
      model: String(row.model),
      playerId: row.player_id === null || row.player_id === undefined ? null : String(row.player_id),
      caseId: row.case_id === null || row.case_id === undefined ? null : String(row.case_id),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      totalTokens: Number(row.total_tokens),
      estimated: Number(row.estimated) === 1,
      durationMs: Number(row.duration_ms),
      ok: Number(row.ok) === 1,
    };
  }

  recentLlmUsage(limit = 20, filter: { day?: string; playerId?: string } = {}): LlmUsageRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.day) {
      clauses.push("day = ?");
      params.push(filter.day);
    }
    if (filter.playerId) {
      clauses.push("player_id = ?");
      params.push(filter.playerId);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(`SELECT * FROM llm_usage${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, bounded) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => this.rowToLlmUsage(row));
  }

  llmUsageSummary(day?: string): LlmUsageSummary {
    const rows = (
      day
        ? this.db.prepare("SELECT * FROM llm_usage WHERE day = ? ORDER BY id").all(day)
        : this.db.prepare("SELECT * FROM llm_usage ORDER BY id").all()
    ) as Array<Record<string, unknown>>;

    const totals = {
      calls: 0,
      okCalls: 0,
      failedCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCalls: 0,
    };
    const byDayMap = new Map<string, LlmUsageBreakdown>();
    const bySlot: Record<string, LlmUsageBreakdown> = {};
    const byPurpose: Record<string, { calls: number; totalTokens: number }> = {};
    const byModel: Record<string, { calls: number; totalTokens: number }> = {};
    const byPlayerMap = new Map<string, LlmUsageBreakdown>();

    const bumpBreakdown = (target: LlmUsageBreakdown, row: LlmUsageRow): void => {
      target.calls += 1;
      target.inputTokens += row.inputTokens;
      target.outputTokens += row.outputTokens;
      target.totalTokens += row.totalTokens;
    };

    for (const raw of rows) {
      const row = this.rowToLlmUsage(raw);
      totals.calls += 1;
      if (row.ok) totals.okCalls += 1;
      else totals.failedCalls += 1;
      totals.inputTokens += row.inputTokens;
      totals.outputTokens += row.outputTokens;
      totals.totalTokens += row.totalTokens;
      if (row.estimated) totals.estimatedCalls += 1;

      let dayEntry = byDayMap.get(row.day);
      if (!dayEntry) {
        dayEntry = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        byDayMap.set(row.day, dayEntry);
      }
      bumpBreakdown(dayEntry, row);

      let slotEntry = bySlot[row.slot];
      if (!slotEntry) {
        slotEntry = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        bySlot[row.slot] = slotEntry;
      }
      bumpBreakdown(slotEntry, row);

      const purposeEntry = byPurpose[row.purpose] ?? { calls: 0, totalTokens: 0 };
      purposeEntry.calls += 1;
      purposeEntry.totalTokens += row.totalTokens;
      byPurpose[row.purpose] = purposeEntry;

      const modelEntry = byModel[row.model] ?? { calls: 0, totalTokens: 0 };
      modelEntry.calls += 1;
      modelEntry.totalTokens += row.totalTokens;
      byModel[row.model] = modelEntry;

      if (row.playerId) {
        let playerEntry = byPlayerMap.get(row.playerId);
        if (!playerEntry) {
          playerEntry = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
          byPlayerMap.set(row.playerId, playerEntry);
        }
        bumpBreakdown(playerEntry, row);
      }
    }

    const blockRows = (
      day
        ? this.db
            .prepare("SELECT bucket, count FROM budget_counters WHERE key = 'blocked' AND bucket = ?")
            .all(`interactor:${day}`)
        : this.db
            .prepare("SELECT bucket, count FROM budget_counters WHERE key = 'blocked' AND bucket LIKE 'interactor:%' ORDER BY bucket")
            .all()
    ) as Array<Record<string, unknown>>;
    const blocks = blockRows
      .map((r) => ({
        day: String(r.bucket).slice("interactor:".length),
        count: Number(r.count ?? 0),
      }))
      .filter((entry) => !day || entry.day === day)
      .sort((a, b) => a.day.localeCompare(b.day));

    return {
      totals,
      byDay: [...byDayMap.entries()]
        .map(([entryDay, entry]) => ({ day: entryDay, ...entry }))
        .sort((a, b) => a.day.localeCompare(b.day)),
      bySlot,
      byPurpose,
      byModel,
      byPlayer: [...byPlayerMap.entries()]
        .map(([playerId, entry]) => ({ playerId, ...entry }))
        .sort((a, b) => b.totalTokens - a.totalTokens || a.playerId.localeCompare(b.playerId)),
      blocks,
    };
  }

  // --- Dialogue cache (NPC micro-responder) ---
  private rowToDialogueCache(row: Record<string, unknown>): DialogueCacheRow {
    return {
      cacheKey: String(row.cache_key),
      scope: row.scope as DialogueCacheRow["scope"],
      worldId: String(row.world_id),
      caseId: row.case_id !== null && row.case_id !== undefined ? String(row.case_id) : null,
      playerId: row.player_id !== null && row.player_id !== undefined ? String(row.player_id) : null,
      npcId: String(row.npc_id),
      npcSchemaHash: String(row.npc_schema_hash),
      signatureJson: String(row.signature_json),
      payloadJson: String(row.payload_json),
      payloadBytes: Number(row.payload_bytes),
      createdAt: Number(row.created_at),
      lastUsedAt: Number(row.last_used_at),
      hits: Number(row.hits),
    };
  }

  getDialogueCacheEntry(cacheKey: string): DialogueCacheRow | null {
    const row = this.db.prepare("SELECT * FROM dialogue_cache_v1 WHERE cache_key = ?").get(cacheKey) as Record<string, unknown> | undefined;
    return row ? this.rowToDialogueCache(row) : null;
  }

  putDialogueCacheEntry(row: Omit<DialogueCacheRow, "createdAt" | "lastUsedAt" | "hits">): void {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO dialogue_cache_v1 (
        cache_key, scope, world_id, case_id, player_id, npc_id, npc_schema_hash,
        signature_json, payload_json, payload_bytes, created_at, last_used_at, hits
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(cache_key) DO UPDATE SET
        scope = excluded.scope,
        world_id = excluded.world_id,
        case_id = excluded.case_id,
        player_id = excluded.player_id,
        npc_id = excluded.npc_id,
        npc_schema_hash = excluded.npc_schema_hash,
        signature_json = excluded.signature_json,
        payload_json = excluded.payload_json,
        payload_bytes = excluded.payload_bytes,
        created_at = excluded.created_at,
        last_used_at = excluded.last_used_at,
        hits = 0
    `).run(
      row.cacheKey,
      row.scope,
      row.worldId,
      row.caseId,
      row.playerId,
      row.npcId,
      row.npcSchemaHash,
      row.signatureJson,
      row.payloadJson,
      row.payloadBytes,
      now,
      now,
    );
  }

  touchDialogueCacheEntry(cacheKey: string, now = Date.now()): void {
    this.db.prepare(
      "UPDATE dialogue_cache_v1 SET hits = hits + 1, last_used_at = ? WHERE cache_key = ?",
    ).run(now, cacheKey);
  }

  deleteDialogueCacheEntry(cacheKey: string): void {
    this.db.prepare("DELETE FROM dialogue_cache_v1 WHERE cache_key = ?").run(cacheKey);
  }

  pruneDialogueCache(maxBytes: number, ttlHours: number, now = Date.now()): number {
    let deleted = 0;
    if (ttlHours > 0 && Number.isFinite(ttlHours)) {
      const cutoff = now - ttlHours * 3_600_000;
      const result = this.db.prepare(
        "DELETE FROM dialogue_cache_v1 WHERE last_used_at < ?",
      ).run(cutoff);
      deleted += Number(result.changes ?? 0);
    }
    const totalRow = this.db.prepare(
      "SELECT COALESCE(SUM(payload_bytes), 0) AS total FROM dialogue_cache_v1",
    ).get() as Record<string, unknown> | undefined;
    let total = Number(totalRow?.total ?? 0);
    const oldestStmt = this.db.prepare(`
      SELECT cache_key, payload_bytes FROM dialogue_cache_v1
      ORDER BY last_used_at ASC, created_at ASC, cache_key ASC LIMIT 1
    `);
    const deleteStmt = this.db.prepare("DELETE FROM dialogue_cache_v1 WHERE cache_key = ?");
    while (total > maxBytes) {
      const oldest = oldestStmt.get() as Record<string, unknown> | undefined;
      if (!oldest) break;
      deleteStmt.run(String(oldest.cache_key));
      total -= Number(oldest.payload_bytes);
      deleted += 1;
    }
    return deleted;
  }

  dialogueCacheStats(): { entries: number; bytes: number } {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS entries, COALESCE(SUM(payload_bytes), 0) AS bytes FROM dialogue_cache_v1",
    ).get() as Record<string, unknown> | undefined;
    return {
      entries: Number(row?.entries ?? 0),
      bytes: Number(row?.bytes ?? 0),
    };
  }

  /** Delete cached dialogue whose NPC schema hash changed or whose NPC left the cast. */
  reconcileDialogueCacheNpcSchemas(currentHashes: Record<string, string>): number {
    const npcIds = Object.keys(currentHashes);
    let deleted = 0;
    const staleStmt = this.db.prepare(
      "DELETE FROM dialogue_cache_v1 WHERE npc_id = ? AND npc_schema_hash != ?",
    );
    for (const npcId of npcIds) {
      const result = staleStmt.run(npcId, currentHashes[npcId]!);
      deleted += Number(result.changes ?? 0);
    }
    if (npcIds.length === 0) {
      const result = this.db.prepare("DELETE FROM dialogue_cache_v1").run();
      deleted += Number(result.changes ?? 0);
    } else {
      const placeholders = npcIds.map(() => "?").join(", ");
      const result = this.db
        .prepare(`DELETE FROM dialogue_cache_v1 WHERE npc_id NOT IN (${placeholders})`)
        .run(...npcIds);
      deleted += Number(result.changes ?? 0);
    }
    return deleted;
  }

  getEventBinding(scopeKey: string, bindingKey: string): { count: number; lastAt: number | null } {
    const row = this.db
      .prepare("SELECT count, last_at FROM event_bindings_v1 WHERE scope_key = ? AND binding_key = ?")
      .get(scopeKey, bindingKey) as Record<string, unknown> | undefined;
    if (!row) return { count: 0, lastAt: null };
    return {
      count: Number(row.count),
      lastAt: row.last_at !== null && row.last_at !== undefined ? Number(row.last_at) : null,
    };
  }

  bumpEventBinding(scopeKey: string, bindingKey: string, at = Date.now()): number {
    this.db.prepare(`
      INSERT INTO event_bindings_v1 (scope_key, binding_key, count, last_at)
      VALUES (?, ?, 1, ?)
      ON CONFLICT(scope_key, binding_key) DO UPDATE SET
        count = event_bindings_v1.count + 1,
        last_at = excluded.last_at
    `).run(scopeKey, bindingKey, at);
    return this.getEventBinding(scopeKey, bindingKey).count;
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
