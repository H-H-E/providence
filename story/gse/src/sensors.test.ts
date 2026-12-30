import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { simulation, packPath } from "./demo.js";
import { GseDatabase } from "./memory/database.js";
import { loadStoryPack } from "./schema/story-pack.js";
import { buildMicroBaseMessages, buildMacroMessages } from "./llm/prompts.js";

describe("advancement and craft history sensors", () => {
  it("records advancements once, updating titles and capping the list", async () => {
    const g = simulation();
    try {
      await g.connect();
      await g.send(0, "core:advancement", { advancementId: "minecraft:story/root", title: "Minecraft" });
      await g.send(0, "core:advancement", { advancementId: "minecraft:story/root", title: "Minecraft" });
      let player = g.engine.db.getPlayer("user-0")!;
      expect(player.advancements).toHaveLength(1);
      expect(player.advancements[0]!.title).toBe("Minecraft");

      await g.send(0, "core:advancement", { advancementId: "minecraft:story/root", title: "Renamed" });
      player = g.engine.db.getPlayer("user-0")!;
      expect(player.advancements).toHaveLength(1);
      expect(player.advancements[0]!.title).toBe("Renamed");

      for (let i = 0; i < 70; i++) {
        await g.send(0, "core:advancement", { advancementId: `test:adv_${i}` });
      }
      player = g.engine.db.getPlayer("user-0")!;
      expect(player.advancements).toHaveLength(64);
      expect(player.advancements.at(-1)!.id).toBe("test:adv_69");
      expect(player.advancements.at(-1)!.title).toBe("test:adv_69");

      await g.send(0, "core:advancement", { advancementId: "   " });
      expect(g.engine.db.getPlayer("user-0")!.advancements).toHaveLength(64);
    } finally {
      g.engine.db.close();
    }
  });

  it("merges craft history per item, most recent first, capped at 32", async () => {
    const g = simulation();
    try {
      await g.connect();
      await g.send(0, "core:item_crafted", { itemId: "create:cogwheel", count: 2 });
      await g.send(0, "core:item_crafted", { itemId: "minecraft:paper", count: 1 });
      await g.send(0, "core:item_crafted", { itemId: "create:cogwheel", count: 1 });
      let player = g.engine.db.getPlayer("user-0")!;
      expect(player.craftHistory.map((c) => [c.itemId, c.count])).toEqual([
        ["create:cogwheel", 3],
        ["minecraft:paper", 1],
      ]);

      for (let i = 0; i < 40; i++) {
        await g.send(0, "core:item_crafted", { itemId: `test:item_${i}`, count: 1 });
      }
      player = g.engine.db.getPlayer("user-0")!;
      expect(player.craftHistory).toHaveLength(32);
      expect(player.craftHistory[0]!.itemId).toBe("test:item_39");
      expect(player.craftHistory.some((c) => c.itemId === "create:cogwheel")).toBe(false);

      await g.send(0, "core:item_crafted", { itemId: "create:cogwheel", count: 0 });
      player = g.engine.db.getPlayer("user-0")!;
      expect(player.craftHistory[0]).toMatchObject({ itemId: "create:cogwheel", count: 1 });
    } finally {
      g.engine.db.close();
    }
  });

  it("surfaces craft history and advancements in NPC prompts and keeps macro player summaries compact", async () => {
    const g = simulation();
    try {
      await g.connect();
      await g.send(0, "core:advancement", { advancementId: "minecraft:story/root", title: "Minecraft" });
      await g.send(0, "core:item_crafted", { itemId: "create:cogwheel", count: 3 });
      const pack = loadStoryPack(packPath);
      const player = g.engine.db.getPlayer("user-0")!;
      const npcSpec = pack.cast[0]!;
      const npcState = g.engine.db.listNpcs()[0]!;
      const micro = buildMicroBaseMessages({
        pack, npcSpec, npcState, player, activeNodes: [pack.plot.nodes[0]!],
        inputKind: "interact", playerInput: "", npcMemory: [], chronicle: [],
        worldFacts: [], capabilities: [], relationship: 0,
      });
      expect(micro.user).toContain("Recently crafted: create:cogwheel x3.");
      expect(micro.user).toContain("Advancements earned: Minecraft.");

      const macro = buildMacroMessages({
        pack, act: 1, trigger: "node_entered:platform",
        activeNodes: [pack.plot.nodes[0]!], completedNodeIds: [],
        worldFacts: [], npcs: [npcState], players: [player], chronicle: [], capabilities: [],
      });
      const payload = JSON.parse(macro.user) as {
        players: Array<{
          playerId: string;
          zoneId: string | null;
          companions: string[];
          party: string[];
          recentlyCrafted?: string[];
          advancements?: string[];
          pokedexCaught?: unknown;
          badges?: unknown;
        }>;
      };
      expect(payload.players[0]!.playerId).toBe("user-0");
      expect(payload.players[0]!.recentlyCrafted).toBeUndefined();
      expect(payload.players[0]!.advancements).toBeUndefined();
      expect(payload.players[0]!.pokedexCaught).toBeUndefined();
      expect(payload.players[0]!.badges).toBeUndefined();
    } finally {
      g.engine.db.close();
    }
  });

  it("migrates an existing player_threads table without losing rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "providence-gse-"));
    const file = join(dir, "old.sqlite");
    try {
      const old = new DatabaseSync(file);
      old.exec(`
        CREATE TABLE player_threads (
          player_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          zone_id TEXT,
          party_json TEXT NOT NULL DEFAULT '[]',
          pokedex_seen INTEGER NOT NULL DEFAULT 0,
          pokedex_caught INTEGER NOT NULL DEFAULT 0,
          tags_json TEXT NOT NULL DEFAULT '[]',
          clues_json TEXT NOT NULL DEFAULT '[]',
          badges_json TEXT NOT NULL DEFAULT '[]',
          updated_at INTEGER NOT NULL
        );
        INSERT INTO player_threads (player_id, name, zone_id, updated_at)
        VALUES ('old-player', 'Noura', NULL, 1);
      `);
      old.close();

      const db = new GseDatabase(file);
      try {
        const player = db.getPlayer("old-player");
        expect(player?.name).toBe("Noura");
        expect(player?.advancements).toEqual([]);
        expect(player?.craftHistory).toEqual([]);
        expect(player?.stats).toEqual({});
        expect(db.db.prepare("PRAGMA table_info(player_threads)").all().map((r) => String(r.name)))
          .toEqual(expect.arrayContaining(["advancements_json", "crafts_json", "stats_json"]));
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
