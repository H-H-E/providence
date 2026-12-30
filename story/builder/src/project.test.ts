import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadStoryPack } from "@providence/story/schema/story-pack";
import { validateStoryPack } from "@providence/story/validator/validate-pack";
import "./tools.js";
import { applyChangeSet } from "./changeset.js";
import { loadProject } from "./project.js";
import { runTool } from "./registry.js";

const wayhousePath = resolve(import.meta.dirname, "../../packs/wayhouse.yaml");
let workdir: string;
let stateDir: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-work-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
});

afterEach(() => {
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("project init", () => {
  it("proposes and applies the starter project, which loads and validates", async () => {
    const proposed = await runTool(
      "project.init",
      { id: "lanternwick", dir: join(workdir, "lanternwick"), title: "Lanternwick Test" },
      { cwd: workdir },
    );
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    const data = proposed.data as { changeSetId: string; noop: boolean; files: unknown[] };
    expect(data.noop).toBe(false);
    expect(existsSync(join(workdir, "lanternwick", "manifest.yaml"))).toBe(false);

    const applied = applyChangeSet(data.changeSetId);
    expect(applied.ok).toBe(true);

    const project = loadProject(join(workdir, "lanternwick"));
    expect(project.validation.valid).toBe(true);
    expect(project.validation.errors).toEqual([]);
    expect(project.pack.manifest.id).toBe("lanternwick");
    expect(project.pack.manifest.title).toBe("Lanternwick Test");
    expect(project.pack.leads.length).toBe(1);
    expect(project.pack.map?.npcSpawning.zoneRules.length).toBe(2);
    for (const file of [
      "builder.yaml",
      "manifest.yaml",
      "bounds.yaml",
      "zones.yaml",
      "cast.yaml",
      "leads.yaml",
      "plot.yaml",
      "map.yaml",
      "shops.yaml",
      "recipes.yaml",
      "packwiz/pack.toml",
      "packwiz/index.toml",
    ]) {
      expect(existsSync(join(workdir, "lanternwick", file)), file).toBe(true);
    }
    const toml = readFileSync(join(workdir, "lanternwick", "packwiz/pack.toml"), "utf8");
    expect(toml).toContain('pack-format = "packwiz:1.1.0"');
    expect(toml).toContain('minecraft = "1.21.1"');
  });

  it("refuses an existing target directory", async () => {
    const dir = join(workdir, "taken");
    const first = await runTool("project.init", { id: "taken", dir }, { cwd: workdir });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    applyChangeSet((first.data as { changeSetId: string }).changeSetId);
    const second = await runTool("project.init", { id: "taken", dir }, { cwd: workdir });
    expect(second.ok).toBe(false);
  });
});

describe("project import", () => {
  it("expands wayhouse.yaml into a modular project that matches the single-file pack", async () => {
    const dir = join(workdir, "wayhouse-project");
    const proposed = await runTool(
      "project.import",
      { file: wayhousePath, dir },
      { cwd: workdir },
    );
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    const data = proposed.data as { changeSetId: string; valid: boolean };
    expect(data.valid).toBe(true);
    expect(applyChangeSet(data.changeSetId).ok).toBe(true);

    const single = loadStoryPack(wayhousePath);
    const project = loadProject(dir);
    expect(project.pack).toEqual(single);
    expect(project.validation).toEqual(validateStoryPack(single));
    expect(project.pack.leads.length).toBeGreaterThan(0);
    expect(existsSync(join(dir, "leads.yaml"))).toBe(true);
    expect(existsSync(join(dir, "builder.yaml"))).toBe(true);
    expect(existsSync(join(dir, "packwiz/pack.toml"))).toBe(true);
  });
});

describe("validate tool", () => {
  it("returns validation and audit summary for a project", async () => {
    const dir = join(workdir, "starter");
    const proposed = await runTool("project.init", { id: "starter", dir }, { cwd: workdir });
    if (!proposed.ok) throw new Error("init failed");
    applyChangeSet((proposed.data as { changeSetId: string }).changeSetId);
    const result = await runTool("validate", { project: dir }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as { valid: boolean; audit: { summary: { errors: number } } };
    expect(data.valid).toBe(true);
    expect(data.audit.summary.errors).toBe(0);
  });
});
