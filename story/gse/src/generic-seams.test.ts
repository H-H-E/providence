import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { additivePackPath, additiveSimulation } from "./demo.js";
import { loadLlmConfig } from "./llm/config.js";
import { LlmClient } from "./llm/provider.js";
import { buildMacroMessages, buildMicroBaseMessages } from "./llm/prompts.js";
import { GseDatabase } from "./memory/database.js";
import { StoryEngine } from "./engine/story-engine.js";
import { CapabilityDescriptorSchema, CORE_CAPABILITIES, type CommandMessage, type HelloMessage } from "./schema/protocol.js";
import { loadStoryPack, type StoryPack } from "./schema/story-pack.js";
import { validateStoryPack } from "./validator/validate-pack.js";

function microContext(
  pack: StoryPack,
  npcSpec: StoryPack["cast"][number],
  npcState: NonNullable<ReturnType<GseDatabase["getNpc"]>>,
  player: NonNullable<ReturnType<GseDatabase["getPlayer"]>>,
  capabilities: Array<{
    id: string;
    description: string;
    parameters: Record<string, unknown>;
    whenToUse?: string;
    requires?: string[];
  }>,
  partyStatus: "empty" | "nonempty" | "unknown" = "unknown",
) {
  return {
    pack,
    npcSpec,
    npcState,
    player,
    activeNodes: [pack.plot.nodes[0]!],
    inputKind: "interact" as const,
    playerInput: "",
    npcMemory: [],
    chronicle: [],
    worldFacts: [],
    capabilities,
    relationship: 0,
    partyStatus,
  };
}

describe("Phase 5 generic seams", () => {
  it("uses descriptor whenToUse text and gates micro capabilities on requires", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      const pack = loadStoryPack(additivePackPath);
      const npcSpec = pack.cast.find((c) => c.id === "innkeeper")!;
      const npcState = g.engine.db.getNpc("innkeeper")!;
      const player = g.engine.db.getPlayer("user-0")!;
      const capabilities = [
        {
          id: "shop:open_shop",
          description: "Open shop",
          parameters: {},
          whenToUse: "SHOP_TRIGGER_SENTENCE",
          requires: ["npc:shop"],
        },
        {
          id: "cobblemon:start_trainer_battle",
          description: "Battle",
          parameters: {},
          whenToUse: "TRAINER_TRIGGER_SENTENCE",
          requires: ["npc:trainerProfile"],
        },
        {
          id: "cobblemon:heal_party",
          description: "Heal",
          parameters: {},
          whenToUse: "PARTY_TRIGGER_SENTENCE",
          requires: ["party:nonempty"],
        },
        {
          id: "ars:unlock_glyph",
          description: "Mystery",
          parameters: {},
          whenToUse: "UNKNOWN_REQ_SENTENCE",
          requires: ["future:token"],
        },
        { id: "irons:teach_spell", description: "Unannotated", parameters: {} },
      ];

      const micro = buildMicroBaseMessages(
        microContext(pack, npcSpec, npcState, player, capabilities),
      );
      expect(micro.user).toContain("SHOP_TRIGGER_SENTENCE");
      expect(micro.user).not.toContain("TRAINER_TRIGGER_SENTENCE");
      expect(micro.user).toContain("PARTY_TRIGGER_SENTENCE");
      expect(micro.user).not.toContain("UNKNOWN_REQ_SENTENCE");
      expect(micro.user).not.toContain("irons:teach_spell");

      const emptyParty = buildMicroBaseMessages(
        microContext(pack, npcSpec, npcState, player, capabilities, "empty"),
      );
      expect(emptyParty.user).not.toContain("PARTY_TRIGGER_SENTENCE");

      const macro = buildMacroMessages({
        pack,
        act: 1,
        trigger: "node_entered:cellar",
        activeNodes: [pack.plot.nodes[0]!],
        completedNodeIds: [],
        worldFacts: [],
        npcs: [npcState],
        players: [player],
        chronicle: [],
        capabilities: [
          { id: "core:world_announce", description: "Announce something.", parameters: {} },
        ],
      });
      const macroPayload = JSON.parse(macro.user) as { allowedCapabilities: string[] };
      expect(macroPayload.allowedCapabilities).toContain(
        "- core:world_announce — Announce something.",
      );

      const parsed = CapabilityDescriptorSchema.parse({
        id: "cobblemon:heal_party",
        description: "Bogus requirement token",
        whenToUse: "Do the thing.",
        requires: ["npc:shop", "future:token"],
      });
      expect(parsed.requires).toEqual(["npc:shop"]);
    } finally {
      g.engine.db.close();
    }
  });

  it("round-trips generic player stats and renders the Talking to profile conditionally", async () => {
    const g = additiveSimulation();
    try {
      await g.connect();
      expect(g.engine.db.getPlayer("user-0")!.stats).toEqual({});

      await g.send(0, "core:player_stat", { key: "Goblin Kills!", delta: 2 });
      await g.send(0, "core:player_stat", { key: "goblin_kills", delta: 3 });
      await g.send(0, "core:player_stat", { key: "goblin_kills", value: 7 });
      await g.send(0, "core:player_stat", { key: "  " , value: 10 });

      const player = g.engine.db.getPlayer("user-0")!;
      expect(player.stats).toEqual({ goblin_kills: 7 });
      expect(g.engine.db.listPlayers().find((p) => p.playerId === "user-0")!.stats).toEqual({
        goblin_kills: 7,
      });

      const pack = loadStoryPack(additivePackPath);
      const npcSpec = pack.cast.find((c) => c.id === "innkeeper")!;
      const npcState = g.engine.db.getNpc("innkeeper")!;

      const talkingOf = (p: typeof player) => {
        const messages = buildMicroBaseMessages(microContext(pack, npcSpec, npcState, p, []));
        return messages.user.split("\n").find((line) => line.startsWith("Talking to:"))!;
      };

      const withStats = talkingOf(player);
      expect(withStats).toContain("stats: goblin_kills=7");
      expect(withStats).not.toContain("badges:");
      expect(withStats).not.toContain("party:");
      expect(withStats).not.toContain("caught:");

      const clean = { ...player, stats: {} };
      const noStats = talkingOf(clean);
      expect(noStats).not.toContain("stats:");
      expect(noStats).not.toContain("badges:");

      const withProfile = { ...clean, badges: ["boulder"], pokedexCaught: 3 };
      const profileLine = talkingOf(withProfile);
      expect(profileLine).toContain("badges: boulder");
      expect(profileLine).toContain("party:");
      expect(profileLine).toContain("caught: 3");
    } finally {
      g.engine.db.close();
    }
  });

  it("loads and validates packs using extensions without inspecting extension contents", () => {
    const base = loadStoryPack(additivePackPath);
    const raw = {
      manifest: base.manifest,
      bounds: base.bounds,
      zones: base.zones,
      cast: base.cast.map((c, i) =>
        i === 0 ? { ...c, extensions: { cobblemon: { trainer: { species: "pikachu" } } } } : c,
      ),
      plot: base.plot,
      leads: base.leads,
      shops: base.shops,
      map: { extensions: { cobblemon: { customSpawn: true } } },
      extensions: { cobblemon: { schemaVersion: 2 }, other: { anything: [1, 2, 3] } },
    };
    const dir = mkdtempSync(join(tmpdir(), "providence-ext-"));
    const file = join(dir, "extensions-pack.yaml");
    try {
      writeFileSync(file, JSON.stringify(raw));
      const loaded = loadStoryPack(file);
      expect(loaded.extensions).toEqual(raw.extensions);
      expect(loaded.cast[0]!.extensions).toEqual({
        cobblemon: { trainer: { species: "pikachu" } },
      });
      expect(loaded.map?.extensions).toEqual({ cobblemon: { customSpawn: true } });
      const report = validateStoryPack(loaded);
      expect(report.errors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("core-only pack validates and completes a lead with core capabilities only", async () => {
    const raw = {
      manifest: {
        id: "core_smoke",
        version: "1.0.0",
        title: "Core Smoke",
        description: "A minimal core-only pack.",
        entryNodeId: "first",
      },
      bounds: {
        canon: {},
        capabilities: { allowlist: ["core:*"], denylist: [], budgets: {} },
        statePolicy: { declared: {}, emergent: {} },
      },
      zones: [
        {
          id: "cellar",
          name: "Cellar",
          description: "A quiet stone cellar.",
          stagingHint: { kind: "near_player" },
        },
      ],
      cast: [
        {
          id: "keeper",
          name: "Keeper",
          role: "Keeper",
          persona: "Plainspoken and steady.",
          speechStyle: "Short sentences.",
          homeZoneId: "cellar",
          agenda: "Keep watch over the cellar.",
          initialKnowledge: ["The cellar is quiet."],
        },
      ],
      leads: [
        {
          id: "look",
          actorId: "keeper",
          nodeId: "first",
          title: "Look around",
          description: "Check the quiet cellar.",
        },
      ],
      plot: {
        nodes: [
          {
            id: "first",
            act: 1,
            title: "First",
            summary: "Look around the cellar.",
            mode: "multi_path",
            outcomes: [
              {
                id: "done",
                label: "Done",
                agentSelectable: false,
                condition: { playerHasTag: "visited:cellar" },
                nextNodeIds: ["end"],
                summaryTemplate: "The cellar was checked.",
              },
            ],
          },
          {
            id: "end",
            act: 2,
            title: "End",
            summary: "The check is done.",
            mode: "multi_path",
            isEnding: true,
            outcomes: [],
          },
        ],
      },
    };
    const dir = mkdtempSync(join(tmpdir(), "providence-core-"));
    const file = join(dir, "core-only.json");
    try {
      writeFileSync(file, JSON.stringify(raw));
      const pack = loadStoryPack(file);
      const report = validateStoryPack(pack);
      expect(report.errors).toEqual([]);

      const db = new GseDatabase(":memory:");
      const engine = new StoryEngine(pack, db, new LlmClient(loadLlmConfig({})), "test");
      const commands: CommandMessage[] = [];
      engine.addSink((cmd) => commands.push(cmd));
      try {
        const coreHello: HelloMessage = {
          type: "hello",
          protocolVersion: "1",
          worldId: "test",
          adapter: "replay",
          modIds: ["minecraft"],
          capabilities: CORE_CAPABILITIES,
          eventTypes: ["npc.interact", "player.enter_zone"],
          zones: [],
          onlinePlayers: [{ playerId: "user-0", name: "Player 0" }],
        };
        await engine.handleMessage(coreHello);

        await engine.handleEvent({
          type: "event",
          eventId: "e1",
          timestamp: Date.now(),
          eventType: "dialogue.choice",
          playerId: "user-0",
          playerName: "Player 0",
          actorId: "keeper",
          nearbyPlayerIds: [],
          payload: { choiceId: "lead:look" },
        });
        const row = db.findOpenCaseForPlayer("test", "user-0");
        expect(row).not.toBeNull();

        await engine.handleEvent({
          type: "event",
          eventId: "e2",
          timestamp: Date.now(),
          eventType: "player.enter_zone",
          playerId: "user-0",
          playerName: "Player 0",
          zoneId: "cellar",
          nearbyPlayerIds: [],
          payload: { zoneId: "cellar" },
        });
        expect(db.findOpenCaseForPlayer("test", "user-0")).toBeNull();
        expect(db.getWorld(`case:${row!.caseId}`)?.activeNodeIds).toEqual(["end"]);

        const player = db.getPlayer("user-0")!;
        const messages = buildMicroBaseMessages({
          pack,
          npcSpec: pack.cast[0]!,
          npcState: db.getNpc("keeper")!,
          player,
          activeNodes: [pack.plot.nodes[0]!],
          inputKind: "interact",
          playerInput: "",
          npcMemory: [],
          chronicle: [],
          worldFacts: [],
          capabilities: engine.capabilities.promptCatalog(),
          relationship: 0,
          partyStatus: engine.partyStatusOf(player),
        });
        expect(`${messages.system}\n${messages.user}`.toLowerCase()).not.toContain("cobblemon");
        expect(messages.user).not.toContain("badges:");
        expect(commands.some((c) => c.capability.startsWith("cobblemon:"))).toBe(false);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
