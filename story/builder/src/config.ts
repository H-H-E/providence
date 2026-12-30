import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { toYaml } from "./yaml.js";

export const CONFIG_FILE = "builder.yaml";

export const DevConfigSchema = z.object({
  /** PrismLauncher instance name used for dev tests and read-only world data. */
  instance: z.string().min(1).default("gse-test"),
  /** Override for the PrismLauncher instances directory (useful in tests). */
  instancesDir: z.string().min(1).optional(),
  /** Override for the dev instance's mods directory. */
  modsDir: z.string().min(1).optional(),
  /** Override for the dev instance's saves directory. */
  savesDir: z.string().min(1).optional(),
  /** Dev world folder under saves/ (auto-detected when exactly one world exists). */
  world: z.string().min(1).optional(),
  /** Auto-op the locally signed-in PrismLauncher account in the dev world only. */
  autoOp: z.boolean().default(true),
});

export const BalanceConfigSchema = z.object({
  /** Operator export dumps (e.g. AMI item dump JSON). */
  itemDumps: z.array(z.string().min(1)).default([]),
  /** Operator recipe/KubeJS export dumps. */
  recipeDumps: z.array(z.string().min(1)).default([]),
  /** Read recipe/loot data from the dev instance mod jars. */
  parseModJars: z.boolean().default(true),
});

export const OutputsConfigSchema = z.object({
  dir: z.string().min(1).default("generated"),
});

export const BuilderConfigSchema = z.object({
  schema: z.literal(1).default(1),
  dev: DevConfigSchema.default({}),
  balance: BalanceConfigSchema.default({}),
  outputs: OutputsConfigSchema.default({}),
});
export type BuilderConfig = z.infer<typeof BuilderConfigSchema>;

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

export function defaultInstancesDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "PrismLauncher", "instances");
  }
  if (platform === "win32") {
    const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(appData, "PrismLauncher", "instances");
  }
  return join(homedir(), ".local", "share", "PrismLauncher", "instances");
}

export function loadBuilderConfig(projectDir: string): BuilderConfig {
  const file = join(projectDir, CONFIG_FILE);
  if (!existsSync(file)) return BuilderConfigSchema.parse({});
  const raw = parseYaml(readFileSync(file, "utf8")) ?? {};
  return BuilderConfigSchema.parse(raw);
}

export function serializeBuilderConfig(config: BuilderConfig): string {
  return toYaml(BuilderConfigSchema.parse(config));
}

export function resolveInstanceDir(
  config: BuilderConfig,
  platform: NodeJS.Platform = process.platform,
): string {
  const base = expandHome(config.dev.instancesDir ?? defaultInstancesDir(platform));
  return resolve(base, config.dev.instance);
}

export function resolveMinecraftDir(
  config: BuilderConfig,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(resolveInstanceDir(config, platform), "minecraft");
}

export function resolveModsDir(
  config: BuilderConfig,
  platform: NodeJS.Platform = process.platform,
): string {
  return config.dev.modsDir
    ? resolve(expandHome(config.dev.modsDir))
    : join(resolveMinecraftDir(config, platform), "mods");
}

export function resolveSavesDir(
  config: BuilderConfig,
  platform: NodeJS.Platform = process.platform,
): string {
  return config.dev.savesDir
    ? resolve(expandHome(config.dev.savesDir))
    : join(resolveMinecraftDir(config, platform), "saves");
}
