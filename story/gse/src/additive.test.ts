import { describe, expect, it } from "vitest";
import { additivePackPath, additiveSimulation } from "./demo.js";
import { evaluatePredicate, type PredicateContext } from "./engine/predicates.js";
import { validateStoryPackPath } from "./validator/validate-pack.js";

type Game = ReturnType<typeof additiveSimulation>;

function lastJournal(g: Game, playerId: string): Array<Record<string, unknown>> {
  const msg = g.commands.filter((c) => c.capability === "core:journal_sync" && c.params.playerId === playerId).at(-1);
  return ((msg?.params.objectives as Array<Record<string, unknown>> | undefined) ?? []);
}

function objectivesOf(g: Game, playerId: string): string[] {
  return lastJournal(g, playerId).map((o) => String(o.title));
}

function dialogueChoices(g: Game, playerId: string): string[] {
  const msg = [...g.commands.filter((c) => c.capability === "core:dialogue_open"),
    ...g.commands.filter((c) => c.capability === "core:dialogue_update")]
    .filter((c) => c.params.playerId === playerId).at(-1);
  return ((msg?.params.choices as Array<{ id: string }> | undefined) ?? []).map((c) => c.id);
}

describe("additive Story mode", () => {
  it("validates the default wayhouse pack with leads", () => {
    const report = validateStoryPackPath(additivePackPath);
    expect(report.errors).toEqual([]);
    expect(report.castCount).toBeGreaterThanOrEqual(2);
  });

  it("additive gate: an unengaged player gets no objectives and changes no story facts", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      const before = JSON.stringify(g.engine.db.listFacts());
      g.commands.length = 0;
      await g.send(0, "player.join", {});
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      expect(lastJournal(g, "user-0")).toEqual([]);
      expect(g.engine.db.listCasesForWorld("test")).toEqual([]);
      expect(JSON.stringify(g.engine.db.listFacts())).toBe(before);
      expect(g.commands.some((c) => c.capability === "core:objective_notify")).toBe(false);
      expect(g.commands.some((c) => c.capability === "core:world_announce")).toBe(false);
    } finally {
      g.engine.db.close();
    }
  });

  it("npc.interact offers a deterministic lead choice; accepting it opens a case and journal objectives", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      expect(dialogueChoices(g, "user-0")).toContain("lead:cellar");

      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const row = g.engine.db.findOpenCaseForPlayer("test", "user-0");
      expect(row).not.toBeNull();
      expect(row!.leadId).toBe("cellar");
      expect(g.engine.db.listCaseMembers(row!.caseId)).toContain("user-0");
      expect(objectivesOf(g, "user-0")).toContain("Check the flooded cellar");
      const closed = g.commands.filter((c) => c.capability === "core:dialogue_close").at(-1);
      expect(closed?.params).toMatchObject({ playerId: "user-0", actorId: "innkeeper", reason: "lead_accepted" });
      expect(g.commands.some((c) => c.capability === "core:world_announce")).toBe(false);
    } finally {
      g.engine.db.close();
    }
  });

  it("keeps parallel cases isolated while same-lead players share one case", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(2, "dialogue.choice", { choiceId: "lead:mill" }, "miller");
      await g.engine.flushMacro();

      const cellar = g.engine.db.findOpenCaseForPlayer("test", "user-0");
      const joined = g.engine.db.findOpenCaseForPlayer("test", "user-1");
      const mill = g.engine.db.findOpenCaseForPlayer("test", "user-2");
      expect(cellar).not.toBeNull();
      expect(joined?.caseId).toBe(cellar!.caseId);
      expect(mill).not.toBeNull();
      expect(mill!.caseId).not.toBe(cellar!.caseId);
      expect(g.engine.db.listCaseMembers(cellar!.caseId)).toEqual(expect.arrayContaining(["user-0", "user-1"]));
      expect(g.engine.db.listCaseMembers(mill!.caseId)).toEqual(["user-2"]);

      expect(objectivesOf(g, "user-0")).toContain("Check the flooded cellar");
      expect(objectivesOf(g, "user-0")).not.toContain("Look into the silent wheel");
      expect(objectivesOf(g, "user-2")).toContain("Look into the silent wheel");
      expect(objectivesOf(g, "user-2")).not.toContain("Check the flooded cellar");

      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(1, "player.enter_zone", { zoneId: "cellar" });
      expect(g.engine.db.getFact(`case:${cellar!.caseId}:world`, "cellar_state")?.value).toBe("drained");
      expect(g.engine.db.getFact(`case:${mill!.caseId}:world`, "cellar_state")?.value).toBe("flooded");
      expect(g.engine.db.getFact("world", "cellar_state")?.value).toBe("flooded");
    } finally {
      g.engine.db.close();
    }
  });

  it("solo route: one player visiting the cellar and the millpond patches it", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const row = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe("flooded");
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      await g.engine.flushMacro();
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe("patched");
      expect(g.engine.db.getWorld(`case:${row.caseId}`)?.activeNodeIds).toEqual(["mill"]);
    } finally {
      g.engine.db.close();
    }
  });

  it("co-op route: two members visiting the cellar drains it and the solo outcome never fires", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const row = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe("flooded");
      await g.send(1, "player.enter_zone", { zoneId: "cellar" });
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe("drained");

      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      await g.engine.flushMacro();
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "cellar_state")?.value).toBe("drained");
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "mill_state")?.value).toBe("silent");
      const transitions = g.engine.auditLog.map((a) => a.summary).filter((s) => s.startsWith("Plot transition"));
      expect(transitions.some((s) => s.includes("cellar_coop"))).toBe(true);
      expect(transitions.some((s) => s.includes("cellar_solo"))).toBe(false);
    } finally {
      g.engine.db.close();
    }
  });

  it("closes the case at the ending node and keeps final state readable", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const row = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(1, "player.enter_zone", { zoneId: "cellar" });
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      await g.send(1, "player.enter_zone", { zoneId: "millpond" });
      await g.engine.flushMacro();
      expect(g.engine.db.getFact(`case:${row.caseId}:world`, "mill_state")?.value).toBe("rebuilt");
      expect(g.engine.db.getCase(row.caseId)?.closedAt).not.toBeNull();
      expect(g.engine.db.findOpenCaseForPlayer("test", "user-0")).toBeNull();
      expect(g.engine.db.getWorld(`case:${row.caseId}`)?.activeNodeIds).toEqual(["dawn"]);
    } finally {
      g.engine.db.close();
    }
  });
});

describe("countPlayers predicate", () => {
  const ctx: PredicateContext = {
    playerId: "p1",
    getFact: () => undefined,
    isNodeCompleted: () => false,
    playerHasTag: (pid, tag) => pid === "p1" && tag === "visited:cellar",
    countPlayersWithTag: (tag) => (tag === "visited:cellar" ? 2 : 1),
  };

  it("compares member tag counts with every fact operator", () => {
    expect(evaluatePredicate({ countPlayers: { tag: "visited:cellar", op: "gte", value: 2 } }, ctx)).toBe(true);
    expect(evaluatePredicate({ countPlayers: { tag: "visited:cellar", op: "gt", value: 2 } }, ctx)).toBe(false);
    expect(evaluatePredicate({ countPlayers: { tag: "visited:cellar", op: "eq", value: 2 } }, ctx)).toBe(true);
    expect(evaluatePredicate({ countPlayers: { tag: "visited:millpond", op: "eq", value: 1 } }, ctx)).toBe(true);
    expect(evaluatePredicate({ countPlayers: { tag: "visited:millpond", op: "gte", value: 2 } }, ctx)).toBe(false);
    expect(evaluatePredicate({ countPlayers: { tag: "visited:millpond", op: "lte", value: 1 } }, ctx)).toBe(true);
  });

  it("composes inside all/any/not predicates", () => {
    expect(evaluatePredicate({
      all: [
        { countPlayers: { tag: "visited:cellar", op: "gte", value: 2 } },
        { playerHasTag: "visited:cellar" },
      ],
    }, ctx)).toBe(true);
    expect(evaluatePredicate({
      not: { countPlayers: { tag: "visited:cellar", op: "gte", value: 2 } },
    }, ctx)).toBe(false);
  });
});
