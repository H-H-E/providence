import { StoryPackSchema, type StoryPack } from "@providence/story/schema/story-pack";

export interface StarterPackOptions {
  id: string;
  title?: string;
  description?: string;
}

/**
 * Small modular starter pack used by `project init`. It exercises zones, cast,
 * leads, plot nodes/objectives/outcomes, a shop, recipes, and NPC spawn rules
 * so every builder tool has real content to work with.
 */
export function buildStarterPack(opts: StarterPackOptions): StoryPack {
  const id = opts.id;
  const title = opts.title ?? "Lanternwick";
  const description =
    opts.description ??
    "A small harbor town where the lighthouse lamp has gone dark before the evening ferry.";
  const raw = {
    manifest: {
      id,
      version: "1.0.0",
      title,
      description,
      entryNodeId: "harbor",
    },
    bounds: {
      canon: {
        facts: [
          { id: "tide", statement: "The evening ferry only sails when the harbor lamp is lit." },
          { id: "lamp", statement: "The harbor lamp was found dark at dusk with its key missing." },
        ],
        toneRules: [
          "Speak plainly, like a neighbor at the end of a long day.",
          "Mention weather, work and neighbors more than grand plans.",
        ],
      },
      capabilities: {
        allowlist: ["core:*", "shop:*", "econ:*", "cobblemon:*"],
        denylist: ["core:npc_despawn"],
      },
      statePolicy: {
        declared: {
          lamp_state: {
            scope: "world",
            type: "enum",
            values: ["dark", "lit"],
            default: "dark",
            description: "Whether the harbor lamp was lit after a case.",
          },
        },
      },
    },
    zones: [
      {
        id: "harbor",
        name: "Harbor Quay",
        description: "Stone quay with mooring posts and the cold smell of the evening tide.",
        shape: { kind: "box", minX: 0, minY: 60, minZ: 0, maxX: 40, maxY: 80, maxZ: 40 },
        stagingHint: { kind: "near_player" },
      },
      {
        id: "lighthouse",
        name: "The Lighthouse",
        description: "A weathered tower on the point, its stair winding up to the unlit lamp room.",
        shape: { kind: "sphere", x: 120, y: 64, z: -30, radius: 16 },
        stagingHint: { kind: "near_player" },
      },
      {
        id: "market",
        name: "Quay Market",
        description: "Three stalls under patched awnings beside the harbor road.",
        stagingHint: { kind: "near_player" },
      },
    ],
    cast: [
      {
        id: "keeper",
        name: "Edda",
        role: "Lamp Keeper",
        persona: "Practical and tired from hauling oil, but too proud to ask for help first.",
        speechStyle: "Warm, brisk, short sentences.",
        homeZoneId: "harbor",
        movementMode: "anchored",
        conversationMode: "parallel",
        appearance: { skinPreset: "warden", badgeColor: "#D97706" },
        initialKnowledge: [
          "The evening ferry only sails when the harbor lamp is lit.",
          "The lamp key is missing from its hook in the lighthouse.",
        ],
        agenda: "Get the harbor lamp lit before the evening ferry is due.",
        shopId: "harbor_store",
        shopMode: "dialogue_and_shop",
        capabilities: ["shop:open_shop", "cobblemon:heal_party"],
      },
      {
        id: "lamplighter",
        name: "Tobin",
        role: "Lamplighter",
        persona: "Young, observant and quick to worry about what the tide leaves behind.",
        speechStyle: "Soft, careful, a little apologetic.",
        homeZoneId: "lighthouse",
        movementMode: "patrol",
        appearance: { skinPreset: "leader", badgeColor: "#2563EB" },
        initialKnowledge: ["The lamp room door has been locked since the storm."],
        agenda: "Keep the lighthouse stair and lamp room in order.",
        capabilities: ["cobblemon:heal_party"],
      },
    ],
    leads: [
      {
        id: "lamp",
        actorId: "keeper",
        nodeId: "harbor",
        title: "Light the harbor lamp",
        description: "Edda asks you to find out why the harbor lamp is dark before the ferry is due.",
      },
    ],
    plot: {
      nodes: [
        {
          id: "harbor",
          act: 1,
          title: "The unlit lamp",
          summary: "The harbor lamp is dark and the evening ferry will not sail without it.",
          mode: "multi_path",
          objectives: [
            {
              id: "talk_keeper",
              scope: "shared",
              title: "Ask Edda about the lamp",
              description: "Find Edda at the harbor quay and ask why the lamp is dark.",
              zoneId: "harbor",
              actorId: "keeper",
            },
          ],
          outcomes: [
            {
              id: "take_key",
              label: "Take the spare key to the lighthouse",
              stateDeltas: [
                { scope: "world", key: "lamp_state", op: "set", value: "lit" },
              ],
              nextNodeIds: ["lighthouse"],
              summaryTemplate: "Edda hands over the spare key and asks you to climb the lighthouse stair.",
            },
          ],
        },
        {
          id: "lighthouse",
          act: 2,
          title: "The lighthouse stair",
          summary: "The lamp room waits at the top of the winding stair.",
          mode: "multi_path",
          isEnding: true,
          objectives: [
            {
              id: "climb_stair",
              scope: "shared",
              title: "Climb to the lamp room",
              description: "Walk up the lighthouse stair and check the lamp.",
              zoneId: "lighthouse",
            },
          ],
          outcomes: [],
        },
      ],
    },
    map: {
      worldDefaults: { dimension: "minecraft:overworld", enforceZoneBounds: false },
      npcSpawning: {
        enabled: true,
        respawnMissing: true,
        spawnRadiusFromPlayer: 24,
        maxActivePerZone: 4,
        defaultOverhearRadius: 10,
        zoneRules: [
          {
            zoneId: "harbor",
            enabled: true,
            maxNpcs: 2,
            allowedMovementModes: ["anchored", "patrol"],
            activeInActs: [1, 2],
          },
          {
            zoneId: "lighthouse",
            enabled: true,
            maxNpcs: 1,
            allowedMovementModes: ["patrol"],
            activeInActs: [1, 2],
            patrolWaypoints: [
              { x: 120, y: 64, z: -30 },
              { x: 132, y: 64, z: -20 },
            ],
          },
        ],
      },
    },
    shops: {
      currency: { name: "Coins", symbol: "₵", startingBalance: 40 },
      shops: [
        {
          id: "harbor_store",
          title: "Harbor Store",
          subtitle: "Bread, lanterns and a few things Edda keeps behind the counter.",
          kind: "npc",
          npcActorId: "keeper",
          allowSell: true,
          defaultSellRatio: 0.5,
          categories: ["general"],
          items: [
            {
              id: "bread",
              itemId: "minecraft:bread",
              displayName: "Bread",
              category: "general",
              count: 1,
              buyPrice: 3,
              sellPrice: 1,
            },
            {
              id: "lantern",
              itemId: "minecraft:lantern",
              displayName: "Lantern",
              category: "general",
              count: 1,
              buyPrice: 8,
              sellPrice: 2,
            },
          ],
        },
      ],
    },
    recipes: {
      prices: {
        "minecraft:bread": 2,
        "minecraft:lantern": 7,
        "minecraft:stick": 1,
        "minecraft:string": 1,
      },
      recipes: [
        {
          id: "sail_patch",
          type: "shapeless",
          ingredients: ["minecraft:string", "minecraft:string", "minecraft:stick"],
          result: { item: "minecraft:lantern", count: 1 },
        },
      ],
    },
  };
  return StoryPackSchema.parse(raw);
}
