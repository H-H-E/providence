import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getCapabilityPolicy,
  listCapabilityPolicies,
} from "@providence/story/engine/capability-policy";
import { loadStoryPack, StoryPackSchema, type StoryPack } from "@providence/story/schema/story-pack";
import { validateStoryPack } from "@providence/story/validator/validate-pack";
import "./tools.js";
import { applyChangeSet } from "./changeset.js";
import {
  buildProjectCapabilities,
  capabilityCatalogSummary,
  capabilityEmitterAllowed,
  listCapabilityCatalog,
} from "./capabilities.js";
import { analyzeBalance } from "./balance/engine.js";
import { loadProject } from "./project.js";
import { runTool } from "./registry.js";
import { buildStarterPack } from "./starter.js";
import { getTool } from "./registry.js";

const lanternwickDir = resolve(import.meta.dirname, "../../packs/lanternwick");

let workdir: string;
let stateDir: string;
let projectDir: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

async function initProject(): Promise<void> {
  projectDir = join(workdir, "p");
  const proposed = await runTool("project.init", { id: "lanternwick", dir: projectDir }, { cwd: workdir });
  if (!proposed.ok) throw new Error(`init failed: ${JSON.stringify(proposed)}`);
  const applied = applyChangeSet((proposed.data as { changeSetId: string }).changeSetId);
  if (!applied.ok) throw new Error(`apply failed: ${JSON.stringify(applied)}`);
}

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-capabilities-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
  await initProject();
});

afterEach(() => {
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("builder capability policy catalog", () => {
  it("mirrors the central GSE policy catalog with builder-facing fields", () => {
    const catalog = listCapabilityCatalog();
    const policyIds = listCapabilityPolicies().map((policy) => policy.id);
    expect(catalog.map((entry) => entry.id)).toEqual(policyIds);
    expect(new Set(catalog.map((entry) => entry.id)).size).toBe(catalog.length);
    for (const entry of catalog) {
      expect(entry.class).toMatch(/^(conversation|read|state)$/);
      expect(entry.summary.length).toBeGreaterThan(0);
      expect(entry.emitters.length).toBeGreaterThan(0);
      expect(Object.keys(entry.approval).sort()).toEqual(["engine", "macro", "micro", "pack"]);
      expect(Array.isArray(entry.requires)).toBe(true);
      expect(Array.isArray(entry.setup)).toBe(true);
    }

    const shop = catalog.find((entry) => entry.id === "shop:open_shop")!;
    expect(shop.class).toBe("conversation");
    expect(shop.requires).toContain("npc:shop");
    expect(shop.setup).toEqual(["cast.shopId"]);
    expect(shop.emitters).toContain("micro");
    expect(shop.approval.micro).toBe("none");
    expect(shop.params).not.toBeNull();

    const heal = catalog.find((entry) => entry.id === "cobblemon:heal_party")!;
    expect(heal.class).toBe("state");
    expect(heal.budget).toBe("heal");
    expect(heal.approval.micro).toBe("director");
    expect(heal.approval.pack).toBe("none");

    const give = catalog.find((entry) => entry.id === "cobblemon:give_pokemon")!;
    expect(give.class).toBe("state");
    expect(give.emitters).toEqual(["pack", "engine"]);
    expect(give.budget).toBe("grant");
    expect(give.approval.pack).toBe("none");

    const trade = catalog.find((entry) => entry.id === "cobblemon:trade_pokemon")!;
    expect(trade.class).toBe("state");
    expect(trade.emitters).toContain("micro");
    expect(trade.requires).toContain("party:nonempty");
    expect(trade.budget).toBe("grant");
    expect(trade.approval.micro).toBe("director");

    const faint = catalog.find((entry) => entry.id === "cobblemon:faint_party_member")!;
    expect(faint.class).toBe("state");
    expect(faint.emitters).toEqual(["pack", "engine"]);

    const promptChoice = catalog.find((entry) => entry.id === "core:prompt_choice")!;
    expect(promptChoice.class).toBe("conversation");
    expect(promptChoice.emitters).toEqual(["engine", "pack"]);
    expect(promptChoice.params).not.toBeNull();

    const itemRemove = catalog.find((entry) => entry.id === "core:item_remove")!;
    expect(itemRemove.class).toBe("state");
    expect(itemRemove.emitters).toEqual(["engine", "pack"]);
    expect(itemRemove.emitters).not.toContain("micro");

    const battle = catalog.find((entry) => entry.id === "cobblemon:start_trainer_battle")!;
    expect(battle.setup).toEqual(["cast.trainerProfile"]);
    expect(battle.approval.micro).toBe("director");

    const engage = catalog.find((entry) => entry.id === "core:npc_engage")!;
    expect(engage.class).toBe("conversation");
    expect(engage.emitters).toEqual(["engine", "pack"]);
    expect(engage.approval.pack).toBe("none");
    expect(engage.params).not.toBeNull();

    const grant = catalog.find((entry) => entry.id === "core:item_grant")!;
    expect(grant.budget).toBe("grant");
    expect(grant.approval.micro).toBe("director");

    const engineOnly = catalog.find((entry) => entry.id === "econ:get_balance")!;
    expect(engineOnly.class).toBe("read");
    expect(engineOnly.emitters).toEqual(["engine"]);
    expect(capabilityEmitterAllowed("econ:get_balance", "micro")).toBe(false);
    expect(capabilityEmitterAllowed("econ:get_balance", "engine")).toBe(true);
    expect(capabilityEmitterAllowed("does:not_exist", "engine")).toBe(false);
  });

  it("parses R5–R7 authoring fields and deterministic NPC actions", () => {
    const base = structuredClone(loadStoryPack(lanternwickDir));
    const entryId = base.manifest.entryNodeId;
    const pack = StoryPackSchema.parse({
      ...base,
      manifest: { ...base.manifest, progressionMode: "per_player" },
      bounds: {
        ...base.bounds,
        statePolicy: {
          ...base.bounds.statePolicy,
          declared: {
            ...base.bounds.statePolicy.declared,
            season_bell: { scope: "server", type: "boolean", default: false },
          },
        },
        events: [
          {
            on: "player.enter_zone",
            match: { zoneId: "harbor" },
            set: { scope: "server", key: "season_bell", value: true },
            once: true,
          },
        ],
        npcActions: [
          {
            id: "announce",
            when: { fact: { scope: "server", key: "season_bell", op: "eq", value: true } },
            actions: [
              {
                capability: "core:objective_notify",
                params: { title: "Bell", description: "The bell rang." },
                target: "actor",
              },
            ],
            perPlayer: true,
            once: true,
          },
        ],
      },
      plot: {
        nodes: [
          ...base.plot.nodes,
          {
            id: "r7_decision",
            act: 1,
            title: "Decision",
            summary: "Pick a road.",
            choicePrompt: "Pick a road.",
            mustChoose: true,
            choices: [
              {
                id: "a",
                label: "Road A",
                stateDeltas: [{ scope: "player", key: "road", op: "set", value: "a" }],
              },
            ],
            outcomes: [
              {
                id: "go",
                label: "Go",
                condition: { nodeCompleted: { id: "r7_decision", scope: "player" } },
                perPlayer: true,
                nextNodeIds: [entryId],
                summaryTemplate: "Went.",
              },
            ],
          },
        ],
      },
    });
    expect(pack.manifest.progressionMode).toBe("per_player");
    expect(pack.bounds.statePolicy.declared.season_bell.scope).toBe("server");
    expect(pack.bounds.events[0]!.set?.scope).toBe("server");
    expect(pack.bounds.npcActions[0]!.perPlayer).toBe(true);
    const decision = pack.plot.nodes.find((n) => n.id === "r7_decision")!;
    expect(decision.choices[0]!.id).toBe("a");
    expect(decision.mustChoose).toBe(true);
    expect(decision.outcomes[0]!.perPlayer).toBe(true);
  });

  it("reports approval rules in the catalog summary", () => {
    const summary = capabilityCatalogSummary();
    expect(summary.classes).toEqual(["conversation", "read", "state"]);
    expect(summary.emitters).toEqual(["micro", "macro", "pack", "engine"]);
    expect(summary.approvalRule).toContain("director approval");
    expect(summary.policies.length).toBe(listCapabilityPolicies().length);
    expect(JSON.parse(JSON.stringify(summary))).toEqual(summary);
  });
});

describe("capabilities.show tool", () => {
  it("returns the policy catalog and effective per-cast capabilities for a project", async () => {
    const result = await runTool("capabilities.show", { project: projectDir }, { cwd: workdir });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      policies: Array<{ id: string }>;
      project: {
        packId: string;
        cast: Array<{
          id: string;
          declaredCapabilities: string[] | null;
          allowlistOmitted: boolean;
          allowedCapabilities: string[];
          offeredMicroCapabilities: string[];
          unknownCapabilities: string[];
          setupIssues: unknown[];
        }>;
        setupIssues: unknown[];
      };
    };
    expect(data.policies.map((p) => p.id)).toEqual(listCapabilityPolicies().map((p) => p.id));
    expect(data.project.packId).toBe("lanternwick");
    expect(data.project.cast.map((c) => c.id)).toEqual(["keeper", "lamplighter"]);
    expect(data.project.setupIssues).toEqual([]);

    const keeper = data.project.cast.find((c) => c.id === "keeper")!;
    expect(keeper.allowlistOmitted).toBe(false);
    expect(keeper.declaredCapabilities).toEqual(["shop:open_shop", "cobblemon:heal_party"]);
    expect(keeper.allowedCapabilities).toEqual(["shop:open_shop", "cobblemon:heal_party"]);
    expect(keeper.offeredMicroCapabilities).toEqual(["shop:open_shop", "cobblemon:heal_party"]);
    expect(keeper.unknownCapabilities).toEqual([]);
    expect(keeper.setupIssues).toEqual([]);

    const lamplighter = data.project.cast.find((c) => c.id === "lamplighter")!;
    expect(lamplighter.declaredCapabilities).toEqual(["cobblemon:heal_party"]);
    expect(lamplighter.offeredMicroCapabilities).toEqual(["cobblemon:heal_party"]);
    expect(lamplighter.setupIssues).toEqual([]);

    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("filters project cast output by npc and rejects unknown npc or project", async () => {
    const filtered = await runTool(
      "capabilities.show",
      { project: projectDir, npc: "keeper" },
      { cwd: workdir },
    );
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) return;
    const data = filtered.data as { project: { cast: Array<{ id: string }> } };
    expect(data.project.cast.map((c) => c.id)).toEqual(["keeper"]);

    const unknownNpc = await runTool(
      "capabilities.show",
      { project: projectDir, npc: "nobody" },
      { cwd: workdir },
    );
    expect(unknownNpc.ok).toBe(false);
    if (!unknownNpc.ok) expect(unknownNpc.error).toContain("Unknown cast member 'nobody'");

    const badProject = await runTool(
      "capabilities.show",
      { project: join(workdir, "missing") },
      { cwd: workdir },
    );
    expect(badProject.ok).toBe(false);
  });

  it("returns catalog only outside a project and requires a project for npc filtering", async () => {
    const catalogOnly = await runTool("capabilities.show", {}, { cwd: workdir });
    expect(catalogOnly.ok).toBe(true);
    if (!catalogOnly.ok) return;
    const data = catalogOnly.data as {
      policies: Array<{ id: string }>;
      project: null;
    };
    expect(data.project).toBeNull();
    expect(data.policies.map((p) => p.id)).toEqual(
      listCapabilityPolicies().map((p) => p.id),
    );

    const npcOnly = await runTool("capabilities.show", { npc: "keeper" }, { cwd: workdir });
    expect(npcOnly.ok).toBe(false);
    if (!npcOnly.ok) expect(npcOnly.error).toContain("requires a builder project");
  });
});

describe("project capability reports", () => {
  it("reports setup issues, unknown ids and filtered micro offers", () => {
    const pack = structuredClone(buildStarterPack({ id: "fixture" }));
    const keeper = pack.cast.find((c) => c.id === "keeper")!;
    delete keeper.shopId;
    keeper.capabilities = [
      "shop:open_shop",
      "cobblemon:start_trainer_battle",
      "cobblemon:heal_party",
      "bogus:unknown",
    ];
    const parsed = StoryPackSchema.parse(pack);
    const report = buildProjectCapabilities(parsed, { npc: "keeper" });
    expect(report.cast).toHaveLength(1);
    const cast = report.cast[0]!;
    expect(cast.unknownCapabilities).toEqual(["bogus:unknown"]);
    expect(cast.setupIssues.map((issue) => issue.setup).sort()).toEqual([
      "cast.shopId",
      "cast.trainerProfile",
    ]);
    expect(cast.setupIssues[0]!.message).toContain("required setup");
    expect(report.setupIssues).toHaveLength(2);
    expect(cast.offeredMicroCapabilities).toEqual(["cobblemon:heal_party"]);

    // Legacy omitted allowlist still permits catalog ids and has no explicit setup declarations.
    const legacy = structuredClone(buildStarterPack({ id: "legacy" }));
    for (const member of legacy.cast) delete member.capabilities;
    const legacyReport = buildProjectCapabilities(StoryPackSchema.parse(legacy));
    expect(legacyReport.cast.every((member) => member.allowlistOmitted)).toBe(true);
    expect(legacyReport.cast.every((member) => member.declaredCapabilities === null)).toBe(true);
    expect(legacyReport.setupIssues).toEqual([]);
    const legacyLamplighter = legacyReport.cast.find((c) => c.id === "lamplighter")!;
    expect(legacyLamplighter.allowedCapabilities).toContain("cobblemon:heal_party");
    expect(legacyLamplighter.offeredMicroCapabilities).toContain("cobblemon:heal_party");
    expect(legacyLamplighter.offeredMicroCapabilities).not.toContain("shop:open_shop");
  });
});

describe("starter and sample pack capability allowlists", () => {
  it("starter pack emits explicit valid cast capabilities", () => {
    const pack = buildStarterPack({ id: "starter_check" });
    expect(StoryPackSchema.safeParse(pack).success).toBe(true);
    const keeper = pack.cast.find((c) => c.id === "keeper")!;
    const lamplighter = pack.cast.find((c) => c.id === "lamplighter")!;
    expect(keeper.shopId).toBe("harbor_store");
    expect(keeper.capabilities).toEqual(["shop:open_shop", "cobblemon:heal_party"]);
    expect(keeper.conversationMode).toBe("parallel");
    expect(lamplighter.capabilities).toEqual(["cobblemon:heal_party"]);
    expect(lamplighter.conversationMode).toBe("exclusive");
    for (const member of pack.cast) {
      expect(Array.isArray(member.capabilities), member.id).toBe(true);
      for (const id of member.capabilities!) {
        expect(getCapabilityPolicy(id), `${member.id}:${id}`).toBeDefined();
        expect(capabilityEmitterAllowed(id, "micro"), `${member.id}:${id}`).toBe(true);
      }
    }
    const validation = validateStoryPack(pack);
    expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);
    const report = buildProjectCapabilities(pack);
    expect(report.setupIssues).toEqual([]);
  });

  it("committed lanternwick pack lists known explicit capabilities and validates", () => {
    const pack: StoryPack = loadStoryPack(lanternwickDir);
    const keeper = pack.cast.find((c) => c.id === "keeper")!;
    const lamplighter = pack.cast.find((c) => c.id === "lamplighter")!;
    expect(keeper.shopId).toBe("harbor_store");
    expect(keeper.capabilities).toEqual(["shop:open_shop", "cobblemon:heal_party"]);
    expect(keeper.conversationMode).toBe("parallel");
    expect(lamplighter.capabilities).toEqual(["cobblemon:heal_party"]);
    for (const member of pack.cast) {
      expect(Array.isArray(member.capabilities), member.id).toBe(true);
      for (const id of member.capabilities!) {
        expect(getCapabilityPolicy(id), `${member.id}:${id}`).toBeDefined();
      }
    }
    const validation = validateStoryPack(pack);
    expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);
    const project = loadProject(lanternwickDir);
    expect(buildProjectCapabilities(project.pack).setupIssues).toEqual([]);
  });

  it("keeps story.edit description pointing at cast capabilities paths", () => {
    const tool = getTool("story.edit");
    expect(tool?.description).toContain("cast[id=keeper].capabilities");
    expect(tool?.description).toContain("cast[id=keeper].conversationMode");
    expect(tool?.description).toContain("core:npc_engage");
  });
});

describe("balance audit against capability allowlists", () => {
  it("produces identical balance findings with or without explicit cast capabilities", () => {
    const knowledge = {
      itemIds: [],
      recipes: [],
      lootTables: [],
      unknownItems: [],
      provenance: {
        itemIds: { pack: 0, dumps: 0, modJars: 0 },
        recipes: { pack: 0, dumps: 0, modJars: 0 },
        lootTables: { packops: 0, modJars: 0 },
        files: { itemDumps: 0, recipeDumps: 0, jars: 0 },
      },
    };
    const withCaps = buildStarterPack({ id: "balance_caps" });
    const withoutCaps = structuredClone(withCaps);
    for (const member of withoutCaps.cast) delete member.capabilities;
    const parsedWithout = StoryPackSchema.parse(withoutCaps);
    const reportWith = analyzeBalance({ pack: withCaps, knowledge, warnings: [] });
    const reportWithout = analyzeBalance({ pack: parsedWithout, knowledge, warnings: [] });
    expect(reportWithout).toEqual(reportWith);
  });
});
