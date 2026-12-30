import { describe, expect, it } from "vitest";
import { additivePackPath, additiveSimulation, hello } from "./demo.js";
import { loadStoryPack, type StoryPack } from "./schema/story-pack.js";
import { validateStoryPack } from "./validator/validate-pack.js";
import { compileShopsConfig } from "./tools/map-tools.js";
import { GseDatabase } from "./memory/database.js";
import { CapabilityRegistry } from "./engine/capability-registry.js";
import { BoundsGuard } from "./engine/bounds-guard.js";
import { StoryEngine, hydrateNpcCommands } from "./engine/story-engine.js";
import { CORE_CAPABILITIES, type CommandMessage } from "./schema/protocol.js";
import { LlmClient } from "./llm/provider.js";
import { loadLlmConfig } from "./llm/config.js";
import { randomUUID } from "node:crypto";

type ShopSyncParams = {
  playerId?: string;
  currency?: { name: string; symbol: string; startingBalance: number };
  shops?: Array<{ id: string; items: Array<{ id: string; unlocked: boolean; sellPrice: number }> }>;
};

function shopSyncs(commands: CommandMessage[], playerId?: string): CommandMessage[] {
  return commands.filter(
    (c) => c.capability === "shop:sync_catalog" && (playerId === undefined || c.params.playerId === playerId),
  );
}

function lastSync(commands: CommandMessage[], playerId: string): ShopSyncParams {
  const msg = shopSyncs(commands, playerId).at(-1);
  expect(msg).toBeDefined();
  return msg!.params as ShopSyncParams;
}

function itemUnlocked(params: ShopSyncParams, itemId: string): boolean {
  const item = params.shops?.flatMap((s) => s.items).find((i) => i.id === itemId);
  expect(item).toBeDefined();
  return item!.unlocked;
}

function customSimulation(pack: StoryPack) {
  const db = new GseDatabase(":memory:");
  const llm = new LlmClient(loadLlmConfig({}));
  const engine = new StoryEngine(pack, db, llm, "test");
  const commands: CommandMessage[] = [];
  engine.addSink((cmd) => commands.push(cmd));
  const send = (i: number, eventType: string, payload: Record<string, unknown> = {}, actorId?: string) =>
    engine.handleEvent({
      type: "event",
      eventId: randomUUID(),
      timestamp: Date.now(),
      eventType,
      playerId: `user-${i}`,
      playerName: `Player ${i}`,
      nearbyPlayerIds: [],
      actorId,
      payload,
    });
  const connect = () => engine.handleMessage(hello());
  return { engine, db, commands, send, connect };
}

describe("shops validator and compiler", () => {
  it("validates the wayhouse shop catalog and warns or fails the expected shop mistakes", () => {
    const pack = loadStoryPack(additivePackPath);
    const report = validateStoryPack(pack);
    expect(report.errors).toEqual([]);
    expect(pack.shops?.currency).toMatchObject({ name: "Coins", startingBalance: 50 });
    expect(pack.shops?.shops.map((s) => s.id)).toEqual(["wayhouse_store"]);

    const compiled = compileShopsConfig(pack);
    expect(compiled.currency).toMatchObject({ name: "Coins", symbol: "₵", startingBalance: 50 });
    const store = compiled.shops[0]!;
    expect(store.kind).toBe("npc");
    expect(store.npcActorId).toBe("innkeeper");
    const items = new Map(store.items.map((i) => [i.id, i]));
    expect(items.get("bread")).toMatchObject({ itemId: "minecraft:bread", buyPrice: 3, sellPrice: 1, unlocked: true });
    expect(items.get("torch")).toMatchObject({ buyPrice: 1, sellPrice: 0, unlocked: true });
    expect(items.get("storm_lantern")).toMatchObject({ buyPrice: 12, sellPrice: 4, unlocked: false });

    const codesFor = (mutate: (pack: StoryPack) => void, severity: "errors" | "warnings") => {
      const bad = structuredClone(pack);
      mutate(bad);
      const r = validateStoryPack(bad);
      return new Set(r[severity].map((i) => i.code));
    };

    expect(codesFor((p) => p.shops!.shops.push(structuredClone(p.shops!.shops[0]!)), "errors").has("DUPLICATE_SHOP")).toBe(true);
    expect(
      codesFor((p) => p.shops!.shops[0]!.items.push(structuredClone(p.shops!.shops[0]!.items[0]!)), "errors")
        .has("DUPLICATE_SHOP_ITEM"),
    ).toBe(true);
    expect(
      codesFor((p) => { p.shops!.shops[0]!.items[0]!.itemId = "Not A Resource Location"; }, "errors").has("INVALID_ITEM_ID"),
    ).toBe(true);
    expect(
      codesFor((p) => { p.shops!.shops[0]!.npcActorId = "ghost"; }, "errors").has("UNKNOWN_SHOP_NPC"),
    ).toBe(true);
    expect(
      codesFor((p) => { p.cast[0]!.shopId = "missing_shop"; }, "errors").has("UNKNOWN_CAST_SHOP"),
    ).toBe(true);
    const arbitrage = codesFor((p) => {
      const item = p.shops!.shops[0]!.items[0]!;
      item.sellPrice = item.buyPrice + 5;
    }, "warnings");
    expect(arbitrage.has("SHOP_ARBITRAGE_WARNING")).toBe(true);
  });

  it("hydrates NPC shop, battle and heal actions from cast specs", () => {
    const pack = loadStoryPack(additivePackPath);
    const innkeeper = pack.cast.find((c) => c.id === "innkeeper")!;
    const miller = pack.cast.find((c) => c.id === "miller")!;

    expect(
      hydrateNpcCommands(miller, { playerId: "p1" }, [
        { capability: "shop:open_shop", params: { shopId: "fake" } },
        { capability: "cobblemon:start_trainer_battle", params: {} },
      ]),
    ).toEqual([]);

    expect(
      hydrateNpcCommands(innkeeper, { playerId: "p1" }, [
        { capability: "shop:open_shop", params: { shopId: "wrong" } },
      ]),
    ).toEqual([
      {
        capability: "shop:open_shop",
        params: {
          playerId: "p1",
          shopId: "wayhouse_store",
          actorId: "innkeeper",
          shopkeeperName: "Mara",
        },
      },
    ]);
  });
});

describe("additive shops and economy", () => {
  it("emits journal + catalog per player on hello and join, gating unlocks on case facts", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      for (const i of [0, 1, 2, 3]) {
        const pid = `user-${i}`;
        expect(g.commands.some((c) => c.capability === "core:journal_sync" && c.params.playerId === pid)).toBe(true);
        expect(shopSyncs(g.commands, pid)).toHaveLength(1);
        expect(itemUnlocked(lastSync(g.commands, pid), "storm_lantern")).toBe(false);
      }

      g.commands.length = 0;
      await g.send(0, "player.join", {});
      expect(g.commands.some((c) => c.capability === "core:journal_sync" && c.params.playerId === "user-0")).toBe(true);
      expect(shopSyncs(g.commands, "user-0")).toHaveLength(1);
      expect(itemUnlocked(lastSync(g.commands, "user-0"), "storm_lantern")).toBe(false);

      // User 0 takes the cellar lead and patched the cellar solo; user 1 opens a separate mill case.
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:mill" }, "miller");
      expect(itemUnlocked(lastSync(g.commands, "user-0"), "storm_lantern")).toBe(false);
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      await g.engine.flushMacro();
      const cellar = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      expect(g.engine.db.getFact(`case:${cellar.caseId}:world`, "cellar_state")?.value).toBe("patched");
      expect(itemUnlocked(lastSync(g.commands, "user-0"), "storm_lantern")).toBe(true);

      // The other case still sees flooded, and the ambient (uncased) player stays locked.
      expect(g.engine.db.getFact(`case:${g.engine.db.findOpenCaseForPlayer("test", "user-1")!.caseId}:world`, "cellar_state")?.value).toBe("flooded");
      expect(itemUnlocked(lastSync(g.commands, "user-1"), "storm_lantern")).toBe(false);
      await g.send(2, "player.join", {});
      expect(itemUnlocked(lastSync(g.commands, "user-2"), "storm_lantern")).toBe(false);
    } finally {
      g.engine.db.close();
    }
  });

  it("opens the NPC shop through dialogue only for shopkeeper cast", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.free_text", { text: "I'd like to shop." }, "innkeeper");
      const opened = g.commands.filter((c) => c.capability === "shop:open_shop").at(-1);
      expect(opened?.params).toMatchObject({
        playerId: "user-0",
        shopId: "wayhouse_store",
        actorId: "innkeeper",
        shopkeeperName: "Mara",
      });
      expect(g.commands.some((c) => c.capability === "core:dialogue_update")).toBe(true);
    } finally {
      g.engine.db.close();
    }
  });

  it("stores econ:balance_changed in ambient or case player scope", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "econ:balance_changed", { balance: 120, provider: "builtin" });
      expect(g.engine.db.getFact("player:user-0", "emergent.balance")?.value).toBe(120);

      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const row = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      await g.send(0, "econ:balance_changed", { balance: 80, provider: "builtin" });
      expect(g.engine.db.getFact(`case:${row.caseId}:player:user-0`, "emergent.balance")?.value).toBe(80);
      expect(g.engine.db.getFact("player:user-0", "emergent.balance")?.value).toBe(120);
    } finally {
      g.engine.db.close();
    }
  });

  it("records shop:transaction in case chronicle + NPC memory and evaluates transitions", async () => {
    const pack = loadStoryPack(additivePackPath);
    // Make the solo outcome depend on the player's balance fact so the transaction event drives it.
    const cellarNode = pack.plot.nodes.find((n) => n.id === "cellar")!;
    const solo = cellarNode.outcomes.find((o) => o.id === "cellar_solo")!;
    solo.condition = {
      all: [{ fact: { scope: "player", key: "emergent.balance", op: "gte", value: 5 } }],
    };
    const g = customSimulation(pack);
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const row = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      g.engine.db.setFact(`case:${row.caseId}:player:user-0`, "emergent.balance", "emergent", 10, "test setup");

      await g.send(
        0,
        "shop:transaction",
        { action: "buy", itemId: "minecraft:bread", quantity: 2, totalPrice: 6, shopId: "wayhouse_store" },
        "innkeeper",
      );
      const chronicle = g.engine.db.recentChronicle(10, row.caseId);
      expect(chronicle.some((c) => c.kind === "shop_transaction" && c.summary === "Player 0 bought 2x minecraft:bread at wayhouse_store for 6.")).toBe(true);
      const memory = g.engine.db.recentNpcMemory(`case:${row.caseId}:innkeeper`);
      expect(memory.some((m) => m.content === "Player 0 bought 2x minecraft:bread (6) at my shop.")).toBe(true);
      expect(g.engine.db.getWorld(`case:${row.caseId}`)?.activeNodeIds).toEqual(["mill"]);
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe("patched");
    } finally {
      g.db.close();
    }
  });

  it("enforces case-scoped BoundsGuard item-grant and currency budgets without sharing between cases", () => {
    const pack = loadStoryPack(additivePackPath);
    const db = new GseDatabase(":memory:");
    try {
      const caps = new CapabilityRegistry(pack.bounds);
      caps.registerFromHello(CORE_CAPABILITIES, []);
      const guard = new BoundsGuard(pack, db, caps);
      const base = { playerId: "p1", activeNodes: [pack.plot.nodes[0]!], deltas: [] };

      const first = guard.validate({
        ...base,
        caseId: "case-a",
        beatBucket: "beat:cellar",
        commands: [{ capability: "econ:grant_currency", params: { playerId: "p1", amount: 3000 } }],
      });
      expect(first.approvedCommands).toHaveLength(1);
      expect(first.approvedCommands[0]?.params.amount).toBe(3000);

      const overBeat = guard.validate({
        ...base,
        caseId: "case-a",
        beatBucket: "beat:cellar",
        commands: [{ capability: "econ:grant_currency", params: { playerId: "p1", amount: 3000 } }],
      });
      expect(overBeat.rejected).toHaveLength(1);
      expect(overBeat.rejected[0]?.reason).toContain("Beat currency grant cap (5000) exceeded");
      expect(overBeat.approvedCommands).toEqual([]);

      // A parallel case gets its own beat + campaign budgets for the same beat node.
      const otherCase = guard.validate({
        ...base,
        caseId: "case-b",
        beatBucket: "beat:cellar",
        commands: [{ capability: "econ:grant_currency", params: { playerId: "p1", amount: 3000 } }],
      });
      expect(otherCase.approvedCommands).toHaveLength(1);
      expect(db.getBudget("case:case-a:beat:cellar", "currency_granted")).toBe(3000);
      expect(db.getBudget("case:case-a:campaign", "currency_granted")).toBe(3000);
      expect(db.getBudget("case:case-b:beat:cellar", "currency_granted")).toBe(3000);
      expect(db.getBudget("campaign", "currency_granted")).toBe(0);

      // Legacy council mode still uses the original unscoped buckets.
      const legacy = guard.validate({
        ...base,
        beatBucket: "beat:legacy",
        commands: [{ capability: "econ:grant_currency", params: { playerId: "p1", amount: 2000 } }],
      });
      expect(legacy.approvedCommands).toHaveLength(1);
      expect(db.getBudget("beat:legacy", "currency_granted")).toBe(2000);
      expect(db.getBudget("campaign", "currency_granted")).toBe(2000);
    } finally {
      db.close();
    }
  });

  it("enforces per-beat item-grant budgets, charge amounts and discount clamps per case", () => {
    const pack = loadStoryPack(additivePackPath);
    const db = new GseDatabase(":memory:");
    try {
      const caps = new CapabilityRegistry(pack.bounds);
      caps.registerFromHello(CORE_CAPABILITIES, []);
      const guard = new BoundsGuard(pack, db, caps);
      const base = { playerId: "p1", caseId: "case-g", activeNodes: [pack.plot.nodes[0]!], deltas: [] };

      const grants = guard.validate({
        ...base,
        beatBucket: "beat:cellar",
        commands: Array.from({ length: 7 }, (_, i) => ({
          capability: "core:item_grant",
          params: { playerId: "p1", itemId: `minecraft:item_${i}`, count: i === 0 ? 999 : 1 },
        })),
      });
      expect(grants.approvedCommands).toHaveLength(6);
      expect(grants.approvedCommands[0]?.params.count).toBe(64);
      expect(grants.rejected).toHaveLength(1);
      expect(grants.rejected[0]?.reason).toContain("Beat grant budget (6) reached");
      expect(db.getBudget("case:case-g:beat:cellar", "grants")).toBe(6);
      expect(db.getBudget("beat:cellar", "grants")).toBe(0);

      // Same beat in another case still has a fresh budget.
      const other = guard.validate({
        ...base,
        caseId: "case-h",
        beatBucket: "beat:cellar",
        commands: [{ capability: "core:item_grant", params: { playerId: "p1", itemId: "minecraft:bread", count: 1 } }],
      });
      expect(other.approvedCommands).toHaveLength(1);

      const econ = guard.validate({
        ...base,
        beatBucket: "beat:econ",
        commands: [
          { capability: "econ:charge_currency", params: { playerId: "p1", amount: -50 } },
          { capability: "econ:charge_currency", params: { playerId: "p1", amount: 25 } },
          { capability: "shop:set_discount", params: { shopId: "wayhouse_store", multiplier: 0.1 } },
          { capability: "shop:set_discount", params: { shopId: "wayhouse_store", multiplier: 9 } },
        ],
      });
      expect(econ.rejected).toHaveLength(1);
      expect(econ.approvedCommands.map((c) => c.capability)).toEqual([
        "econ:charge_currency",
        "shop:set_discount",
        "shop:set_discount",
      ]);
      expect(econ.approvedCommands[0]?.params.amount).toBe(25);
      expect(econ.approvedCommands[1]?.params.multiplier).toBe(0.75);
      expect(econ.approvedCommands[2]?.params.multiplier).toBe(1.5);
    } finally {
      db.close();
    }
  });

  it("rejects grants past the case campaign currency cap", () => {
    const pack = structuredClone(loadStoryPack(additivePackPath));
    pack.bounds.capabilities.budgets.maxCurrencyGrantPerBeat = 60000;
    pack.bounds.capabilities.budgets.maxCurrencyGrantPerCampaign = 50000;
    const db = new GseDatabase(":memory:");
    try {
      const caps = new CapabilityRegistry(pack.bounds);
      caps.registerFromHello(CORE_CAPABILITIES, []);
      const guard = new BoundsGuard(pack, db, caps);
      const base = { playerId: "p1", caseId: "case-cap", activeNodes: [pack.plot.nodes[0]!], deltas: [] };
      const first = guard.validate({
        ...base,
        beatBucket: "beat:one",
        commands: [{ capability: "econ:grant_currency", params: { playerId: "p1", amount: 30000 } }],
      });
      expect(first.approvedCommands).toHaveLength(1);
      const second = guard.validate({
        ...base,
        beatBucket: "beat:two",
        commands: [{ capability: "econ:grant_currency", params: { playerId: "p1", amount: 30000 } }],
      });
      expect(second.approvedCommands).toEqual([]);
      expect(second.rejected[0]?.reason).toContain("Campaign currency grant cap (50000) exceeded");
      expect(db.getBudget("case:case-cap:campaign", "currency_granted")).toBe(30000);

      // Another case has an independent campaign bucket.
      const otherCase = guard.validate({
        ...base,
        caseId: "case-cap-2",
        beatBucket: "beat:one",
        commands: [{ capability: "econ:grant_currency", params: { playerId: "p1", amount: 30000 } }],
      });
      expect(otherCase.approvedCommands).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
