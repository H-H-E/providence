import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { additivePackPath, hello, names } from "./demo.js";
import { loadStoryPack, type StoryPack } from "./schema/story-pack.js";
import type { CommandMessage } from "./schema/protocol.js";
import { StoryEngine } from "./engine/story-engine.js";
import { LlmClient } from "./llm/provider.js";
import { loadLlmConfig } from "./llm/config.js";
import { buildMicroBaseMessages, buildMicroRefineMessages, type MicroPromptContext } from "./llm/prompts.js";
import { GseDatabase } from "./memory/database.js";
import { validateStoryPack } from "./validator/validate-pack.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LIVE_ENV: NodeJS.ProcessEnv = {
  GSE_MICRO_PROVIDER: "openai",
  GSE_MICRO_API_KEY: "test",
  GSE_MICRO_MODEL: "test-model",
  GSE_MACRO_PROVIDER: "mock",
  GSE_DIALOGUE_CACHE: "0",
};

const npcOutput = {
  spokenText: "Good day to you.",
  tone: "calm",
  choices: [{ id: "ask_clue", label: "Any leads?" }],
  stateDeltas: [],
  proposedCommands: [],
  memoryNote: "Greeted traveller.",
  relationshipDelta: 0,
  endConversation: false,
};

function openAiBody(): unknown {
  return {
    choices: [{ message: { content: JSON.stringify(npcOutput) } }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  };
}

function basePack(): StoryPack {
  return structuredClone(loadStoryPack(additivePackPath));
}

function packWithModes(modes: Record<string, "exclusive" | "parallel">): StoryPack {
  const pack = basePack();
  for (const member of pack.cast) {
    const mode = modes[member.id];
    if (mode) member.conversationMode = mode;
  }
  return pack;
}

function packWithEngageAction(mode: "exclusive" | "parallel"): StoryPack {
  const pack = packWithModes({ innkeeper: mode });
  const node = pack.plot.nodes.find((n) => n.id === "cellar")!;
  const outcome = node.outcomes.find((o) => o.id === "cellar_coop")!;
  outcome.actions.push({
    capability: "core:npc_engage",
    params: { actorId: "innkeeper" },
    target: "all_players",
  });
  return pack;
}

function engineSim(opts: { pack: StoryPack; env?: NodeJS.ProcessEnv }) {
  const db = new GseDatabase(":memory:");
  const llm = new LlmClient(loadLlmConfig(opts.env ?? {}), db);
  const engine = new StoryEngine(opts.pack, db, llm, "test");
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
  return { engine, db, llm, commands, send, connect: () => engine.handleMessage(hello()) };
}

function lastCommand(
  commands: CommandMessage[],
  capability: string,
  playerId?: string,
): CommandMessage | undefined {
  return commands
    .filter((cmd) => cmd.capability === capability && (playerId === undefined || cmd.params.playerId === playerId))
    .at(-1);
}

function dialogueFor(commands: CommandMessage[], playerId: string): CommandMessage[] {
  return commands.filter(
    (cmd) =>
      (cmd.capability === "core:dialogue_open" || cmd.capability === "core:dialogue_update") &&
      cmd.params.playerId === playerId,
  );
}

describe("NPC conversation instances (multi-player scenes)", () => {
  it("keeps exclusive NPCs single-conversation: a second player gets the busy line", async () => {
    const g = engineSim({ pack: basePack() });
    try {
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      const open0 = lastCommand(g.commands, "core:dialogue_open", "user-0");
      expect(open0?.params.tone).not.toBe("busy");

      await g.send(1, "npc.interact", {}, "innkeeper");
      const open1 = lastCommand(g.commands, "core:dialogue_open", "user-1");
      expect(open1?.params.tone).toBe("busy");
      expect(String(open1?.params.text)).toContain("speaking with");
    } finally {
      g.db.close();
    }
  });

  it("runs a parallel NPC instance per player: both get their own dialogue and turns", async () => {
    const pack = packWithModes({ innkeeper: "parallel" });
    pack.bounds.dialogue = {
      avoidPhrases: [],
      maxSentences: 3,
      maxTurnsPerConversation: 3,
      maxFreeTextLength: 240,
    };
    const g = engineSim({ pack });
    try {
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      await g.send(1, "npc.interact", {}, "innkeeper");
      for (const playerId of ["user-0", "user-1"]) {
        const last = dialogueFor(g.commands, playerId).at(-1);
        expect(last?.capability, playerId).toBe("core:dialogue_open");
        expect(last?.params.tone, playerId).not.toBe("busy");
      }

      // Player 0 burns through their instance's three turns and closes.
      await g.send(0, "dialogue.free_text", { text: "Tell me about the cellar." }, "innkeeper");
      await g.send(0, "dialogue.free_text", { text: "What about the mill?" }, "innkeeper");
      const close0 = lastCommand(g.commands, "core:dialogue_close", "user-0");
      expect(close0?.params.reason).toBe("conversation_limit");

      // Player 1's independent instance is still on turn 2 and stays open.
      await g.send(1, "dialogue.free_text", { text: "Who is working tonight?" }, "innkeeper");
      expect(g.commands.filter((c) => c.capability === "core:dialogue_close" && c.params.playerId === "user-1")).toEqual([]);
      const last1 = dialogueFor(g.commands, "user-1").at(-1);
      expect(last1?.capability).toBe("core:dialogue_update");
      expect(last1?.params.tone).not.toBe("busy");
    } finally {
      g.db.close();
    }
  });

  it("closing one parallel player's dialogue leaves the other player's instance intact", async () => {
    const g = engineSim({ pack: packWithModes({ innkeeper: "parallel" }) });
    try {
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      await g.send(1, "npc.interact", {}, "innkeeper");
      await g.send(0, "dialogue.close", {}, "innkeeper");

      // Player 0 can reopen without the busy line; player 1 can keep talking.
      await g.send(0, "npc.interact", {}, "innkeeper");
      const open0 = lastCommand(g.commands, "core:dialogue_open", "user-0");
      expect(open0?.params.tone).not.toBe("busy");
      await g.send(1, "dialogue.free_text", { text: "Still here." }, "innkeeper");
      const last1 = dialogueFor(g.commands, "user-1").at(-1);
      expect(last1?.capability).toBe("core:dialogue_update");
    } finally {
      g.db.close();
    }
  });

  it("runs parallel NPC turns concurrently while an exclusive NPC queues", async () => {
    let releaseFirst!: () => void;
    let markFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirst = resolve;
    });
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const index = calls++;
        if (index === 0) {
          markFirst();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return new Response(JSON.stringify(openAiBody()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const parallel = engineSim({ pack: packWithModes({ innkeeper: "parallel" }), env: LIVE_ENV });
    try {
      await parallel.connect();
      const first = parallel.send(0, "npc.interact", {}, "innkeeper");
      await firstStarted;
      await parallel.send(1, "npc.interact", {}, "innkeeper");
      const open1 = lastCommand(parallel.commands, "core:dialogue_open", "user-1");
      expect(open1?.params.tone).not.toBe("busy");
      expect(open1?.params.text).toBe("Good day to you.");
      expect(calls).toBe(2);
      releaseFirst();
      await first;
      expect(lastCommand(parallel.commands, "core:dialogue_open", "user-0")?.params.text).toBe("Good day to you.");
    } finally {
      parallel.db.close();
    }
  });
});

describe("NPC-initiated engagement (core:npc_engage)", () => {
  it("opens an NPC-first dialogue for every targeted player on a parallel NPC", async () => {
    const g = engineSim({ pack: packWithEngageAction("parallel") });
    try {
      await g.connect();
      g.commands.length = 0;
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(1, "player.enter_zone", { zoneId: "cellar" });
      await g.engine.flushEngagements();

      for (const playerId of ["user-0", "user-1"]) {
        const open = lastCommand(g.commands, "core:dialogue_open", playerId);
        expect(open, playerId).toBeDefined();
        expect(open?.params.actorId).toBe("innkeeper");
        expect(open?.params.tone).not.toBe("busy");
      }
      // The engagement command is handled inside the GSE, never sent to the adapter.
      expect(g.commands.some((c) => c.capability === "core:npc_engage")).toBe(false);
    } finally {
      g.db.close();
    }
  });

  it("skips a busy exclusive NPC when a multi-player scene tries to engage everyone", async () => {
    const g = engineSim({ pack: packWithEngageAction("exclusive") });
    try {
      await g.connect();
      g.commands.length = 0;
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(1, "player.enter_zone", { zoneId: "cellar" });
      await g.engine.flushEngagements();

      const opens = g.commands.filter((c) => c.capability === "core:dialogue_open");
      expect(opens).toHaveLength(1);
      expect(opens[0]?.params.tone).not.toBe("busy");
      const skipped = g.engine.auditLog.filter((entry) => entry.summary.includes("NPC engagement skipped"));
      expect(skipped).toHaveLength(1);
      expect(skipped[0]?.summary).toContain("conversation instance is busy");
    } finally {
      g.db.close();
    }
  });

  it("tells the micro responder to open the conversation itself", () => {
    const pack = basePack();
    const cast = pack.cast[0]!;
    const ctx: MicroPromptContext = {
      pack,
      npcSpec: cast,
      npcState: {
        npcId: cast.id,
        zoneId: cast.homeZoneId,
        movementMode: cast.movementMode,
        agenda: cast.agenda,
        mood: "calm",
        beliefs: [...cast.initialKnowledge],
        relationships: {},
        updatedAt: 0,
      },
      player: {
        playerId: "p1",
        name: "Traveller",
        zoneId: cast.homeZoneId,
        party: [],
        pokedexSeen: 0,
        pokedexCaught: 0,
        tags: [],
        clues: [],
        badges: [],
        advancements: [],
        craftHistory: [],
        stats: {},
        updatedAt: 0,
      },
      activeNodes: [pack.plot.nodes[0]!],
      inputKind: "engage",
      playerInput: "engage",
      npcMemory: [],
      chronicle: [],
      worldFacts: [],
      capabilities: [],
      relationship: 0,
      partyStatus: "unknown",
    };
    const base = buildMicroBaseMessages(ctx);
    expect(base.user).toContain("starting this conversation yourself");
    const refine = buildMicroRefineMessages(ctx, npcOutput);
    expect(refine.user).toContain("opening the conversation");
  });
});

describe("core:npc_engage validation", () => {
  it("accepts an engage action that names a cast actor and a player target", () => {
    const pack = basePack();
    pack.plot.nodes[0]!.entryActions.push({
      capability: "core:npc_engage",
      params: { actorId: "innkeeper" },
      target: "all_players",
    });
    const report = validateStoryPack(pack);
    expect(report.errors.filter((e) => e.code.startsWith("UNKNOWN_ENGAGE") || e.code === "ENGAGE_TARGET_MISSING")).toEqual([]);
    expect(report.valid).toBe(true);
  });

  it("rejects unknown actors and target: none", () => {
    const pack = basePack();
    pack.plot.nodes[0]!.entryActions.push({
      capability: "core:npc_engage",
      params: { actorId: "nobody" },
      target: "none",
    });
    const report = validateStoryPack(pack);
    expect(report.valid).toBe(false);
    expect(report.errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(["UNKNOWN_ENGAGE_ACTOR", "ENGAGE_TARGET_MISSING"]),
    );
  });
});
