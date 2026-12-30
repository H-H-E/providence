import { Council } from "../campaigns/council.js";
import type { Campaign } from "../campaigns/adapt.js";
import { randomUUID } from "node:crypto";
import type { ActionSpec, CastMember, DeclaredVar, EventBinding, Lead, OutcomeSpec, PlotNode, StateDelta, StoryPack } from "../schema/story-pack.js";
import type { ProposedCommand } from "../schema/agent-io.js";
import type { CommandMessage, EventMessage, ModToGseMessage, GseToModMessage } from "../schema/protocol.js";
import { GseDatabase, type CaseRow, type NpcStateRow, type PlayerThreadRow } from "../memory/database.js";
import { HybridRetriever } from "../memory/retriever.js";
import { LlmClient } from "../llm/provider.js";
import { BoundsGuard } from "./bounds-guard.js";
import { CapabilityRegistry } from "./capability-registry.js";
import { NpcLockManager, ResponderPool } from "./npc-lock.js";
import { evaluatePredicate, type PredicateContext } from "./predicates.js";
import { compileMapConfig, compileShopsConfig } from "../tools/map-tools.js";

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

type BindingScalar = string | number | boolean;

function bindingScalarMatches(actual: unknown, expected: BindingScalar): boolean {
  if (actual === expected) return true;
  if (typeof actual === "number" && typeof expected === "string") {
    if (expected.trim() === "") return false;
    const n = Number(expected);
    return Number.isFinite(n) && n === actual;
  }
  if (typeof actual === "string" && typeof expected === "number") {
    if (actual.trim() === "") return false;
    const n = Number(actual);
    return Number.isFinite(n) && n === expected;
  }
  return false;
}

function eventBindingMatches(binding: EventBinding, subject: Record<string, unknown>): boolean {
  if (!binding.match) return true;
  return Object.entries(binding.match).every(([key, expected]) => {
    const actual = subject[key];
    if (Array.isArray(expected)) {
      return expected.some((candidate) => bindingScalarMatches(actual, candidate));
    }
    return bindingScalarMatches(actual, expected);
  });
}

function coerceBindingValue(
  value: unknown,
  declared: DeclaredVar,
): { ok: true; value: BindingScalar } | { ok: false } {
  switch (declared.type) {
    case "boolean":
      if (typeof value === "boolean") return { ok: true, value };
      if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (normalized === "true") return { ok: true, value: true };
        if (normalized === "false") return { ok: true, value: false };
      }
      if (value === 1 || value === 0) return { ok: true, value: value === 1 };
      return { ok: false };
    case "number": {
      if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value };
      if (typeof value === "string" && value.trim() !== "") {
        const n = Number(value);
        if (Number.isFinite(n)) return { ok: true, value: n };
      }
      return { ok: false };
    }
    case "string":
      if (typeof value === "string") return { ok: true, value };
      if (typeof value === "number" || typeof value === "boolean") return { ok: true, value: String(value) };
      return { ok: false };
    case "enum":
      if (typeof value === "string" && declared.values?.includes(value)) return { ok: true, value };
      return { ok: false };
  }
}

function resolveBindingSetValue(
  raw: BindingScalar | undefined,
  declared: DeclaredVar,
  subject: Record<string, unknown>,
): { ok: true; value: BindingScalar } | { ok: false } {
  if (raw === undefined) return coerceBindingValue(true, declared);
  if (typeof raw === "string" && raw.startsWith("$payload.")) {
    const path = raw.slice("$payload.".length).split(".").filter(Boolean);
    let current: unknown = subject;
    for (const segment of path) {
      if (!current || typeof current !== "object" || Array.isArray(current)) {
        current = undefined;
        break;
      }
      const record = current as Record<string, unknown>;
      if (!(segment in record)) {
        current = undefined;
        break;
      }
      current = record[segment];
    }
    if (current === undefined || current === null) return { ok: false };
    return coerceBindingValue(current, declared);
  }
  return coerceBindingValue(raw, declared);
}

function sanitizeStatKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64)
    .replace(/^_+|_+$/g, "");
}

function parseStatNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Deterministically hydrates NPC-initiated commands with authoritative pack data
 * (trainer roster/scaling, shop IDs, actorId, playerId) before BoundsGuard runs,
 * so lightweight models cannot break battles or shops with hallucinated params.
 */
export function hydrateNpcCommands(
  npcSpec: CastMember,
  player: Pick<PlayerThreadRow, "playerId">,
  commands: ProposedCommand[],
): ProposedCommand[] {
  const out: ProposedCommand[] = [];
  for (const cmd of commands) {
    const params: Record<string, unknown> = { ...cmd.params };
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
    if (cmd.capability === "shop:open_shop") {
      if (!npcSpec.shopId) continue;
      out.push({
        capability: cmd.capability,
        params: {
          playerId: player.playerId,
          shopId: npcSpec.shopId,
          actorId: npcSpec.id,
          shopkeeperName: npcSpec.name,
        },
      });
      continue;
    }
    if (
      !params.playerId &&
      ["player", "heal", "give", "item", "currency", "balance", "battle", "waypoint_set"].some((hint) =>
        cmd.capability.includes(hint),
      )
    ) {
      params.playerId = player.playerId;
    }
    out.push({ capability: cmd.capability, params });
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

  /** Additive (no campaign) mode uses case-scoped state and leads; campaign mode keeps the legacy council path. */
  private isAdditive(): boolean {
    return !this.campaign;
  }

  caseWorldId(caseId: string): string {
    return `case:${caseId}`;
  }

  worldScope(caseId?: string): string {
    return caseId ? `case:${caseId}:world` : "world";
  }

  playerScope(caseId: string | undefined, playerId: string): string {
    return caseId ? `case:${caseId}:player:${playerId}` : `player:${playerId}`;
  }

  npcKey(caseId: string | undefined, actorId: string): string {
    return caseId ? `case:${caseId}:${actorId}` : actorId;
  }

  private currentCase(playerId?: string): CaseRow | undefined {
    if (!this.isAdditive() || !playerId) return undefined;
    return this.db.findOpenCaseForPlayer(this.worldId, playerId) ?? undefined;
  }

  private currentCaseId(playerId?: string): string | undefined {
    return this.currentCase(playerId)?.caseId;
  }

  private seedNpcFor(c: CastMember, caseId?: string): void {
    const key = this.npcKey(caseId, c.id);
    this.db.upsertNpc({
      npcId: key,
      zoneId: c.homeZoneId,
      movementMode: c.movementMode,
      agenda: c.agenda,
      mood: "calm",
      beliefs: [...c.initialKnowledge],
      relationships: {},
      updatedAt: Date.now(),
    });
    for (const note of c.initialKnowledge) {
      this.db.addNpcMemory(key, "directive", note, null, ["initial", c.homeZoneId]);
    }
  }

  private seedDeclaredWorldFacts(caseId?: string): void {
    const scope = this.worldScope(caseId);
    for (const fact of this.pack.bounds.canon.facts) {
      this.db.setFact(scope, `canon.${fact.id}`, "canon", fact.statement, "story pack canon");
    }
    for (const [key, spec] of Object.entries(this.pack.bounds.statePolicy.declared)) {
      if (spec.scope === "world") {
        this.db.setFact(scope, key, "declared", spec.default, "story pack default");
      }
    }
  }

  private seedPlayerDeclaredFacts(caseId: string | undefined, playerId: string): void {
    const scope = this.playerScope(caseId, playerId);
    for (const [key, spec] of Object.entries(this.pack.bounds.statePolicy.declared)) {
      if (spec.scope === "player" && !this.db.getFact(scope, key)) {
        this.db.setFact(scope, key, "declared", spec.default, "story pack default");
      }
    }
  }

  private ensureInitialized(): void {
    const existing = this.db.getWorld(this.worldId);
    if (existing) return;
    const additive = this.isAdditive();
    const entry = this.nodeMap.get(this.pack.manifest.entryNodeId);

    this.db.transaction(() => {
      this.seedDeclaredWorldFacts();
      for (const c of this.pack.cast) this.seedNpcFor(c);
      this.db.upsertWorld({
        worldId: this.worldId,
        storyId: this.pack.manifest.id,
        storyVersion: this.pack.manifest.version,
        act: entry?.act ?? 1,
        clockSec: 0,
        // Additive ambient world carries no plot; cases carry their own world rows.
        activeNodeIds: additive ? [] : entry ? [entry.id] : [],
        completedNodeIds: [],
        nodeEnteredAt: additive || !entry ? {} : { [entry.id]: 0 },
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

  getWorldState(caseId?: string) {
    return this.db.getWorld(caseId ? this.caseWorldId(caseId) : this.worldId)!;
  }

  getActiveNodes(caseId?: string): PlotNode[] {
    return this.getWorldState(caseId)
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
      stats: {},
      updatedAt: Date.now(),
    };
    this.db.upsertPlayer(created);
    this.seedPlayerDeclaredFacts(undefined, playerId);
    return created;
  }

  private predicateCtx(playerId?: string, caseId?: string): PredicateContext {
    const w = this.getWorldState(caseId);
    const completed = new Set(w.completedNodeIds);
    const worldScope = this.worldScope(caseId);
    return {
      playerId,
      getFact: (scope, key, pid) => {
        if (scope === "world") {
          if (key === "council_resolved" && this.council) return !this.council.blocksEnding();
          return this.db.getFact(worldScope, key)?.value;
        }
        if (!pid) return undefined;
        return this.db.getFact(this.playerScope(caseId, pid), key)?.value;
      },
      isNodeCompleted: (id) => completed.has(id),
      playerHasTag: (pid, tag) => {
        if (!pid) return false;
        const p = this.db.getPlayer(pid);
        return Boolean(p?.tags.includes(tag) || p?.badges.includes(tag));
      },
      countPlayersWithTag: (tag) => {
        if (this.isAdditive()) {
          if (!caseId) return 0;
          return this.db
            .listCaseMembers(caseId)
            .map((id) => this.db.getPlayer(id))
            .filter((p): p is PlayerThreadRow => Boolean(p?.tags.includes(tag))).length;
        }
        return this.db.listPlayers().filter((p) => p.tags.includes(tag)).length;
      },
    };
  }

  private applyStateDeltas(deltas: StateDelta[], playerId?: string, caseId?: string): void {
    for (const delta of deltas) {
      const scope = delta.scope === "player" && playerId
        ? this.playerScope(caseId, playerId)
        : this.worldScope(caseId);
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

  private executeStaticActions(actions: ActionSpec[], actorPlayerId?: string, caseId?: string): void {
    for (const action of actions) {
      if (!this.capabilities.isActive(action.capability)) continue;
      if (action.target === "all_players") {
        if (this.isAdditive()) {
          const ids = caseId ? this.db.listCaseMembers(caseId) : [];
          for (const id of ids) {
            this.emit(action.capability, { ...action.params, playerId: id });
          }
          continue;
        }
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
      if (this.campaign) {
        this.council = await Council.open(this.db, this.campaign, this.pack, msg, this.capabilities, this.llm);
      }
      for (const p of msg.onlinePlayers) {
        const row = this.ensurePlayer(p.playerId, p.name);
        if (p.zoneId) {
          row.zoneId = p.zoneId;
          this.db.upsertPlayer(row);
        }
      }
      if (this.council) this.evaluateTransitions();
      this.stageMapAndShopsDeterministically();
      this.stageAllCastDeterministically();
      for (const p of msg.onlinePlayers) {
        this.syncJournal(p.playerId);
        this.syncShops(p.playerId);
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
  stageMapAndShopsDeterministically(): void {
    const mapCfg = compileMapConfig(this.pack);
    if (this.capabilities.isActive("core:map_apply_settings")) {
      this.emit("core:map_apply_settings", mapCfg as unknown as Record<string, unknown>);
    }
    if (this.pack.map?.cobblemonSpawning && this.capabilities.isActive("cobblemon:apply_spawn_rules")) {
      this.emit("cobblemon:apply_spawn_rules", this.pack.map.cobblemonSpawning as unknown as Record<string, unknown>);
    }
  }

  /**
   * Evaluates item unlock predicates in the player's current case (or ambient facts when uncased)
   * and pushes shop:sync_catalog. Only emits when the capability is active.
   */
  syncShops(playerId?: string, caseId?: string): void {
    if (!this.pack.shops || !this.capabilities.isActive("shop:sync_catalog")) return;
    const effectiveCaseId = this.isAdditive()
      ? (caseId ?? (playerId ? this.currentCaseId(playerId) : undefined))
      : undefined;
    const ctx = this.predicateCtx(playerId, effectiveCaseId);
    const compiled = compileShopsConfig(this.pack, (item) =>
      evaluatePredicate(item.unlockCondition, ctx),
    );
    this.emit("shop:sync_catalog", {
      ...(playerId ? { playerId } : {}),
      currency: compiled.currency,
      shops: compiled.shops,
    });
  }

  /** Kept for backwards compatibility with older callers. */
  stageMapDeterministically(): void {
    this.stageMapAndShopsDeterministically();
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
        ...(c.shopId ? { shopId: c.shopId, shopMode: c.shopMode } : {}),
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

  /** Leads an actor can offer a player right now (additive mode only). */
  private offeredLeadsFor(actorId: string, playerId: string, caseId?: string): Lead[] {
    if (!this.isAdditive()) return [];
    const world = caseId ? this.db.getWorld(this.caseWorldId(caseId)) : null;
    const ctx = this.predicateCtx(playerId, caseId);
    return this.pack.leads.filter((lead) => {
      if (lead.actorId !== actorId) return false;
      if (world && (world.activeNodeIds.includes(lead.nodeId) || world.completedNodeIds.includes(lead.nodeId))) {
        return false;
      }
      return evaluatePredicate(lead.requires, ctx);
    });
  }

  private seedCaseState(caseId: string, playerId: string, node: PlotNode | undefined, lead: Lead): void {
    this.seedDeclaredWorldFacts(caseId);
    this.seedPlayerDeclaredFacts(caseId, playerId);
    for (const c of this.pack.cast) this.seedNpcFor(c, caseId);
    const act = node?.act ?? this.nodeMap.get(this.pack.manifest.entryNodeId)?.act ?? 1;
    this.db.upsertWorld({
      worldId: this.caseWorldId(caseId),
      storyId: this.pack.manifest.id,
      storyVersion: this.pack.manifest.version,
      act,
      clockSec: 0,
      activeNodeIds: node ? [node.id] : [],
      completedNodeIds: [],
      nodeEnteredAt: node ? { [node.id]: 0 } : {},
      escalationTiers: {},
    });
    this.db.addChronicle(
      act,
      "story_start",
      `Case "${lead.title}" opened at '${node?.title ?? lead.nodeId}'.`,
      ["start", "case", lead.id],
      node?.id ?? null,
      [playerId],
      caseId,
    );
  }

  private activateLeadNode(caseId: string, lead: Lead): void {
    const w = this.db.getWorld(this.caseWorldId(caseId));
    if (!w) return;
    if (w.completedNodeIds.includes(lead.nodeId) || w.activeNodeIds.includes(lead.nodeId)) return;
    const node = this.nodeMap.get(lead.nodeId);
    this.db.upsertWorld({
      ...w,
      act: Math.max(w.act, node?.act ?? w.act),
      activeNodeIds: [...w.activeNodeIds, lead.nodeId],
      nodeEnteredAt: { ...w.nodeEnteredAt, [lead.nodeId]: w.clockSec },
    });
  }

  /**
   * Conversation opt-in: accepting a lead activates the node in the player's open case,
   * joins an open case opened by the same lead, or opens a fresh case.
   */
  private acceptLead(player: PlayerThreadRow, actorId: string | undefined, leadId: string): boolean {
    if (!this.isAdditive()) return false;
    const lead = this.pack.leads.find((l) => l.id === leadId);
    if (!lead) return false;
    const prevCaseId = this.currentCaseId(player.playerId);
    const open = this.db.findOpenCaseForPlayer(this.worldId, player.playerId);
    let caseId: string;
    if (open) {
      caseId = open.caseId;
      this.seedPlayerDeclaredFacts(caseId, player.playerId);
      this.activateLeadNode(caseId, lead);
    } else {
      const shared = this.db.findOpenCaseByLead(this.worldId, lead.id);
      if (shared) {
        caseId = shared.caseId;
        this.db.addCaseMember(caseId, player.playerId);
        this.seedPlayerDeclaredFacts(caseId, player.playerId);
        this.activateLeadNode(caseId, lead);
      } else {
        caseId = randomUUID();
        const node = this.nodeMap.get(lead.nodeId);
        const now = Date.now();
        this.db.transaction(() => {
          this.db.createCase({
            caseId,
            adapterWorldId: this.worldId,
            leadId: lead.id,
            title: lead.title,
            createdAt: now,
            closedAt: null,
          });
          this.db.addCaseMember(caseId, player.playerId, now);
          this.seedCaseState(caseId, player.playerId, node, lead);
        });
      }
    }
    if (actorId) {
      this.locks.release(this.npcKey(prevCaseId, actorId), player.playerId);
      this.locks.release(this.npcKey(caseId, actorId), player.playerId);
    }
    this.syncJournal(player.playerId, caseId);
    this.syncShops(player.playerId, caseId);
    this.syncObjectiveWaypoint(player.playerId, undefined, caseId);
    if (actorId) {
      this.emit("core:dialogue_close", { playerId: player.playerId, actorId, reason: "lead_accepted" });
    }
    return true;
  }

  /**
   * Evaluates declarative bounds.events bindings for this event. Binding facts
   * use the same declared-state plumbing/clipping rules as plot stateDeltas.
   * Additive mode requires the acting player to have an open case; legacy mode
   * requires an active council. Persistence is scoped to `case:<id>` or `legacy`.
   */
  private evaluateEventBindings(
    event: EventMessage,
    player: PlayerThreadRow | undefined,
    caseId: string | undefined,
  ): void {
    const bindings = this.pack.bounds.events;
    if (bindings.length === 0) return;
    if (this.isAdditive()) {
      if (!caseId || !player) return;
    } else if (!this.council) {
      return;
    }

    const subject: Record<string, unknown> = {
      ...event.payload,
      eventType: event.eventType,
      zoneId: event.zoneId ?? event.payload.zoneId,
      actorId: event.actorId ?? event.payload.actorId,
    };
    const scopeKey = this.isAdditive() ? `case:${caseId}` : "legacy";
    const now = Date.now();
    const world = this.getWorldState(caseId);
    let firedAny = false;

    for (let index = 0; index < bindings.length; index++) {
      const binding = bindings[index]!;
      if (binding.on !== event.eventType) continue;
      if (!eventBindingMatches(binding, subject)) continue;

      const bindingKey = String(index);
      const triggerState = this.db.getEventBinding(scopeKey, bindingKey);
      if (binding.once && triggerState.count >= 1) continue;
      if (binding.maxTriggers !== undefined && triggerState.count >= binding.maxTriggers) continue;
      if (
        binding.cooldownSec !== undefined &&
        binding.cooldownSec > 0 &&
        triggerState.lastAt !== null &&
        now - triggerState.lastAt < binding.cooldownSec * 1000
      ) {
        continue;
      }

      const deltas: StateDelta[] = [];
      let skip = false;

      if (binding.set) {
        const declared = this.pack.bounds.statePolicy.declared[binding.set.key];
        if (!declared || (binding.set.scope === "player" && !player)) {
          skip = true;
        } else {
          const resolved = resolveBindingSetValue(binding.set.value, declared, subject);
          if (!resolved.ok) {
            skip = true;
          } else {
            deltas.push({
              scope: binding.set.scope,
              key: binding.set.key,
              op: "set",
              value: resolved.value,
              reason: `event binding (${event.eventType})`,
            });
          }
        }
      }
      if (!skip && binding.increment) {
        const declared = this.pack.bounds.statePolicy.declared[binding.increment.key];
        const by = binding.increment.by ?? 1;
        if (
          !declared ||
          declared.type !== "number" ||
          (binding.increment.scope === "player" && !player) ||
          typeof by !== "number" ||
          !Number.isFinite(by)
        ) {
          skip = true;
        } else {
          deltas.push({
            scope: binding.increment.scope,
            key: binding.increment.key,
            op: "increment",
            value: by,
            reason: `event binding (${event.eventType})`,
          });
        }
      }
      if (skip) continue;

      this.db.transaction(() => {
        if (deltas.length > 0) this.applyStateDeltas(deltas, player?.playerId, caseId);
        if (binding.chronicle) {
          this.db.addChronicle(
            world.act,
            "event_binding",
            binding.chronicle,
            ["binding", event.eventType],
            world.activeNodeIds[0] ?? null,
            player ? [player.playerId] : [],
            caseId ?? null,
          );
        }
        this.db.bumpEventBinding(scopeKey, bindingKey, now);
      });
      firedAny = true;
      this.audit({
        timestamp: now,
        source: "deterministic",
        summary: `Event binding #${index} fired on ${event.eventType}`,
      });
    }

    if (firedAny) {
      this.evaluateTransitions(player?.playerId, caseId);
    }
  }

  /** Main event handler: deterministic rules run first; LLMs are invoked only when needed. */
  async handleEvent(event: EventMessage): Promise<void> {
    const player = event.playerId ? this.ensurePlayer(event.playerId, event.playerName) : undefined;
    const caseId = this.isAdditive() ? this.currentCaseId(player?.playerId) : undefined;
    const w = this.getWorldState(caseId);
    this.evaluateEventBindings(event, player, caseId);

    if (event.eventType.startsWith("council.")) {
      if (!this.campaign || !player) return;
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
          this.syncShops(player.playerId, caseId);
          if (this.capabilities.isActive("cobblemon:inspect_party")) {
            this.emit("cobblemon:inspect_party", { playerId: player.playerId });
          }
          if (!this.isAdditive()) {
            const entry = this.getActiveNodes()[0];
            if (entry?.objectives[0] && this.capabilities.isActive("core:objective_notify")) {
              this.emit("core:objective_notify", {
                playerId: player.playerId,
                title: entry.objectives[0].title,
                description: entry.objectives[0].description,
              });
            }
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
          // Ambient (no-case) additive players leave story facts untouched.
          if (!this.isAdditive() || caseId) {
            this.db.setFact(this.playerScope(caseId, player.playerId), `emergent.last_zone`, "emergent", zoneId, "zone entered");
          }
          this.evaluateTransitions(player.playerId, caseId);
          this.syncJournal(player.playerId, caseId);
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
          this.evaluateTransitions(player.playerId, caseId);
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
          const prev = Number(this.db.getFact(this.playerScope(caseId, player.playerId), "captures")?.value ?? 0);
          this.db.setFact(this.playerScope(caseId, player.playerId), "captures", "declared", prev + 1, `captured ${species}`);
          this.db.addChronicle(
            w.act,
            "capture",
            `${player.name} caught ${species} (Lv.${level})${storyTag ? ` [${storyTag}]` : ""}.`,
            ["capture", species.toLowerCase(), ...(storyTag ? [storyTag] : [])],
            w.activeNodeIds[0] ?? null,
            [player.playerId],
            caseId ?? null,
          );
          this.evaluateTransitions(player.playerId, caseId);
          this.syncJournal(player.playerId, caseId);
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
            this.db.addChronicle(w.act, "evolution", `${player.name}'s Pokémon evolved into ${species}.`, ["evolution", species.toLowerCase()], null, [player.playerId], caseId ?? null);
          }
          player.updatedAt = Date.now();
          this.db.upsertPlayer(player);
          this.evaluateTransitions(player.playerId, caseId);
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
              this.npcKey(caseId, actorId),
              "witnessed",
              `${player.name} ${won ? "defeated" : event.eventType === "cobblemon:battle_lost" ? "lost to" : "fled from"} ${npc.name} in battle.`,
              player.playerId,
              ["battle", event.eventType],
            );
          }
          if (won && actorId) {
            this.db.setFact(this.playerScope(caseId, player.playerId), `defeated_${actorId}`, "emergent", true, "battle victory");
            if (npc?.trainerProfile?.badgeId) {
              const badgeId = npc.trainerProfile.badgeId;
              if (!player.badges.includes(badgeId)) player.badges.push(badgeId);
              const badgeCount = player.badges.length;
              this.db.setFact(this.playerScope(caseId, player.playerId), "badges_count", "declared", badgeCount, `earned ${badgeId}`);
              const globalBadges = Math.max(Number(this.db.getFact(this.worldScope(caseId), "badges_count")?.value ?? 0), badgeCount);
              this.db.setFact(this.worldScope(caseId), "badges_count", "declared", globalBadges, `${player.name} earned ${badgeId}`);
              if (this.pack.bounds.statePolicy.declared[badgeId]) {
                this.db.setFact(this.worldScope(caseId), badgeId, "declared", true, `${player.name} defeated ${npc.name}`);
              }
              if (!this.isAdditive()) {
                this.emit("core:world_announce", {
                  text: `${player.name} earned the ${badgeId.replace(/_/g, " ")} from ${npc.name}!`,
                  tone: "victory",
                });
              }
            }
            this.db.addChronicle(
              w.act,
              "battle_victory",
              `${player.name} defeated ${npc?.name ?? actorId}.`,
              ["battle", "victory", actorId],
              w.activeNodeIds[0] ?? null,
              [player.playerId],
              caseId ?? null,
            );
          } else {
            this.db.addChronicle(
              w.act,
              event.eventType,
              `${player.name} ${event.eventType === "cobblemon:battle_lost" ? "fell against" : "retreated from"} ${npc?.name ?? actorId ?? "a battle"}.`,
              ["battle", event.eventType, ...(actorId ? [actorId] : [])],
              w.activeNodeIds[0] ?? null,
              [player.playerId],
              caseId ?? null,
            );
            this.scheduleMacro(`battle_lost:${actorId ?? "unknown"}`, undefined, caseId);
          }
          player.updatedAt = Date.now();
          this.db.upsertPlayer(player);
          this.evaluateTransitions(player.playerId, caseId);
          this.syncJournal(player.playerId, caseId);
        }
        return;
      }

      case "npc.interact":
      case "dialogue.choice":
      case "dialogue.free_text": {
        if (!player || !event.actorId) return;
        if (event.eventType === "dialogue.choice" && typeof event.payload.choiceId === "string" && event.payload.choiceId.startsWith("lead:")) {
          const leadId = event.payload.choiceId.slice("lead:".length);
          if (this.acceptLead(player, event.actorId, leadId)) return;
        }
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
          this.locks.release(this.npcKey(caseId, event.actorId), player.playerId);
          if (this.isAdditive()) this.locks.release(event.actorId, player.playerId);
        }
        return;
      }

      case "econ:balance_changed": {
        if (player) {
          const bal = Number(event.payload.balance ?? 0);
          const provider = String(event.payload.provider ?? "builtin");
          this.db.setFact(
            this.playerScope(caseId, player.playerId),
            "emergent.balance",
            "emergent",
            bal,
            `provider=${provider}`,
          );
          this.evaluateTransitions(player.playerId, caseId);
        }
        return;
      }

      case "shop:transaction": {
        if (player) {
          const action = String(event.payload.action ?? "buy");
          const itemId = String(event.payload.itemId ?? "unknown");
          const qty = Number(event.payload.quantity ?? 1);
          const total = Number(event.payload.totalPrice ?? 0);
          const shopId = String(event.payload.shopId ?? "server_shop");
          const actorId = event.actorId ?? (typeof event.payload.actorId === "string" ? event.payload.actorId : undefined);
          this.db.addChronicle(
            w.act,
            "shop_transaction",
            `${player.name} ${action === "sell" ? "sold" : "bought"} ${qty}x ${itemId} at ${shopId} for ${total}.`,
            ["shop", shopId, action],
            w.activeNodeIds[0] ?? null,
            [player.playerId],
            caseId ?? null,
          );
          if (actorId && this.castMap.has(actorId)) {
            this.db.addNpcMemory(
              this.npcKey(caseId, actorId),
              "conversation",
              `${player.name} ${action === "sell" ? "sold" : "bought"} ${qty}x ${itemId} (${total}) at my shop.`,
              player.playerId,
              ["shop", action],
            );
          }
          this.evaluateTransitions(player.playerId, caseId);
          this.syncJournal(player.playerId, caseId);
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
            // Deterministic tag so pack predicates/tags can observe advancements.
            const tag = `advancement:${id}`;
            if (!player.tags.includes(tag)) player.tags.push(tag);
            player.updatedAt = Date.now();
            this.db.upsertPlayer(player);
            this.evaluateTransitions(player.playerId, caseId);
            if (this.isAdditive()) this.syncJournal(player.playerId, caseId);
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
            // Deterministic tag so pack predicates/tags can observe crafted items.
            const tag = `crafted:${itemId}`;
            if (!player.tags.includes(tag)) player.tags.push(tag);
            player.updatedAt = now;
            this.db.upsertPlayer(player);
            this.evaluateTransitions(player.playerId, caseId);
            if (this.isAdditive()) this.syncJournal(player.playerId, caseId);
          }
        }
        return;
      }

      case "core:player_stat": {
        if (player) {
          const rawKey = typeof event.payload.key === "string" ? event.payload.key : "";
          const key = sanitizeStatKey(rawKey);
          const delta = parseStatNumber(event.payload.delta);
          const value = parseStatNumber(event.payload.value);
          if (key && (delta !== undefined || value !== undefined)) {
            const next = delta !== undefined ? (player.stats[key] ?? 0) + delta : value!;
            player.stats = { ...player.stats, [key]: next };
            player.updatedAt = Date.now();
            this.db.upsertPlayer(player);
          }
        }
        this.evaluateTransitions(player?.playerId, caseId);
        return;
      }

      default: {
        this.audit({
          timestamp: Date.now(),
          source: "deterministic",
          summary: `Recorded custom event '${event.eventType}'`,
        });
        this.evaluateTransitions(player?.playerId, caseId);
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
    const caseId = this.isAdditive() ? this.currentCaseId(player.playerId) : undefined;
    const npcSpec = this.castMap.get(actorId);
    if (npcSpec && !this.db.getNpc(this.npcKey(caseId, actorId))) {
      this.seedNpcFor(npcSpec, caseId);
    }
    const npcState = this.db.getNpc(this.npcKey(caseId, actorId));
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

    // Enforce single active conversation per NPC (per case in additive mode) so memory stays strictly linear
    const lockKey = this.npcKey(caseId, actorId);
    const lock = this.locks.acquire(lockKey, player.playerId);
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
      const currentNpc = this.db.getNpc(lockKey);
      if (currentNpc) Object.assign(npcState, currentNpc);
      const activeNodes = this.getActiveNodes(caseId);
      const queryText = `${npcSpec.name} ${playerInput} ${activeNodes.map((n) => n.title).join(" ")}`;
      const npcMemory = this.retriever.searchNpcMemory(lockKey, queryText, 8);
      const chronicle = this.retriever.searchChronicle({
        text: queryText,
        tags: [actorId, player.zoneId ?? "", ...activeNodes.map((n) => n.id)].filter(Boolean),
        limit: 5,
        caseId: this.isAdditive() ? (caseId ?? null) : undefined,
      });
      const worldFacts = this.db
        .listFacts(this.worldScope(caseId))
        .filter((f) => f.kind !== "canon")
        .map((f) => ({ key: f.key, kind: f.kind, value: f.value }));
      const relationship = npcState.relationships[player.playerId] ?? 0;
      const offeredLeads = this.offeredLeadsFor(actorId, player.playerId, caseId);

      if (inputKind === "interact") await this.refreshParty(player);
      const partyStatus = this.partyStatusOf(player);
      const remote = this.llm.config.macro.provider !== "mock" || this.llm.config.micro.provider !== "mock";
      const topic = intent(choiceId ?? playerInput);
      const microContext = {
        partyStatus,
        pack: this.pack,
        npcSpec,
        npcState: { ...npcState, npcId: actorId, relationships: {} },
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
        offeredLeads: offeredLeads.map((l) => ({ id: l.id, title: l.title })),
      };
      const { output: draft, source } = await this.llm.runMicro(microContext);

      const beatBucket = `beat:${activeNodes[0]?.id ?? "free"}`;
      const maxPartyLevel = player.party.reduce((m, p) => Math.max(m, p.level), 0);
      const review = await this.llm.reviewNpcActions(microContext, draft.proposedCommands);
      const hydrationRejected: typeof review.rejected = [];
      const hydratedCommands = review.approved.flatMap((command) => {
        const allowed =
          command.capability === "cobblemon:heal_party"
            ? topic === "heal"
            : command.capability === "cobblemon:start_trainer_battle"
              ? ["challenge", "battle"].includes(topic)
              : command.capability === "shop:open_shop"
                ? Boolean(npcSpec.shopId)
                : ["core:item_grant", "econ:get_balance", "econ:grant_currency", "econ:charge_currency", "shop:set_discount", "shop:sync_catalog"].includes(command.capability);
        const hydrated = allowed ? hydrateNpcCommands(npcSpec, player, [command]) : [];
        if (hydrated.length === 0) {
          hydrationRejected.push({ kind: "command", item: command, reason: "This NPC cannot perform that action." });
        }
        return hydrated;
      });
      const guarded = this.guard.validate({
        beatBucket,
        playerId: player.playerId,
        caseId,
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
          this.applyStateDeltas(guarded.approvedDeltas, player.playerId, caseId);
        }
        const freshNpc = this.db.getNpc(lockKey)!;
        const nextRel = Math.max(-5, Math.min(10, (freshNpc.relationships[player.playerId] ?? 0) + output.relationshipDelta));
        freshNpc.relationships[player.playerId] = nextRel;
        freshNpc.mood = output.tone;
        freshNpc.updatedAt = Date.now();
        this.db.upsertNpc(freshNpc);
        this.db.addNpcMemory(lockKey, "conversation", output.memoryNote, player.playerId, [player.name, inputKind, actorId]);
      });

      this.audit({
        timestamp: Date.now(),
        source: "micro",
        summary: `[${source}] ${actorId} <-> ${player.name}: "${output.spokenText.slice(0, 72)}"`,
        rejected: rejected.map((r) => ({ kind: r.kind, reason: r.reason })),
      });

      // Dispatch dialogue UI first, then approved side-effect commands
      const shopMeta = npcSpec.shopId ? { shopId: npcSpec.shopId } : {};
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
          ...shopMeta,
        });
        this.emit("core:dialogue_close", { playerId: player.playerId, actorId, reason: "ended" });
        this.locks.release(lockKey, player.playerId);
      } else {
        const cap = inputKind === "interact" ? "core:dialogue_open" : "core:dialogue_update";
        const choices = [
          ...output.choices.filter((c) => !c.id.startsWith("lead:")),
          ...offeredLeads.map((lead) => ({ id: `lead:${lead.id}`, label: lead.title })),
        ];
        this.emit(cap, {
          playerId: player.playerId,
          actorId,
          npcName: npcSpec.name,
          npcRole: npcSpec.role,
          skinPreset: npcSpec.appearance.skinPreset,
          badgeColor: npcSpec.appearance.badgeColor,
          text: output.spokenText,
          tone: output.tone,
          choices,
          allowFreeText: true,
          ...shopMeta,
        });
      }

      for (const cmd of guarded.approvedCommands) {
        const params = { ...cmd.params };
        if (!params.playerId && (cmd.capability.includes("player") || cmd.capability.includes("heal") || cmd.capability.includes("give") || cmd.capability.includes("battle") || cmd.capability.includes("item") || cmd.capability.includes("currency") || cmd.capability.includes("balance"))) {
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
          lockKey,
          "overheard",
          `${listeners.length} nearby trainer(s) overheard ${npcSpec.name} telling ${player.name}: ${output.spokenText.slice(0, 90)}`,
          null,
          ["overheard", ...listeners],
        );
      }

      this.evaluateTransitions(player.playerId, caseId);
      this.syncJournal(player.playerId, caseId);
      this.syncShops(player.playerId, caseId);
    });
  }

  /** Evaluates deterministic outcome predicates on active nodes and advances the plot graph. */
  evaluateTransitions(playerId?: string, caseId?: string): string[] {
    const effectiveCaseId = this.isAdditive()
      ? (caseId ?? (playerId ? this.currentCaseId(playerId) : undefined))
      : undefined;
    if (this.isAdditive() && !effectiveCaseId) return [];
    const transitioned: string[] = [];
    let guard = 0;
    while (guard++ < 8) {
      const w = this.getWorldState(effectiveCaseId);
      const ctx = this.predicateCtx(playerId, effectiveCaseId);
      let advanced = false;

      for (const nodeId of [...w.activeNodeIds]) {
        const node = this.nodeMap.get(nodeId);
        if (!node || node.isEnding) continue;
        const matched = node.outcomes.find((o) =>
          o.condition && evaluatePredicate(o.condition, ctx));
        if (matched && !this.endingLocked(matched, effectiveCaseId)) {
          this.completeOutcome(node, matched, playerId, effectiveCaseId);
          transitioned.push(`${node.id}:${matched.id}`);
          advanced = true;
          break;
        }
      }
      if (!advanced) break;
    }
    return transitioned;
  }

  private endingLocked(outcome: OutcomeSpec, caseId?: string): boolean {
    if (this.isAdditive()) return false;
    const locked = outcome.nextNodeIds.some(id => this.nodeMap.get(id)?.isEnding) &&
      (this.council?.blocksEnding() ?? !!this.campaign);
    void caseId;
    return locked;
  }

  completeOutcome(node: PlotNode, outcome: OutcomeSpec, playerId?: string, caseId?: string): void {
    // Both automatic predicates and director proposals converge here.
    const effectiveCaseId = this.isAdditive() ? (caseId ?? this.currentCaseId(playerId)) : undefined;
    if (this.endingLocked(outcome, effectiveCaseId)) return;
    const w = this.getWorldState(effectiveCaseId);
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

    const recipients = this.isAdditive()
      ? (effectiveCaseId ? this.db.listCaseMembers(effectiveCaseId) : [])
      : this.db.listPlayers().map((p) => p.playerId);

    this.db.transaction(() => {
      this.applyStateDeltas(outcome.stateDeltas, playerId, effectiveCaseId);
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
        effectiveCaseId ?? null,
      );
    });

    this.audit({
      timestamp: Date.now(),
      source: "deterministic",
      summary: `Plot transition ${node.id} --(${outcome.id})--> [${outcome.nextNodeIds.join(", ")}]`,
    });

    this.executeStaticActions(outcome.actions, playerId, effectiveCaseId);
    for (const nextNode of newlyEntered) {
      this.executeStaticActions(nextNode.entryActions, playerId, effectiveCaseId);
      if (!this.isAdditive() && nextNode.objectives[0] && this.capabilities.isActive("core:objective_notify")) {
        for (const p of this.db.listPlayers()) {
          this.emit("core:objective_notify", {
            playerId: p.playerId,
            title: nextNode.objectives[0].title,
            description: nextNode.objectives[0].description,
          });
        }
      }
      this.scheduleMacro(`node_entered:${nextNode.id}`, undefined, effectiveCaseId);
    }

    const updatedActive = nextActive
      .map((id) => this.nodeMap.get(id))
      .filter((n): n is PlotNode => Boolean(n));
    const reachedEnding = updatedActive.length > 0 && updatedActive.every((n) => n.isEnding);
    if (this.isAdditive() && effectiveCaseId && reachedEnding) {
      this.db.closeCase(effectiveCaseId);
    }

    for (const pid of recipients) {
      this.syncJournal(pid, effectiveCaseId);
      this.syncShops(pid, effectiveCaseId);
    }

    if (reachedEnding) {
      if (this.capabilities.isActive("core:waypoint_clear")) {
        for (const pid of recipients) {
          this.emit("core:waypoint_clear", { playerId: pid });
        }
      }
    } else if (newlyEntered.length > 0) {
      for (const pid of recipients) {
        this.syncObjectiveWaypoint(pid, newlyEntered, effectiveCaseId);
      }
    }
  }

  private syncObjectiveWaypoint(playerId: string, preferredNodes?: PlotNode[], caseId?: string): void {
    if (!this.capabilities.isActive("core:waypoint_set")) return;
    const effectiveCaseId = this.isAdditive() ? (caseId ?? this.currentCaseId(playerId)) : undefined;
    if (this.isAdditive() && !effectiveCaseId) return;
    const candidates = preferredNodes ?? this.getActiveNodes(effectiveCaseId);
    const obj = candidates
      .flatMap((n) => n.objectives)
      .find((o) => Boolean(o.zoneId || o.actorId));
    if (!obj) return;
    const zoneId =
      obj.zoneId ??
      (obj.actorId
        ? (this.db.getNpc(this.npcKey(effectiveCaseId, obj.actorId))?.zoneId ?? this.castMap.get(obj.actorId)?.homeZoneId)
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
  async advanceClock(deltaSec: number, caseId?: string): Promise<void> {
    const effectiveCaseId = this.isAdditive() ? caseId : undefined;
    if (this.isAdditive() && !effectiveCaseId) return;
    const w = this.getWorldState(effectiveCaseId);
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
      await this.runMacroNow(`forced_drift:${triggerNodeId}`, triggerDirective, effectiveCaseId);
    }
  }

  private scheduleMacro(trigger: string, escalationDirective?: string, caseId?: string): void {
    if (this.macroInFlight) return;
    this.lastMacroPromise = this.runMacroNow(trigger, escalationDirective, caseId).catch(() => {});
  }

  async flushMacro(): Promise<void> {
    if (this.lastMacroPromise) await this.lastMacroPromise;
  }

  private ambientNpcStates(): NpcStateRow[] {
    return this.pack.cast.flatMap((c) => {
      const state = this.db.getNpc(c.id);
      return state ? [{ ...state, npcId: c.id }] : [];
    });
  }

  private caseNpcStates(caseId: string): NpcStateRow[] {
    return this.pack.cast.flatMap((c) => {
      const state = this.db.getNpc(this.npcKey(caseId, c.id));
      return state ? [{ ...state, npcId: c.id }] : [];
    });
  }

  async runMacroNow(trigger: string, escalationDirective?: string, caseId?: string): Promise<void> {
    if (this.macroInFlight) return;
    this.macroInFlight = true;
    try {
      const effectiveCaseId = this.isAdditive() ? caseId : undefined;
      const w = this.getWorldState(effectiveCaseId);
      const activeNodes = this.getActiveNodes(effectiveCaseId);
      const npcs = this.isAdditive()
        ? (effectiveCaseId ? this.caseNpcStates(effectiveCaseId) : this.ambientNpcStates())
        : this.db.listNpcs();
      const players = this.isAdditive()
        ? (effectiveCaseId
            ? this.db.listCaseMembers(effectiveCaseId)
                .map((id) => this.db.getPlayer(id))
                .filter((p): p is PlayerThreadRow => Boolean(p))
            : [])
        : this.db.listPlayers();
      const worldFacts = this.db
        .listFacts(this.worldScope(effectiveCaseId))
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
        caseId: effectiveCaseId,
        activeNodes,
        deltas: output.stateDeltas,
        commands: output.proposedCommands.filter(c => c.capability === "core:world_announce"),
        outcomes: output.plotOutcomes,
      });

      this.db.transaction(() => {
        this.applyStateDeltas(guarded.approvedDeltas, undefined, effectiveCaseId);
        for (const upd of output.npcUpdates) {
          const key = this.npcKey(effectiveCaseId, upd.npcId);
          const npc = this.db.getNpc(key);
          if (!npc) continue;
          if (upd.agenda) npc.agenda = upd.agenda;
          if (upd.mood) npc.mood = upd.mood;
          if (upd.zoneId && this.zoneMap.has(upd.zoneId)) {
            npc.zoneId = upd.zoneId;
            if (this.capabilities.isActive("core:npc_assign_zone")) {
              this.emit("core:npc_assign_zone", {
                actorId: upd.npcId,
                zoneId: upd.zoneId,
                movementMode: upd.movementMode ?? npc.movementMode,
              });
            }
          }
          if (upd.movementMode) npc.movementMode = upd.movementMode;
          if (upd.knowledgeNote) {
            npc.beliefs = [...npc.beliefs.slice(-15), upd.knowledgeNote];
            this.db.addNpcMemory(key, "directive", upd.knowledgeNote, null, ["macro", trigger]);
          }
          npc.updatedAt = Date.now();
          this.db.upsertNpc(npc);
        }
        if (output.chronicleEntry) {
          this.db.addChronicle(w.act, "macro", output.chronicleEntry, ["macro", trigger], activeNodes[0]?.id ?? null, [], effectiveCaseId ?? null);
        }
      });

      for (const cmd of guarded.approvedCommands) {
        if (this.isAdditive() && cmd.capability === "core:world_announce") continue;
        this.emit(cmd.capability, cmd.params);
      }

      for (const prop of guarded.approvedOutcomes) {
        const node = this.nodeMap.get(prop.nodeId);
        const outcome = node?.outcomes.find((o) => o.id === prop.outcomeId);
        if (node && outcome) this.completeOutcome(node, outcome, undefined, effectiveCaseId);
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

  private journalNpcs(states: NpcStateRow[], playerId: string) {
    return states.map((n) => {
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
  }

  syncJournal(playerId: string, caseId?: string): void {
    if (!this.capabilities.isActive("core:journal_sync")) return;
    const player = this.db.getPlayer(playerId);
    if (!player) return;
    if (this.isAdditive()) {
      const effectiveCaseId = caseId ?? this.currentCaseId(playerId);
      if (effectiveCaseId) {
        const w = this.getWorldState(effectiveCaseId);
        const activeNodes = this.getActiveNodes(effectiveCaseId);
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
        if (objectives.length === 0 && activeNodes.length > 0 && activeNodes.some((n) => !n.isEnding)) {
          const caseRow = this.db.getCase(effectiveCaseId);
          const lead = caseRow?.leadId ? this.pack.leads.find((l) => l.id === caseRow.leadId) : undefined;
          if (lead) {
            objectives.push({
              id: `lead:${lead.id}`,
              title: lead.title,
              description: lead.description,
              scope: "player" as const,
            });
          }
        }
        const chronicle = this.db.recentChronicle(8, effectiveCaseId).map((c) => c.summary);
        const npcs = this.journalNpcs(this.caseNpcStates(effectiveCaseId), playerId);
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
        return;
      }
      this.emit("core:journal_sync", {
        playerId,
        storyTitle: this.pack.manifest.title,
        act: this.getWorldState().act,
        activeNodeIds: [],
        objectives: [],
        milestones: player.badges,
        chronicle: [],
        npcs: this.journalNpcs(this.ambientNpcStates(), playerId),
      });
      return;
    }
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
    const npcs = this.journalNpcs(this.db.listNpcs(), playerId);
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

  statusSnapshot(caseId?: string) {
    const effectiveCaseId = this.isAdditive() ? caseId : undefined;
    const w = this.getWorldState(effectiveCaseId);
    const npcs = this.isAdditive()
      ? (effectiveCaseId ? this.caseNpcStates(effectiveCaseId) : this.ambientNpcStates())
      : this.db.listNpcs();
    const players = effectiveCaseId
      ? this.db.listCaseMembers(effectiveCaseId).length
      : this.db.listPlayers().length;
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
      players,
      npcs: npcs.length,
      stagedNpcs: this.lastNpcCount,
      emergentKeys: this.db.countEmergentKeys(),
      responderActive: this.responderPool.activeCount,
      auditTail: this.auditLog.slice(-10),
    };
  }
}
