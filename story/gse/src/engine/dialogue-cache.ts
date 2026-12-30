import { createHash } from "node:crypto";
import { z } from "zod";
import {
  DialogueChoiceSchema,
  type NpcResponderOutput,
} from "../schema/agent-io.js";
import type { CastMember } from "../schema/story-pack.js";
import type { MicroPromptContext } from "../llm/prompts.js";
import type { DialogueCacheConfig } from "../llm/config.js";
import type { GseDatabase, PlayerThreadRow } from "../memory/database.js";

/**
 * Phase 1B: deterministic cache keys, regen providers, payload conversion and
 * storage wrapper for the NPC micro-responder dialogue cache.
 *
 * Contract: story/docs/NPC-DIALOGUE-CACHE-PLAN.md (D24-D32 and section
 * "Contract literals").
 */
export const DIALOGUE_CACHE_SCHEMA_VERSION = "dialogue-cache-v1";

const MAX_NORMALIZED_INPUT = 240;

const FAREWELL_PATTERN =
  /^(?:bye|goodbye|good-bye|farewell|see (?:you|ya)(?: later| soon)?|later|take care|gotta go|i(?:'m| am) (?:off|going))\b/i;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Deterministic JSON-like serialization: object keys sorted, arrays kept in
 * order, and undefined object properties omitted (array holes/undefined become
 * null like JSON.stringify). Cycles are not expected in micro contexts.
 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return JSON.stringify(value);
  if (kind === "number") {
    return Number.isFinite(value as number) ? JSON.stringify(value) : "null";
  }
  if (kind === "bigint") return JSON.stringify((value as bigint).toString());
  if (kind === "function" || kind === "symbol") return "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === "function") {
    return stableStringify((maybeToJson as () => unknown).call(value));
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => {
      const entry = record[key];
      return entry !== undefined && typeof entry !== "function" && typeof entry !== "symbol";
    })
    .sort(compareStrings);
  const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${parts.join(",")}}`;
}

/** Trim, lowercase, collapse whitespace and cap free-text input at 240 chars. */
export function normalizeDialogueInput(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ").slice(0, MAX_NORMALIZED_INPUT);
}

/** True when the player's input is a standalone farewell (choice id or free text). */
export function isFarewellInput(choiceId: string | undefined, text: string): boolean {
  const choice = normalizeDialogueInput(choiceId ?? "");
  if (choice.length > 0 && FAREWELL_PATTERN.test(choice)) return true;
  const normalized = normalizeDialogueInput(text);
  return normalized.length > 0 && FAREWELL_PATTERN.test(normalized);
}

/** Global scope only for interactions (greeting) and standalone farewells. */
export function isGlobalDialogueIntent(ctx: MicroPromptContext): boolean {
  if (ctx.inputKind === "interact") return true;
  return isFarewellInput(ctx.choiceId, ctx.playerInput);
}

/**
 * Player-neutral micro context for global cache entries. Strips player facts,
 * memory, chronicle, world facts, leads, companions, helpers and the turn counter.
 */
export function neutralizeMicroContextForGlobal(ctx: MicroPromptContext): MicroPromptContext {
  const neutralPlayer: PlayerThreadRow = {
    playerId: "traveller",
    name: "traveller",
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
    updatedAt: 0,
  };
  const neutralized: MicroPromptContext = {
    ...ctx,
    player: neutralPlayer,
    npcMemory: [],
    chronicle: [],
    worldFacts: [],
    relationship: 0,
    offeredLeads: [],
    partyStatus: "unknown",
    companionsPresent: [],
    alliedHelpers: [],
  };
  delete neutralized.conversationTurn;
  return neutralized;
}

export const DialogueCachePayloadSchema = z.object({
  spokenText: z.string().min(1).max(600),
  tone: z.string().min(1).max(40),
  choices: z.array(DialogueChoiceSchema).max(4),
  memoryNote: z.string().min(1).max(240),
  relationshipDelta: z.number().int().min(-2).max(2),
  endConversation: z.boolean(),
});
export type DialogueCachePayload = z.infer<typeof DialogueCachePayloadSchema>;

export function toCachePayload(out: NpcResponderOutput): DialogueCachePayload {
  return {
    spokenText: out.spokenText,
    tone: out.tone,
    choices: out.choices.map((choice) => ({ ...choice })),
    memoryNote: out.memoryNote,
    relationshipDelta: out.relationshipDelta,
    endConversation: out.endConversation,
  };
}

export function fromCachePayload(p: DialogueCachePayload): NpcResponderOutput {
  return {
    spokenText: p.spokenText,
    tone: p.tone,
    choices: p.choices.map((choice) => ({ ...choice })),
    stateDeltas: [],
    proposedCommands: [],
    memoryNote: p.memoryNote,
    relationshipDelta: p.relationshipDelta,
    endConversation: p.endConversation,
  };
}

/** Pure-dialogue outputs only: no commands, no state deltas, no rejected actions. */
export function isCacheableResponderOutput(out: NpcResponderOutput, rejectedCount: number): boolean {
  if (rejectedCount > 0) return false;
  if (out.proposedCommands.length > 0) return false;
  if (out.stateDeltas.length > 0) return false;
  return DialogueCachePayloadSchema.safeParse(toCachePayload(out)).success;
}

/** sha256 of the stable-serialized cast member schema (D32). */
export function npcSchemaHash(npc: CastMember): string {
  return sha256Hex(stableStringify(npc));
}

function relationshipBucket(relationship: number): string {
  if (relationship >= 6) return "trusted friend";
  if (relationship >= 3) return "friendly";
  if (relationship >= 1) return "acquaintance";
  if (relationship <= -2) return "wary";
  return "stranger";
}

export interface DialogueRegenMeta {
  worldId: string;
  caseId: string | null;
  playerId: string;
  scope: "global" | "player";
}

export interface DialogueRegenProvider {
  id: string; // "pack" | "scope" | "input" | "npc" | "storyState" | "capabilities" | "leads" | "npcFlags" | "playerFacts"
  scope: "global" | "player" | "both";
  collect(
    ctx: MicroPromptContext,
    meta: DialogueRegenMeta,
  ): unknown;
}

export const DIALOGUE_REGEN_PROVIDERS: DialogueRegenProvider[] = [
  {
    id: "pack",
    scope: "both",
    collect(ctx) {
      return {
        id: ctx.pack.manifest.id,
        version: ctx.pack.manifest.version,
        hash: sha256Hex(stableStringify(ctx.pack)),
      };
    },
  },
  {
    id: "scope",
    scope: "both",
    collect(_ctx, meta) {
      return {
        worldId: meta.worldId,
        caseId: meta.caseId,
        scope: meta.scope,
        playerId: meta.scope === "player" ? meta.playerId : null,
      };
    },
  },
  {
    id: "input",
    scope: "both",
    collect(ctx) {
      if (ctx.inputKind === "choice") {
        const choice = ctx.choiceId?.trim() ?? "";
        return {
          inputKind: ctx.inputKind,
          input: choice.length > 0 ? choice : normalizeDialogueInput(ctx.playerInput),
        };
      }
      if (ctx.inputKind === "free_text") {
        return { inputKind: ctx.inputKind, input: normalizeDialogueInput(ctx.playerInput) };
      }
      return { inputKind: ctx.inputKind, input: "" };
    },
  },
  {
    // The prompt changes wrap-up instructions on the penultimate/last turn and
    // drops the turn block when the turn is unknown (global neutral context).
    // Bucket the turn so repeated normal turns still hit while wrap-up phases
    // never replay mid-conversation lines.
    id: "conversationPhase",
    scope: "both",
    collect(ctx) {
      if (ctx.conversationTurn === undefined || ctx.maxConversationTurns === undefined) return "none";
      if (ctx.conversationTurn >= ctx.maxConversationTurns) return "last";
      if (ctx.conversationTurn === ctx.maxConversationTurns - 1) return "penultimate";
      return "normal";
    },
  },
  {
    id: "npc",
    scope: "both",
    collect(ctx) {
      return {
        npcId: ctx.npcState.npcId,
        zoneId: ctx.npcState.zoneId,
        mood: ctx.npcState.mood,
        agenda: ctx.npcState.agenda,
        beliefs: [...ctx.npcState.beliefs],
      };
    },
  },
  {
    id: "storyState",
    scope: "both",
    collect(ctx, meta) {
      const activeNodeIds = ctx.activeNodes.map((node) => node.id).sort(compareStrings);
      if (meta.scope === "global") {
        return { activeNodeIds, worldFacts: [] };
      }
      const worldFacts = ctx.worldFacts
        .map((fact) => ({ key: fact.key, kind: fact.kind, value: fact.value }))
        .sort(
          (a, b) =>
            compareStrings(a.key, b.key) || compareStrings(stableStringify(a), stableStringify(b)),
        );
      return { activeNodeIds, worldFacts };
    },
  },
  {
    id: "capabilities",
    scope: "both",
    collect(ctx) {
      const catalog = ctx.capabilities
        .map((cap) => ({
          id: cap.id,
          description: cap.description,
          parameters: cap.parameters,
          whenToUse: cap.whenToUse ?? null,
          requires: cap.requires ?? [],
        }))
        .sort(
          (a, b) =>
            compareStrings(a.id, b.id) || compareStrings(stableStringify(a), stableStringify(b)),
        );
      return sha256Hex(stableStringify(catalog));
    },
  },
  {
    id: "leads",
    scope: "player",
    collect(ctx, meta) {
      if (meta.scope !== "player") return [];
      return (ctx.offeredLeads ?? [])
        .map((lead) => ({ id: lead.id, title: lead.title }))
        .sort((a, b) => compareStrings(a.id, b.id) || compareStrings(a.title, b.title));
    },
  },
  {
    id: "npcFlags",
    scope: "both",
    collect(ctx) {
      return {
        shopId: ctx.npcSpec.shopId ?? null,
        trainer: Boolean(ctx.npcSpec.trainerProfile),
      };
    },
  },
  {
    id: "playerFacts",
    scope: "player",
    collect(ctx, meta) {
      if (meta.scope !== "player") return [];
      const facts = {
        zoneId: ctx.player.zoneId,
        party: ctx.player.party.map((mon) => ({ species: mon.species, level: mon.level })),
        badges: [...ctx.player.badges],
        pokedexCaught: ctx.player.pokedexCaught,
        stats: { ...ctx.player.stats },
        craftHistory: ctx.player.craftHistory
          .slice(0, 5)
          .map((craft) => ({ itemId: craft.itemId, count: craft.count })),
        advancements: ctx.player.advancements.slice(-5).map((advancement) => advancement.title),
        partyStatus: ctx.partyStatus ?? "unknown",
        companionsPresent: (ctx.companionsPresent ?? []).map((companion) => ({
          name: companion.name,
          minutes: companion.minutes,
        })),
        alliedHelpers: (ctx.alliedHelpers ?? []).map((helper) => helper.name),
        relationshipBucket: relationshipBucket(ctx.relationship),
      };
      return sha256Hex(stableStringify(facts));
    },
  },
];

export interface DialogueCachePlan {
  scope: "global" | "player";
  cacheKey: string;
  signatureJson: string;
  npcId: string;
  npcSchemaHash: string;
}

export function buildDialogueCachePlan(
  ctx: MicroPromptContext,
  meta: { worldId: string; caseId: string | null; playerId: string },
): DialogueCachePlan {
  const scope: "global" | "player" = isGlobalDialogueIntent(ctx) ? "global" : "player";
  const effectiveCtx = scope === "global" ? neutralizeMicroContextForGlobal(ctx) : ctx;
  const fullMeta: DialogueRegenMeta = { ...meta, scope };
  const signatureEntries = DIALOGUE_REGEN_PROVIDERS.filter(
    (provider) => provider.scope === "both" || provider.scope === scope,
  ).map((provider) => ({
    id: provider.id,
    value: provider.collect(effectiveCtx, fullMeta),
  }));
  const signatureJson = stableStringify(signatureEntries);
  const cacheKey = sha256Hex(`${DIALOGUE_CACHE_SCHEMA_VERSION}:${signatureJson}`);
  return {
    scope,
    cacheKey,
    signatureJson,
    npcId: ctx.npcSpec.id,
    npcSchemaHash: npcSchemaHash(ctx.npcSpec),
  };
}

/**
 * The DB row also stores world/case/player columns. They are carried inside the
 * signature's `scope` provider entry; read them back from there so the public
 * plan shape stays exactly the contract's five fields.
 */
function planScopeColumns(plan: DialogueCachePlan): {
  worldId: string;
  caseId: string | null;
  playerId: string | null;
} {
  const fallback: { worldId: string; caseId: string | null; playerId: string | null } = {
    worldId: "",
    caseId: null,
    playerId: plan.scope === "player" ? "" : null,
  };
  try {
    const parsed = JSON.parse(plan.signatureJson) as unknown;
    if (!Array.isArray(parsed)) return fallback;
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { id?: unknown; value?: unknown };
      if (record.id !== "scope" || !record.value || typeof record.value !== "object") continue;
      const value = record.value as { worldId?: unknown; caseId?: unknown; playerId?: unknown };
      return {
        worldId: typeof value.worldId === "string" ? value.worldId : "",
        caseId: typeof value.caseId === "string" ? value.caseId : null,
        playerId: typeof value.playerId === "string" ? value.playerId : null,
      };
    }
  } catch {
    // fall through to empty column values
  }
  return fallback;
}

export class DialogueCache {
  private readonly db: GseDatabase;
  private readonly config: DialogueCacheConfig;
  private readonly now: () => number;
  private hits = 0;
  private misses = 0;

  constructor(db: GseDatabase, config: DialogueCacheConfig, opts?: { now?: () => number }) {
    this.db = db;
    this.config = config;
    this.now = opts?.now ?? (() => Date.now());
  }

  enabled(microProvider: string): boolean {
    return this.config.enabled && microProvider !== "mock";
  }

  /** Deletes cached rows for NPCs whose cast schema changed or left the cast. */
  reconcileNpcSchemas(cast: Iterable<CastMember>): number {
    const currentHashes: Record<string, string> = {};
    for (const member of cast) {
      currentHashes[member.id] = npcSchemaHash(member);
    }
    return this.db.reconcileDialogueCacheNpcSchemas(currentHashes);
  }

  lookup(plan: DialogueCachePlan): NpcResponderOutput | null {
    const row = this.db.getDialogueCacheEntry(plan.cacheKey);
    if (!row) {
      this.misses += 1;
      return null;
    }
    try {
      const raw = JSON.parse(row.payloadJson) as unknown;
      const parsed = DialogueCachePayloadSchema.safeParse(raw);
      if (!parsed.success) {
        this.db.deleteDialogueCacheEntry(plan.cacheKey);
        this.misses += 1;
        return null;
      }
      this.db.touchDialogueCacheEntry(plan.cacheKey, this.now());
      this.hits += 1;
      return fromCachePayload(parsed.data);
    } catch {
      this.db.deleteDialogueCacheEntry(plan.cacheKey);
      this.misses += 1;
      return null;
    }
  }

  store(plan: DialogueCachePlan, output: NpcResponderOutput): void {
    const payloadJson = JSON.stringify(toCachePayload(output));
    const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
    const columns = planScopeColumns(plan);
    this.db.putDialogueCacheEntry({
      cacheKey: plan.cacheKey,
      scope: plan.scope,
      worldId: columns.worldId,
      caseId: columns.caseId,
      playerId: columns.playerId,
      npcId: plan.npcId,
      npcSchemaHash: plan.npcSchemaHash,
      signatureJson: plan.signatureJson,
      payloadJson,
      payloadBytes,
    });
    this.db.pruneDialogueCache(this.config.maxBytes, this.config.ttlHours, this.now());
  }

  stats(microProvider: string): {
    enabled: boolean;
    hits: number;
    misses: number;
    entries: number;
    bytes: number;
  } {
    const dbStats = this.db.dialogueCacheStats();
    return {
      enabled: this.enabled(microProvider),
      hits: this.hits,
      misses: this.misses,
      entries: dbStats.entries,
      bytes: dbStats.bytes,
    };
  }
}
