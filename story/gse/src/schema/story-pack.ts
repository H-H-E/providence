import { readFileSync, existsSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const ProgressionModeSchema = z.enum(["hybrid", "shared", "per_player"]);
export type ProgressionMode = z.infer<typeof ProgressionModeSchema>;

export const AuditIgnoreSchema = z.object({
  code: z.string().min(1),
  path: z.string().min(1).optional(),
});
export type AuditIgnore = z.infer<typeof AuditIgnoreSchema>;

export const ManifestAuditSchema = z.object({
  ignore: z.array(AuditIgnoreSchema).default([]),
});
export type ManifestAudit = z.infer<typeof ManifestAuditSchema>;

export const ManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  version: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  progressionMode: ProgressionModeSchema.default("hybrid"),
  entryNodeId: z.string().min(1),
  recommendedCapabilities: z.array(z.string()).default([]),
  /** Optional audit-tool configuration (suppress specific findings by code/path). */
  audit: ManifestAuditSchema.optional(),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export const CanonFactSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  tags: z.array(z.string()).default([]),
});

export const DeclaredVarSchema = z.object({
  scope: z.enum(["world", "player", "server"]).default("world"),
  type: z.enum(["boolean", "number", "string", "enum"]),
  default: z.union([z.boolean(), z.number(), z.string()]),
  min: z.number().optional(),
  max: z.number().optional(),
  values: z.array(z.string()).optional(),
  immutable: z.boolean().default(false),
  description: z.string().optional(),
});
export type DeclaredVar = z.infer<typeof DeclaredVarSchema>;

export const EscalationRuleSchema = z.object({
  tier: z.number().int().min(1),
  afterSec: z.number().int().min(1),
  directive: z.string().min(1),
});

export const EventBindingMatchValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string(), z.number()])),
]);
export type EventBindingMatchValue = z.infer<typeof EventBindingMatchValueSchema>;

export const EventBindingSetSchema = z.object({
  scope: z.enum(["world", "player", "server"]),
  key: z.string().min(1),
  /** Optional for boolean flags (defaults to true); may be `$payload.<path>`. */
  value: z.union([z.boolean(), z.number(), z.string()]).optional(),
});
export type EventBindingSet = z.infer<typeof EventBindingSetSchema>;

export const EventBindingIncrementSchema = z.object({
  scope: z.enum(["world", "player", "server"]),
  key: z.string().min(1),
  by: z.number().finite().optional(),
});
export type EventBindingIncrement = z.infer<typeof EventBindingIncrementSchema>;

export const EventBindingSchema = z.object({
  on: z.string().min(1),
  match: z.record(z.string(), EventBindingMatchValueSchema).optional(),
  set: EventBindingSetSchema.optional(),
  increment: EventBindingIncrementSchema.optional(),
  once: z.boolean().default(false),
  maxTriggers: z.number().int().min(0).optional(),
  cooldownSec: z.number().min(0).optional(),
  chronicle: z.string().min(1).optional(),
});
export type EventBinding = z.infer<typeof EventBindingSchema>;

/**
 * Deterministic NPC action rule: evaluated against predicates (including R5
 * server-scope facts) whenever state changes, without any model call.
 */
export interface NpcActionRule {
  id?: string;
  when: Predicate;
  actions: ActionSpec[];
  perPlayer: boolean;
  once: boolean;
  maxTriggers?: number;
  cooldownSec?: number;
}

export const NpcActionRuleSchema: z.ZodType<NpcActionRule> = z.lazy(() =>
  z.object({
    id: z.string().regex(/^[a-z0-9_-]+$/).optional(),
    when: PredicateSchema,
    actions: z.array(ActionSpecSchema).min(1).max(8),
    perPlayer: z.boolean().default(false),
    once: z.boolean().default(true),
    maxTriggers: z.number().int().min(0).optional(),
    cooldownSec: z.number().min(0).optional(),
  }) as unknown as z.ZodType<NpcActionRule>,
);

export const BoundsSchema = z.object({
  canon: z.object({
    facts: z.array(CanonFactSchema).default([]),
    protectedEntities: z.array(z.string()).default([]),
    forbiddenTopics: z.array(z.string()).default([]),
    toneRules: z.array(z.string()).default([]),
  }),
  capabilities: z.object({
    allowlist: z.array(z.string()).default(["core:*"]),
    denylist: z.array(z.string()).default([]),
    budgets: z.object({
      maxSpawnsPerBeat: z.number().int().min(0).default(4),
      maxItemGrantsPerBeat: z.number().int().min(0).default(6),
      /** @deprecated Legacy Cobblemon level cap; still honored. Prefer pack extensions. */
      maxPokemonLevel: z.number().int().min(1).max(100).default(100),
      /** @deprecated Legacy Cobblemon party-relative level cap; still honored. Prefer pack extensions. */
      maxLevelAboveParty: z.number().int().min(0).max(50).default(6),
      maxHealPerPlayerMinutes: z.number().int().min(0).default(2),
      maxCurrencyGrantPerBeat: z.number().int().min(0).default(5000),
      maxCurrencyGrantPerCampaign: z.number().int().min(0).default(50000),
      minShopPriceMultiplier: z.number().min(0.1).max(1.0).default(0.75),
      maxShopPriceMultiplier: z.number().min(1.0).max(5.0).default(1.5),
      allowNegativeBalance: z.literal(false).default(false),
      allowBlockMutation: z.literal(false).default(false),
      allowPlayerHarm: z.literal(false).default(false),
    }).default({}),
  }),
  statePolicy: z.object({
    declared: z.record(z.string(), DeclaredVarSchema).default({}),
    emergent: z.object({
      enabled: z.boolean().default(true),
      namespacePrefix: z.literal("emergent.").default("emergent."),
      maxKeys: z.number().int().min(0).default(64),
      maxStringLength: z.number().int().min(16).max(2048).default(240),
    }).default({}),
  }),
  /**
   * Declarative event -> fact bindings. Facts written here use the same
   * declared state plumbing/clipping rules as plot stateDeltas.
   */
  events: z.array(EventBindingSchema).default([]),
  /** Deterministic state-driven NPC actions (pack-authored, evaluated on state changes). */
  npcActions: z.array(NpcActionRuleSchema).default([]),
  convergence: z.object({
    defaultNudgeDelaySec: z.number().int().min(10).default(300),
    maxEscalationTier: z.number().int().min(1).max(10).default(3),
    escalationRules: z.array(EscalationRuleSchema).default([]),
  }).default({}),
  dialogue: z.object({
    basePrompt: z.string().min(1).max(2000).optional(),
    avoidPhrases: z.array(z.string().min(1)).default([]),
    maxSentences: z.number().int().min(1).max(6).default(3),
    /** Hard cap on model-backed turns in one NPC conversation (interact counts as turn 1). */
    maxTurnsPerConversation: z.number().int().min(1).max(12).default(6),
    /** Server-side guard for player free text; longer input is dismissed as irrelevant. */
    maxFreeTextLength: z.number().int().min(40).max(1000).default(240),
  }).optional(),
  /** Additive-mode world-op guardrails (proximity suppression, rate cap, conflict guard). */
  emergent: z.object({
    activeWindowSec: z.number().int().min(0).default(120),
    maxWorldOpsPerMinute: z.number().int().min(0).default(6),
    conflictGuard: z.boolean().default(true),
  }).optional(),
});
export type Bounds = z.infer<typeof BoundsSchema>;

export const StagingHintSchema = z.object({
  kind: z.enum(["named_zone", "biome", "village", "near_player"]),
  biome: z.string().optional(),
  radius: z.number().int().min(4).max(128).default(18),
  fallbackKind: z.enum(["named_zone", "biome", "village", "near_player"]).optional(),
});
export type StagingHint = z.infer<typeof StagingHintSchema>;

export const ZoneShapeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("sphere"),
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
    radius: z.number().int().min(1).max(512),
  }),
  z.object({
    kind: z.literal("box"),
    minX: z.number().int(),
    minY: z.number().int(),
    minZ: z.number().int(),
    maxX: z.number().int(),
    maxY: z.number().int(),
    maxZ: z.number().int(),
  }),
]);
export type ZoneShape = z.infer<typeof ZoneShapeSchema>;

export const ZoneSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  name: z.string().min(1),
  description: z.string().min(1),
  dimension: z.string().default("minecraft:overworld"),
  shape: ZoneShapeSchema.optional(),
  stagingHint: StagingHintSchema,
  tags: z.array(z.string()).default([]),
});
export type Zone = z.infer<typeof ZoneSchema>;

export const MovementModeSchema = z.enum(["anchored", "patrol", "wandering"]);
export type MovementMode = z.infer<typeof MovementModeSchema>;

/**
 * "exclusive" keeps one active conversation per NPC (default): other players
 * get the busy line while someone is talking. "parallel" runs one conversation
 * instance per player so several players can talk to the same NPC at once.
 */
export const ConversationModeSchema = z.enum(["exclusive", "parallel"]);
export type ConversationMode = z.infer<typeof ConversationModeSchema>;

export const TrainerRosterSlotSchema = z.object({
  species: z.string().min(1),
  level: z.number().int().min(1).max(100).optional(),
  moves: z.array(z.string()).max(4).optional(),
  shiny: z.boolean().optional(),
  aspects: z.array(z.string()).optional(),
  heldItem: z.string().min(1).optional(),
  /** Convenience mega form hint: true → "mega", "x" → "mega_x", "y" → "mega_y" aspect. */
  mega: z.union([z.literal(true), z.literal("x"), z.literal("y")]).optional(),
});

export const TrainerProfileSchema = z.object({
  specialty: z.string().min(1),
  badgeId: z.string().optional(),
  scalingMode: z.enum(["fixed", "match_party", "party_plus"]).default("match_party"),
  levelOffset: z.number().int().min(-10).max(15).default(0),
  baseLevel: z.number().int().min(1).max(100).default(10),
  roster: z.array(TrainerRosterSlotSchema).min(1).max(6),
});
export type TrainerProfile = z.infer<typeof TrainerProfileSchema>;

export const CastMemberSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  name: z.string().min(1),
  role: z.string().min(1),
  persona: z.string().min(1),
  speechStyle: z.string().min(1),
  voicePrompt: z.string().min(1).max(400).optional(),
  homeZoneId: z.string().min(1),
  movementMode: MovementModeSchema.default("anchored"),
  /** Per-player conversation instances when "parallel"; one shared conversation when "exclusive". */
  conversationMode: ConversationModeSchema.default("exclusive"),
  appearance: z.object({
    skinPreset: z.string().default("warden"),
    badgeColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#60a5fa"),
  }).default({}),
  initialKnowledge: z.array(z.string()).default([]),
  agenda: z.string().min(1),
  protected: z.boolean().default(true),
  overhearRadius: z.number().min(2).max(48).default(10),
  shopId: z.string().regex(/^[a-z0-9_-]+$/).optional(),
  shopMode: z.enum(["direct", "dialogue_and_shop"]).default("dialogue_and_shop"),
  /** @deprecated Legacy Cobblemon trainer definition; still supported. Prefer extensions. */
  trainerProfile: TrainerProfileSchema.optional(),
  /** Optional explicit allowlist of capability ids this NPC may invoke. Omitted means legacy allow behavior with validator warning. */
  capabilities: z.array(z.string().min(1)).optional(),
  /** Adapter/mod-specific data; ignored by the core validator. */
  extensions: z.record(z.string(), z.unknown()).optional(),
});
export type CastMember = z.infer<typeof CastMemberSchema>;

export const FactOperatorSchema = z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "contains"]);
export type FactOperator = z.infer<typeof FactOperatorSchema>;

export type NodeCompletedPredicate =
  | string
  | { id: string; scope?: "shared" | "player" };

export type Predicate =
  | { all: Predicate[] }
  | { any: Predicate[] }
  | { not: Predicate }
  | {
      fact: {
        scope: "world" | "player" | "server";
        key: string;
        op: FactOperator;
        value: boolean | number | string;
      };
    }
  | { nodeCompleted: NodeCompletedPredicate }
  | { playerHasTag: string }
  | { countPlayers: { tag: string; op: FactOperator; value: number } };

export const PredicateSchema: z.ZodType<Predicate, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(PredicateSchema) }),
    z.object({ any: z.array(PredicateSchema) }),
    z.object({ not: PredicateSchema }),
    z.object({
      fact: z.object({
        scope: z.enum(["world", "player", "server"]).default("world"),
        key: z.string().min(1),
        op: FactOperatorSchema,
        value: z.union([z.boolean(), z.number(), z.string()]),
      }),
    }),
    z.object({
      nodeCompleted: z.union([
        z.string().min(1),
        z.object({
          id: z.string().min(1),
          scope: z.enum(["shared", "player"]).default("shared"),
        }),
      ]),
    }),
    z.object({ playerHasTag: z.string().min(1) }),
    z.object({
      countPlayers: z.object({
        tag: z.string().min(1),
        op: FactOperatorSchema,
        value: z.number(),
      }),
    }),
  ]),
);

export const StateDeltaSchema = z.object({
  scope: z.enum(["world", "player", "server"]).default("world"),
  key: z.string().min(1),
  op: z.enum(["set", "increment", "append_unique"]).default("set"),
  value: z.union([z.boolean(), z.number(), z.string()]),
  reason: z.string().optional(),
});
export type StateDelta = z.infer<typeof StateDeltaSchema>;

export const ActionSpecSchema = z.object({
  capability: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
  target: z.enum(["actor", "all_players", "none"]).default("actor"),
});
export type ActionSpec = z.infer<typeof ActionSpecSchema>;

export const ObjectiveSchema = z.object({
  id: z.string().min(1),
  scope: z.enum(["shared", "player"]).default("player"),
  title: z.string().min(1),
  description: z.string().min(1),
  zoneId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
});
export type ObjectiveSpec = z.infer<typeof ObjectiveSchema>;

export const OutcomeSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  condition: PredicateSchema.optional(),
  agentSelectable: z.boolean().default(true),
  /** When true, this outcome advances/completes only for the matching player, not the whole case. */
  perPlayer: z.boolean().default(false),
  stateDeltas: z.array(StateDeltaSchema).default([]),
  actions: z.array(ActionSpecSchema).default([]),
  nextNodeIds: z.array(z.string()).default([]),
  summaryTemplate: z.string().min(1),
});
export type OutcomeSpec = z.infer<typeof OutcomeSchema>;

export const PlotChoiceSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  label: z.string().min(1).max(120),
  when: PredicateSchema.optional(),
  stateDeltas: z.array(StateDeltaSchema).default([]),
  actions: z.array(ActionSpecSchema).default([]),
  nextNodeIds: z.array(z.string()).default([]),
});
export type PlotChoice = z.infer<typeof PlotChoiceSchema>;

export const PlotNodeSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  act: z.number().int().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  mode: z.enum(["multi_path", "forced"]).default("multi_path"),
  preconditions: PredicateSchema.optional(),
  entryActions: z.array(ActionSpecSchema).default([]),
  objectives: z.array(ObjectiveSchema).default([]),
  outcomes: z.array(OutcomeSchema).default([]),
  /** Optional authored decision prompt shown when the node becomes active. */
  choicePrompt: z.string().min(1).max(1000).optional(),
  /** Deterministic authored choices; picking one applies its effects without an LLM turn. */
  choices: z.array(PlotChoiceSchema).default([]),
  /** When true, the choice prompt cannot be dismissed and blocks NPC dialogue until chosen. */
  mustChoose: z.boolean().default(false),
  forcedRecoveryHints: z.array(z.string()).default([]),
  allowRetryCycle: z.boolean().default(false),
  isEnding: z.boolean().default(false),
});
export type PlotNode = z.infer<typeof PlotNodeSchema>;

export const WaypointSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
});

export const NpcZoneSpawnRuleSchema = z.object({
  zoneId: z.string().min(1),
  enabled: z.boolean().default(true),
  maxNpcs: z.number().int().min(0).max(64).optional(),
  allowedMovementModes: z.array(MovementModeSchema).optional(),
  activeInActs: z.array(z.number().int().min(1)).optional(),
  patrolWaypoints: z.array(WaypointSchema).optional(),
});

export const CustomSpawnPoolEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  pokemon: z.string().min(1),
  bucket: z.enum(["common", "uncommon", "rare", "ultra-rare"]).default("common"),
  weight: z.number().positive().default(10),
  levelRange: z.string().regex(/^\d+-\d+$/),
  biomes: z.array(z.string()).optional(),
  canSeeSky: z.boolean().optional(),
  timeRange: z.string().optional(),
});

export const CobblemonZoneSpawnRuleSchema = z.object({
  zoneId: z.string().min(1),
  allowWildSpawns: z.boolean().default(true),
  levelMin: z.number().int().min(1).max(100).optional(),
  levelMax: z.number().int().min(1).max(100).optional(),
  shinyMultiplier: z.number().min(0).max(100).optional(),
  bucketWeights: z.record(z.string(), z.number().min(0)).optional(),
  allowSpecies: z.array(z.string()).optional(),
  denySpecies: z.array(z.string()).optional(),
  speciesWeightMultipliers: z.record(z.string(), z.number().min(0)).optional(),
  customPoolEntries: z.array(CustomSpawnPoolEntrySchema).optional(),
});

export const MapSettingsSchema = z.object({
  worldDefaults: z.object({
    dimension: z.string().default("minecraft:overworld"),
    enforceZoneBounds: z.boolean().default(true),
  }).default({}),
  npcSpawning: z.object({
    enabled: z.boolean().default(true),
    respawnMissing: z.boolean().default(true),
    spawnRadiusFromPlayer: z.number().int().min(4).max(128).default(24),
    maxActivePerZone: z.number().int().min(1).max(64).default(8),
    defaultOverhearRadius: z.number().min(2).max(48).default(10),
    zoneRules: z.array(NpcZoneSpawnRuleSchema).default([]),
  }).default({}),
  /** @deprecated Legacy Cobblemon spawn rules; still supported. Prefer extensions. */
  cobblemonSpawning: z.object({
    enabled: z.boolean().default(true),
    globalLevelCap: z.number().int().min(1).max(100).optional(),
    zoneRules: z.array(CobblemonZoneSpawnRuleSchema).default([]),
  }).default({}),
  /** Adapter/mod-specific data; ignored by the core validator. */
  extensions: z.record(z.string(), z.unknown()).optional(),
});
export type MapSettings = z.infer<typeof MapSettingsSchema>;

export const LeadSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/).max(40),
  actorId: z.string().min(1),
  nodeId: z.string().min(1),
  title: z.string().min(1).max(80),
  description: z.string().min(1),
  requires: PredicateSchema.optional(),
});
export type Lead = z.infer<typeof LeadSchema>;

export const ShopItemSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  itemId: z.string().min(1),
  displayName: z.string().optional(),
  description: z.string().optional(),
  category: z.string().min(1).default("general"),
  count: z.number().int().min(1).max(64).default(1),
  buyPrice: z.number().int().min(0),
  sellPrice: z.number().int().min(0).optional(),
  maxStockPerPlayer: z.number().int().min(1).max(9999).optional(),
  unlockCondition: PredicateSchema.optional(),
});
export type ShopItem = z.infer<typeof ShopItemSchema>;

export const ShopDefSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  kind: z.enum(["server", "npc"]).default("npc"),
  allowSell: z.boolean().default(true),
  defaultSellRatio: z.number().min(0).max(1).default(0.5),
  npcActorId: z.string().optional(),
  categories: z.array(z.string()).default(["general"]),
  items: z.array(ShopItemSchema).default([]),
});
export type ShopDef = z.infer<typeof ShopDefSchema>;

export const ShopsConfigSchema = z.object({
  currency: z.object({
    name: z.string().min(1).default("Coins"),
    symbol: z.string().min(1).default("₽"),
    startingBalance: z.number().int().min(0).default(500),
  }).default({}),
  shops: z.array(ShopDefSchema).default([]),
});
export type ShopsConfig = z.infer<typeof ShopsConfigSchema>;

export const RecipeDefSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  type: z.enum(["shaped", "shapeless", "smelting", "smithing", "custom"]),
  pattern: z.array(z.string()).optional(),
  key: z.record(z.string(), z.string()).optional(),
  ingredients: z.array(z.string()).optional(),
  ingredient: z.string().optional(),
  base: z.string().optional(),
  template: z.string().optional(),
  addition: z.string().optional(),
  result: z.object({
    item: z.string().min(1),
    count: z.number().int().min(1).max(64).optional(),
  }),
  experience: z.number().min(0).optional(),
  time: z.number().int().min(1).optional(),
  stage: z.string().min(1).optional(),
  unlock: PredicateSchema.optional(),
  json: z.record(z.string(), z.unknown()).optional(),
});
export type RecipeDef = z.infer<typeof RecipeDefSchema>;

export const RecipesConfigSchema = z.object({
  stages: z.array(z.string().min(1)).optional(),
  prices: z.record(z.string(), z.number()).optional(),
  recipes: z.array(RecipeDefSchema).default([]),
});
export type RecipesConfig = z.infer<typeof RecipesConfigSchema>;

export const StoryPackSchema = z.object({
  manifest: ManifestSchema,
  bounds: BoundsSchema,
  zones: z.array(ZoneSchema).min(1),
  cast: z.array(CastMemberSchema).min(1),
  plot: z.object({
    nodes: z.array(PlotNodeSchema).min(1),
  }),
  leads: z.array(LeadSchema).default([]),
  map: MapSettingsSchema.optional(),
  shops: ShopsConfigSchema.optional(),
  recipes: RecipesConfigSchema.optional(),
  /** Adapter/mod-specific data; ignored by the core validator. */
  extensions: z.record(z.string(), z.unknown()).optional(),
});
export type StoryPack = z.infer<typeof StoryPackSchema>;

function parseDataFile(filePath: string): unknown {
  const raw = readFileSync(filePath, "utf8");
  const ext = extname(filePath).toLowerCase();
  if (ext === ".yaml" || ext === ".yml") {
    return parseYaml(raw);
  }
  return JSON.parse(raw);
}

function findModularFile(dir: string, stem: string): string {
  for (const ext of [".yaml", ".yml", ".json"]) {
    const candidate = join(dir, `${stem}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Missing story pack file '${stem}.yaml|.yml|.json' in ${dir}`);
}

function findOptionalModularFile(dir: string, stem: string): string | null {
  for (const ext of [".yaml", ".yml", ".json"]) {
    const candidate = join(dir, `${stem}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Loads either a modular story pack directory (manifest, bounds, zones, cast, plot, optional map, optional shops)
 * or a single bundled YAML/JSON file and validates it against StoryPackSchema.
 */
export function loadStoryPack(dirOrFile: string): StoryPack {
  const stat = statSync(dirOrFile);
  let raw: unknown;
  if (stat.isDirectory()) {
    const manifest = parseDataFile(findModularFile(dirOrFile, "manifest"));
    const bounds = parseDataFile(findModularFile(dirOrFile, "bounds"));
    const zonesRaw = parseDataFile(findModularFile(dirOrFile, "zones"));
    const castRaw = parseDataFile(findModularFile(dirOrFile, "cast"));
    const plotRaw = parseDataFile(findModularFile(dirOrFile, "plot"));
    const leadsFile = findOptionalModularFile(dirOrFile, "leads");
    const mapFile = findOptionalModularFile(dirOrFile, "map");
    const shopsFile = findOptionalModularFile(dirOrFile, "shops");
    const recipesFile = findOptionalModularFile(dirOrFile, "recipes");
    const extensionsFile = findOptionalModularFile(dirOrFile, "extensions");
    const zones = Array.isArray(zonesRaw)
      ? zonesRaw
      : (zonesRaw as Record<string, unknown>)?.zones ?? zonesRaw;
    const cast = Array.isArray(castRaw)
      ? castRaw
      : (castRaw as Record<string, unknown>)?.cast ?? castRaw;
    const leadsRaw = leadsFile ? parseDataFile(leadsFile) : undefined;
    const leads = Array.isArray(leadsRaw)
      ? leadsRaw
      : (leadsRaw as Record<string, unknown> | undefined)?.leads ?? leadsRaw;
    const plot = Array.isArray(plotRaw)
      ? { nodes: plotRaw }
      : plotRaw;
    raw = {
      manifest,
      bounds,
      zones,
      cast,
      plot,
      ...(leadsFile ? { leads } : {}),
      ...(mapFile ? { map: parseDataFile(mapFile) } : {}),
      ...(shopsFile ? { shops: parseDataFile(shopsFile) } : {}),
      ...(recipesFile ? { recipes: parseDataFile(recipesFile) } : {}),
      ...(extensionsFile ? { extensions: parseDataFile(extensionsFile) } : {}),
    };
  } else {
    raw = parseDataFile(dirOrFile);
  }
  return StoryPackSchema.parse(raw);
}
