import { resolve } from "node:path";
import { z } from "zod";
import { loadProject } from "../project.js";
import {
  ProjectRefInput,
  registerTool,
  type ToolContext,
  type ToolResult,
} from "../registry.js";
import { collectInstanceStatus } from "../mc/status.js";
import { launchDevProject } from "../mc/launch.js";
import { autoOpDevAccount } from "../mc/ops.js";
import { collectWorlds } from "../mc/world.js";

function projectDir(input: { project?: string }, ctx: ToolContext): string {
  return input.project ? resolve(ctx.cwd, input.project) : ctx.cwd;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

registerTool({
  name: "mc.status",
  description:
    "Report PrismLauncher dev instance state (allowlist, paths, running process, latest.log tail). Read-only; never launches the game.",
  readOnly: true,
  positional: ["project"],
  input: ProjectRefInput.extend({
    logLines: z.number().int().min(1).max(500).default(40),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      return {
        ok: true,
        data: collectInstanceStatus(project.config, input.logLines ?? 40),
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

registerTool({
  name: "mc.launch",
  description:
    "Explicitly launch the allowlisted PrismLauncher dev instance (opt-in only; never auto-launched by other tools) and optionally auto-op the local Prism account in the dev world.",
  readOnly: false,
  positional: ["project"],
  input: ProjectRefInput.extend({
    autoOp: z.boolean().optional(),
    dryRun: z.boolean().optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      const data = launchDevProject(project, {
        ...(input.autoOp !== undefined ? { autoOp: input.autoOp } : {}),
        ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
      });
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

registerTool({
  name: "mc.world",
  description:
    "Read-only listing of dev Minecraft worlds with level.dat metadata and Xaero waypoints.",
  readOnly: true,
  positional: ["project"],
  input: ProjectRefInput.extend({
    world: z.string().optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      return { ok: true, data: collectWorlds(project.config, input.world) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

registerTool({
  name: "mc.autoop",
  description:
    "Write the locally signed-in PrismLauncher account into the dev world's ops.json (dev-only, allowlisted instance).",
  readOnly: false,
  positional: ["project"],
  input: ProjectRefInput,
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const project = loadProject(projectDir(input, ctx));
      return { ok: true, data: autoOpDevAccount(project) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});
