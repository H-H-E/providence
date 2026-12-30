import { resolve } from "node:path";
import { z } from "zod";
import { compileMapConfig } from "@providence/story/tools/map-tools";
import { proposeChangeSet } from "../changeset.js";
import { loadProject } from "../project.js";
import { ProjectRefInput, registerTool, type ToolContext, type ToolResult } from "../registry.js";
import { buildMapLayout } from "../world/layout.js";
import { buildSpawnModel, simulateSpawns, validateSpawnModel } from "../world/spawn.js";
import { renderMapSvg } from "../world/svg.js";

const MAP_CONFIG_PATH = "generated/map-config.json";
const MAP_LAYOUT_PATH = "generated/map/layout.json";
const MAP_SVG_PATH = "generated/map/preview.svg";

function projectDir(input: { project?: string }, ctx: ToolContext): string {
  return input.project ? resolve(ctx.cwd, input.project) : ctx.cwd;
}

registerTool({
  name: "map.compile",
  description:
    "Compile the project's zones, shapes, staging hints and map settings with the GSE compileMapConfig and propose writing generated/map-config.json.",
  readOnly: false,
  input: ProjectRefInput,
  handler: (input, ctx): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      const config = compileMapConfig(project.pack);
      const content = `${JSON.stringify(config, null, 2)}\n`;
      const summary = proposeChangeSet({
        root: project.root,
        description: "Compile map config to generated/map-config.json",
        mutations: [{ path: MAP_CONFIG_PATH, content }],
        metadata: { tool: "map.compile", packId: project.pack.manifest.id },
      });
      return {
        ok: true,
        data: {
          ...summary,
          path: MAP_CONFIG_PATH,
          config,
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "map.layout",
  description:
    "Build the deterministic top-down map layout JSON (zones, waypoints, plot connections, acts, zone availability) and propose writing generated/map/layout.json.",
  readOnly: false,
  input: ProjectRefInput,
  handler: (input, ctx): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      const layout = buildMapLayout(project.pack);
      const content = `${JSON.stringify(layout, null, 2)}\n`;
      const summary = proposeChangeSet({
        root: project.root,
        description: "Write deterministic map layout to generated/map/layout.json",
        mutations: [{ path: MAP_LAYOUT_PATH, content }],
        metadata: { tool: "map.layout", packId: project.pack.manifest.id },
      });
      return {
        ok: true,
        data: {
          ...summary,
          path: MAP_LAYOUT_PATH,
          layout,
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "map.svg",
  description:
    "Render the deterministic SVG map preview (zone shapes, patrol waypoints, plot transitions, act-availability legend) and propose writing generated/map/preview.svg.",
  readOnly: false,
  input: ProjectRefInput,
  handler: (input, ctx): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      const svg = renderMapSvg(project.pack);
      const summary = proposeChangeSet({
        root: project.root,
        description: "Write deterministic SVG map preview to generated/map/preview.svg",
        mutations: [{ path: MAP_SVG_PATH, content: svg }],
        metadata: { tool: "map.svg", packId: project.pack.manifest.id },
      });
      return {
        ok: true,
        data: {
          ...summary,
          path: MAP_SVG_PATH,
          svg,
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "spawn.show",
  description:
    "Show the effective NPC spawn model per cast member (home zone rule, movement mode, active acts, allowed movement modes, patrol waypoints, caps) and map settings summary.",
  readOnly: true,
  input: ProjectRefInput,
  handler: (input, ctx): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      return { ok: true, data: buildSpawnModel(project.pack) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "spawn.validate",
  description:
    "Validate NPC spawn authoring: zone rule refs, caps, movement modes, patrol waypoints, activeInActs, staging hints and missing rules.",
  readOnly: true,
  input: ProjectRefInput,
  handler: (input, ctx): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      return { ok: true, data: validateSpawnModel(project.pack) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "spawn.simulate",
  description:
    "Simulate deterministic NPC spawns per act (home zones, movement/act rules, caps, anchor resolution, NpcManager jitter, patrol waypoints) without touching the world.",
  readOnly: true,
  input: ProjectRefInput.extend({
    acts: z
      .array(z.number().int().min(1))
      .optional()
      .describe("Acts to simulate (defaults to every act present in plot nodes, sorted)."),
  }),
  handler: (input, ctx): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      return { ok: true, data: simulateSpawns(project.pack, input.acts) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});
