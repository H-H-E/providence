import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

export interface ExportResult {
  files: string[];
  datapackDir: string;
  customPoolCount: number;
}

/**
 * Generates a valid Minecraft 1.21.1 (pack_format 48) Cobblemon spawn datapack
 * plus compiled providence-map.json and providence-shops.json configs.
 */
export function exportCobblemonDatapack(pack: StoryPack, outDir: string): ExportResult {
  const files: string[] = [];
  mkdirSync(outDir, { recursive: true });

  const mcmetaPath = join(outDir, "pack.mcmeta");
  writeFileSync(
    mcmetaPath,
    JSON.stringify(
      {
        pack: {
          pack_format: 48,
          description: `Providence GSE map & spawn rules for ${pack.manifest.title} (${pack.manifest.id})`,
        },
      },
      null,
      2,
    ),
  );
  files.push(mcmetaPath);

  const poolDir = join(outDir, "data", pack.manifest.id, "spawn_pool_world");
  let customPoolCount = 0;
  for (const rule of pack.map?.cobblemonSpawning.zoneRules ?? []) {
    for (const entry of rule.customPoolEntries ?? []) {
      mkdirSync(poolDir, { recursive: true });
      const filePath = join(poolDir, `${entry.id}.json`);
      const condition: Record<string, unknown> = {};
      if (entry.biomes && entry.biomes.length > 0) condition.biomes = entry.biomes;
      if (entry.canSeeSky !== undefined) condition.canSeeSky = entry.canSeeSky;
      if (entry.timeRange) condition.timeRange = entry.timeRange;
      const payload = {
        enabled: rule.allowWildSpawns,
        neededInstalledMods: [],
        neededUninstalledMods: [],
        spawns: [
          {
            id: `${pack.manifest.id}_${entry.id}`,
            pokemon: entry.pokemon,
            presets: ["natural"],
            type: "pokemon",
            context: "grounded",
            bucket: entry.bucket,
            level: entry.levelRange,
            weight: entry.weight,
            condition,
          },
        ],
      };
      writeFileSync(filePath, JSON.stringify(payload, null, 2));
      files.push(filePath);
      customPoolCount++;
    }
  }

  const mapPath = join(outDir, "providence-map.json");
  writeFileSync(mapPath, JSON.stringify(compileMapConfig(pack), null, 2));
  files.push(mapPath);

  const shopsPath = join(outDir, "providence-shops.json");
  writeFileSync(shopsPath, JSON.stringify(compileShopsConfig(pack), null, 2));
  files.push(shopsPath);

  return { files, datapackDir: outDir, customPoolCount };
}

export interface ApplyMapResult {
  dryRun: boolean;
  plannedFiles: string[];
  writtenFiles: string[];
  datapackDir: string;
  customPoolCount: number;
}

/**
 * Applies a Story Pack's map settings, Cobblemon spawn datapack, and shop catalog
 * directly into a Minecraft world folder (datapacks/ + serverconfig/).
 */
export function applyMapToWorld(
  pack: StoryPack,
  worldDir: string,
  options: { dryRun?: boolean } = {},
): ApplyMapResult {
  const dryRun = Boolean(options.dryRun);
  const datapackDir = join(worldDir, "datapacks", `providence_${pack.manifest.id}`);
  const serverConfigDir = join(worldDir, "serverconfig");
  const mapOut = join(serverConfigDir, "providence-map.json");
  const shopsOut = join(serverConfigDir, "providence-shops.json");
  const mcmetaOut = join(datapackDir, "pack.mcmeta");

  const planned: string[] = [mcmetaOut, mapOut, shopsOut];
  let customPoolCount = 0;
  for (const rule of pack.map?.cobblemonSpawning.zoneRules ?? []) {
    for (const entry of rule.customPoolEntries ?? []) {
      planned.push(join(datapackDir, "data", pack.manifest.id, "spawn_pool_world", `${entry.id}.json`));
      customPoolCount++;
    }
  }

  if (dryRun) {
    return { dryRun: true, plannedFiles: planned, writtenFiles: [], datapackDir, customPoolCount };
  }

  const exported = exportCobblemonDatapack(pack, datapackDir);
  mkdirSync(serverConfigDir, { recursive: true });
  writeFileSync(mapOut, JSON.stringify(compileMapConfig(pack), null, 2));
  writeFileSync(shopsOut, JSON.stringify(compileShopsConfig(pack), null, 2));

  return {
    dryRun: false,
    plannedFiles: planned,
    writtenFiles: [...exported.files, mapOut, shopsOut],
    datapackDir,
    customPoolCount: exported.customPoolCount,
  };
}

export interface WorldMapInspection {
  worldDir: string;
  hasMapConfig: boolean;
  storyId?: string;
  zoneCount: number;
  npcRuleCount: number;
  cobblemonRuleCount: number;
  hasShopsConfig: boolean;
  shopCount: number;
  installedDatapacks: string[];
}

export function inspectWorldMap(worldDir: string): WorldMapInspection {
  const mapPath = join(worldDir, "serverconfig", "providence-map.json");
  const shopsPath = join(worldDir, "serverconfig", "providence-shops.json");
  const dpRoot = join(worldDir, "datapacks");

  let storyId: string | undefined;
  let zoneCount = 0;
  let npcRuleCount = 0;
  let cobblemonRuleCount = 0;
  const hasMapConfig = existsSync(mapPath);
  if (hasMapConfig) {
    const parsed = JSON.parse(readFileSync(mapPath, "utf8")) as CompiledMapConfig;
    storyId = parsed.storyId;
    zoneCount = parsed.zones?.length ?? 0;
    npcRuleCount = parsed.npcSpawning?.zoneRules?.length ?? 0;
    cobblemonRuleCount = parsed.cobblemonSpawning?.zoneRules?.length ?? 0;
  }

  let shopCount = 0;
  const hasShopsConfig = existsSync(shopsPath);
  if (hasShopsConfig) {
    const parsed = JSON.parse(readFileSync(shopsPath, "utf8")) as CompiledShopsConfig;
    shopCount = parsed.shops?.length ?? 0;
  }

  const installedDatapacks = existsSync(dpRoot)
    ? readdirSync(dpRoot).filter((d) => d.startsWith("providence_")).sort()
    : [];

  return {
    worldDir,
    hasMapConfig,
    storyId,
    zoneCount,
    npcRuleCount,
    cobblemonRuleCount,
    hasShopsConfig,
    shopCount,
    installedDatapacks,
  };
}
