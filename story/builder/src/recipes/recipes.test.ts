import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../tools/project.js";
import "../tools/story.js";
import "../tools/recipes.js";
import { applyChangeSet } from "../changeset.js";
import { loadProject } from "../project.js";
import { runTool } from "../registry.js";
import { MANAGED_KUBEJS_SCRIPT } from "./compile.js";

let workdir: string;
let stateDir: string;
let projectDir: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

function mustApply(changeSetId: string | null | undefined): void {
  if (!changeSetId) throw new Error("Expected a non-noop change set");
  const applied = applyChangeSet(changeSetId);
  if (!applied.ok) throw new Error(`apply failed: ${JSON.stringify(applied)}`);
}

async function call(name: string, input: Record<string, unknown>) {
  return runTool(name, input, { cwd: workdir });
}

async function editPackOps(ops: unknown[]): Promise<Record<string, unknown>> {
  const result = await call("recipes.edit", { project: projectDir, ops });
  if (!result.ok) throw new Error(`recipes.edit failed: ${JSON.stringify(result)}`);
  return result.data as Record<string, unknown>;
}

async function setPackOps(ops: unknown[]): Promise<Record<string, unknown>> {
  const data = await editPackOps([{ op: "set", path: "ops", value: ops }]);
  mustApply(data.changeSetId as string | null);
  return data;
}

async function compilePackOps(): Promise<Record<string, unknown>> {
  const result = await call("recipes.compile", { project: projectDir });
  if (!result.ok) throw new Error(`recipes.compile failed: ${JSON.stringify(result)}`);
  return result.data as Record<string, unknown>;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

const shapedAdd = {
  op: "add",
  id: "planks_from_log",
  type: "shaped",
  pattern: ["W", "W"],
  key: { W: "minecraft:oak_log" },
  result: { item: "minecraft:oak_planks", count: 4 },
};

const overrideBread = {
  op: "override",
  id: "minecraft:bread",
  type: "shapeless",
  ingredients: ["minecraft:wheat", "minecraft:wheat", "minecraft:wheat"],
  result: { item: "minecraft:bread" },
};

const tagOp = {
  op: "set",
  tag: "minecraft:planks",
  values: ["minecraft:oak_planks", "minecraft:birch_planks"],
};

const lootOp = {
  op: "set",
  id: "minecraft:chests/simple_dungeon",
  json: { type: "minecraft:chest", pools: [] },
};

const customRecipe = {
  op: "add",
  id: "cutting_bread",
  type: "custom",
  result: { item: "minecraft:bread" },
  json: {
    type: "farmersdelight:cutting",
    ingredients: [{ item: "minecraft:bread" }],
    result: [{ item: "farmersdelight:bread_slice", count: 2 }],
  },
};

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-recipes-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
  projectDir = join(workdir, "p");
  const proposed = await runTool(
    "project.init",
    { id: "lanternwick", dir: projectDir },
    { cwd: workdir },
  );
  if (!proposed.ok) throw new Error(`init failed: ${JSON.stringify(proposed)}`);
  mustApply((proposed.data as { changeSetId: string }).changeSetId);
});

afterEach(() => {
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("recipes.show and recipes.edit", () => {
  it("shows an empty default and rejects unknown ops and traversal ids", async () => {
    const shown = await call("recipes.show", { project: projectDir });
    expect(shown.ok).toBe(true);
    if (!shown.ok) return;
    const data = shown.data as {
      exists: boolean;
      packOps: { schema: number; ops: unknown[] };
      counts: { total: number };
    };
    expect(data.exists).toBe(false);
    expect(data.packOps).toEqual({ schema: 1, ops: [] });
    expect(data.counts.total).toBe(0);

    const unknown = await call("recipes.edit", {
      project: projectDir,
      ops: [{ op: "insert", path: "ops", value: { op: "frobnicate", id: "x" } }],
    });
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error).toContain("Unknown packops op 'frobnicate'");

    const traversal = await call("recipes.edit", {
      project: projectDir,
      ops: [
        {
          op: "insert",
          path: "ops",
          value: {
            op: "add",
            id: "../../escape",
            type: "shapeless",
            ingredients: ["minecraft:stick"],
            result: { item: "minecraft:torch" },
          },
        },
      ],
    });
    expect(traversal.ok).toBe(false);
    if (traversal.ok) return;
    expect(JSON.stringify(traversal.details)).toContain("resource id");
    expect(existsSync(join(projectDir, "packops.yaml"))).toBe(false);
  });

  it("proposes validated packops edits, supports noop and keeps the project valid", async () => {
    const first = await editPackOps([{ op: "insert", path: "ops", value: shapedAdd }]);
    expect(first.noop).toBe(false);
    expect(first.changeSetId).toBeTruthy();
    expect(existsSync(join(projectDir, "packops.yaml"))).toBe(false);
    mustApply(first.changeSetId as string);

    const shown = await call("recipes.show", { project: projectDir });
    expect(shown.ok).toBe(true);
    if (!shown.ok) return;
    const shownData = shown.data as {
      exists: boolean;
      counts: { total: number; add: number; datapack: number; kubejs: number };
    };
    expect(shownData.exists).toBe(true);
    expect(shownData.counts).toMatchObject({ total: 1, add: 1, datapack: 1, kubejs: 0 });

    const noop = await editPackOps([{ op: "set", path: "schema", value: 1 }]);
    expect(noop.noop).toBe(true);
    expect(noop.changeSetId).toBeNull();

    const invalid = await call("recipes.edit", {
      project: projectDir,
      ops: [{ op: "set", path: "schema", value: 2 }],
    });
    expect(invalid.ok).toBe(false);

    expect(loadProject(projectDir).validation.valid).toBe(true);
  });
});

describe("recipes.compile datapack-first output", () => {
  it("emits datapack JSON only for datapack-expressible ops and no kubejs output", async () => {
    await setPackOps([shapedAdd, overrideBread, tagOp, lootOp]);

    const compiled = await compilePackOps();
    expect(compiled.noop).toBe(false);
    expect(compiled.changeSetId).toBeTruthy();
    const classification = compiled.classification as {
      datapackOps: Array<{ op: string; path: string }>;
      kubejsOps: unknown[];
      skipped: unknown[];
    };
    expect(classification.datapackOps).toHaveLength(4);
    expect(classification.kubejsOps).toEqual([]);
    expect(compiled.deletedFiles).toEqual([]);

    // Nothing written until the change set is applied.
    expect(existsSync(join(projectDir, "generated/datapack/pack.mcmeta"))).toBe(false);
    mustApply(compiled.changeSetId as string);

    const recipePath = join(
      projectDir,
      "generated/datapack/data/lanternwick/recipe/planks_from_log.json",
    );
    const recipeJson = readJson(recipePath);
    expect(recipeJson.type).toBe("minecraft:crafting_shaped");
    expect(recipeJson.pattern).toEqual(["W", "W"]);
    expect(recipeJson.key).toEqual({ W: { item: "minecraft:oak_log" } });
    expect(recipeJson.result).toEqual({ id: "minecraft:oak_planks", count: 4 });

    const overridePath = join(
      projectDir,
      "generated/datapack/data/minecraft/recipe/bread.json",
    );
    const overrideJson = readJson(overridePath);
    expect(overrideJson.type).toBe("minecraft:crafting_shapeless");
    expect(overrideJson.ingredients).toEqual([
      { item: "minecraft:wheat" },
      { item: "minecraft:wheat" },
      { item: "minecraft:wheat" },
    ]);

    const tagPath = join(
      projectDir,
      "generated/datapack/data/minecraft/tags/item/planks.json",
    );
    expect(readJson(tagPath)).toEqual({
      replace: true,
      values: ["minecraft:oak_planks", "minecraft:birch_planks"],
    });

    const lootPath = join(
      projectDir,
      "generated/datapack/data/minecraft/loot_table/chests/simple_dungeon.json",
    );
    expect(readJson(lootPath)).toEqual(lootOp.json);

    const mcmeta = readJson(join(projectDir, "generated/datapack/pack.mcmeta"));
    expect((mcmeta.pack as { pack_format: number }).pack_format).toBe(48);
    expect(typeof (mcmeta.pack as { description: unknown }).description).toBe("string");

    // No KubeJS output at all beyond the project scaffold .gitkeep.
    expect(existsSync(join(projectDir, MANAGED_KUBEJS_SCRIPT))).toBe(false);
    expect(readdirSync(join(projectDir, "kubejs/server_scripts"))).toEqual([".gitkeep"]);
    expect(loadProject(projectDir).validation.valid).toBe(true);
  });

  it("emits a managed KubeJS script only for remove/custom ops and deletes it when stale", async () => {
    await setPackOps([
      { op: "remove", id: "minecraft:bread" },
      customRecipe,
    ]);

    const compiled = await compilePackOps();
    const classification = compiled.classification as {
      datapackOps: unknown[];
      kubejsOps: Array<{ op: string; id: string }>;
    };
    expect(classification.datapackOps).toEqual([]);
    expect(classification.kubejsOps.map((o) => o.op)).toEqual(["remove", "custom"]);
    expect(compiled.generatedFiles).toEqual([MANAGED_KUBEJS_SCRIPT]);
    mustApply(compiled.changeSetId as string);

    const scriptPath = join(projectDir, MANAGED_KUBEJS_SCRIPT);
    expect(existsSync(scriptPath)).toBe(true);
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("ServerEvents.recipes(event => {");
    expect(script).toContain("event.remove({ id: 'minecraft:bread' })");
    expect(script).toContain("event.custom(");
    expect(script).toContain(".id('lanternwick:cutting_bread')");
    expect(script.startsWith("// Generated by Providence Builder from packops.yaml.")).toBe(true);
    expect(existsSync(join(projectDir, "generated/datapack"))).toBe(false);

    // Replace KubeJS ops with a datapack-only tag op: managed script must be deleted.
    await setPackOps([tagOp]);
    const second = await compilePackOps();
    expect(second.deletedFiles).toEqual([MANAGED_KUBEJS_SCRIPT]);
    expect(second.generatedFiles).not.toContain(MANAGED_KUBEJS_SCRIPT);
    mustApply(second.changeSetId as string);
    expect(existsSync(scriptPath)).toBe(false);
    expect(
      existsSync(join(projectDir, "generated/datapack/data/minecraft/tags/item/planks.json")),
    ).toBe(true);
    expect(loadProject(projectDir).validation.valid).toBe(true);
  });

  it("cleans up stale generated datapack files via change-set deletes", async () => {
    await setPackOps([shapedAdd, tagOp]);
    const first = await compilePackOps();
    mustApply(first.changeSetId as string);

    const oldRecipe = join(
      projectDir,
      "generated/datapack/data/lanternwick/recipe/planks_from_log.json",
    );
    const oldTag = join(
      projectDir,
      "generated/datapack/data/minecraft/tags/item/planks.json",
    );
    expect(existsSync(oldRecipe)).toBe(true);
    expect(existsSync(oldTag)).toBe(true);

    const torchAdd = {
      op: "add",
      id: "torch_bundle",
      type: "shapeless",
      ingredients: ["minecraft:stick", "minecraft:coal"],
      result: { item: "minecraft:torch", count: 4 },
    };
    await setPackOps([torchAdd]);
    const second = await compilePackOps();
    const deleted = second.deletedFiles as string[];
    expect(deleted).toEqual([
      "generated/datapack/data/lanternwick/recipe/planks_from_log.json",
      "generated/datapack/data/minecraft/tags/item/planks.json",
    ]);
    const files = second.files as Array<{ path: string; action: string }>;
    expect(
      files.some(
        (f) =>
          f.path === "generated/datapack/data/lanternwick/recipe/planks_from_log.json" &&
          f.action === "delete",
      ),
    ).toBe(true);
    mustApply(second.changeSetId as string);

    expect(existsSync(oldRecipe)).toBe(false);
    expect(existsSync(oldTag)).toBe(false);
    expect(
      existsSync(join(projectDir, "generated/datapack/data/lanternwick/recipe/torch_bundle.json")),
    ).toBe(true);
    expect(existsSync(join(projectDir, "generated/datapack/pack.mcmeta"))).toBe(true);
    expect(loadProject(projectDir).validation.valid).toBe(true);
  });

  it("is a noop when compile output is already up to date", async () => {
    await setPackOps([shapedAdd]);
    const first = await compilePackOps();
    mustApply(first.changeSetId as string);
    const second = await compilePackOps();
    expect(second.noop).toBe(true);
    expect(second.changeSetId).toBeNull();
  });
});

describe("recipes.build story recipes", () => {
  async function addCustomPackRecipe(): Promise<void> {
    const result = await runTool(
      "story.edit",
      {
        project: projectDir,
        ops: [
          {
            op: "insert",
            path: "recipes.recipes",
            value: {
              id: "cutting_bread",
              type: "custom",
              result: { item: "minecraft:bread" },
              json: {
                type: "farmersdelight:cutting",
                ingredients: [{ item: "minecraft:bread" }],
                result: [{ item: "farmersdelight:bread_slice", count: 2 }],
              },
            },
          },
        ],
      },
      { cwd: workdir },
    );
    if (!result.ok) throw new Error(`story.edit failed: ${JSON.stringify(result)}`);
    mustApply((result.data as { changeSetId: string }).changeSetId);
    expect(loadProject(projectDir).validation.valid).toBe(true);
  }

  it("builds datapack output and skips custom recipes with warnings", async () => {
    await addCustomPackRecipe();
    const result = await call("recipes.build", { project: projectDir, target: "datapack" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      changeSetId: string | null;
      target: string;
      recipeCount: number;
      skipped: Array<{ id: string; reason: string }>;
      warnings: string[];
    };
    expect(data.target).toBe("datapack");
    expect(data.recipeCount).toBe(1);
    expect(data.skipped.map((s) => s.id)).toEqual(["cutting_bread"]);
    expect(data.skipped[0]!.reason).toContain("KubeJS-only");
    expect(data.warnings.join(" ")).toContain("custom recipes are KubeJS-only");
    expect(
      existsSync(join(projectDir, "generated/story-recipes/datapack/pack.mcmeta")),
    ).toBe(false);
    mustApply(data.changeSetId);

    const mcmeta = readJson(
      join(projectDir, "generated/story-recipes/datapack/pack.mcmeta"),
    );
    expect((mcmeta.pack as { pack_format: number }).pack_format).toBe(48);
    const sail = readJson(
      join(
        projectDir,
        "generated/story-recipes/datapack/data/lanternwick/recipe/sail_patch.json",
      ),
    );
    expect(sail.type).toBe("minecraft:crafting_shapeless");
    expect(
      existsSync(
        join(
          projectDir,
          "generated/story-recipes/datapack/data/lanternwick/recipe/cutting_bread.json",
        ),
      ),
    ).toBe(false);
    expect(loadProject(projectDir).validation.valid).toBe(true);
  });

  it("builds KubeJS output", async () => {
    await addCustomPackRecipe();
    const result = await call("recipes.build", { project: projectDir, target: "kubejs" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      changeSetId: string | null;
      recipeCount: number;
      skipped: unknown[];
    };
    expect(data.recipeCount).toBe(2);
    expect(data.skipped).toEqual([]);
    mustApply(data.changeSetId);

    const scriptPath = join(
      projectDir,
      "generated/story-recipes/kubejs/server_scripts/providence_recipes.js",
    );
    expect(existsSync(scriptPath)).toBe(true);
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("event.shapeless(");
    expect(script).toContain(".id('lanternwick:sail_patch')");
    expect(script).toContain("event.custom(");
    expect(script).toContain(".id('lanternwick:cutting_bread')");
    // Story recipe builds never touch the managed system script.
    expect(existsSync(join(projectDir, MANAGED_KUBEJS_SCRIPT))).toBe(false);
    expect(loadProject(projectDir).validation.valid).toBe(true);
  });
});
