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

export interface CompiledShopsConfig {
  schema: 1;
  storyId: string;
  currency: { name: string; symbol: string; startingBalance: number };
  shops: Array<{
    id: string;
    title: string;
    subtitle: string;
    kind: "server" | "npc";
    allowSell: boolean;
    defaultSellRatio: number;
    npcActorId?: string;
    categories: string[];
    items: Array<{
      id: string;
      itemId: string;
      displayName?: string;
      description?: string;
      category: string;
      count: number;
      buyPrice: number;
      sellPrice: number;
      maxStockPerPlayer?: number;
      unlocked: boolean;
    }>;
  }>;
}

export function compileShopsConfig(
  pack: StoryPack,
  isUnlocked?: (item: NonNullable<StoryPack["shops"]>["shops"][number]["items"][number]) => boolean,
): CompiledShopsConfig {
  const cfg = pack.shops;
  if (!cfg) {
    return {
      schema: 1,
      storyId: pack.manifest.id,
      currency: { name: "Coins", symbol: "₽", startingBalance: 500 },
      shops: [],
    };
  }
  return {
    schema: 1,
    storyId: pack.manifest.id,
    currency: cfg.currency,
    shops: cfg.shops.map((shop) => ({
      id: shop.id,
      title: shop.title,
      subtitle: shop.subtitle ?? "",
      kind: shop.kind,
      allowSell: shop.allowSell,
      defaultSellRatio: shop.defaultSellRatio,
      ...(shop.npcActorId ? { npcActorId: shop.npcActorId } : {}),
      categories: shop.categories,
      items: shop.items.map((item) => ({
        id: item.id,
        itemId: item.itemId,
        ...(item.displayName ? { displayName: item.displayName } : {}),
        ...(item.description ? { description: item.description } : {}),
        category: item.category,
        count: item.count,
        buyPrice: item.buyPrice,
        sellPrice: item.sellPrice ?? Math.floor(item.buyPrice * shop.defaultSellRatio),
        ...(item.maxStockPerPlayer !== undefined ? { maxStockPerPlayer: item.maxStockPerPlayer } : {}),
        unlocked: isUnlocked ? isUnlocked(item) : !item.unlockCondition,
      })),
    })),
  };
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
