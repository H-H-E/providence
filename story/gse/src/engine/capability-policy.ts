import type { CastMember } from "../schema/story-pack.js";
import type { CapabilityRequirement } from "../schema/protocol.js";

export type CapabilityClass = "conversation" | "read" | "state";
export type CapabilityEmitter = "micro" | "macro" | "pack" | "engine";
export type CapabilityApproval = "director" | "none";
export type CapabilitySetup = "cast.shopId" | "cast.trainerProfile";
export type CapabilityBudgetKey = "spawn" | "grant" | "heal" | "currencyGrant" | "shopDiscount";

export interface CapabilityParamPolicy {
  /** Fields the engine always overwrites from authoritative session/cast/state data. */
  serverOwned?: readonly string[];
  required?: readonly string[];
  integer?: readonly string[];
  numbers?: readonly string[];
  booleans?: readonly string[];
  enums?: Readonly<Record<string, readonly string[]>>;
  ranges?: Readonly<Record<string, { readonly min?: number; readonly max?: number }>>;
  patterns?: Readonly<Record<string, string>>;
  /** Known keys whose values are never model-authored (e.g. arrays); they still count as known. */
  extraKnown?: readonly string[];
  maxStringLength?: number;
  maxKeys?: number;
  allowExtraKeys?: boolean;
}

export interface CapabilityPolicy {
  id: string;
  class: CapabilityClass;
  emitters: readonly CapabilityEmitter[];
  summary: string;
  requires?: readonly CapabilityRequirement[];
  setup?: readonly CapabilitySetup[];
  params?: CapabilityParamPolicy;
  budget?: CapabilityBudgetKey;
  /** When true, removing/de-spawning protected cast entities is forbidden. */
  protectedEntities?: boolean;
}

const RESOURCE_ID = "^[a-z0-9_.-]+:[a-z0-9_./-]+$";
const LOCAL_ID = "^[a-z0-9_-]+$";

const PLAYER_AND_ITEM_GRANT: CapabilityParamPolicy = {
  serverOwned: ["playerId"],
  required: ["itemId"],
  integer: ["count"],
  ranges: { count: { min: 1, max: 64 } },
  patterns: { itemId: RESOURCE_ID, displayName: "^[\\s\\S]{1,128}$" },
  extraKnown: ["lore"],
  maxStringLength: 128,
  maxKeys: 8,
  allowExtraKeys: false,
};

const CURRENCY_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId"],
  required: ["amount"],
  integer: ["amount"],
  ranges: { amount: { min: 1 } },
  maxStringLength: 120,
  maxKeys: 8,
  allowExtraKeys: false,
};

const SHOP_OPEN_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId", "shopId", "actorId", "shopkeeperName"],
  maxStringLength: 128,
  maxKeys: 8,
  allowExtraKeys: true,
};

const TRAINER_BATTLE_PARAMS: CapabilityParamPolicy = {
  serverOwned: [
    "playerId",
    "actorId",
    "specialty",
    "badgeId",
    "scalingMode",
    "levelOffset",
    "baseLevel",
    "roster",
  ],
  maxKeys: 16,
  allowExtraKeys: true,
};

const SPAWN_POKEMON_PARAMS: CapabilityParamPolicy = {
  required: ["species"],
  integer: ["level"],
  numbers: ["level"],
  booleans: ["shiny", "persistent"],
  ranges: { level: { min: 1, max: 100 } },
  patterns: { species: "^[a-z0-9_-]+$", zoneId: LOCAL_ID, storyTag: LOCAL_ID, heldItem: RESOURCE_ID },
  extraKnown: ["aspects"],
  maxStringLength: 128,
  maxKeys: 12,
  allowExtraKeys: false,
};

const HEAL_PARTY_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId"],
  maxStringLength: 64,
  maxKeys: 4,
  allowExtraKeys: false,
};

/**
 * Gift a Pokémon to a player. `aspects`/`moves` are arrays and therefore pack/engine only:
 * the responder emits primitives only, so `give_pokemon` is never offered to micro.
 */
const GIVE_POKEMON_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId"],
  required: ["species"],
  integer: ["level"],
  numbers: ["level"],
  booleans: ["shiny"],
  ranges: { level: { min: 1, max: 100 } },
  patterns: {
    species: "^[a-z0-9_-]+$",
    destination: "^(party|pc)$",
    overflow: "^(pc|fail)$",
    heldItem: RESOURCE_ID,
    storyTag: LOCAL_ID,
  },
  maxStringLength: 128,
  maxKeys: 16,
  allowExtraKeys: true,
};

/**
 * Trade a Pokémon between a player and a story NPC. Flat parameters keep the
 * responder-safe surface primitive; the pack may additionally pass `aspects`
 * and `moves` arrays for the offered Pokémon.
 */
const TRADE_POKEMON_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId", "actorId"],
  required: ["species"],
  integer: ["level", "wantLevel", "wantMinLevel"],
  numbers: ["level", "wantLevel", "wantMinLevel"],
  booleans: ["shiny", "wantShiny"],
  ranges: {
    level: { min: 1, max: 100 },
    wantLevel: { min: 1, max: 100 },
    wantMinLevel: { min: 1, max: 100 },
  },
  patterns: {
    species: "^[a-z0-9_-]+$",
    wantSpecies: "^[a-z0-9_-]+$",
    wantStoryTag: LOCAL_ID,
    storyTag: LOCAL_ID,
    heldItem: RESOURCE_ID,
  },
  maxStringLength: 128,
  maxKeys: 24,
  allowExtraKeys: true,
};

const TEACH_SPELL_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId"],
  required: ["spellId"],
  patterns: { spellId: RESOURCE_ID },
  maxStringLength: 128,
  maxKeys: 8,
  allowExtraKeys: false,
};

const UNLOCK_GLYPH_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId"],
  required: ["glyphId"],
  patterns: { glyphId: RESOURCE_ID },
  maxStringLength: 128,
  maxKeys: 8,
  allowExtraKeys: false,
};

const SET_STAGE_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId"],
  required: ["stage"],
  booleans: ["enabled"],
  patterns: { stage: "^[A-Za-z0-9_.:-]+$" },
  maxStringLength: 120,
  maxKeys: 8,
  allowExtraKeys: false,
};

const SHOP_DISCOUNT_PARAMS: CapabilityParamPolicy = {
  required: ["shopId", "multiplier"],
  numbers: ["multiplier"],
  ranges: { multiplier: { min: 0.75, max: 1.5 } },
  patterns: { shopId: LOCAL_ID, playerId: "^[0-9a-fA-F-]{36}$" },
  maxStringLength: 64,
  maxKeys: 8,
  allowExtraKeys: false,
};

const FAINT_PARTY_MEMBER_PARAMS: CapabilityParamPolicy = {
  serverOwned: ["playerId"],
  integer: ["slot"],
  ranges: { slot: { min: 0, max: 5 } },
  patterns: { species: "^[a-z0-9_-]+$", storyTag: LOCAL_ID },
  maxStringLength: 64,
  maxKeys: 8,
  allowExtraKeys: false,
};

const CONVERSATION_UI_PARAMS: CapabilityParamPolicy = {
  maxStringLength: 240,
  maxKeys: 16,
  allowExtraKeys: true,
};

const NPC_ENGAGE_PARAMS: CapabilityParamPolicy = {
  required: ["actorId", "playerId"],
  patterns: { actorId: LOCAL_ID, playerId: LOCAL_ID },
  maxStringLength: 128,
  maxKeys: 8,
  allowExtraKeys: false,
};

const WORLD_PARAMS: CapabilityParamPolicy = {
  maxStringLength: 240,
  maxKeys: 24,
  allowExtraKeys: true,
};

/**
 * The single authoritative capability catalogue: execution authority, approval
 * class, actor requirements, server-owned parameter rules, and budget/bounds hooks.
 * Adapter descriptors supply presentation text only; unknown ids are never allowed.
 */
export const CAPABILITY_POLICIES: readonly CapabilityPolicy[] = [
  // Core NPC / world state
  {
    id: "core:npc_spawn",
    class: "state",
    emitters: ["engine", "pack"],
    summary: "Spawn or rebind a protected story NPC inside a zone.",
    params: { maxStringLength: 240, maxKeys: 24, allowExtraKeys: true },
  },
  {
    id: "core:npc_assign_zone",
    class: "state",
    emitters: ["engine", "macro", "pack"],
    summary: "Assign an existing story NPC to a zone and movement mode.",
    params: { maxStringLength: 240, maxKeys: 16, allowExtraKeys: true },
  },
  {
    id: "core:npc_despawn",
    class: "state",
    emitters: ["engine", "pack"],
    summary: "Despawn a temporary story NPC.",
    protectedEntities: true,
    params: { maxStringLength: 120, maxKeys: 8, allowExtraKeys: true },
  },
  {
    id: "core:npc_engage",
    class: "conversation",
    emitters: ["engine", "pack"],
    summary: "Have an NPC start a conversation with a player (GSE runs the opening turn).",
    params: NPC_ENGAGE_PARAMS,
  },
  {
    id: "core:dialogue_open",
    class: "conversation",
    emitters: ["engine", "pack"],
    summary: "Open the NPC dialogue UI for a player.",
    params: CONVERSATION_UI_PARAMS,
  },
  {
    id: "core:dialogue_update",
    class: "conversation",
    emitters: ["engine", "pack"],
    summary: "Update open NPC dialogue text and choices.",
    params: CONVERSATION_UI_PARAMS,
  },
  {
    id: "core:dialogue_close",
    class: "conversation",
    emitters: ["engine", "pack"],
    summary: "Close an open NPC dialogue session.",
    params: CONVERSATION_UI_PARAMS,
  },
  {
    id: "core:prompt_choice",
    class: "conversation",
    emitters: ["engine", "pack"],
    summary: "Open a deterministic authored prompt with fixed choices for a player.",
    params: { maxStringLength: 1000, maxKeys: 16, allowExtraKeys: true },
  },
  {
    id: "core:overhear_notify",
    class: "conversation",
    emitters: ["engine"],
    summary: "Notify nearby players that they overheard an NPC exchange.",
    params: { maxStringLength: 240, maxKeys: 12, allowExtraKeys: true },
  },
  {
    id: "core:journal_sync",
    class: "conversation",
    emitters: ["engine"],
    summary: "Sync story journal data to a player's client UI.",
    params: CONVERSATION_UI_PARAMS,
  },
  {
    id: "core:objective_notify",
    class: "conversation",
    emitters: ["engine", "pack"],
    summary: "Send a concise objective update to a player.",
    params: CONVERSATION_UI_PARAMS,
  },
  {
    id: "core:waypoint_set",
    class: "conversation",
    emitters: ["engine", "pack"],
    summary: "Send resolved zone coordinates as a waypoint notice.",
    params: CONVERSATION_UI_PARAMS,
  },
  {
    id: "core:waypoint_clear",
    class: "conversation",
    emitters: ["engine", "pack"],
    summary: "Clear any custom story waypoint for a player.",
    params: CONVERSATION_UI_PARAMS,
  },
  {
    id: "core:world_announce",
    class: "conversation",
    emitters: ["engine", "macro", "pack"],
    summary: "Broadcast a plain-text story announcement to online players.",
    params: { maxStringLength: 240, maxKeys: 8, allowExtraKeys: true },
  },
  {
    id: "core:item_grant",
    class: "state",
    emitters: ["micro", "pack"],
    summary: "Grant a bounded item stack to a player.",
    budget: "grant",
    params: PLAYER_AND_ITEM_GRANT,
  },
  {
    id: "core:item_remove",
    class: "state",
    emitters: ["engine", "pack"],
    summary: "Remove a bounded item quantity from a player's inventory.",
    params: PLAYER_AND_ITEM_GRANT,
  },
  {
    id: "core:map_apply_settings",
    class: "state",
    emitters: ["engine"],
    summary: "Apply compiled zone geometry, NPC spawn rules and optional Cobblemon spawn rules.",
    params: WORLD_PARAMS,
  },

  // Shop
  {
    id: "shop:sync_catalog",
    class: "state",
    emitters: ["engine"],
    summary: "Sync compiled shop catalog and per-player unlock flags.",
    params: WORLD_PARAMS,
  },
  {
    id: "shop:open_shop",
    class: "conversation",
    emitters: ["micro", "pack", "engine"],
    summary: "Open the GUI shop screen for a player.",
    requires: ["npc:shop"],
    setup: ["cast.shopId"],
    params: SHOP_OPEN_PARAMS,
  },
  {
    id: "shop:set_discount",
    class: "state",
    emitters: ["pack", "engine"],
    summary: "Apply a bounded temporary price multiplier to a shop.",
    budget: "shopDiscount",
    params: SHOP_DISCOUNT_PARAMS,
  },

  // Economy
  {
    id: "econ:get_balance",
    class: "read",
    emitters: ["engine"],
    summary: "Query a player's current balance.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "econ:grant_currency",
    class: "state",
    emitters: ["pack", "engine"],
    summary: "Deposit a bounded amount of currency into a player's balance.",
    budget: "currencyGrant",
    params: CURRENCY_PARAMS,
  },
  {
    id: "econ:charge_currency",
    class: "state",
    emitters: ["pack", "engine"],
    summary: "Withdraw a positive amount of currency from a player's balance.",
    params: CURRENCY_PARAMS,
  },

  // Cobblemon
  {
    id: "cobblemon:spawn_pokemon",
    class: "state",
    emitters: ["micro", "pack"],
    summary: "Spawn a tagged wild/story Pokémon in a zone.",
    budget: "spawn",
    params: SPAWN_POKEMON_PARAMS,
  },
  {
    id: "cobblemon:apply_spawn_rules",
    class: "state",
    emitters: ["engine"],
    summary: "Apply live per-zone Cobblemon wild spawn rules.",
    params: WORLD_PARAMS,
  },
  {
    id: "cobblemon:start_trainer_battle",
    class: "state",
    emitters: ["micro", "pack"],
    summary: "Start a dynamically scaled Cobblemon battle against a story NPC.",
    requires: ["party:nonempty", "npc:trainerProfile"],
    setup: ["cast.trainerProfile"],
    params: TRAINER_BATTLE_PARAMS,
  },
  {
    id: "cobblemon:inspect_party",
    class: "read",
    emitters: ["engine"],
    summary: "Read a player's active Pokémon party and Pokédex milestones.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "cobblemon:heal_party",
    class: "state",
    emitters: ["micro", "pack"],
    summary: "Fully heal a player's active Pokémon party.",
    requires: ["party:nonempty"],
    budget: "heal",
    params: HEAL_PARTY_PARAMS,
  },
  {
    id: "cobblemon:give_pokemon",
    class: "state",
    emitters: ["pack", "engine"],
    summary: "Grant a configured Pokémon to a player (party or PC; full party prompts a player-chosen swap).",
    budget: "grant",
    params: GIVE_POKEMON_PARAMS,
  },
  {
    id: "cobblemon:trade_pokemon",
    class: "state",
    emitters: ["micro", "pack"],
    summary: "Offer a Pokémon trade with a story NPC; the player chooses which party Pokémon to give.",
    requires: ["party:nonempty"],
    budget: "grant",
    params: TRADE_POKEMON_PARAMS,
  },
  {
    id: "cobblemon:faint_party_member",
    class: "state",
    emitters: ["pack", "engine"],
    summary: "Knock out one selected party Pokémon before or outside a battle.",
    requires: ["party:nonempty"],
    params: FAINT_PARTY_MEMBER_PARAMS,
  },

  // Iron's Spells
  {
    id: "irons:mana",
    class: "read",
    emitters: ["engine"],
    summary: "Read a player's Iron's Spells mana and casting state.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "irons:spells",
    class: "read",
    emitters: ["engine"],
    summary: "List a player's learned Iron's Spells spells and schools.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "irons:teach_spell",
    class: "state",
    emitters: ["micro", "pack"],
    summary: "Teach or unlock an Iron's Spells spell for a player.",
    params: TEACH_SPELL_PARAMS,
  },

  // Ars Nouveau
  {
    id: "ars:mana",
    class: "read",
    emitters: ["engine"],
    summary: "Read a player's Ars Nouveau mana and regen.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "ars:glyphs",
    class: "read",
    emitters: ["engine"],
    summary: "List the Ars Nouveau glyphs a player knows.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "ars:unlock_glyph",
    class: "state",
    emitters: ["micro", "pack"],
    summary: "Unlock or teach an Ars Nouveau glyph for a player.",
    params: UNLOCK_GLYPH_PARAMS,
  },

  // KubeJS stages
  {
    id: "kjs:set_stage",
    class: "state",
    emitters: ["micro", "pack"],
    summary: "Add or remove a KubeJS player stage.",
    params: SET_STAGE_PARAMS,
  },

  // Query bridges
  {
    id: "waystones:discover",
    class: "read",
    emitters: ["engine"],
    summary: "List a player's activated Waystones.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "waystones:warp_status",
    class: "read",
    emitters: ["engine"],
    summary: "Read a player's Waystones readiness.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "fe:block_energy",
    class: "read",
    emitters: ["engine"],
    summary: "Read ForgeEnergy storage on a block.",
    params: { maxStringLength: 128, maxKeys: 8, allowExtraKeys: true },
  },
  {
    id: "fe:player_energy",
    class: "read",
    emitters: ["engine"],
    summary: "Read ForgeEnergy storage on a player and carried items.",
    params: { serverOwned: ["playerId"], maxKeys: 4, allowExtraKeys: false },
  },
  {
    id: "ae2:grid_status",
    class: "read",
    emitters: ["engine"],
    summary: "Read an AE2 grid node's status at a block position.",
    params: { maxStringLength: 128, maxKeys: 8, allowExtraKeys: true },
  },
  {
    id: "ae2:grid_contains",
    class: "read",
    emitters: ["engine"],
    summary: "Check how many of an item are stored in an ME network.",
    params: { maxStringLength: 128, maxKeys: 10, allowExtraKeys: true },
  },
  {
    id: "mek:machine_status",
    class: "read",
    emitters: ["engine"],
    summary: "Read a Mekanism machine's active state, energy and chemical tanks.",
    params: { maxStringLength: 128, maxKeys: 8, allowExtraKeys: true },
  },
];

const POLICY_BY_ID = new Map<string, CapabilityPolicy>(CAPABILITY_POLICIES.map((p) => [p.id, p]));

export function getCapabilityPolicy(id: string): CapabilityPolicy | undefined {
  return POLICY_BY_ID.get(id);
}

export function listCapabilityPolicies(): readonly CapabilityPolicy[] {
  return CAPABILITY_POLICIES;
}

export function emitterAllowed(policy: CapabilityPolicy, emitter: CapabilityEmitter): boolean {
  return policy.emitters.includes(emitter);
}

/**
 * `micro` is the untrusted responder, so its state changes require the director.
 * `macro` is the director itself; `pack` and `engine` origins are authored/trusted.
 */
export function approvalForEmitter(policy: CapabilityPolicy, emitter: CapabilityEmitter): CapabilityApproval {
  return policy.class === "state" && emitter === "micro" ? "director" : "none";
}

export interface CapabilityRequirementContext {
  npc: Pick<CastMember, "trainerProfile" | "shopId">;
  partyStatus?: "empty" | "nonempty" | "unknown";
}

export function requirementMet(
  token: CapabilityRequirement,
  ctx: CapabilityRequirementContext,
): boolean {
  switch (token) {
    case "party:nonempty":
      return ctx.partyStatus !== "empty";
    case "npc:trainerProfile":
      return Boolean(ctx.npc.trainerProfile);
    case "npc:shop":
      return Boolean(ctx.npc.shopId);
    default:
      return false;
  }
}

export function requirementsMet(policy: CapabilityPolicy, ctx: CapabilityRequirementContext): boolean {
  return (policy.requires ?? []).every((token) => requirementMet(token, ctx));
}

export function npcAllowsCapability(
  npc: Pick<CastMember, "capabilities">,
  capabilityId: string,
): boolean {
  if (npc.capabilities === undefined) return true;
  return npc.capabilities.includes(capabilityId);
}

export function capabilitiesOfferedToNpc(
  npc: Pick<CastMember, "capabilities" | "trainerProfile" | "shopId">,
  partyStatus?: CapabilityRequirementContext["partyStatus"],
): CapabilityPolicy[] {
  return CAPABILITY_POLICIES.filter(
    (policy) =>
      emitterAllowed(policy, "micro") &&
      npcAllowsCapability(npc, policy.id) &&
      requirementsMet(policy, { npc, partyStatus }),
  );
}
