import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RecipeDef, StoryPack } from "../schema/story-pack.js";

export type RecipesTarget = "datapack" | "kubejs";

/** Minecraft 1.21.1 data pack format number. */
export const DATAPACK_FORMAT_1_21_1 = 48;

export interface RecipeCompileResult {
  target: RecipesTarget;
  files: string[];
  recipeCount: number;
  /** Recipes that were intentionally omitted for this target. */
  skipped: Array<{ id: string; reason: string }>;
  warnings: string[];
}

/** Pack manifest ids allow `-`, but a data pack namespace may only use [a-z0-9_]. */
export function sanitizeRecipeNamespace(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9_]/g, "_");
}

function recipeCount(recipe: RecipeDef): number {
  return recipe.result.count ?? 1;
}

/**
 * Builds a 1.21.1 datapack recipe JSON object. Returns null for recipe types
 * that cannot be represented as a datapack recipe (custom is KubeJS-only).
 */
export function datapackRecipeJson(recipe: RecipeDef): Record<string, unknown> | null {
  const result = { id: recipe.result.item, count: recipeCount(recipe) };
  switch (recipe.type) {
    case "shaped":
      return {
        type: "minecraft:crafting_shaped",
        pattern: recipe.pattern ?? [],
        key: Object.fromEntries(Object.entries(recipe.key ?? {}).map(([ch, item]) => [ch, { item }])),
        result,
      };
    case "shapeless":
      return {
        type: "minecraft:crafting_shapeless",
        ingredients: (recipe.ingredients ?? []).map((item) => ({ item })),
        result,
      };
    case "smelting":
      return {
        type: "minecraft:smelting",
        ingredient: { item: recipe.ingredient ?? "" },
        result,
        experience: recipe.experience ?? 0,
        cookingtime: recipe.time ?? 200,
      };
    case "smithing": {
      const json: Record<string, unknown> = {
        type: "minecraft:smithing_transform",
        ...(recipe.template ? { template: { item: recipe.template } } : {}),
        base: { item: recipe.base ?? "" },
        addition: { item: recipe.addition ?? "" },
        result,
      };
      return json;
    }
    case "custom":
      return null;
    default:
      return null;
  }
}

/** Writes a 1.21.1 data pack containing `data/<ns>/recipe/<id>.json` plus pack.mcmeta. */
export function compileRecipesDatapack(pack: StoryPack, outDir: string): RecipeCompileResult {
  const namespace = sanitizeRecipeNamespace(pack.manifest.id);
  const recipeDir = join(outDir, "data", namespace, "recipe");
  mkdirSync(recipeDir, { recursive: true });

  const files: string[] = [];
  const skipped: RecipeCompileResult["skipped"] = [];
  const warnings: string[] = [];
  const recipes = pack.recipes?.recipes ?? [];

  for (const recipe of recipes) {
    const json = datapackRecipeJson(recipe);
    if (!json) {
      const reason =
        recipe.type === "custom"
          ? "custom recipes are KubeJS-only and are skipped for datapack"
          : `recipe type '${String(recipe.type)}' is not supported for datapack`;
      skipped.push({ id: recipe.id, reason });
      warnings.push(`Recipe '${recipe.id}': ${reason}.`);
      continue;
    }
    const file = join(recipeDir, `${recipe.id}.json`);
    writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
    files.push(file);
  }

  const mcmetaPath = join(outDir, "pack.mcmeta");
  const mcmeta = {
    pack: {
      pack_format: DATAPACK_FORMAT_1_21_1,
      description: `${pack.manifest.title} (${pack.manifest.id}) recipes`,
    },
  };
  writeFileSync(mcmetaPath, JSON.stringify(mcmeta, null, 2) + "\n");
  files.push(mcmetaPath);

  return {
    target: "datapack",
    files,
    recipeCount: recipes.length - skipped.length,
    skipped,
    warnings,
  };
}

function singleQuote(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r?\n/g, " ")}'`;
}

function kubejsResult(recipe: RecipeDef): string {
  const count = recipeCount(recipe);
  if (count > 1) return `Item.of(${singleQuote(recipe.result.item)}, ${count})`;
  return singleQuote(recipe.result.item);
}

/**
 * Compiles pack recipes into a KubeJS 1.21.1 server script.
 * Verified against KubeJS 1.21.1 docs:
 * - shaped: event.shaped(result, [rows], {A: 'item'}).id(...)
 * - shapeless: event.shapeless(result, ['item', ...]).id(...)
 * - smelting: event.smelting(result, 'input').xp(n).cookingTime(ticks).id(...)
 * - smithing: event.smithing(result, template, base, addition).id(...)
 * - custom: event.custom({ ...json }).id(...)
 * Note: KubeJS 1.21.1's `.stage()` throws ("Recipe stages aren't supported in
 * this version"), so recipe stages are emitted as comments and reported.
 */
export function renderKubejsRecipeScript(pack: StoryPack): {
  script: string;
  recipeCount: number;
  skipped: Array<{ id: string; reason: string }>;
  warnings: string[];
} {
  const namespace = sanitizeRecipeNamespace(pack.manifest.id);
  const lines: string[] = [
    `// Generated by Providence Story (pack: ${pack.manifest.id} v${pack.manifest.version})`,
    "// KubeJS 1.21.1 recipe script. Place in kubejs/server_scripts/ and run /reload.",
    "ServerEvents.recipes(event => {",
  ];
  const skipped: Array<{ id: string; reason: string }> = [];
  const warnings: string[] = [];
  let emitted = 0;
  const recipes = pack.recipes?.recipes ?? [];

  for (const recipe of recipes) {
    const linesForRecipe: string[] = [`  // ${recipe.id} (${recipe.type})`];
    const recipeId = `${namespace}:${recipe.id}`;
    let call: string[] | null = null;

    switch (recipe.type) {
      case "shaped": {
        const pattern = recipe.pattern ?? [];
        const key = Object.entries(recipe.key ?? {});
        call = [
          `  event.shaped(${kubejsResult(recipe)}, [`,
          ...pattern.map((row, i) => `    ${singleQuote(row)}${i === pattern.length - 1 ? "" : ","}`),
          "  ], {",
          ...key.map(([ch, item], i) => `    ${/^[A-Za-z_$][\w$]*$/.test(ch) ? ch : singleQuote(ch)}: ${singleQuote(item)}${i === key.length - 1 ? "" : ","}`),
          `  }).id(${singleQuote(recipeId)})`,
        ];
        break;
      }
      case "shapeless": {
        const ingredients = recipe.ingredients ?? [];
        call = [
          `  event.shapeless(${kubejsResult(recipe)}, [`,
          ...ingredients.map((item, i) => `    ${singleQuote(item)}${i === ingredients.length - 1 ? "" : ","}`),
          `  ]).id(${singleQuote(recipeId)})`,
        ];
        break;
      }
      case "smelting": {
        const chain = [
          `  event.smelting(${kubejsResult(recipe)}, ${singleQuote(recipe.ingredient ?? "")})`,
          ...(recipe.experience !== undefined ? [`.xp(${recipe.experience})`] : []),
          ...(recipe.time !== undefined ? [`.cookingTime(${recipe.time})`] : []),
          `.id(${singleQuote(recipeId)})`,
        ];
        call = [chain.join("")];
        break;
      }
      case "smithing": {
        if (!recipe.template) {
          const reason = "smithing recipe needs a template for KubeJS 1.21.1 event.smithing";
          skipped.push({ id: recipe.id, reason });
          warnings.push(`Recipe '${recipe.id}': ${reason}; skipped.`);
          break;
        }
        call = [
          `  event.smithing(${kubejsResult(recipe)}, ${singleQuote(recipe.template)}, ${singleQuote(recipe.base ?? "")}, ${singleQuote(recipe.addition ?? "")}).id(${singleQuote(recipeId)})`,
        ];
        break;
      }
      case "custom": {
        if (!recipe.json || typeof recipe.json !== "object") {
          const reason = "custom recipe is missing its json body";
          skipped.push({ id: recipe.id, reason });
          warnings.push(`Recipe '${recipe.id}': ${reason}; skipped.`);
          break;
        }
        call = [
          "  event.custom(" + JSON.stringify(recipe.json, null, 2).split("\n").join("\n  ") + `).id(${singleQuote(recipeId)})`,
        ];
        break;
      }
      default: {
        const reason = `unsupported recipe type '${String(recipe.type)}'`;
        skipped.push({ id: recipe.id, reason });
        warnings.push(`Recipe '${recipe.id}': ${reason}; skipped.`);
      }
    }

    if (!call) continue;
    lines.push(...linesForRecipe);
    if (recipe.stage) {
      lines.push(
        `  // stage '${recipe.stage}' cannot be applied: KubeJS 1.21.1 does not support recipe stages (stage() throws).`,
      );
      warnings.push(
        `Recipe '${recipe.id}': stage '${recipe.stage}' is not supported in KubeJS 1.21.1; applied as a comment only.`,
      );
    }
    if (recipe.unlock) {
      lines.push("  // unlock predicate is not representable in a KubeJS recipe script; gate it in a script.");
      warnings.push(
        `Recipe '${recipe.id}': unlock predicate was not compiled for KubeJS (gate it in a script).`,
      );
    }
    lines.push(...call, "");
    emitted++;
  }

  if (emitted === 0) lines.push("  // No recipes were emitted.");
  lines.push("});", "");
  return { script: lines.join("\n"), recipeCount: emitted, skipped, warnings };
}

export function compileRecipesKubejs(pack: StoryPack, outDir: string): RecipeCompileResult {
  const rendered = renderKubejsRecipeScript(pack);
  const scriptDir = join(outDir, "server_scripts");
  mkdirSync(scriptDir, { recursive: true });
  const file = join(scriptDir, "providence_recipes.js");
  writeFileSync(file, rendered.script);
  return {
    target: "kubejs",
    files: [file],
    recipeCount: rendered.recipeCount,
    skipped: rendered.skipped,
    warnings: rendered.warnings,
  };
}

export function buildRecipes(pack: StoryPack, target: RecipesTarget, outDir: string): RecipeCompileResult {
  return target === "datapack" ? compileRecipesDatapack(pack, outDir) : compileRecipesKubejs(pack, outDir);
}
