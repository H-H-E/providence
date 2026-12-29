import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { loadStoryPack } from "./schema/story-pack.js";
import { CORE_CAPABILITIES } from "./schema/protocol.js";
import { validateStoryPack, renderPlotGraph } from "./validator/validate-pack.js";
import { GseDatabase } from "./memory/database.js";
import { HybridRetriever } from "./memory/retriever.js";
import { CapabilityRegistry } from "./engine/capability-registry.js";
import { BoundsGuard } from "./engine/bounds-guard.js";
import { NpcLockManager, ResponderPool } from "./engine/npc-lock.js";
import { simulateStoryPack, MOCK_COBBLEMON_CAPABILITIES } from "./sim/simulator.js";
import { StoryEngine, hydrateNpcCommands } from "./engine/story-engine.js";
import { loadLlmConfig } from "./llm/config.js";
import {
  buildMacroMessages,
  buildMicroBaseMessages,
  buildMicroRefineMessages,
} from "./llm/prompts.js";
import {
  LlmClient,
  mergeMicroRefine,
  normalizeMacroOutput,
  normalizeMicroOutput,
  normalizeStateDeltas,
} from "./llm/provider.js";
import { MacroDirectorOutputSchema, NpcResponderOutputSchema } from "./schema/agent-io.js";
import { startGseServer } from "./server/server.js";
import { applyMapToWorld, exportCobblemonDatapack, inspectWorldMap } from "./tools/map-tools.js";

const AMBER_VALE_PATH = resolve(import.meta.dirname, "../../packs/amber-vale-league");

describe("StoryPack validator", () => {
  it("validates amber-vale-league pack and renders graph", () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const report = validateStoryPack(pack);
    expect(report.valid).toBe(true);
    expect(report.errors).toHaveLength(0);
    expect(report.zoneCount).toBe(8);
    expect(report.castCount).toBe(7);
    expect(report.endingCount).toBe(1);

    const graph = renderPlotGraph(pack);
    expect(graph.mermaid).toContain("flowchart TD");
    expect(graph.mermaid).toContain("gym3_stormspire");
  });

  it("flags canon mutation, dead-ends, missing recovery hints, and bad zone refs", () => {
    const pack = structuredClone(loadStoryPack(AMBER_VALE_PATH));
    pack.cast[0]!.homeZoneId = "nonexistent_zone";
    const entry = pack.plot.nodes.find((n) => n.id === "intro_lab")!;
    entry.forcedRecoveryHints = [];
    entry.allowRetryCycle = false;
    entry.outcomes[0]!.stateDeltas.push({
      scope: "world",
      key: "canon.rift_origin",
      op: "set",
      value: "changed",
    });
    const report = validateStoryPack(pack);
    expect(report.valid).toBe(false);
    const codes = new Set(report.errors.map((e) => e.code));
    expect(codes.has("UNKNOWN_ZONE_REF")).toBe(true);
    expect(codes.has("FORCED_MISSING_RECOVERY")).toBe(true);
    expect(codes.has("CANON_MUTATION")).toBe(true);
  });

  it("flags unknown objective zoneId and actorId references", () => {
    const pack = structuredClone(loadStoryPack(AMBER_VALE_PATH));
    const entry = pack.plot.nodes.find((n) => n.id === "intro_lab")!;
    entry.objectives[0]!.zoneId = "missing_zone";
    entry.objectives[0]!.actorId = "missing_actor";
    const report = validateStoryPack(pack);
    expect(report.valid).toBe(false);
    const codes = new Set(report.errors.map((e) => e.code));
    expect(codes.has("UNKNOWN_OBJECTIVE_ZONE")).toBe(true);
    expect(codes.has("UNKNOWN_OBJECTIVE_ACTOR")).toBe(true);
  });
});

describe("NPC action review", () => {
  it("serializes turns for the same NPC while model review is in flight", async () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const db = new GseDatabase(":memory:");
    const llm = new LlmClient(loadLlmConfig({}));
    const engine = new StoryEngine(pack, db, llm);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const bonds: number[] = [];
    vi.spyOn(llm, "runMicro").mockImplementation(async (ctx) => {
      bonds.push(ctx.relationship);
      if (bonds.length === 1) await waiting;
      return {
        source: "mock",
        output: {
          spokenText: "Hello.", tone: "calm", choices: [], stateDeltas: [], proposedCommands: [],
          memoryNote: "Spoke with Ash.", relationshipDelta: 1, endConversation: false,
        },
      };
    });
    const event = {
      type: "event" as const, eventId: "turn", eventType: "dialogue.free_text", timestamp: Date.now(),
      playerId: "p1", playerName: "Ash", actorId: "mart_clerk_tessa",
      nearbyPlayerIds: [], payload: { text: "Hello" },
    };
    try {
      const first = engine.handleEvent(event);
      const second = engine.handleEvent({ ...event, eventId: "turn2" });
      expect(bonds).toEqual([0]);
      release();
      await Promise.all([first, second]);
      expect(bonds).toEqual([0, 1]);
    } finally {
      release();
      db.close();
    }
  });

  it.each([
    { name: "approved", decision: { index: 0, approved: true, reason: "The player requested it." }, active: true, reason: "" },
    { name: "director rejection", decision: { index: 0, approved: false, reason: "The shop is closed for the story." }, active: true, reason: "The shop is closed for the story." },
    { name: "guard rejection", decision: { index: 0, approved: true, reason: "The player requested it." }, active: false, reason: "not active/allowed" },
    { name: "invalid director response", decision: { index: 1, approved: true, reason: "Yes." }, active: true, reason: "could not review" },
  ])("handles $name before emitting dialogue or actions", async ({ decision, active, reason }) => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const db = new GseDatabase(":memory:");
    const config = loadLlmConfig({});
    const llm = new LlmClient({
      ...config,
      macro: { provider: "openai", model: "director", timeoutMs: 5000 },
      micro: { provider: "openai", model: "responder", timeoutMs: 5000 },
      microRefine: true,
    });
    const engine = new StoryEngine(pack, db, llm);
    engine.capabilities.registerFromHello(active ? CORE_CAPABILITIES : CORE_CAPABILITIES.filter((c) => c.id !== "shop:open_shop"), []);
    const emitted: Array<{ capability: string; params: Record<string, unknown> }> = [];
    engine.addSink((cmd) => emitted.push(cmd));
    const requests: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as typeof requests[number];
      requests.push(request);
      const content = requests.length === 1
        ? {
            spokenText: "Here's my shop.", tone: "warm", choices: [], endConversation: true,
            proposedCommands: [{ capability: "shop:open_shop", params: {} }],
            stateDeltas: [{ scope: "player", key: "emergent.opened_shop", op: "set", value: true }],
            memoryNote: "Opened the shop.", relationshipDelta: 1,
          }
        : requests.length === 2
          ? { decisions: [decision] }
          : { spokenText: "I can't open it right now.", choices: [{ id: "goodbye", label: "See you" }] };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await engine.handleEvent({
        type: "event", eventId: "shop", eventType: "dialogue.free_text", timestamp: Date.now(),
        playerId: "p1", playerName: "Ash", actorId: "mart_clerk_tessa",
        nearbyPlayerIds: [], payload: { text: "I'd like to shop." },
      });
      expect(requests[0]?.model).toBe("responder");
      expect(requests[1]?.model).toBe("director");
      expect(requests[1]?.messages[1]?.content).toContain("shop:open_shop");
      if (!reason) {
        expect(requests).toHaveLength(2);
        expect(emitted.some((c) => c.capability === "shop:open_shop")).toBe(true);
        expect(db.getFact("player:p1", "emergent.opened_shop")?.value).toBe(true);
      } else {
        expect(requests).toHaveLength(3);
        expect(requests[2]?.model).toBe("responder");
        expect(requests[2]?.messages[1]?.content).toContain(reason);
        expect(emitted.some((c) => c.capability === "shop:open_shop")).toBe(false);
        expect(emitted.some((c) => c.capability === "core:dialogue_close")).toBe(false);
        expect(emitted.find((c) => c.capability === "core:dialogue_update")?.params.text).toBe("I can't open it right now.");
        expect(db.getFact("player:p1", "emergent.opened_shop")).toBeNull();
        expect(engine.auditLog.at(-1)?.rejected?.some((r) => r.reason.includes(reason))).toBe(true);
      }
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });
});

describe("SQLite memory & hybrid RAG", () => {
  it("indexes chronicle & NPC memory via FTS5 and ranks vector cosine matches", () => {
    const db = new GseDatabase(":memory:");
    const retriever = new HybridRetriever(db);

    const c1 = db.addChronicle(1, "lore", "Professor Maple measured magnetic pulses inside the Old Quarry.", ["quarry", "rift"]);
    const c2 = db.addChronicle(1, "battle", "Kael brought a Shinx to Route 1 Meadow.", ["kael", "route1"]);
    db.saveEmbedding(c1, "test", [1, 0, 0]);
    db.saveEmbedding(c2, "test", [0, 1, 0]);

    const lexical = retriever.searchChronicle({ text: "magnetic quarry", limit: 2 });
    expect(lexical[0]?.id).toBe(c1);

    const hybrid = retriever.searchChronicle({ text: "shinx", queryVector: [0.99, 0.05, 0], limit: 2 });
    expect(hybrid.map((h) => h.id)).toContain(c1);

    db.addNpcMemory("warden_mira", "conversation", "Ash promised to check the quarry rift tomorrow.", "p_ash", ["quarry"]);
    const mem = retriever.searchNpcMemory("warden_mira", "quarry", 5);
    expect(mem).toHaveLength(1);
    expect(mem[0]?.content).toContain("quarry rift");
    db.close();
  });
});

describe("BoundsGuard", () => {
  it("blocks canon mutations, protected despawns, caps Pokemon levels, and allows emergent keys", () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const db = new GseDatabase(":memory:");
    const caps = new CapabilityRegistry(pack.bounds);
    caps.registerFromHello([...CORE_CAPABILITIES, ...MOCK_COBBLEMON_CAPABILITIES], []);
    const guard = new BoundsGuard(pack, db, caps);

    const res = guard.validate({
      beatBucket: "beat:test",
      playerId: "p1",
      maxPartyLevel: 12,
      activeNodes: [pack.plot.nodes[0]!],
      deltas: [
        { scope: "world", key: "canon.rift_origin", op: "set", value: "nope" },
        { scope: "world", key: "rogue_key", op: "set", value: true },
        { scope: "world", key: "emergent.rumor", op: "set", value: "sparks heard near foundry" },
      ],
      commands: [
        { capability: "core:npc_despawn", params: { actorId: "prof_rowan_maple" } },
        { capability: "cobblemon:spawn_pokemon", params: { species: "magnemite", level: 99 } },
      ],
      outcomes: [
        { nodeId: "intro_lab", outcomeId: "briefed", reason: "player checked in" },
        { nodeId: "nonexistent", outcomeId: "x", reason: "invalid" },
      ],
    });

    expect(res.approvedDeltas).toHaveLength(1);
    expect(res.approvedDeltas[0]?.key).toBe("emergent.rumor");
    expect(res.approvedCommands).toHaveLength(1);
    expect(res.approvedCommands[0]?.params.level).toBe(18); // 12 + maxLevelAboveParty(6)
    expect(res.approvedOutcomes).toHaveLength(1);
    expect(res.rejected.length).toBeGreaterThanOrEqual(4);
    db.close();
  });

  it("rejects battle and heal commands when the player has no Pokémon", () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const db = new GseDatabase(":memory:");
    const caps = new CapabilityRegistry(pack.bounds);
    caps.registerFromHello([...CORE_CAPABILITIES, ...MOCK_COBBLEMON_CAPABILITIES], []);
    const guard = new BoundsGuard(pack, db, caps);
    const commands = [
      { capability: "cobblemon:start_trainer_battle", params: { actorId: "x" } },
      { capability: "cobblemon:heal_party", params: { playerId: "p1" } },
    ];
    const empty = guard.validate({ beatBucket: "b", playerId: "p1", partyStatus: "empty", activeNodes: [], deltas: [], commands });
    expect(empty.approvedCommands).toHaveLength(0);
    expect(empty.rejected).toHaveLength(2);
    const unknown = guard.validate({ beatBucket: "b2", playerId: "p1", partyStatus: "unknown", activeNodes: [], deltas: [], commands });
    expect(unknown.approvedCommands).toHaveLength(2);
    db.close();
  });
});

describe("NpcLockManager & ResponderPool", () => {
  it("enforces single active player per NPC and bounds concurrency across NPCs", async () => {
    const locks = new NpcLockManager(5_000);
    expect(locks.acquire("mira", "p1", 1000).acquired).toBe(true);
    expect(locks.acquire("mira", "p1", 1100).acquired).toBe(true);
    expect(locks.acquire("mira", "p2", 1200)).toEqual({ acquired: false, holder: "p1" });
    expect(locks.acquire("kael", "p2", 1200).acquired).toBe(true);
    locks.release("mira", "p1");
    expect(locks.acquire("mira", "p2", 1300).acquired).toBe(true);
    // Idle expiry
    expect(locks.acquire("mira", "p3", 10_000).acquired).toBe(true);

    const pool = new ResponderPool(2);
    let peak = 0;
    let active = 0;
    await Promise.all(
      [1, 2, 3, 4].map(() =>
        pool.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
          active--;
        }),
      ),
    );
    expect(peak).toBeLessThanOrEqual(2);
  });
});

describe("3-Gym flagship simulation", () => {
  it("completes Amber Vale league slice end-to-end with zero invariant violations", async () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const res = await simulateStoryPack(pack);
    expect(res.invariantFailures).toEqual([]);
    expect(res.passed).toBe(true);
    expect(res.npcSpawns).toBe(7);
    expect(res.mapApplied).toBe(true);
    expect(res.shopSyncs).toBeGreaterThanOrEqual(1);
    expect(res.shopsOpened).toBeGreaterThanOrEqual(1);
    expect(res.overhearNotifications).toBeGreaterThanOrEqual(1);
    expect(res.battlesStarted).toBeGreaterThanOrEqual(4);
    expect(res.healsIssued).toBeGreaterThanOrEqual(1);
    expect(res.pokemonSpawned).toBeGreaterThanOrEqual(1);
    expect(res.completedNodes).toContain("intro_lab");
    expect(res.completedNodes).toContain("gym1_verdant");
    expect(res.completedNodes).toContain("gym2_ironworks");
    expect(res.completedNodes).toContain("gym3_stormspire");
    expect(res.reachedEnding).toBe(true);
  });

  it("includes objective metadata in journal_sync and emits waypoint_set / waypoint_clear", async () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const db = new GseDatabase(":memory:");
    const llm = new LlmClient({
      ...loadLlmConfig({}),
      macro: { provider: "mock", model: "mock", timeoutMs: 5000 },
      micro: { provider: "mock", model: "mock", timeoutMs: 5000 },
      embedding: { provider: "mock", model: "mock", timeoutMs: 5000 },
    });
    const engine = new StoryEngine(pack, db, llm, "wp-test");
    const emitted: Array<{ capability: string; params: Record<string, unknown> }> = [];
    engine.addSink((cmd) => emitted.push({ capability: cmd.capability, params: cmd.params }));

    await engine.handleMessage({
      type: "hello",
      protocolVersion: "1",
      worldId: "wp-test",
      adapter: "vitest",
      capabilities: [...CORE_CAPABILITIES],
      eventTypes: ["player.join"],
      zones: [],
      onlinePlayers: [],
    });

    await engine.handleEvent({
      type: "event",
      eventId: "ev_join",
      eventType: "player.join",
      timestamp: Date.now(),
      playerId: "p_ash",
      playerName: "Ash",
      nearbyPlayerIds: [],
      payload: {},
    });

    const firstJournal = emitted.find((c) => c.capability === "core:journal_sync");
    const firstObjs = (firstJournal?.params.objectives as Array<Record<string, unknown>>) ?? [];
    expect(firstObjs[0]?.zoneId).toBe("starter_lab");
    expect(firstObjs[0]?.actorId).toBe("prof_rowan_maple");

    const firstWp = emitted.find((c) => c.capability === "core:waypoint_set");
    expect(firstWp?.params.zoneId).toBe("starter_lab");
    expect(firstWp?.params.actorId).toBe("prof_rowan_maple");

    // Advance from intro_lab to route1_fieldwork & rival_first_clash, then jump to gym3 ending
    db.setFact("world", "met_professor", "declared", true, "test");
    engine.evaluateTransitions("p_ash");
    const wpAfterBrief = emitted.filter((c) => c.capability === "core:waypoint_set");
    expect(wpAfterBrief.length).toBeGreaterThanOrEqual(2);

    const gym3 = pack.plot.nodes.find((n) => n.id === "gym3_stormspire")!;
    db.upsertWorld({
      ...engine.getWorldState(),
      activeNodeIds: [gym3.id],
    });
    engine.completeOutcome(gym3, gym3.outcomes[0]!, "p_ash");
    expect(emitted.some((c) => c.capability === "core:waypoint_clear" && c.params.playerId === "p_ash")).toBe(true);
    db.close();
  });
});

describe("WebSocket sidecar server", () => {
  it("serves /health and executes v1 hello handshake over WebSocket", async () => {
    const running = await startGseServer({
      packPath: AMBER_VALE_PATH,
      port: 0,
      host: "127.0.0.1",
      dbPath: ":memory:",
    });
    try {
      const health = await fetch(`${running.url}/health`).then((r) => r.json() as Promise<{ ok: boolean; storyId: string }>);
      expect(health).toEqual({ ok: true, storyId: "amber_vale_league" });

      const messages: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(running.wsUrl);
        ws.on("error", reject);
        ws.on("open", () => {
          ws.send(JSON.stringify({
            type: "hello",
            protocolVersion: "1",
            worldId: "ws-test",
            adapter: "vitest",
            capabilities: [...CORE_CAPABILITIES],
            eventTypes: ["player.join"],
            zones: [],
            onlinePlayers: [{ playerId: "p1", name: "Tester" }],
          }));
        });
        ws.on("message", (buf) => {
          const parsed = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
          messages.push(parsed);
          if (parsed.type === "welcome") {
            ws.close();
            resolve();
          }
        });
      });

      const welcome = messages.find((m) => m.type === "welcome");
      expect(welcome?.storyId).toBe("amber_vale_league");
      expect(messages.filter((m) => m.capability === "core:npc_spawn")).toHaveLength(7);
    } finally {
      await running.close();
    }
  });
});

describe("Map authoring toolset & economy/shop bounds", () => {
  it("validates map/shop errors, exports datapack, applies to world, and inspects it", () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const bad = structuredClone(pack);
    bad.zones[0]!.shape = { kind: "box", minX: 10, minY: 0, minZ: 0, maxX: 5, maxY: 10, maxZ: 10 };
    bad.map!.cobblemonSpawning.zoneRules.push({ zoneId: "missing_zone", allowWildSpawns: true, levelMin: 20, levelMax: 10 });
    bad.cast[0]!.shopId = "missing_shop";
    const badReport = validateStoryPack(bad);
    expect(badReport.valid).toBe(false);
    const codes = new Set(badReport.errors.map((e) => e.code));
    expect(codes.has("INVALID_ZONE_BOX")).toBe(true);
    expect(codes.has("UNKNOWN_MAP_ZONE_REF")).toBe(true);
    expect(codes.has("UNKNOWN_CAST_SHOP")).toBe(true);

    const tempDir = mkdtempSync(join(tmpdir(), "providence-map-"));
    try {
      const exported = exportCobblemonDatapack(pack, join(tempDir, "dp"));
      expect(exported.customPoolCount).toBe(2);
      expect(exported.files.length).toBeGreaterThanOrEqual(5);

      const dry = applyMapToWorld(pack, join(tempDir, "world"), { dryRun: true });
      expect(dry.dryRun).toBe(true);
      expect(dry.writtenFiles).toHaveLength(0);
      expect(dry.plannedFiles.length).toBeGreaterThanOrEqual(5);

      const applied = applyMapToWorld(pack, join(tempDir, "world"));
      expect(applied.dryRun).toBe(false);
      expect(applied.customPoolCount).toBe(2);

      const info = inspectWorldMap(join(tempDir, "world"));
      expect(info.hasMapConfig).toBe(true);
      expect(info.storyId).toBe("amber_vale_league");
      expect(info.zoneCount).toBe(8);
      expect(info.hasShopsConfig).toBe(true);
      expect(info.shopCount).toBe(3);
      expect(info.installedDatapacks).toContain("providence_amber_vale_league");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces economy currency caps and clamps shop discount multipliers in BoundsGuard", () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const db = new GseDatabase(":memory:");
    const caps = new CapabilityRegistry(pack.bounds);
    caps.registerFromHello(CORE_CAPABILITIES, []);
    const guard = new BoundsGuard(pack, db, caps);

    const res = guard.validate({
      beatBucket: "beat:econ",
      playerId: "p1",
      activeNodes: [pack.plot.nodes[0]!],
      deltas: [],
      commands: [
        { capability: "econ:grant_currency", params: { playerId: "p1", amount: 1000 } },
        { capability: "econ:grant_currency", params: { playerId: "p1", amount: 9999 } },
        { capability: "econ:charge_currency", params: { playerId: "p1", amount: -50 } },
        { capability: "shop:set_discount", params: { shopId: "server_shop", multiplier: 0.1 } },
      ],
    });

    expect(res.approvedCommands).toHaveLength(2);
    expect(res.approvedCommands[0]?.capability).toBe("econ:grant_currency");
    expect(res.approvedCommands[0]?.params.amount).toBe(1000);
    expect(res.approvedCommands[1]?.capability).toBe("shop:set_discount");
    expect(res.approvedCommands[1]?.params.multiplier).toBe(0.75);
    expect(res.rejected).toHaveLength(2);
    db.close();
  });

  it("normalizes local model emergent scope and invalid ops in micro output", () => {
    const normalized = normalizeMicroOutput({
      spokenText: "Stay sharp out on Route 1.",
      tone: "warm",
      choices: [{ id: "ok", label: "Got it" }],
      stateDeltas: [
        { scope: "emergent", key: "heard_rumor", op: "update", value: true },
      ],
      proposedCommands: [{ capability: "core:waypoint_set" }],
      relationshipDelta: 5,
    });
    const parsed = NpcResponderOutputSchema.parse(normalized);
    expect(parsed.stateDeltas).toEqual([
      { scope: "world", key: "emergent.heard_rumor", op: "set", value: true },
    ]);
    expect(parsed.proposedCommands).toEqual([{ capability: "core:waypoint_set", params: {} }]);
    expect(parsed.relationshipDelta).toBe(2);
  });

  it("coerces object-map stateDeltas and object sceneDirectives cleanly", () => {
    const deltas = normalizeStateDeltas(
      {
        player: { "emergent.current_topic": "rift_activity" },
        emergent: { heard_rumor: true },
        "emergent.flat_flag": 2,
      },
      6,
    );
    expect(deltas).toEqual([
      { scope: "player", key: "emergent.current_topic", op: "set", value: "rift_activity" },
      { scope: "world", key: "emergent.heard_rumor", op: "set", value: true },
      { scope: "world", key: "emergent.flat_flag", op: "set", value: 2 },
    ]);

    const macro = MacroDirectorOutputSchema.parse(
      normalizeMacroOutput({
        reasoning: "Advance scene.",
        sceneDirectives: [{ action: "spawn_wild", description: "Wild Rookidee appears." }],
        npcUpdates: [],
        proposedCommands: [],
        stateDeltas: { world: { "emergent.beat_note": "started" } },
        plotOutcomes: [],
      }),
    );
    expect(macro.sceneDirectives).toEqual(["Wild Rookidee appears."]);
    expect(macro.stateDeltas).toEqual([
      { scope: "world", key: "emergent.beat_note", op: "set", value: "started" },
    ]);
  });

  it("builds lean two-pass micro prompts and non-interactive macro prompts", () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const caps = new CapabilityRegistry(pack.bounds);
    caps.registerFromHello([...CORE_CAPABILITIES, ...MOCK_COBBLEMON_CAPABILITIES], []);
    const catalog = caps.promptCatalog();
    const prof = pack.cast.find((c) => c.id === "prof_rowan_maple")!;
    const kael = pack.cast.find((c) => c.id === "rival_kael")!;
    const npcState = {
      npcId: prof.id,
      zoneId: prof.homeZoneId,
      movementMode: prof.movementMode,
      agenda: prof.agenda,
      mood: "calm",
      beliefs: [],
      relationships: {},
      updatedAt: 0,
    };
    const player = {
      playerId: "p1",
      name: "Ash",
      zoneId: "starter_lab",
      badges: [],
      tags: [],
      party: [{ species: "sprigatito", level: 6, types: ["grass"], hpRatio: 1 }],
      pokedexSeen: 1,
      pokedexCaught: 1,
      updatedAt: 0,
    };

    const macroMsgs = buildMacroMessages({
      pack,
      act: 1,
      trigger: "node_entered:route1_fieldwork",
      activeNodes: [pack.plot.nodes[1]!],
      completedNodeIds: ["intro_lab"],
      worldFacts: [],
      npcs: [npcState],
      players: [player],
      chronicle: [],
      capabilities: catalog,
    });
    const macroPayload = JSON.parse(macroMsgs.user) as {
      zones: Array<{ id: string }>;
      declaredState: Record<string, unknown>;
      allowedCapabilities: string[];
    };
    expect(macroPayload.zones.some((z) => z.id === "route_1_meadow")).toBe(true);
    expect(macroPayload.declaredState).toHaveProperty("rift_level");
    expect(macroPayload.allowedCapabilities.some((c) => c.includes("core:dialogue_open"))).toBe(false);
    expect(macroPayload.allowedCapabilities.some((c) => c.includes("core:world_announce"))).toBe(true);

    const microCtx = {
      pack,
      npcSpec: kael,
      npcState: { ...npcState, npcId: kael.id, zoneId: kael.homeZoneId, agenda: kael.agenda },
      player,
      activeNodes: [pack.plot.nodes[2]!],
      inputKind: "free_text" as const,
      playerInput: "think your shinx can beat me?",
      npcMemory: [],
      chronicle: [],
      worldFacts: [],
      capabilities: catalog,
      relationship: 0,
    };
    const baseMsgs = buildMicroBaseMessages(microCtx);
    expect(baseMsgs.system).toContain(kael.voicePrompt!);
    expect(baseMsgs.system).toContain(pack.bounds.dialogue!.basePrompt!);
    expect(baseMsgs.user).toContain("rookidee, shinx");
    expect(baseMsgs.user).toContain("cobblemon:start_trainer_battle");
    expect(baseMsgs.user).not.toContain("shop:open_shop");

    const draft = NpcResponderOutputSchema.parse({
      spokenText: "Let us battle soon.",
      tone: "cocky",
      choices: [{ id: "challenge", label: "Challenge Kael", intentHint: "start battle" }],
      stateDeltas: [],
      proposedCommands: [],
      memoryNote: "Teased Kael.",
      relationshipDelta: 0,
      endConversation: false,
    });
    const refineMsgs = buildMicroRefineMessages(microCtx, draft);
    expect(refineMsgs.system).toContain(kael.voicePrompt!);
    expect(refineMsgs.system).toContain(pack.bounds.dialogue!.basePrompt!);
    expect(refineMsgs.system).not.toContain("stateDeltas");
    expect(refineMsgs.user).not.toContain("cobblemon:spawn_pokemon");

    const merged = mergeMicroRefine(draft, {
      spokenText: "My Shinx is gonna wreck you.",
      choices: [{ id: "renamed_id", label: "Bring it on" }],
    });
    expect(merged.spokenText).toBe("My Shinx is gonna wreck you.");
    expect(merged.choices).toEqual([{ id: "challenge", label: "Bring it on", intentHint: "start battle" }]);
  });

  it("hydrates NPC battle and shop commands deterministically from pack cast specs", () => {
    const pack = loadStoryPack(AMBER_VALE_PATH);
    const prof = pack.cast.find((c) => c.id === "prof_rowan_maple")!;
    const kael = pack.cast.find((c) => c.id === "rival_kael")!;
    const tessa = pack.cast.find((c) => c.id === "mart_clerk_tessa")!;

    expect(
      hydrateNpcCommands(prof, { playerId: "p1" }, [
        { capability: "cobblemon:start_trainer_battle", params: { actorId: "fake" } },
        { capability: "shop:open_shop", params: {} },
      ]),
    ).toEqual([]);

    const kaelCmds = hydrateNpcCommands(kael, { playerId: "p1" }, [
      { capability: "cobblemon:start_trainer_battle", params: { actorId: "Kael", roster: ["wrong"] } },
      { capability: "cobblemon:heal_party", params: {} },
    ]);
    expect(kaelCmds[0]).toEqual({
      capability: "cobblemon:start_trainer_battle",
      params: {
        playerId: "p1",
        actorId: "rival_kael",
        specialty: "Balanced",
        badgeId: null,
        scalingMode: "match_party",
        levelOffset: 0,
        baseLevel: 8,
        roster: kael.trainerProfile!.roster,
      },
    });
    expect(kaelCmds[1]).toEqual({ capability: "cobblemon:heal_party", params: { playerId: "p1" } });

    const tessaCmds = hydrateNpcCommands(tessa, { playerId: "p1" }, [
      { capability: "shop:open_shop", params: { shopId: "wrong" } },
    ]);
    expect(tessaCmds).toEqual([
      {
        capability: "shop:open_shop",
        params: {
          playerId: "p1",
          shopId: "vale_mart_shop",
          actorId: "mart_clerk_tessa",
          shopkeeperName: "Clerk Tessa",
        },
      },
    ]);
  });
});
