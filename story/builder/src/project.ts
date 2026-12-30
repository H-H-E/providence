import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadStoryPack, type StoryPack } from "@providence/story/schema/story-pack";
import { validateStoryPack, type ValidationReport } from "@providence/story/validator/validate-pack";
import {
  CONFIG_FILE,
  loadBuilderConfig,
  serializeBuilderConfig,
  type BuilderConfig,
} from "./config.js";
import { toYaml } from "./yaml.js";
import { emptyPackwizScaffold } from "./packwiz/scaffold.js";
import type { FileMutation } from "./changeset.js";

export const PACK_FILES = {
  manifest: "manifest.yaml",
  bounds: "bounds.yaml",
  zones: "zones.yaml",
  cast: "cast.yaml",
  leads: "leads.yaml",
  plot: "plot.yaml",
  map: "map.yaml",
  shops: "shops.yaml",
  recipes: "recipes.yaml",
  extensions: "extensions.yaml",
} as const;

export type PackFileKey = keyof typeof PACK_FILES;

export interface LoadedProject {
  root: string;
  config: BuilderConfig;
  pack: StoryPack;
  validation: ValidationReport;
  files: string[];
}

export function isBuilderProject(dir: string): boolean {
  return existsSync(join(dir, CONFIG_FILE)) && statSync(dir).isDirectory();
}

export function loadProject(projectDir: string): LoadedProject {
  const root = resolve(projectDir);
  if (!existsSync(root)) throw new Error(`Project directory does not exist: ${root}`);
  if (!statSync(root).isDirectory()) throw new Error(`Project path is not a directory: ${root}`);
  if (!existsSync(join(root, CONFIG_FILE))) {
    throw new Error(`Not a builder project (missing ${CONFIG_FILE}): ${root}`);
  }
  const config = loadBuilderConfig(root);
  const pack = loadStoryPack(root);
  const validation = validateStoryPack(pack);
  const files = readdirSync(root)
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml") || name.endsWith(".json"))
    .sort();
  return { root, config, pack, validation, files };
}

/** Serializes a parsed StoryPack into the modular YAML files that represent it. */
export function packFileContents(pack: StoryPack): Record<string, string> {
  const files: Record<string, string> = {
    [PACK_FILES.manifest]: toYaml(pack.manifest),
    [PACK_FILES.bounds]: toYaml(pack.bounds),
    [PACK_FILES.zones]: toYaml(pack.zones),
    [PACK_FILES.cast]: toYaml(pack.cast),
    [PACK_FILES.leads]: toYaml(pack.leads),
    [PACK_FILES.plot]: toYaml(pack.plot),
  };
  if (pack.map !== undefined) files[PACK_FILES.map] = toYaml(pack.map);
  if (pack.shops !== undefined) files[PACK_FILES.shops] = toYaml(pack.shops);
  if (pack.recipes !== undefined) files[PACK_FILES.recipes] = toYaml(pack.recipes);
  if (pack.extensions !== undefined) files[PACK_FILES.extensions] = toYaml(pack.extensions);
  return files;
}

/** File mutations that create a complete project from a parsed pack. */
export function projectMutations(
  pack: StoryPack,
  config: BuilderConfig,
): FileMutation[] {
  const mutations: FileMutation[] = [];
  mutations.push({ path: CONFIG_FILE, content: serializeBuilderConfig(config) });
  for (const [path, content] of Object.entries(packFileContents(pack))) {
    mutations.push({ path, content });
  }
  for (const [path, content] of Object.entries(
    emptyPackwizScaffold({ name: pack.manifest.title, version: pack.manifest.version }),
  )) {
    mutations.push({ path, content });
  }
  mutations.push({ path: "kubejs/server_scripts/.gitkeep", content: "" });
  return mutations;
}

export function importPackFromFile(filePath: string): StoryPack {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) throw new Error(`Pack file does not exist: ${resolved}`);
  return loadStoryPack(resolved);
}

export function validatePack(pack: StoryPack): ValidationReport {
  return validateStoryPack(pack);
}
