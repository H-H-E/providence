import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { additivePackPath, hello, names } from "./demo.js";
import { loadStoryPack, type DeclaredVar, type StoryPack } from "./schema/story-pack.js";
import { validateStoryPack } from "./validator/validate-pack.js";
import { GseDatabase } from "./memory/database.js";
import { StoryEngine } from "./engine/story-engine.js";
import { LlmClient } from "./llm/provider.js";
import { loadLlmConfig } from "./llm/config.js";
import type { CommandMessage } from "./schema/protocol.js";

function makePack(configure?: (pack: StoryPack) => void): StoryPack {
  const pack = structuredClone(loadStoryPack(additivePackPath));
  configure?.(pack);
  return pack;
}

function declare(
  pack: StoryPack,
  key: string,
  scope: "world" | "player",
  type: DeclaredVar["type"],
  defaultValue: boolean | number | string,
  opts: Partial<Pick<DeclaredVar, "min" | "max" | "values">> = {},
): void {
  pack.bounds.statePolicy.declared[key] = {
    scope,
    type,
    default: defaultValue,
    immutable: false,
    ...opts,
  };
}

function bindingSim(pack: StoryPack, db = new GseDatabase(":memory:")) {
  const engine = new StoryEngine(pack, db, new LlmClient(loadLlmConfig({})), "test");
  const commands: CommandMessage[] = [];
  engine.addSink((cmd) => commands.push(cmd));
  const send = (
    i: number,
    eventType: string,
    payload: Record<string, unknown> = {},
    actorId?: string,
    zoneId?: string,
  ) =>
    engine.handleEvent({
      type: "event",
      eventId: randomUUID(),
      timestamp: Date.now(),
      eventType,
      playerId: `user-${i}`,
      playerName: names[i] ?? `Player ${i}`,
      nearbyPlayerIds: [],
      actorId,
      ...(zoneId ? { zoneId } : {}),
      payload,
    });
  const connect = () => engine.handleMessage(hello());
  return { engine, db, commands, send, connect };
}

async function acceptCellar(g: ReturnType<typeof bindingSim>, playerIndex = 0) {
  await g.send(playerIndex, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
  const row = g.engine.db.findOpenCaseForPlayer("test", `user-${playerIndex}`);
  expect(row).not.toBeNull();
  return row!;
}

describe("Phase 6 declarative event bindings", () => {
  it("fires for a case member but not an unengaged player (additive gate)", async () => {
    const pack = makePack((p) => {
      declare(p, "cellar_seen", "player", "boolean", false);
      p.bounds.events.push({
        on: "player.enter_zone",
        match: { zoneId: "cellar" },
        set: { scope: "player", key: "cellar_seen", value: true },
        once: false,
      });
    });
    expect(validateStoryPack(pack).errors).toEqual([]);

    const g = bindingSim(pack);
    try {
      await g.connect();
      await g.send(1, "player.enter_zone", { zoneId: "cellar" }, undefined, "cellar");
      expect(g.engine.db.findOpenCaseForPlayer("test", "user-1")).toBeNull();
      expect(g.engine.db.getFact("player:user-1", "cellar_seen")?.value ?? false).toBe(false);

      const row = await acceptCellar(g, 0);
      await g.send(0, "player.enter_zone", { zoneId: "cellar" }, undefined, "cellar");
      expect(
        g.engine.db.getFact(`case:${row.caseId}:player:user-0`, "cellar_seen")?.value,
      ).toBe(true);
      expect(g.engine.db.getEventBinding(`case:${row.caseId}`, "0").count).toBe(1);
    } finally {
      g.db.close();
    }
  });

  it("honours once/maxTriggers/cooldown with persisted per-case state across engine restarts", async () => {
    const pack = makePack((p) => {
      declare(p, "once_count", "world", "number", 0);
      declare(p, "max_count", "world", "number", 0);
      declare(p, "cooldown_count", "world", "number", 0);
      p.bounds.events.push(
        {
          on: "core:item_crafted",
          match: { itemId: "test:once" },
          increment: { scope: "world", key: "once_count", by: 1 },
          once: true,
        },
        {
          on: "core:item_crafted",
          match: { itemId: "test:max" },
          increment: { scope: "world", key: "max_count", by: 1 },
          once: false,
          maxTriggers: 2,
        },
        {
          on: "core:item_crafted",
          match: { itemId: "test:cool" },
          increment: { scope: "world", key: "cooldown_count", by: 1 },
          once: false,
          cooldownSec: 3600,
        },
      );
    });
    expect(validateStoryPack(pack).errors).toEqual([]);

    const db = new GseDatabase(":memory:");
    const g = bindingSim(pack, db);
    try {
      await g.connect();
      const row = await acceptCellar(g, 0);
      const scope = `case:${row.caseId}`;

      await g.send(0, "core:item_crafted", { itemId: "test:once", count: 1 });
      await g.send(0, "core:item_crafted", { itemId: "test:once", count: 1 });
      expect(db.getFact(`case:${row.caseId}:world`, "once_count")?.value).toBe(1);
      expect(db.getEventBinding(scope, "0")).toMatchObject({ count: 1 });

      // Restart the engine against the same database: once remains spent.
      const restarted = bindingSim(pack, db);
      await restarted.connect();
      await restarted.send(0, "core:item_crafted", { itemId: "test:once", count: 1 });
      expect(db.getFact(`case:${row.caseId}:world`, "once_count")?.value).toBe(1);
      expect(db.getEventBinding(scope, "0").count).toBe(1);

      await restarted.send(0, "core:item_crafted", { itemId: "test:max" });
      await restarted.send(0, "core:item_crafted", { itemId: "test:max" });
      await restarted.send(0, "core:item_crafted", { itemId: "test:max" });
      expect(db.getFact(`case:${row.caseId}:world`, "max_count")?.value).toBe(2);
      expect(db.getEventBinding(scope, "1").count).toBe(2);

      await restarted.send(0, "core:item_crafted", { itemId: "test:cool" });
      await restarted.send(0, "core:item_crafted", { itemId: "test:cool" });
      expect(db.getFact(`case:${row.caseId}:world`, "cooldown_count")?.value).toBe(1);
      expect(db.getEventBinding(scope, "2").count).toBe(1);
    } finally {
      db.close();
    }
  });

  it("clamps increment bindings to declared min/max", async () => {
    const pack = makePack((p) => {
      declare(p, "capped", "world", "number", 0, { min: 0, max: 3 });
      p.bounds.events.push({
        on: "core:block_placed",
        increment: { scope: "world", key: "capped", by: 2 },
        once: false,
      });
    });
    expect(validateStoryPack(pack).errors).toEqual([]);

    const g = bindingSim(pack);
    try {
      await g.connect();
      const row = await acceptCellar(g);
      await g.send(0, "core:block_placed", { blockId: "minecraft:dirt" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "capped")?.value).toBe(2);
      await g.send(0, "core:block_placed", { blockId: "minecraft:dirt" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "capped")?.value).toBe(3);
      await g.send(0, "core:block_placed", { blockId: "minecraft:dirt" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "capped")?.value).toBe(3);
    } finally {
      g.db.close();
    }
  });

  it("resolves $payload references and skips non-coercible fires", async () => {
    const pack = makePack((p) => {
      declare(p, "last_crafted", "player", "string", "");
      declare(p, "broken_num", "player", "number", 0);
      p.bounds.events.push(
        {
          on: "core:item_crafted",
          set: { scope: "player", key: "last_crafted", value: "$payload.itemId" },
          once: false,
        },
        {
          on: "core:block_placed",
          set: { scope: "player", key: "broken_num", value: "$payload.label" },
          once: false,
        },
      );
    });
    expect(validateStoryPack(pack).errors).toEqual([]);

    const g = bindingSim(pack);
    try {
      await g.connect();
      const row = await acceptCellar(g);
      await g.send(0, "core:item_crafted", { itemId: "minecraft:bread", count: 2 });
      expect(
        g.engine.db.getFact(`case:${row.caseId}:player:user-0`, "last_crafted")?.value,
      ).toBe("minecraft:bread");

      await g.send(0, "core:block_placed", { label: "not-a-number" });
      expect(
        g.engine.db.getFact(`case:${row.caseId}:player:user-0`, "broken_num")?.value,
      ).toBe(0);
      expect(g.engine.db.getEventBinding(`case:${row.caseId}`, "1").count).toBe(0);

      await g.send(0, "core:block_placed", { label: "12" });
      expect(
        g.engine.db.getFact(`case:${row.caseId}:player:user-0`, "broken_num")?.value,
      ).toBe(12);
      expect(g.engine.db.getEventBinding(`case:${row.caseId}`, "1").count).toBe(1);
    } finally {
      g.db.close();
    }
  });

  it("matches arrays as any-of and coerces numeric payload strings", async () => {
    const pack = makePack((p) => {
      declare(p, "matched", "world", "number", 0);
      p.bounds.events.push({
        on: "core:block_placed",
        match: { blockId: ["minecraft:dirt", "minecraft:stone"], count: 2 },
        increment: { scope: "world", key: "matched", by: 1 },
        once: false,
      });
    });

    const g = bindingSim(pack);
    try {
      await g.connect();
      const row = await acceptCellar(g);
      await g.send(0, "core:block_placed", { blockId: "minecraft:stone", count: "2" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "matched")?.value).toBe(1);
      await g.send(0, "core:block_placed", { blockId: "minecraft:oak_log", count: "2" });
      await g.send(0, "core:block_placed", { blockId: "minecraft:stone", count: "3" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "matched")?.value).toBe(1);
    } finally {
      g.db.close();
    }
  });

  it("validator reports unknown keys, scope/type mismatches and malformed bindings", () => {
    const pack = makePack((p) => {
      declare(p, "flag", "world", "boolean", false);
      declare(p, "count", "world", "number", 0, { min: 0, max: 10 });
      p.bounds.events.push(
        {
          on: "core:block_placed",
          set: { scope: "world", key: "ghost", value: true },
          once: false,
        },
        {
          on: "core:block_placed",
          set: { scope: "player", key: "flag", value: true },
          once: false,
        },
        {
          on: "core:block_placed",
          set: { scope: "world", key: "count", value: "not-a-number" },
          once: false,
        },
        {
          on: "core:block_placed",
          increment: { scope: "world", key: "flag", by: 1 },
          once: false,
        },
        { on: "core:block_placed", once: false },
        {
          on: "",
          set: { scope: "world", key: "flag", value: true },
          once: false,
        },
        {
          on: "core:block_placed",
          set: { scope: "world", key: "count", value: "$payload.n" },
          once: false,
        },
      );
    });

    const report = validateStoryPack(pack);
    const codes = report.errors.map((e) => e.code);
    expect(codes).toContain("EVENT_BINDING_UNKNOWN_KEY");
    expect(codes.filter((c) => c === "EVENT_BINDING_TYPE").length).toBeGreaterThanOrEqual(2);
    expect(codes.filter((c) => c === "EVENT_BINDING_INVALID").length).toBeGreaterThanOrEqual(3);
    expect(report.errors.some((e) => e.location === "bounds.events.6.set")).toBe(false);
  });

  it("drives a plot outcome and case chronicle from a binding-created fact", async () => {
    const pack = makePack((p) => {
      declare(p, "bell_rung", "world", "boolean", false);
      p.bounds.events.push({
        on: "core:block_placed",
        match: { blockId: "minecraft:bell" },
        set: { scope: "world", key: "bell_rung", value: true },
        chronicle: "A bell rang somewhere in the cellar.",
        once: false,
      });
      const cellar = p.plot.nodes.find((n) => n.id === "cellar")!;
      const solo = cellar.outcomes.find((o) => o.id === "cellar_solo")!;
      solo.condition = { fact: { scope: "world", key: "bell_rung", op: "eq", value: true } };
    });
    expect(validateStoryPack(pack).errors).toEqual([]);

    const g = bindingSim(pack);
    try {
      await g.connect();
      const row = await acceptCellar(g);
      expect(g.engine.db.getWorld(`case:${row.caseId}`)?.activeNodeIds).toEqual(["cellar"]);

      await g.send(0, "core:block_placed", { blockId: "minecraft:bell" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "bell_rung")?.value).toBe(true);
      expect(g.engine.db.getWorld(`case:${row.caseId}`)?.activeNodeIds).toEqual(["mill"]);
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe(
        "patched",
      );
      const chronicle = g.engine.db.recentChronicle(10, row.caseId);
      expect(
        chronicle.some(
          (c) =>
            c.kind === "event_binding" &&
            c.summary === "A bell rang somewhere in the cellar." &&
            c.caseId === row.caseId,
        ),
      ).toBe(true);
      expect(
        g.engine.auditLog.some((a) => a.summary.includes("Plot transition cellar --(cellar_solo)")),
      ).toBe(true);
    } finally {
      g.db.close();
    }
  });
});
