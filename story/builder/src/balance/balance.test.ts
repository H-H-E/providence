import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyChangeSet, listPendingChangeSets } from "../changeset.js";
import { loadProject } from "../project.js";
import { runTool } from "../registry.js";
import "../tools/project.js";
import "../tools/story.js";
import "../tools/balance.js";
import { createStoredZip } from "./modjar.js";
import { loadBalanceInputs } from "./inputs.js";
import { analyzeBalance, type BalanceReport } from "./engine.js";

let workdir: string;
let stateDir: string;
let projectDir: string;
let modsDir: string;
let itemDumpPath: string;
let recipeDumpPath: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

async function initStarter(): Promise<void> {
  projectDir = join(workdir, "p");
  const proposed = await runTool("project.init", { id: "lanternwick", dir: projectDir }, { cwd: workdir });
  if (!proposed.ok) throw new Error(`init failed: ${JSON.stringify(proposed)}`);
  const applied = applyChangeSet((proposed.data as { changeSetId: string }).changeSetId);
  if (!applied.ok) throw new Error(`apply failed: ${JSON.stringify(applied)}`);
}

async function edit(ops: unknown[]): Promise<void> {
  const result = await runTool("story.edit", { project: projectDir, ops }, { cwd: workdir });
  if (!result.ok) throw new Error(`edit failed: ${JSON.stringify(result)}`);
  const id = (result.data as { changeSetId: string | null }).changeSetId;
  if (!id) throw new Error("edit produced no change set");
  const applied = applyChangeSet(id);
  if (!applied.ok) throw new Error(`edit apply failed: ${JSON.stringify(applied)}`);
}

function writeBuilderConfig(): void {
  const yaml = [
    "schema: 1",
    "dev:",
    "  instance: gse-test",
    "  autoOp: true",
    `  modsDir: ${JSON.stringify(modsDir)}`,
    "balance:",
    "  itemDumps:",
    `    - ${JSON.stringify(itemDumpPath)}`,
    "  recipeDumps:",
    `    - ${JSON.stringify(recipeDumpPath)}`,
    "  parseModJars: true",
    "outputs:",
    "  dir: generated",
    "",
  ].join("\n");
  writeFileSync(join(projectDir, "builder.yaml"), yaml);
}

function writeFixtures(): void {
  // --- fixture mod jar (stored zip with correct CRC32) ---
  modsDir = join(workdir, "mods");
  mkdirSync(modsDir, { recursive: true });
  const trinketRecipe = {
    type: "minecraft:crafting_shapeless",
    ingredients: [{ item: "minecraft:stick" }, { item: "minecraft:string" }],
    result: { id: "testmod:trinket", count: 1 },
  };
  const cacheLoot = {
    type: "minecraft:chest",
    pools: [
      {
        rolls: 1,
        entries: [
          { type: "minecraft:item", name: "minecraft:bread", weight: 80 },
          { type: "minecraft:item", name: "minecraft:lantern", weight: 20 },
        ],
      },
    ],
  };
  const emptyLoot = { type: "minecraft:chest", pools: [] };
  writeFileSync(
    join(modsDir, "testmod.jar"),
    createStoredZip([
      { path: "data/testmod/recipe/trinket.json", content: JSON.stringify(trinketRecipe) },
      { path: "data/testmod/loot_table/cache.json", content: JSON.stringify(cacheLoot) },
      { path: "data/testmod/loot_table/empty.json", content: JSON.stringify(emptyLoot) },
    ]),
  );

  // --- operator dumps ---
  itemDumpPath = join(workdir, "items.json");
  writeFileSync(
    itemDumpPath,
    JSON.stringify({ items: [{ id: "minecraft:bread" }, { id: "testmod:trinket" }] }),
  );
  const recipesDir = join(workdir, "recipe-dumps");
  mkdirSync(recipesDir, { recursive: true });
  writeFileSync(
    join(recipesDir, "dump.json"),
    JSON.stringify([
      {
        id: "dump:stick_from_planks",
        type: "minecraft:crafting_shaped",
        pattern: ["P", "P"],
        key: { P: { item: "minecraft:oak_planks" } },
        result: { item: "minecraft:stick", count: 4 },
      },
    ]),
  );
  writeFileSync(
    join(recipesDir, "dump.js"),
    [
      "ServerEvents.recipes(event => {",
      "  event.shapeless('minecraft:lantern', ['minecraft:stick', 'minecraft:string']).id('dump:lantern_alt')",
      "});",
      "",
    ].join("\n"),
  );
  recipeDumpPath = recipesDir;

  // --- packops loot set_table ---
  writeFileSync(
    join(projectDir, "packops.yaml"),
    [
      "loot:",
      "  set_table:",
      "    - id: harbor_cache",
      "      pools:",
      "        - rolls: 1",
      "          entries:",
      "            - item: minecraft:bread",
      "              weight: 10",
      "            - item: minecraft:lantern",
      "              weight: 90",
      "",
    ].join("\n"),
  );
}

async function setupIssues(): Promise<void> {
  await initStarter();
  writeFixtures();
  writeBuilderConfig();
  await edit([
    // economy: sell >= buy and buy below cost
    { op: "set", path: "shops.shops[id=harbor_store].items[id=bread].buyPrice", value: 1 },
    { op: "set", path: "shops.shops[id=harbor_store].items[id=bread].sellPrice", value: 3 },
    { op: "set", path: "shops.shops[id=harbor_store].defaultSellRatio", value: 0.9 },
    { op: "set", path: "shops.currency.startingBalance", value: 0 },
    // economy: unknown mod item with no anchor/recipe
    {
      op: "insert",
      path: "shops.shops[id=harbor_store].items",
      value: {
        id: "mystery",
        itemId: "testmod:mystery",
        category: "general",
        count: 1,
        buyPrice: 5,
        sellPrice: 6,
      },
    },
    // second shop creates cross-shop arbitrage on bread
    {
      op: "insert",
      path: "shops.shops",
      value: {
        id: "market_stall",
        title: "Market Stall",
        kind: "npc",
        allowSell: true,
        defaultSellRatio: 0.5,
        categories: ["general"],
        items: [
          {
            id: "bread",
            itemId: "minecraft:bread",
            category: "general",
            count: 1,
            buyPrice: 5,
            sellPrice: 2,
          },
        ],
      },
    },
    // anchor below recipe cost (trinket recipe comes from the fixture jar)
    { op: "set", path: 'recipes.prices["testmod:trinket"]', value: 1 },
    // trainer scaling over cap (maxPokemonLevel is lowered below directly as a fixture)
    {
      op: "set",
      path: "cast[id=keeper].trainerProfile",
      value: {
        specialty: "Electric",
        scalingMode: "match_party",
        levelOffset: 15,
        baseLevel: 10,
        roster: [{ species: "cobblemon:pikachu", level: 15 }],
      },
    },
    // spawn density over zone cap
    { op: "set", path: "map.npcSpawning.zoneRules[zoneId=harbor].maxNpcs", value: 10 },
    // reward budgets + item grant sell loop
    {
      op: "set",
      path: "plot.nodes[id=harbor].outcomes[id=take_key].actions",
      value: [
        { capability: "econ:grant_currency", params: { amount: 9999 }, target: "all_players" },
        {
          capability: "core:item_grant",
          params: { itemId: "minecraft:bread", count: 10 },
          target: "all_players",
        },
      ],
    },
    // pacing: unreachable node with heavy objective count
    {
      op: "insert",
      path: "plot.nodes",
      value: {
        id: "attic",
        act: 3,
        title: "The attic",
        summary: "A dusty attic nobody visits.",
        mode: "multi_path",
        isEnding: true,
        objectives: [
          { id: "o1", scope: "shared", title: "One", description: "Look one." },
          { id: "o2", scope: "shared", title: "Two", description: "Look two." },
          { id: "o3", scope: "shared", title: "Three", description: "Look three." },
          { id: "o4", scope: "shared", title: "Four", description: "Look four." },
          { id: "o5", scope: "shared", title: "Five", description: "Look five." },
        ],
        outcomes: [],
      },
    },
  ]);

  // Lower the budget cap directly so the authored trainer exceeds maxPokemonLevel
  // (story.edit rejects an over-cap roster through the normal validation gate).
  const boundsPath = join(projectDir, "bounds.yaml");
  const bounds = readFileSync(boundsPath, "utf8");
  if (!bounds.includes("maxPokemonLevel: 100")) throw new Error("fixture bounds missing maxPokemonLevel");
  writeFileSync(boundsPath, bounds.replace("maxPokemonLevel: 100", "maxPokemonLevel: 20"));
}

async function report(): Promise<BalanceReport> {
  const result = await runTool("balance.report", { project: projectDir }, { cwd: workdir });
  if (!result.ok) throw new Error(`report failed: ${JSON.stringify(result)}`);
  return result.data as BalanceReport;
}

function proposalByPath(rep: BalanceReport, path: string) {
  return rep.proposals.find((p) => p.path === path);
}

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-balance-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-balance-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
  await setupIssues();
});

afterEach(() => {
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("balance.report", () => {
  it("covers all categories with stable IDs and deterministic output", async () => {
    const rep = await report();
    const again = await report();
    expect(JSON.stringify(again)).toBe(JSON.stringify(rep));

    for (const category of ["economy", "pacing", "trainer", "loot", "spawn"] as const) {
      expect(rep.summary.findings.byCategory[category]).toBeGreaterThan(0);
    }
    expect(rep.summary.categories.sort()).toEqual(["economy", "loot", "pacing", "spawn", "trainer"]);

    for (const finding of rep.findings) {
      expect(finding.id).toMatch(/^bf_[0-9a-f]{12}$/);
      expect(finding.message.length).toBeGreaterThan(0);
    }
    for (const proposal of rep.proposals) {
      expect(proposal.id).toMatch(/^bp_[0-9a-f]{12}$/);
      expect(rep.findings.some((f) => f.id === proposal.findingId)).toBe(true);
    }
    const ids = new Set(rep.findings.map((f) => f.id));
    expect(ids.size).toBe(rep.findings.length);

    const codes = new Set(rep.findings.map((f) => f.code));
    for (const code of [
      "SELL_ABOVE_BUY",
      "BUY_BELOW_COST",
      "UNKNOWN_ITEM_PRICE",
      "PRICE_ANCHOR_MISMATCH",
      "CROSS_SHOP_ARBITRAGE",
      "REWARD_EXCEEDS_BUDGET",
      "FREE_MONEY_LOOP",
      "SELL_RATIO_HIGH",
      "STARTING_BALANCE_LOW",
      "PACING_UNREACHABLE_NODE",
      "PACING_OBJECTIVES_HEAVY",
      "TRAINER_LEVEL_OVER_CAP",
      "LOOT_DROP_NEAR_CERTAIN",
      "LOOT_EMPTY_TABLE",
      "SPAWN_RULE_EXCEEDS_ZONE_CAP",
    ]) {
      expect(codes.has(code), `missing finding code ${code}`).toBe(true);
    }
    expect(rep.summary.proposals.total).toBe(rep.proposals.length);
    expect(rep.summary.findings.total).toBe(rep.findings.length);
  });

  it("consumes fixture mod jar recipes/loot, operator dumps and packops loot", async () => {
    const project = loadProject(projectDir);
    const inputs = loadBalanceInputs(project);
    expect(inputs.knowledge.recipes.some((r) => r.id === "testmod:trinket")).toBe(true);
    expect(inputs.knowledge.recipes.some((r) => r.id === "dump:stick_from_planks")).toBe(true);
    expect(inputs.knowledge.recipes.some((r) => r.id === "dump:lantern_alt")).toBe(true);
    expect(inputs.knowledge.lootTables.map((t) => t.id)).toEqual([
      "harbor_cache",
      "testmod:cache",
      "testmod:empty",
    ]);
    expect(inputs.knowledge.provenance.itemIds.dumps).toBe(2);
    expect(inputs.knowledge.provenance.recipes.dumps).toBe(2);
    expect(inputs.knowledge.provenance.recipes.modJars).toBe(1);
    expect(inputs.knowledge.provenance.lootTables.packops).toBe(1);
    expect(inputs.knowledge.provenance.lootTables.modJars).toBe(2);
    expect(inputs.knowledge.provenance.files.jars).toBe(1);

    const rep = analyzeBalance(inputs);
    const locations = rep.findings.map((f) => f.location ?? "");
    expect(locations.some((l) => l.includes("loot.harbor_cache"))).toBe(true);
    expect(locations.some((l) => l.includes("loot.testmod:cache"))).toBe(true);
    expect(locations.some((l) => l.includes("loot.testmod:empty"))).toBe(true);
    // Near-certain drops from both packops (lantern 0.9) and jar (bread 0.8) fire.
    const nearCertain = rep.findings.filter((f) => f.code === "LOOT_DROP_NEAR_CERTAIN");
    expect(nearCertain.some((f) => f.location === "loot.harbor_cache.minecraft:lantern")).toBe(true);
    expect(nearCertain.some((f) => f.location === "loot.testmod:cache.minecraft:bread")).toBe(true);
  });

  it("flags unknown items without guessing prices", async () => {
    const rep = await report();
    expect(rep.summary.inputs.unknownItems).toContain("testmod:mystery");
    const unknown = rep.findings.filter(
      (f) => f.code === "UNKNOWN_ITEM_PRICE" && f.location?.includes("items[id=mystery]"),
    );
    expect(unknown).toHaveLength(1);
    expect(
      rep.proposals.some((p) => p.path === "shops.shops[id=harbor_store].items[id=mystery].buyPrice"),
    ).toBe(false);
    // The known defect on that listing (sell >= buy) still gets a proposal.
    expect(
      proposalByPath(rep, "shops.shops[id=harbor_store].items[id=mystery].sellPrice")?.proposed,
    ).toBe(4);
  });

  it("clamps trainer baseLevel, levelOffset and roster levels including non-positive values", async () => {
    const project = loadProject(projectDir);
    const inputs = loadBalanceInputs(project);

    const overCap = structuredClone(project.pack);
    overCap.bounds.capabilities.budgets.maxPokemonLevel = 20;
    const keeper = overCap.cast.find((c) => c.id === "keeper")!;
    keeper.trainerProfile = {
      specialty: "Electric",
      scalingMode: "fixed",
      levelOffset: 5,
      baseLevel: 30,
      roster: [{ species: "cobblemon:pikachu", level: 35 }],
    };
    const rep = analyzeBalance({ ...inputs, pack: overCap });
    expect(
      proposalByPath(rep, "cast[id=keeper].trainerProfile.baseLevel"),
    ).toMatchObject({ current: 30, proposed: 20 });
    expect(
      proposalByPath(rep, "cast[id=keeper].trainerProfile.levelOffset"),
    ).toMatchObject({ current: 5, proposed: 0 });
    expect(
      proposalByPath(rep, "cast[id=keeper].trainerProfile.roster[0].level"),
    ).toMatchObject({ current: 35, proposed: 20 });
    expect(
      rep.findings.some(
        (f) =>
          f.code === "TRAINER_ROSTER_LEVEL_OUT_OF_BOUNDS" &&
          f.location === "cast[id=keeper].trainerProfile.roster[0].level",
      ),
    ).toBe(true);

    const nonPositive = structuredClone(project.pack);
    nonPositive.bounds.capabilities.budgets.maxPokemonLevel = 20;
    const keeper2 = nonPositive.cast.find((c) => c.id === "keeper")!;
    keeper2.trainerProfile = {
      specialty: "Electric",
      scalingMode: "fixed",
      levelOffset: -5,
      baseLevel: 0,
      roster: [{ species: "cobblemon:pikachu", level: 0 }],
    };
    const rep2 = analyzeBalance({ ...inputs, pack: nonPositive });
    expect(
      proposalByPath(rep2, "cast[id=keeper].trainerProfile.baseLevel"),
    ).toMatchObject({ current: 0, proposed: 1 });
    expect(
      proposalByPath(rep2, "cast[id=keeper].trainerProfile.levelOffset"),
    ).toMatchObject({ current: -5, proposed: 0 });
    expect(
      proposalByPath(rep2, "cast[id=keeper].trainerProfile.roster[0].level"),
    ).toMatchObject({ current: 0, proposed: 1 });
  });

  it("turns missing dump paths and mods directories into warnings, not crashes", async () => {
    writeFileSync(
      join(projectDir, "builder.yaml"),
      [
        "schema: 1",
        "dev:",
        "  instance: gse-test",
        "  autoOp: true",
        `  modsDir: ${JSON.stringify(join(workdir, "no-such-mods"))}`,
        "balance:",
        "  itemDumps:",
        "    - missing-items.json",
        "  recipeDumps:",
        "    - missing-recipes.json",
        "  parseModJars: true",
        "outputs:",
        "  dir: generated",
        "",
      ].join("\n"),
    );
    const inputs = loadBalanceInputs(loadProject(projectDir));
    expect(inputs.warnings.some((w) => w.includes("Mods directory not found"))).toBe(true);
    expect(inputs.warnings.some((w) => w.includes("Item dump not found"))).toBe(true);
    expect(inputs.warnings.some((w) => w.includes("Recipe dump not found"))).toBe(true);
    expect(inputs.knowledge.provenance.files.jars).toBe(0);
    const rep = analyzeBalance(inputs);
    expect(rep.summary.packId).toBe("lanternwick");
  });

  it("produces expected numeric proposals for every proposal category", async () => {
    const rep = await report();

    const bread = `shops.shops[id=harbor_store].items[id=bread]`;
    expect(proposalByPath(rep, `${bread}.buyPrice`)).toMatchObject({ current: 1, proposed: 2 });
    expect(proposalByPath(rep, `${bread}.sellPrice`)).toMatchObject({ current: 3, proposed: 0 });
    expect(proposalByPath(rep, "shops.shops[id=harbor_store].defaultSellRatio")).toMatchObject({
      current: 0.9,
      proposed: 0.5,
    });
    expect(proposalByPath(rep, 'recipes.prices["testmod:trinket"]')).toMatchObject({
      current: 1,
      proposed: 2,
    });
    expect(proposalByPath(rep, "cast[id=keeper].trainerProfile.levelOffset")).toMatchObject({
      current: 15,
      proposed: 10,
    });
    expect(proposalByPath(rep, "map.npcSpawning.zoneRules[zoneId=harbor].maxNpcs")).toMatchObject({
      current: 10,
      proposed: 4,
    });
    expect(
      proposalByPath(rep, "plot.nodes[id=harbor].outcomes[id=take_key].actions[0].params.amount"),
    ).toMatchObject({ current: 9999, proposed: 5000 });
    expect(
      proposalByPath(rep, "plot.nodes[id=harbor].outcomes[id=take_key].actions[1].params.count"),
    ).toMatchObject({ current: 10, proposed: 6 });

    for (const proposal of rep.proposals) {
      const root = proposal.path.split(/[.[]/)[0];
      expect(["shops", "recipes", "cast", "map", "plot"]).toContain(root);
    }
  });
});

describe("balance.apply", () => {
  it("reports read-only and applies only via the explicit apply step", async () => {
    const shopsBefore = readFileSync(join(projectDir, "shops.yaml"), "utf8");
    const packopsBefore = readFileSync(join(projectDir, "packops.yaml"), "utf8");
    const rep = await report();
    expect(readFileSync(join(projectDir, "shops.yaml"), "utf8")).toBe(shopsBefore);

    const applied = await runTool("balance.apply", { project: projectDir }, { cwd: workdir });
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    if (!applied.ok) return;
    const data = applied.data as {
      noop: boolean;
      changeSetId: string;
      files: Array<{ path: string }>;
      validation: { valid: boolean };
      appliedProposalIds: string[];
      proposalCount: number;
      metadata: { tool: string; proposalIds: string[] };
    };
    expect(data.noop).toBe(false);
    expect(data.validation.valid).toBe(true);
    expect(data.appliedProposalIds).toEqual(rep.proposals.map((p) => p.id));
    expect(data.proposalCount).toBe(rep.proposals.length);
    expect(data.metadata.tool).toBe("balance.apply");
    expect(data.metadata.proposalIds).toEqual(data.appliedProposalIds);
    expect(data.files.map((f) => f.path)).toEqual([
      "cast.yaml",
      "map.yaml",
      "plot.yaml",
      "recipes.yaml",
      "shops.yaml",
    ]);

    // Nothing is written until the change set is applied.
    expect(readFileSync(join(projectDir, "shops.yaml"), "utf8")).toBe(shopsBefore);
    expect(loadProject(projectDir).pack.shops!.shops[0]!.items[0]!.buyPrice).toBe(1);

    const applyResult = applyChangeSet(data.changeSetId);
    expect(applyResult.ok, JSON.stringify(applyResult)).toBe(true);
    expect(readFileSync(join(projectDir, "packops.yaml"), "utf8")).toBe(packopsBefore);

    const after = loadProject(projectDir);
    expect(after.validation.valid).toBe(true);
    const shop = after.pack.shops!.shops.find((s) => s.id === "harbor_store")!;
    expect(shop.defaultSellRatio).toBe(0.5);
    expect(shop.items.find((i) => i.id === "bread")!.buyPrice).toBe(2);
    expect(shop.items.find((i) => i.id === "bread")!.sellPrice).toBe(0);
    expect(after.pack.recipes!.prices!["testmod:trinket"]).toBe(2);
    expect(after.pack.cast.find((c) => c.id === "keeper")!.trainerProfile!.levelOffset).toBe(10);
    expect(after.pack.map!.npcSpawning.zoneRules[0]!.maxNpcs).toBe(4);
    const actions = after.pack.plot.nodes
      .find((n) => n.id === "harbor")!
      .outcomes.find((o) => o.id === "take_key")!.actions;
    expect(actions[0]!.params.amount).toBe(5000);
    expect(actions[1]!.params.count).toBe(6);

    // Re-running the report proposes nothing new, and apply is a clean noop.
    const repAfter = await report();
    expect(repAfter.proposals).toEqual([]);
    const noop = await runTool("balance.apply", { project: projectDir }, { cwd: workdir });
    expect(noop.ok).toBe(true);
    if (!noop.ok) return;
    expect((noop.data as { noop: boolean; changeSetId: string | null }).noop).toBe(true);
    expect((noop.data as { changeSetId: string | null }).changeSetId).toBeNull();
  });

  it("applies only explicitly selected proposal ids", async () => {
    const rep = await report();
    const buy = proposalByPath(rep, "shops.shops[id=harbor_store].items[id=bread].buyPrice")!;
    const result = await runTool(
      "balance.apply",
      { project: projectDir, ids: [buy.id] },
      { cwd: workdir },
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      changeSetId: string;
      appliedProposalIds: string[];
      files: Array<{ path: string }>;
    };
    expect(data.appliedProposalIds).toEqual([buy.id]);
    expect(data.files.map((f) => f.path)).toEqual(["shops.yaml"]);
    expect(applyChangeSet(data.changeSetId).ok).toBe(true);
    const after = loadProject(projectDir).pack;
    expect(after.shops!.shops[0]!.items.find((i) => i.id === "bread")!.buyPrice).toBe(2);
    // Sell price was not selected, so it remains untouched.
    expect(after.shops!.shops[0]!.items.find((i) => i.id === "bread")!.sellPrice).toBe(3);
  });

  it("fails apply cleanly when a touched file changes (hash check)", async () => {
    const result = await runTool("balance.apply", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const id = (result.data as { changeSetId: string }).changeSetId;
    const shopsPath = join(projectDir, "shops.yaml");
    const tampered = readFileSync(shopsPath, "utf8") + "\n# external edit\n";
    writeFileSync(shopsPath, tampered);
    const applied = applyChangeSet(id);
    expect(applied.ok).toBe(false);
    if (!applied.ok) expect(applied.error).toContain("stale");
    expect(readFileSync(shopsPath, "utf8")).toBe(tampered);
  });

  it("rejects unknown/stale proposal ids and creates no change set", async () => {
    const pendingBefore = listPendingChangeSets(projectDir).length;
    const unknown = await runTool(
      "balance.apply",
      { project: projectDir, ids: ["bp_000000000000"] },
      { cwd: workdir },
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain("stale");
    expect(listPendingChangeSets(projectDir).length).toBe(pendingBefore);

    const rep = await report();
    const buy = proposalByPath(rep, "shops.shops[id=harbor_store].items[id=bread].buyPrice")!;
    // Change the value behind the proposal's back, then try the stale id.
    await edit([{ op: "set", path: "shops.shops[id=harbor_store].items[id=bread].buyPrice", value: 2 }]);
    const stale = await runTool(
      "balance.apply",
      { project: projectDir, ids: [buy.id] },
      { cwd: workdir },
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error).toContain("stale");
    expect(listPendingChangeSets(projectDir).length).toBe(pendingBefore);
  });
});
