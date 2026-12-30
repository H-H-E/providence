import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { RecipeDefSchema } from "@providence/story/schema/story-pack";
import { toYaml } from "../yaml.js";

/** Builder recipe/system ops document that lives beside the story pack files. */
export const PACKOPS_FILE = "packops.yaml";

const ITEM_LOCATION_RE = /^[a-z0-9_.-]+:[a-z0-9_/.-]+$/;

function isValidNamespace(value: string): boolean {
  return /^[a-z0-9_.-]+$/.test(value);
}

function isValidResourcePath(value: string): boolean {
  if (!value || !/^[a-z0-9_./-]+$/.test(value)) return false;
  if (value.startsWith("/") || value.endsWith("/")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * Validates a Minecraft-style resource location. Plain paths are accepted
 * unless `requireNamespace` is set; the caller resolves the default namespace.
 * Rejects uppercase, bad characters and any `..`/empty path segment.
 */
export function isValidResourceId(
  value: string,
  opts: { requireNamespace?: boolean } = {},
): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  const colon = value.indexOf(":");
  if (colon >= 0) {
    if (value.indexOf(":", colon + 1) >= 0) return false;
    return isValidNamespace(value.slice(0, colon)) && isValidResourcePath(value.slice(colon + 1));
  }
  if (opts.requireNamespace) return false;
  return isValidResourcePath(value);
}

export function isValidItemLocation(value: string): boolean {
  return typeof value === "string" && ITEM_LOCATION_RE.test(value) && isValidResourceId(value, { requireNamespace: true });
}

function isValidItemRef(value: string): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  const raw = value.startsWith("#") ? value.slice(1) : value;
  return isValidResourceId(raw, { requireNamespace: true });
}

export const PackOpsResourceIdSchema = z
  .string()
  .min(1)
  .refine((value) => isValidResourceId(value), {
    message: "Expected a resource id like 'namespace:path' (lowercase, no path traversal)",
  });

export const ItemRefSchema = z
  .string()
  .min(1)
  .refine((value) => isValidItemRef(value), {
    message: "Expected an item id like 'minecraft:bread' or a tag reference like '#minecraft:planks'",
  });

const RecipeOpObject = RecipeDefSchema.omit({ id: true })
  .extend({
    op: z.enum(["add", "override"]),
    id: PackOpsResourceIdSchema,
  })
  .strict();

export const RecipeOpSchema = RecipeOpObject.superRefine((op, ctx) => {
  const issue = (path: Array<string | number>, message: string): void => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  };
  const checkItem = (value: unknown, path: Array<string | number>, label: string): void => {
    if (typeof value !== "string" || !isValidItemLocation(value)) {
      issue(path, `Recipe ${label} '${String(value)}' is not a valid item resource location`);
    }
  };

  checkItem(op.result?.item, ["result", "item"], "result item");
  if (op.key) {
    for (const [ch, item] of Object.entries(op.key)) {
      if (ch.length !== 1 || /\s/.test(ch)) {
        issue(["key", ch], `Recipe key '${ch}' must be a single non-space character`);
      }
      checkItem(item, ["key", ch], `key[${ch}]`);
    }
  }
  if (op.ingredient !== undefined) checkItem(op.ingredient, ["ingredient"], "ingredient");
  if (op.base !== undefined) checkItem(op.base, ["base"], "base");
  if (op.template !== undefined) checkItem(op.template, ["template"], "template");
  if (op.addition !== undefined) checkItem(op.addition, ["addition"], "addition");
  if (op.ingredients) {
    op.ingredients.forEach((item, index) => {
      checkItem(item, ["ingredients", index], `ingredients[${index}]`);
    });
  }

  switch (op.type) {
    case "shaped": {
      if (!Array.isArray(op.pattern) || op.pattern.length < 1 || op.pattern.length > 3) {
        issue(["pattern"], "Shaped recipe requires 1-3 pattern rows");
        break;
      }
      if (!op.key || Object.keys(op.key).length === 0) {
        issue(["key"], "Shaped recipe requires a key mapping");
        break;
      }
      op.pattern.forEach((row, rowIndex) => {
        if (typeof row !== "string" || row.length < 1 || row.length > 3) {
          issue(["pattern", rowIndex], `Pattern row ${rowIndex} must be 1-3 characters`);
          return;
        }
        for (const ch of row) {
          if (ch === " ") continue;
          if (!Object.prototype.hasOwnProperty.call(op.key, ch)) {
            issue(["pattern", rowIndex], `Pattern uses '${ch}' which is missing from key`);
          }
        }
      });
      break;
    }
    case "shapeless": {
      if (!Array.isArray(op.ingredients) || op.ingredients.length === 0) {
        issue(["ingredients"], "Shapeless recipe requires a non-empty ingredients list");
      }
      break;
    }
    case "smelting": {
      if (!op.ingredient) issue(["ingredient"], "Smelting recipe requires an ingredient");
      break;
    }
    case "smithing": {
      if (!op.base || !op.addition) {
        issue([], "Smithing recipe requires base and addition item ids");
      }
      break;
    }
    case "custom": {
      const json = op.json;
      if (!json || typeof json !== "object" || typeof (json as Record<string, unknown>).type !== "string") {
        issue(["json"], "Custom recipe requires a json object with a 'type' field");
      }
      break;
    }
    default:
      break;
  }
});
export type RecipeOp = z.infer<typeof RecipeOpSchema>;

export const RemoveOpSchema = z
  .object({
    op: z.literal("remove"),
    id: PackOpsResourceIdSchema,
  })
  .strict();
export type RemoveOp = z.infer<typeof RemoveOpSchema>;

export const TagOpSchema = z
  .object({
    op: z.literal("set"),
    tag: PackOpsResourceIdSchema,
    values: z.array(ItemRefSchema).min(1),
  })
  .strict();
export type TagOp = z.infer<typeof TagOpSchema>;

export const LootOpSchema = z
  .object({
    op: z.literal("set"),
    id: PackOpsResourceIdSchema,
    json: z.record(z.string(), z.unknown()),
  })
  .strict();
export type LootOp = z.infer<typeof LootOpSchema>;

export const PackOpSchema = z.union([RecipeOpSchema, RemoveOpSchema, TagOpSchema, LootOpSchema]);
export type PackOp = z.infer<typeof PackOpSchema>;

export const PackOpsSchema = z
  .object({
    schema: z.literal(1).default(1),
    ops: z.array(PackOpSchema).default([]),
  })
  .strict();
export type PackOps = z.infer<typeof PackOpsSchema>;

export interface PackOpsIssue {
  path: string;
  message: string;
}

export type ValidatePackOpsResult =
  | { ok: true; data: PackOps }
  | { ok: false; error: string; issues: PackOpsIssue[] };

const KNOWN_OPS = new Set(["add", "override", "remove", "set"]);

export function emptyPackOps(): PackOps {
  return { schema: 1, ops: [] };
}

function collectZodIssues(error: z.ZodError): PackOpsIssue[] {
  const flat: PackOpsIssue[] = [];
  for (const issue of error.issues) {
    if (issue.code === z.ZodIssueCode.invalid_union) {
      for (const unionError of issue.unionErrors) flat.push(...collectZodIssues(unionError));
    } else {
      flat.push({ path: issue.path.join("."), message: issue.message });
    }
  }
  const seen = new Set<string>();
  return flat.filter((issue) => {
    const key = `${issue.path}|${issue.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Validates a raw packops document with explicit unknown-op errors. */
export function validatePackOps(raw: unknown): ValidatePackOpsResult {
  const issues: PackOpsIssue[] = [];
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const ops = (raw as Record<string, unknown>).ops;
    if (Array.isArray(ops)) {
      ops.forEach((entry, index) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          issues.push({ path: `ops.${index}`, message: "Each packops entry must be an object" });
          return;
        }
        const op = (entry as Record<string, unknown>).op;
        if (typeof op !== "string" || !KNOWN_OPS.has(op)) {
          issues.push({
            path: `ops.${index}.op`,
            message: `Unknown packops op '${String(op)}' (expected add, override, remove or set)`,
          });
        }
      });
    }
  }
  if (issues.length > 0) {
    return { ok: false, error: issues[0]!.message, issues };
  }
  const parsed = PackOpsSchema.safeParse(raw);
  if (!parsed.success) {
    const zodIssues = collectZodIssues(parsed.error);
    return {
      ok: false,
      error: zodIssues[0]?.message ?? "Invalid packops document",
      issues: zodIssues,
    };
  }
  return { ok: true, data: parsed.data };
}

/** Reads packops.yaml if present; otherwise returns the empty schema:1 document. */
export function readPackOpsFile(projectRoot: string): { exists: boolean; raw: unknown } {
  const file = join(projectRoot, PACKOPS_FILE);
  if (!existsSync(file)) return { exists: false, raw: emptyPackOps() };
  const raw = parseYaml(readFileSync(file, "utf8")) ?? {};
  return { exists: true, raw };
}

export function serializePackOps(packOps: PackOps): string {
  return toYaml(PackOpsSchema.parse(packOps));
}

export function isTagOp(op: PackOp): op is TagOp {
  return op.op === "set" && "tag" in op;
}

export function isLootOp(op: PackOp): op is LootOp {
  return op.op === "set" && "id" in op;
}
