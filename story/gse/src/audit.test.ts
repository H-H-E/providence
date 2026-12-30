import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { additivePackPath, additiveSimulation } from "./demo.js";
import { GseDatabase } from "./memory/database.js";
import { loadStoryPack, type StoryPack } from "./schema/story-pack.js";
import {
  auditStoryPack,
  auditWorldDatabase,
  renderPackAuditText,
  renderWorldAuditText,
  type PackAuditReport,
} from "./audit/audit.js";

function basePack(): StoryPack {
  return structuredClone(loadStoryPack(additivePackPath));
}

/** Writes a modular pack directory (manifest/bounds/zones/cast/plot + optional blocks). */
function writePackDir(pack: StoryPack): string {
  const dir = mkdtempSync(join(tmpdir(), "gse-audit-pack-"));
  writeFileSync(join(dir, "manifest.yaml"), stringify(pack.manifest));
  writeFileSync(join(dir, "bounds.yaml"), stringify(pack.bounds));
  writeFileSync(join(dir, "zones.yaml"), stringify(pack.zones));
  writeFileSync(join(dir, "cast.yaml"), stringify(pack.cast));
  writeFileSync(join(dir, "plot.yaml"), stringify(pack.plot));
  if (pack.shops) writeFileSync(join(dir, "shops.yaml"), stringify(pack.shops));
  if (pack.recipes) writeFileSync(join(dir, "recipes.yaml"), stringify(pack.recipes));
  if (pack.leads.length > 0) writeFileSync(join(dir, "leads.yaml"), stringify(pack.leads));
  return dir;
}

function auditViaDir(pack: StoryPack): PackAuditReport {
  const dir = writePackDir(pack);
  try {
    return auditStoryPack(loadStoryPack(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function codes(report: PackAuditReport, severity?: "error" | "warning"): string[] {
  return report.findings
    .filter((f) => !severity || f.severity === severity)
    .map((f) => f.code);
}

describe("pack audit: money", () => {
  it("audits the default wayhouse pack cleanly and stays under the prompt budget", () => {
    const report = auditStoryPack(loadStoryPack(additivePackPath));
    expect(report.findings).toEqual([]);
    expect(report.summary).toMatchObject({ errors: 0, warnings: 0, ignored: 0 });
    expect(report.promptTokens.macro).toBeGreaterThan(0);
    expect(report.promptTokens.micro).toBeGreaterThan(0);
    expect(report.promptTokens.total).toBeLessThanOrEqual(4000);
    expect(report.costs.known).toEqual([]);
    expect(report.costs.unknown).toEqual(
      expect.arrayContaining(["minecraft:bread", "minecraft:torch", "minecraft:lantern"]),
    );
    const text = renderPackAuditText(report);
    expect(text).toContain("Pack audit: wayhouse");
    expect(text).toContain("No findings.");
    expect(text).toContain("Prompt tokens:");
  });

  it("warns about cross-shop arbitrage between two shops", () => {
    const pack = basePack();
    const store = pack.shops!.shops[0]!;
    store.items[0]!.sellPrice = 2; // wayhouse sells bread for 2 (buy 3, still no same-shop arbitrage)
    pack.shops!.shops.push({
      id: "cheap_market",
      title: "Cheap Market",
      kind: "server",
      allowSell: true,
      defaultSellRatio: 0.5,
      categories: ["general"],
      items: [
        {
          id: "cheap_bread",
          itemId: "minecraft:bread",
          category: "general",
          count: 1,
          buyPrice: 1,
        },
      ],
    });
    const report = auditViaDir(pack);
    expect(codes(report, "error")).toEqual([]);
    const finding = report.findings.find((f) => f.code === "SHOP_CROSS_ARBITRAGE");
    expect(finding).toBeDefined();
    expect(finding!.severity).toBe("warning");
    expect(finding!.location).toBe("shops.wayhouse_store.bread");
    expect(finding!.message).toContain("cheap_market");
  });

  it("flags prices below and at/above the recipe cost graph", () => {
    const pack = basePack();
    pack.recipes = {
      prices: { "minecraft:wheat": 2 },
      recipes: [
        {
          id: "bread_from_wheat",
          type: "shapeless",
          ingredients: ["minecraft:wheat", "minecraft:wheat"],
          result: { item: "minecraft:bread" },
        },
      ],
    };
    const bread = pack.shops!.shops[0]!.items[0]!;
    bread.buyPrice = 3; // cost is 4 -> below cost
    bread.sellPrice = 4; // >= cost -> free money
    const report = auditViaDir(pack);
    expect(report.costs.known).toContain("minecraft:bread");
    const below = report.findings.find((f) => f.code === "PRICE_BELOW_COST");
    expect(below).toMatchObject({ severity: "warning", location: "shops.wayhouse_store.bread" });
    const above = report.findings.find((f) => f.code === "PRICE_ABOVE_COST");
    expect(above).toMatchObject({ severity: "error", location: "shops.wayhouse_store.bread" });
    expect(report.summary.errors).toBe(1);
    expect(report.summary.warnings).toBe(1);
  });

  it("flags reward budgets and free-money grant loops", () => {
    const pack = basePack();
    pack.shops!.shops[0]!.items[1]!.sellPrice = 1; // torch is sellable at wayhouse_store
    const node = pack.plot.nodes.find((n) => n.id === "cellar")!;
    const outcome = node.outcomes.find((o) => o.id === "cellar_solo")!;
    outcome.actions.push(
      { capability: "core:item_grant", params: { itemId: "minecraft:torch", count: 10 }, target: "actor" },
      { capability: "econ:grant_currency", params: { amount: 9000 }, target: "actor" },
    );
    const report = auditViaDir(pack);
    const free = report.findings.find((f) => f.code === "FREE_MONEY_LOOP");
    expect(free).toMatchObject({ severity: "error", location: "plot.cellar.cellar_solo.actions" });
    expect(free!.message).toContain("minecraft:torch");
    const budgetFindings = report.findings.filter((f) => f.code === "REWARD_EXCEEDS_BUDGET");
    expect(budgetFindings).toHaveLength(2);
    expect(budgetFindings.some((f) => f.message.includes("maxItemGrantsPerBeat"))).toBe(true);
    expect(budgetFindings.some((f) => f.message.includes("maxCurrencyGrantPerBeat"))).toBe(true);
    expect(report.summary.errors).toBe(3);
  });
});

describe("pack audit: facts, plot and prompt surface", () => {
  it("reports dead facts and unused/unknown namespaces", () => {
    const pack = basePack();
    pack.bounds.statePolicy.declared.unused_flag = {
      scope: "world",
      type: "boolean",
      default: false,
      immutable: false,
    };
    pack.bounds.capabilities.allowlist.push("fe:*", "mystery:*");
    const report = auditViaDir(pack);
    const dead = report.findings.find((f) => f.code === "DEAD_FACT");
    expect(dead).toMatchObject({
      severity: "warning",
      location: "bounds.statePolicy.declared.unused_flag",
    });
    const unused = report.findings.filter((f) => f.code === "CAPABILITY_UNUSED");
    expect(unused.map((f) => f.message).join(" ")).toContain("'fe'");
    expect(unused.map((f) => f.message).join(" ")).toContain("'mystery'");
    const unknown = report.findings.filter((f) => f.code === "PACK_NAMESPACE_UNKNOWN");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]!.message).toContain("'mystery'");
  });

  it("warns when the estimated macro+micro prompt exceeds 4000 tokens", () => {
    const pack = basePack();
    for (let i = 0; i < 12; i++) {
      pack.bounds.canon.facts.push({
        id: `long_${i}`,
        statement: "Lorem ipsum dolor sit amet. ".repeat(80),
        tags: [],
      });
    }
    const report = auditViaDir(pack);
    expect(report.promptTokens.total).toBeGreaterThan(4000);
    const finding = report.findings.find((f) => f.code === "PROMPT_TOKEN_ESTIMATE");
    expect(finding).toMatchObject({ severity: "warning", location: "llm.prompts" });
    expect(finding!.message).toContain(String(report.promptTokens.total));
  });

  it("supports manifest.audit.ignore by code and path", () => {
    const pack = basePack();
    pack.bounds.statePolicy.declared.dead_a = {
      scope: "world",
      type: "boolean",
      default: false,
      immutable: false,
    };
    pack.bounds.statePolicy.declared.dead_b = {
      scope: "world",
      type: "boolean",
      default: false,
      immutable: false,
    };
    pack.manifest.audit = {
      ignore: [{ code: "DEAD_FACT", path: "bounds.statePolicy.declared.dead_a" }],
    };
    const partial = auditViaDir(pack);
    expect(partial.summary.ignored).toBe(1);
    expect(partial.summary.warnings).toBe(1);
    expect(partial.findings).toHaveLength(1);
    expect(partial.findings[0]).toMatchObject({
      code: "DEAD_FACT",
      location: "bounds.statePolicy.declared.dead_b",
    });

    pack.manifest.audit = { ignore: [{ code: "DEAD_FACT" }] };
    const all = auditViaDir(pack);
    expect(all.summary).toMatchObject({ errors: 0, warnings: 0, ignored: 2 });
    expect(all.findings).toEqual([]);
  });
});

describe("audit world", () => {
  it("audits cases, chronicle, facts and shop transactions from the additive demo flow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gse-world-audit-"));
    const dbPath = join(dir, "story.sqlite");
    const db = new GseDatabase(dbPath);
    const g = additiveSimulation([], db);
    let closedCaseId = "";
    try {
      await g.connect();
      // Team case: two players take the cellar lead and finish both beats together.
      await g.send(0, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      await g.send(1, "dialogue.choice", { choiceId: "lead:cellar" }, "innkeeper");
      const openCase = g.engine.db.findOpenCaseForPlayer("test", "user-0")!;
      closedCaseId = openCase.caseId;
      await g.send(
        0,
        "shop:transaction",
        { action: "buy", itemId: "minecraft:bread", quantity: 2, totalPrice: 6, shopId: "wayhouse_store" },
        "innkeeper",
      );
      await g.send(0, "player.enter_zone", { zoneId: "cellar" });
      await g.send(1, "player.enter_zone", { zoneId: "cellar" });
      await g.send(0, "player.enter_zone", { zoneId: "millpond" });
      await g.send(1, "player.enter_zone", { zoneId: "millpond" });
      await g.engine.flushMacro();
      expect(g.engine.db.getCase(closedCaseId)?.closedAt).not.toBeNull();

      // Separate open case for a third player.
      await g.send(2, "dialogue.choice", { choiceId: "lead:mill" }, "miller");
      const millCase = g.engine.db.findOpenCaseForPlayer("test", "user-2")!;
      expect(millCase.caseId).not.toBe(closedCaseId);
      g.engine.db.incrementBudget("beat:cellar", "grants", 1);
    } finally {
      g.engine.db.close();
    }

    const report = auditWorldDatabase(dbPath);
    try {
      expect(report.players).toBe(4);
      expect(report.cases).toHaveLength(2);

      const closed = report.cases.find((c) => c.lead === "cellar")!;
      expect(closed).toMatchObject({
        caseId: closedCaseId,
        open: false,
        lead: "cellar",
        act: 3,
      });
      expect(closed.title).toContain("Check the flooded cellar");
      expect(closed.members).toEqual(["user-0", "user-1"]);
      expect(closed.activeNodes).toContain("dawn");
      expect(closed.completedNodes).toEqual(expect.arrayContaining(["cellar", "mill"]));
      expect(closed.closedAt).not.toBeNull();

      const open = report.cases.find((c) => c.lead === "mill")!;
      expect(open).toMatchObject({ open: true, lead: "mill", members: ["user-2"] });
      expect(open.activeNodes).toContain("mill");
      expect(open.closedAt).toBeNull();

      expect(report.chronicle.total).toBeGreaterThan(0);
      expect(report.chronicle.byKind.shop_transaction).toBe(1);
      expect(report.shopTransactions).toMatchObject({
        count: 1,
        parsed: 1,
        totalValue: 6,
        byAction: { buy: 1 },
      });

      expect(report.facts.total).toBeGreaterThan(0);
      expect(report.facts.byKind.declared).toBeGreaterThan(0);
      expect(Object.keys(report.facts.byScope).some((scope) => scope.startsWith("case:"))).toBe(true);

      expect(report.budgetCounters.present).toBe(true);
      expect(report.budgetCounters.rows).toBeGreaterThanOrEqual(1);
      expect(report.budgetCounters.buckets).toContain("beat:cellar");

      const text = renderWorldAuditText(report);
      expect(text).toContain("World audit:");
      expect(text).toContain("Players: 4");
      expect(text).toContain("Cases: 2 (1 open, 1 closed)");
      expect(text).toContain("Shop transactions: 1 (parsed 1, total 6");
      expect(text).toContain("Budget counters: 1 row(s) buckets=[beat:cellar]");
      expect(JSON.parse(JSON.stringify(report))).toEqual(report);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
