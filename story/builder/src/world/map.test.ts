import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StoryPackSchema, loadStoryPack, type StoryPack } from "@providence/story/schema/story-pack";
import { compileMapConfig } from "@providence/story/tools/map-tools";
import { buildStarterPack } from "../starter.js";
import "../tools.js";
import "../tools/world.js";
import { applyChangeSet } from "../changeset.js";
import { loadProject } from "../project.js";
import { runTool } from "../registry.js";
import { buildMapLayout, stagingHintPlaceholderCenter } from "./layout.js";
import { escapeXml, renderMapSvg } from "./svg.js";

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

async function runOk(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await runTool(name, input, { cwd: workdir });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(result.error);
  return result.data as Record<string, unknown>;
}

function mutatedPack(mutator: (pack: StoryPack) => void): StoryPack {
  const pack = structuredClone(buildStarterPack({ id: "fixture" }));
  mutator(pack);
  return StoryPackSchema.parse(pack);
}

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-map-"));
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

describe("map.compile", () => {
  it("proposes generated/map-config.json whose contents deep-equal compileMapConfig(pack)", async () => {
    const before = existsSync(join(projectDir, "generated/map-config.json"));
    expect(before).toBe(false);

    const data = await runOk("map.compile", { project: projectDir });
    const config = data.config as ReturnType<typeof compileMapConfig>;
    const expected = compileMapConfig(loadStoryPack(projectDir));
    expect(config).toEqual(expected);
    expect(config.storyId).toBe("lanternwick");
    expect(config.zones.map((z) => z.id)).toEqual(["harbor", "lighthouse", "market"]);

    const files = data.files as Array<{ path: string; action: string }>;
    expect(files.map((f) => f.path)).toEqual(["generated/map-config.json"]);
    expect(files[0]!.action).toBe("create");
    expect(existsSync(join(projectDir, "generated/map-config.json"))).toBe(false);

    const applied = applyChangeSet(data.changeSetId as string);
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    const written = readFileSync(join(projectDir, "generated/map-config.json"), "utf8");
    expect(written).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(JSON.parse(written)).toEqual(expected);

    // Project stays valid after applying the generated file.
    const project = loadProject(projectDir);
    expect(project.validation.valid).toBe(true);
    expect(project.validation.errors).toEqual([]);

    // Re-running is a byte-identical no-op.
    const again = await runOk("map.compile", { project: projectDir });
    expect(again.noop).toBe(true);
    expect(again.changeSetId).toBeNull();
  });
});

describe("map.layout", () => {
  it("derives zones, waypoints, connections, acts and zone availability deterministically", () => {
    const pack = buildStarterPack({ id: "fixture" });
    const layout = buildMapLayout(pack);

    expect(layout.storyId).toBe("fixture");
    expect(layout.zones.map((z) => z.id)).toEqual(["harbor", "lighthouse", "market"]);

    const harbor = layout.zones.find((z) => z.id === "harbor")!;
    expect(harbor.shapeKind).toBe("box");
    expect(harbor.center).toEqual({ x: 20, y: 70, z: 20 });
    expect(harbor.radius).toBe(20);
    expect(harbor.anchorKind).toBe("shape");

    const lighthouse = layout.zones.find((z) => z.id === "lighthouse")!;
    expect(lighthouse.shapeKind).toBe("sphere");
    expect(lighthouse.center).toEqual({ x: 120, y: 64, z: -30 });
    expect(lighthouse.radius).toBe(16);

    const market = layout.zones.find((z) => z.id === "market")!;
    expect(market.shapeKind).toBe("none");
    expect(market.anchorKind).toBe("staging_hint_placeholder");
    expect(market.center).toEqual(stagingHintPlaceholderCenter("market"));
    expect(market.radius).toBe(18);

    expect(layout.waypoints).toEqual([
      { zoneId: "lighthouse", index: 0, x: 120, y: 64, z: -30 },
      { zoneId: "lighthouse", index: 1, x: 132, y: 64, z: -20 },
    ]);

    expect(layout.connections).toEqual([
      { from: "harbor", to: "lighthouse", via: "harbor.take_key" },
    ]);

    expect(layout.acts).toEqual([
      { act: 1, nodeIds: ["harbor"], zoneIds: ["harbor", "lighthouse"] },
      { act: 2, nodeIds: ["lighthouse"], zoneIds: ["harbor", "lighthouse"] },
    ]);

    expect(layout.zoneAvailability).toEqual({
      harbor: [1, 2],
      lighthouse: [1, 2],
      market: [],
    });
  });

  it("uses Java integer division for box centers and radii", () => {
    const pack = mutatedPack((p) => {
      const harbor = p.zones.find((z) => z.id === "harbor")!;
      harbor.shape = { kind: "box", minX: 0, minY: 0, minZ: 0, maxX: 41, maxY: 5, maxZ: 43 };
    });
    const harbor = buildMapLayout(pack).zones.find((z) => z.id === "harbor")!;
    expect(harbor.center).toEqual({ x: 20, y: 2, z: 21 });
    expect(harbor.radius).toBe(21);
  });

  it("is byte-identical across repeated builds and writes generated/map/layout.json", async () => {
    const pack = buildStarterPack({ id: "fixture" });
    const first = JSON.stringify(buildMapLayout(pack), null, 2);
    const second = JSON.stringify(buildMapLayout(buildStarterPack({ id: "fixture" })), null, 2);
    expect(first).toBe(second);

    const data = await runOk("map.layout", { project: projectDir });
    const applied = applyChangeSet(data.changeSetId as string);
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    const written = readFileSync(join(projectDir, "generated/map/layout.json"), "utf8");
    expect(written).toBe(`${JSON.stringify(buildMapLayout(loadStoryPack(projectDir)), null, 2)}\n`);

    const again = await runOk("map.layout", { project: projectDir });
    expect(again.noop).toBe(true);
    expect(again.changeSetId).toBeNull();

    const project = loadProject(projectDir);
    expect(project.validation.valid).toBe(true);
  });
});

describe("map.svg", () => {
  it("renders shapes, waypoints, connections, legend and act availability", () => {
    const svg = renderMapSvg(buildStarterPack({ id: "fixture" }));
    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(svg).toContain("<svg ");
    expect(svg).toContain('class="zone zone-box" data-zone="harbor"');
    expect(svg).toContain('class="zone zone-sphere" data-zone="lighthouse"');
    expect(svg).toContain('class="zone zone-shapeless" data-zone="market"');
    expect(svg).toContain('fill="url(#shapeless-grid)"');
    expect(svg).toContain('class="waypoint" data-zone="lighthouse" data-index="0"');
    expect(svg).toContain('class="waypoint" data-zone="lighthouse" data-index="1"');
    expect(svg).toContain('class="connection" data-from="harbor" data-to="lighthouse" data-via="harbor.take_key"');
    expect(svg).toContain('<g id="legend"');
    expect(svg).toContain("Act availability");
    expect(svg).toContain("harbor: acts 1, 2");
    expect(svg).toContain("lighthouse: acts 1, 2");
    expect(svg).toContain("market: no acts");
    expect(svg).not.toContain("NaN");
    expect(svg).not.toContain("undefined");
    expect(svg.endsWith("</svg>\n")).toBe(true);
  });

  it("is byte-deterministic across repeated renders", () => {
    const first = renderMapSvg(buildStarterPack({ id: "fixture" }));
    const second = renderMapSvg(buildStarterPack({ id: "fixture" }));
    expect(first).toBe(second);
    expect(renderMapSvg(buildStarterPack({ id: "fixture" }))).toBe(first);
  });

  it("XML-escapes zone labels", () => {
    const pack = mutatedPack((p) => {
      p.zones.find((z) => z.id === "market")!.name = `Rook & <Bell> "Quay" 'Row'`;
    });
    const svg = renderMapSvg(pack);
    expect(escapeXml(`a&b<c>"d"'e'`)).toBe("a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;");
    expect(svg).toContain("Rook &amp; &lt;Bell&gt; &quot;Quay&quot; &apos;Row&apos;");
    expect(svg).not.toContain("<Bell>");
  });

  it("proposes generated/map/preview.svg and is a no-op on re-render", async () => {
    const data = await runOk("map.svg", { project: projectDir });
    const svg = data.svg as string;
    const applied = applyChangeSet(data.changeSetId as string);
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    const written = readFileSync(join(projectDir, "generated/map/preview.svg"), "utf8");
    expect(written).toBe(svg);
    expect(written).toBe(renderMapSvg(loadStoryPack(projectDir)));

    const again = await runOk("map.svg", { project: projectDir });
    expect(again.noop).toBe(true);
    expect(again.changeSetId).toBeNull();

    const project = loadProject(projectDir);
    expect(project.validation.valid).toBe(true);
  });
});
