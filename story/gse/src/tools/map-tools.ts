import type { StoryPack } from "../schema/story-pack.js";

export interface CompiledMapConfig {
  schema: 1;
  storyId: string;
  storyVersion: string;
  worldDefaults: { dimension: string; enforceZoneBounds: boolean };
  zones: Array<{
    id: string;
    name: string;
    dimension: string;
    shape?: StoryPack["zones"][number]["shape"];
    stagingHint: StoryPack["zones"][number]["stagingHint"];
    tags: string[];
  }>;
  npcSpawning: NonNullable<StoryPack["map"]>["npcSpawning"];
  cobblemonSpawning: NonNullable<StoryPack["map"]>["cobblemonSpawning"];
}

export function compileMapConfig(pack: StoryPack): CompiledMapConfig {
  const defaultNpc = {
    enabled: true,
    respawnMissing: true,
    spawnRadiusFromPlayer: 24,
    maxActivePerZone: 8,
    defaultOverhearRadius: 10,
    zoneRules: [],
  };
  const defaultCobble = {
    enabled: true,
    zoneRules: [],
  };
  return {
    schema: 1,
    storyId: pack.manifest.id,
    storyVersion: pack.manifest.version,
    worldDefaults: pack.map?.worldDefaults ?? { dimension: "minecraft:overworld", enforceZoneBounds: true },
    zones: pack.zones.map((z) => ({
      id: z.id,
      name: z.name,
      dimension: z.dimension ?? pack.map?.worldDefaults.dimension ?? "minecraft:overworld",
      ...(z.shape ? { shape: z.shape } : {}),
      stagingHint: z.stagingHint,
      tags: z.tags,
    })),
    npcSpawning: pack.map?.npcSpawning ?? defaultNpc,
    cobblemonSpawning: pack.map?.cobblemonSpawning ?? defaultCobble,
  };
}
