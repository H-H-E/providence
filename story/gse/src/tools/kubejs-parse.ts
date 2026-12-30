import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Best-effort parser for KubeJS server recipe scripts (no runtime KubeJS
 * dependency). Recognises the common 1.21.1 recipe calls:
 *   event.shaped(result, [rows], {A: 'item'})
 *   event.shapeless(result, ['item', ...])
 *   event.smelting(result, 'item')
 *   event.smithing(result, template, base, addition)
 *   event.custom({...})
 *   event.remove({...})
 * Anything it cannot understand is reported as a warning.
 */

export interface ParsedKubejsRecipe {
  kind: "shaped" | "shapeless" | "smelting" | "smithing" | "custom";
  recipeId?: string;
  result?: { item: string; count: number };
  pattern?: string[];
  key?: Record<string, string>;
  ingredients?: string[];
  ingredient?: string;
  template?: string;
  base?: string;
  addition?: string;
  file?: string;
  line?: number;
}

export interface ParsedKubejsRemoval {
  filter: string;
  id?: string;
  output?: string;
  input?: string;
  type?: string;
  mod?: string;
  file?: string;
  line?: number;
}

export interface KubejsParseWarning {
  file?: string;
  line?: number;
  message: string;
}

export interface KubejsParseResult {
  recipes: ParsedKubejsRecipe[];
  removals: ParsedKubejsRemoval[];
  warnings: KubejsParseWarning[];
}

/** Hides comments (keeping newlines and string contents) so scans ignore them. */
function maskComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      out.push(ch);
      if (ch === "\\" && next !== undefined) {
        out.push(next);
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out.push(source[i] === "\n" ? "\n" : " ");
        i++;
      }
      if (i < source.length) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) {
    if (source[i] === "\n") line++;
  }
  return line;
}

function findMatchingParen(source: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace--;
    else if (ch === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0 || parts.length > 0) parts.push(tail);
  return parts.filter((p) => p.length > 0);
}

function parseStringLiteral(arg: string): string | null {
  const t = arg.trim();
  if (t.length < 2) return null;
  const q = t[0];
  if ((q !== "'" && q !== '"' && q !== "`") || t[t.length - 1] !== q) return null;
  const inner = t.slice(1, -1);
  if (q === "`" && inner.includes("${")) return null;
  // Reject unescaped same-quote in the middle (would mean two literals/concatenation).
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === q) return null;
  }
  return inner.replace(/\\(['"`\\nt])/g, (_m, c: string) => {
    if (c === "n") return "\n";
    if (c === "t") return "\t";
    return c;
  });
}

function parseNumberLiteral(arg: string): number | null {
  const t = arg.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function parseResultExpression(arg: string): { item: string; count: number } | null {
  const t = arg.trim();
  const lit = parseStringLiteral(t);
  if (lit !== null) {
    const m = /^(\d+)\s*[xX]\s+(.+)$/.exec(lit.trim());
    if (m) return { count: Number(m[1]), item: m[2]!.trim() };
    return { item: lit.trim(), count: 1 };
  }
  const itemOf = /^Item\.of\s*\(([\s\S]*)\)$/.exec(t);
  if (itemOf) {
    const args = splitTopLevel(itemOf[1]!);
    if (args.length < 1) return null;
    const first = parseStringLiteral(args[0]!);
    if (first === null) return null;
    let count = 1;
    if (args.length >= 2) {
      const n = parseNumberLiteral(args[1]!);
      if (n === null) return null;
      count = n;
    }
    const m = /^(\d+)\s*[xX]\s+(.+)$/.exec(first.trim());
    if (m) return { count: Number(m[1]) * count, item: m[2]!.trim() };
    return { item: first.trim(), count };
  }
  return null;
}

function parseStringList(arg: string): string[] | null {
  const t = arg.trim();
  if (!t.startsWith("[") || !t.endsWith("]")) return null;
  const inner = t.slice(1, -1);
  const parts = splitTopLevel(inner);
  const out: string[] = [];
  for (const part of parts) {
    const value = parseStringLiteral(part);
    if (value === null) return null;
    out.push(value);
  }
  return out;
}

function splitKeyValue(entry: string): [string, string] | null {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === ":" && depth === 0) {
      return [entry.slice(0, i).trim(), entry.slice(i + 1).trim()];
    }
  }
  return null;
}

export function parseKeyObject(arg: string): Record<string, string> | null {
  const t = arg.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return null;
  const inner = t.slice(1, -1);
  const parts = splitTopLevel(inner);
  const out: Record<string, string> = {};
  for (const part of parts) {
    const kv = splitKeyValue(part);
    if (!kv) return null;
    let [rawKey, rawValue] = kv;
    let key = parseStringLiteral(rawKey);
    if (key === null) {
      if (/^[A-Za-z_$][\w$]*$/.test(rawKey)) key = rawKey;
      else return null;
    }
    const value = parseStringLiteral(rawValue);
    if (value === null) return null;
    out[key] = value;
  }
  return out;
}

function parseRemoveFilter(arg: string): Omit<ParsedKubejsRemoval, "file" | "line"> | null {
  const t = arg.trim();
  const field = (name: string): string | undefined => {
    const re = new RegExp(`\\b${name}\\s*:\\s*(['"\`])((?:\\\\.|(?!\\1).)*)\\1`);
    const m = re.exec(t);
    return m ? m[2]! : undefined;
  };
  if (!t.startsWith("{") && !t.startsWith("[")) {
    // String or regex filter shorthand.
    const lit = parseStringLiteral(t);
    if (lit !== null) return { filter: t, id: lit };
    return { filter: t };
  }
  return {
    filter: t,
    ...(field("id") ? { id: field("id") } : {}),
    ...(field("output") ? { output: field("output") } : {}),
    ...(field("input") ? { input: field("input") } : {}),
    ...(field("type") ? { type: field("type") } : {}),
    ...(field("mod") ? { mod: field("mod") } : {}),
  };
}

const KNOWN_METHODS = new Set(["shaped", "shapeless", "smelting", "smithing", "custom", "remove"]);
const IGNORED_EVENT_METHODS = new Set([
  "replaceInput",
  "replaceOutput",
  "forEachRecipe",
  "findRecipes",
  "findRecipeIds",
  "countRecipes",
  "printTypes",
  "printExamples",
]);

/** Parses one KubeJS recipe script source string. */
export function parseKubejsRecipeScript(source: string, file?: string): KubejsParseResult {
  const masked = maskComments(source);
  const recipes: ParsedKubejsRecipe[] = [];
  const removals: ParsedKubejsRemoval[] = [];
  const warnings: KubejsParseWarning[] = [];
  const seenCalls = new Set<number>();

  const callRe = /\b([A-Za-z_$][\w$]*)\s*\.\s*(shaped|shapeless|smelting|smithing|custom|remove)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(masked)) !== null) {
    const method = match[2]!;
    const line = lineAt(masked, match.index);
    const open = match.index + match[0].length - 1;
    seenCalls.add(open);
    const close = findMatchingParen(masked, open);
    if (close < 0) {
      warnings.push({ file, line, message: `Unterminated event.${method}( call was skipped.` });
      continue;
    }
    const args = splitTopLevel(masked.slice(open + 1, close));
    // Optional chained .id('ns:path') immediately after the call.
    const chain = /^\s*((?:\.[A-Za-z_$][\w$]*\s*\([^)]*\)\s*)*)/.exec(masked.slice(close + 1, close + 400))?.[1] ?? "";
    const idMatch = /\.\s*id\s*\(([^)]*)\)/.exec(chain);
    const recipeId = idMatch ? parseStringLiteral(idMatch[1]!) : null;

    if (method === "shaped") {
      const result = args[0] ? parseResultExpression(args[0]) : null;
      const pattern = args[1] ? parseStringList(args[1]) : null;
      const key = args[2] ? parseKeyObject(args[2]) : null;
      if (!result || !pattern || !key) {
        warnings.push({ file, line, message: "Could not parse event.shaped call (expected result, pattern array, key object)." });
        continue;
      }
      recipes.push({ kind: "shaped", ...(recipeId ? { recipeId } : {}), result, pattern, key, file, line });
    } else if (method === "shapeless") {
      const result = args[0] ? parseResultExpression(args[0]) : null;
      const ingredients = args[1] ? parseStringList(args[1]) : null;
      if (!result || !ingredients) {
        warnings.push({ file, line, message: "Could not parse event.shapeless call (expected result, ingredient array)." });
        continue;
      }
      recipes.push({ kind: "shapeless", ...(recipeId ? { recipeId } : {}), result, ingredients, file, line });
    } else if (method === "smelting") {
      const result = args[0] ? parseResultExpression(args[0]) : null;
      const ingredient = args[1] ? parseStringLiteral(args[1]) : null;
      if (!result || !ingredient) {
        warnings.push({ file, line, message: "Could not parse event.smelting call (expected result, input item)." });
        continue;
      }
      recipes.push({ kind: "smelting", ...(recipeId ? { recipeId } : {}), result, ingredient, file, line });
    } else if (method === "smithing") {
      const result = args[0] ? parseResultExpression(args[0]) : null;
      const template = args[1] ? parseStringLiteral(args[1]) : null;
      const base = args[2] ? parseStringLiteral(args[2]) : null;
      const addition = args[3] ? parseStringLiteral(args[3]) : null;
      if (!result || !template || !base || !addition) {
        warnings.push({ file, line, message: "Could not parse event.smithing call (expected result, template, base, addition)." });
        continue;
      }
      recipes.push({ kind: "smithing", ...(recipeId ? { recipeId } : {}), result, template, base, addition, file, line });
    } else if (method === "custom") {
      recipes.push({ kind: "custom", ...(recipeId ? { recipeId } : {}), file, line });
    } else if (method === "remove") {
      const filter = args[0] !== undefined ? parseRemoveFilter(args[0]) : null;
      if (!filter) {
        warnings.push({ file, line, message: "Could not parse event.remove call." });
        continue;
      }
      removals.push({ ...filter, file, line });
    }
    if (chain.includes(".stage(")) {
      warnings.push({
        file,
        line,
        message: "event.stage(...) is not supported by KubeJS 1.21.1 (recipe stages throw); ignored.",
      });
    }
  }

  // Warn about unsupported direct event calls we did not handle.
  const otherRe = /\bevent\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = otherRe.exec(masked)) !== null) {
    const method = match[1]!;
    const open = match.index + match[0].length - 1;
    if (KNOWN_METHODS.has(method) || IGNORED_EVENT_METHODS.has(method)) continue;
    if (seenCalls.has(open)) continue;
    warnings.push({
      file,
      line: lineAt(masked, match.index),
      message: `Unsupported recipe event call 'event.${method}(...)' was skipped.`,
    });
  }

  return { recipes, removals, warnings };
}

function collectJsFiles(dir: string): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".js")) files.push(full);
    }
  };
  walk(dir);
  return files.sort();
}

/**
 * Parses all `server_scripts/**\/*.js` files under `dir` (accepts either the
 * kubejs root or a server_scripts directory).
 */
export function parseKubejsServerScripts(dir: string): KubejsParseResult {
  const recipes: ParsedKubejsRecipe[] = [];
  const removals: ParsedKubejsRemoval[] = [];
  const warnings: KubejsParseWarning[] = [];
  if (!existsSync(dir)) {
    return { recipes, removals, warnings: [{ message: `KubeJS scripts path not found: ${dir}` }] };
  }
  let scriptsDir = dir;
  const nested = join(dir, "server_scripts");
  if (statSync(dir).isDirectory() && existsSync(nested) && statSync(nested).isDirectory()) {
    scriptsDir = nested;
  }
  if (!statSync(scriptsDir).isDirectory()) {
    return { recipes, removals, warnings: [{ message: `KubeJS scripts path is not a directory: ${dir}` }] };
  }
  for (const file of collectJsFiles(scriptsDir)) {
    const parsed = parseKubejsRecipeScript(readFileSync(file, "utf8"), file);
    recipes.push(...parsed.recipes);
    removals.push(...parsed.removals);
    warnings.push(...parsed.warnings);
  }
  return { recipes, removals, warnings };
}
