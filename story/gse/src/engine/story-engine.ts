import { Council } from "../campaigns/council.js";
import type { Campaign } from "../campaigns/adapt.js";
import { randomUUID } from "node:crypto";
import type { ActionSpec, CastMember, OutcomeSpec, PlotNode, StateDelta, StoryPack } from "../schema/story-pack.js";
import type { ProposedCommand } from "../schema/agent-io.js";
import type { CommandMessage, EventMessage, ModToGseMessage, GseToModMessage } from "../schema/protocol.js";
import { GseDatabase, type PlayerThreadRow } from "../memory/database.js";
import { HybridRetriever } from "../memory/retriever.js";
import { LlmClient } from "../llm/provider.js";
import { BoundsGuard } from "./bounds-guard.js";
import { CapabilityRegistry } from "./capability-registry.js";
import { NpcLockManager, ResponderPool } from "./npc-lock.js";
import { evaluatePredicate, type PredicateContext } from "./predicates.js";
import { compileMapConfig } from "../tools/map-tools.js";

export type CommandSink = (cmd: CommandMessage) => void;

export interface EngineAuditEntry {
  timestamp: number;
  source: "deterministic" | "macro" | "micro" | "guard";
  summary: string;
  rejected?: Array<{ kind: string; reason: string }>;
}

// No player identifiers, chat, notes, coordinates or ballots leave the server.
function aliasPlayer(p: PlayerThreadRow, name: string): PlayerThreadRow {
  return { ...p, playerId: name, name, tags: [], clues: [], zoneId: null, badges: [], updatedAt: 0,
    party: p.party.map(({ species, level }) => ({ species, level, types: [], hpRatio: 0 })) };
}

function intent(text: string): string {
  return text.toLowerCase().match(/\b(heal|battle|challenge|help|goodbye|ask_clue|clue|hello)\b/)?.[1] ?? "talk";
}

/**
 * Deterministically hydrates NPC-initiated commands with authoritative pack data
 * (trainer roster/scaling, actorId, playerId) before BoundsGuard runs,
 * so lightweight models cannot break battles with hallucinated params.
 */
export function hydrateNpcCommands(
  npcSpec: CastMember,
  player: Pick<PlayerThreadRow, "playerId">,
  commands: ProposedCommand[],
): ProposedCommand[] {
  const out: ProposedCommand[] = [];
  for (const cmd of commands) {
    const params: Record<string, unknown> = { playerId: player.playerId };
    if (cmd.capability === "cobblemon:start_trainer_battle") {
      if (!npcSpec.trainerProfile) continue;
      out.push({
        capability: cmd.capability,
        params: {
          playerId: player.playerId,
          actorId: npcSpec.id,
          specialty: npcSpec.trainerProfile.specialty,
          badgeId: npcSpec.trainerProfile.badgeId ?? null,
          scalingMode: npcSpec.trainerProfile.scalingMode,
          levelOffset: npcSpec.trainerProfile.levelOffset,
          baseLevel: npcSpec.trainerProfile.baseLevel,
          roster: npcSpec.trainerProfile.roster,
        },
      });
      continue;
    }
    if (cmd.capability === "cobblemon:heal_party") out.push({ capability: cmd.capability, params });
  }
  return out;
}

export class StoryEngine {
  readonly capabilities: CapabilityRegistry;
  readonly guard: BoundsGuard;
  readonly retriever: HybridRetriever;
  readonly locks = new NpcLockManager(90_000);
  readonly responderPool: ResponderPool;
  readonly auditLog: EngineAuditEntry[] = [];

  private readonly nodeMap: Map<string, PlotNode>;
  private readonly castMap: Map<string, CastMember>;
  private readonly zoneMap: Map<string, StoryPack["zones"][number]>;
  private readonly sinks = new Set<CommandSink>();
  private readonly npcTurnTails = new Map<string, Promise<void>>();
  private worldId = "default";
  private macroInFlight = false;
  private lastMacroPromise: Promise<void> | null = null;
  private lastNpcCount = 0;
  council?: Council;

  constructor(
    readonly pack: StoryPack,
    readonly db: GseDatabase,
    readonly llm: LlmClient,
    worldId = "default",
    private readonly campaign?: Campaign,
  ) {
    this.worldId = worldId;
    this.nodeMap = new Map(pack.plot.nodes.map((n) => [n.id, n]));
    this.castMap = new Map(pack.cast.map((c) => [c.id, c]));
    this.zoneMap = new Map(pack.zones.map((z) => [z.id, z]));
    this.capabilities = new CapabilityRegistry(pack.bounds);
    this.guard = new BoundsGuard(pack, db, this.capabilities);
    this.retriever = new HybridRetriever(db);
    this.responderPool = new ResponderPool(llm.config.maxConcurrentResponders);
    this.ensureInitialized();
  }

  addSink(sink: CommandSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  /** Players whose party has been read from the game at least once this session. */
  private readonly partySynced = new Set<string>();
  private readonly partyWaiters = new Map<string, Array<() => void>>();
  /** Max wait for a fresh party snapshot before an NPC turn (ms). */
  partyRefreshTimeoutMs = 750;

  partyStatusOf(player: PlayerThreadRow): "empty" | "nonempty" | "unknown" {
    if (player.party.length > 0) return "nonempty";
    return this.partySynced.has(player.playerId) ? "empty" : "unknown";
  }

  /** Ask the game for the player's current party and wait (bounded) for the snapshot. */
  private async refreshParty(player: PlayerThreadRow): Promise<void> {
    if (!this.capabilities.isActive("cobblemon:inspect_party") || this.sinks.size === 0) return;
    const arrived = new Promise<void>((resolve) => {
      const list = this.partyWaiters.get(player.playerId) ?? [];
      list.push(resolve);
      this.partyWaiters.set(player.playerId, list);
    });
    this.emit("cobblemon:inspect_party", { playerId: player.playerId });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      arrived,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.partyRefreshTimeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    const fresh = this.db.getPlayer(player.playerId);
    if (fresh) Object.assign(player, fresh);
  }

  private emit(capability: string, params: Record<string, unknown>): CommandMessage {
    const msg: CommandMessage = {
      type: "command",
      commandId: `cmd_${randomUUID().slice(0, 10)}`,
      capability,
      params,
    };
    for (const sink of this.sinks) sink(msg);
    return msg;
  }

  private audit(entry: EngineAuditEntry): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > 200) this.auditLog.shift();
  }

  private ensureInitialized(): void {
    const existing = this.db.getWorld(this.worldId);
    if (existing) return;

    this.db.transaction(() => {
      for (const fact of this.pack.bounds.canon.facts) {
        this.db.setFact("world", `canon.${fact.id}`, "canon", fact.statement, "story pack canon");
      }
      for (const [key, spec] of Object.entries(this.pack.bounds.statePolicy.declared)) {
        if (spec.scope === "world") {
          this.db.setFact("world", key, "declared", spec.default, "story pack default");
        }
      }
      for (const c of this.pack.cast) {
        this.db.upsertNpc({
          npcId: c.id,
          zoneId: c.homeZoneId,
          movementMode: c.movementMode,
          agenda: c.agenda,
          mood: "calm",
          beliefs: [...c.initialKnowledge],
          relationships: {},
          updatedAt: Date.now(),
        });
        for (const note of c.initialKnowledge) {
          this.db.addNpcMemory(c.id, "directive", note, null, ["initial", c.homeZoneId]);
        }
      }
      const entry = this.nodeMap.get(this.pack.manifest.entryNodeId);
      const activeNodeIds = entry ? [entry.id] : [];
      const nodeEnteredAt = entry ? { [entry.id]: 0 } : {};
      this.db.upsertWorld({
        worldId: this.worldId,
        storyId: this.pack.manifest.id,
        storyVersion: this.pack.manifest.version,
        act: entry?.act ?? 1,
        clockSec: 0,
        activeNodeIds,
        completedNodeIds: [],
        nodeEnteredAt,
        escalationTiers: {},
      });
      this.db.addChronicle(
        entry?.act ?? 1,
        "story_start",
        `Story "${this.pack.manifest.title}" opened at '${entry?.title ?? this.pack.manifest.entryNodeId}'.`,
        ["start", entry?.id ?? "entry"],
        entry?.id ?? null,
      );
    });
  }

  getWorldState() {
    return this.db.getWorld(this.worldId)!;
  }

  getActiveNodes(): PlotNode[] {
    return this.getWorldState()
      .activeNodeIds.map((id) => this.nodeMap.get(id))
      .filter((n): n is PlotNode => Boolean(n));
  }

  private ensurePlayer(playerId: string, playerName?: string): PlayerThreadRow {
    const existing = this.db.getPlayer(playerId);
    if (existing) {
      if (playerName && playerName !== existing.name) {
        existing.name = playerName;
        existing.updatedAt = Date.now();
        this.db.upsertPlayer(existing);
      }
      return existing;
    }
    const created: PlayerThreadRow = {
      playerId,
      name: playerName || playerId.slice(0, 8),
      zoneId: null,
      party: [],
      pokedexSeen: 0,
      pokedexCaught: 0,
      tags: [],
      clues: [],
      badges: [],
      advancements: [],
      craftHistory: [],
      updatedAt: Date.now(),
    };
    this.db.upsertPlayer(created);
    for (const [key, spec] of Object.entries(this.pack.bounds.statePolicy.declared)) {
      if (spec.scope === "player") {
        this.db.setFact(`player:${playerId}`, key, "declared", spec.default, "story pack default");
      }
    }
    return created;
  }

  private predicateCtx(playerId?: string): PredicateContext {
    const w = this.getWorldState();
    const completed = new Set(w.completedNodeIds);
    return {
      playerId,
      getFact: (scope, key, pid) => {
        if (scope === "world" && key === "council_resolved" && this.council) return !this.council.blocksEnding();
        if (scope === "player" && pid) {
          return this.db.getFact(`player:${pid}`, key)?.value;
        }
        return this.db.getFact("world", key)?.value;
      },
      isNodeCompleted: (id) => completed.has(id),
      playerHasTag: (pid, tag) => {
        if (!pid) return false;
        const p = this.db.getPlayer(pid);
        return Boolean(p?.tags.includes(tag) || p?.badges.includes(tag));
      },
    };
  }

  private applyStateDeltas(deltas: StateDelta[], playerId?: string): void {
    for (const delta of deltas) {
      const scope = delta.scope === "player" && playerId ? `player:${playerId}` : "world";
      const existing = this.db.getFact(scope, delta.key);
      const declared = this.pack.bounds.statePolicy.declared[delta.key];
      const kind = declared ? "declared" : "emergent";
      let nextValue: unknown = delta.value;
      if (delta.op === "increment") {
        const current = typeof existing?.value === "number" ? existing.value : 0;
        const inc = typeof delta.value === "number" ? delta.value : 1;
        nextValue = current + inc;
      } else if (delta.op === "append_unique") {
        const arr = Array.isArray(existing?.value) ? [...existing.value] : [];
        if (!arr.includes(delta.value)) arr.push(delta.value);
        nextValue = arr;
      }
      if (declared?.type === "number" && typeof nextValue === "number") {
        let clamped = nextValue;
        if (declared.min !== undefined) clamped = Math.max(declared.min, clamped);
        if (declared.max !== undefined) clamped = Math.min(declared.max, clamped);
        nextValue = clamped;
      }
      this.db.setFact(scope, delta.key, kind, nextValue, delta.reason);
    }
  }

  private executeStaticActions(actions: ActionSpec[], actorPlayerId?: string): void {
    for (const action of actions) {
      if (!this.capabilities.isActive(action.capability)) continue;
      if (action.target === "all_players") {
        const players = this.db.listPlayers();
        if (players.length === 0) {
          this.emit(action.capability, { ...action.params });
        } else {
          for (const p of players) {
            this.emit(action.capability, { ...action.params, playerId: p.playerId });
          }
        }
      } else if (action.target === "actor" && actorPlayerId) {
        this.emit(action.capability, { ...action.params, playerId: actorPlayerId });
      } else {
        this.emit(action.capability, { ...action.params });
      }
    }
  }

  /** Handles any inbound protocol message from a connected game mod adapter. */
  async handleMessage(msg: ModToGseMessage): Promise<GseToModMessage | null> {
    if (msg.type === "pong") return null;
    if (msg.type === "command_ack") {
      if (!msg.ok) {
        this.audit({
          timestamp: Date.now(),
          source: "guard",
          summary: `Command ${msg.commandId} failed on adapter: ${msg.error ?? "unknown error"}`,
        });
      }
      return null;
    }
    if (msg.type === "query_response") return null;

    if (msg.type === "hello") {
      const owner = this.db.db.prepare("SELECT world_id FROM councils_v1 LIMIT 1").get();
      if (owner && owner.world_id !== msg.worldId) throw Error("Use a separate story database per world");
      this.worldId = msg.worldId || this.worldId;
      this.ensureInitialized();
      this.capabilities.registerFromHello(msg.capabilities, msg.eventTypes);
      this.council = await Council.open(this.db, this.campaign, this.pack, msg, this.capabilities, this.llm);
      for (const p of msg.onlinePlayers) {
        const row = this.ensurePlayer(p.playerId, p.name);
        if (p.zoneId) {
          row.zoneId = p.zoneId;
          this.db.upsertPlayer(row);
        }
      }
      if (this.council) this.evaluateTransitions();
      this.stageMapDeterministically();
      this.stageAllCastDeterministically();
      for (const p of msg.onlinePlayers) {
        this.syncJournal(p.playerId);
      }
      const w = this.getWorldState();
      return {
        type: "welcome",
        protocolVersion: "1",
        storyId: this.pack.manifest.id,
        storyTitle: this.pack.manifest.title,
        act: w.act,
        activeNodeIds: w.activeNodeIds,
        activeCapabilities: this.capabilities.listActiveIds(),
      };
    }

    await this.handleEvent(msg);
    return null;
  }

  /** Pushes compiled map settings, optional Cobblemon spawn rules on handshake. */
  stageMapDeterministically(): void {
    const mapCfg = compileMapConfig(this.pack);
    if (this.capabilities.isActive("core:map_apply_settings")) {
      this.emit("core:map_apply_settings", mapCfg as unknown as Record<string, unknown>);
    }
    if (this.pack.map?.cobblemonSpawning && this.capabilities.isActive("cobblemon:apply_spawn_rules")) {
      this.emit("cobblemon:apply_spawn_rules", this.pack.map.cobblemonSpawning as unknown as Record<string, unknown>);
    }
  }

  /** Deterministically spawns/binds every cast member to their assigned zone without LLM calls. */
  stageAllCastDeterministically(): void {
    if (!this.capabilities.isActive("core:npc_spawn")) return;
    let spawned = 0;
    for (const c of this.pack.cast) {
      const state = this.db.getNpc(c.id);
      const zoneId = state?.zoneId ?? c.homeZoneId;
      const zone = this.zoneMap.get(zoneId);
      const npcRule = this.pack.map?.npcSpawning.zoneRules.find((r) => r.zoneId === zoneId);
      this.emit("core:npc_spawn", {
        actorId: c.id,
        name: c.name,
        role: c.role,
        zoneId,
        zoneName: zone?.name ?? zoneId,
        stagingHint: zone?.stagingHint ?? { kind: "near_player", radius: 14 },
        movementMode: state?.movementMode ?? c.movementMode,
        skinPreset: c.appearance.skinPreset,
        badgeColor: c.appearance.badgeColor,
        overhearRadius: c.overhearRadius,
        protected: c.protected,
        ...(npcRule?.patrolWaypoints ? { patrolWaypoints: npcRule.patrolWaypoints } : {}),
      });
      spawned++;
    }
    this.lastNpcCount = spawned;
  }

  private processCase(event: EventMessage): void {
    const update = this.council?.handle(event);
    if (!update) return;
    if (update.resolved) {
      if (this.capabilities.isActive("core:world_announce")) {
        this.emit("core:world_announce", { text: update.message, tone: "story" });
      }
      this.evaluateTransitions(event.playerId);
    }
    if (this.capabilities.isActive("core:objective_notify")) {
      for (const id of update.recipients) {
        this.emit("core:objective_notify", { playerId: id, title: this.council!.config.title, description: update.message });
      }
    }
    // A new partner or a newly unlocked ballot can change another player's objective.
    if (update.refresh) for (const p of this.db.listPlayers()) this.syncJournal(p.playerId);
  }

  /** Main event handler: deterministic rules run first; LLMs are invoked only when needed. */
  async handleEvent(event: EventMessage): Promise<void> {
    const player = event.playerId ? this.ensurePlayer(event.playerId, event.playerName) : undefined;
    const w = this.getWorldState();

    if (event.eventType.startsWith("council.")) {
      if (!player) return;
      if (!this.council && this.capabilities.isActive("core:objective_notify")) {
        this.emit("core:objective_notify", { playerId: player.playerId, title: "Council",
          description: "Enable a campaign with --campaign <config>." });
      }
      this.processCase(event);
      return;
    }
    if (event.eventType !== "npc.interact") this.processCase(event);
    switch (event.eventType) {
      case "player.join": {
        if (player) {
          this.syncJournal(player.playerId);
          if (this.capabilities.isActive("cobblemon:inspect_party")) {
            this.emit("cobblemon:inspect_party", { playerId: player.playerId });
          }
          const entry = this.getActiveNodes()[0];
          if (entry?.objectives[0] && this.capabilities.isActive("core:objective_notify")) {
            this.emit("core:objective_notify", {
              playerId: player.playerId,
              title: entry.objectives[0].title,
              description: entry.objectives[0].description,
            });
          }
          this.syncObjectiveWaypoint(player.playerId);
        }
        return;
      }

      case "player.leave": {
        if (player) this.locks.releasePlayer(player.playerId);
        return;
      }

      case "player.enter_zone": {
        const zoneId = event.zoneId ?? (typeof event.payload.zoneId === "string" ? event.payload.zoneId : undefined);
        if (player && zoneId) {
          player.zoneId = zoneId;
          const tag = `visited:${zoneId}`;
          if (!player.tags.includes(tag)) player.tags.push(tag);
          player.updatedAt = Date.now();
          this.db.upsertPlayer(player);
          this.db.setFact(`player:${player.playerId}`, `emergent.last_zone`, "emergent", zoneId, "zone entered");
          this.evaluateTransitions(player.playerId);
          this.syncJournal(player.playerId);
        }
        return;
      }

      case "cobblemon:party_snapshot": {
        if (player) {
          if (Array.isArray(event.payload.party)) {
            player.party = event.payload.party as PlayerThreadRow["party"];
            this.partySynced.add(player.playerId);
          }
          if (typeof event.payload.pokedexSeen === "number") player.pokedexSeen = event.payload.pokedexSeen;
          if (typeof event.payload.pokedexCaught === "number") player.pokedexCaught = event.payload.pokedexCaught;
          player.updatedAt = Date.now();
          this.db.upsertPlayer(player);
          this.evaluateTransitions(player.playerId);
        }
        for (const wake of this.partyWaiters.get(event.playerId ?? "") ?? []) wake();
        if (event.playerId) this.partyWaiters.delete(event.playerId);
        return;
      }

      case "cobblemon:pokemon_captured": {
        if (player) {
          const species = String(event.payload.species ?? "unknown");
          const level = Number(event.payload.level ?? 1);
          const storyTag = typeof event.payload.storyTag === "string" ? event.payload.storyTag : undefined;
          player.pokedexCaught = Math.max(player.pokedexCaught + 1, player.party.length + 1);
          player.party = [
            ...player.party.slice(0, 5),
            {
              species,
              level,
              types: Array.isArray(event.payload.types) ? (event.payload.types as string[]) : [],
              hpRatio: 1,
            },
          ];
          const tag = `captured:${species.toLowerCase()}`;
          if (!player.tags.includes(tag)) player.tags.push(tag);
          if (storyTag && !player.tags.includes(`story_capture:${storyTag}`)) {
            player.tags.push(`story_capture:${storyTag}`);
          }
          player.updatedAt = Date.now();
          this.db.upsertPlayer(player);
          const prev = Number(this.db.getFact(`player:${player.playerId}`, "captures")?.value ?? 0);
          this.db.setFact(`player:${player.playerId}`, "captures", "declared", prev + 1, `captured ${species}`);
          this.db.addChronicle(
            w.act,
            "capture",
            `${player.name} caught ${species} (Lv.${level})${storyTag ? ` [${storyTag}]` : ""}.`,
            ["capture", species.toLowerCase(), ...(storyTag ? [storyTag] : [])],
            w.activeNodeIds[0] ?? null,
            [player.playerId],
          );
          this.evaluateTransitions(player.playerId);
          this.syncJournal(player.playerId);
        }
        return;
      }

      case "cobblemon:pokemon_evolved":
      case "cobblemon:level_up":
      case "cobblemon:pokedex_updated": {
        if (player) {
          if (typeof event.payload.pokedexCaught === "number") player.pokedexCaught = event.payload.pokedexCaught;
          if (typeof event.payload.pokedexSeen === "number") player.pokedexSeen = event.payload.pokedexSeen;
          const species = String(event.payload.species ?? "unknown");
          if (event.eventType === "cobblemon:pokemon_evolved") {
            player.tags = [...new Set([...player.tags, `evolved:${species.toLowerCase()}`])];
            this.db.addChronicle(w.act, "evolution", `${player.name}'s Pokémon evolved into ${species}.`, ["evolution", species.toLowerCase()], null, [player.playerId]);
          }
          player.updatedAt = Date.now();
          this.db.upsertPlayer(player);
          this.evaluateTransitions(player.playerId);
        }
        return;
      }

      case "cobblemon:battle_victory":
      case "cobblemon:battle_lost":
      case "cobblemon:battle_fled": {
        if (player) {
          const actorId = event.actorId ?? (typeof event.payload.actorId === "string" ? event.payload.actorId : undefined);
          const npc = actorId ? this.castMap.get(actorId) : undefined;
          const won = event.eventType === "cobblemon:battle_victory";
          if (actorId && npc) {
            this.db.addNpcMemory(
              actorId,
              "witnessed",
              `${player.name} ${won ? "defeated" : event.eventType === "cobblemon:battle_lost" ? "lost to" : "fled from"} ${npc.name} in battle.`,
              player.playerId,
              ["battle", event.eventType],
            );
          }
          if (won && actorId) {
            this.db.setFact(`player:${player.playerId}`, `defeated_${actorId}`, "emergent", true, "battle victory");
            if (npc?.trainerProfile?.badgeId) {
              const badgeId = npc.trainerProfile.badgeId;
              if (!player.badges.includes(badgeId)) player.badges.push(badgeId);
              const badgeCount = player.badges.length;
              this.db.setFact(`player:${player.playerId}`, "badges_count", "declared", badgeCount, `earned ${badgeId}`);
              const globalBadges = Math.max(Number(this.db.getFact("world", "badges_count")?.value ?? 0), badgeCount);
              this.db.setFact("world", "badges_count", "declared", globalBadges, `${player.name} earned ${badgeId}`);
              if (this.pack.bounds.statePolicy.declared[badgeId]) {
                this.db.setFact("world", badgeId, "declared", true, `${player.name} defeated ${npc.name}`);
              }
              this.emit("core:world_announce", {
                text: `${player.name} earned the ${badgeId.replace(/_/g, " ")} from ${npc.name}!`,
                tone: "victory",
              });
            }
            this.db.addChronicle(
              w.act,
              "battle_victory",
              `${player.name} defeated ${npc?.name ?? actorId}.`,
              ["battle", "victory", actorId],
              w.activeNodeIds[0] ?? null,
              [player.playerId],
            );
          } else {
            this.db.addChronicle(
              w.act,
              event.eventType,
              `${player.name} ${event.eventType === "cobblemon:battle_lost" ? "fell against" : "retreated from"} ${npc?.name ?? actorId ?? "a battle"}.`,
              ["battle", event.eventType, ...(actorId ? [actorId] : [])],
              w.activeNodeIds[0] ?? null,
              [player.playerId],
            );
            this.scheduleMacro(`battle_lost:${actorId ?? "unknown"}`);
          }
          player.updatedAt = Date.now();
          this.db.upsertPlayer(player);
          this.evaluateTransitions(player.playerId);
          this.syncJournal(player.playerId);
        }
        return;
      }

      case "npc.interact":
      case "dialogue.choice":
      case "dialogue.free_text": {
        if (!player || !event.actorId) return;
        const inputKind =
          event.eventType === "npc.interact"
            ? "interact"
            : event.eventType === "dialogue.choice"
              ? "choice"
              : "free_text";
        const playerInput =
          typeof event.payload.text === "string"
            ? event.payload.text
            : typeof event.payload.label === "string"
              ? event.payload.label
              : "hello";
        const choiceId = typeof event.payload.choiceId === "string" ? event.payload.choiceId : undefined;
        await this.handleNpcTurn(player, event.actorId, inputKind, playerInput, choiceId, event.nearbyPlayerIds, event);
        return;
      }

      case "dialogue.close": {
        if (player && event.actorId) {
          this.locks.release(event.actorId, player.playerId);
        }
        return;
      }

      case "core:advancement": {
        if (player) {
          const id = typeof event.payload.advancementId === "string" ? event.payload.advancementId.trim() : "";
          if (id) {
            const title = typeof event.payload.title === "string" && event.payload.title.trim()
              ? event.payload.title.trim()
              : id;
            const known = player.advancements.find((a) => a.id === id);
            if (!known) {
              player.advancements = [...player.advancements, { id, title, at: Date.now() }].slice(-64);
            } else if (known.title !== title) {
              known.title = title;
            }
            player.updatedAt = Date.now();
            this.db.upsertPlayer(player);
          }
        }
        return;
      }

      case "core:item_crafted": {
        if (player) {
          const itemId = typeof event.payload.itemId === "string" ? event.payload.itemId.trim() : "";
          if (itemId) {
            const count = Math.max(1, Math.min(64, Math.floor(Number(event.payload.count ?? 1)) || 1));
            const now = Date.now();
            const prev = player.craftHistory.find((c) => c.itemId === itemId);
            const rest = player.craftHistory.filter((c) => c.itemId !== itemId);
            player.craftHistory = [{ itemId, count: (prev?.count ?? 0) + count, lastAt: now }, ...rest].slice(0, 32);
            player.updatedAt = now;
            this.db.upsertPlayer(player);
          }
        }
        return;
      }

      default: {
        this.audit({
          timestamp: Date.now(),
          source: "deterministic",
          summary: `Recorded custom event '${event.eventType}'`,
        });
        this.evaluateTransitions(player?.playerId);
      }
    }
  }

  private async handleNpcTurn(
    player: PlayerThreadRow,
    actorId: string,
    inputKind: "interact" | "choice" | "free_text",
    playerInput: string,
    choiceId: string | undefined,
    nearbyPlayerIds: string[],
    event: EventMessage,
  ): Promise<void> {
    const previous = this.npcTurnTails.get(actorId);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    this.npcTurnTails.set(actorId, tail);
    try {
      if (previous) await previous;
      await this.handleNpcTurnSerial(player, actorId, inputKind, playerInput, choiceId, nearbyPlayerIds, event);
    } finally {
      if (this.npcTurnTails.get(actorId) === tail) this.npcTurnTails.delete(actorId);
      release();
    }
  }

  private async handleNpcTurnSerial(
    player: PlayerThreadRow,
    actorId: string,
    inputKind: "interact" | "choice" | "free_text",
    playerInput: string,
    choiceId: string | undefined,
    nearbyPlayerIds: string[],
    event: EventMessage,
  ): Promise<void> {
    const npcSpec = this.castMap.get(actorId);
    const npcState = this.db.getNpc(actorId);
    if (!npcSpec || !npcState) {
      this.emit("core:dialogue_open", {
        playerId: player.playerId,
        actorId,
        npcName: actorId,
        npcRole: "Stranger",
        skinPreset: "warden",
        badgeColor: "#94a3b8",
        text: "They seem lost in thought.",
        tone: "calm",
        choices: [{ id: "goodbye", label: "Leave" }],
        allowFreeText: false,
      });
      return;
    }

    // Enforce single active conversation per NPC so memory stays strictly linear
    const lock = this.locks.acquire(actorId, player.playerId);
    if (!lock.acquired) {
      const holder = lock.holder ? this.db.getPlayer(lock.holder)?.name ?? "another trainer" : "someone else";
      this.emit("core:dialogue_open", {
        playerId: player.playerId,
        actorId,
        npcName: npcSpec.name,
        npcRole: npcSpec.role,
        skinPreset: npcSpec.appearance.skinPreset,
        badgeColor: npcSpec.appearance.badgeColor,
        text: `${npcSpec.name} is speaking with ${holder} right now. Hang nearby to listen in, or try again in a moment.`,
        tone: "busy",
        choices: [{ id: "goodbye", label: "Step back" }],
        allowFreeText: false,
      });
      return;
    }

    if (inputKind === "interact") this.processCase(event);
    await this.responderPool.run(async () => {
      const currentPlayer = this.db.getPlayer(player.playerId);
      if (currentPlayer) Object.assign(player, currentPlayer);
      const currentNpc = this.db.getNpc(actorId);
      if (currentNpc) Object.assign(npcState, currentNpc);
      const activeNodes = this.getActiveNodes();
      const queryText = `${npcSpec.name} ${playerInput} ${activeNodes.map((n) => n.title).join(" ")}`;
      const npcMemory = this.retriever.searchNpcMemory(actorId, queryText, 8);
      const chronicle = this.retriever.searchChronicle({
        text: queryText,
        tags: [actorId, player.zoneId ?? "", ...activeNodes.map((n) => n.id)].filter(Boolean),
        limit: 5,
      });
      const worldFacts = this.db
        .listFacts("world")
        .filter((f) => f.kind !== "canon")
        .map((f) => ({ key: f.key, kind: f.kind, value: f.value }));
      const relationship = npcState.relationships[player.playerId] ?? 0;

      if (inputKind === "interact") await this.refreshParty(player);
      const partyStatus = this.partyStatusOf(player);
      const remote = this.llm.config.macro.provider !== "mock" || this.llm.config.micro.provider !== "mock";
      const topic = intent(choiceId ?? playerInput);
      const microContext = {
        partyStatus,
        pack: this.pack,
        npcSpec,
        npcState: { ...npcState, relationships: {} },
        player: remote ? aliasPlayer(player, "traveller") : player,
        activeNodes,
        inputKind,
        playerInput: remote ? topic : playerInput,
        choiceId: remote ? (choiceId ? topic : undefined) : choiceId,
        npcMemory: remote ? [] : npcMemory.filter(m => m.playerId === player.playerId),
        chronicle: remote ? [] : chronicle,
        worldFacts: remote ? [] : worldFacts,
        capabilities: this.capabilities.promptCatalog(),
        relationship,
      };
      const { output: draft, source } = await this.llm.runMicro(microContext);

      const beatBucket = `beat:${activeNodes[0]?.id ?? "free"}`;
      const maxPartyLevel = player.party.reduce((m, p) => Math.max(m, p.level), 0);
      const review = await this.llm.reviewNpcActions(microContext, draft.proposedCommands);
      const hydrationRejected: typeof review.rejected = [];
      const hydratedCommands = review.approved.flatMap((command) => {
        const allowed = command.capability === "cobblemon:heal_party" ? topic === "heal"
          : command.capability === "cobblemon:start_trainer_battle" && ["challenge", "battle"].includes(topic);
        const hydrated = allowed ? hydrateNpcCommands(npcSpec, player, [command]) : [];
        if (hydrated.length === 0) {
          hydrationRejected.push({ kind: "command", item: command, reason: "This NPC cannot perform that action." });
        }
        return hydrated;
      });
      const guarded = this.guard.validate({
        beatBucket,
        playerId: player.playerId,
        maxPartyLevel: maxPartyLevel || undefined,
        partyStatus,
        activeNodes,
        deltas: draft.stateDeltas,
        commands: hydratedCommands,
      });
      const rejected = [...review.rejected, ...hydrationRejected, ...guarded.rejected];
      const output = rejected.length > 0
        ? await this.llm.respondToActionFeedback(microContext, draft, rejected, guarded.approvedCommands)
        : draft;

      this.db.transaction(() => {
        if (!rejected.some((r) => r.kind === "command")) {
          this.applyStateDeltas(guarded.approvedDeltas, player.playerId);
        }
        const freshNpc = this.db.getNpc(actorId)!;
        const nextRel = Math.max(-5, Math.min(10, (freshNpc.relationships[player.playerId] ?? 0) + output.relationshipDelta));
        freshNpc.relationships[player.playerId] = nextRel;
        freshNpc.mood = output.tone;
        freshNpc.updatedAt = Date.now();
        this.db.upsertNpc(freshNpc);
        this.db.addNpcMemory(actorId, "conversation", output.memoryNote, player.playerId, [player.name, inputKind, actorId]);
      });

      this.audit({
        timestamp: Date.now(),
        source: "micro",
        summary: `[${source}] ${actorId} <-> ${player.name}: "${output.spokenText.slice(0, 72)}"`,
        rejected: rejected.map((r) => ({ kind: r.kind, reason: r.reason })),
      });

      // Dispatch dialogue UI first, then approved side-effect commands
      if (output.endConversation) {
        this.emit("core:dialogue_update", {
          playerId: player.playerId,
          actorId,
          npcName: npcSpec.name,
          npcRole: npcSpec.role,
          skinPreset: npcSpec.appearance.skinPreset,
          badgeColor: npcSpec.appearance.badgeColor,
          text: output.spokenText,
          tone: output.tone,
          choices: [],
          allowFreeText: false,
        });
        this.emit("core:dialogue_close", { playerId: player.playerId, actorId, reason: "ended" });
        this.locks.release(actorId, player.playerId);
      } else {
        const cap = inputKind === "interact" ? "core:dialogue_open" : "core:dialogue_update";
        this.emit(cap, {
          playerId: player.playerId,
          actorId,
          npcName: npcSpec.name,
          npcRole: npcSpec.role,
          skinPreset: npcSpec.appearance.skinPreset,
          badgeColor: npcSpec.appearance.badgeColor,
          text: output.spokenText,
          tone: output.tone,
          choices: output.choices,
          allowFreeText: true,
        });
      }

      for (const cmd of guarded.approvedCommands) {
        const params = { ...cmd.params };
        if (!params.playerId && (cmd.capability.includes("player") || cmd.capability.includes("heal") || cmd.capability.includes("give") || cmd.capability.includes("battle"))) {
          params.playerId = player.playerId;
        }
        this.emit(cmd.capability, params);
      }

      // Broadcast overhearing to nearby players
      const listeners = nearbyPlayerIds.filter((id) => id !== player.playerId);
      if (listeners.length > 0 && this.capabilities.isActive("core:overhear_notify")) {
        const excerpt = `${npcSpec.name} (to ${player.name}): "${output.spokenText.slice(0, 120)}"`;
        this.emit("core:overhear_notify", {
          playerIds: listeners,
          actorId,
          npcName: npcSpec.name,
          excerpt,
        });
        this.db.addNpcMemory(
          actorId,
          "overheard",
          `${listeners.length} nearby trainer(s) overheard ${npcSpec.name} telling ${player.name}: ${output.spokenText.slice(0, 90)}`,
          null,
          ["overheard", ...listeners],
        );
      }

      this.evaluateTransitions(player.playerId);
      this.syncJournal(player.playerId);
    });
  }

  /** Evaluates deterministic outcome predicates on active nodes and advances the plot graph. */
  evaluateTransitions(playerId?: string): string[] {
    const transitioned: string[] = [];
    let guard = 0;
    while (guard++ < 8) {
      const w = this.getWorldState();
      const ctx = this.predicateCtx(playerId);
      let advanced = false;

      for (const nodeId of [...w.activeNodeIds]) {
        const node = this.nodeMap.get(nodeId);
        if (!node || node.isEnding) continue;
        const matched = node.outcomes.find((o) =>
          o.condition && evaluatePredicate(o.condition, ctx));
        if (matched && !this.endingLocked(matched)) {
          this.completeOutcome(node, matched, playerId);
          transitioned.push(`${node.id}:${matched.id}`);
          advanced = true;
          break;
        }
      }
      if (!advanced) break;
    }
    return transitioned;
  }

  private endingLocked(outcome: OutcomeSpec): boolean {
    return outcome.nextNodeIds.some(id => this.nodeMap.get(id)?.isEnding) && (this.council?.blocksEnding() ?? !!this.campaign);
  }

  completeOutcome(node: PlotNode, outcome: OutcomeSpec, playerId?: string): void {
    // Both automatic predicates and director proposals converge here.
    if (this.endingLocked(outcome)) return;
    const w = this.getWorldState();
    const nextActive = w.activeNodeIds.filter((id) => id !== node.id);
    const completed = w.completedNodeIds.includes(node.id)
      ? w.completedNodeIds
      : [...w.completedNodeIds, node.id];
    const enteredAt = { ...w.nodeEnteredAt };
    let maxAct = w.act;

    const newlyEntered: PlotNode[] = [];
    for (const nextId of outcome.nextNodeIds) {
      const nextNode = this.nodeMap.get(nextId);
      if (!nextNode) continue;
      if (nextId === node.id && node.allowRetryCycle) {
        if (!nextActive.includes(nextId)) nextActive.push(nextId);
        enteredAt[nextId] = w.clockSec;
        continue;
      }
      if (!completed.includes(nextId) && !nextActive.includes(nextId)) {
        nextActive.push(nextId);
        enteredAt[nextId] = w.clockSec;
        maxAct = Math.max(maxAct, nextNode.act);
        newlyEntered.push(nextNode);
      }
    }

    this.db.transaction(() => {
      this.applyStateDeltas(outcome.stateDeltas, playerId);
      this.db.upsertWorld({
        ...w,
        act: maxAct,
        activeNodeIds: nextActive,
        completedNodeIds: completed,
        nodeEnteredAt: enteredAt,
      });
      this.db.addChronicle(
        maxAct,
        "plot_outcome",
        outcome.summaryTemplate,
        ["plot", node.id, outcome.id],
        node.id,
        playerId ? [playerId] : [],
      );
    });

    this.audit({
      timestamp: Date.now(),
      source: "deterministic",
      summary: `Plot transition ${node.id} --(${outcome.id})--> [${outcome.nextNodeIds.join(", ")}]`,
    });

    this.executeStaticActions(outcome.actions, playerId);
    for (const nextNode of newlyEntered) {
      this.executeStaticActions(nextNode.entryActions, playerId);
      if (nextNode.objectives[0] && this.capabilities.isActive("core:objective_notify")) {
        for (const p of this.db.listPlayers()) {
          this.emit("core:objective_notify", {
            playerId: p.playerId,
            title: nextNode.objectives[0].title,
            description: nextNode.objectives[0].description,
          });
        }
      }
      this.scheduleMacro(`node_entered:${nextNode.id}`);
    }

    for (const p of this.db.listPlayers()) {
      this.syncJournal(p.playerId);
    }

    const updatedActive = this.getActiveNodes();
    if (updatedActive.length > 0 && updatedActive.every((n) => n.isEnding)) {
      if (this.capabilities.isActive("core:waypoint_clear")) {
        for (const p of this.db.listPlayers()) {
          this.emit("core:waypoint_clear", { playerId: p.playerId });
        }
      }
    } else if (newlyEntered.length > 0) {
      for (const p of this.db.listPlayers()) {
        this.syncObjectiveWaypoint(p.playerId, newlyEntered);
      }
    }
  }

  private syncObjectiveWaypoint(playerId: string, preferredNodes?: PlotNode[]): void {
    if (!this.capabilities.isActive("core:waypoint_set")) return;
    const candidates = preferredNodes ?? this.getActiveNodes();
    const obj = candidates
      .flatMap((n) => n.objectives)
      .find((o) => Boolean(o.zoneId || o.actorId));
    if (!obj) return;
    const zoneId =
      obj.zoneId ??
      (obj.actorId
        ? (this.db.getNpc(obj.actorId)?.zoneId ?? this.castMap.get(obj.actorId)?.homeZoneId)
        : undefined);
    if (!zoneId) return;
    this.emit("core:waypoint_set", {
      playerId,
      zoneId,
      label: obj.title,
      ...(obj.actorId ? { actorId: obj.actorId } : {}),
    });
  }

  /** Advances the world clock (seconds) and triggers forced-node convergence escalations when players drift. */
  async advanceClock(deltaSec: number): Promise<void> {
    const w = this.getWorldState();
    const nextClock = w.clockSec + Math.max(0, Math.floor(deltaSec));
    const escalationTiers = { ...w.escalationTiers };
    const rules = this.pack.bounds.convergence.escalationRules;
    let triggerDirective: string | undefined;
    let triggerNodeId: string | undefined;

    for (const nodeId of w.activeNodeIds) {
      const node = this.nodeMap.get(nodeId);
      if (!node || node.mode !== "forced" || node.isEnding) continue;
      const enteredAt = w.nodeEnteredAt[nodeId] ?? nextClock;
      const elapsed = nextClock - enteredAt;
      const currentTier = escalationTiers[nodeId] ?? 0;
      for (const rule of rules) {
        if (rule.tier > currentTier && rule.tier <= this.pack.bounds.convergence.maxEscalationTier && elapsed >= rule.afterSec) {
          escalationTiers[nodeId] = rule.tier;
          triggerDirective = rule.directive;
          triggerNodeId = nodeId;
          break;
        }
      }
    }

    this.db.upsertWorld({ ...w, clockSec: nextClock, escalationTiers });
    if (triggerDirective && triggerNodeId) {
      await this.runMacroNow(`forced_drift:${triggerNodeId}`, triggerDirective);
    }
  }

  private scheduleMacro(trigger: string, escalationDirective?: string): void {
    if (this.macroInFlight) return;
    this.lastMacroPromise = this.runMacroNow(trigger, escalationDirective).catch(() => {});
  }

  async flushMacro(): Promise<void> {
    if (this.lastMacroPromise) await this.lastMacroPromise;
  }

  async runMacroNow(trigger: string, escalationDirective?: string): Promise<void> {
    if (this.macroInFlight) return;
    this.macroInFlight = true;
    try {
      const w = this.getWorldState();
      const activeNodes = this.getActiveNodes();
      const npcs = this.db.listNpcs();
      const players = this.db.listPlayers();
      const worldFacts = this.db
        .listFacts("world")
        .filter((f) => f.kind !== "canon")
        .map((f) => ({ key: f.key, kind: f.kind, value: f.value }));

      const { output, source } = await this.llm.runMacro({
        pack: this.pack,
        act: w.act,
        trigger: trigger.split(":")[0]!,
        activeNodes,
        completedNodeIds: w.completedNodeIds,
        worldFacts: worldFacts.filter(f => typeof f.value === "number" || typeof f.value === "boolean"),
        npcs: npcs.map(n => ({ ...n, relationships: {} })),
        players: players.map((p, i) => aliasPlayer(p, "traveller_" + i)),
        chronicle: [],
        capabilities: this.capabilities.promptCatalog(),
        escalationDirective,
      });

      const beatBucket = `beat:${activeNodes[0]?.id ?? "macro"}`;
      const guarded = this.guard.validate({
        beatBucket,
        activeNodes,
        deltas: output.stateDeltas,
        commands: output.proposedCommands.filter(c => c.capability === "core:world_announce"),
        outcomes: output.plotOutcomes,
      });

      this.db.transaction(() => {
        this.applyStateDeltas(guarded.approvedDeltas);
        for (const upd of output.npcUpdates) {
          const npc = this.db.getNpc(upd.npcId);
          if (!npc) continue;
          if (upd.agenda) npc.agenda = upd.agenda;
          if (upd.mood) npc.mood = upd.mood;
          if (upd.zoneId && this.zoneMap.has(upd.zoneId)) {
            npc.zoneId = upd.zoneId;
            if (this.capabilities.isActive("core:npc_assign_zone")) {
              this.emit("core:npc_assign_zone", {
                actorId: npc.npcId,
                zoneId: upd.zoneId,
                movementMode: upd.movementMode ?? npc.movementMode,
              });
            }
          }
          if (upd.movementMode) npc.movementMode = upd.movementMode;
          if (upd.knowledgeNote) {
            npc.beliefs = [...npc.beliefs.slice(-15), upd.knowledgeNote];
            this.db.addNpcMemory(npc.npcId, "directive", upd.knowledgeNote, null, ["macro", trigger]);
          }
          npc.updatedAt = Date.now();
          this.db.upsertNpc(npc);
        }
        if (output.chronicleEntry) {
          this.db.addChronicle(w.act, "macro", output.chronicleEntry, ["macro", trigger], activeNodes[0]?.id ?? null);
        }
      });

      for (const cmd of guarded.approvedCommands) {
        this.emit(cmd.capability, cmd.params);
      }

      for (const prop of guarded.approvedOutcomes) {
        const node = this.nodeMap.get(prop.nodeId);
        const outcome = node?.outcomes.find((o) => o.id === prop.outcomeId);
        if (node && outcome) this.completeOutcome(node, outcome);
      }

      this.audit({
        timestamp: Date.now(),
        source: "macro",
        summary: `[${source}] Macro(${trigger}): ${output.reasoning.slice(0, 96)}`,
        rejected: guarded.rejected.map((r) => ({ kind: r.kind, reason: r.reason })),
      });
    } finally {
      this.macroInFlight = false;
    }
  }

  syncJournal(playerId: string): void {
    if (!this.capabilities.isActive("core:journal_sync")) return;
    const player = this.db.getPlayer(playerId);
    if (!player) return;
    const w = this.getWorldState();
    const activeNodes = this.getActiveNodes();
    const objectives = activeNodes.flatMap((n) =>
      n.objectives.map((o) => ({
        id: o.id,
        title: o.title,
        description: o.description,
        scope: o.scope,
        ...(o.zoneId ? { zoneId: o.zoneId } : {}),
        ...(o.actorId ? { actorId: o.actorId } : {}),
      })),
    );
    const own = this.council?.objective(playerId);
    if (own) {
      if (this.council?.read().result !== undefined) objectives.push(own);
      else objectives.unshift(own);
    }
    const chronicle = [...(this.council?.notes(playerId) ?? []), ...this.db.recentChronicle(8).map(c => c.summary)];
    const npcs = this.db.listNpcs().map((n) => {
      const spec = this.castMap.get(n.npcId);
      return {
        npcId: n.npcId,
        name: spec?.name ?? n.npcId,
        role: spec?.role ?? "",
        zoneId: n.zoneId,
        mood: n.mood,
        relationship: n.relationships[playerId] ?? 0,
        skinPreset: spec?.appearance.skinPreset ?? "warden",
        badgeColor: spec?.appearance.badgeColor ?? "#E0A43B",
      };
    });
    this.emit("core:journal_sync", {
      playerId,
      storyTitle: this.pack.manifest.title,
      act: w.act,
      activeNodeIds: w.activeNodeIds,
      objectives,
      milestones: player.badges,
      chronicle,
      npcs,
    });
  }

  statusSnapshot() {
    const w = this.getWorldState();
    return {
      storyId: this.pack.manifest.id,
      storyTitle: this.pack.manifest.title,
      version: this.pack.manifest.version,
      act: w.act,
      clockSec: w.clockSec,
      activeNodeIds: w.activeNodeIds,
      completedNodeIds: w.completedNodeIds,
      escalationTiers: w.escalationTiers,
      activeCapabilities: this.capabilities.listActiveIds(),
      players: this.db.listPlayers().length,
      npcs: this.db.listNpcs().length,
      stagedNpcs: this.lastNpcCount,
      emergentKeys: this.db.countEmergentKeys(),
      responderActive: this.responderPool.activeCount,
      auditTail: this.auditLog.slice(-10),
    };
  }
}
