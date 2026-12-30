import { describe, expect, it } from "vitest";
import { additivePackPath, hello, names } from "./demo.js";
import { StoryEngine } from "./engine/story-engine.js";
import { loadLlmConfig } from "./llm/config.js";
import { LlmClient } from "./llm/provider.js";
import { GseDatabase } from "./memory/database.js";
import { StoryPackSchema, loadStoryPack, type StoryPack } from "./schema/story-pack.js";
import type { CommandMessage } from "./schema/protocol.js";
import { validateStoryPack } from "./validator/validate-pack.js";
import { randomUUID } from "node:crypto";

const basePack = loadStoryPack(additivePackPath);

function makePack(mutate: (pack: any) => void): StoryPack {
  const pack: any = structuredClone(basePack);
  mutate(pack);
  const nodeIds = new Set((pack.plot.nodes as Array<{ id: string }>).map((n) => n.id));
  if (!nodeIds.has(pack.manifest.entryNodeId)) {
    pack.manifest.entryNodeId = pack.plot.nodes[0].id;
  }
  return StoryPackSchema.parse(pack);
}

function simWith(pack: StoryPack, db = new GseDatabase(":memory:")) {
  const llm = new LlmClient(loadLlmConfig({}));
  const engine = new StoryEngine(pack, db, llm, "test");
  const commands: CommandMessage[] = [];
  engine.addSink((cmd) => commands.push(cmd));
  const send = (
    i: number,
    eventType: string,
    payload: Record<string, unknown> = {},
    actorId?: string,
  ) =>
    engine.handleEvent({
      type: "event",
      eventId: randomUUID(),
      timestamp: Date.now(),
      eventType,
      playerId: "user-" + i,
      playerName: names[i],
      actorId,
      payload,
    });
  return { engine, llm, commands, send, connect: () => engine.handleMessage(hello()) };
}

function lastPrompt(g: ReturnType<typeof simWith>, playerId: string) {
  return g.commands
    .filter((c) => c.capability === "core:prompt_choice" && c.params.playerId === playerId)
    .at(-1);
}

function objectives(g: ReturnType<typeof simWith>, playerId: string): string[] {
  const msg = g.commands
    .filter((c) => c.capability === "core:journal_sync" && c.params.playerId === playerId)
    .at(-1);
  return ((msg?.params.objectives as Array<{ title: string }> | undefined) ?? []).map((o) => o.title);
}

describe("R5 server-global state", () => {
  it("shares declared server facts across per_player cases, announces, and survives restart", async () => {
    const pack = makePack((p) => {
      p.manifest.progressionMode = "per_player";
      p.bounds.statePolicy.declared = {
        season_bell: { scope: "server", type: "boolean", default: false, immutable: false },
        harvest_visits: { scope: "server", type: "number", default: 0, immutable: false },
        road: { scope: "player", type: "string", default: "", immutable: false },
      };
      p.bounds.events = [
        {
          on: "player.enter_zone",
          match: { zoneId: "millpond" },
          increment: { scope: "server", key: "harvest_visits", by: 1 },
          once: true,
        },
      ];
      p.leads = [
        {
          id: "watch",
          actorId: "innkeeper",
          nodeId: "start",
          title: "Watch the season",
          description: "Watch the bell.",
        },
      ];
      p.plot.nodes = [
        {
          id: "start",
          act: 1,
          title: "Watch",
          summary: "Watch the season.",
          objectives: [{ id: "obj", scope: "player", title: "Watch the bell", description: "Listen." }],
          outcomes: [
            {
              id: "ring",
              label: "Ring the bell",
              condition: { playerHasTag: "visited:cellar" },
              stateDeltas: [{ scope: "server", key: "season_bell", op: "set", value: true }],
              actions: [
                { capability: "core:world_announce", params: { text: "The season bell rings." }, target: "none" },
              ],
              nextNodeIds: ["done"],
              summaryTemplate: "The bell was rung.",
            },
            {
              id: "saw_bell",
              label: "See the bell",
              condition: { fact: { scope: "server", key: "season_bell", op: "eq", value: true } },
              nextNodeIds: ["done"],
              summaryTemplate: "Another case saw the bell.",
            },
          ],
        },
        {
          id: "done",
          act: 1,
          title: "Done",
          summary: "Done.",
          isEnding: true,
        },
      ];
    });
    expect(validateStoryPack(pack).errors).toEqual([]);
    const g = simWith(pack);
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:watch" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:watch" }, "innkeeper");
      const caseA = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      const caseB = g.engine.db.findOpenCaseForPlayer("test", "user-1")!;
      expect(caseA).not.toBeNull();
      expect(caseB).not.toBeNull();
      expect(caseA.caseId).not.toBe(caseB.caseId);
      expect(g.engine.db.getFact("server", "season_bell")?.value).toBe(false);

      // Unengaged player triggers a server-scoped event binding without an open case.
      await g.send(2, "player.enter_zone", { zoneId: "millpond" });
      expect(g.engine.db.getFact("server", "harvest_visits")?.value).toBe(1);

      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      expect(g.engine.db.getFact("server", "season_bell")?.value).toBe(true);
      expect(
        g.commands.some(
          (c) => c.capability === "core:world_announce" && c.params.text === "The season bell rings.",
        ),
      ).toBe(true);

      await g.send(1, "player.enter_zone", { zoneId: "harbor" });
      expect(g.engine.getWorldState(caseB.caseId).activeNodeIds).toContain("done");

      // Restart: a fresh engine re-uses the persisted server fact and keeps its default seeding idempotent.
      const restarted = simWith(pack, g.engine.db);
      expect(restarted.engine.db.getFact("server", "season_bell")?.value).toBe(true);
      expect(restarted.engine.db.getFact("server", "harvest_visits")?.value).toBe(1);
    } finally {
      g.engine.db.close();
    }
  });

  it("seeds server defaults on a fresh database", () => {
    const pack = makePack((p) => {
      p.bounds.statePolicy.declared = {
        season_bell: { scope: "server", type: "boolean", default: false, immutable: false },
      };
    });
    const db = new GseDatabase(":memory:");
    try {
      const llm = new LlmClient(loadLlmConfig({}));
      new StoryEngine(pack, db, llm, "test");
      expect(db.getFact("server", "season_bell")?.value).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("R6 per-player branch progression", () => {
  it("lets two players in one shared case take different per_player branches and finish independently", async () => {
    const pack = makePack((p) => {
      p.manifest.progressionMode = "hybrid";
      p.bounds.statePolicy.declared = {
        road: { scope: "player", type: "string", default: "", immutable: false },
        done: { scope: "player", type: "boolean", default: false, immutable: false },
        season_bell: { scope: "server", type: "boolean", default: false, immutable: false },
      };
      p.bounds.events = [
        { on: "player.enter_zone", match: { zoneId: "cia_zone" }, set: { scope: "player", key: "road", value: "cia" } },
        { on: "player.enter_zone", match: { zoneId: "fight_zone" }, set: { scope: "player", key: "road", value: "fight" } },
        { on: "player.enter_zone", match: { zoneId: "finish_zone" }, set: { scope: "player", key: "done", value: true } },
      ];
      p.leads = [
        {
          id: "door_lead",
          actorId: "innkeeper",
          nodeId: "door",
          title: "The door",
          description: "Meet at the door.",
        },
      ];
      p.plot.nodes = [
        {
          id: "door",
          act: 1,
          title: "Door",
          summary: "Choose a road.",
          objectives: [{ id: "door_obj", scope: "player", title: "Choose road", description: "Pick a road." }],
          outcomes: [
            {
              id: "to_cia",
              label: "CIA road",
              condition: { fact: { scope: "player", key: "road", op: "eq", value: "cia" } },
              perPlayer: true,
              nextNodeIds: ["gauntlet_cia"],
              summaryTemplate: "Took the CIA road.",
            },
            {
              id: "to_fight",
              label: "Fight road",
              condition: { fact: { scope: "player", key: "road", op: "eq", value: "fight" } },
              perPlayer: true,
              nextNodeIds: ["gauntlet_fight"],
              summaryTemplate: "Took the fight road.",
            },
          ],
        },
        {
          id: "gauntlet_cia",
          act: 1,
          title: "Gauntlet CIA",
          summary: "CIA branch.",
          objectives: [{ id: "cia_obj", scope: "player", title: "CIA road", description: "Finish the CIA road." }],
          outcomes: [
            {
              id: "finish_cia",
              label: "Finish CIA",
              condition: {
                all: [
                  { fact: { scope: "player", key: "road", op: "eq", value: "cia" } },
                  { nodeCompleted: { id: "door", scope: "player" } },
                  { fact: { scope: "player", key: "done", op: "eq", value: true } },
                ],
              },
              perPlayer: true,
              stateDeltas: [{ scope: "server", key: "season_bell", op: "set", value: true }],
              nextNodeIds: ["ending_cia"],
              summaryTemplate: "Finished the CIA road.",
            },
          ],
        },
        {
          id: "gauntlet_fight",
          act: 1,
          title: "Gauntlet Fight",
          summary: "Fight branch.",
          objectives: [{ id: "fight_obj", scope: "player", title: "Fight road", description: "Finish the fight road." }],
          outcomes: [
            {
              id: "finish_fight",
              label: "Finish fight",
              condition: {
                all: [
                  { fact: { scope: "player", key: "road", op: "eq", value: "fight" } },
                  { nodeCompleted: { id: "door", scope: "player" } },
                  { fact: { scope: "player", key: "done", op: "eq", value: true } },
                ],
              },
              perPlayer: true,
              nextNodeIds: ["ending_fight"],
              summaryTemplate: "Finished the fight road.",
            },
          ],
        },
        { id: "ending_cia", act: 1, title: "CIA ending", summary: "CIA end.", isEnding: true },
        { id: "ending_fight", act: 1, title: "Fight ending", summary: "Fight end.", isEnding: true },
      ];
    });
    expect(validateStoryPack(pack).errors).toEqual([]);
    const g = simWith(pack);
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:door_lead" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:door_lead" }, "innkeeper");
      const caseId = g.engine.db.findOpenCaseForPlayer("test", "user-0")!.caseId;
      expect(g.engine.db.findOpenCaseForPlayer("test", "user-1")!.caseId).toBe(caseId);

      await g.send(0, "player.enter_zone", { zoneId: "cia_zone" });
      const p0 = g.engine.db.getPlayerProgress(caseId, "user-0")!;
      expect(p0.activeNodeIds).toContain("gauntlet_cia");
      expect(p0.completedNodeIds).toContain("door");
      expect(g.engine.db.getWorld(`case:${caseId}`)?.activeNodeIds).toEqual(["door"]);
      expect(g.engine.db.getPlayerProgress(caseId, "user-1")).toBeNull();
      expect(objectives(g, "user-0")).toContain("CIA road");
      expect(objectives(g, "user-1")).toContain("Choose road");

      await g.send(1, "player.enter_zone", { zoneId: "fight_zone" });
      expect(g.engine.db.getPlayerProgress(caseId, "user-1")!.activeNodeIds).toContain("gauntlet_fight");
      expect(objectives(g, "user-1")).toContain("Fight road");
      expect(objectives(g, "user-1")).not.toContain("CIA road");

      await g.send(0, "player.enter_zone", { zoneId: "finish_zone" });
      expect(g.engine.getWorldState(caseId).activeNodeIds).toEqual(["door"]);
      expect(g.engine.db.getPlayerProgress(caseId, "user-0")!.activeNodeIds).toContain("ending_cia");
      expect(g.engine.db.getPlayerProgress(caseId, "user-1")!.activeNodeIds).toContain("gauntlet_fight");

      await g.send(1, "player.enter_zone", { zoneId: "finish_zone" });
      expect(g.engine.db.getPlayerProgress(caseId, "user-1")!.activeNodeIds).toContain("ending_fight");
      expect(g.engine.db.getFact("server", "season_bell")?.value).toBe(true);
      expect(g.engine.db.getCase(caseId)?.closedAt).not.toBeNull();
    } finally {
      g.engine.db.close();
    }
  });
});

describe("R7 authored deterministic choices", () => {
  function choicePack(): StoryPack {
    return makePack((p) => {
      p.manifest.progressionMode = "hybrid";
      p.bounds.statePolicy.declared = {
        road: { scope: "player", type: "string", default: "", immutable: false },
        refused: { scope: "player", type: "boolean", default: false, immutable: false },
      };
      p.leads = [
        {
          id: "door_lead",
          actorId: "innkeeper",
          nodeId: "door",
          title: "The toll door",
          description: "Face the toll door.",
        },
      ];
      p.plot.nodes = [
        {
          id: "door",
          act: 1,
          title: "Toll door",
          summary: "The door asks a toll.",
          choicePrompt: "The door asks a toll. What do you do?",
          mustChoose: true,
          choices: [
            {
              id: "pay",
              label: "Pay the toll",
              stateDeltas: [{ scope: "player", key: "road", op: "set", value: "pay" }],
            },
            {
              id: "fight",
              label: "Refuse and fight",
              when: { fact: { scope: "player", key: "refused", op: "eq", value: true } },
              stateDeltas: [{ scope: "player", key: "road", op: "set", value: "fight" }],
            },
          ],
          outcomes: [
            {
              id: "pay_road",
              label: "Paid",
              condition: { fact: { scope: "player", key: "road", op: "eq", value: "pay" } },
              perPlayer: true,
              nextNodeIds: ["paid"],
              summaryTemplate: "Paid the toll.",
            },
            {
              id: "fight_road",
              label: "Fought",
              condition: { fact: { scope: "player", key: "road", op: "eq", value: "fight" } },
              perPlayer: true,
              nextNodeIds: ["fought"],
              summaryTemplate: "Refused and fought.",
            },
          ],
        },
        { id: "paid", act: 1, title: "Paid", summary: "Passed through.", isEnding: true },
        { id: "fought", act: 1, title: "Fought", summary: "Fought through.", isEnding: true },
      ];
    });
  }

  it("shows exact authored choices, applies picks without an LLM, gates with predicates, and blocks bypasses", async () => {
    const pack = choicePack();
    expect(validateStoryPack(pack).errors).toEqual([]);
    const g = simWith(pack);
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:door_lead" }, "innkeeper");
      const prompt = lastPrompt(g, "user-0");
      expect(prompt?.params.actorId).toBe("prompt_node_door");
      expect((prompt?.params.choices as Array<{ id: string }>).map((c) => c.id)).toEqual(["pay"]);
      expect(prompt?.params.allowClose).toBe(false);

      // Re-offer on join; gating adds the second choice once its predicate is true.
      const caseId = g.engine.db.findOpenCaseForPlayer("test", "user-0")!.caseId;
      g.engine.db.setFact(g.engine.playerScope(caseId, "user-0"), "refused", "declared", true);
      await g.send(0, "player.join", {});
      expect(
        (lastPrompt(g, "user-0")?.params.choices as Array<{ id: string }>).map((c) => c.id),
      ).toEqual(["pay", "fight"]);

      // Invalid or gated choice is rejected locally by re-offering, never routed to the LLM.
      const promptCount = g.commands.filter((c) => c.capability === "core:prompt_choice").length;
      await g.send(0, "dialogue.choice", { choiceId: "nope" }, "prompt_node_door");
      expect(g.commands.filter((c) => c.capability === "core:prompt_choice").length).toBe(promptCount + 1);
      expect(g.engine.db.getFact(g.engine.playerScope(caseId, "user-0"), "road")?.value).toBe("");
      expect(g.commands.some((c) => c.capability === "core:dialogue_open")).toBe(false);

      // Talking around the mandatory decision or forging a normal NPC choice cannot bypass it.
      await g.send(0, "dialogue.free_text", { text: "I pay" }, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "pay" }, "innkeeper");
      expect(g.engine.db.getFact(g.engine.playerScope(caseId, "user-0"), "road")?.value).toBe("");
      expect(g.commands.some((c) => c.capability === "core:dialogue_open")).toBe(false);

      await g.send(0, "dialogue.choice", { choiceId: "pay" }, "prompt_node_door");
      expect(g.engine.db.getFact(g.engine.playerScope(caseId, "user-0"), "road")?.value).toBe("pay");
      expect(g.engine.db.getPlayerNodeChoice(caseId, "user-0", "door")?.choiceId).toBe("pay");
      expect(g.engine.db.getPlayerProgress(caseId, "user-0")!.activeNodeIds).toContain("paid");
      expect(g.engine.db.getPlayerProgress(caseId, "user-0")!.completedNodeIds).toContain("door");
      expect(g.engine.db.getCase(caseId)?.closedAt).not.toBeNull();
      expect(g.commands.filter((c) => c.capability === "core:dialogue_close").length).toBeGreaterThan(0);
    } finally {
      g.engine.db.close();
    }
  });
});

describe("deterministic NPC action rules", () => {
  it("fires pack NPC actions from server-scoped state without a model call, once by default", async () => {
    const pack = makePack((p) => {
      p.manifest.progressionMode = "hybrid";
      p.bounds.statePolicy.declared = {
        bell_rung: { scope: "server", type: "boolean", default: false, immutable: false },
      };
      p.bounds.events = [
        {
          on: "player.enter_zone",
          match: { zoneId: "cellar" },
          set: { scope: "server", key: "bell_rung", value: true },
          once: true,
        },
      ];
      p.bounds.npcActions = [
        {
          id: "move_innkeeper",
          when: { fact: { scope: "server", key: "bell_rung", op: "eq", value: true } },
          actions: [
            {
              capability: "core:npc_assign_zone",
              params: { actorId: "innkeeper", zoneId: "harbor", movementMode: "anchored" },
              target: "none",
            },
          ],
          once: true,
        },
        {
          id: "greet_listener",
          when: { playerHasTag: "visited:cellar" },
          actions: [
            {
              capability: "core:objective_notify",
              params: { title: "Bell", description: "You heard the season bell." },
              target: "actor",
            },
          ],
          perPlayer: true,
          once: true,
        },
      ];
      p.leads = [
        {
          id: "watch",
          actorId: "innkeeper",
          nodeId: "start",
          title: "Watch",
          description: "Watch.",
        },
      ];
      p.plot.nodes = [
        {
          id: "start",
          act: 1,
          title: "Start",
          summary: "Start.",
          outcomes: [
            {
              id: "done",
              label: "Done",
              condition: { playerHasTag: "visited:cellar" },
              nextNodeIds: ["ending"],
              summaryTemplate: "Done.",
            },
          ],
        },
        { id: "ending", act: 1, title: "Ending", summary: "End.", isEnding: true },
      ];
    });
    expect(validateStoryPack(pack).errors).toEqual([]);
    const g = simWith(pack);
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:watch" }, "innkeeper");
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      const zoneActions = g.commands.filter((c) => c.capability === "core:npc_assign_zone");
      expect(zoneActions.length).toBe(1);
      expect(zoneActions[0]!.params).toMatchObject({ actorId: "innkeeper", zoneId: "harbor" });
      expect(
        g.commands.some(
          (c) =>
            c.capability === "core:objective_notify" &&
            c.params.playerId === "user-0" &&
            c.params.title === "Bell",
        ),
      ).toBe(true);
      expect(g.engine.auditLog.some((a) => a.summary.includes("NPC action rule move_innkeeper fired"))).toBe(true);

      await g.send(0, "player.enter_zone", { zoneId: "harbor" });
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      expect(g.commands.filter((c) => c.capability === "core:npc_assign_zone").length).toBe(1);
    } finally {
      g.engine.db.close();
    }
  });
});
