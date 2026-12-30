import { z } from "zod";

export interface ToolContext {
  /** Current working directory for relative paths. */
  cwd: string;
}

export type ToolResult<T = unknown> =
  | { ok: true; data: T; text?: string }
  | { ok: false; error: string; details?: unknown };

export interface ToolSpec<I = unknown, O = unknown> {
  /** Dotted name, e.g. "project.init" (the CLI mirrors this as `project init`). */
  name: string;
  description: string;
  input: z.ZodType<I>;
  readOnly: boolean;
  /** Input fields filled from positional CLI arguments, in order. */
  positional?: string[];
  handler: (input: I, ctx: ToolContext) => Promise<ToolResult<O>> | ToolResult<O>;
}

const registry = new Map<string, ToolSpec>();

export function registerTool<I, O>(spec: ToolSpec<I, O>): ToolSpec<I, O> {
  if (registry.has(spec.name)) throw new Error(`Duplicate builder tool: ${spec.name}`);
  registry.set(spec.name, spec as unknown as ToolSpec);
  return spec;
}

export function listTools(): ToolSpec[] {
  return [...registry.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function getTool(name: string): ToolSpec | undefined {
  return registry.get(name);
}

export interface ToolErrorDetail {
  path: string;
  message: string;
}

export async function runTool(
  name: string,
  rawInput: unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  const tool = registry.get(name);
  if (!tool) return { ok: false, error: `Unknown tool '${name}'` };
  const parsed = tool.input.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const details: ToolErrorDetail[] = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    return { ok: false, error: "Invalid input", details };
  }
  try {
    return await tool.handler(parsed.data, ctx);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Base input accepted by tools that operate on a project directory. */
export const ProjectRefInput = z.object({
  project: z
    .string()
    .min(1)
    .optional()
    .describe("Project directory (defaults to the current directory)."),
});
