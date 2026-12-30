import { resolve } from "node:path";
import { z } from "zod";
import {
  buildProjectCapabilities,
  capabilityCatalogSummary,
  listCapabilityCatalog,
} from "../capabilities.js";
import { isBuilderProject, loadProject } from "../project.js";
import { ProjectRefInput, registerTool, type ToolContext, type ToolResult } from "../registry.js";

registerTool({
  name: "capabilities.show",
  description:
    "Read-only central capability policy catalog (classes, emitters, approval rules, requirements, setup, params, budgets) plus effective per-cast allowed/offered capabilities and setup issues for a project. Optionally filter cast members with `npc`.",
  readOnly: true,
  input: ProjectRefInput.extend({
    npc: z
      .string()
      .min(1)
      .optional()
      .describe("Filter project cast output to one cast member id."),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    const catalog = capabilityCatalogSummary();
    const projectDir = input.project ? resolve(ctx.cwd, input.project) : ctx.cwd;
    const hasProject = input.project !== undefined || isBuilderProject(ctx.cwd);

    if (!hasProject) {
      if (input.npc !== undefined) {
        return {
          ok: false,
          error: "The 'npc' filter requires a builder project (pass `project` or run inside one)",
        };
      }
      return {
        ok: true,
        data: {
          ...catalog,
          project: null,
        },
      };
    }

    let project;
    try {
      project = loadProject(projectDir);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    let report;
    try {
      report = buildProjectCapabilities(
        project.pack,
        input.npc !== undefined ? { npc: input.npc } : {},
      );
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    return {
      ok: true,
      data: {
        ...catalog,
        policies: listCapabilityCatalog(),
        project: report,
      },
    };
  },
});
