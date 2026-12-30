import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { RecipeDef, StoryPack } from "@providence/story/schema/story-pack";
import { parseKubejsRecipeScript } from "@providence/story/tools/kubejs-parse";
import { expandHome, resolveModsDir } from "../config.js";
import type { LoadedProject } from "../project.js";
import {
  normalizeLootTable,
  normalizeRecipeJson,
  readModJarsDir,
  type NormalizedLootTable,
  type NormalizedRecipe,
} from "./modjar.js";

export interface InputSourceCounts {
  pack: number;
  dumps: number;
  modJars: number;
}

export interface LootSourceCounts {
  packops: number;
  modJars: number;
}

export interface BalanceProvenance {
  itemIds: InputSourceCounts;
  recipes: InputSourceCounts;
  lootTables: LootSourceCounts;
  files: {
    itemDumps: number;
    recipeDumps: number;
    jars: number;
  };
}

export interface BalanceKnowledge {
  itemIds: string[];
  recipes: NormalizedRecipe[];
  lootTables: NormalizedLootTable[];
  unknownItems: string[];
  provenance: BalanceProvenance;
}

export interface BalanceInputs {
  pack: StoryPack;
  knowledge: BalanceKnowledge;
  warnings: string[];
  /** Raw parsed packops.yaml (when present); no proposals target it. */
  packops?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseDataFile(filePath: string): unknown {
  const raw = readFileSync(filePath, "utf8");
  const ext = extname(filePath).toLowerCase();
  if (ext === ".yaml" || ext === ".yml") return parseYaml(raw);
  return JSON.parse(raw);
}

function resolveInputPath(root: string, p: string): string {
  const expanded = expandHome(p);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded);
}

function collectFiles(path: string, extensions: string[]): string[] {
  if (!existsSync(path)) return [];
  const st = statSync(path);
  if (st.isFile()) return extensions.includes(extname(path).toLowerCase()) ? [path] : [];
  if (!st.isDirectory()) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && extensions.includes(extname(entry.name).toLowerCase())) out.push(full);
    }
  };
  walk(path);
  return out.sort();
}

// ---------------------------------------------------------------------------
// Pack-authored data
// ---------------------------------------------------------------------------

function pushItem(ref: string | undefined | null, out: Set<string>): void {
  if (!ref) return;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("#")) return;
  out.add(trimmed);
}

export function packRecipeToNormalized(pack: StoryPack, recipe: RecipeDef): NormalizedRecipe {
  const ingredients: string[] = [];
  switch (recipe.type) {
    case "shaped": {
      for (const row of recipe.pattern ?? []) {
        for (const ch of row) {
          if (ch === " ") continue;
          const item = recipe.key?.[ch];
          if (item) ingredients.push(item);
        }
      }
      break;
    }
    case "shapeless":
      ingredients.push(...(recipe.ingredients ?? []));
      break;
    case "smelting":
      if (recipe.ingredient) ingredients.push(recipe.ingredient);
      break;
    case "smithing":
      for (const item of [recipe.template, recipe.base, recipe.addition]) {
        if (item) ingredients.push(item);
      }
      break;
    case "custom":
      ingredients.push(...(recipe.ingredients ?? []));
      break;
  }
  // Some pack recipes also carry generic ingredient fields; keep them for cost resolution.
  if (recipe.ingredient && !ingredients.includes(recipe.ingredient)) ingredients.push(recipe.ingredient);
  for (const item of recipe.ingredients ?? []) {
    if (!ingredients.includes(item)) ingredients.push(item);
  }
  for (const item of Object.values(recipe.key ?? {})) {
    if (!ingredients.includes(item)) ingredients.push(item);
  }
  const count = recipe.result.count ?? 1;
  return {
    id: `${pack.manifest.id}:${recipe.id}`,
    type: recipe.type,
    output: recipe.result.item,
    outputCount: count,
    ingredients,
    result: { item: recipe.result.item, count },
    source: "pack",
  };
}

export function collectPackItemIds(pack: StoryPack): string[] {
  const items = new Set<string>();
  for (const shop of pack.shops?.shops ?? []) {
    for (const item of shop.items) pushItem(item.itemId, items);
  }
  for (const key of Object.keys(pack.recipes?.prices ?? {})) pushItem(key, items);
  for (const recipe of pack.recipes?.recipes ?? []) {
    pushItem(recipe.result.item, items);
    for (const item of recipe.ingredients ?? []) pushItem(item, items);
    for (const item of Object.values(recipe.key ?? {})) pushItem(item, items);
    pushItem(recipe.ingredient, items);
    pushItem(recipe.base, items);
    pushItem(recipe.template, items);
    pushItem(recipe.addition, items);
  }
  for (const node of pack.plot.nodes) {
    for (const action of node.entryActions) {
      pushItem(typeof action.params.itemId === "string" ? action.params.itemId : undefined, items);
      pushItem(typeof action.params.item === "string" ? action.params.item : undefined, items);
    }
    for (const outcome of node.outcomes) {
      for (const action of outcome.actions) {
        pushItem(typeof action.params.itemId === "string" ? action.params.itemId : undefined, items);
        pushItem(typeof action.params.item === "string" ? action.params.item : undefined, items);
      }
    }
  }
  return [...items].sort();
}

// ---------------------------------------------------------------------------
// packops.yaml (rough, flexible parse)
// ---------------------------------------------------------------------------

function looksLikeTableObject(obj: Record<string, unknown>): boolean {
  return (
    Array.isArray(obj.pools) ||
    obj.entries !== undefined ||
    isRecord(obj.entries) ||
    isRecord(obj.set_table) ||
    isRecord(obj.setTable)
  );
}

function extractPackopsLootTables(doc: unknown): NormalizedLootTable[] {
  const tables = new Map<string, NormalizedLootTable>();
  const addTable = (raw: unknown, fallbackId: string): void => {
    const obj = isRecord(raw) ? raw : {};
    const id =
      (typeof obj.id === "string" && obj.id.trim()) ||
      (typeof obj.tableId === "string" && obj.tableId.trim()) ||
      (typeof obj.target === "string" && obj.target.trim()) ||
      (typeof obj.table === "string" && obj.table.trim()) ||
      (typeof obj.name === "string" && obj.name.trim()) ||
      fallbackId;
    if (!id || id === "set_table" || id === "loot") return;
    let normalized: NormalizedLootTable;
    if (Array.isArray(obj.pools) || obj.entries !== undefined) {
      normalized = normalizeLootTable(obj, id, "packops");
    } else if (isRecord(obj.entries)) {
      normalized = normalizeLootTable({ entries: obj.entries, rolls: obj.rolls }, id, "packops");
    } else if (isRecord(obj.table) && looksLikeTableObject(obj.table)) {
      normalized = normalizeLootTable(obj.table, id, "packops");
    } else {
      return;
    }
    if (!tables.has(normalized.id)) tables.set(normalized.id, normalized);
  };

  const WRAPPER_KEYS = new Set(["loot", "lootTables", "loot_tables", "tables", "ops", "operations", "set_table", "setTable", "packops"]);
  const walk = (value: unknown, keyHint: string | undefined, inContext: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, keyHint, inContext);
      return;
    }
    if (!isRecord(value)) return;
    const opName =
      (typeof value.op === "string" && value.op) ||
      (typeof value.operation === "string" && value.operation) ||
      (typeof value.action === "string" && value.action) ||
      (typeof value.kind === "string" && value.kind) ||
      "";
    const explicitSetTable = opName === "set_table" || opName === "setTable";
    const context = inContext || explicitSetTable || (keyHint !== undefined && WRAPPER_KEYS.has(keyHint));
    if ((context || explicitSetTable) && looksLikeTableObject(value)) {
      // Map form (`set_table: { tableId: { pools: [...] } }`) has no direct table shape.
      const hasPools = Array.isArray(value.pools) || value.entries !== undefined;
      if (hasPools) {
        addTable(value, keyHint && !WRAPPER_KEYS.has(keyHint) ? keyHint : "loot");
        return;
      }
    }
    if (isRecord(value.set_table)) walk(value.set_table, "set_table", true);
    if (isRecord(value.setTable)) walk(value.setTable, "setTable", true);
    for (const [key, child] of Object.entries(value)) {
      if (key === "set_table" || key === "setTable") {
        walk(child, key, true);
        continue;
      }
      if (Array.isArray(child)) {
        walk(child, key, context || WRAPPER_KEYS.has(key));
        continue;
      }
      if (isRecord(child)) {
        walk(child, key, context || WRAPPER_KEYS.has(key));
      }
    }
  };

  walk(doc, undefined, false);
  return [...tables.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Operator export dumps
// ---------------------------------------------------------------------------

function extractItemIdsFromDump(doc: unknown): { ids: string[]; warning?: string } {
  const ids = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) ids.add(value.trim());
    else if (isRecord(value)) {
      const id = value.id ?? value.itemId ?? value.item ?? value.name;
      if (typeof id === "string" && id.trim()) ids.add(id.trim());
    }
  };
  if (Array.isArray(doc)) {
    for (const entry of doc) add(entry);
    return { ids: [...ids].sort() };
  }
  if (isRecord(doc)) {
    const list = doc.items ?? doc.itemIds ?? doc.registry ?? doc.results;
    if (Array.isArray(list)) {
      for (const entry of list) add(entry);
      return { ids: [...ids].sort() };
    }
    if (isRecord(list)) {
      for (const key of Object.keys(list)) add(key);
      return { ids: [...ids].sort() };
    }
    if (doc.items === undefined && typeof doc.id === "string") {
      add(doc);
      return { ids: [...ids].sort() };
    }
  }
  return { ids: [], warning: "Unrecognized item dump shape (expected {items:[{id}]}, array of ids, or id map)" };
}

function kubejsToNormalized(
  parsed: ReturnType<typeof parseKubejsRecipeScript>,
  file: string,
): { recipes: NormalizedRecipe[]; warnings: string[] } {
  const recipes: NormalizedRecipe[] = [];
  const warnings = parsed.warnings.map((w) =>
    `${file}${w.line ? `:${w.line}` : ""}: ${w.message}`,
  );
  parsed.recipes.forEach((recipe, index) => {
    if (!recipe.result) return; // custom recipe without a result cannot feed cost resolution
    const ingredients: string[] = [];
    if (recipe.kind === "shaped") {
      for (const row of recipe.pattern ?? []) {
        for (const ch of row) {
          if (ch === " ") continue;
          const item = recipe.key?.[ch];
          if (item) ingredients.push(item);
        }
      }
    } else if (recipe.kind === "shapeless") {
      ingredients.push(...(recipe.ingredients ?? []));
    } else if (recipe.kind === "smelting") {
      if (recipe.ingredient) ingredients.push(recipe.ingredient);
    } else if (recipe.kind === "smithing") {
      for (const item of [recipe.template, recipe.base, recipe.addition]) {
        if (item) ingredients.push(item);
      }
    }
    const result = { item: recipe.result.item, count: recipe.result.count ?? 1 };
    recipes.push({
      id:
        recipe.recipeId ??
        `kubejs:${basename(file, extname(file))}:${recipe.line ?? index}`,
      type: recipe.kind,
      output: result.item,
      outputCount: result.count,
      ingredients,
      result,
      source: file,
    });
  });
  return { recipes, warnings };
}

function extractRecipesFromDoc(
  doc: unknown,
  fallbackBase: string,
  source: string,
): { recipes: NormalizedRecipe[]; warnings: string[] } {
  const recipes: NormalizedRecipe[] = [];
  const warnings: string[] = [];
  const add = (raw: unknown, fallbackId: string): void => {
    const normalized = normalizeRecipeJson(raw, fallbackId, source);
    if (normalized) recipes.push(normalized);
    else if (raw !== null && raw !== undefined) {
      warnings.push(`Skipped unrecognized recipe entry '${fallbackId}' in '${source}'`);
    }
  };
  if (Array.isArray(doc)) {
    doc.forEach((entry, index) => {
      const id = isRecord(entry) && typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `${fallbackBase}:${index}`;
      add(entry, id);
    });
    return { recipes, warnings };
  }
  if (isRecord(doc)) {
    if (Array.isArray(doc.recipes)) {
      doc.recipes.forEach((entry, index) => {
        const id =
          isRecord(entry) && typeof entry.id === "string" && entry.id.trim()
            ? entry.id.trim()
            : `${fallbackBase}:${index}`;
        add(entry, id);
      });
      return { recipes, warnings };
    }
    if (doc.result !== undefined || doc.output !== undefined) {
      const id = typeof doc.id === "string" && doc.id.trim() ? doc.id.trim() : fallbackBase;
      add(doc, id);
      return { recipes, warnings };
    }
    // Map form: id -> recipe body.
    for (const [key, value] of Object.entries(doc)) {
      if (!isRecord(value)) continue;
      if (value.result === undefined && value.output === undefined) continue;
      const id = typeof value.id === "string" && value.id.trim() ? value.id.trim() : key;
      add(value, id);
    }
  }
  return { recipes, warnings };
}

function loadItemDumps(
  project: LoadedProject,
  warnings: string[],
): { ids: string[]; filesLoaded: number } {
  const ids = new Set<string>();
  let filesLoaded = 0;
  for (const rawPath of project.config.balance.itemDumps) {
    const file = resolveInputPath(project.root, rawPath);
    if (!existsSync(file) || !statSync(file).isFile()) {
      warnings.push(`Item dump not found: ${rawPath}`);
      continue;
    }
    try {
      const doc = parseDataFile(file);
      const { ids: found, warning } = extractItemIdsFromDump(doc);
      if (warning) warnings.push(`${file}: ${warning}`);
      for (const id of found) ids.add(id);
      filesLoaded++;
    } catch (err) {
      warnings.push(`Could not read item dump '${rawPath}': ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ids: [...ids].sort(), filesLoaded };
}

function loadRecipeDumps(
  project: LoadedProject,
  warnings: string[],
): { recipes: NormalizedRecipe[]; filesLoaded: number } {
  const recipes: NormalizedRecipe[] = [];
  let filesLoaded = 0;
  for (const rawPath of project.config.balance.recipeDumps) {
    const target = resolveInputPath(project.root, rawPath);
    if (!existsSync(target)) {
      warnings.push(`Recipe dump not found: ${rawPath}`);
      continue;
    }
    const files = collectFiles(target, [".json", ".yaml", ".yml", ".js"]);
    if (files.length === 0) {
      warnings.push(`Recipe dump path has no supported files (.json/.yaml/.yml/.js): ${rawPath}`);
      continue;
    }
    for (const file of files) {
      try {
        const ext = extname(file).toLowerCase();
        if (ext === ".js") {
          const source = readFileSync(file, "utf8");
          const parsed = parseKubejsRecipeScript(source, file);
          const normalized = kubejsToNormalized(parsed, file);
          recipes.push(...normalized.recipes);
          warnings.push(...normalized.warnings);
        } else {
          const doc = parseDataFile(file);
          const base = `dump:${basename(file, extname(file))}`;
          const extracted = extractRecipesFromDoc(doc, base, file);
          recipes.push(...extracted.recipes);
          warnings.push(...extracted.warnings);
        }
        filesLoaded++;
      } catch (err) {
        warnings.push(`Could not read recipe dump '${file}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { recipes, filesLoaded };
}

function readPackops(project: LoadedProject, warnings: string[]): unknown | undefined {
  for (const name of ["packops.yaml", "packops.yml", "packops.json"]) {
    const file = join(project.root, name);
    if (!existsSync(file)) continue;
    try {
      return parseDataFile(file);
    } catch (err) {
      warnings.push(`Could not read ${name}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public loader
// ---------------------------------------------------------------------------

export function loadBalanceInputs(project: LoadedProject): BalanceInputs {
  const warnings: string[] = [];
  const pack = project.pack;

  const packItemIds = collectPackItemIds(pack);
  const packRecipes = (pack.recipes?.recipes ?? []).map((recipe) => packRecipeToNormalized(pack, recipe));
  const anchors = pack.recipes?.prices ?? {};

  const { ids: dumpItemIds, filesLoaded: dumpItemFiles } = loadItemDumps(project, warnings);
  const { recipes: dumpRecipesRaw, filesLoaded: recipeDumpFiles } = loadRecipeDumps(project, warnings);

  let jarResult: ReturnType<typeof readModJarsDir> = {
    recipes: [],
    lootTables: [],
    warnings: [],
    jarsRead: 0,
    jarFiles: [],
  };
  if (project.config.balance.parseModJars) {
    const modsDir = resolveModsDir(project.config);
    jarResult = readModJarsDir(modsDir);
    warnings.push(...jarResult.warnings);
  }

  const packops = readPackops(project, warnings);
  const packopsLootTables = packops === undefined ? [] : extractPackopsLootTables(packops);

  // Merge recipes: pack first, then dumps, then mod jars; dedupe by id deterministically.
  const recipeMap = new Map<string, NormalizedRecipe>();
  const addRecipe = (recipe: NormalizedRecipe): void => {
    if (!recipeMap.has(recipe.id)) recipeMap.set(recipe.id, recipe);
  };
  for (const recipe of packRecipes) addRecipe(recipe);
  for (const recipe of dumpRecipesRaw) addRecipe(recipe);
  for (const recipe of jarResult.recipes) addRecipe(recipe);
  const recipes = [...recipeMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  const lootMap = new Map<string, NormalizedLootTable>();
  for (const table of packopsLootTables) if (!lootMap.has(table.id)) lootMap.set(table.id, table);
  for (const table of jarResult.lootTables) if (!lootMap.has(table.id)) lootMap.set(table.id, table);
  const lootTables = [...lootMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  const jarItemIds = new Set<string>();
  for (const recipe of jarResult.recipes) {
    pushItem(recipe.output, jarItemIds);
    for (const ingredient of recipe.ingredients) pushItem(ingredient, jarItemIds);
  }
  const dumpItemSet = new Set(dumpItemIds);
  for (const recipe of dumpRecipesRaw) {
    // Dump recipes are evidence of item existence as well.
    if (recipe.output) dumpItemSet.add(recipe.output);
  }

  const itemSet = new Set<string>([...packItemIds, ...dumpItemSet, ...jarItemIds]);
  const itemIds = [...itemSet].sort();

  const recipesProducing = new Set<string>();
  for (const recipe of recipes) if (recipe.result?.item) recipesProducing.add(recipe.result.item);
  const anchorKeys = new Set(Object.keys(anchors));
  const unknownSet = new Set<string>();
  for (const item of packItemIds) {
    if (anchorKeys.has(item)) continue;
    if (recipesProducing.has(item)) continue;
    if (dumpItemSet.has(item)) continue;
    if (jarItemIds.has(item)) continue;
    unknownSet.add(item);
  }
  const unknownItems = [...unknownSet].sort();

  return {
    pack,
    knowledge: {
      itemIds,
      recipes,
      lootTables,
      unknownItems,
      provenance: {
        itemIds: {
          pack: packItemIds.length,
          dumps: dumpItemIds.length,
          modJars: jarItemIds.size,
        },
        recipes: {
          pack: packRecipes.length,
          dumps: dumpRecipesRaw.length,
          modJars: jarResult.recipes.length,
        },
        lootTables: {
          packops: packopsLootTables.length,
          modJars: jarResult.lootTables.length,
        },
        files: {
          itemDumps: dumpItemFiles,
          recipeDumps: recipeDumpFiles,
          jars: jarResult.jarsRead,
        },
      },
    },
    warnings,
    ...(packops !== undefined ? { packops } : {}),
  };
}
