import { resolve } from "node:path";
import { z } from "zod";
import { StoryPackSchema, type StoryPack } from "@providence/story/schema/story-pack";
import { validateStoryPack } from "@providence/story/validator/validate-pack";
import { proposeChangeSet } from "../changeset.js";
import { applyEditOps, firstPathKey, getAtPath, type EditOp } from "../path.js";
import { loadProject, packFileContents, PACK_FILES, type PackFileKey } from "../project.js";
import { ProjectRefInput, registerTool, type ToolContext, type ToolResult } from "../registry.js";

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

const TOP_LEVEL_SECTIONS = new Set<string>(Object.keys(PACK_FILES));

registerTool({
  name: "story.show",
  description:
    "Read the project story pack (or one value inside it via a path like `cast[id=keeper]` or `plot.nodes`).",
  readOnly: true,
  input: ProjectRefInput.extend({
    path: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const project = loadProject(input.project ? resolve(ctx.cwd, input.project) : ctx.cwd);
      if (input.path) {
        let value: unknown;
        try {
          value = getAtPath(project.pack, input.path);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        return { ok: true, data: { packId: project.pack.manifest.id, path: input.path, value } };
      }
      return {
        ok: true,
        data: {
          packId: project.pack.manifest.id,
          files: project.files,
          pack: project.pack,
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "story.edit",
  description:
    "Propose story/pack edits as a validated change set. Paths address any section, e.g. `manifest.title`, `cast[id=keeper].agenda`, `cast[id=keeper].capabilities` (set an explicit allowlist array, or remove it), `cast[id=keeper].conversationMode` (`exclusive` or `parallel` per-player conversations), `zones`, `leads`, `plot.nodes[id=harbor].objectives[0].title`, `plot.nodes[id=harbor].entryActions` (e.g. a `core:npc_engage` action), `shops.shops[id=harbor_store].items`, `recipes.prices[\"minecraft:bread\"]`, `map.npcSpawning.zoneRules`. Ops: set, remove, insert (array append/insert).",
  readOnly: false,
  input: ProjectRefInput.extend({
    ops: z.array(EditOpSchema).min(1),
    description: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    const projectDir = input.project ? resolve(ctx.cwd, input.project) : ctx.cwd;
    let project;
    try {
      project = loadProject(projectDir);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const sections = new Set<PackFileKey>();
    for (const op of input.ops) {
      let key: string;
      try {
        key = firstPathKey(op.path);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!TOP_LEVEL_SECTIONS.has(key)) {
        return {
          ok: false,
          error: `Unknown top-level section '${key}' (allowed: ${[...TOP_LEVEL_SECTIONS].join(", ")})`,
        };
      }
      sections.add(key as PackFileKey);
    }

    let edited: StoryPack;
    try {
      const candidate = applyEditOps(project.pack as unknown, input.ops as EditOp[]);
      const parsed = StoryPackSchema.safeParse(candidate);
      if (!parsed.success) {
        return {
          ok: false,
          error: "Edited pack failed schema validation",
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        };
      }
      edited = parsed.data;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const validation = validateStoryPack(edited);
    if (!validation.valid) {
      return {
        ok: false,
        error: "Edited pack failed story validation; nothing was proposed",
        details: validation,
      };
    }

    const contents = packFileContents(edited);
    const mutations = [...sections]
      .sort()
      .map((section) => {
        const file = PACK_FILES[section];
        const content = contents[file];
        return { path: file, content: content === undefined ? null : content };
      });

    const summary = proposeChangeSet({
      root: project.root,
      description: input.description ?? `story.edit (${input.ops.map((o) => `${o.op} ${o.path}`).join(", ")})`,
      mutations,
      metadata: {
        tool: "story.edit",
        packId: edited.manifest.id,
        sections: [...sections].sort(),
      },
    });
    return {
      ok: true,
      data: {
        ...summary,
        packId: edited.manifest.id,
        validation,
      },
    };
  },
});
