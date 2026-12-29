import { CORE_CAPABILITIES, type CapabilityDescriptor, type CommandMessage } from "../schema/protocol.js";
import type { StoryPack } from "../schema/story-pack.js";
import { GseDatabase } from "../memory/database.js";
import { loadLlmConfig } from "../llm/config.js";
import { LlmClient } from "../llm/provider.js";
import { StoryEngine } from "../engine/story-engine.js";

export const MOCK_COBBLEMON_CAPABILITIES: CapabilityDescriptor[] = [
  { id: "cobblemon:spawn_pokemon", description: "Spawn a tagged wild/story Pokémon.", parameters: { zoneId: "string", species: "string", level: "number", storyTag: "string?" }, tags: ["cobblemon", "world"] },
  { id: "cobblemon:apply_spawn_rules", description: "Apply live per-zone Cobblemon spawn rules.", parameters: { enabled: "boolean", globalLevelCap: "number?", zoneRules: "array" }, tags: ["cobblemon", "map"] },
  { id: "cobblemon:start_trainer_battle", description: "Start a scaled trainer battle against an NPC.", parameters: { playerId: "string", actorId: "string", roster: "array" }, tags: ["cobblemon", "battle"] },
  { id: "cobblemon:inspect_party", description: "Inspect a player's active Pokémon party and Pokédex.", parameters: { playerId: "string" }, tags: ["cobblemon", "query"] },
  { id: "cobblemon:heal_party", description: "Heal a player's Pokémon party.", parameters: { playerId: "string" }, tags: ["cobblemon", "utility"] },
  { id: "cobblemon:give_pokemon", description: "Grant a story Pokémon to a player.", parameters: { playerId: "string", species: "string", level: "number" }, tags: ["cobblemon", "reward"] },
  { id: "cobblemon:give_item", description: "Grant a Cobblemon item stack.", parameters: { playerId: "string", itemId: "string", count: "number" }, tags: ["cobblemon", "reward"] },
];

export interface SimulationResult {
  passed: boolean;
  commandsIssued: number;
  npcSpawns: number;
  dialoguesOpened: number;
  overhearNotifications: number;
  battlesStarted: number;
  pokemonSpawned: number;
  healsIssued: number;
  mapApplied: boolean;
  shopSyncs: number;
  shopsOpened: number;
  finalActiveNodes: string[];
  completedNodes: string[];
  reachedEnding: boolean;
  invariantFailures: string[];
  transcript: string[];
}

/**
 * Headless multi-player simulation harness with a mock Cobblemon adapter.
 * Exercises handshake, zone staging, starter grant, concurrent NPC contention
 * + overhearing, forced-beat drift recovery, battle defeat -> heal -> rematch,
 * wild anomaly spawn & capture, and progression through Gym 3 endings.
 */
export async function simulateStoryPack(pack: StoryPack): Promise<SimulationResult> {
  const db = new GseDatabase(":memory:");
  const llm = new LlmClient({
    ...loadLlmConfig({}),
    macro: { provider: "mock", model: "mock", timeoutMs: 5000 },
    micro: { provider: "mock", model: "mock", timeoutMs: 5000 },
    embedding: { provider: "mock", model: "mock", timeoutMs: 5000 },
  });
  const engine = new StoryEngine(pack, db, llm, "sim-world");

  const commands: CommandMessage[] = [];
  const transcript: string[] = [];
  const invariantFailures: string[] = [];
  let battlesStarted = 0;
  let pokemonSpawned = 0;
  let healsIssued = 0;
  let overhearNotifications = 0;
  let dialoguesOpened = 0;
  let npcSpawns = 0;

  let mapApplied = false;
  let shopSyncs = 0;
  let shopsOpened = 0;

  engine.addSink((cmd) => {
    commands.push(cmd);
    if (cmd.capability === "core:npc_spawn") npcSpawns++;
    if (cmd.capability === "core:map_apply_settings") mapApplied = true;
    if (cmd.capability === "shop:sync_catalog") shopSyncs++;
    if (cmd.capability === "shop:open_shop") shopsOpened++;
    if (cmd.capability === "core:dialogue_open" || cmd.capability === "core:dialogue_update") {
      dialoguesOpened++;
      transcript.push(`NPC(${cmd.params.actorId}) -> ${cmd.params.playerId}: ${String(cmd.params.text)}`);
    }
    if (cmd.capability === "core:overhear_notify") {
      overhearNotifications++;
      transcript.push(`OVERHEAR -> [${(cmd.params.playerIds as string[]).join(",")}] ${String(cmd.params.excerpt)}`);
    }
    if (cmd.capability === "cobblemon:start_trainer_battle") battlesStarted++;
    if (cmd.capability === "cobblemon:spawn_pokemon") pokemonSpawned++;
    if (cmd.capability === "cobblemon:heal_party") healsIssued++;
    if (cmd.capability === "cobblemon:inspect_party" && typeof cmd.params.playerId === "string") {
      // Mimic the game adapter: answer with the player's current party snapshot.
      const row = engine.db.getPlayer(cmd.params.playerId);
      void engine.handleEvent({
        type: "event",
        eventId: `sim_inspect_${commands.length}`,
        eventType: "cobblemon:party_snapshot",
        timestamp: Date.now(),
        nearbyPlayerIds: [],
        payload: { party: row?.party ?? [], pokedexSeen: row?.pokedexSeen ?? 0, pokedexCaught: row?.pokedexCaught ?? 0 },
        playerId: cmd.params.playerId,
      });
    }
    if (cmd.capability === "core:npc_despawn") {
      invariantFailures.push(`Unexpected despawn command issued: ${JSON.stringify(cmd.params)}`);
    }
  });

  // 1) Connect mock Cobblemon adapter
  const welcome = await engine.handleMessage({
    type: "hello",
    protocolVersion: "1",
    worldId: "sim-world",
    adapter: "mock-cobblemon",
    capabilities: [...CORE_CAPABILITIES, ...MOCK_COBBLEMON_CAPABILITIES],
    eventTypes: [
      "player.join",
      "player.leave",
      "player.enter_zone",
      "npc.interact",
      "dialogue.choice",
      "dialogue.free_text",
      "cobblemon:party_snapshot",
      "cobblemon:pokemon_captured",
      "cobblemon:battle_victory",
      "cobblemon:battle_lost",
    ],
    zones: pack.zones.map((z) => ({ id: z.id, name: z.name, resolved: true, x: 0, y: 64, z: 0 })),
    onlinePlayers: [
      { playerId: "p_ash", name: "Ash" },
      { playerId: "p_maya", name: "Maya" },
    ],
  });

  if (!welcome || welcome.type !== "welcome") {
    invariantFailures.push("Did not receive welcome message from hello handshake.");
  }

  let seq = 1;
  const ev = (
    eventType: string,
    opts: { playerId?: string; playerName?: string; actorId?: string; zoneId?: string; nearbyPlayerIds?: string[]; payload?: Record<string, unknown> },
  ) =>
    engine.handleEvent({
      type: "event",
      eventId: `sim_${seq++}`,
      eventType,
      timestamp: Date.now(),
      nearbyPlayerIds: opts.nearbyPlayerIds ?? [],
      payload: opts.payload ?? {},
      playerId: opts.playerId,
      playerName: opts.playerName,
      actorId: opts.actorId,
      zoneId: opts.zoneId,
    });

  // 2) Forced-beat drift check (trigger macro nudge before progressing)
  const hasForcedEntry = pack.plot.nodes.find((n) => n.id === pack.manifest.entryNodeId)?.mode === "forced";
  if (hasForcedEntry) {
    await engine.advanceClock(360);
    await engine.flushMacro();
  }

  // 3) Both players approach first NPC; test per-NPC lock contention + overhearing
  const firstNpc = pack.cast[0]!;
  await ev("npc.interact", { playerId: "p_ash", playerName: "Ash", actorId: firstNpc.id, nearbyPlayerIds: ["p_maya"] });
  await ev("npc.interact", { playerId: "p_maya", playerName: "Maya", actorId: firstNpc.id, nearbyPlayerIds: ["p_ash"] });
  await ev("dialogue.free_text", {
    playerId: "p_ash",
    playerName: "Ash",
    actorId: firstNpc.id,
    nearbyPlayerIds: ["p_maya"],
    payload: { text: "What is happening with the rift?" },
  });
  await ev("dialogue.close", { playerId: "p_ash", playerName: "Ash", actorId: firstNpc.id });

  // Verify Maya gets in once Ash closes
  await ev("npc.interact", { playerId: "p_maya", playerName: "Maya", actorId: firstNpc.id });
  await ev("dialogue.close", { playerId: "p_maya", playerName: "Maya", actorId: firstNpc.id });

  // 4) Route 1 party update & wild captures
  await ev("cobblemon:party_snapshot", {
    playerId: "p_ash",
    playerName: "Ash",
    payload: {
      party: [{ species: "sprigatito", level: 10, types: ["grass"], hpRatio: 1 }],
      pokedexSeen: 3,
      pokedexCaught: 1,
    },
  });

  for (const species of ["rookidee", "mareep"]) {
    await ev("cobblemon:pokemon_captured", {
      playerId: "p_ash",
      playerName: "Ash",
      payload: { species, level: 7 },
    });
  }

  // 5) Exercise trainer battles in authentic Gym order (including defeat -> heal -> rematch)
  const trainers = pack.cast.filter((c) => c.trainerProfile);
  if (trainers.length > 0) {
    const firstTrainer = trainers[0]!;
    await ev("npc.interact", { playerId: "p_ash", playerName: "Ash", actorId: firstTrainer.id });
    await ev("dialogue.choice", {
      playerId: "p_ash",
      playerName: "Ash",
      actorId: firstTrainer.id,
      payload: { choiceId: "challenge", label: "Challenge" },
    });
    await ev("cobblemon:battle_lost", { playerId: "p_ash", playerName: "Ash", actorId: firstTrainer.id });
    await engine.flushMacro();

    // Ask NPC to heal, then rematch and win
    await ev("npc.interact", { playerId: "p_ash", playerName: "Ash", actorId: firstNpc.id });
    await ev("dialogue.free_text", {
      playerId: "p_ash",
      playerName: "Ash",
      actorId: firstNpc.id,
      payload: { text: "Please heal my party" },
    });
    await ev("dialogue.close", { playerId: "p_ash", playerName: "Ash", actorId: firstNpc.id });

    for (const trainer of trainers) {
      // Right after Gym 1 unlocks quarry_anomaly, investigate with Warden Mira and capture the anomaly
      if (trainer.id === "leader_ferro") {
        const warden = pack.cast.find((c) => c.id === "warden_mira");
        if (warden) {
          await ev("npc.interact", { playerId: "p_ash", playerName: "Ash", actorId: warden.id, nearbyPlayerIds: ["p_maya"] });
          await ev("dialogue.free_text", {
            playerId: "p_ash",
            playerName: "Ash",
            actorId: warden.id,
            nearbyPlayerIds: ["p_maya"],
            payload: { text: "Let's investigate the rift anomaly" },
          });
          await ev("dialogue.close", { playerId: "p_ash", playerName: "Ash", actorId: warden.id });
          await ev("cobblemon:pokemon_captured", {
            playerId: "p_ash",
            playerName: "Ash",
            payload: { species: "magnemite", level: 14, storyTag: "quarry_anomaly" },
          });
        }
      }
      await ev("npc.interact", { playerId: "p_ash", playerName: "Ash", actorId: trainer.id });
      await ev("dialogue.choice", {
        playerId: "p_ash",
        playerName: "Ash",
        actorId: trainer.id,
        payload: { choiceId: "challenge", label: "Challenge" },
      });
      await ev("cobblemon:battle_victory", { playerId: "p_ash", playerName: "Ash", actorId: trainer.id });
      await engine.flushMacro();
    }
  }

  // 6) Verify shopkeeper NPC interaction + shop transaction if present
  const shopkeeper = pack.cast.find((c) => c.shopId);
  if (shopkeeper) {
    await ev("npc.interact", { playerId: "p_ash", playerName: "Ash", actorId: shopkeeper.id });
    await ev("dialogue.choice", {
      playerId: "p_ash",
      playerName: "Ash",
      actorId: shopkeeper.id,
      payload: { choiceId: "open_shop", label: "Browse Shop" },
    });
    await ev("shop:transaction", {
      playerId: "p_ash",
      playerName: "Ash",
      actorId: shopkeeper.id,
      payload: { shopId: shopkeeper.shopId, itemId: "minecraft:bread", action: "buy", quantity: 2, totalPrice: 40 },
    });
  }

  // Final deterministic transitions
  engine.evaluateTransitions("p_ash");
  await engine.flushMacro();

  const w = engine.getWorldState();
  const reachedEnding = w.activeNodeIds.some((id) => pack.plot.nodes.find((n) => n.id === id)?.isEnding);

  if (npcSpawns < pack.cast.length) {
    invariantFailures.push(`Expected at least ${pack.cast.length} NPC spawns, got ${npcSpawns}.`);
  }
  if (overhearNotifications < 1) {
    invariantFailures.push("Expected at least 1 overhear notification.");
  }
  if (trainers.length > 0 && battlesStarted < 1) {
    invariantFailures.push("Expected at least 1 trainer battle command.");
  }
  if (pack.cast.some((c) => c.trainerProfile) && healsIssued < 1) {
    invariantFailures.push("Expected heal command during battle_lost recovery.");
  }

  db.close();
  return {
    passed: invariantFailures.length === 0,
    commandsIssued: commands.length,
    npcSpawns,
    dialoguesOpened,
    overhearNotifications,
    battlesStarted,
    pokemonSpawned,
    healsIssued,
    mapApplied,
    shopSyncs,
    shopsOpened,
    finalActiveNodes: w.activeNodeIds,
    completedNodes: w.completedNodeIds,
    reachedEnding,
    invariantFailures,
    transcript,
  };
}
