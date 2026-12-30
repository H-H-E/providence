import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createStoredZip,
  crc32,
  expectedLootChances,
  normalizeRecipeJson,
  readModJarEntries,
  readModJarFile,
  readZipDirectory,
  readZipEntry,
} from "./modjar.js";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-modjar-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

describe("minimal zip reader", () => {
  it("reads stored entries and verifies CRC32", () => {
    expect(crc32(Buffer.from("hello"))).toBe(0x3610a686);
    const zip = createStoredZip([
      { path: "data/demo/recipe/foo.json", content: '{"type":"minecraft:crafting_shapeless"}' },
      { path: "data/demo/loot_table/bar.json", content: '{"pools":[]}' },
    ]);
    const entries = readZipDirectory(zip);
    expect(entries.map((e) => e.name).sort()).toEqual([
      "data/demo/loot_table/bar.json",
      "data/demo/recipe/foo.json",
    ]);
    const foo = entries.find((e) => e.name === "data/demo/recipe/foo.json")!;
    expect(readZipEntry(zip, foo).toString("utf8")).toBe(
      '{"type":"minecraft:crafting_shapeless"}',
    );

    // Flipping a data byte breaks the CRC check.
    const corrupt = Buffer.from(zip);
    const dataOffset = foo.localHeaderOffset + 30 + foo.name.length;
    corrupt[dataOffset] = corrupt[dataOffset]! ^ 0xff;
    expect(() => readZipEntry(corrupt, foo)).toThrow(/CRC|inflate|corrupt/i);
  });

  it("rejects non-zip buffers", () => {
    expect(() => readZipDirectory(Buffer.from("definitely not a zip archive"))).toThrow(/zip/i);
  });
});

describe("mod jar recipe and loot extraction", () => {
  it("extracts normalized recipes and loot tables from a fixture jar", () => {
    const recipeJson = {
      type: "minecraft:crafting_shapeless",
      ingredients: [{ item: "minecraft:wheat" }, { item: "minecraft:wheat" }],
      result: { id: "minecraft:bread", count: 1 },
    };
    const shapedJson = {
      type: "minecraft:crafting_shaped",
      pattern: ["SS", " S"],
      key: { S: { item: "minecraft:stick" } },
      result: { item: "minecraft:lantern", count: 1 },
    };
    const lootJson = {
      type: "minecraft:chest",
      pools: [
        {
          rolls: 1,
          entries: [
            { type: "minecraft:item", name: "minecraft:bread", weight: 90 },
            { type: "minecraft:item", name: "minecraft:lantern", weight: 10 },
          ],
        },
      ],
    };
    const jarPath = join(workdir, "testmod.jar");
    writeFileSync(
      jarPath,
      createStoredZip([
        { path: "data/testmod/recipe/bread.json", content: JSON.stringify(recipeJson) },
        { path: "data/testmod/recipe/lantern.json", content: JSON.stringify(shapedJson) },
        { path: "data/testmod/loot_table/cache.json", content: JSON.stringify(lootJson) },
        { path: "data/testmod/textures/ignored.json", content: "{}" },
      ]),
    );

    const read = readModJarFile(jarPath);
    expect(read.warnings).toEqual([]);
    expect(read.recipes.map((r) => r.id).sort()).toEqual([
      "testmod:bread",
      "testmod:lantern",
    ]);
    const bread = read.recipes.find((r) => r.id === "testmod:bread")!;
    expect(bread.output).toBe("minecraft:bread");
    expect(bread.ingredients).toEqual(["minecraft:wheat", "minecraft:wheat"]);
    expect(bread.result).toEqual({ item: "minecraft:bread", count: 1 });

    const lantern = read.recipes.find((r) => r.id === "testmod:lantern")!;
    expect(lantern.ingredients).toEqual(["minecraft:stick", "minecraft:stick", "minecraft:stick"]);

    expect(read.lootTables).toHaveLength(1);
    const table = read.lootTables[0]!;
    expect(table.id).toBe("testmod:cache");
    expect(table.pools).toHaveLength(1);
    const chances = expectedLootChances(table);
    expect(chances["minecraft:bread"]).toBeCloseTo(0.9, 5);
    expect(chances["minecraft:lantern"]).toBeCloseTo(0.1, 5);
  });

  it("handles corrupt jars and malformed entries as warnings", () => {
    const corrupt = readModJarEntries(Buffer.from("not a zip"), "broken.jar");
    expect(corrupt.recipes).toEqual([]);
    expect(corrupt.warnings[0]).toContain("broken.jar");

    const badJson = createStoredZip([
      { path: "data/bad/recipe/oops.json", content: "{not json" },
      { path: "data/bad/recipe/nothing.json", content: '{"type":"minecraft:crafting_shapeless"}' },
    ]);
    const read = readModJarEntries(badJson, "bad.jar");
    expect(read.recipes).toEqual([]);
    expect(read.warnings).toHaveLength(2);
  });

  it("normalizes recipe shapes and loot entries flexibly", () => {
    const shaped = normalizeRecipeJson(
      {
        type: "minecraft:crafting_shaped",
        pattern: ["AA"],
        key: { A: "minecraft:string" },
        result: { item: "minecraft:lantern", count: 2 },
      },
      "x:shaped",
    );
    expect(shaped?.ingredients).toEqual(["minecraft:string", "minecraft:string"]);
    expect(shaped?.result).toEqual({ item: "minecraft:lantern", count: 2 });

    const table = {
      pools: [{ entries: { "minecraft:bread": 99, "minecraft:lantern": 1 } }],
    };
    const normalized = readModJarEntries(
      createStoredZip([
        { path: "data/m/recipe/r.json", content: JSON.stringify({ result: "minecraft:stick" }) },
        { path: "data/m/loot_table/t.json", content: JSON.stringify(table) },
      ]),
      "m.jar",
    );
    expect(normalized.recipes[0]?.output).toBe("minecraft:stick");
    expect(normalized.lootTables[0]?.pools[0]?.entries).toHaveLength(2);
    expect(normalized.lootTables[0]?.pools[0]?.entries[0]?.chance).toBeCloseTo(0.99, 5);
  });
});
