import { Council } from "../campaigns/council.js";
import type { Campaign } from "../campaigns/adapt.js";
import { randomUUID } from "node:crypto";
import type { ActionSpec, CastMember, DeclaredVar, EventBinding, Lead, OutcomeSpec, PlotNode, StateDelta, StoryPack } from "../schema/story-pack.js";
import type { NpcResponderOutput, ProposedCommand } from "../schema/agent-io.js";
import type { CommandMessage, EventMessage, ModToGseMessage, GseToModMessage } from "../schema/protocol.js";
import { GseDatabase, type CaseRow, type NpcStateRow, type PlayerProgressRow, type PlayerThreadRow } from "../memory/database.js";
import { HybridRetriever } from "../memory/retriever.js";
import { LlmBudgetError, LlmClient } from "../llm/provider.js";
import { BoundsGuard, type GuardResult } from "./bounds-guard.js";
import {
  CapabilityRegistry,
  hydratePolicyCommand,
  resolveServerOwnedPolicyParams,
  validateModelPolicyParams,
} from "./capability-registry.js";
import {
  approvalForEmitter,
  capabilitiesOfferedToNpc,
  emitterAllowed,
  getCapabilityPolicy,
  npcAllowsCapability,
  requirementsMet,
  type CapabilityEmitter,
  type CapabilityPolicy,
} from "./capability-policy.js";
import {
  DIRECTOR_REVIEW_LIMITS,
  INBOUND_DIALOGUE_LIMITS,
  MACRO_TRIGGER_QUOTAS,
  type DirectorReviewBrief,
  type DirectorReviewDecision,
  type DirectorReviewItem,
  type DirectorTopic,
} from "../llm/director-review-contract.js";
import {
  DialogueCache,
  buildDialogueCachePlan,
  isCacheableResponderOutput,
  neutralizeMicroContextForGlobal,
} from "./dialogue-cache.js";
import { irrelevantReason } from "./dialogue-guard.js";
import { NpcLockManager, ResponderPool } from "./npc-lock.js";
import { evaluatePredicate, type PredicateContext } from "./predicates.js";
import { compileMapConfig, compileShopsConfig } from "../tools/map-tools.js";

export type CommandSink = (cmd: CommandMessage) => void;

const WORLD_MUTATING_OPS = new Set([
  "core:npc_spawn",
  "core:npc_assign_zone",
  "core:npc_despawn",
  "core:map_apply_settings",
  "core:world_announce",
  "shop:set_discount",
]);

interface TransitionOptions {
  ally?: boolean;
  nearbyPlayerIds?: string[];
}

interface MicroRejection {
  kind: "command" | "delta";
  item: unknown;
  reason: string;
}

interface PreparedMicroCommand {
  original: ProposedCommand;
  hydrated: ProposedCommand;
  reviewIndex?: number;
}

interface PreparedMicroDelta {
  original: StateDelta;
  delta: StateDelta;
  reviewIndex?: number;
}

export interface EngineAuditEntry {
  timestamp: number;
  source: "deterministic" | "macro" | "micro" | "guard" | "cache";
  summary: string;
  rejected?: Array<{ kind: string; reason: string }>;
}

// No player identifiers, chat, notes, coordinates or ballots leave the server.
function aliasPlayer(p: PlayerThreadRow, name: string): PlayerThreadRow {
  return { ...p, playerId: name, name, tags: [], clues: [], zoneId: null, badges: [], updatedAt: 0,
    party: p.party.map(({ species, level }) => ({ species, level, types: [], hpRatio: 0 })) };
}

function intent(text: string): DirectorTopic {
  const match = text
    .toLowerCase()
    .match(/\b(heal|battle|challenge|trade|swap|exchange|help|goodbye|ask_clue|clue|hello)\b/)?.[1];
  if (!match) return "talk";
  return (match === "swap" || match === "exchange" ? "trade" : match) as DirectorTopic;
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
  partyStatus: "empty" | "nonempty" | "unknown" = "unknown",
): ProposedCommand[] {
  const out: ProposedCommand[] = [];
  for (const cmd of commands) {
    const policy = getCapabilityPolicy(cmd.capability);
    if (!policy || !emitterAllowed(policy, "micro")) continue;
    if (!npcAllowsCapability(npcSpec, cmd.capability)) continue;
    if (!requirementsMet(policy, { npc: npcSpec, partyStatus })) continue;
    const normalized = validateModelPolicyParams(policy, cmd.params);
    if (!normalized.ok) continue;
    const serverOwned = resolveServerOwnedPolicyParams(policy, {
      playerId: player.playerId,
      npc: npcSpec,
    });
    if (!serverOwned.ok) continue;
    out.push(hydratePolicyCommand(policy, normalized.params, serverOwned.params));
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
  private readonly dialogueCache: DialogueCache;
  private readonly sinks = new Set<CommandSink>();
  private readonly npcTurnTails = new Map<string, Promise<void>>();
  private readonly pendingEngagements = new Set<Promise<void>>();
  private readonly conversationTurns = new Map<string, { playerId: string; turns: number; lastAt: number }>();
  /** Cache keys already recorded in each active conversation's memory/context. */
  private readonly conversationCacheKeys = new Map<string, Set<string>>();
  private readonly activity = new Map<string, { zoneId: string | null; at: number }>();
  private readonly worldOpTimes = new Map<string, number[]>();
  private readonly inboundDialogueTimes = new Map<string, number[]>();
  private readonly macroTriggerTimes = new Map<string, number>();
  private readonly macroWorldTimes: number[] = [];
  private evaluatingNpcActions = false;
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
    this.dialogueCache = new DialogueCache(db, llm.config.dialogueCache);
    this.dialogueCache.reconcileNpcSchemas(this.castMap.values());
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
    this.emitEngine("cobblemon:inspect_party", { playerId: player.playerId });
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

  /**
   * Every engine/pack/macro/micro emission passes through the central policy
   * emitter check. `emit()` itself stays raw for internal dispatch helpers.
   */
  private emitAuthorized(
    capability: string,
    params: Record<string, unknown>,
    emitter: CapabilityEmitter,
  ): CommandMessage | null {
    const policy = getCapabilityPolicy(capability);
    if (!policy || !emitterAllowed(policy, emitter)) {
      this.audit({
        timestamp: Date.now(),
        source: "guard",
        summary: `Blocked ${emitter} emission of disallowed capability '${capability}'`,
      });
      return null;
    }
    if (capability === "core:npc_engage") {
      this.scheduleNpcEngagement(params);
      return null;
    }
    return this.emit(capability, params);
  }

  private emitEngine(capability: string, params: Record<string, unknown>): CommandMessage | null {
    return this.emitAuthorized(capability, params, "engine");
  }

  private microCapabilitiesFor(
    npcSpec: CastMember,
    partyStatus: "empty" | "nonempty" | "unknown",
  ): Array<{
    id: string;
    description: string;
    parameters: Record<string, unknown>;
    whenToUse?: string;
    requires?: string[];
  }> {
    const activeCatalog = new Map(this.capabilities.promptCatalog().map((cap) => [cap.id, cap]));
    return capabilitiesOfferedToNpc(npcSpec, partyStatus).flatMap((policy) => {
      if (!this.capabilities.isActive(policy.id)) return [];
      const descriptor = activeCatalog.get(policy.id);
      return [{
        id: policy.id,
        description: descriptor?.description ?? policy.summary,
        parameters: descriptor?.parameters ?? {},
        whenToUse: descriptor?.whenToUse?.trim() || policy.summary,
        requires: [...(policy.requires ?? [])],
      }];
    });
  }

  private allowInboundDialogue(player: PlayerThreadRow): boolean {
    const now = Date.now();
    const recent = (this.inboundDialogueTimes.get(player.playerId) ?? []).filter(
      (timestamp) => now - timestamp < 60_000,
    );
    if (recent.length >= INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute) {
      this.inboundDialogueTimes.set(player.playerId, recent);
      this.audit({
        timestamp: now,
        source: "guard",
        summary: `Guardrail skip: inbound dialogue rate cap (${INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute}/min) reached for ${player.name}`,
      });
      return false;
    }
    recent.push(now);
    this.inboundDialogueTimes.set(player.playerId, recent);
    return true;
  }

  private allowMacroTrigger(trigger: string, caseId?: string): boolean {
    const now = Date.now();
    const caseKey = caseId ?? "ambient";
    const triggerKey = `${caseKey}:${trigger}`;
    const last = this.macroTriggerTimes.get(triggerKey);
    if (
      last !== undefined &&
      now - last < MACRO_TRIGGER_QUOTAS.sameTriggerCooldownMs
    ) {
      this.audit({
        timestamp: now,
        source: "guard",
        summary: `Guardrail skip: macro trigger '${trigger}' cooldown active for case ${caseKey}`,
      });
      return false;
    }
    const recentWorld = this.macroWorldTimes.filter((timestamp) => now - timestamp < 60_000);
    this.macroWorldTimes.length = 0;
    this.macroWorldTimes.push(...recentWorld);
    if (recentWorld.length >= MACRO_TRIGGER_QUOTAS.worldPerMinute) {
      this.audit({
        timestamp: now,
        source: "guard",
        summary: `Guardrail skip: macro world rate cap (${MACRO_TRIGGER_QUOTAS.worldPerMinute}/min) reached for trigger '${trigger}'`,
      });
      return false;
    }
    this.macroTriggerTimes.set(triggerKey, now);
    this.macroWorldTimes.push(now);
    return true;
  }

  private audit(entry: EngineAuditEntry): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > 200) this.auditLog.shift();
  }

  private dialogueLimits(): { maxTurns: number; maxFreeText: number } {
    const dialogue = this.pack.bounds.dialogue;
    return {
      maxTurns: dialogue?.maxTurnsPerConversation ?? 6,
      maxFreeText: dialogue?.maxFreeTextLength ?? 240,
    };
  }

  private clearConversation(lockKey: string): void {
    this.conversationTurns.delete(lockKey);
    this.conversationCacheKeys.delete(lockKey);
  }

  private clearConversationsForPlayer(playerId: string): void {
    for (const [key, entry] of this.conversationTurns) {
      if (entry.playerId === playerId) {
        this.conversationTurns.delete(key);
        this.conversationCacheKeys.delete(key);
      }
    }
  }

  private rememberConversationCacheKey(lockKey: string, cacheKey: string): void {
    let keys = this.conversationCacheKeys.get(lockKey);
    if (!keys) {
      keys = new Set();
      this.conversationCacheKeys.set(lockKey, keys);
    }
    keys.add(cacheKey);
  }

  /** Token-efficient cache hits: skip a memory note identical to the latest conversation memory. */
  private hasLatestConversationMemory(lockKey: string, playerId: string, content: string): boolean {
    const latest = this.db.recentNpcMemory(lockKey, 1)[0];
    return Boolean(
      latest &&
        latest.kind === "conversation" &&
        latest.playerId === playerId &&
        latest.content === content,
    );
  }

  /** Deterministic close (no model call, no memory write): reply line then dialogue_close. */
  private closeDialogueDeterministically(
    player: PlayerThreadRow,
    actorId: string,
    npcSpec: CastMember,
    lockKey: string,
    text: string,
    reason: string,
    tone = "calm",
  ): void {
    const shopMeta = npcSpec.shopId ? { shopId: npcSpec.shopId } : {};
    this.emitEngine("core:dialogue_update", {
      playerId: player.playerId,
      actorId,
      npcName: npcSpec.name,
      npcRole: npcSpec.role,
      skinPreset: npcSpec.appearance.skinPreset,
      badgeColor: npcSpec.appearance.badgeColor,
      text,
      tone,
      choices: [],
      allowFreeText: false,
      ...shopMeta,
    });
    this.emitEngine("core:dialogue_close", { playerId: player.playerId, actorId, reason });
    this.locks.release(lockKey, player.playerId);
    this.clearConversation(lockKey);
    this.audit({
      timestamp: Date.now(),
      source: "guard",
      summary: `Dialogue closed for ${actorId} <-> ${player.name}: ${reason} (no model call)`,
    });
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

  serverScope(): string {
    return "server";
  }

  playerScope(caseId: string | undefined, playerId: string): string {
    return caseId ? `case:${caseId}:player:${playerId}` : `player:${playerId}`;
  }

  npcKey(caseId: string | undefined, actorId: string): string {
    return caseId ? `case:${caseId}:${actorId}` : actorId;
  }

  /**
   * Conversation instance key. Exclusive NPCs share one conversation per NPC
   * (and case); parallel NPCs get one instance per player so turns, locks,
   * turn counters and conversation memory never cross players.
   */
  conversationKey(npcKey: string, actorId: string, playerId: string): string {
    return this.castMap.get(actorId)?.conversationMode === "parallel" ? `${npcKey}#${playerId}` : npcKey;
  }

  /** Every conversation instance key a player could hold with an actor in this case. */
  private actorConversationKeys(
    actorId: string,
    playerId: string,
    ...caseIds: Array<string | undefined>
  ): string[] {
    const keys = new Set<string>();
    for (const caseId of caseIds) {
      keys.add(this.conversationKey(this.npcKey(caseId, actorId), actorId, playerId));
    }
    if (this.isAdditive()) {
      keys.add(this.conversationKey(actorId, actorId, playerId));
    }
    return [...keys];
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

  /** Server-global declared variables are shared by every case/player and survive restarts. */
  private seedServerDeclaredFacts(): void {
    for (const [key, spec] of Object.entries(this.pack.bounds.statePolicy.declared)) {
      if (spec.scope === "server" && !this.db.getFact("server", key)) {
        this.db.setFact("server", key, "declared", spec.default, "story pack default");
      }
    }
  }

  private ensureInitialized(): void {
    const existing = this.db.getWorld(this.worldId);
    if (existing) {
      this.seedServerDeclaredFacts();
      return;
    }
    const additive = this.isAdditive();
    const entry = this.nodeMap.get(this.pack.manifest.entryNodeId);

    this.db.transaction(() => {
      this.seedDeclaredWorldFacts();
      this.seedServerDeclaredFacts();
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

  /** Shared active nodes plus this player's per-player branch nodes, excluding nodes they completed. */
  getActiveNodesForPlayer(caseId: string | undefined, playerId: string): PlotNode[] {
    if (!caseId || !this.isAdditive()) return this.getActiveNodes(caseId);
    const w = this.getWorldState(caseId);
    const progress = this.db.getPlayerProgress(caseId, playerId);
    const completed = new Set([...w.completedNodeIds, ...(progress?.completedNodeIds ?? [])]);
    const ids = new Set<string>();
    for (const id of w.activeNodeIds) {
      if (!completed.has(id)) ids.add(id);
    }
    for (const id of progress?.activeNodeIds ?? []) {
      if (!completed.has(id)) ids.add(id);
    }
    return [...ids]
      .map((id) => this.nodeMap.get(id))
      .filter((n): n is PlotNode => Boolean(n));
  }

  private getProgress(caseId: string, playerId: string): PlayerProgressRow {
    return this.db.getPlayerProgress(caseId, playerId) ?? {
      caseId,
      playerId,
      activeNodeIds: [],
      completedNodeIds: [],
      nodeEnteredAt: {},
      updatedAt: Date.now(),
    };
  }

  private allMembersReachedEnding(caseId: string): boolean {
    const members = this.db.listCaseMembers(caseId);
    if (members.length === 0) return false;
    return members.every((playerId) => {
      const nodes = this.getActiveNodesForPlayer(caseId, playerId);
      return nodes.every((node) => node.isEnding);
    });
  }

  private nodePromptActorId(nodeId: string): string {
    return `prompt_node_${nodeId}`;
  }

  private presentChoicesForActiveNodes(playerId: string, caseId?: string): void {
    if (!this.isAdditive() || !caseId) return;
    for (const node of this.getActiveNodesForPlayer(caseId, playerId)) {
      if (node.choices.length > 0) this.presentNodeChoice(node, playerId, caseId);
    }
  }

  private presentChoicesForPlayers(nodes: PlotNode[], playerIds: string[], caseId?: string): void {
    if (!this.isAdditive() || !caseId) return;
    for (const node of nodes) {
      if (node.choices.length === 0) continue;
      for (const playerId of playerIds) this.presentNodeChoice(node, playerId, caseId);
    }
  }

  private visibleNodeChoices(node: PlotNode, playerId: string, caseId: string) {
    const ctx = this.predicateCtx(playerId, caseId);
    return node.choices.filter((choice) => evaluatePredicate(choice.when, ctx));
  }

  private presentNodeChoice(
    node: PlotNode,
    playerId: string,
    caseId: string,
    options: { force?: boolean } = {},
  ): void {
    if (!this.capabilities.isActive("core:prompt_choice")) return;
    if (!options.force && this.db.getPlayerNodeChoice(caseId, playerId, node.id)) return;
    const visible = this.visibleNodeChoices(node, playerId, caseId);
    if (visible.length === 0) return;
    this.emitEngine("core:prompt_choice", {
      playerId,
      actorId: this.nodePromptActorId(node.id),
      promptId: `node_${node.id}`,
      nodeId: node.id,
      npcName: node.title,
      npcRole: "Decision",
      prompt: node.choicePrompt ?? node.summary,
      choices: visible.map((choice) => ({ id: choice.id, label: choice.label })),
      allowClose: !node.mustChoose,
      tone: "neutral",
      allowFreeText: false,
    });
  }

  private pendingMandatoryChoice(playerId: string, caseId?: string): PlotNode | undefined {
    if (!this.isAdditive() || !caseId) return undefined;
    for (const node of this.getActiveNodesForPlayer(caseId, playerId)) {
      if (node.choices.length === 0 || !node.mustChoose) continue;
      if (this.db.getPlayerNodeChoice(caseId, playerId, node.id)) continue;
      return node;
    }
    return undefined;
  }

  private handleNodeChoice(
    player: PlayerThreadRow,
    actorId: string,
    choiceId: string,
    caseId?: string,
  ): boolean {
    if (!this.isAdditive() || !caseId) return false;
    const activeNodes = this.getActiveNodesForPlayer(caseId, player.playerId);
    const node = activeNodes.find(
      (candidate) => candidate.choices.length > 0 && this.nodePromptActorId(candidate.id) === actorId,
    );
    if (!node) return false;
    const existing = this.db.getPlayerNodeChoice(caseId, player.playerId, node.id);
    if (existing) {
      this.emitEngine("core:dialogue_close", { playerId: player.playerId, actorId, reason: "choice_recorded" });
      return true;
    }
    const visible = this.visibleNodeChoices(node, player.playerId, caseId);
    const choice = visible.find((candidate) => candidate.id === choiceId);
    if (!choice) {
      // Invalid/stale pick: re-offer the authored choices and never route to the LLM.
      this.presentNodeChoice(node, player.playerId, caseId, { force: true });
      return true;
    }
    const serverScoped = choice.stateDeltas.some((delta) => delta.scope === "server");
    const sharedW = this.getWorldState(caseId);
    const newlyEntered: PlotNode[] = [];
    this.db.transaction(() => {
      this.applyStateDeltas(choice.stateDeltas, player.playerId, caseId);
      this.db.setPlayerNodeChoice(caseId, player.playerId, node.id, choice.id);
      const progress = this.getProgress(caseId, player.playerId);
      if (choice.nextNodeIds.length > 0) {
        const nextActive = progress.activeNodeIds.filter((id) => id !== node.id);
        const completed = progress.completedNodeIds.includes(node.id)
          ? progress.completedNodeIds
          : [...progress.completedNodeIds, node.id];
        const enteredAt = { ...progress.nodeEnteredAt };
        const completedSet = new Set([...sharedW.completedNodeIds, ...completed]);
        for (const nextId of choice.nextNodeIds) {
          const nextNode = this.nodeMap.get(nextId);
          if (!nextNode) continue;
          if (nextId === node.id && node.allowRetryCycle) {
            if (!nextActive.includes(nextId)) nextActive.push(nextId);
            enteredAt[nextId] = sharedW.clockSec;
            continue;
          }
          if (!completedSet.has(nextId) && !nextActive.includes(nextId)) {
            nextActive.push(nextId);
            enteredAt[nextId] = sharedW.clockSec;
            newlyEntered.push(nextNode);
          }
        }
        this.db.upsertPlayerProgress({
          ...progress,
          activeNodeIds: nextActive,
          completedNodeIds: completed,
          nodeEnteredAt: enteredAt,
          updatedAt: Date.now(),
        });
      }
      this.db.addChronicle(
        sharedW.act,
        "plot_choice",
        `${player.name} chose '${choice.label}' on '${node.title}'.`,
        ["plot", "choice", node.id, choice.id],
        node.id,
        [player.playerId],
        caseId,
      );
    });
    this.executeStaticActions(choice.actions, player.playerId, caseId, {
      beatBucket: `beat:${node.id}`,
      serverScoped,
    });
    for (const nextNode of newlyEntered) {
      this.executeStaticActions(nextNode.entryActions, player.playerId, caseId, {
        beatBucket: `beat:${nextNode.id}`,
        serverScoped,
      });
      this.scheduleMacro(`node_entered:${nextNode.id}`, undefined, caseId);
    }
    if (newlyEntered.length > 0) {
      this.presentChoicesForPlayers(newlyEntered, [player.playerId], caseId);
    }
    this.emitEngine("core:dialogue_close", { playerId: player.playerId, actorId, reason: "choice_recorded" });
    this.evaluateTransitions(player.playerId, caseId);
    this.syncJournal(player.playerId, caseId);
    this.syncShops(player.playerId, caseId);
    this.syncObjectiveWaypoint(player.playerId, undefined, caseId);
    this.audit({
      timestamp: Date.now(),
      source: "deterministic",
      summary: `Node choice ${node.id}:${choice.id} by ${player.name}`,
    });
    return true;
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

  private predicateCtx(playerId?: string, caseId?: string, options: TransitionOptions = {}): PredicateContext {
    const w = this.getWorldState(caseId);
    const completed = new Set(w.completedNodeIds);
    const worldScope = this.worldScope(caseId);
    const allyMode = Boolean(options.ally) && this.isAdditive();
    const playerProgress = this.isAdditive() && caseId && playerId
      ? this.db.getPlayerProgress(caseId, playerId)
      : null;
    const playerCompleted = new Set(playerProgress?.completedNodeIds ?? []);
    return {
      playerId,
      getFact: (scope, key, pid) => {
        if (scope === "server") {
          return this.db.getFact("server", key)?.value;
        }
        if (scope === "world") {
          if (key === "council_resolved" && this.council) return !this.council.blocksEnding();
          return this.db.getFact(worldScope, key)?.value;
        }
        if (!pid) return undefined;
        // Player-scope facts for an allied helper read their ambient (uncased) scope.
        const scopeKey = allyMode ? this.playerScope(undefined, pid) : this.playerScope(caseId, pid);
        return this.db.getFact(scopeKey, key)?.value;
      },
      isNodeCompleted: (id, scope = "shared") => {
        if (scope === "player") {
          if (!playerId) return false;
          return completed.has(id) || playerCompleted.has(id);
        }
        return completed.has(id);
      },
      playerHasTag: (pid, tag) => {
        if (!pid) return false;
        const p = this.db.getPlayer(pid);
        return Boolean(p?.tags.includes(tag) || p?.badges.includes(tag));
      },
      countPlayersWithTag: (tag) => {
        if (this.isAdditive()) {
          if (!caseId) return 0;
          const membersWithTag = this.db
            .listCaseMembers(caseId)
            .map((id) => this.db.getPlayer(id))
            .filter((p): p is PlayerThreadRow => Boolean(p?.tags.includes(tag))).length;
          const nearbyOverride =
            allyMode && playerId
              ? { playerId, nearbyPlayerIds: options.nearbyPlayerIds ?? [] }
              : undefined;
          const alliesWithTag = this.alliedHelpersOfCase(caseId, Date.now(), nearbyOverride)
            .map((ally) => this.db.getPlayer(ally.playerId))
            .filter((p): p is PlayerThreadRow => Boolean(p?.tags.includes(tag))).length;
          return membersWithTag + alliesWithTag;
        }
        return this.db.listPlayers().filter((p) => p.tags.includes(tag)).length;
      },
    };
  }

  // --- Companionship / allied helpers ---
  companionsOf(playerId: string): Array<{ playerId: string; name: string; seconds: number; near: boolean }> {
    const now = Date.now();
    return this.db
      .listCompanions(this.worldId, playerId, now)
      .slice(0, 5)
      .map((c) => ({
        playerId: c.playerId,
        name: this.db.getPlayer(c.playerId)?.name ?? c.playerId.slice(0, 8),
        seconds: c.seconds,
        near: c.near,
      }));
  }

  isCompanion(a: string, b: string): boolean {
    const row = this.db.getCompanionship(this.worldId, a, b, Date.now());
    return Boolean(row && row.seconds >= 180);
  }

  isNear(a: string, b: string, at = Date.now()): boolean {
    const row = this.db.getCompanionship(this.worldId, a, b, at);
    return Boolean(row?.near);
  }

  alliedHelpersOfCase(
    caseId: string,
    at = Date.now(),
    nearbyOverride?: { playerId: string; nearbyPlayerIds: string[] },
  ): Array<{ playerId: string; name: string; seconds: number; near: boolean }> {
    const caseRow = this.db.getCase(caseId);
    if (!caseRow || caseRow.closedAt !== null) return [];
    const members = this.db.listCaseMembers(caseId);
    const memberSet = new Set(members);
    const found = new Map<string, { playerId: string; name: string; seconds: number; near: boolean }>();
    for (const memberId of members) {
      for (const comp of this.db.listCompanions(this.worldId, memberId, at)) {
        const other = comp.playerId;
        if (memberSet.has(other)) continue;
        if (this.db.findOpenCaseForPlayer(this.worldId, other)) continue;
        let near = comp.near;
        if (
          !near &&
          nearbyOverride &&
          nearbyOverride.playerId === other &&
          nearbyOverride.nearbyPlayerIds.includes(memberId)
        ) {
          near = true;
        }
        if (!near) continue;
        const prev = found.get(other);
        if (!prev || comp.seconds > prev.seconds) {
          found.set(other, {
            playerId: other,
            name: this.db.getPlayer(other)?.name ?? other.slice(0, 8),
            seconds: comp.seconds,
            near: true,
          });
        }
      }
    }
    return [...found.values()].sort((a, b) => b.seconds - a.seconds);
  }

  // --- Additive world-op guardrails ---
  private emergentBounds(): { activeWindowSec: number; maxWorldOpsPerMinute: number; conflictGuard: boolean } {
    const e = this.pack.bounds.emergent;
    return {
      activeWindowSec: e?.activeWindowSec ?? 120,
      maxWorldOpsPerMinute: e?.maxWorldOpsPerMinute ?? 6,
      conflictGuard: e?.conflictGuard ?? true,
    };
  }

  private activePlayerInZone(zoneId: string, now: number): boolean {
    const { activeWindowSec } = this.emergentBounds();
    for (const activity of this.activity.values()) {
      if (now - activity.at <= activeWindowSec * 1000 && activity.zoneId === zoneId) return true;
    }
    return false;
  }

  private activeCaseMemberInZone(caseId: string, zoneId: string, now: number): boolean {
    const { activeWindowSec } = this.emergentBounds();
    const members = new Set(this.db.listCaseMembers(caseId));
    for (const [playerId, activity] of this.activity) {
      if (!members.has(playerId)) continue;
      if (now - activity.at <= activeWindowSec * 1000 && activity.zoneId === zoneId) return true;
    }
    return false;
  }

  private anyActivePlayer(now: number): boolean {
    const { activeWindowSec } = this.emergentBounds();
    for (const activity of this.activity.values()) {
      if (now - activity.at <= activeWindowSec * 1000) return true;
    }
    return false;
  }

  private findNpcZoneConflict(
    caseId: string | undefined,
    actorId: string,
    zoneId: string,
    now: number,
  ): { caseId: string; zoneId: string } | null {
    for (const otherCase of this.db.listOpenCasesForWorld(this.worldId)) {
      if (otherCase.caseId === caseId) continue;
      for (const binding of this.db.listCaseNpcZones(otherCase.caseId)) {
        if (binding.actorId !== actorId || binding.zoneId === zoneId) continue;
        if (this.activeCaseMemberInZone(otherCase.caseId, binding.zoneId, now)) {
          return { caseId: otherCase.caseId, zoneId: binding.zoneId };
        }
      }
    }
    return null;
  }

  /**
   * Guardrails for world-mutating outputs in additive mode. Returns true when the
   * op may be emitted; every skip is audited and never throws.
   */
  private screenWorldOp(
    capability: string,
    params: Record<string, unknown>,
    caseId?: string,
    options: { serverScoped?: boolean } = {},
  ): boolean {
    if (!this.isAdditive() || !WORLD_MUTATING_OPS.has(capability)) return true;
    const now = Date.now();
    const bounds = this.emergentBounds();
    const actorId = typeof params.actorId === "string" ? params.actorId : undefined;
    const label = actorId ? `${capability} (${actorId})` : capability;
    const deny = (summary: string): false => {
      this.audit({ timestamp: now, source: "guard", summary });
      return false;
    };

    if (capability === "core:world_announce" && !options.serverScoped) {
      return deny(`Guardrail skip: core:world_announce blocked in additive mode`);
    }

    if (capability === "core:map_apply_settings") {
      if (this.anyActivePlayer(now)) {
        return deny(`Guardrail skip: core:map_apply_settings suppressed — active player present`);
      }
    } else if (capability !== "shop:set_discount") {
      const zones = new Set<string>();
      const paramsZone = typeof params.zoneId === "string" && params.zoneId ? params.zoneId : undefined;
      if ((capability === "core:npc_spawn" || capability === "core:npc_assign_zone") && paramsZone) {
        zones.add(paramsZone);
      }
      if ((capability === "core:npc_despawn" || capability === "core:npc_assign_zone") && actorId) {
        const npcState = this.db.getNpc(this.npcKey(caseId, actorId));
        if (npcState?.zoneId) zones.add(npcState.zoneId);
      }
      if (capability === "core:npc_despawn" && paramsZone) zones.add(paramsZone);
      for (const zoneId of zones) {
        if (this.activePlayerInZone(zoneId, now)) {
          return deny(`Guardrail skip: ${label} suppressed — active player in zone ${zoneId}`);
        }
      }
    }

    const caseKey = caseId ?? "ambient";
    const recent = (this.worldOpTimes.get(caseKey) ?? []).filter((t) => now - t < 60_000);
    this.worldOpTimes.set(caseKey, recent);
    if (recent.length >= bounds.maxWorldOpsPerMinute) {
      return deny(
        `Guardrail skip: ${label} rate cap (${bounds.maxWorldOpsPerMinute}/min) reached for case ${caseKey}`,
      );
    }

    const paramsZone = typeof params.zoneId === "string" && params.zoneId ? params.zoneId : undefined;
    if (
      bounds.conflictGuard &&
      (capability === "core:npc_spawn" || capability === "core:npc_assign_zone") &&
      actorId &&
      paramsZone
    ) {
      const conflict = this.findNpcZoneConflict(caseId, actorId, paramsZone, now);
      if (conflict) {
        return deny(
          `Guardrail skip: ${label} zone conflict — ${actorId} bound to ${conflict.zoneId} in case ${conflict.caseId} with active player`,
        );
      }
    }

    recent.push(now);
    this.worldOpTimes.set(caseKey, recent);
    if (
      (capability === "core:npc_spawn" || capability === "core:npc_assign_zone") &&
      actorId &&
      paramsZone &&
      caseId
    ) {
      this.db.upsertCaseNpcZone(caseId, actorId, paramsZone, now);
    }
    return true;
  }

  private applyStateDeltas(deltas: StateDelta[], playerId?: string, caseId?: string): void {
    for (const delta of deltas) {
      const scope = delta.scope === "server"
        ? this.serverScope()
        : delta.scope === "player" && playerId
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

  private executeStaticActions(
    actions: ActionSpec[],
    actorPlayerId?: string,
    caseId?: string,
    options: { allyActor?: boolean; beatBucket?: string; serverScoped?: boolean } = {},
  ): void {
    const beatBucket = options.beatBucket ?? "beat:static";
    const activeNodes = this.getActiveNodes(caseId);
    for (const action of actions) {
      const policy = getCapabilityPolicy(action.capability);
      if (!policy) {
        this.audit({
          timestamp: Date.now(),
          source: "guard",
          summary: `Pack action skipped: unknown capability '${action.capability}'`,
        });
        continue;
      }
      if (!emitterAllowed(policy, "pack")) {
        this.audit({
          timestamp: Date.now(),
          source: "guard",
          summary: `Pack action skipped: '${action.capability}' is not allowed for the pack emitter`,
        });
        continue;
      }
      if (!this.capabilities.isActive(action.capability)) continue;

      const actorNpc = typeof action.params.actorId === "string"
        ? this.castMap.get(action.params.actorId)
        : undefined;
      const npcRequirementCtx = actorNpc ?? { trainerProfile: undefined, shopId: undefined };

      const emitIfAllowed = (params: Record<string, unknown>, targetPlayerId?: string): void => {
        const targetPlayer = targetPlayerId ? this.db.getPlayer(targetPlayerId) : undefined;
        const partyStatus = targetPlayer ? this.partyStatusOf(targetPlayer) : "unknown";
        if (!requirementsMet(policy, { npc: npcRequirementCtx, partyStatus })) {
          this.audit({
            timestamp: Date.now(),
            source: "guard",
            summary: `Pack action skipped: requirements unmet for '${action.capability}'`,
          });
          return;
        }
        if (!this.screenWorldOp(action.capability, params, caseId, { serverScoped: options.serverScoped })) return;
        const guarded = this.guard.validate({
          beatBucket,
          playerId: targetPlayerId,
          caseId,
          partyStatus,
          activeNodes,
          deltas: [],
          commands: [{ capability: action.capability, params }],
        });
        if (guarded.approvedCommands.length === 0) {
          for (const rejected of guarded.rejected) {
            this.audit({
              timestamp: Date.now(),
              source: "guard",
              summary: `Pack action rejected: ${rejected.reason}`,
            });
          }
          return;
        }
        const approved = guarded.approvedCommands[0]!;
        this.emitAuthorized(approved.capability, approved.params, "pack");
      };

      if (action.target === "all_players") {
        if (this.isAdditive()) {
          const ids = caseId ? this.db.listCaseMembers(caseId) : [];
          for (const id of ids) {
            emitIfAllowed({ ...action.params, playerId: id }, id);
          }
          continue;
        }
        const players = this.db.listPlayers();
        if (players.length === 0) {
          emitIfAllowed({ ...action.params });
        } else {
          for (const p of players) {
            emitIfAllowed({ ...action.params, playerId: p.playerId }, p.playerId);
          }
        }
      } else if (action.target === "actor" && (actorPlayerId || options.allyActor)) {
        if (options.allyActor && this.isAdditive() && caseId) {
          const members = this.db.listCaseMembers(caseId);
          if (WORLD_MUTATING_OPS.has(action.capability)) {
            if (members.length > 0) emitIfAllowed({ ...action.params });
          } else {
            for (const id of members) {
              emitIfAllowed({ ...action.params, playerId: id }, id);
            }
          }
          continue;
        }
        if (actorPlayerId) emitIfAllowed({ ...action.params, playerId: actorPlayerId }, actorPlayerId);
      } else {
        emitIfAllowed({ ...action.params });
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
      this.emitEngine("core:map_apply_settings", mapCfg as unknown as Record<string, unknown>);
    }
    if (this.pack.map?.cobblemonSpawning && this.capabilities.isActive("cobblemon:apply_spawn_rules")) {
      this.emitEngine("cobblemon:apply_spawn_rules", this.pack.map.cobblemonSpawning as unknown as Record<string, unknown>);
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
    this.emitEngine("shop:sync_catalog", {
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
      this.emitEngine("core:npc_spawn", {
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
        this.emitEngine("core:world_announce", { text: update.message, tone: "story" });
      }
      this.evaluateTransitions(event.playerId);
    }
    if (this.capabilities.isActive("core:objective_notify")) {
      for (const id of update.recipients) {
        this.emitEngine("core:objective_notify", { playerId: id, title: this.council!.config.title, description: update.message });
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
    const createFreshCase = (): string => {
      const caseId = randomUUID();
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
      return caseId;
    };
    if (open) {
      caseId = open.caseId;
      this.seedPlayerDeclaredFacts(caseId, player.playerId);
      this.activateLeadNode(caseId, lead);
    } else if (this.progressionMode() === "per_player") {
      // per_player: never auto-join another player's case or a same-lead case.
      caseId = createFreshCase();
    } else {
      // D13: a lone player accepting any lead joins a companion's open case when one exists.
      const companionCases = this.companionsOf(player.playerId)
        .map((comp) => {
          const compCase = this.db.findOpenCaseForPlayer(this.worldId, comp.playerId);
          return compCase ? { compCase, seconds: comp.seconds } : null;
        })
        .filter((entry): entry is { compCase: CaseRow; seconds: number } => Boolean(entry))
        .sort((a, b) => b.seconds - a.seconds || a.compCase.createdAt - b.compCase.createdAt);
      const companionCase = companionCases[0]?.compCase;
      if (companionCase) {
        caseId = companionCase.caseId;
        this.db.addCaseMember(caseId, player.playerId);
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
          caseId = createFreshCase();
        }
      }
    }
    if (actorId) {
      for (const key of this.actorConversationKeys(actorId, player.playerId, prevCaseId, caseId)) {
        this.locks.release(key, player.playerId);
        this.clearConversation(key);
      }
    }
    this.syncJournal(player.playerId, caseId);
    this.syncShops(player.playerId, caseId);
    this.syncObjectiveWaypoint(player.playerId, undefined, caseId);
    this.presentChoicesForActiveNodes(player.playerId, caseId);
    this.evaluateNpcActionRules(player.playerId, caseId);
    if (actorId) {
      this.emitEngine("core:dialogue_close", { playerId: player.playerId, actorId, reason: "lead_accepted" });
    }
    return true;
  }

  private progressionMode(): "hybrid" | "shared" | "per_player" {
    return this.pack.manifest.progressionMode;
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
      // Server-targeted bindings may fire without an open case; world/player bindings stay case-gated.
    } else if (!this.council) {
      return;
    }

    const subject: Record<string, unknown> = {
      ...event.payload,
      eventType: event.eventType,
      zoneId: event.zoneId ?? event.payload.zoneId,
      actorId: event.actorId ?? event.payload.actorId,
    };
    const now = Date.now();
    const world = this.getWorldState(caseId);
    let firedAny = false;

    for (let index = 0; index < bindings.length; index++) {
      const binding = bindings[index]!;
      if (binding.on !== event.eventType) continue;
      if (!eventBindingMatches(binding, subject)) continue;

      const serverTarget = binding.set?.scope === "server" || binding.increment?.scope === "server";
      if (this.isAdditive() && !serverTarget && (!caseId || !player)) continue;
      const scopeKey = this.isAdditive() ? (serverTarget ? "server" : `case:${caseId}`) : "legacy";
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
        } else if (this.isAdditive() && binding.set.scope === "world" && !caseId) {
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
          (this.isAdditive() && binding.increment.scope === "world" && !caseId) ||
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

  /** Proximity pings update the companionship ledger and never resolve a player. */
  private recordProximity(event: EventMessage): void {
    const rawPairs = Array.isArray(event.payload.pairs) ? event.payload.pairs : [];
    const rawWindow = typeof event.payload.windowSec === "number"
      ? event.payload.windowSec
      : Number(event.payload.windowSec);
    const windowSec = Number.isFinite(rawWindow) && rawWindow > 0
      ? Math.min(60, Math.max(1, rawWindow))
      : 10;
    const at = Number.isFinite(event.timestamp) ? event.timestamp : Date.now();
    for (const pair of rawPairs) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const a = typeof pair[0] === "string" ? pair[0].trim() : "";
      const b = typeof pair[1] === "string" ? pair[1].trim() : "";
      if (!a || !b || a === b) continue;
      this.db.bumpCompanionship(this.worldId, a, b, windowSec, at);
    }
  }

  /** D15: track per-player recent activity {zoneId, at} from every event carrying a playerId. */
  private notePlayerActivity(event: EventMessage): void {
    if (!event.playerId) return;
    const at = Number.isFinite(event.timestamp) ? event.timestamp : Date.now();
    const payloadZone = typeof event.payload.zoneId === "string" ? event.payload.zoneId : undefined;
    const explicitZone = typeof event.zoneId === "string" && event.zoneId ? event.zoneId : payloadZone;
    const zoneId =
      explicitZone ||
      this.db.getPlayer(event.playerId)?.zoneId ||
      this.activity.get(event.playerId)?.zoneId ||
      null;
    this.activity.set(event.playerId, { zoneId, at });
  }

  /** D14: non-member allies trigger transitions for the allied cases they are helping. */
  private evaluateAlliedCases(event: EventMessage): void {
    if (!this.isAdditive()) return;
    const playerId = event.playerId;
    if (!playerId) return;
    if (!this.db.getPlayer(playerId)) return;
    if (this.db.findOpenCaseForPlayer(this.worldId, playerId)) return;
    const now = Date.now();
    const nearbyOverride = { playerId, nearbyPlayerIds: event.nearbyPlayerIds ?? [] };
    for (const openCase of this.db.listOpenCasesForWorld(this.worldId)) {
      const allies = this.alliedHelpersOfCase(openCase.caseId, now, nearbyOverride);
      if (!allies.some((ally) => ally.playerId === playerId)) continue;
      this.runTransitions(playerId, openCase.caseId, {
        ally: true,
        nearbyPlayerIds: event.nearbyPlayerIds ?? [],
      });
    }
  }

  /** Main event handler: deterministic rules run first; LLMs are invoked only when needed. */
  async handleEvent(event: EventMessage): Promise<void> {
    if (event.eventType === "core:proximity") {
      this.recordProximity(event);
      return;
    }
    this.notePlayerActivity(event);
    await this.handleGameEvent(event);
    this.evaluateAlliedCases(event);
  }

  private async handleGameEvent(event: EventMessage): Promise<void> {
    const player = event.playerId ? this.ensurePlayer(event.playerId, event.playerName) : undefined;
    const caseId = this.isAdditive() ? this.currentCaseId(player?.playerId) : undefined;
    const w = this.getWorldState(caseId);
    this.evaluateEventBindings(event, player, caseId);

    if (event.eventType.startsWith("council.")) {
      if (!this.campaign || !player) return;
      if (!this.council && this.capabilities.isActive("core:objective_notify")) {
        this.emitEngine("core:objective_notify", { playerId: player.playerId, title: "Council",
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
          if (caseId) this.presentChoicesForActiveNodes(player.playerId, caseId);
          this.evaluateNpcActionRules(player.playerId, caseId);
          if (this.capabilities.isActive("cobblemon:inspect_party")) {
            this.emitEngine("cobblemon:inspect_party", { playerId: player.playerId });
          }
          if (!this.isAdditive()) {
            const entry = this.getActiveNodes()[0];
            if (entry?.objectives[0] && this.capabilities.isActive("core:objective_notify")) {
              this.emitEngine("core:objective_notify", {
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
        if (player) {
          this.locks.releasePlayer(player.playerId);
          this.clearConversationsForPlayer(player.playerId);
        }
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
              const badgeCountSpec = this.pack.bounds.statePolicy.declared.badges_count;
              const globalScope = badgeCountSpec?.scope === "server" ? "server" : this.worldScope(caseId);
              const globalBadges = Math.max(Number(this.db.getFact(globalScope, "badges_count")?.value ?? 0), badgeCount);
              this.db.setFact(globalScope, "badges_count", "declared", globalBadges, `${player.name} earned ${badgeId}`);
              const badgeSpec = this.pack.bounds.statePolicy.declared[badgeId];
              if (badgeSpec && (badgeSpec.scope === "server" || badgeSpec.scope === "world")) {
                const scope = badgeSpec.scope === "server" ? "server" : this.worldScope(caseId);
                this.db.setFact(scope, badgeId, "declared", true, `${player.name} defeated ${npc.name}`);
              }
              if (!this.isAdditive()) {
                this.emitEngine("core:world_announce", {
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
        if (event.eventType === "dialogue.choice" && event.actorId.startsWith("prompt_")) {
          const choiceId = typeof event.payload.choiceId === "string" ? event.payload.choiceId : "";
          this.handleNodeChoice(player, event.actorId, choiceId, caseId);
          return;
        }
        if (!this.allowInboundDialogue(player)) return;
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
          for (const key of this.actorConversationKeys(event.actorId, player.playerId, caseId)) {
            this.locks.release(key, player.playerId);
            this.clearConversation(key);
          }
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

  private prepareMicroCommand(
    npcSpec: CastMember,
    player: PlayerThreadRow,
    partyStatus: "empty" | "nonempty" | "unknown",
    command: ProposedCommand,
  ):
    | {
        ok: true;
        policy: CapabilityPolicy;
        hydrated: ProposedCommand;
        modelParams: Record<string, string | number | boolean>;
        requiresReview: boolean;
      }
    | { ok: false; reason: string } {
    const policy = getCapabilityPolicy(command.capability);
    if (!policy) {
      return { ok: false, reason: "Unknown capability is not permitted." };
    }
    if (!emitterAllowed(policy, "micro")) {
      return { ok: false, reason: `This NPC cannot use '${command.capability}' in dialogue.` };
    }
    if (!npcAllowsCapability(npcSpec, command.capability)) {
      return { ok: false, reason: "This NPC is not authorized to perform that action." };
    }
    if (!requirementsMet(policy, { npc: npcSpec, partyStatus })) {
      return { ok: false, reason: "This NPC cannot perform that action right now." };
    }
    const normalized = validateModelPolicyParams(policy, command.params);
    if (!normalized.ok) {
      return { ok: false, reason: `Invalid parameters: ${normalized.reason}` };
    }
    const serverOwned = resolveServerOwnedPolicyParams(policy, {
      playerId: player.playerId,
      npc: npcSpec,
    });
    if (!serverOwned.ok) {
      return { ok: false, reason: serverOwned.reason };
    }
    return {
      ok: true,
      policy,
      hydrated: hydratePolicyCommand(policy, normalized.params, serverOwned.params),
      modelParams: normalized.params,
      requiresReview: approvalForEmitter(policy, "micro") === "director",
    };
  }

  private validateMicroDelta(
    raw: unknown,
  ): { ok: true; delta: StateDelta & { scope: "world" | "player" } } | { ok: false; reason: string } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, reason: "State delta must be an object" };
    }
    const record = raw as Record<string, unknown>;
    const rawScope = record.scope ?? "world";
    if (rawScope === "server") {
      return { ok: false, reason: "Server-scoped state deltas are pack-authored only" };
    }
    if (rawScope !== "world" && rawScope !== "player") {
      return { ok: false, reason: "State delta has an invalid scope" };
    }
    const scope: "world" | "player" = rawScope;
    const rawOp = record.op ?? "set";
    if (rawOp !== "set" && rawOp !== "increment" && rawOp !== "append_unique") {
      return { ok: false, reason: "State delta has an invalid operation" };
    }
    const op: StateDelta["op"] = rawOp;
    const key = record.key;
    if (typeof key !== "string" || key.length === 0) {
      return { ok: false, reason: "State delta key must be a non-empty string" };
    }
    if (key.startsWith("canon.")) {
      return { ok: false, reason: "Cannot mutate immutable canon facts" };
    }
    const value = record.value;
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isFinite(value))
    ) {
      return { ok: false, reason: "State delta value must be a string, finite number or boolean" };
    }
    if (op === "increment" && typeof value !== "number") {
      return { ok: false, reason: "Increment state delta requires a number value" };
    }
    if (record.reason !== undefined && typeof record.reason !== "string") {
      return { ok: false, reason: "State delta reason must be a string" };
    }

    const statePolicy = this.pack.bounds.statePolicy;
    const declared = statePolicy.declared[key];
    if (declared) {
      if (declared.immutable) {
        return { ok: false, reason: `Declared key '${key}' is immutable` };
      }
      if (declared.scope !== scope) {
        return { ok: false, reason: `Scope mismatch for '${key}'` };
      }
      switch (declared.type) {
        case "boolean":
          if (typeof value !== "boolean") {
            return { ok: false, reason: `Expected boolean for '${key}'` };
          }
          break;
        case "number":
          if (typeof value !== "number") {
            return { ok: false, reason: `Expected number for '${key}'` };
          }
          break;
        case "string":
          if (typeof value !== "string") {
            return { ok: false, reason: `Expected string for '${key}'` };
          }
          break;
        case "enum":
          if (typeof value !== "string" || !declared.values?.includes(value)) {
            return { ok: false, reason: `Invalid enum value for '${key}'` };
          }
          break;
      }
    } else {
      const emergent = statePolicy.emergent;
      if (!emergent.enabled) {
        return { ok: false, reason: "Emergent state is disabled by pack bounds" };
      }
      if (!key.startsWith(emergent.namespacePrefix)) {
        return { ok: false, reason: `Undeclared state key '${key}' outside emergent namespace` };
      }
      const escapedPrefix = emergent.namespacePrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (!new RegExp(`^${escapedPrefix}[a-z][a-z0-9_]*$`).test(key)) {
        return {
          ok: false,
          reason: `Emergent key '${key}' must match '${emergent.namespacePrefix}<snake_case>'`,
        };
      }
      if (typeof value === "string" && value.length > emergent.maxStringLength) {
        return { ok: false, reason: "Emergent string exceeds maxStringLength" };
      }
    }

    const reason = typeof record.reason === "string" ? record.reason : undefined;
    return {
      ok: true,
      delta: {
        scope,
        key,
        op,
        value,
        ...(reason !== undefined ? { reason } : {}),
      },
    };
  }

  private reviewItemProblem(item: DirectorReviewItem): string | null {
    if (item.kind === "command") {
      const keys = Object.keys(item.params);
      if (keys.length > DIRECTOR_REVIEW_LIMITS.maxParamKeys) {
        return `Too many parameters for director review (max ${DIRECTOR_REVIEW_LIMITS.maxParamKeys})`;
      }
      if (item.capability.length > DIRECTOR_REVIEW_LIMITS.maxStringLength) {
        return "Capability id exceeds director review limit";
      }
      for (const [key, value] of Object.entries(item.params)) {
        if (key.length > DIRECTOR_REVIEW_LIMITS.maxStringLength) {
          return "Parameter name exceeds director review limit";
        }
        if (typeof value === "string" && value.length > DIRECTOR_REVIEW_LIMITS.maxStringLength) {
          return `Parameter '${key}' exceeds director review limit (${DIRECTOR_REVIEW_LIMITS.maxStringLength})`;
        }
      }
    } else {
      if (item.key.length > DIRECTOR_REVIEW_LIMITS.maxStringLength) {
        return "State key exceeds director review limit";
      }
      if (typeof item.value === "string" && item.value.length > DIRECTOR_REVIEW_LIMITS.maxStringLength) {
        return `State value exceeds director review limit (${DIRECTOR_REVIEW_LIMITS.maxStringLength})`;
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(item), "utf8");
    if (bytes > DIRECTOR_REVIEW_LIMITS.maxItemBytes) {
      return `Proposal exceeds director review item limit (${DIRECTOR_REVIEW_LIMITS.maxItemBytes} bytes)`;
    }
    return null;
  }

  private prepareMicroProposals(
    draft: NpcResponderOutput,
    npcSpec: CastMember,
    player: PlayerThreadRow,
    partyStatus: "empty" | "nonempty" | "unknown",
  ): {
    rejected: MicroRejection[];
    commands: PreparedMicroCommand[];
    deltas: PreparedMicroDelta[];
    items: DirectorReviewItem[];
  } {
    const rejected: MicroRejection[] = [];
    const commandEntries: Array<{ entry: PreparedMicroCommand; item?: DirectorReviewItem }> = [];
    const deltaEntries: Array<{ entry: PreparedMicroDelta; item: DirectorReviewItem }> = [];
    const candidateItems: DirectorReviewItem[] = [];

    for (const command of draft.proposedCommands) {
      const prepared = this.prepareMicroCommand(npcSpec, player, partyStatus, command);
      if (!prepared.ok) {
        rejected.push({ kind: "command", item: command, reason: prepared.reason });
        continue;
      }
      const entry: PreparedMicroCommand = {
        original: command,
        hydrated: prepared.hydrated,
      };
      if (!prepared.requiresReview) {
        commandEntries.push({ entry });
        continue;
      }
      const item: DirectorReviewItem = {
        index: -1,
        kind: "command",
        capability: prepared.policy.id,
        params: prepared.modelParams,
      };
      const problem = this.reviewItemProblem(item);
      if (problem) {
        rejected.push({ kind: "command", item: command, reason: problem });
        continue;
      }
      candidateItems.push(item);
      commandEntries.push({ entry, item });
    }

    const rawDeltas = Array.isArray(draft.stateDeltas) ? draft.stateDeltas : [];
    rawDeltas.forEach((rawDelta, index) => {
      if (index >= 6) {
        rejected.push({ kind: "delta", item: rawDelta, reason: "Too many state changes (max 6)" });
        return;
      }
      const validated = this.validateMicroDelta(rawDelta);
      if (!validated.ok) {
        rejected.push({ kind: "delta", item: rawDelta, reason: validated.reason });
        return;
      }
      const item: DirectorReviewItem = {
        index: -1,
        kind: "delta",
        scope: validated.delta.scope,
        key: validated.delta.key,
        op: validated.delta.op,
        value: validated.delta.value,
      };
      const problem = this.reviewItemProblem(item);
      if (problem) {
        rejected.push({ kind: "delta", item: rawDelta, reason: problem });
        return;
      }
      candidateItems.push(item);
      deltaEntries.push({
        entry: { original: rawDelta, delta: validated.delta },
        item,
      });
    });

    const totalChars = candidateItems.reduce(
      (sum, item) => sum + JSON.stringify(item).length,
      0,
    );
    if (
      candidateItems.length > DIRECTOR_REVIEW_LIMITS.maxItems ||
      totalChars > DIRECTOR_REVIEW_LIMITS.maxTotalChars
    ) {
      const reason = candidateItems.length > DIRECTOR_REVIEW_LIMITS.maxItems
        ? `Too many proposals for director review (max ${DIRECTOR_REVIEW_LIMITS.maxItems})`
        : `Proposals exceed director review size limit (${DIRECTOR_REVIEW_LIMITS.maxTotalChars} chars)`;
      for (const entry of commandEntries) {
        if (entry.item) rejected.push({ kind: "command", item: entry.entry.original, reason });
      }
      for (const entry of deltaEntries) {
        rejected.push({ kind: "delta", item: entry.entry.original, reason });
      }
      return {
        rejected,
        commands: commandEntries.filter((entry) => !entry.item).map((entry) => entry.entry),
        deltas: [],
        items: [],
      };
    }

    const items = candidateItems.map((item, index) => {
      item.index = index;
      return item;
    });
    const commands: PreparedMicroCommand[] = [];
    for (const entry of commandEntries) {
      if (entry.item) entry.entry.reviewIndex = entry.item.index;
      commands.push(entry.entry);
    }
    const deltas: PreparedMicroDelta[] = [];
    for (const entry of deltaEntries) {
      entry.entry.reviewIndex = entry.item.index;
      deltas.push(entry.entry);
    }
    return { rejected, commands, deltas, items };
  }

  private async handleNpcTurn(
    player: PlayerThreadRow,
    actorId: string,
    inputKind: "interact" | "choice" | "free_text" | "engage",
    playerInput: string,
    choiceId: string | undefined,
    nearbyPlayerIds: string[],
    event: EventMessage,
  ): Promise<void> {
    const caseId = this.isAdditive() ? this.currentCaseId(player.playerId) : undefined;
    // Parallel NPCs serialize each player's own turns only, so different players
    // can run their conversation instances for the same NPC concurrently.
    const tailKey = this.conversationKey(
      this.npcKey(caseId, actorId),
      actorId,
      player.playerId,
    );
    const previous = this.npcTurnTails.get(tailKey);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    this.npcTurnTails.set(tailKey, tail);
    try {
      if (previous) await previous;
      await this.handleNpcTurnSerial(player, actorId, inputKind, playerInput, choiceId, nearbyPlayerIds, event);
    } finally {
      if (this.npcTurnTails.get(tailKey) === tail) this.npcTurnTails.delete(tailKey);
      release();
    }
  }

  private async handleNpcTurnSerial(
    player: PlayerThreadRow,
    actorId: string,
    inputKind: "interact" | "choice" | "free_text" | "engage",
    playerInput: string,
    choiceId: string | undefined,
    nearbyPlayerIds: string[],
    event: EventMessage,
  ): Promise<void> {
    const caseId = this.isAdditive() ? this.currentCaseId(player.playerId) : undefined;
    const mandatory = this.pendingMandatoryChoice(player.playerId, caseId);
    if (mandatory && caseId) {
      // Authored decision prompts are not bypassable by talking around them.
      this.presentNodeChoice(mandatory, player.playerId, caseId, { force: true });
      return;
    }
    const npcSpec = this.castMap.get(actorId);
    const npcStateKey = this.npcKey(caseId, actorId);
    if (npcSpec && !this.db.getNpc(npcStateKey)) {
      this.seedNpcFor(npcSpec, caseId);
    }
    const npcState = this.db.getNpc(npcStateKey);
    if (!npcSpec || !npcState) {
      this.emitEngine("core:dialogue_open", {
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

    // Exclusive NPCs: one active conversation per NPC (per case in additive mode)
    // behind a busy lock. Parallel NPCs: each player has their own instance key.
    const lockKey = this.conversationKey(npcStateKey, actorId, player.playerId);
    const lock = this.locks.acquire(lockKey, player.playerId);
    if (!lock.acquired) {
      const holder = lock.holder ? this.db.getPlayer(lock.holder)?.name ?? "another trainer" : "someone else";
      this.emitEngine("core:dialogue_open", {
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

    const now = Date.now();
    const existingConv = this.conversationTurns.get(lockKey);
    const conv =
      existingConv && existingConv.playerId === player.playerId && now - existingConv.lastAt <= 90_000
        ? existingConv
        : { playerId: player.playerId, turns: 0, lastAt: now };

    // D19: explicit goodbye choice closes without a model call or memory write.
    if (inputKind === "choice" && choiceId === "goodbye") {
      this.closeDialogueDeterministically(
        player,
        actorId,
        npcSpec,
        lockKey,
        "See you around.",
        "goodbye",
        npcState.mood,
      );
      return;
    }

    if (!this.llm.canRunMicro()) {
      this.llm.recordInteractorBlock();
      this.closeDialogueDeterministically(
        player,
        actorId,
        npcSpec,
        lockKey,
        "I haven't got more to say right now. Come back later.",
        "interactor_budget",
        npcState.mood,
      );
      return;
    }

    const { maxTurns, maxFreeText } = this.dialogueLimits();
    const turnNumber = conv.turns + 1;
    if (turnNumber > maxTurns) {
      this.closeDialogueDeterministically(
        player,
        actorId,
        npcSpec,
        lockKey,
        "That's enough talk for now. We'll pick it up another time.",
        "conversation_limit",
        npcState.mood,
      );
      return;
    }

    const droppedReason = inputKind === "interact" || inputKind === "engage" ? null : irrelevantReason(playerInput, maxFreeText);
    if (droppedReason) {
      conv.turns = turnNumber;
      conv.lastAt = now;
      this.conversationTurns.set(lockKey, conv);
      const closing = turnNumber >= maxTurns;
      const shopMeta = npcSpec.shopId ? { shopId: npcSpec.shopId } : {};
      this.emitEngine("core:dialogue_update", {
        playerId: player.playerId,
        actorId,
        npcName: npcSpec.name,
        npcRole: npcSpec.role,
        skinPreset: npcSpec.appearance.skinPreset,
        badgeColor: npcSpec.appearance.badgeColor,
        text: "Let's keep to what matters here.",
        tone: "wary",
        choices: closing ? [] : [{ id: "goodbye", label: "Leave them be" }],
        allowFreeText: false,
        ...shopMeta,
      });
      if (closing) {
        this.emitEngine("core:dialogue_close", { playerId: player.playerId, actorId, reason: "conversation_limit" });
        this.locks.release(lockKey, player.playerId);
        this.clearConversation(lockKey);
      }
      this.audit({
        timestamp: now,
        source: "guard",
        summary: `Dropped irrelevant input (${droppedReason}) from ${player.name} for ${actorId} (no model call)`,
      });
      return;
    }

    conv.turns = turnNumber;
    conv.lastAt = now;
    this.conversationTurns.set(lockKey, conv);

    await this.responderPool.run(async () => {
      const currentPlayer = this.db.getPlayer(player.playerId);
      if (currentPlayer) Object.assign(player, currentPlayer);
      const currentNpc = this.db.getNpc(npcStateKey);
      if (currentNpc) Object.assign(npcState, currentNpc);
      const activeNodes = this.getActiveNodes(caseId);
      const queryText = `${npcSpec.name} ${playerInput} ${activeNodes.map((n) => n.title).join(" ")}`;
      // Conversation memory is keyed by the instance so parallel NPCs keep each
      // player's instance memory separate; shared NPC state stays under npcStateKey.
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

      if (inputKind === "interact" || inputKind === "engage") await this.refreshParty(player);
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
        capabilities: this.microCapabilitiesFor(npcSpec, partyStatus),
        relationship,
        offeredLeads: offeredLeads.map((l) => ({ id: l.id, title: l.title })),
        companionsPresent: this.companionsOf(player.playerId)
          .filter((c) => c.near)
          .map((c) => ({ name: c.name, minutes: Math.max(1, Math.round(c.seconds / 60)) })),
        alliedHelpers: caseId
          ? this.alliedHelpersOfCase(caseId)
              .filter((ally) => ally.playerId !== player.playerId)
              .map((ally) => ({ name: ally.name }))
          : [],
        conversationTurn: turnNumber,
        maxConversationTurns: maxTurns,
      };
      const beatBucket = `beat:${activeNodes[0]?.id ?? "free"}`;
      const maxPartyLevel = player.party.reduce((m, p) => Math.max(m, p.level), 0);
      const cachePlan = this.dialogueCache.enabled(this.llm.config.micro.provider)
        ? buildDialogueCachePlan(microContext, {
            worldId: this.worldId,
            caseId: caseId ?? null,
            playerId: player.playerId,
          })
        : null;
      const cachedOutput = cachePlan ? this.dialogueCache.lookup(cachePlan) : null;
      const cacheKeyRecordedThisConversation = Boolean(
        cachePlan && this.conversationCacheKeys.get(lockKey)?.has(cachePlan.cacheKey),
      );
      let source: "llm" | "mock" | "cache";
      let output: NpcResponderOutput;
      let guarded: GuardResult;
      let rejected: Array<{ kind: string; item: unknown; reason: string }>;
      let storedInCache = false;

      if (cachedOutput) {
        // D27 hit path: cached output is pure dialogue (no commands/deltas), so skip
        // the provider, review, hydration and feedback; guards still return an empty shape.
        output = cachedOutput;
        source = "cache";
        guarded = this.guard.validate({
          beatBucket,
          playerId: player.playerId,
          caseId,
          maxPartyLevel: maxPartyLevel || undefined,
          partyStatus,
          activeNodes,
          deltas: [],
          commands: [],
        });
        rejected = [];
      } else {
        let draft: NpcResponderOutput;
        try {
          const result = await this.llm.runMicro(
            cachePlan?.scope === "global" ? neutralizeMicroContextForGlobal(microContext) : microContext,
            { playerId: player.playerId, caseId },
          );
          draft = result.output;
          source = result.source;
        } catch (err) {
          if (err instanceof LlmBudgetError) {
            this.llm.recordInteractorBlock();
            this.closeDialogueDeterministically(
              player,
              actorId,
              npcSpec,
              lockKey,
              "I haven't got more to say right now. Come back later.",
              "interactor_budget",
              npcState.mood,
            );
            return;
          }
          throw err;
        }

        const prepared = this.prepareMicroProposals(draft, npcSpec, player, partyStatus);
        const rejection: Array<{ kind: string; item: unknown; reason: string }> = [
          ...prepared.rejected,
        ];
        const approvedIndices = new Set<number>();
        const reviewRejectReasons = new Map<number, string>();
        if (prepared.items.length > 0) {
          const brief: DirectorReviewBrief = {
            npc: { id: npcSpec.id, name: npcSpec.name, role: npcSpec.role },
            inputKind,
            topic,
            activeNodeIds: activeNodes.map((node) => node.id),
            canon: {
              facts: this.pack.bounds.canon.facts.map((fact) => `${fact.id}: ${fact.statement}`),
              forbiddenTopics: [...this.pack.bounds.canon.forbiddenTopics],
              toneRules: [...this.pack.bounds.canon.toneRules],
            },
            items: prepared.items,
          };
          let decision: DirectorReviewDecision | undefined;
          try {
            decision = await this.llm.reviewActions(brief, {
              playerId: player.playerId,
              caseId,
            });
          } catch {
            decision = undefined;
          }
          if (decision) {
            for (const index of decision.approvedIndices ?? []) {
              if (Number.isInteger(index) && index >= 0 && index < prepared.items.length) {
                approvedIndices.add(index);
              }
            }
            for (const rejectedItem of decision.rejected ?? []) {
              const index = rejectedItem.index;
              if (Number.isInteger(index) && index >= 0 && index < prepared.items.length) {
                const reason =
                  typeof rejectedItem.reason === "string" && rejectedItem.reason.trim()
                    ? rejectedItem.reason.trim().slice(0, DIRECTOR_REVIEW_LIMITS.maxReasonLength)
                    : "The story director rejected this proposal.";
                reviewRejectReasons.set(index, reason);
              }
            }
          }
        }

        const approvedCommands: ProposedCommand[] = [];
        const approvedDeltas: StateDelta[] = [];
        for (const entry of prepared.commands) {
          if (entry.reviewIndex === undefined) {
            approvedCommands.push(entry.hydrated);
            continue;
          }
          const index = entry.reviewIndex;
          if (approvedIndices.has(index) && !reviewRejectReasons.has(index)) {
            approvedCommands.push(entry.hydrated);
          } else {
            rejection.push({
              kind: "command",
              item: entry.original,
              reason:
                reviewRejectReasons.get(index) ?? "The story director did not approve this action.",
            });
          }
        }
        for (const entry of prepared.deltas) {
          const index = entry.reviewIndex;
          if (index !== undefined && approvedIndices.has(index) && !reviewRejectReasons.has(index)) {
            approvedDeltas.push(entry.delta);
          } else {
            rejection.push({
              kind: "delta",
              item: entry.original,
              reason:
                (index !== undefined ? reviewRejectReasons.get(index) : undefined) ??
                "The story director did not approve this state change.",
            });
          }
        }

        guarded = this.guard.validate({
          beatBucket,
          playerId: player.playerId,
          caseId,
          maxPartyLevel: maxPartyLevel || undefined,
          partyStatus,
          activeNodes,
          deltas: approvedDeltas,
          commands: approvedCommands,
        });
        rejected = [...rejection, ...guarded.rejected];
        output = rejected.length > 0
          ? await this.llm.respondToActionFeedback(microContext, draft, rejected, guarded.approvedCommands, {
              playerId: player.playerId,
              caseId,
            })
          : draft;
        if (cachePlan && source === "llm" && isCacheableResponderOutput(output, rejected.length)) {
          this.dialogueCache.store(cachePlan, output);
          storedInCache = true;
        }
      }

      const skipCacheMemory =
        source === "cache" &&
        (cacheKeyRecordedThisConversation ||
          this.hasLatestConversationMemory(lockKey, player.playerId, output.memoryNote));
      this.db.transaction(() => {
        if (!rejected.some((r) => r.kind === "command")) {
          this.applyStateDeltas(guarded.approvedDeltas, player.playerId, caseId);
        }
        const freshNpc = this.db.getNpc(npcStateKey)!;
        const nextRel = Math.max(-5, Math.min(10, (freshNpc.relationships[player.playerId] ?? 0) + output.relationshipDelta));
        freshNpc.relationships[player.playerId] = nextRel;
        freshNpc.mood = output.tone;
        freshNpc.updatedAt = Date.now();
        this.db.upsertNpc(freshNpc);
        if (!skipCacheMemory) {
          this.db.addNpcMemory(lockKey, "conversation", output.memoryNote, player.playerId, [player.name, inputKind, actorId]);
        }
      });
      if (cachePlan && (source === "cache" || storedInCache)) {
        this.rememberConversationCacheKey(lockKey, cachePlan.cacheKey);
      }

      this.audit({
        timestamp: Date.now(),
        source: source === "cache" ? "cache" : "micro",
        summary: `[${source}] ${actorId} <-> ${player.name}: "${output.spokenText.slice(0, 72)}"`,
        rejected: rejected.map((r) => ({ kind: r.kind, reason: r.reason })),
      });

      // Dispatch dialogue UI first, then approved side-effect commands
      const shopMeta = npcSpec.shopId ? { shopId: npcSpec.shopId } : {};
      const forceClose = output.endConversation || turnNumber >= maxTurns;
      if (forceClose) {
        this.emitEngine("core:dialogue_update", {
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
        this.emitEngine("core:dialogue_close", {
          playerId: player.playerId,
          actorId,
          reason: output.endConversation ? "ended" : "conversation_limit",
        });
        this.locks.release(lockKey, player.playerId);
        this.clearConversation(lockKey);
      } else {
        const cap = inputKind === "interact" || inputKind === "engage" ? "core:dialogue_open" : "core:dialogue_update";
        const choices = [
          ...output.choices.filter((c) => !c.id.startsWith("lead:")),
          ...offeredLeads.map((lead) => ({ id: `lead:${lead.id}`, label: lead.title })),
        ];
        this.emitEngine(cap, {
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
        if (!this.screenWorldOp(cmd.capability, cmd.params, caseId)) continue;
        this.emitAuthorized(cmd.capability, cmd.params, "micro");
      }

      // Broadcast overhearing to nearby players
      const listeners = nearbyPlayerIds.filter((id) => id !== player.playerId);
      if (listeners.length > 0 && this.capabilities.isActive("core:overhear_notify")) {
        const excerpt = `${npcSpec.name} (to ${player.name}): "${output.spokenText.slice(0, 120)}"`;
        this.emitEngine("core:overhear_notify", {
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
    const transitions = this.runTransitions(playerId, effectiveCaseId, {});
    this.evaluateNpcActionRules(playerId, effectiveCaseId);
    return transitions;
  }

  /**
   * Deterministic NPC action rules (R5-driven): evaluates pack-authored `bounds.npcActions`
   * predicates against current state (including server-scope facts) and emits their
   * pack actions through the normal bounds/policy pipeline. No model call is involved.
   */
  private evaluateNpcActionRules(playerId?: string, caseId?: string): void {
    const rules = this.pack.bounds.npcActions;
    if (rules.length === 0 || this.evaluatingNpcActions) return;
    this.evaluatingNpcActions = true;
    try {
      const additive = this.isAdditive();
      const effectiveCaseId = additive ? (caseId ?? (playerId ? this.currentCaseId(playerId) : undefined)) : undefined;
      const now = Date.now();
      const evaluateContext = (ruleIndex: number, rule: (typeof rules)[number], targetPlayerId?: string) => {
        const ctxPlayerId = rule.perPlayer ? targetPlayerId : (targetPlayerId ?? playerId);
        const ctx = this.predicateCtx(ctxPlayerId, effectiveCaseId);
        if (!evaluatePredicate(rule.when, ctx)) return;
        const counterScope = additive
          ? (effectiveCaseId
              ? (rule.perPlayer ? `case:${effectiveCaseId}:player:${targetPlayerId ?? "none"}` : `case:${effectiveCaseId}`)
              : "server")
          : "legacy";
        const counterKey = `npc_action:${rule.id ?? ruleIndex}${rule.perPlayer ? `:${targetPlayerId ?? "none"}` : ""}`;
        const state = this.db.getEventBinding(counterScope, counterKey);
        if (rule.once && state.count >= 1) return;
        if (rule.maxTriggers !== undefined && state.count >= rule.maxTriggers) return;
        if (
          rule.cooldownSec !== undefined &&
          rule.cooldownSec > 0 &&
          state.lastAt !== null &&
          now - state.lastAt < rule.cooldownSec * 1000
        ) {
          return;
        }
        this.db.bumpEventBinding(counterScope, counterKey, now);
        this.executeStaticActions(rule.actions, rule.perPlayer ? targetPlayerId : ctxPlayerId, effectiveCaseId, {
          beatBucket: `beat:npc_action:${rule.id ?? ruleIndex}`,
        });
        this.audit({
          timestamp: now,
          source: "deterministic",
          summary: `NPC action rule ${rule.id ?? ruleIndex} fired${rule.perPlayer ? ` for ${targetPlayerId}` : ""}`,
        });
      };

      for (let index = 0; index < rules.length; index++) {
        const rule = rules[index]!;
        if (rule.perPlayer) {
          const targets = additive
            ? (effectiveCaseId
                ? (playerId ? [playerId] : this.db.listCaseMembers(effectiveCaseId))
                : (playerId ? [playerId] : []))
            : (playerId ? [playerId] : this.db.listPlayers().map((p) => p.playerId));
          for (const pid of targets) evaluateContext(index, rule, pid);
        } else {
          evaluateContext(index, rule, playerId);
        }
      }
    } finally {
      this.evaluatingNpcActions = false;
    }
  }

  private runTransitions(
    playerId: string | undefined,
    effectiveCaseId: string | undefined,
    options: TransitionOptions,
  ): string[] {
    if (this.isAdditive() && !effectiveCaseId) return [];
    const transitioned: string[] = [];
    let guard = 0;
    while (guard++ < 8) {
      const w = this.getWorldState(effectiveCaseId);
      const ctx = this.predicateCtx(playerId, effectiveCaseId, options);
      const progress = playerId && effectiveCaseId && this.isAdditive()
        ? this.getProgress(effectiveCaseId, playerId)
        : null;
      const playerCompleted = new Set(progress?.completedNodeIds ?? []);
      let advanced = false;

      const sharedVisible = playerId
        ? w.activeNodeIds.filter((id) => !playerCompleted.has(id))
        : [...w.activeNodeIds];
      const personalActive = progress?.activeNodeIds ?? [];
      const orderedNodeIds = [...new Set([...sharedVisible, ...personalActive])];

      for (const nodeId of orderedNodeIds) {
        const node = this.nodeMap.get(nodeId);
        if (!node || node.isEnding) continue;
        const isSharedActive = w.activeNodeIds.includes(nodeId);
        let matched: OutcomeSpec | undefined;
        let matchedPerPlayer = false;
        for (const outcome of node.outcomes) {
          if (!outcome.condition || !evaluatePredicate(outcome.condition, ctx)) continue;
          if (this.endingLocked(outcome, effectiveCaseId)) continue;
          if (!isSharedActive) {
            matched = outcome;
            matchedPerPlayer = true;
            break;
          }
          if (outcome.perPlayer) {
            if (!playerId) continue;
            matched = outcome;
            matchedPerPlayer = true;
            break;
          }
          matched = outcome;
          matchedPerPlayer = false;
          break;
        }
        if (matched) {
          this.completeOutcome(node, matched, playerId, effectiveCaseId, {
            ally: options.ally,
            perPlayer: matchedPerPlayer,
          });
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

  completeOutcome(
    node: PlotNode,
    outcome: OutcomeSpec,
    playerId?: string,
    caseId?: string,
    options: { ally?: boolean; perPlayer?: boolean } = {},
  ): void {
    // Both automatic predicates and director proposals converge here.
    const effectiveCaseId = this.isAdditive() ? (caseId ?? this.currentCaseId(playerId)) : undefined;
    if (this.endingLocked(outcome, effectiveCaseId)) return;
    const perPlayer = Boolean(options.perPlayer) && this.isAdditive() && Boolean(effectiveCaseId) && Boolean(playerId);
    const allyTrigger = Boolean(options.ally) && this.isAdditive() && Boolean(effectiveCaseId) && !perPlayer;
    const w = this.getWorldState(effectiveCaseId);
    const progress = perPlayer && effectiveCaseId && playerId
      ? this.getProgress(effectiveCaseId, playerId)
      : null;
    const cycle = outcome.nextNodeIds.includes(node.id) && node.allowRetryCycle;
    const completedBase = perPlayer && progress ? progress.completedNodeIds : w.completedNodeIds;
    const completed = cycle
      ? completedBase.filter((id) => id !== node.id)
      : completedBase.includes(node.id)
        ? completedBase
        : [...completedBase, node.id];
    const nextActive = (perPlayer && progress ? progress.activeNodeIds : w.activeNodeIds)
      .filter((id) => id !== node.id);
    const enteredAt = { ...(perPlayer && progress ? progress.nodeEnteredAt : w.nodeEnteredAt) };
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

    const recipients = perPlayer
      ? (playerId ? [playerId] : [])
      : this.isAdditive()
        ? (effectiveCaseId ? this.db.listCaseMembers(effectiveCaseId) : [])
        : this.db.listPlayers().map((p) => p.playerId);

    this.db.transaction(() => {
      if (allyTrigger && effectiveCaseId) {
        const worldDeltas = outcome.stateDeltas.filter((d) => d.scope !== "player");
        const playerDeltas = outcome.stateDeltas.filter((d) => d.scope === "player");
        if (worldDeltas.length > 0) this.applyStateDeltas(worldDeltas, undefined, effectiveCaseId);
        // Allies are not members: player-scope effects land on the case's members.
        if (playerDeltas.length > 0) {
          for (const memberId of this.db.listCaseMembers(effectiveCaseId)) {
            this.applyStateDeltas(playerDeltas, memberId, effectiveCaseId);
          }
        }
      } else {
        this.applyStateDeltas(outcome.stateDeltas, playerId, effectiveCaseId);
      }
      if (this.isAdditive() && effectiveCaseId) {
        const doneAt = Date.now();
        const caseRow = this.db.getCase(effectiveCaseId);
        for (const objective of node.objectives) {
          this.db.addCaseDone(effectiveCaseId, "objective", objective.title, objective.description, doneAt);
        }
        if (node.objectives.length === 0 && caseRow?.leadId) {
          const lead = this.pack.leads.find((l) => l.id === caseRow.leadId);
          if (lead) this.db.addCaseDone(effectiveCaseId, "objective", lead.title, lead.description, doneAt);
        }
        this.db.addCaseDone(effectiveCaseId, "beat", outcome.label, outcome.summaryTemplate, doneAt);
      }
      if (perPlayer && effectiveCaseId && playerId && progress) {
        this.db.upsertPlayerProgress({
          ...progress,
          activeNodeIds: nextActive,
          completedNodeIds: completed,
          nodeEnteredAt: enteredAt,
          updatedAt: Date.now(),
        });
      } else {
        this.db.upsertWorld({
          ...w,
          act: maxAct,
          activeNodeIds: nextActive,
          completedNodeIds: completed,
          nodeEnteredAt: enteredAt,
        });
      }
      this.db.addChronicle(
        maxAct,
        "plot_outcome",
        outcome.summaryTemplate,
        ["plot", node.id, outcome.id],
        node.id,
        allyTrigger ? [] : (playerId ? [playerId] : []),
        effectiveCaseId ?? null,
      );
    });

    this.audit({
      timestamp: Date.now(),
      source: "deterministic",
      summary: `Plot transition ${node.id} --(${outcome.id})--> [${outcome.nextNodeIds.join(", ")}]${perPlayer ? ` (player ${playerId})` : ""}`,
    });

    const serverScoped = outcome.stateDeltas.some((d) => d.scope === "server");
    this.executeStaticActions(outcome.actions, playerId, effectiveCaseId, {
      allyActor: allyTrigger,
      beatBucket: `beat:${node.id}`,
      serverScoped,
    });
    for (const nextNode of newlyEntered) {
      this.executeStaticActions(nextNode.entryActions, playerId, effectiveCaseId, {
        allyActor: allyTrigger,
        beatBucket: `beat:${nextNode.id}`,
        serverScoped,
      });
      if (!this.isAdditive() && nextNode.objectives[0] && this.capabilities.isActive("core:objective_notify")) {
        for (const p of this.db.listPlayers()) {
          this.emitEngine("core:objective_notify", {
            playerId: p.playerId,
            title: nextNode.objectives[0].title,
            description: nextNode.objectives[0].description,
          });
        }
      }
      this.scheduleMacro(`node_entered:${nextNode.id}`, undefined, effectiveCaseId);
    }
    if (this.isAdditive() && effectiveCaseId && newlyEntered.length > 0) {
      this.presentChoicesForPlayers(newlyEntered, recipients, effectiveCaseId);
    }

    const reachedEnding = this.isAdditive()
      ? (effectiveCaseId ? this.allMembersReachedEnding(effectiveCaseId) : false)
      : nextActive
          .map((id) => this.nodeMap.get(id))
          .filter((n): n is PlotNode => Boolean(n))
          .every((n) => n.isEnding) && nextActive.length > 0;
    if (this.isAdditive() && effectiveCaseId && reachedEnding) {
      this.db.closeCase(effectiveCaseId);
    }

    const journalRecipients = reachedEnding && this.isAdditive() && effectiveCaseId
      ? this.db.listCaseMembers(effectiveCaseId)
      : recipients;
    for (const pid of journalRecipients) {
      this.syncJournal(pid, effectiveCaseId);
      this.syncShops(pid, effectiveCaseId);
    }

    if (reachedEnding) {
      if (this.capabilities.isActive("core:waypoint_clear")) {
        for (const pid of journalRecipients) {
          this.emitEngine("core:waypoint_clear", { playerId: pid });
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
    const candidates = preferredNodes ?? this.getActiveNodesForPlayer(effectiveCaseId, playerId);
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
    this.emitEngine("core:waypoint_set", {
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

  /** Awaits scheduled NPC-initiated engagements (replays and tests). */
  async flushEngagements(): Promise<void> {
    while (this.pendingEngagements.size > 0) {
      await Promise.all([...this.pendingEngagements]);
    }
  }

  /**
   * Interprets an authorized `core:npc_engage` action: the named NPC starts a
   * conversation with the target player through the normal NPC turn pipeline
   * (inputKind "engage"). Parallel NPCs use a per-player instance key so an NPC
   * can engage several players at once; exclusive NPCs skip a busy instance.
   */
  private scheduleNpcEngagement(params: Record<string, unknown>): void {
    const actorId = typeof params.actorId === "string" ? params.actorId : "";
    const playerId = typeof params.playerId === "string" ? params.playerId : "";
    const skip = (reason: string): void => {
      this.audit({
        timestamp: Date.now(),
        source: "guard",
        summary: `NPC engagement skipped (${actorId || "?"} -> ${playerId || "?"}): ${reason}`,
      });
    };
    if (!actorId || !playerId) return skip("missing actorId or playerId");
    if (!this.castMap.has(actorId)) return skip("unknown cast actor");
    if (!this.db.getPlayer(playerId)) return skip("unknown player");
    if (!this.llm.canRunMicro()) return skip("interactor budget exhausted");
    const caseId = this.isAdditive() ? this.currentCaseId(playerId) : undefined;
    const lockKey = this.conversationKey(this.npcKey(caseId, actorId), actorId, playerId);
    if (this.locks.holderOf(lockKey)) return skip("conversation instance is busy");
    const task = this.runNpcEngagement(actorId, playerId).catch((err) => {
      this.audit({
        timestamp: Date.now(),
        source: "guard",
        summary: `NPC engagement failed (${actorId} -> ${playerId}): ${err instanceof Error ? err.message : String(err)}`,
      });
    });
    this.pendingEngagements.add(task);
    void task.finally(() => this.pendingEngagements.delete(task));
  }

  private async runNpcEngagement(actorId: string, playerId: string): Promise<void> {
    const player = this.db.getPlayer(playerId);
    if (!player) return;
    const event: EventMessage = {
      type: "event",
      eventId: randomUUID(),
      eventType: "npc.engage",
      timestamp: Date.now(),
      playerId,
      playerName: player.name,
      actorId,
      nearbyPlayerIds: [],
      payload: {},
    };
    await this.handleNpcTurn(player, actorId, "engage", "engage", undefined, [], event);
    this.audit({
      timestamp: Date.now(),
      source: "deterministic",
      summary: `NPC engagement: ${actorId} started a conversation with ${player.name}`,
    });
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
    const effectiveCaseId = this.isAdditive() ? caseId : undefined;
    if (!this.allowMacroTrigger(trigger, effectiveCaseId)) return;
    this.macroInFlight = true;
    try {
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

      const chronicleCaseFilter = this.isAdditive() ? (effectiveCaseId ?? null) : undefined;
      const recentChronicle = this.db.recentChronicle(4, chronicleCaseFilter);
      const recentIds = new Set(recentChronicle.map((c) => c.id));
      const retrievedChronicle = this.retriever
        .searchChronicle({
          text: [trigger, ...activeNodes.map((n) => `${n.id} ${n.title}`), escalationDirective ?? ""].join(" "),
          tags: activeNodes.map((n) => n.id),
          limit: 5,
          caseId: chronicleCaseFilter,
        })
        .filter((c) => !recentIds.has(c.id))
        .slice(0, 3)
        .map((c) => c.summary);
      const macroCapabilities = this.isAdditive()
        ? []
        : this.capabilities.promptCatalog().filter((cap) => cap.id === "core:world_announce");

      const { output, source } = await this.llm.runMacro({
        pack: this.pack,
        act: w.act,
        trigger: trigger.split(":")[0]!,
        activeNodes,
        completedNodeIds: w.completedNodeIds,
        worldFacts: worldFacts.filter(f => typeof f.value === "number" || typeof f.value === "boolean"),
        npcs: npcs.map(n => ({ ...n, relationships: {} })),
        players: players.map((p, i) => {
          const companions = this.companionsOf(p.playerId).map((c) => c.name);
          return { ...aliasPlayer(p, "traveller_" + i), companions };
        }),
        chronicle: recentChronicle,
        retrievedChronicle,
        capabilities: macroCapabilities,
        escalationDirective,
      }, { caseId: effectiveCaseId });

      const beatBucket = `beat:${activeNodes[0]?.id ?? "macro"}`;
      const guarded = this.guard.validate({
        beatBucket,
        caseId: effectiveCaseId,
        activeNodes,
        deltas: output.stateDeltas,
        commands: output.proposedCommands.filter((cmd) => {
          const policy = getCapabilityPolicy(cmd.capability);
          return Boolean(policy && emitterAllowed(policy, "macro"));
        }),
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
            const assignParams = {
              actorId: upd.npcId,
              zoneId: upd.zoneId,
              movementMode: upd.movementMode ?? npc.movementMode,
            };
            if (this.capabilities.isActive("core:npc_assign_zone")) {
              if (this.screenWorldOp("core:npc_assign_zone", assignParams, effectiveCaseId)) {
                npc.zoneId = upd.zoneId;
                this.emitEngine("core:npc_assign_zone", assignParams);
              }
            } else {
              npc.zoneId = upd.zoneId;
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
        if (!this.screenWorldOp(cmd.capability, cmd.params, effectiveCaseId)) continue;
        this.emitAuthorized(cmd.capability, cmd.params, "macro");
      }

      for (const prop of guarded.approvedOutcomes) {
        const node = this.nodeMap.get(prop.nodeId);
        const outcome = node?.outcomes.find((o) => o.id === prop.outcomeId);
        if (node && outcome) this.completeOutcome(node, outcome, undefined, effectiveCaseId);
      }
      for (const p of players) {
        this.evaluateNpcActionRules(p.playerId, effectiveCaseId);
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
        const activeNodes = this.getActiveNodesForPlayer(effectiveCaseId, playerId);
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
        this.emitEngine("core:journal_sync", {
          playerId,
          storyTitle: this.pack.manifest.title,
          act: w.act,
          activeNodeIds: activeNodes.map((n) => n.id),
          objectives,
          done: this.db.listCaseDone(effectiveCaseId).map((row) => ({
            kind: row.kind,
            title: row.title,
            description: row.description ?? "",
          })),
          milestones: player.badges,
          chronicle,
          npcs,
        });
        return;
      }
      this.emitEngine("core:journal_sync", {
        playerId,
        storyTitle: this.pack.manifest.title,
        act: this.getWorldState().act,
        activeNodeIds: [],
        objectives: [],
        done: [],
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
    this.emitEngine("core:journal_sync", {
      playerId,
      storyTitle: this.pack.manifest.title,
      act: w.act,
      activeNodeIds: w.activeNodeIds,
      objectives,
      done: [],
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
      dialogueCache: this.dialogueCache.stats(this.llm.config.micro.provider),
      llmUsage: this.llm.usageToday(),
      auditTail: this.auditLog.slice(-10),
    };
  }
}
