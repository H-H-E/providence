#!/usr/bin/env node
import { resolve } from "node:path";
import "./tools.js";
import { listTools, runTool, type ToolSpec } from "./registry.js";

interface ParsedCli {
  tool: ToolSpec;
  input: Record<string, unknown>;
}

function printHelp(): void {
  const tools = listTools();
  console.log("providence-builder <tool> [positional...] [--option value ...]");
  console.log("");
  console.log("Agent-first authoring CLI for Providence story packs. Every command mirrors an MCP tool.");
  console.log("Output is JSON on stdout; exit code 0 when ok, 1 otherwise.");
  console.log("");
  const groups = new Map<string, ToolSpec[]>();
  for (const tool of tools) {
    const group = tool.name.split(".")[0]!;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(tool);
  }
  for (const [group, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`${group}:`);
    for (const tool of list) {
      const positional = (tool.positional ?? []).map((p) => `<${p}>`).join(" ");
      const command = tool.name.split(".").join(" ");
      console.log(`  ${command}${positional ? " " + positional : ""}${tool.readOnly ? "  [read-only]" : ""}`);
      console.log(`      ${tool.description}`);
    }
    console.log("");
  }
  console.log("Global options: --cwd <dir>, --input '<json object>'");
  console.log("MCP server: providence-builder mcp [--cwd <dir>] (stdio transport)");
}

function typeNameOf(schema: unknown): string {
  let current = schema as { _def?: Record<string, unknown> } | undefined;
  for (let i = 0; i < 6 && current?._def; i++) {
    const name = current._def.typeName as string | undefined;
    if (name === "ZodOptional" || name === "ZodDefault" || name === "ZodNullable" || name === "ZodReadonly") {
      current = current._def.innerType as { _def?: Record<string, unknown> };
      continue;
    }
    if (name === "ZodEffects") {
      current = current._def.schema as { _def?: Record<string, unknown> };
      continue;
    }
    return name ?? "unknown";
  }
  return "unknown";
}

function fieldSchema(tool: ToolSpec, key: string): unknown {
  const shape = (tool.input as unknown as { shape?: Record<string, unknown> }).shape;
  return shape?.[key];
}

function parseJsonValue(key: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Option --${key} expects JSON`);
  }
}

function coerceValues(tool: ToolSpec, key: string, values: Array<string | true>): unknown {
  const schema = fieldSchema(tool, key);
  if (!schema) throw new Error(`Unknown option --${key} for tool '${tool.name}'`);
  const type = typeNameOf(schema);
  const last = values[values.length - 1];
  if (last === undefined) throw new Error(`Option --${key} expects a value`);
  switch (type) {
    case "ZodNumber": {
      if (last === true) throw new Error(`Option --${key} expects a number`);
      const n = Number(last);
      if (!Number.isFinite(n)) throw new Error(`Option --${key} expects a number`);
      return n;
    }
    case "ZodBoolean": {
      if (last === true) return true;
      if (last === "true") return true;
      if (last === "false") return false;
      throw new Error(`Option --${key} expects true or false`);
    }
    case "ZodArray": {
      const out: unknown[] = [];
      for (const value of values) {
        if (value === true) throw new Error(`Option --${key} expects a value`);
        if (value.startsWith("[") || value.startsWith("{")) {
          const parsed = parseJsonValue(key, value);
          if (Array.isArray(parsed)) out.push(...parsed);
          else out.push(parsed);
        } else {
          out.push(value);
        }
      }
      return out;
    }
    case "ZodObject":
    case "ZodRecord":
    case "ZodUnknown": {
      if (last === true) throw new Error(`Option --${key} expects JSON`);
      if (!last.startsWith("{") && !last.startsWith("[")) {
        return parseJsonValue(key, last);
      }
      return parseJsonValue(key, last);
    }
    default: {
      if (last === true) throw new Error(`Option --${key} expects a value`);
      return last;
    }
  }
}

function parseCli(argv: string[]): ParsedCli | { help: true } {
  // Extract global --cwd early.
  const tokens: string[] = [];
  let cwdOverride: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === "--cwd") {
      cwdOverride = argv[++i];
      continue;
    }
    if (t.startsWith("--cwd=")) {
      cwdOverride = t.slice("--cwd=".length);
      continue;
    }
    tokens.push(t);
  }
  if (tokens.length === 0 || tokens[0] === "--help" || tokens[0] === "-h" || tokens[0] === "help") {
    return { help: true };
  }
  // Accept a dotted tool name as the first token as well as space-separated segments.
  if (tokens.length > 0 && tokens[0]!.includes(".")) {
    const dotted = tokens[0]!;
    if (listTools().some((tool) => tool.name === dotted)) {
      tokens.splice(0, 1, ...dotted.split("."));
    }
  }
  // Match the longest dotted tool name against the leading tokens.
  const tools = listTools();
  const cleaned = tokens.filter((t) => !t.startsWith("--"));
  let matched: { tool: ToolSpec; consumed: number } | null = null;
  for (const tool of tools) {
    const segs = tool.name.split(".");
    if (segs.length > tokens.length) continue;
    if (segs.every((seg, idx) => tokens[idx] === seg)) {
      if (!matched || segs.length > matched.consumed) matched = { tool, consumed: segs.length };
    }
  }
  if (!matched) {
    const cmd = tokens[0] && !tokens[0].startsWith("--") ? tokens[0] : "";
    throw new Error(`Unknown command${cmd ? ` '${cmd}'` : ""}. Run with --help to list tools.`);
  }
  const tool = matched.tool;
  const rest = tokens.slice(matched.consumed);
  const rawFlags = new Map<string, Array<string | true>>();
  const positionals: string[] = [];
  let jsonInput: Record<string, unknown> | undefined;

  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (t === "--help" || t === "-h") return { help: true };
    if (!t.startsWith("--")) {
      positionals.push(t);
      continue;
    }
    let body = t.slice(2);
    let inlineValue: string | undefined;
    const eq = body.indexOf("=");
    if (eq >= 0) {
      inlineValue = body.slice(eq + 1);
      body = body.slice(0, eq);
    }
    if (body === "input" && inlineValue === undefined) {
      const value = rest[++i];
      if (!value) throw new Error("--input expects a JSON object");
      const parsed = parseJsonValue("input", value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("--input expects a JSON object");
      }
      jsonInput = parsed as Record<string, unknown>;
      continue;
    }
    if (body === "input") {
      const parsed = parseJsonValue("input", inlineValue ?? "");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("--input expects a JSON object");
      }
      jsonInput = parsed as Record<string, unknown>;
      continue;
    }
    let negated = false;
    if (body.startsWith("no-")) {
      negated = true;
      body = body.slice(3);
    }
    if (!body) throw new Error(`Invalid option '${t}'`);
    if (inlineValue !== undefined) {
      rawFlags.set(body, [...(rawFlags.get(body) ?? []), inlineValue]);
      continue;
    }
    if (negated) {
      rawFlags.set(body, [...(rawFlags.get(body) ?? []), "false"]);
      continue;
    }
    const schema = fieldSchema(tool, body);
    if (!schema) throw new Error(`Unknown option --${body} for tool '${tool.name}'`);
    const type = typeNameOf(schema);
    if (type === "ZodBoolean") {
      rawFlags.set(body, [...(rawFlags.get(body) ?? []), true]);
      continue;
    }
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      // Boolean literal for non-boolean schemas errors during coercion.
      rawFlags.set(body, [...(rawFlags.get(body) ?? []), true]);
      continue;
    }
    rawFlags.set(body, [...(rawFlags.get(body) ?? []), next]);
    i++;
  }

  const input: Record<string, unknown> = { ...(jsonInput ?? {}) };
  for (const [key, values] of rawFlags) {
    input[key] = coerceValues(tool, key, values);
  }
  const positionalFields = tool.positional ?? [];
  if (positionals.length > positionalFields.length) {
    throw new Error(
      `Too many positional arguments for '${tool.name}' (expected at most ${positionalFields.length})`,
    );
  }
  positionals.forEach((value, idx) => {
    const field = positionalFields[idx]!;
    if (input[field] === undefined) input[field] = value;
  });
  void cwdOverride;
  return { tool, input };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let cwd = process.cwd();
  const cwdIdx = argv.findIndex((t) => t === "--cwd" || t.startsWith("--cwd="));
  if (cwdIdx >= 0) {
    const token = argv[cwdIdx]!;
    const value = token === "--cwd" ? argv[cwdIdx + 1] : token.slice("--cwd=".length);
    if (value) cwd = resolve(cwd, value);
  }
  if (argv[0] === "mcp") {
    if (argv.includes("--help") || argv.includes("-h")) {
      console.log("Usage: providence-builder mcp [--cwd <dir>]\n\nStart the MCP stdio server. Tools mirror the CLI commands; resources expose project docs, schema and reports.");
      return;
    }
    const { startMcpServer } = await import("./mcp/server.js");
    await startMcpServer({ cwd });
    return;
  }
  let parsed: ParsedCli | { help: true };
  try {
    parsed = parseCli(argv);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2));
    process.exitCode = 1;
    return;
  }
  if ("help" in parsed) {
    printHelp();
    return;
  }
  const result = await runTool(parsed.tool.name, parsed.input, { cwd });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

await main();
