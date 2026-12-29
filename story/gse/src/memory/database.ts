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
        player_ids_json TEXT NOT NULL DEFAULT '[]'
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
    `);
    this.ensurePlayerColumns();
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
      updatedAt: Number(row.updated_at),
    };
  }

  upsertPlayer(p: PlayerThreadRow): void {
    this.db.prepare(`
      INSERT INTO player_threads (player_id, name, zone_id, party_json, pokedex_seen, pokedex_caught, tags_json, clues_json, badges_json, advancements_json, crafts_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
  ): number {
    const result = this.db.prepare(`
      INSERT INTO chronicle (timestamp, act, kind, summary, tags_json, node_id, player_ids_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(Date.now(), act, kind, summary, JSON.stringify(tags), nodeId, JSON.stringify(playerIds));
    return Number(result.lastInsertRowid);
  }

  recentChronicle(limit = 12): ChronicleRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM chronicle ORDER BY id DESC LIMIT ?
    `).all(limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      timestamp: Number(r.timestamp),
      act: Number(r.act),
      kind: String(r.kind),
      summary: String(r.summary),
      tags: JSON.parse(String(r.tags_json)),
      nodeId: r.node_id ? String(r.node_id) : null,
      playerIds: JSON.parse(String(r.player_ids_json)),
    }));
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
