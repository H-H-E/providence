import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadStoryPack } from "@providence/story/schema/story-pack";
import "./tools.js";
import { applyChangeSet } from "./changeset.js";
import { loadProject } from "./project.js";
import { runTool } from "./registry.js";

let workdir: string;
let stateDir: string;
let projectDir: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

async function initProject(): Promise<string> {
  projectDir = join(workdir, "p");
  const proposed = await runTool("project.init", { id: "lanternwick", dir: projectDir }, { cwd: workdir });
  if (!proposed.ok) throw new Error(`init failed: ${JSON.stringify(proposed)}`);
  const id = (proposed.data as { changeSetId: string }).changeSetId;
  const applied = applyChangeSet(id);
  if (!applied.ok) throw new Error(`apply failed: ${JSON.stringify(applied)}`);
  return projectDir;
}

async function edit(ops: unknown[], description?: string) {
  const result = await runTool(
    "story.edit",
    { project: projectDir, ops, ...(description ? { description } : {}) },
    { cwd: workdir },
  );
  return result;
}

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-edit-"));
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

describe("story.show", () => {
  it("returns the whole pack and path subsets", async () => {
    const full = await runTool("story.show", { project: projectDir }, { cwd: workdir });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect((full.data as { pack: { manifest: { id: string } } }).pack.manifest.id).toBe("lanternwick");

    const cast = await runTool("story.show", { project: projectDir, path: "cast[id=keeper].name" }, { cwd: workdir });
    expect(cast.ok).toBe(true);
    if (!cast.ok) return;
    expect((cast.data as { value: string }).value).toBe("Edda");

    const bad = await runTool("story.show", { project: projectDir, path: "cast[id=nope]" }, { cwd: workdir });
    expect(bad.ok).toBe(false);
  });
});

describe("story.edit validation and change sets", () => {
  it("proposes a diff for manifest edits and applies them to the right file only", async () => {
    const castBefore = readFileSync(join(projectDir, "cast.yaml"), "utf8");
    const result = await edit(
      [{ op: "set", path: "manifest.title", value: "Lanternwick Revised" }],
      "Rename title",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      changeSetId: string;
      files: Array<{ path: string; action: string; diff: string }>;
      validation: { valid: boolean };
    };
    expect(data.validation.valid).toBe(true);
    expect(data.files.map((f) => f.path)).toEqual(["manifest.yaml"]);
    expect(data.files[0]!.diff).toContain("+title: Lanternwick Revised");

    // Not written until applied.
    expect(loadStoryPack(projectDir).manifest.title).toBe("Lanternwick");
    expect(applyChangeSet(data.changeSetId).ok).toBe(true);
    expect(loadStoryPack(projectDir).manifest.title).toBe("Lanternwick Revised");
    expect(readFileSync(join(projectDir, "cast.yaml"), "utf8")).toBe(castBefore);
  });

  it("covers cast, zones, leads, plot nodes, objectives, outcomes, shops, recipes and map", async () => {
    const ops = [
      { op: "set", path: "cast[id=keeper].agenda", value: "Light the harbor lamp before dusk." },
      { op: "insert", path: "zones", value: { id: "orchard", name: "Orchard", description: "Apple trees behind the inn.", stagingHint: { kind: "near_player" } } },
      { op: "insert", path: "leads", value: { id: "orchard_lead", actorId: "keeper", nodeId: "harbor", title: "Check the orchard", description: "See who has been taking the apples." } },
      { op: "set", path: "plot.nodes[id=harbor].title", value: "The dark lamp" },
      { op: "set", path: "plot.nodes[id=harbor].objectives[id=talk_keeper].title", value: "Ask Edda why the lamp is dark" },
      { op: "set", path: "plot.nodes[id=harbor].outcomes[id=take_key].label", value: "Take the lighthouse key" },
      { op: "insert", path: "plot.nodes[id=harbor].outcomes", value: { id: "wait", label: "Wait for morning", nextNodeIds: ["lighthouse"], summaryTemplate: "You wait with Edda until dawn." } },
      { op: "set", path: "shops.shops[id=harbor_store].items[id=bread].buyPrice", value: 4 },
      { op: "set", path: "recipes.prices[\"minecraft:bread\"]", value: 3 },
      { op: "set", path: "map.npcSpawning.maxActivePerZone", value: 3 },
      { op: "set", path: "bounds.canon.toneRules[0]", value: "Speak plainly." },
    ];
    const result = await edit(ops);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const data = result.data as { changeSetId: string; files: Array<{ path: string }>; validation: { valid: boolean; errors: unknown[] } };
    expect(data.validation.valid).toBe(true);
    expect(data.files.map((f) => f.path).sort()).toEqual(
      ["bounds.yaml", "cast.yaml", "leads.yaml", "map.yaml", "plot.yaml", "recipes.yaml", "shops.yaml", "zones.yaml"],
    );
    expect(applyChangeSet(data.changeSetId).ok).toBe(true);

    const pack = loadStoryPack(projectDir);
    expect(pack.cast.find((c) => c.id === "keeper")!.agenda).toBe("Light the harbor lamp before dusk.");
    expect(pack.zones.some((z) => z.id === "orchard")).toBe(true);
    expect(pack.leads.some((l) => l.id === "orchard_lead")).toBe(true);
    expect(pack.plot.nodes.find((n) => n.id === "harbor")!.title).toBe("The dark lamp");
    expect(pack.plot.nodes.find((n) => n.id === "harbor")!.outcomes.length).toBe(2);
    expect(pack.shops!.shops[0]!.items.find((i) => i.id === "bread")!.buyPrice).toBe(4);
    expect(pack.recipes!.prices!["minecraft:bread"]).toBe(3);
    expect(pack.map!.npcSpawning.maxActivePerZone).toBe(3);
    expect(pack.bounds.canon.toneRules[0]).toBe("Speak plainly.");
  });

  it("supports remove ops and deleting an optional section file", async () => {
    const removeLead = await edit([{ op: "remove", path: "leads[id=lamp]" }]);
    expect(removeLead.ok).toBe(true);
    if (!removeLead.ok) return;
    const applied = applyChangeSet((removeLead.data as { changeSetId: string }).changeSetId);
    expect(applied.ok).toBe(true);
    expect(loadStoryPack(projectDir).leads).toEqual([]);

    const removeRecipes = await edit([{ op: "remove", path: "recipes" }]);
    expect(removeRecipes.ok).toBe(true);
    if (!removeRecipes.ok) return;
    const data = removeRecipes.data as { changeSetId: string; files: Array<{ path: string; action: string }> };
    expect(data.files).toEqual([
      expect.objectContaining({ path: "recipes.yaml", action: "delete" }),
    ]);
    expect(applyChangeSet(data.changeSetId).ok).toBe(true);
    const project = loadProject(projectDir);
    expect(project.pack.recipes).toBeUndefined();
    expect(project.validation.valid).toBe(true);
  });

  it("edits cast conversationMode and validates core:npc_engage actions", async () => {
    const setMode = await edit([{ op: "set", path: "cast[id=lamplighter].conversationMode", value: "parallel" }]);
    expect(setMode.ok, JSON.stringify(setMode)).toBe(true);
    if (!setMode.ok) return;
    const modeData = setMode.data as {
      changeSetId: string;
      files: Array<{ path: string; diff: string }>;
      validation: { valid: boolean };
    };
    expect(modeData.validation.valid).toBe(true);
    expect(modeData.files.map((f) => f.path)).toEqual(["cast.yaml"]);
    expect(modeData.files[0]!.diff).toContain("conversationMode: parallel");
    expect(applyChangeSet(modeData.changeSetId).ok).toBe(true);
    expect(loadStoryPack(projectDir).cast.find((c) => c.id === "lamplighter")!.conversationMode).toBe("parallel");

    const badMode = await edit([{ op: "set", path: "cast[id=lamplighter].conversationMode", value: "shared" }]);
    expect(badMode.ok).toBe(false);
    if (!badMode.ok) expect(badMode.error).toContain("schema");

    const engage = await edit([
      {
        op: "set",
        path: "plot.nodes[id=harbor].outcomes[id=take_key].actions",
        value: [{ capability: "core:npc_engage", params: { actorId: "keeper" }, target: "actor" }],
      },
    ]);
    expect(engage.ok, JSON.stringify(engage)).toBe(true);
    if (!engage.ok) return;
    const engageData = engage.data as { changeSetId: string; validation: { valid: boolean } };
    expect(engageData.validation.valid).toBe(true);
    expect(applyChangeSet(engageData.changeSetId).ok).toBe(true);
    expect(
      loadStoryPack(projectDir).plot.nodes.find((n) => n.id === "harbor")!.outcomes.find((o) => o.id === "take_key")!.actions[0],
    ).toEqual({ capability: "core:npc_engage", params: { actorId: "keeper" }, target: "actor" });

    const badEngage = await edit([
      {
        op: "set",
        path: "plot.nodes[id=harbor].outcomes[id=take_key].actions",
        value: [{ capability: "core:npc_engage", params: { actorId: "nobody" }, target: "none" }],
      },
    ]);
    expect(badEngage.ok).toBe(false);
    if (!badEngage.ok) {
      expect(badEngage.error).toContain("validation");
      const details = JSON.stringify(badEngage.details);
      expect(details).toContain("UNKNOWN_ENGAGE_ACTOR");
      expect(details).toContain("ENGAGE_TARGET_MISSING");
    }
  });

  it("rejects invalid schema edits without proposing", async () => {
    const result = await edit([{ op: "set", path: "manifest.id", value: "Bad ID!" }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("schema");
  });

  it("rejects malformed cast capabilities shapes and empty capability ids", async () => {
    const invalidValues: unknown[] = [
      "shop:open_shop",
      [""],
      ["shop:open_shop", ""],
      [123],
      [null],
    ];
    for (const value of invalidValues) {
      const result = await edit([{ op: "set", path: "cast[id=keeper].capabilities", value }]);
      expect(result.ok, JSON.stringify(value)).toBe(false);
      if (result.ok) continue;
      expect(result.error).toContain("schema");
    }
  });

  it("sets, edits and removes cast capabilities with YAML round-trip", async () => {
    const set = await edit([
      {
        op: "set",
        path: "cast[id=keeper].capabilities",
        value: ["shop:open_shop", "cobblemon:heal_party", "cobblemon:spawn_pokemon"],
      },
    ]);
    expect(set.ok, JSON.stringify(set)).toBe(true);
    if (!set.ok) return;
    const setData = set.data as {
      changeSetId: string;
      files: Array<{ path: string; diff: string }>;
      validation: { valid: boolean };
    };
    expect(setData.validation.valid).toBe(true);
    expect(setData.files.map((f) => f.path)).toEqual(["cast.yaml"]);
    expect(setData.files[0]!.diff).toContain("+    - cobblemon:spawn_pokemon");
    expect(applyChangeSet(setData.changeSetId).ok).toBe(true);
    expect(loadStoryPack(projectDir).cast.find((c) => c.id === "keeper")!.capabilities).toEqual([
      "shop:open_shop",
      "cobblemon:heal_party",
      "cobblemon:spawn_pokemon",
    ]);
    expect(readFileSync(join(projectDir, "cast.yaml"), "utf8")).toContain("cobblemon:spawn_pokemon");

    const insert = await edit([
      { op: "insert", path: "cast[id=keeper].capabilities", value: "core:item_grant" },
      { op: "remove", path: "cast[id=keeper].capabilities[2]" },
    ]);
    expect(insert.ok, JSON.stringify(insert)).toBe(true);
    if (!insert.ok) return;
    const applied = applyChangeSet((insert.data as { changeSetId: string }).changeSetId);
    expect(applied.ok).toBe(true);
    expect(loadStoryPack(projectDir).cast.find((c) => c.id === "keeper")!.capabilities).toEqual([
      "shop:open_shop",
      "cobblemon:heal_party",
      "core:item_grant",
    ]);

    const remove = await edit([{ op: "remove", path: "cast[id=lamplighter].capabilities" }]);
    expect(remove.ok, JSON.stringify(remove)).toBe(true);
    if (!remove.ok) return;
    expect(applyChangeSet((remove.data as { changeSetId: string }).changeSetId).ok).toBe(true);
    const pack = loadStoryPack(projectDir);
    expect(pack.cast.find((c) => c.id === "lamplighter")!.capabilities).toBeUndefined();
    expect(readFileSync(join(projectDir, "cast.yaml"), "utf8")).not.toContain(
      "    - cobblemon:heal_party\n- id: lamplighter",
    );
  });

  it("rejects edits that break story validation without proposing", async () => {
    const result = await edit([{ op: "set", path: "plot.nodes[id=harbor].outcomes[id=take_key].nextNodeIds", value: ["missing_node"] }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("validation");
  });

  it("reports a no-op proposal when the value is already set", async () => {
    const result = await edit([{ op: "set", path: "manifest.title", value: "Lanternwick" }]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as { noop: boolean; changeSetId: string | null; files: unknown[] };
    expect(data.noop).toBe(true);
    expect(data.changeSetId).toBeNull();
    expect(data.files).toEqual([]);
  });

  it("fails the apply when a file changed after proposing", async () => {
    const result = await edit([{ op: "set", path: "manifest.title", value: "Stale attempt" }]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const id = (result.data as { changeSetId: string }).changeSetId;
    const manifestPath = join(projectDir, "manifest.yaml");
    const original = readFileSync(manifestPath, "utf8");
    const external = original.replace("version: 1.0.0", "version: 1.0.1");
    if (external === original) throw new Error("fixture did not contain expected version line");
    // Simulate external change.
    await import("node:fs").then((fs) => fs.writeFileSync(manifestPath, external));
    const applied = applyChangeSet(id);
    expect(applied.ok).toBe(false);
    expect(readFileSync(manifestPath, "utf8")).toBe(external);
  });
});
