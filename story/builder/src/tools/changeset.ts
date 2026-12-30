import { resolve } from "node:path";
import { z } from "zod";
import {
  applyChangeSet,
  listPendingChangeSets,
  loadPendingChangeSet,
} from "../changeset.js";
import { registerTool } from "../registry.js";

registerTool({
  name: "changeset.apply",
  description:
    "Apply a previously proposed change set atomically after verifying base file hashes.",
  readOnly: false,
  positional: ["changeSetId"],
  input: z.object({ changeSetId: z.string().min(1) }),
  handler: (input) => {
    const result = applyChangeSet(input.changeSetId);
    if (!result.ok) {
      return { ok: false, error: result.error, ...(result.details ? { details: result.details } : {}) };
    }
    return { ok: true, data: result.data };
  },
});

registerTool({
  name: "changeset.list",
  description: "List pending change sets (optionally for one project root).",
  readOnly: true,
  input: z.object({ project: z.string().min(1).optional() }),
  handler: (input, ctx) => {
    const root = input.project ? resolve(ctx.cwd, input.project) : undefined;
    return { ok: true, data: { changeSets: listPendingChangeSets(root) } };
  },
});

registerTool({
  name: "changeset.show",
  description: "Show a pending change set including full diffs.",
  readOnly: true,
  positional: ["changeSetId"],
  input: z.object({ changeSetId: z.string().min(1) }),
  handler: (input) => {
    const pending = loadPendingChangeSet(input.changeSetId);
    if (!pending) return { ok: false, error: `Unknown or expired change set '${input.changeSetId}'` };
    return {
      ok: true,
      data: {
        changeSetId: pending.id,
        root: pending.root,
        description: pending.description,
        createdAt: pending.createdAt,
        metadata: pending.metadata,
        files: pending.files.map(({ before: _b, after: _a, ...summary }) => summary),
      },
    };
  },
});
