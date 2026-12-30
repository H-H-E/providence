import { describe, expect, it } from "vitest";
import {
  CAPABILITY_POLICIES,
  approvalForEmitter,
  capabilitiesOfferedToNpc,
  emitterAllowed,
  getCapabilityPolicy,
  listCapabilityPolicies,
  npcAllowsCapability,
  requirementsMet,
} from "./engine/capability-policy.js";
import { CastMemberSchema } from "./schema/story-pack.js";
import {
  DIRECTOR_REVIEW_LIMITS,
  DIRECTOR_REVIEW_QUOTAS,
  INBOUND_DIALOGUE_LIMITS,
  MACRO_TRIGGER_QUOTAS,
} from "./llm/director-review-contract.js";

const ADVERTISED_CAPABILITY_IDS = [
  "core:npc_spawn",
  "core:npc_assign_zone",
  "core:npc_despawn",
  "core:npc_engage",
  "core:dialogue_open",
  "core:dialogue_update",
  "core:dialogue_close",
  "core:overhear_notify",
  "core:journal_sync",
  "core:objective_notify",
  "core:waypoint_set",
  "core:waypoint_clear",
  "core:world_announce",
  "core:item_grant",
  "core:item_remove",
  "core:map_apply_settings",
  "core:prompt_choice",
  "shop:sync_catalog",
  "shop:open_shop",
  "shop:set_discount",
  "econ:get_balance",
  "econ:grant_currency",
  "econ:charge_currency",
  "cobblemon:spawn_pokemon",
  "cobblemon:apply_spawn_rules",
  "cobblemon:start_trainer_battle",
  "cobblemon:inspect_party",
  "cobblemon:heal_party",
  "cobblemon:give_pokemon",
  "cobblemon:trade_pokemon",
  "cobblemon:faint_party_member",
  "irons:mana",
  "irons:spells",
  "irons:teach_spell",
  "ars:mana",
  "ars:glyphs",
  "ars:unlock_glyph",
  "kjs:set_stage",
  "waystones:discover",
  "waystones:warp_status",
  "fe:block_energy",
  "fe:player_energy",
  "ae2:grid_status",
  "ae2:grid_contains",
  "mek:machine_status",
];

const baseNpc = {
  id: "keeper",
  name: "Edda",
  role: "Lamp Keeper",
  persona: "Practical.",
  speechStyle: "Brief.",
  homeZoneId: "harbor",
  agenda: "Keep the lamp lit.",
};

describe("central capability policy", () => {
  it("covers every advertised capability id exactly once", () => {
    const ids = listCapabilityPolicies().map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...ADVERTISED_CAPABILITY_IDS].sort());
  });

  it("denies unknown capability ids", () => {
    expect(getCapabilityPolicy("nope:made_up")).toBeUndefined();
    expect(getCapabilityPolicy("__proto__")).toBeUndefined();
  });

  it("derives approval from class and emitter, with macro as the director", () => {
    const item = getCapabilityPolicy("core:item_grant")!;
    expect(item.class).toBe("state");
    expect(approvalForEmitter(item, "micro")).toBe("director");
    expect(approvalForEmitter(item, "pack")).toBe("none");
    expect(item.emitters).not.toContain("macro");
    expect(emitterAllowed(item, "engine")).toBe(false);

    const shop = getCapabilityPolicy("shop:open_shop")!;
    expect(shop.class).toBe("conversation");
    expect(approvalForEmitter(shop, "micro")).toBe("none");

    const announce = getCapabilityPolicy("core:world_announce")!;
    expect(approvalForEmitter(announce, "macro")).toBe("none");
    expect(announce.emitters).not.toContain("micro");

    const sync = getCapabilityPolicy("shop:sync_catalog")!;
    expect(sync.emitters).toEqual(["engine"]);
  });

  it("keeps server-owned mutation capabilities off the responder emitter", () => {
    for (const id of [
      "shop:sync_catalog",
      "shop:set_discount",
      "econ:grant_currency",
      "econ:charge_currency",
      "core:map_apply_settings",
      "cobblemon:apply_spawn_rules",
      "core:npc_spawn",
    ]) {
      expect(emitterAllowed(getCapabilityPolicy(id)!, "micro")).toBe(false);
    }
  });

  it("requires party, shop and trainer setup metadata", () => {
    const heal = getCapabilityPolicy("cobblemon:heal_party")!;
    expect(requirementsMet(heal, { npc: baseNpc, partyStatus: "empty" })).toBe(false);
    expect(requirementsMet(heal, { npc: baseNpc, partyStatus: "unknown" })).toBe(true);

    const shop = getCapabilityPolicy("shop:open_shop")!;
    expect(shop.setup).toEqual(["cast.shopId"]);
    expect(requirementsMet(shop, { npc: baseNpc, partyStatus: "nonempty" })).toBe(false);
    expect(requirementsMet(shop, { npc: { ...baseNpc, shopId: "harbor_store" } })).toBe(true);

    const battle = getCapabilityPolicy("cobblemon:start_trainer_battle")!;
    expect(battle.setup).toEqual(["cast.trainerProfile"]);
    expect(requirementsMet(battle, { npc: baseNpc, partyStatus: "nonempty" })).toBe(false);

    const trade = getCapabilityPolicy("cobblemon:trade_pokemon")!;
    expect(trade.class).toBe("state");
    expect(trade.emitters).toEqual(expect.arrayContaining(["micro", "pack"]));
    expect(approvalForEmitter(trade, "micro")).toBe("director");
    expect(trade.budget).toBe("grant");
    expect(requirementsMet(trade, { npc: baseNpc, partyStatus: "empty" })).toBe(false);
    expect(requirementsMet(trade, { npc: baseNpc, partyStatus: "nonempty" })).toBe(true);

    const gift = getCapabilityPolicy("cobblemon:give_pokemon")!;
    expect(gift.class).toBe("state");
    expect(gift.emitters).toEqual(["pack", "engine"]);
    expect(emitterAllowed(gift, "micro")).toBe(false);
    expect(gift.budget).toBe("grant");
    expect(gift.params?.required).toContain("species");

    const faint = getCapabilityPolicy("cobblemon:faint_party_member")!;
    expect(faint.class).toBe("state");
    expect(faint.emitters).toEqual(["pack", "engine"]);
    expect(requirementsMet(faint, { npc: baseNpc, partyStatus: "nonempty" })).toBe(true);
  });

  it("uses explicit cast allowlists and keeps legacy omitted allowlists permissive", () => {
    expect(npcAllowsCapability({ capabilities: undefined }, "cobblemon:heal_party")).toBe(true);
    expect(npcAllowsCapability({ capabilities: ["shop:open_shop"] }, "shop:open_shop")).toBe(true);
    expect(npcAllowsCapability({ capabilities: ["shop:open_shop"] }, "cobblemon:heal_party")).toBe(false);
    expect(npcAllowsCapability({ capabilities: [] }, "shop:open_shop")).toBe(false);
  });

  it("offers only policy rows with the responder emitter, cast allowance and requirements", () => {
    const npc = {
      ...baseNpc,
      capabilities: ["shop:open_shop", "cobblemon:heal_party", "cobblemon:spawn_pokemon", "bogus"],
    };
    const offered = capabilitiesOfferedToNpc(npc, "nonempty").map((p) => p.id).sort();
    expect(offered).toEqual(["cobblemon:heal_party", "cobblemon:spawn_pokemon"].sort());
    const withShop = capabilitiesOfferedToNpc({ ...npc, shopId: "harbor_store" }, "nonempty")
      .map((p) => p.id)
      .sort();
    expect(withShop).toEqual(
      ["cobblemon:heal_party", "cobblemon:spawn_pokemon", "shop:open_shop"].sort(),
    );
    expect(capabilitiesOfferedToNpc(npc, "empty").map((p) => p.id)).not.toContain("cobblemon:heal_party");
  });

  it("keeps frozen contract limit literals intact", () => {
    expect(CAPABILITY_POLICIES.length).toBe(ADVERTISED_CAPABILITY_IDS.length);
    expect(DIRECTOR_REVIEW_LIMITS.maxItems).toBe(4);
    expect(DIRECTOR_REVIEW_QUOTAS.perPlayerPerMinute).toBe(6);
    expect(MACRO_TRIGGER_QUOTAS.sameTriggerCooldownMs).toBe(15_000);
    expect(INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute).toBe(20);
  });
});

describe("cast capability schema", () => {
  it("round-trips the optional cast.capabilities allowlist", () => {
    const withList = CastMemberSchema.parse({ ...baseNpc, capabilities: ["shop:open_shop"] });
    expect(withList.capabilities).toEqual(["shop:open_shop"]);
    const legacy = CastMemberSchema.parse(baseNpc);
    expect(legacy.capabilities).toBeUndefined();
  });

  it("rejects empty capability ids", () => {
    expect(CastMemberSchema.safeParse({ ...baseNpc, capabilities: [""] }).success).toBe(false);
  });
});
