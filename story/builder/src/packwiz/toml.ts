/**
 * Minimal native TOML subset parser/writer for the packwiz file formats.
 *
 * Supported TOML features (the subset used by pack.toml, index.toml and
 * mods/*.pw.toml):
 *   - basic (double-quoted) and literal (single-quoted) strings with the
 *     standard escape sequences in basic strings
 *   - booleans and numbers (integers and floats)
 *   - inline arrays of scalar values
 *   - `[table]` and `[a.b]` headers
 *   - `[[array.of.tables]]` headers
 *   - dotted/quoted keys, blank lines and `#` comments
 *
 * Not supported (rejected with a line-numbered error): dates, multiline
 * strings, inline tables, arrays of mixed object/scalar values.
 */

export class TomlParseError extends Error {
  readonly line: number;
  readonly column?: number;

  constructor(message: string, line: number, column?: number) {
    super(`TOML parse error at line ${line}${column !== undefined ? `, column ${column}` : ""}: ${message}`);
    this.name = "TomlParseError";
    this.line = line;
    this.column = column;
  }
}

type TomlTable = Record<string, unknown>;

function isPlainObject(value: unknown): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArrayOfTables(value: unknown): value is TomlTable[] {
  return Array.isArray(value) && value.length > 0 && value.every(isPlainObject);
}

function stripComment(line: string): string {
  let inBasic = false;
  let inLiteral = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inBasic) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inBasic = false;
      }
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
    } else if (ch === "'") {
      inLiteral = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function skipWs(text: string, idx: number): number {
  let i = idx;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  return i;
}

function escapeChar(ch: string, line: number): string {
  switch (ch) {
    case "b":
      return "\b";
    case "t":
      return "\t";
    case "n":
      return "\n";
    case "f":
      return "\f";
    case "r":
      return "\r";
    case '"':
      return '"';
    case "\\":
      return "\\";
    default:
      throw new TomlParseError(`Invalid escape sequence '\\${ch}' in string`, line);
  }
}

function parseBasicStringAt(text: string, start: number, line: number): { value: string; next: number } {
  let i = start + 1;
  let out = "";
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') return { value: out, next: i + 1 };
    if (ch === "\\") {
      i++;
      const esc = text[i];
      if (esc === undefined) throw new TomlParseError("Unterminated escape sequence in string", line);
      if (esc === "u" || esc === "U") {
        const len = esc === "u" ? 4 : 8;
        const hex = text.slice(i + 1, i + 1 + len);
        if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(hex)) {
          throw new TomlParseError(`Invalid unicode escape '\\${esc}${hex}' in string`, line);
        }
        out += String.fromCodePoint(parseInt(hex, 16));
        i += 1 + len;
        continue;
      }
      out += escapeChar(esc, line);
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  throw new TomlParseError("Unterminated basic string", line);
}

function parseLiteralStringAt(text: string, start: number, line: number): { value: string; next: number } {
  const end = text.indexOf("'", start + 1);
  if (end < 0) throw new TomlParseError("Unterminated literal string", line);
  return { value: text.slice(start + 1, end), next: end + 1 };
}

function parseKeyPath(text: string, line: number): string[] {
  const segments: string[] = [];
  let i = 0;
  while (i < text.length) {
    i = skipWs(text, i);
    if (i >= text.length) break;
    const ch = text[i]!;
    if (ch === '"') {
      const parsed = parseBasicStringAt(text, i, line);
      if (!parsed.value) throw new TomlParseError("Empty quoted key", line);
      segments.push(parsed.value);
      i = parsed.next;
    } else if (ch === "'") {
      const parsed = parseLiteralStringAt(text, i, line);
      if (!parsed.value) throw new TomlParseError("Empty quoted key", line);
      segments.push(parsed.value);
      i = parsed.next;
    } else {
      const start = i;
      while (i < text.length && !". \t".includes(text[i]!)) i++;
      const key = text.slice(start, i);
      if (!key) throw new TomlParseError("Empty key segment", line);
      if (!/^[A-Za-z0-9_-]+$/.test(key)) {
        throw new TomlParseError(`Invalid bare key '${key}' (quote keys containing special characters)`, line);
      }
      segments.push(key);
    }
    i = skipWs(text, i);
    if (i < text.length) {
      if (text[i] !== ".") {
        throw new TomlParseError(`Invalid key '${text}': unexpected character '${text[i]}'`, line);
      }
      i++;
      if (skipWs(text, i) >= text.length) {
        throw new TomlParseError(`Invalid key '${text}': trailing dot`, line);
      }
    }
  }
  if (segments.length === 0) throw new TomlParseError("Missing key", line);
  return segments;
}

const NUMBER_RE = /^[+-]?\d(?:_?\d)*(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/;

function parseValueAt(text: string, idx: number, line: number): { value: unknown; next: number } {
  const i = skipWs(text, idx);
  const ch = text[i];
  if (ch === undefined) throw new TomlParseError("Missing value", line);
  if (ch === '"') return parseBasicStringAt(text, i, line);
  if (ch === "'") return parseLiteralStringAt(text, i, line);
  if (ch === "[") {
    const values: unknown[] = [];
    let cursor = i + 1;
    cursor = skipWs(text, cursor);
    if (text[cursor] === "]") return { value: values, next: cursor + 1 };
    for (;;) {
      const parsed = parseValueAt(text, cursor, line);
      values.push(parsed.value);
      cursor = skipWs(text, parsed.next);
      const sep = text[cursor];
      if (sep === ",") {
        cursor = skipWs(text, cursor + 1);
        if (text[cursor] === "]") return { value: values, next: cursor + 1 };
        continue;
      }
      if (sep === "]") return { value: values, next: cursor + 1 };
      throw new TomlParseError(`Expected ',' or ']' in array, found ${sep === undefined ? "end of line" : `'${sep}'`}`, line);
    }
  }
  if (ch === "{") {
    throw new TomlParseError("Inline tables are not supported by the packwiz TOML subset", line);
  }
  const start = i;
  let end = i;
  while (end < text.length && !",] \t".includes(text[end]!)) end++;
  const token = text.slice(start, end);
  if (!token) throw new TomlParseError("Missing value", line);
  if (token === "true") return { value: true, next: end };
  if (token === "false") return { value: false, next: end };
  if (NUMBER_RE.test(token)) {
    const value = Number(token.replace(/_/g, ""));
    if (Number.isFinite(value)) return { value, next: end };
  }
  throw new TomlParseError(
    `Unsupported or invalid value '${token}' (expected a string, boolean, number or inline array)`,
    line,
  );
}

function parseValue(text: string, line: number): unknown {
  const parsed = parseValueAt(text, 0, line);
  const rest = text.slice(parsed.next).trim();
  if (rest.length > 0) {
    throw new TomlParseError(`Unexpected trailing content '${rest}' after value`, line);
  }
  return parsed.value;
}

function resolveTable(root: TomlTable, segments: string[], line: number, arrayOfTables: boolean): TomlTable {
  let target = root;
  for (let i = 0; i < segments.length; i++) {
    const key = segments[i]!;
    const last = i === segments.length - 1;
    if (last && arrayOfTables) {
      let arr = target[key];
      if (arr === undefined) {
        arr = [];
        target[key] = arr;
      }
      if (!Array.isArray(arr)) {
        throw new TomlParseError(`Key '${key}' was previously defined as a table, not an array of tables`, line);
      }
      const item: TomlTable = {};
      arr.push(item);
      return item;
    }
    let next = target[key];
    if (next === undefined) {
      next = {};
      target[key] = next;
    }
    if (Array.isArray(next)) {
      throw new TomlParseError(`Key '${key}' is an array of tables; use [[...]] instead of [...]`, line);
    }
    if (!isPlainObject(next)) {
      throw new TomlParseError(`Key '${key}' was previously defined as a value, not a table`, line);
    }
    target = next;
  }
  return target;
}

function assignKey(table: TomlTable, segments: string[], value: unknown, line: number): void {
  let target = table;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i]!;
    let next = target[key];
    if (next === undefined) {
      next = {};
      target[key] = next;
    }
    if (!isPlainObject(next)) {
      throw new TomlParseError(`Key '${key}' cannot be used as a table`, line);
    }
    target = next;
  }
  const last = segments[segments.length - 1]!;
  if (Object.prototype.hasOwnProperty.call(target, last)) {
    throw new TomlParseError(`Duplicate key '${last}'`, line);
  }
  target[last] = value;
}

/** Parse a TOML document into plain JS objects/arrays/scalars. */
export function parseToml(input: string): TomlTable {
  if (typeof input !== "string") throw new Error("parseToml expects a string");
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const root: TomlTable = {};
  let current: TomlTable = root;
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const raw = stripComment(lines[idx]!);
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("[")) {
      const arrayOfTables = line.startsWith("[[");
      if (arrayOfTables) {
        if (!line.endsWith("]]") || line.length < 5) {
          throw new TomlParseError(`Malformed array-of-tables header '${line}'`, lineNo);
        }
        const inner = line.slice(2, -2).trim();
        if (!inner) throw new TomlParseError("Empty array-of-tables header", lineNo);
        const segments = parseKeyPath(inner, lineNo);
        current = resolveTable(root, segments, lineNo, true);
      } else {
        if (!line.endsWith("]") || line.length < 3) {
          throw new TomlParseError(`Malformed table header '${line}'`, lineNo);
        }
        const inner = line.slice(1, -1).trim();
        if (!inner) throw new TomlParseError("Empty table header", lineNo);
        const segments = parseKeyPath(inner, lineNo);
        current = resolveTable(root, segments, lineNo, false);
      }
      continue;
    }

    // key = value (find '=' outside quotes)
    let eq = -1;
    let inBasic = false;
    let inLiteral = false;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inBasic) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inBasic = false;
        continue;
      }
      if (inLiteral) {
        if (ch === "'") inLiteral = false;
        continue;
      }
      if (ch === '"') inBasic = true;
      else if (ch === "'") inLiteral = true;
      else if (ch === "=") {
        eq = i;
        break;
      }
    }
    if (eq < 0) {
      throw new TomlParseError(`Expected 'key = value' or a table header, found '${line}'`, lineNo);
    }
    const keyText = line.slice(0, eq).trim();
    const valueText = line.slice(eq + 1).trim();
    if (!keyText) throw new TomlParseError("Missing key before '='", lineNo);
    if (!valueText) throw new TomlParseError(`Missing value for key '${keyText}'`, lineNo);
    const segments = parseKeyPath(keyText, lineNo);
    const value = parseValue(valueText, lineNo);
    assignKey(current, segments, value, lineNo);
  }
  return root;
}

function escapeBasicString(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\b":
        out += "\\b";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\r":
        out += "\\r";
        break;
      default: {
        const code = ch.codePointAt(0)!;
        if (code < 0x20 || code === 0x7f) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
      }
    }
  }
  return out + '"';
}

function formatKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : escapeBasicString(key);
}

function formatPath(path: string[]): string {
  return path.map(formatKey).join(".");
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return escapeBasicString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Cannot serialize non-finite number '${value}' to TOML`);
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.some(isPlainObject)) {
      throw new Error("Cannot serialize an array of tables as an inline value");
    }
    return `[${value.map((item) => formatValue(item)).join(", ")}]`;
  }
  if (isPlainObject(value)) {
    throw new Error("Cannot serialize a table as an inline value");
  }
  throw new Error(`Cannot serialize ${value === null ? "null" : typeof value} to TOML`);
}

function hasScalarEntries(table: TomlTable): boolean {
  for (const value of Object.values(table)) {
    if (value === undefined) continue;
    if (isPlainObject(value)) continue;
    if (isArrayOfTables(value)) continue;
    return true;
  }
  return false;
}

function ensureBlankLine(lines: string[]): void {
  if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
}

function writeTable(table: TomlTable, path: string[], lines: string[]): void {
  const scalars: Array<[string, unknown]> = [];
  const tables: Array<[string, TomlTable]> = [];
  const arrays: Array<[string, TomlTable[]]> = [];

  for (const [key, value] of Object.entries(table)) {
    if (value === undefined) continue;
    if (isPlainObject(value)) {
      tables.push([key, value]);
    } else if (isArrayOfTables(value)) {
      arrays.push([key, value]);
    } else if (Array.isArray(value) && value.some(isPlainObject)) {
      throw new Error(`Cannot serialize mixed array for key '${key}' to TOML`);
    } else {
      scalars.push([key, value]);
    }
  }

  for (const [key, value] of scalars) {
    lines.push(`${formatKey(key)} = ${formatValue(value)}`);
  }

  for (const [key, value] of tables) {
    const childPath = [...path, key];
    const emitHeader = hasScalarEntries(value) || Object.keys(value).length === 0;
    if (emitHeader) {
      ensureBlankLine(lines);
      lines.push(`[${formatPath(childPath)}]`);
    }
    writeTable(value, childPath, lines);
  }

  for (const [key, items] of arrays) {
    const childPath = [...path, key];
    for (const item of items) {
      ensureBlankLine(lines);
      lines.push(`[[${formatPath(childPath)}]]`);
      writeTable(item, childPath, lines);
    }
  }
}

/** Serialize a plain object tree to deterministic TOML with a trailing newline. */
export function serializeToml(value: TomlTable): string {
  if (!isPlainObject(value)) throw new Error("serializeToml expects an object");
  const lines: string[] = [];
  writeTable(value, [], lines);
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
