import { z } from "zod";

export const PROTOCOL_VERSION = "1";

/**
 * Requirement tokens understood by the prompt layer. Descriptors may include
 * extra tokens from newer adapters; schema parsing filters unknown tokens out
 * safely so they can never grant a capability or crash hello handling.
 */
export const CAPABILITY_REQUIREMENT_TOKENS = [
  "party:nonempty",
  "npc:trainerProfile",
  "npc:shop",
] as const;
export type CapabilityRequirement = (typeof CAPABILITY_REQUIREMENT_TOKENS)[number];

const CAPABILITY_REQUIREMENT_SET = new Set<string>(CAPABILITY_REQUIREMENT_TOKENS);

export const CapabilityRequirementSchema = z
  .string()
  .transform((token) => token.trim())
  .transform((token) => (CAPABILITY_REQUIREMENT_SET.has(token) ? (token as CapabilityRequirement) : null))
  .pipe(z.union([z.enum(CAPABILITY_REQUIREMENT_TOKENS), z.null()]));

export const CapabilityDescriptorSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  parameters: z.record(z.string(), z.unknown()).default({}),
  tags: z.array(z.string()).default([]),
  /** Prompt-ready instruction for when the NPC responder should emit this capability. */
  whenToUse: z.string().max(300).optional(),
  /** Context requirements that must hold before the capability is offered for dialogue. */
  requires: z
    .array(CapabilityRequirementSchema)
    .transform((items) => items.filter((item): item is CapabilityRequirement => item !== null))
    .optional(),
});
export type CapabilityDescriptor = z.infer<typeof CapabilityDescriptorSchema>;

export const OnlinePlayerSchema = z.object({
  playerId: z.string().min(1),
  name: z.string().min(1),
  zoneId: z.string().optional(),
});
export type OnlinePlayer = z.infer<typeof OnlinePlayerSchema>;

export const ZoneSnapshotSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  resolved: z.boolean().default(false),
  x: z.number().optional(),
  y: z.number().optional(),
  z: z.number().optional(),
});

export const HelloMessageSchema = z.object({
  type: z.literal("hello"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  worldId: z.string().min(1),
  adapter: z.string().min(1),
  modIds: z.array(z.string()).optional(),
  capabilities: z.array(CapabilityDescriptorSchema).default([]),
  eventTypes: z.array(z.string()).default([]),
  zones: z.array(ZoneSnapshotSchema).default([]),
  onlinePlayers: z.array(OnlinePlayerSchema).default([]),
});

export type HelloMessage = z.infer<typeof HelloMessageSchema>;

/**
 * Event notes for adapters:
 * - `core:advancement` {advancementId, title?} records a player advancement.
 * - `core:item_crafted` {itemId, count?} records craft history.
 * - `core:player_stat` {key, value?|delta?} updates the player's generic numeric
 *   stats map. Keys are lowercased and sanitized to `[a-z0-9_]` (max 64 chars).
 */
export const EventMessageSchema = z.object({
  type: z.literal("event"),
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  timestamp: z.number(),
  playerId: z.string().optional(),
  playerName: z.string().optional(),
  zoneId: z.string().optional(),
  actorId: z.string().optional(),
  nearbyPlayerIds: z.array(z.string()).default([]),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type EventMessage = z.infer<typeof EventMessageSchema>;

export const CommandAckMessageSchema = z.object({
  type: z.literal("command_ack"),
  commandId: z.string().min(1),
  ok: z.boolean(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.string().optional(),
});
export type CommandAckMessage = z.infer<typeof CommandAckMessageSchema>;

export const QueryResponseMessageSchema = z.object({
  type: z.literal("query_response"),
  correlationId: z.string().min(1),
  ok: z.boolean(),
  data: z.record(z.string(), z.unknown()).default({}),
  error: z.string().optional(),
});

export const PongMessageSchema = z.object({
  type: z.literal("pong"),
  timestamp: z.number(),
});

export const ModToGseMessageSchema = z.discriminatedUnion("type", [
  HelloMessageSchema,
  EventMessageSchema,
  CommandAckMessageSchema,
  QueryResponseMessageSchema,
  PongMessageSchema,
]);
export type ModToGseMessage = z.infer<typeof ModToGseMessageSchema>;

export const WelcomeMessageSchema = z.object({
  type: z.literal("welcome"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  storyId: z.string(),
  storyTitle: z.string(),
  act: z.number().int(),
  activeNodeIds: z.array(z.string()),
  activeCapabilities: z.array(z.string()),
});

export const CommandMessageSchema = z.object({
  type: z.literal("command"),
  commandId: z.string().min(1),
  capability: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
  correlationId: z.string().optional(),
});
export type CommandMessage = z.infer<typeof CommandMessageSchema>;

export const PingMessageSchema = z.object({
  type: z.literal("ping"),
  timestamp: z.number(),
});

export const GseToModMessageSchema = z.discriminatedUnion("type", [
  WelcomeMessageSchema,
  CommandMessageSchema,
  PingMessageSchema,
]);
export type GseToModMessage = z.infer<typeof GseToModMessageSchema>;

export const CORE_CAPABILITIES: CapabilityDescriptor[] = [
  {
    id: "core:npc_spawn",
    description: "Spawn or rebind a protected StoryNpcEntity inside a semantic zone.",
    parameters: {
      actorId: "string",
      name: "string",
      role: "string",
      zoneId: "string",
      stagingHint: "object",
      movementMode: "anchored|patrol|wandering",
      skinPreset: "string",
      badgeColor: "#RRGGBB",
      overhearRadius: "number",
      shopId: "string?",
      shopMode: "direct|dialogue_and_shop?",
    },
    tags: ["core", "npc"],
  },
  {
    id: "core:npc_assign_zone",
    description: "Assign an existing story NPC to a zone and movement mode.",
    parameters: {
      actorId: "string",
      zoneId: "string",
      movementMode: "anchored|patrol|wandering",
    },
    tags: ["core", "npc"],
  },
  {
    id: "core:npc_despawn",
    description: "Despawn a non-protected temporary story NPC.",
    parameters: { actorId: "string" },
    tags: ["core", "npc"],
  },
  {
    id: "core:npc_engage",
    description: "Have an NPC start a conversation with a player (the GSE opens the dialogue with an NPC-first turn).",
    parameters: { actorId: "string", playerId: "string" },
    tags: ["core", "npc"],
  },
  {
    id: "core:dialogue_open",
    description: "Open or refresh the NPC dialogue UI for a player.",
    parameters: {
      playerId: "string",
      actorId: "string",
      npcName: "string",
      npcRole: "string",
      skinPreset: "string",
      badgeColor: "string",
      text: "string",
      tone: "string",
      choices: "array<{id,label}>",
      allowFreeText: "boolean",
    },
    tags: ["core", "ui"],
  },
  {
    id: "core:prompt_choice",
    description: "Open a deterministic authored prompt with fixed choices for a player.",
    parameters: {
      playerId: "string",
      actorId: "string",
      promptId: "string?",
      prompt: "string",
      choices: "array<{id,label}>",
      allowClose: "boolean?",
    },
    tags: ["core", "ui"],
  },
  {
    id: "core:dialogue_update",
    description: "Update the open NPC dialogue text and choices for a player.",
    parameters: {
      playerId: "string",
      actorId: "string",
      text: "string",
      tone: "string",
      choices: "array<{id,label}>",
      allowFreeText: "boolean",
    },
    tags: ["core", "ui"],
  },
  {
    id: "core:dialogue_close",
    description: "Close an open NPC dialogue session for a player.",
    parameters: { playerId: "string", actorId: "string", reason: "string?" },
    tags: ["core", "ui"],
  },
  {
    id: "core:overhear_notify",
    description: "Notify nearby players that they overheard part of an NPC exchange.",
    parameters: {
      playerIds: "string[]",
      actorId: "string",
      npcName: "string",
      excerpt: "string",
    },
    tags: ["core", "social"],
  },
  {
    id: "core:journal_sync",
    description: "Push updated story journal state (objectives, chronicle, NPC bonds) to a player.",
    parameters: {
      playerId: "string",
      storyTitle: "string",
      act: "number",
      objectives: "array",
      done: "array",
      milestones: "array<string>",
      chronicle: "array<string>",
      npcs: "array",
    },
    tags: ["core", "ui"],
  },
  {
    id: "core:objective_notify",
    description: "Display a concise objective toast/message to a player.",
    parameters: { playerId: "string", title: "string", description: "string" },
    tags: ["core", "ui"],
  },
  {
    id: "core:waypoint_set",
    description: "Direct a player toward a resolved zone waypoint.",
    parameters: { playerId: "string", zoneId: "string", label: "string" },
    tags: ["core", "world"],
  },
  {
    id: "core:waypoint_clear",
    description: "Clear any custom story waypoint for a player.",
    parameters: { playerId: "string" },
    tags: ["core", "world"],
  },
  {
    id: "core:world_announce",
    description: "Broadcast a plain-text story announcement to all online players.",
    parameters: { text: "string", tone: "string?" },
    tags: ["core", "world"],
  },
  {
    id: "core:item_grant",
    description: "Grant a bounded item stack to a player's inventory.",
    parameters: { playerId: "string", itemId: "string", count: "number", displayName: "string?", lore: "string[]?" },
    tags: ["core", "reward"],
  },
  {
    id: "core:item_remove",
    description: "Remove a bounded item quantity from a player's inventory.",
    parameters: { playerId: "string", itemId: "string", count: "number" },
    tags: ["core", "reward"],
  },
  {
    id: "core:map_apply_settings",
    description: "Apply compiled zone geometry, NPC spawn rules, and optional Cobblemon spawn rules to the server.",
    parameters: { zones: "array", npcSpawning: "object", cobblemonSpawning: "object?" },
    tags: ["core", "map"],
  },
  {
    id: "econ:get_balance",
    description: "Query a player's current balance (built-in or CobbleDollars).",
    parameters: { playerId: "string" },
    tags: ["econ", "query"],
  },
  {
    id: "econ:grant_currency",
    description: "Deposit a bounded amount of currency into a player's balance.",
    parameters: { playerId: "string", amount: "number", reason: "string?" },
    tags: ["econ", "reward"],
  },
  {
    id: "econ:charge_currency",
    description: "Withdraw a positive amount of currency from a player's balance (never negative).",
    parameters: { playerId: "string", amount: "number", reason: "string?" },
    tags: ["econ", "economy"],
  },
  {
    id: "shop:sync_catalog",
    description: "Push compiled shop catalog and per-player unlock flags to the server.",
    parameters: { playerId: "string?", currency: "object", shops: "array" },
    tags: ["shop", "ui"],
  },
  {
    id: "shop:open_shop",
    description: "Open the GUI shop screen for a player (server shop or NPC shopkeeper).",
    parameters: { playerId: "string", shopId: "string", actorId: "string?", shopkeeperName: "string?" },
    tags: ["shop", "ui"],
    whenToUse:
      'If the player wants to buy, sell, browse, or stock up right now, emit {"capability":"shop:open_shop","params":{}} and set endConversation: true, choices: [].',
    requires: ["npc:shop"],
  },
  {
    id: "shop:set_discount",
    description: "Apply a bounded temporary price multiplier to a shop.",
    parameters: { shopId: "string", multiplier: "number" },
    tags: ["shop", "economy"],
  },
];
