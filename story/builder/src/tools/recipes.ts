import { existsSync, readdirSync, type Dirent } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { proposeChangeSet, type FileMutation } from "../changeset.js";
import { applyEditOps, firstPathKey, type EditOp } from "../path.js";
import { loadProject } from "../project.js";
import { ProjectRefInput, registerTool, type ToolContext, type ToolResult } from "../registry.js";
import {
  compilePackOps,
  compileStoryRecipes,
  GENERATED_DATAPACK_PREFIX,
  GENERATED_STORY_RECIPES_PREFIX,
  MANAGED_KUBEJS_SCRIPT,
  type StoryRecipesTarget,
} from "../recipes/compile.js";
import {
  PACKOPS_FILE,
  emptyPackOps,
  isLootOp,
  isTagOp,
  readPackOpsFile,
  serializePackOps,
  validatePackOps,
  type PackOp,
} from "../recipes/schema.js";

const EditOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("set"),
    path: z.string().min(1),
    value: z.unknown().refine((v) => v !== undefined, "value is required"),
  }),
  z.object({ op: z.literal("remove"), path: z.string().min(1) }),
  z.object({
    op: z.literal("insert"),
    path: z.string().min(1),
    value: z.unknown().refine((v) => v !== undefined, "value is required"),
    index: z.number().int().min(0).optional(),
  }),
]);

function projectDirOf(input: { project?: string }, ctx: ToolContext): string {
  return input.project ? resolve(ctx.cwd, input.project) : ctx.cwd;
}

function walkFiles(dirAbs: string, relBase: string, out: string[]): void {
  let entries: Dirent<string>[];
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = `${relBase}/${entry.name}`;
    if (entry.isDirectory()) walkFiles(join(dirAbs, entry.name), rel, out);
    else if (entry.isFile()) out.push(rel);
  }
}

/** Lists project-relative files under `relativeDir` (POSIX separators), sorted. */
export function listProjectFiles(projectRoot: string, relativeDir: string): string[] {
  const dirAbs = join(projectRoot, relativeDir);
  if (!existsSync(dirAbs)) return [];
  const out: string[] = [];
  walkFiles(dirAbs, relativeDir, out);
  return out.sort();
}

function countPackOps(ops: PackOp[]) {
  let add = 0;
  let override = 0;
  let remove = 0;
  let tags = 0;
  let loot = 0;
  let custom = 0;
  for (const op of ops) {
    if (op.op === "add" || op.op === "override") {
      if (op.type === "custom") custom++;
      if (op.op === "add") add++;
      else override++;
    } else if (op.op === "remove") {
      remove++;
    } else if (isTagOp(op)) {
      tags++;
    } else if (isLootOp(op)) {
      loot++;
    }
  }
  const datapack = add + override - custom + tags + loot;
  const kubejs = remove + custom;
  return {
    total: ops.length,
    add,
    override,
    remove,
    tags,
    loot,
    datapack,
    kubejs,
  };
}

registerTool({
  name: "recipes.show",
  description:
    "Read the project's packops.yaml (builder recipe/system operations) with op counts; returns an empty schema:1 document when the file does not exist.",
  readOnly: true,
  positional: ["project"],
  input: ProjectRefInput,
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const project = loadProject(projectDirOf(input, ctx));
      const loaded = readPackOpsFile(project.root);
      const validated = validatePackOps(loaded.raw);
      if (!validated.ok) {
        return {
          ok: false,
          error: `Invalid ${PACKOPS_FILE}: ${validated.error}`,
          details: validated.issues,
        };
      }
      return {
        ok: true,
        data: {
          packId: project.pack.manifest.id,
          file: PACKOPS_FILE,
          exists: loaded.exists,
          packOps: validated.data,
          counts: countPackOps(validated.data.ops),
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "recipes.edit",
  description:
    "Propose edits to packops.yaml as a validated change set. Paths address the packops document, e.g. `ops` (insert an op), `ops[0].id`, `schema`. Ops: set, remove, insert.",
  readOnly: false,
  positional: ["project"],
  input: ProjectRefInput.extend({
    ops: z.array(EditOpSchema).min(1),
    description: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    let project;
    try {
      project = loadProject(projectDirOf(input, ctx));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    for (const op of input.ops) {
      let key: string;
      try {
        key = firstPathKey(op.path);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (key !== "schema" && key !== "ops") {
        return {
          ok: false,
          error: `Unknown packops field '${key}' (allowed: schema, ops)`,
        };
      }
    }

    const loaded = readPackOpsFile(project.root);
    const current = validatePackOps(loaded.raw);
    if (!current.ok) {
      return {
        ok: false,
        error: `Existing ${PACKOPS_FILE} is invalid: ${current.error}`,
        details: current.issues,
      };
    }

    let candidate: unknown;
    try {
      candidate = applyEditOps(current.data, input.ops as EditOp[]);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const validated = validatePackOps(candidate);
    if (!validated.ok) {
      return {
        ok: false,
        error: `Edited packops failed schema validation: ${validated.error}`,
        details: validated.issues,
      };
    }

    const content = serializePackOps(validated.data);
    const mutations: FileMutation[] = [{ path: PACKOPS_FILE, content }];
    const summary = proposeChangeSet({
      root: project.root,
      description:
        input.description ??
        `recipes.edit (${input.ops.map((o) => `${o.op} ${o.path}`).join(", ")})`,
      mutations,
      metadata: { tool: "recipes.edit", packId: project.pack.manifest.id },
    });
    return {
      ok: true,
      data: {
        ...summary,
        packId: project.pack.manifest.id,
        packOps: validated.data,
        counts: countPackOps(validated.data.ops),
      },
    };
  },
});

registerTool({
  name: "recipes.compile",
  description:
    "Compile packops.yaml into a datapack under generated/datapack/ and, only when needed, a managed KubeJS script at kubejs/server_scripts/providence_system.js. Proposes a change set including stale generated-file deletes.",
  readOnly: false,
  positional: ["project"],
  input: ProjectRefInput.extend({
    description: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    let project;
    try {
      project = loadProject(projectDirOf(input, ctx));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const loaded = readPackOpsFile(project.root);
    const validated = validatePackOps(loaded.raw);
    if (!validated.ok) {
      return {
        ok: false,
        error: `Invalid ${PACKOPS_FILE}: ${validated.error}`,
        details: validated.issues,
      };
    }

    const existing = listProjectFiles(project.root, GENERATED_DATAPACK_PREFIX);
    if (existsSync(join(project.root, MANAGED_KUBEJS_SCRIPT))) {
      existing.push(MANAGED_KUBEJS_SCRIPT);
    }

    const compiled = compilePackOps({
      packOps: validated.data,
      packId: project.pack.manifest.id,
      packTitle: project.pack.manifest.title,
      existingFiles: existing,
    });

    const mutations: FileMutation[] = [
      ...Object.entries(compiled.files).map(([path, content]) => ({ path, content })),
      ...compiled.deletes.map((path) => ({ path, content: null })),
    ];
    const summary = proposeChangeSet({
      root: project.root,
      description: input.description ?? "Compile packops.yaml",
      mutations,
      metadata: { tool: "recipes.compile", packId: project.pack.manifest.id },
    });

    return {
      ok: true,
      data: {
        ...summary,
        packId: project.pack.manifest.id,
        exists: loaded.exists,
        generatedFiles: Object.keys(compiled.files),
        deletedFiles: compiled.deletes,
        classification: compiled.classification,
        warnings: compiled.warnings,
        counts: compiled.counts,
      },
    };
  },
});

registerTool({
  name: "recipes.build",
  description:
    "Compile the story pack's recipes: block for a target (datapack or kubejs) into generated/story-recipes/<target>/ as a change set.",
  readOnly: false,
  positional: ["target"],
  input: ProjectRefInput.extend({
    target: z.enum(["datapack", "kubejs"]).default("datapack"),
    description: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    let project;
    try {
      project = loadProject(projectDirOf(input, ctx));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const target: StoryRecipesTarget = input.target ?? "datapack";
    const prefix = `${GENERATED_STORY_RECIPES_PREFIX}/${target}`;
    const existing = listProjectFiles(project.root, prefix);
    const compiled = compileStoryRecipes(project.pack, target, existing);

    const mutations: FileMutation[] = [
      ...Object.entries(compiled.files).map(([path, content]) => ({ path, content })),
      ...compiled.deletes.map((path) => ({ path, content: null })),
    ];
    const summary = proposeChangeSet({
      root: project.root,
      description: input.description ?? `Build story recipes (${target})`,
      mutations,
      metadata: { tool: "recipes.build", packId: project.pack.manifest.id, target },
    });

    return {
      ok: true,
      data: {
        ...summary,
        packId: project.pack.manifest.id,
        target,
        recipeCount: compiled.recipeCount,
        skipped: compiled.skipped,
        warnings: compiled.warnings,
        generatedFiles: Object.keys(compiled.files),
        deletedFiles: compiled.deletes,
      },
    };
  },
});

// Keep the empty-document helper in this module's public surface for callers/tests.
export { emptyPackOps };
