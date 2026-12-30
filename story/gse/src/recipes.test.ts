import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { additivePackPath } from "./demo.js";
import { loadStoryPack, type RecipeDef, type StoryPack } from "./schema/story-pack.js";
import { validateStoryPack } from "./validator/validate-pack.js";
import {
  compileRecipesDatapack,
  compileRecipesKubejs,
  renderKubejsRecipeScript,
  sanitizeRecipeNamespace,
} from "./tools/recipe-compile.js";
import { parseKubejsRecipeScript, parseKubejsServerScripts } from "./tools/kubejs-parse.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function recipePack(): StoryPack {
  const pack = structuredClone(loadStoryPack(additivePackPath));
  const recipes: RecipeDef[] = [
    {
      id: "planks_from_log",
      type: "shaped",
      pattern: ["W", "W"],
      key: { W: "minecraft:oak_log" },
      result: { item: "minecraft:oak_planks", count: 4 },
      stage: "cellar_open",
      unlock: { fact: { scope: "world", key: "cellar_state", op: "eq", value: "flooded" } },
    },
    {
      id: "torch_bundle",
      type: "shapeless",
      ingredients: ["minecraft:stick", "minecraft:coal"],
      result: { item: "minecraft:torch", count: 4 },
    },
    {
      id: "baked_potato",
      type: "smelting",
      ingredient: "minecraft:potato",
      result: { item: "minecraft:baked_potato" },
      experience: 0.35,
      time: 100,
    },
    {
      id: "netherite_sword",
      type: "smithing",
      template: "minecraft:netherite_upgrade_smithing_template",
      base: "minecraft:diamond_sword",
      addition: "minecraft:netherite_ingot",
      result: { item: "minecraft:netherite_sword" },
    },
    {
      id: "cutting_bread",
      type: "custom",
      result: { item: "minecraft:bread" },
      json: {
        type: "farmersdelight:cutting",
        ingredients: [{ item: "minecraft:bread" }],
        result: [{ item: "farmersdelight:bread_slice", count: 2 }],
      },
    },
  ];
  pack.recipes = {
    stages: ["cellar_open"],
    prices: { "minecraft:oak_log": 4 },
    recipes,
  };
  return pack;
}

describe("recipe schema and validator", () => {
  it("accepts a valid recipes block with every supported recipe type", () => {
    const report = validateStoryPack(recipePack());
    expect(report.errors).toEqual([]);
  });

  it("rejects bad pattern dimensions, unknown keys, unknown stages and duplicate ids", () => {
    const codesFor = (mutate: (pack: StoryPack) => void): Set<string> => {
      const pack = recipePack();
      mutate(pack);
      return new Set(validateStoryPack(pack).errors.map((e) => e.code));
    };

    expect(codesFor((p) => { p.recipes!.recipes[0]!.pattern = ["WWWW"]; }).has("RECIPE_INVALID")).toBe(true);
    expect(codesFor((p) => { p.recipes!.recipes[0]!.pattern = ["WX"]; }).has("RECIPE_UNKNOWN_KEY")).toBe(true);
    expect(codesFor((p) => { p.recipes!.recipes[0]!.stage = "ghost"; }).has("RECIPE_UNKNOWN_STAGE")).toBe(true);
    expect(codesFor((p) => {
      p.recipes!.recipes.push(structuredClone(p.recipes!.recipes[1]!));
    }).has("RECIPE_INVALID")).toBe(true);
    expect(codesFor((p) => {
      p.recipes!.recipes[1]!.ingredients = ["Not A Resource Location"];
    }).has("RECIPE_INVALID")).toBe(true);
    expect(codesFor((p) => {
      p.recipes!.recipes[4]!.json = {};
    }).has("RECIPE_INVALID")).toBe(true);
  });

  it("loads a modular recipes.yaml alongside the other pack files", () => {
    const pack = recipePack();
    const dir = tempDir("gse-pack-recipes-");
    try {
      writeFileSync(join(dir, "manifest.yaml"), stringify(pack.manifest));
      writeFileSync(join(dir, "bounds.yaml"), stringify(pack.bounds));
      writeFileSync(join(dir, "zones.yaml"), stringify(pack.zones));
      writeFileSync(join(dir, "cast.yaml"), stringify(pack.cast));
      writeFileSync(join(dir, "plot.yaml"), stringify(pack.plot));
      writeFileSync(join(dir, "shops.yaml"), stringify(pack.shops));
      writeFileSync(join(dir, "recipes.yaml"), stringify(pack.recipes));
      const loaded = loadStoryPack(dir);
      expect(loaded.recipes?.stages).toEqual(["cellar_open"]);
      expect(loaded.recipes?.prices).toEqual({ "minecraft:oak_log": 4 });
      expect(loaded.recipes?.recipes.map((r) => r.id)).toEqual([
        "planks_from_log",
        "torch_bundle",
        "baked_potato",
        "netherite_sword",
        "cutting_bread",
      ]);
      expect(validateStoryPack(loaded).errors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recipe compiler", () => {
  it("sanitizes namespaces to [a-z0-9_]", () => {
    expect(sanitizeRecipeNamespace("way-house")).toBe("way_house");
    expect(sanitizeRecipeNamespace("Wayhouse")).toBe("wayhouse");
  });

  it("writes 1.21.1 datapack recipe files and pack.mcmeta", () => {
    const pack = recipePack();
    const out = tempDir("gse-datapack-");
    try {
      const result = compileRecipesDatapack(pack, out);
      expect(result.target).toBe("datapack");
      expect(result.recipeCount).toBe(4);
      expect(result.skipped.map((s) => s.id)).toEqual(["cutting_bread"]);
      expect(result.warnings.some((w) => w.includes("custom"))).toBe(true);

      const mcmeta = JSON.parse(readFileSync(join(out, "pack.mcmeta"), "utf8")) as { pack: { pack_format: number } };
      expect(mcmeta.pack.pack_format).toBe(48);

      const recipeDir = join(out, "data", "wayhouse", "recipe");
      const shaped = JSON.parse(readFileSync(join(recipeDir, "planks_from_log.json"), "utf8")) as Record<string, unknown>;
      expect(shaped).toMatchObject({
        type: "minecraft:crafting_shaped",
        pattern: ["W", "W"],
        key: { W: { item: "minecraft:oak_log" } },
        result: { id: "minecraft:oak_planks", count: 4 },
      });

      const shapeless = JSON.parse(readFileSync(join(recipeDir, "torch_bundle.json"), "utf8")) as Record<string, unknown>;
      expect(shapeless).toMatchObject({
        type: "minecraft:crafting_shapeless",
        ingredients: [{ item: "minecraft:stick" }, { item: "minecraft:coal" }],
        result: { id: "minecraft:torch", count: 4 },
      });

      const smelting = JSON.parse(readFileSync(join(recipeDir, "baked_potato.json"), "utf8")) as Record<string, unknown>;
      expect(smelting).toMatchObject({
        type: "minecraft:smelting",
        ingredient: { item: "minecraft:potato" },
        result: { id: "minecraft:baked_potato", count: 1 },
        experience: 0.35,
        cookingtime: 100,
      });

      const smithing = JSON.parse(readFileSync(join(recipeDir, "netherite_sword.json"), "utf8")) as Record<string, unknown>;
      expect(smithing).toMatchObject({
        type: "minecraft:smithing_transform",
        template: { item: "minecraft:netherite_upgrade_smithing_template" },
        base: { item: "minecraft:diamond_sword" },
        addition: { item: "minecraft:netherite_ingot" },
        result: { id: "minecraft:netherite_sword", count: 1 },
      });

      expect(existsSync(join(recipeDir, "cutting_bread.json"))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("writes a KubeJS 1.21.1 server script with stage comments and matches the parser", () => {
    const pack = recipePack();
    const out = tempDir("gse-kubejs-");
    try {
      const result = compileRecipesKubejs(pack, out);
      const scriptPath = join(out, "server_scripts", "providence_recipes.js");
      expect(existsSync(scriptPath)).toBe(true);
      const script = readFileSync(scriptPath, "utf8");
      expect(script).toContain("ServerEvents.recipes(event => {");
      expect(script).toContain("event.shaped(Item.of('minecraft:oak_planks', 4), [");
      expect(script).toContain("W: 'minecraft:oak_log'");
      expect(script).toContain("event.shapeless(");
      expect(script).toContain("event.smelting(");
      expect(script).toContain(".xp(0.35)");
      expect(script).toContain(".cookingTime(100)");
      expect(script).toContain("event.smithing(");
      expect(script).toContain("event.custom({");
      expect(script).toContain(".id('wayhouse:baked_potato')");
      expect(script).toContain("// stage 'cellar_open' cannot be applied");
      expect(result.warnings.some((w) => w.includes("stage 'cellar_open'"))).toBe(true);
      expect(result.warnings.some((w) => w.includes("unlock predicate"))).toBe(true);

      const parsed = parseKubejsRecipeScript(script, "providence_recipes.js");
      expect(parsed.warnings).toEqual([]);
      expect(parsed.recipes.map((r) => r.kind).sort()).toEqual([
        "custom",
        "shaped",
        "shapeless",
        "smelting",
        "smithing",
      ]);
      const shaped = parsed.recipes.find((r) => r.kind === "shaped")!;
      expect(shaped.result).toEqual({ item: "minecraft:oak_planks", count: 4 });
      expect(shaped.pattern).toEqual(["W", "W"]);
      expect(shaped.key).toEqual({ W: "minecraft:oak_log" });
      expect(shaped.recipeId).toBe("wayhouse:planks_from_log");
      const smelting = parsed.recipes.find((r) => r.kind === "smelting")!;
      expect(smelting.result?.item).toBe("minecraft:baked_potato");
      expect(smelting.ingredient).toBe("minecraft:potato");
      expect(smelting.recipeId).toBe("wayhouse:baked_potato");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("skips KubeJS smithing without a template and reports it", () => {
    const pack = recipePack();
    delete pack.recipes!.recipes[3]!.template;
    const rendered = renderKubejsRecipeScript(pack);
    expect(rendered.skipped.some((s) => s.id === "netherite_sword")).toBe(true);
    expect(rendered.warnings.some((w) => w.includes("template"))).toBe(true);
    expect(rendered.script).not.toContain("event.smithing(");
  });
});

describe("KubeJS script parser", () => {
  it("parses shaped/shapeless/smelting/remove and warns about unparseable calls", () => {
    const root = tempDir("gse-kubejs-src-");
    try {
      mkdirSync(join(root, "server_scripts", "nested"), { recursive: true });
      writeFileSync(
        join(root, "server_scripts", "nested", "recipes.js"),
        [
          "// fixture",
          "ServerEvents.recipes(event => {",
          "  event.shaped('2x minecraft:bread', ['AB', 'AB'], {A: 'minecraft:wheat', B: 'minecraft:sugar'})",
          "  event.shapeless('minecraft:torch', ['minecraft:stick', 'minecraft:coal']).id('wayhouse:torch')",
          "  event.smelting(Item.of('minecraft:glass', 2), 'minecraft:sand').xp(0.1).cookingTime(80)",
          "  event.remove({ output: 'minecraft:stone_pickaxe' })",
          "  event.unknownThing('x')",
          "  event.shaped(broken)",
          "})",
        ].join("\n"),
      );
      const parsed = parseKubejsServerScripts(root);
      expect(parsed.recipes.map((r) => r.kind)).toEqual(["shaped", "shapeless", "smelting"]);
      const shaped = parsed.recipes[0]!;
      expect(shaped.result).toEqual({ item: "minecraft:bread", count: 2 });
      expect(shaped.pattern).toEqual(["AB", "AB"]);
      expect(shaped.key).toEqual({ A: "minecraft:wheat", B: "minecraft:sugar" });
      const shapeless = parsed.recipes[1]!;
      expect(shapeless.result).toEqual({ item: "minecraft:torch", count: 1 });
      expect(shapeless.ingredients).toEqual(["minecraft:stick", "minecraft:coal"]);
      expect(shapeless.recipeId).toBe("wayhouse:torch");
      const smelting = parsed.recipes[2]!;
      expect(smelting.result).toEqual({ item: "minecraft:glass", count: 2 });
      expect(smelting.ingredient).toBe("minecraft:sand");

      expect(parsed.removals).toHaveLength(1);
      expect(parsed.removals[0]).toMatchObject({ output: "minecraft:stone_pickaxe" });
      expect(parsed.warnings.length).toBeGreaterThanOrEqual(2);
      expect(parsed.warnings.some((w) => w.message.includes("event.shaped"))).toBe(true);
      expect(parsed.warnings.some((w) => w.message.includes("unknownThing"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
