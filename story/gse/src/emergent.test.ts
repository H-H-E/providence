import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { additivePackPath, additiveSimulation, hello, names } from "./demo.js";
import { loadStoryPack, type StoryPack } from "./schema/story-pack.js";
import { GseDatabase } from "./memory/database.js";
import { StoryEngine } from "./engine/story-engine.js";
import { LlmClient } from "./llm/provider.js";
import { loadLlmConfig } from "./llm/config.js";
import { buildMacroMessages, buildMicroBaseMessages } from "./llm/prompts.js";
import type { CommandMessage } from "./schema/protocol.js";

type Game = ReturnType<typeof additiveSimulation>;

function makePack(configure?: (pack: StoryPack) => void): StoryPack {
  const pack = structuredClone(loadStoryPack(additivePackPath));
  configure?.(pack);
  return pack;
}

function packSim(pack: StoryPack, db = new GseDatabase(":memory:")) {
  const engine = new StoryEngine(pack, db, new LlmClient(loadLlmConfig({})), "test");
  const commands: CommandMessage[] = [];
  engine.addSink((cmd) => commands.push(cmd));
  const send = (
    i: number,
    eventType: string,
    payload: Record<string, unknown> = {},
    actorId?: string,
    nearbyPlayerIds: string[] = [],
  ) =>
    engine.handleEvent({
      type: "event",
      eventId: randomUUID(),
      timestamp: Date.now(),
      eventType,
      playerId: `user-${i}`,
      playerName: names[i] ?? `Player ${i}`,
      nearbyPlayerIds,
      actorId,
      payload,
    });
  return { engine, db, commands, send, connect: () => engine.handleMessage(hello()) };
}

async function ping(g: { engine: StoryEngine }, a: string, b: string, windowSec = 60, at = Date.now()) {
  await g.engine.handleEvent({
    type: "event",
    eventId: randomUUID(),
    timestamp: at,
    eventType: "core:proximity",
    nearbyPlayerIds: [],
    payload: { pairs: [[a, b]], windowSec },
  });
}

function journalOf(g: Game, playerId: string): Record<string, unknown> {
  const msg = g.commands
    .filter((c) => c.capability === "core:journal_sync" && c.params.playerId === playerId)
    .at(-1);
  return (msg?.params ?? {}) as Record<string, unknown>;
}

describe("emergent play: Done journal", () => {
  it("records completed objectives and the resolved beat while keeping remaining To do objectives", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const row = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      await g.engine.flushMacro();

      const params = journalOf(g, "user-0");
      const done = (params.done as Array<{ kind: string; title: string; description: string }>) ?? [];
      expect(done).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "objective", title: "Check the flooded cellar" }),
          expect.objectContaining({
            kind: "beat",
            title: "One pair of hands patches the cellar",
            description: "Alone, the cellar is patched with a borrowed board from the millpond bank.",
          }),
        ]),
      );
      expect(done.some((d) => d.kind === "objective")).toBe(true);
      expect(done.some((d) => d.kind === "beat")).toBe(true);
      const objectives = (params.objectives as Array<{ title: string }>) ?? [];
      expect(objectives.map((o) => o.title)).toContain("Look into the silent wheel");
      expect(g.engine.db.listCaseDone(row.caseId).length).toBeGreaterThanOrEqual(2);
    } finally {
      g.engine.db.close();
    }
  });

  it("emits an empty done list for ambient players", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      g.commands.length = 0;
      await g.send(0, "player.join", {});
      const params = journalOf(g, "user-0");
      expect(params.done).toEqual([]);
      expect(params.objectives).toEqual([]);
    } finally {
      g.engine.db.close();
    }
  });
});

describe("emergent play: companionship", () => {
  it("ignores pings below the threshold, detects companions at 180s, and surfaces them in prompts", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      expect(g.engine.companionsOf("user-0")).toEqual([]);
      await ping(g, "user-0", "user-1", 60);
      await ping(g, "user-0", "user-1", 60);
      expect(g.engine.companionsOf("user-0")).toEqual([]);
      expect(g.engine.isCompanion("user-0", "user-1")).toBe(false);

      await ping(g, "user-0", "user-1", 60);
      expect(g.engine.isCompanion("user-0", "user-1")).toBe(true);
      expect(g.engine.isNear("user-0", "user-1")).toBe(true);
      const comps = g.engine.companionsOf("user-0");
      expect(comps[0]).toMatchObject({ playerId: "user-1", name: "Tarek", near: true });
      expect(comps[0]!.seconds).toBeGreaterThanOrEqual(180);

      // Macro prompt carries companion names + emergent teamwork instruction.
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const caseId = g.engine.db.findOpenCaseForPlayer("test", "user-0")!.caseId;
      const macroSpy = vi.spyOn(g.llm, "runMacro").mockResolvedValue({
        source: "mock",
        output: {
          reasoning: "stub",
          sceneDirectives: [],
          npcUpdates: [],
          proposedCommands: [],
          stateDeltas: [],
          plotOutcomes: [],
        },
      });
      await g.engine.runMacroNow("probe", undefined, caseId);
      const macroCtx = macroSpy.mock.calls[0]![0];
      expect(macroCtx.players[0]!.companions).toContain("Tarek");
      const macroMessages = buildMacroMessages(macroCtx);
      expect(macroMessages.system).toContain("Emergent teamwork");
      const payload = JSON.parse(macroMessages.user) as {
        players: Array<{ companions: string[] }>;
      };
      expect(payload.players[0]!.companions).toContain("Tarek");
      macroSpy.mockRestore();

      // Micro prompt carries the companions present line for the talking player.
      const microSpy = vi.spyOn(g.llm, "runMicro");
      await g.send(0, "npc.interact", {}, "innkeeper");
      const microCtx = microSpy.mock.calls[0]![0];
      expect(microCtx.companionsPresent?.some((c) => c.name === "Tarek")).toBe(true);
      const microMessages = buildMicroBaseMessages(microCtx);
      expect(microMessages.user).toContain("Companions present: Tarek");
      expect(microMessages.user).toContain("min together");
      microSpy.mockRestore();
    } finally {
      g.engine.db.close();
    }
  });

  it("aligns lead acceptance: a companion joins the existing case, a non-companion opens their own", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const original = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      for (let i = 0; i < 3; i++) await ping(g, "user-0", "user-1", 60);

      await g.send(1, "dialogue.choice", { choiceId: "lead:mill" }, "miller");
      const joined = g.engine.db.findOpenCaseForPlayer("test", "user-1")!;
      expect(joined.caseId).toBe(original.caseId);
      expect(g.engine.db.listCaseMembers(original.caseId)).toEqual(
        expect.arrayContaining(["user-0", "user-1"]),
      );
      expect(g.engine.db.getWorld(`case:${original.caseId}`)?.activeNodeIds).toContain("mill");

      await g.send(2, "dialogue.choice", { choiceId: "lead:mill" }, "miller");
      const own = g.engine.db.findOpenCaseForPlayer("test", "user-2")!;
      expect(own.caseId).not.toBe(original.caseId);
      expect(g.engine.db.listCaseMembers(own.caseId)).toEqual(["user-2"]);
    } finally {
      g.engine.db.close();
    }
  });
});

describe("emergent play: allied helpers", () => {
  it("lets an ally complete a countPlayers>=2 outcome without membership, journal, done, or waypoint", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const row = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe("flooded");

      for (let i = 0; i < 3; i++) await ping(g, "user-0", "user-1", 60);
      expect(g.engine.alliedHelpersOfCase(row.caseId).map((a) => a.playerId)).toContain("user-1");

      // Micro prompt for a member mentions the allied helper without granting membership.
      const microSpy = vi.spyOn(g.llm, "runMicro");
      await g.send(0, "npc.interact", {}, "innkeeper");
      const helperCtx = microSpy.mock.calls[0]![0];
      expect(helperCtx.alliedHelpers?.some((h) => h.name === "Tarek")).toBe(true);
      expect(buildMicroBaseMessages(helperCtx).user).toContain(
        "Allied helper present: Tarek (helping your group, not a member — do not give them objectives)",
      );
      microSpy.mockRestore();

      g.commands.length = 0;
      await g.send(1, "player.enter_zone", { zoneId: "cellar" }, undefined, ["user-0"]);

      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe("drained");
      expect(g.engine.db.getWorld(`case:${row.caseId}`)?.activeNodeIds).toEqual(["mill"]);
      expect(g.engine.db.findOpenCaseForPlayer("test", "user-1")).toBeNull();
      expect(g.engine.db.listCaseMembers(row.caseId)).toEqual(["user-0"]);

      const allyJournal = journalOf(g, "user-1");
      expect(allyJournal.done).toEqual([]);
      expect(allyJournal.objectives).toEqual([]);
      expect(
        g.commands.some((c) => c.capability === "core:waypoint_set" && c.params.playerId === "user-1"),
      ).toBe(false);

      const memberJournal = journalOf(g, "user-0");
      const done = (memberJournal.done as Array<{ title: string }>) ?? [];
      expect(done.map((d) => d.title)).toContain("Two sets of hands bail the cellar");
    } finally {
      g.engine.db.close();
    }
  });

  it("does not treat a member of another open case as an ally", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const cellarCase = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });

      await g.send(2, "dialogue.choice", { choiceId: "lead:mill" }, "miller");
      const millCase = g.engine.db.findOpenCaseForPlayer("test", "user-2")!;
      expect(millCase.caseId).not.toBe(cellarCase.caseId);
      for (let i = 0; i < 3; i++) await ping(g, "user-0", "user-2", 60);
      expect(g.engine.isCompanion("user-0", "user-2")).toBe(true);
      expect(g.engine.alliedHelpersOfCase(cellarCase.caseId).map((a) => a.playerId)).not.toContain(
        "user-2",
      );

      await g.send(2, "player.enter_zone", { zoneId: "cellar" }, undefined, ["user-0"]);
      expect(g.engine.db.getFact(`case:${cellarCase.caseId}:world`, "cellar_state")?.value).toBe(
        "flooded",
      );
      expect(g.engine.db.getWorld(`case:${cellarCase.caseId}`)?.activeNodeIds).toEqual(["cellar"]);
      expect(g.engine.db.listCaseDone(cellarCase.caseId)).toEqual([]);
    } finally {
      g.engine.db.close();
    }
  });
});

describe("emergent play: world-op guardrails", () => {
  it("suppresses world ops while an active player is in the target zone and audits the skip", async () => {
    const pack = makePack((p) => {
      const cellar = p.plot.nodes.find((n) => n.id === "cellar")!;
      const solo = cellar.outcomes.find((o) => o.id === "cellar_solo")!;
      solo.actions.push(
        {
          capability: "core:npc_spawn",
          target: "none",
          params: { actorId: "innkeeper", name: "Mara", role: "Innkeeper", zoneId: "cellar" },
        },
        {
          capability: "core:npc_spawn",
          target: "none",
          params: { actorId: "miller", name: "Corwin", role: "Miller", zoneId: "millpond" },
        },
      );
    });
    const g = packSim(pack);
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      g.commands.length = 0;
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      await g.engine.flushMacro();

      const spawns = g.commands.filter((c) => c.capability === "core:npc_spawn");
      expect(spawns.some((c) => c.params.actorId === "innkeeper")).toBe(true);
      expect(spawns.some((c) => c.params.actorId === "miller")).toBe(false);
      expect(g.engine.auditLog.some((a) => a.source === "guard" && a.summary.includes("suppressed") && a.summary.includes("millpond"))).toBe(true);
      // Suppression is non-fatal: the outcome still resolved.
      expect(g.engine.db.getFact("case:" + g.engine.db.findLatestCaseForPlayer("test", "user-0")!.caseId + ":world", "cellar_state")?.value).toBe("patched");
    } finally {
      g.db.close();
    }
  });

  it("rate-caps world ops per case per minute and skips the excess with an audit entry", async () => {
    const pack = makePack((p) => {
      p.bounds.emergent = { activeWindowSec: 120, maxWorldOpsPerMinute: 1, conflictGuard: true };
      // Pack static actions are the policy-allowed path for world-mutating
      // shop:set_discount (micro emission is denied by the capability policy).
      const cellar = p.plot.nodes.find((n) => n.id === "cellar")!;
      cellar.outcomes.find((o) => o.id === "cellar_solo")!.actions.push({
        capability: "shop:set_discount",
        target: "none",
        params: { shopId: "wayhouse_store", multiplier: 0.9 },
      });
      const mill = p.plot.nodes.find((n) => n.id === "mill")!;
      mill.entryActions.push({
        capability: "shop:set_discount",
        target: "none",
        params: { shopId: "wayhouse_store", multiplier: 0.85 },
      });
    });
    const g = packSim(pack);
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      g.commands.length = 0;
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });

      const discounts = g.commands.filter((c) => c.capability === "shop:set_discount");
      expect(discounts).toHaveLength(1);
      expect(discounts[0]?.params).toMatchObject({ shopId: "wayhouse_store", multiplier: 0.9 });
      expect(g.engine.auditLog.some((a) => a.source === "guard" && a.summary.includes("rate cap") && a.summary.includes("shop:set_discount"))).toBe(true);
    } finally {
      g.db.close();
    }
  });

  it("skips a conflicting NPC/zone binding from another open case with an active member in its bound zone", async () => {
    const pack = makePack((p) => {
      const cellar = p.plot.nodes.find((n) => n.id === "cellar")!;
      cellar.outcomes.find((o) => o.id === "cellar_solo")!.actions.push({
        capability: "core:npc_assign_zone",
        target: "none",
        params: { actorId: "innkeeper", zoneId: "cellar" },
      });
      const mill = p.plot.nodes.find((n) => n.id === "mill")!;
      mill.outcomes.find((o) => o.id === "mill_solo")!.actions.push({
        capability: "core:npc_assign_zone",
        target: "none",
        params: { actorId: "innkeeper", zoneId: "wayhouse" },
      });
    });
    const g = packSim(pack);
    try {
      await g.connect();
      // Case C2 (cellar) binds innkeeper to cellar.
      await g.send(1, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const c2 = g.engine.db.findOpenCaseForPlayer("test", "user-1")!;
      await g.send(1, "player.enter_zone", { zoneId: "cellar" });
      await g.send(1, "player.enter_zone", { zoneId: "millpond" });
      await g.engine.flushMacro();
      expect(
        g.commands.some(
          (c) => c.capability === "core:npc_assign_zone" && c.params.zoneId === "cellar",
        ),
      ).toBe(true);
      expect(g.engine.db.listCaseNpcZones(c2.caseId)).toEqual([
        expect.objectContaining({ actorId: "innkeeper", zoneId: "cellar" }),
      ]);

      // Case C1 (mill) tries to bind the same actor to a different zone.
      await g.send(0, "dialogue.choice", { choiceId: "lead:mill" }, "miller");
      const c1 = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      expect(c1.caseId).not.toBe(c2.caseId);
      await g.send(1, "player.enter_zone", { zoneId: "cellar" });
      g.commands.length = 0;
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      await g.send(0, "player.enter_zone", { zoneId: "mill" });
      await g.engine.flushMacro();

      expect(
        g.commands.some(
          (c) => c.capability === "core:npc_assign_zone" && c.params.zoneId === "wayhouse",
        ),
      ).toBe(false);
      expect(
        g.engine.auditLog.some(
          (a) => a.source === "guard" && a.summary.includes("conflict") && a.summary.includes("core:npc_assign_zone"),
        ),
      ).toBe(true);
    } finally {
      g.db.close();
    }
  });
});
