import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { additivePackPath, hello, names } from "./demo.js";
import { loadStoryPack, type StoryPack } from "./schema/story-pack.js";
import { GseDatabase } from "./memory/database.js";
import { StoryEngine } from "./engine/story-engine.js";
import { LlmClient } from "./llm/provider.js";
import { loadLlmConfig } from "./llm/config.js";
import { validateStoryPack } from "./validator/validate-pack.js";
import {
  CapabilityDescriptorSchema,
  type CapabilityDescriptor,
  type CommandMessage,
  type HelloMessage,
} from "./schema/protocol.js";
import type { NpcResponderOutput } from "./schema/agent-io.js";
import {
  INBOUND_DIALOGUE_LIMITS,
  MACRO_TRIGGER_QUOTAS,
  type DirectorReviewBrief,
  type DirectorReviewDecision,
} from "./llm/director-review-contract.js";
import { getCapabilityPolicy } from "./engine/capability-policy.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function makePack(configure?: (pack: StoryPack) => void): StoryPack {
  const pack = structuredClone(loadStoryPack(additivePackPath));
  configure?.(pack);
  return pack;
}

function draft(overrides: Partial<NpcResponderOutput> = {}): NpcResponderOutput {
  return {
    spokenText: "Aye.",
    tone: "calm",
    choices: [],
    stateDeltas: [],
    proposedCommands: [],
    memoryNote: "Spoke briefly.",
    relationshipDelta: 0,
    endConversation: false,
    ...overrides,
  };
}

function macroOutput() {
  return {
    reasoning: "stub",
    sceneDirectives: [],
    npcUpdates: [],
    proposedCommands: [],
    stateDeltas: [],
    plotOutcomes: [],
  };
}

function descriptorFor(id: string): CapabilityDescriptor {
  const policy = getCapabilityPolicy(id);
  return CapabilityDescriptorSchema.parse({
    id,
    description: policy?.summary ?? id,
    parameters: {},
    whenToUse: policy?.summary ?? `Use ${id}`,
  });
}

function helloWithCapabilities(extraIds: string[], includeUnknown = false): HelloMessage {
  const base = hello();
  const extra = extraIds.map(descriptorFor);
  if (includeUnknown) {
    extra.push(
      CapabilityDescriptorSchema.parse({
        id: "test:made_up",
        description: "Not part of the policy catalogue.",
        parameters: {},
        whenToUse: "UNKNOWN_ID_SENTENCE",
      }),
    );
  }
  return { ...base, capabilities: [...base.capabilities, ...extra] };
}

function setup(
  pack: StoryPack,
  options: { helloMessage?: HelloMessage } = {},
) {
  const db = new GseDatabase(":memory:");
  const llm = new LlmClient(loadLlmConfig({}), db);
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
      playerId: `user-${i}`,
      playerName: names[i] ?? `Player ${i}`,
      nearbyPlayerIds: [],
      actorId,
      payload,
    });
  const connect = () => engine.handleMessage(options.helloMessage ?? hello());
  return { engine, db, llm, commands, send, connect };
}

describe("micro proposal authorization pipeline", () => {
  it("rejects non-emitter capabilities locally without a director review call", async () => {
    const g = setup(makePack());
    try {
      const runSpy = vi.spyOn(g.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft({
          proposedCommands: [
            { capability: "shop:sync_catalog", params: {} },
            { capability: "econ:charge_currency", params: { amount: 10 } },
            { capability: "shop:set_discount", params: { shopId: "wayhouse_store", multiplier: 0.9 } },
          ],
        }),
      });
      const reviewSpy = vi.spyOn(g.llm, "reviewActions");
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(reviewSpy).not.toHaveBeenCalled();
      expect(
        g.commands.filter((cmd) => ["econ:charge_currency", "shop:set_discount"].includes(cmd.capability)),
      ).toEqual([]);
      expect(
        g.commands.some(
          (cmd) => cmd.capability === "shop:sync_catalog" && Object.keys(cmd.params).length === 0,
        ),
      ).toBe(false);
      expect(
        g.engine.auditLog.some((entry) => entry.source === "micro" && (entry.rejected?.length ?? 0) >= 3),
      ).toBe(true);
    } finally {
      g.db.close();
    }
  });

  it("rejects invalid policy parameters and oversized review batches locally", async () => {
    const packWithCobblemon = makePack((pack) => {
      pack.bounds.capabilities.allowlist = ["*"];
    });
    const helloMessage = helloWithCapabilities(["cobblemon:spawn_pokemon"]);
    const g = setup(packWithCobblemon, { helloMessage });
    try {
      const runSpy = vi.spyOn(g.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft({
          proposedCommands: [
            { capability: "cobblemon:spawn_pokemon", params: { species: "pikachu", level: 101 } },
            { capability: "cobblemon:spawn_pokemon", params: { species: "pikachu", extra: "nope" } },
            { capability: "cobblemon:spawn_pokemon", params: { species: { nested: true } } },
          ],
        }),
      });
      const reviewSpy = vi.spyOn(g.llm, "reviewActions");
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(reviewSpy).not.toHaveBeenCalled();
      expect(g.commands.filter((cmd) => cmd.capability === "cobblemon:spawn_pokemon")).toEqual([]);
    } finally {
      g.db.close();
    }

    const g2 = setup(makePack());
    try {
      const deltas = Array.from({ length: 5 }, (_, i) => ({
        scope: "world" as const,
        key: `emergent.batch_${i}`,
        op: "set" as const,
        value: true,
      }));
      vi.spyOn(g2.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft({ stateDeltas: deltas }),
      });
      const reviewSpy = vi.spyOn(g2.llm, "reviewActions");
      await g2.connect();
      await g2.send(0, "npc.interact", {}, "innkeeper");
      expect(reviewSpy).not.toHaveBeenCalled();
      expect(g2.db.getFact("world", "emergent.batch_0")).toBeNull();
      expect(
        g2.engine.auditLog.some((entry) =>
          entry.rejected?.some((rejected) =>
            rejected.reason.includes("Too many proposals for director review"),
          ) ?? false,
        ),
      ).toBe(true);
    } finally {
      g2.db.close();
    }
  });

  it("skips director review for conversation commands while hydrating server-owned fields", async () => {
    const g = setup(makePack());
    try {
      vi.spyOn(g.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft({
          proposedCommands: [
            {
              capability: "shop:open_shop",
              params: {
                playerId: "x".repeat(400),
                actorId: "someone_else",
                shopId: "evil_shop",
                shopkeeperName: "Fake Name",
              },
            },
          ],
        }),
      });
      const reviewSpy = vi.spyOn(g.llm, "reviewActions");
      await g.connect();
      await g.send(0, "dialogue.free_text", { text: "I'd like to shop." }, "innkeeper");
      expect(reviewSpy).not.toHaveBeenCalled();
      const opened = g.commands.filter((cmd) => cmd.capability === "shop:open_shop");
      expect(opened).toHaveLength(1);
      expect(opened[0]?.params).toEqual({
        playerId: "user-0",
        shopId: "wayhouse_store",
        actorId: "innkeeper",
        shopkeeperName: "Mara",
      });
    } finally {
      g.db.close();
    }
  });

  it("reviews state commands and deltas once with a bounded brief and overwrites server-owned params", async () => {
    const pack = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
    });
    const helloMessage = helloWithCapabilities(["cobblemon:heal_party"]);
    const g = setup(pack, { helloMessage });
    try {
      vi.spyOn(g.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft({
          proposedCommands: [
            { capability: "cobblemon:heal_party", params: { playerId: "foreign-player" } },
          ],
          stateDeltas: [
            { scope: "world", key: "cellar_state", op: "set", value: "patched" },
          ],
        }),
      });
      const decision: DirectorReviewDecision = { approvedIndices: [0, 1], rejected: [] };
      const reviewSpy = vi
        .spyOn(g.llm, "reviewActions")
        .mockResolvedValue(decision);
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      expect(reviewSpy).toHaveBeenCalledTimes(1);
      const brief = reviewSpy.mock.calls[0]![0] as DirectorReviewBrief;
      expect(brief.npc).toMatchObject({ id: "innkeeper", name: "Mara", role: "Innkeeper" });
      expect(brief.canon.facts.length).toBeGreaterThan(0);
      expect(brief.canon.facts[0]).toMatch(/^[a-z0-9_-]+: /);
      expect(brief.items).toEqual([
        { index: 0, kind: "command", capability: "cobblemon:heal_party", params: {} },
        {
          index: 1,
          kind: "delta",
          scope: "world",
          key: "cellar_state",
          op: "set",
          value: "patched",
        },
      ]);
      expect(reviewSpy.mock.calls[0]![1]).toMatchObject({ playerId: "user-0" });

      const healed = g.commands.filter((cmd) => cmd.capability === "cobblemon:heal_party");
      expect(healed).toHaveLength(1);
      expect(healed[0]?.params).toEqual({ playerId: "user-0" });
      expect(g.db.getFact("world", "cellar_state")?.value).toBe("patched");
      expect(JSON.stringify(brief)).not.toContain("foreign-player");
    } finally {
      g.db.close();
    }
  });

  it("rejects invalid and director-rejected deltas without applying them", async () => {
    const g = setup(makePack());
    try {
      vi.spyOn(g.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft({
          stateDeltas: [
            { scope: "world", key: "cellar_state", op: "set", value: "patched" },
            { scope: "world", key: "emergent.flag", op: "set", value: true },
            { scope: "world", key: "canon.flood", op: "set", value: "lie" },
            { scope: "world", key: "emergent.BadKey", op: "set", value: true },
          ],
        }),
      });
      vi.spyOn(g.llm, "reviewActions").mockResolvedValue({
        approvedIndices: [0],
        rejected: [{ index: 1, reason: "Not now" }],
      });
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      expect(g.db.getFact("world", "cellar_state")?.value).toBe("patched");
      expect(g.db.getFact("world", "emergent.flag")).toBeNull();
      expect(g.db.getFact("world", "canon.flood")?.value).not.toBe("lie");
      expect(
        g.engine.auditLog.some((entry) =>
          entry.rejected?.some((r) => r.kind === "delta") ?? false,
        ),
      ).toBe(true);
    } finally {
      g.db.close();
    }
  });
});

describe("policy-driven prompt offers", () => {
  it("offers policy rows allowed by the cast and never offers unknown ids", async () => {
    const pack = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      p.cast[0]!.capabilities = ["shop:open_shop", "cobblemon:heal_party", "kjs:set_stage"];
    });
    const helloMessage = helloWithCapabilities(
      [
        "cobblemon:heal_party",
        "cobblemon:spawn_pokemon",
        "irons:teach_spell",
        "ars:unlock_glyph",
        "kjs:set_stage",
      ],
      true,
    );
    const g = setup(pack, { helloMessage });
    try {
      const runSpy = vi.spyOn(g.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft(),
      });
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      const ctx = runSpy.mock.calls[0]![0];
      const ids = ctx.capabilities.map((cap) => cap.id);
      expect(ids).toEqual(
        expect.arrayContaining(["shop:open_shop", "cobblemon:heal_party", "kjs:set_stage"]),
      );
      expect(ids).not.toContain("cobblemon:spawn_pokemon");
      expect(ids).not.toContain("irons:teach_spell");
      expect(ids).not.toContain("ars:unlock_glyph");
      expect(ids).not.toContain("shop:sync_catalog");
      expect(ids).not.toContain("test:made_up");
    } finally {
      g.db.close();
    }
  });

  it("allows the four previously blocked micro state capabilities with cast allowlist and approval", async () => {
    const four = [
      "cobblemon:spawn_pokemon",
      "irons:teach_spell",
      "ars:unlock_glyph",
      "kjs:set_stage",
    ];
    const pack = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      p.cast[0]!.capabilities = [...four];
    });
    const helloMessage = helloWithCapabilities(four);
    const g = setup(pack, { helloMessage });
    try {
      const runSpy = vi.spyOn(g.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft({
          proposedCommands: [
            { capability: "kjs:set_stage", params: { stage: "harbor_lit", enabled: true } },
          ],
        }),
      });
      const reviewSpy = vi.spyOn(g.llm, "reviewActions").mockResolvedValue({
        approvedIndices: [0],
        rejected: [],
      });
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      const offered = runSpy.mock.calls[0]![0].capabilities.map((cap) => cap.id);
      for (const id of four) expect(offered).toContain(id);
      expect(reviewSpy).toHaveBeenCalledTimes(1);
      const staged = g.commands.filter((cmd) => cmd.capability === "kjs:set_stage");
      expect(staged).toHaveLength(1);
      expect(staged[0]?.params).toEqual({
        stage: "harbor_lit",
        enabled: true,
        playerId: "user-0",
      });
    } finally {
      g.db.close();
    }
  });
});

describe("validator capability diagnostics", () => {
  const codes = (pack: StoryPack, severity: "errors" | "warnings"): Set<string> =>
    new Set(validateStoryPack(pack)[severity].map((issue) => issue.code));

  it("reports unknown, emitter-disallowed and setup-missing cast capabilities", () => {
    const unknown = makePack((p) => {
      p.cast[0]!.capabilities = ["nope:made_up"];
    });
    expect(codes(unknown, "errors").has("UNKNOWN_CAPABILITY")).toBe(true);

    const emitterDisallowed = makePack((p) => {
      p.cast[0]!.capabilities = ["shop:sync_catalog"];
    });
    expect(codes(emitterDisallowed, "errors").has("CAPABILITY_EMITTER_DISALLOWED")).toBe(true);

    const packDenied = makePack((p) => {
      p.bounds.capabilities.denylist = ["shop:open_shop"];
      p.cast[0]!.capabilities = ["shop:open_shop"];
    });
    expect(codes(packDenied, "errors").has("CAPABILITY_EMITTER_DISALLOWED")).toBe(true);

    const setupShop = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      const miller = p.cast.find((c) => c.id === "miller")!;
      miller.capabilities = ["shop:open_shop"];
    });
    expect(codes(setupShop, "errors").has("CAPABILITY_SETUP_MISSING")).toBe(true);

    const setupTrainer = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      p.cast[0]!.capabilities = ["cobblemon:start_trainer_battle"];
    });
    expect(codes(setupTrainer, "errors").has("CAPABILITY_SETUP_MISSING")).toBe(true);
  });

  it("warns on omitted allowlists and unassigned shop capabilities", () => {
    const base = makePack();
    expect(codes(base, "warnings").has("CAPABILITY_ALLOWLIST_OMITTED")).toBe(true);

    const unassigned = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      p.cast[0]!.capabilities = ["cobblemon:heal_party"];
    });
    const report = validateStoryPack(unassigned);
    expect(report.errors).toEqual([]);
    const warning = report.warnings.find((issue) => issue.code === "CAPABILITY_NOT_ASSIGNED_TO_CAST");
    expect(warning?.message).toContain("shop:open_shop");
  });

  it("validates static action policy ids and pack emitter authority", () => {
    const unknown = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      p.plot.nodes[0]!.entryActions.push({
        capability: "test:missing_action",
        params: {},
        target: "none",
      });
    });
    expect(codes(unknown, "errors").has("UNKNOWN_CAPABILITY")).toBe(true);

    const emitter = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      p.plot.nodes[0]!.outcomes[0]!.actions.push({
        capability: "cobblemon:apply_spawn_rules",
        params: {},
        target: "none",
      });
    });
    const report = validateStoryPack(emitter);
    expect(report.errors.some((issue) => issue.code === "CAPABILITY_EMITTER_DISALLOWED")).toBe(true);
  });
});

describe("inbound dialogue rate limits", () => {
  it("drops inbound dialogue past the per-player per-minute cap without a model call", async () => {
    const g = setup(makePack());
    try {
      const runSpy = vi.spyOn(g.llm, "runMicro").mockResolvedValue({
        source: "mock",
        output: draft(),
      });
      await g.connect();
      const choice = { choiceId: "ask_clue", label: "Any leads?" };
      for (let i = 0; i < INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute; i++) {
        await g.send(0, "dialogue.choice", choice, "innkeeper");
      }
      expect(runSpy).toHaveBeenCalledTimes(INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute);

      await g.send(0, "dialogue.free_text", { text: "Tell me more." }, "innkeeper");
      expect(runSpy).toHaveBeenCalledTimes(INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute);
      expect(
        g.engine.auditLog.some(
          (entry) =>
            entry.source === "guard" &&
            entry.summary.includes("inbound dialogue rate cap") &&
            entry.summary.includes(names[0]),
        ),
      ).toBe(true);

      // The cap is per player; another player still gets a model turn.
      await g.send(0, "dialogue.close", {}, "innkeeper");
      await g.send(1, "dialogue.choice", choice, "innkeeper");
      expect(runSpy).toHaveBeenCalledTimes(INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute + 1);
    } finally {
      g.db.close();
    }
  });
});

describe("macro trigger quotas", () => {
  it("enforces same-trigger cooldown per case and an engine-scoped world rate cap", async () => {
    const g = setup(makePack());
    try {
      const runSpy = vi
        .spyOn(g.llm, "runMacro")
        .mockResolvedValue({ source: "mock", output: macroOutput() });
      await g.connect();
      await g.engine.runMacroNow("cooldown_trigger");
      await g.engine.runMacroNow("cooldown_trigger");
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(
        g.engine.auditLog.some(
          (entry) =>
            entry.source === "guard" &&
            entry.summary.includes("cooldown") &&
            entry.summary.includes("cooldown_trigger"),
        ),
      ).toBe(true);
    } finally {
      g.db.close();
    }

    // A fresh engine has its own quota state for the same trigger string.
    const g2 = setup(makePack());
    try {
      const runSpy = vi
        .spyOn(g2.llm, "runMacro")
        .mockResolvedValue({ source: "mock", output: macroOutput() });
      await g2.connect();
      await g2.engine.runMacroNow("cooldown_trigger");
      expect(runSpy).toHaveBeenCalledTimes(1);
    } finally {
      g2.db.close();
    }
  });

  it("caps macro provider calls at the world-per-minute quota and resets in-flight on failure", async () => {
    const g = setup(makePack());
    try {
      const runSpy = vi
        .spyOn(g.llm, "runMacro")
        .mockResolvedValue({ source: "mock", output: macroOutput() });
      await g.connect();
      for (let i = 0; i < MACRO_TRIGGER_QUOTAS.worldPerMinute; i++) {
        await g.engine.runMacroNow(`trigger_${i}`);
      }
      expect(runSpy).toHaveBeenCalledTimes(MACRO_TRIGGER_QUOTAS.worldPerMinute);

      await g.engine.runMacroNow("trigger_over_cap");
      expect(runSpy).toHaveBeenCalledTimes(MACRO_TRIGGER_QUOTAS.worldPerMinute);
      expect(
        g.engine.auditLog.some(
          (entry) => entry.source === "guard" && entry.summary.includes("macro world rate cap"),
        ),
      ).toBe(true);
    } finally {
      g.db.close();
    }

    const g2 = setup(makePack());
    try {
      const runSpy = vi
        .spyOn(g2.llm, "runMacro")
        .mockRejectedValueOnce(new Error("trigger failed"))
        .mockResolvedValue({ source: "mock", output: macroOutput() });
      await g2.connect();
      await expect(g2.engine.runMacroNow("failing_trigger")).rejects.toThrow("trigger failed");
      await g2.engine.runMacroNow("recovery_trigger");
      expect(runSpy).toHaveBeenCalledTimes(2);
    } finally {
      g2.db.close();
    }
  });
});

describe("pack static action policy enforcement", () => {
  it("skips unknown and non-pack capabilities and enforces budgets through BoundsGuard", async () => {
    const unknown = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      p.plot.nodes.find((n) => n.id === "cellar")!.outcomes
        .find((o) => o.id === "cellar_solo")!.actions.push({
          capability: "test:unknown_action",
          target: "none",
          params: {},
        });
    });
    const g = setup(unknown);
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      g.commands.length = 0;
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      expect(g.commands.some((cmd) => cmd.capability === "test:unknown_action")).toBe(false);
      expect(
        g.engine.auditLog.some((entry) => entry.summary.includes("unknown capability")),
      ).toBe(true);
    } finally {
      g.db.close();
    }

    const wrongEmitter = makePack((p) => {
      p.bounds.capabilities.allowlist = ["*"];
      p.plot.nodes.find((n) => n.id === "cellar")!.outcomes
        .find((o) => o.id === "cellar_solo")!.actions.push({
          capability: "cobblemon:apply_spawn_rules",
          target: "none",
          params: {},
        });
    });
    const g2 = setup(wrongEmitter);
    try {
      await g2.connect();
      await g2.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      g2.commands.length = 0;
      await g2.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g2.send(0, "player.enter_zone", { zoneId: "millpond" });
      expect(g2.commands.some((cmd) => cmd.capability === "cobblemon:apply_spawn_rules")).toBe(false);
      expect(
        g2.engine.auditLog.some((entry) => entry.summary.includes("not allowed for the pack emitter")),
      ).toBe(true);
    } finally {
      g2.db.close();
    }

    const budgeted = makePack((p) => {
      const actions = p.plot.nodes.find((n) => n.id === "cellar")!.outcomes
        .find((o) => o.id === "cellar_solo")!.actions;
      for (let i = 0; i < 7; i++) {
        actions.push({
          capability: "core:item_grant",
          target: "none",
          params: { itemId: "minecraft:torch", count: 1 },
        });
      }
    });
    const g3 = setup(budgeted);
    try {
      await g3.connect();
      await g3.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      g3.commands.length = 0;
      await g3.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g3.send(0, "player.enter_zone", { zoneId: "millpond" });
      const grants = g3.commands.filter((cmd) => cmd.capability === "core:item_grant");
      expect(grants).toHaveLength(6);
      expect(
        g3.engine.auditLog.some(
          (entry) => entry.source === "guard" && entry.summary.includes("Beat grant budget (6) reached"),
        ),
      ).toBe(true);
    } finally {
      g3.db.close();
    }
  });
});

describe("runtime adaptCampaign boundary", () => {
  it("does not reference adaptCampaign from runtime event handlers", async () => {
    const source = readFileSync(new URL("./engine/story-engine.ts", import.meta.url), "utf8");
    expect(source).not.toContain("adaptCampaign");

    const g = setup(makePack());
    try {
      const spy = vi.spyOn(g.llm, "adaptCampaign");
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.engine.advanceClock(30);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      g.db.close();
    }
  });
});
