import { existsSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { z } from "zod";
import { auditStoryPack } from "@providence/story/audit/audit";
import { BuilderConfigSchema } from "../config.js";
import { proposeChangeSet } from "../changeset.js";
import {
  importPackFromFile,
  loadProject,
  projectMutations,
  PACK_FILES,
  validatePack,
} from "../project.js";
import { ProjectRefInput, registerTool, type ToolContext } from "../registry.js";
import { buildStarterPack } from "../starter.js";

function nonEmptyExistingTarget(dir: string): string | null {
  if (!existsSync(dir)) return null;
  if (!statSync(dir).isDirectory()) return `${dir} exists and is not a directory`;
  return null;
}

function proposedFilesSummary(files: Array<{ path: string; content: string | null }>): string[] {
  return files.filter((f) => f.content !== null).map((f) => f.path).sort();
}

registerTool({
  name: "project.init",
  description:
    "Propose a new modular builder project from the starter pack (uses a change set; apply it to write files).",
  readOnly: false,
  positional: ["id"],
  input: z.object({
    id: z.string().regex(/^[a-z0-9_-]+$/, "id must match ^[a-z0-9_-]+$"),
    dir: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    description: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext) => {
    const target = input.dir
      ? resolve(ctx.cwd, input.dir)
      : resolve(ctx.cwd, "story/packs", input.id);
    const targetProblem = nonEmptyExistingTarget(target);
    if (targetProblem) return { ok: false, error: targetProblem };
    // Even if the directory exists it must be empty for a new project.
    if (existsSync(target)) {
      const rel = relative(ctx.cwd, target) || target;
      return {
        ok: false,
        error: `Target directory already exists (${rel}); choose a new path or remove it first`,
      };
    }
    const pack = buildStarterPack({
      id: input.id,
      ...(input.title ? { title: input.title } : {}),
      ...(input.description ? { description: input.description } : {}),
    });
    const validation = validatePack(pack);
    if (!validation.valid) {
      return { ok: false, error: "Starter pack failed validation", details: validation };
    }
    const mutations = projectMutations(pack, BuilderConfigSchema.parse({}));
    const summary = proposeChangeSet({
      root: target,
      description: `Initialize project '${input.id}' from the starter pack`,
      mutations,
      metadata: { tool: "project.init", packId: pack.manifest.id },
    });
    return {
      ok: true,
      data: {
        ...summary,
        valid: validation.valid,
        next: summary.changeSetId
          ? `Apply with: providence-builder changeset apply ${summary.changeSetId}`
          : undefined,
      },
    };
  },
});

registerTool({
  name: "project.import",
  description:
    "Propose converting an existing single-file (or modular) story pack into a modular builder project.",
  readOnly: false,
  positional: ["file"],
  input: z.object({
    file: z.string().min(1),
    dir: z.string().min(1).optional(),
    packwizName: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext) => {
    const file = resolve(ctx.cwd, input.file);
    let pack;
    try {
      pack = importPackFromFile(file);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const target = input.dir
      ? resolve(ctx.cwd, input.dir)
      : resolve(ctx.cwd, "story/packs", pack.manifest.id);
    const existingProblem = nonEmptyExistingTarget(target);
    if (existingProblem) return { ok: false, error: existingProblem };
    if (existsSync(target)) {
      return {
        ok: false,
        error: `Target directory already exists: ${relative(ctx.cwd, target) || target}`,
      };
    }
    const validation = validatePack(pack);
    const config = BuilderConfigSchema.parse({});
    const mutations = projectMutations(pack, config);
    if (input.packwizName) {
      for (const m of mutations) {
        if (m.path === "packwiz/pack.toml" && m.content) {
          m.content = m.content.replace(/^name = ".*"$/m, `name = "${input.packwizName}"`);
        }
      }
    }
    const summary = proposeChangeSet({
      root: target,
      description: `Import legacy pack '${relative(ctx.cwd, file)}' as modular project '${pack.manifest.id}'`,
      mutations,
      metadata: { tool: "project.import", packId: pack.manifest.id, source: file },
    });
    return {
      ok: true,
      data: {
        ...summary,
        packId: pack.manifest.id,
        valid: validation.valid,
        validation,
        files: proposedFilesSummary(mutations),
        next: summary.changeSetId
          ? `Apply with: providence-builder changeset apply ${summary.changeSetId}`
          : undefined,
      },
    };
  },
});

registerTool({
  name: "project.info",
  description: "Show project configuration, pack summary, modular files and validation state.",
  readOnly: true,
  positional: ["project"],
  input: ProjectRefInput,
  handler: (input, ctx: ToolContext) => {
    try {
      const project = loadProject(input.project ? resolve(ctx.cwd, input.project) : ctx.cwd);
      const pack = project.pack;
      return {
        ok: true,
        data: {
          root: project.root,
          packId: pack.manifest.id,
          version: pack.manifest.version,
          title: pack.manifest.title,
          files: project.files,
          expectedFiles: Object.values(PACK_FILES),
          counts: {
            zones: pack.zones.length,
            cast: pack.cast.length,
            leads: pack.leads.length,
            nodes: pack.plot.nodes.length,
          },
          hasMap: pack.map !== undefined,
          hasShops: pack.shops !== undefined,
          hasRecipes: pack.recipes !== undefined,
          config: project.config,
          validation: project.validation,
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "validate",
  description: "Validate the project's story pack (GSE schema + validator) and run the pack audit.",
  readOnly: true,
  positional: ["project"],
  input: ProjectRefInput,
  handler: (input, ctx: ToolContext) => {
    try {
      const project = loadProject(input.project ? resolve(ctx.cwd, input.project) : ctx.cwd);
      const audit = auditStoryPack(project.pack);
      return {
        ok: true,
        data: {
          packId: project.pack.manifest.id,
          valid: project.validation.valid,
          validation: project.validation,
          audit: {
            summary: audit.summary,
            findings: audit.findings,
          },
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});
