import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { inflateRawSync } from "node:zlib";

/**
 * Minimal, dependency-free ZIP reader used to inspect Minecraft mod jars.
 *
 * Supports stored (0) and deflated (8) entries, reads the central directory
 * (including EOCD) and only inflates entries that look like recipe/loot JSON.
 * Encrypted entries, unsupported compression methods, Zip64 and corrupt jars
 * are reported as warnings rather than throwing out of `readModJar`.
 */

const LOCAL_FILE_SIG = 0x04034b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3) used by ZIP. */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = (CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/** Reads the ZIP central directory. Throws for non-zip/corrupt archives. */
export function readZipDirectory(buffer: Buffer): ZipEntry[] {
  if (buffer.length < 22) throw new Error("Not a zip archive (too short)");
  let eocd = -1;
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip archive (missing end of central directory)");

  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error("Zip64 archives are not supported");
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new Error("Corrupt zip archive (central directory out of bounds)");
  }

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== CENTRAL_DIR_SIG) {
      throw new Error(`Corrupt zip archive (bad central directory entry ${i})`);
    }
    const flags = buffer.readUInt16LE(p + 8);
    const method = buffer.readUInt16LE(p + 10);
    const crc = buffer.readUInt32LE(p + 16);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const uncompressedSize = buffer.readUInt32LE(p + 24);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localHeaderOffset = buffer.readUInt32LE(p + 42);
    const nameStart = p + 46;
    if (nameStart + nameLen > buffer.length) {
      throw new Error(`Corrupt zip archive (truncated name for entry ${i})`);
    }
    const name = buffer.toString("utf8", nameStart, nameStart + nameLen);
    entries.push({ name, method, flags, crc32: crc, compressedSize, uncompressedSize, localHeaderOffset });
    p = nameStart + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Extracts one entry (verifies CRC). */
export function readZipEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  const o = entry.localHeaderOffset;
  if (o < 0 || o + 30 > buffer.length || buffer.readUInt32LE(o) !== LOCAL_FILE_SIG) {
    throw new Error(`Corrupt zip archive (bad local header for '${entry.name}')`);
  }
  if ((entry.flags & 0x1) !== 0) {
    throw new Error(`Encrypted zip entry '${entry.name}' is not supported`);
  }
  const nameLen = buffer.readUInt16LE(o + 26);
  const extraLen = buffer.readUInt16LE(o + 28);
  const start = o + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  if (end > buffer.length) {
    throw new Error(`Corrupt zip archive (truncated data for '${entry.name}')`);
  }
  const raw = buffer.subarray(start, end);
  let data: Buffer;
  if (entry.method === 0) {
    data = Buffer.from(raw);
  } else if (entry.method === 8) {
    data = inflateRawSync(raw);
  } else {
    throw new Error(`Unsupported zip compression method ${entry.method} for '${entry.name}'`);
  }
  if (crc32(data) !== entry.crc32) {
    throw new Error(`CRC mismatch for zip entry '${entry.name}'`);
  }
  return data;
}

export interface StoredZipEntryInput {
  path: string;
  content: string | Buffer;
}

/**
 * Builds a valid stored-method (uncompressed) ZIP archive with correct CRC32
 * values and offsets. Used by tests and fixture builders.
 */
export function createStoredZip(entries: StoredZipEntryInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_FILE_SIG, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_DIR_SIG, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10); // stored
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

// ---------------------------------------------------------------------------
// Normalized recipe / loot shapes
// ---------------------------------------------------------------------------

export interface NormalizedRecipe {
  id: string;
  type: string;
  output?: string;
  outputCount?: number;
  ingredients: string[];
  result?: { item: string; count: number };
  source?: string;
}

export interface LootEntry {
  item: string | null;
  weight: number;
  /** Expected per-entry chance from this pool over its rolls (0..1). */
  chance: number;
}

export interface LootPool {
  rolls: number;
  entries: LootEntry[];
}

export interface NormalizedLootTable {
  id: string;
  pools: LootPool[];
  source?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Converts a Minecraft item/ingredient JSON value into a string reference. */
export function itemRefToString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const ref = itemRefToString(item);
      if (ref) return ref;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  if (typeof value.item === "string" && value.item.trim()) return value.item.trim();
  if (isRecord(value.item)) {
    const nested = itemRefToString(value.item);
    if (nested) return nested;
  }
  if (typeof value.id === "string" && value.id.trim()) return value.id.trim();
  if (typeof value.itemId === "string" && value.itemId.trim()) return value.itemId.trim();
  if (typeof value.tag === "string" && value.tag.trim()) return `#${value.tag.trim()}`;
  if (value.ingredient !== undefined) return itemRefToString(value.ingredient);
  if (value.content !== undefined) return itemRefToString(value.content);
  return null;
}

function normalizeIngredients(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  const type = typeof raw.type === "string" ? raw.type.toLowerCase() : "";
  const push = (ref: string | null): void => {
    if (ref) out.push(ref);
  };

  if (Array.isArray(raw.ingredients)) {
    for (const ingredient of raw.ingredients) push(itemRefToString(ingredient));
  }
  if (raw.ingredient !== undefined) push(itemRefToString(raw.ingredient));

  if (Array.isArray(raw.pattern) && isRecord(raw.key)) {
    for (const row of raw.pattern) {
      if (typeof row !== "string") continue;
      for (const ch of row) {
        if (ch === " ") continue;
        push(itemRefToString(raw.key[ch]));
      }
    }
  }
  if (type.includes("smithing")) {
    push(itemRefToString(raw.template));
    push(itemRefToString(raw.base));
    push(itemRefToString(raw.addition));
  }
  if (out.length === 0 && Array.isArray(raw.inputs)) {
    for (const input of raw.inputs) push(itemRefToString(input));
  }
  return out;
}

export function normalizeRecipeJson(
  raw: unknown,
  fallbackId: string,
  source?: string,
): NormalizedRecipe | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId;
  const type = typeof raw.type === "string" && raw.type.trim() ? raw.type.trim() : "unknown";
  const resultRaw = raw.result ?? raw.output ?? (Array.isArray(raw.results) ? raw.results[0] : undefined);
  const output = itemRefToString(resultRaw);
  if (!output) return null;
  let count = 1;
  if (isRecord(resultRaw) && typeof resultRaw.count === "number" && Number.isFinite(resultRaw.count)) {
    count = Math.max(1, Math.trunc(resultRaw.count));
  } else if (typeof raw.resultCount === "number" && Number.isFinite(raw.resultCount)) {
    count = Math.max(1, Math.trunc(raw.resultCount));
  }
  return {
    id,
    type,
    output,
    outputCount: count,
    ingredients: normalizeIngredients(raw),
    result: { item: output, count },
    ...(source ? { source } : {}),
  };
}

interface RawLootEntry {
  item: string | null;
  weight: number;
}

function flattenLootEntries(raw: unknown, inheritedWeight: number, out: RawLootEntry[]): void {
  if (Array.isArray(raw)) {
    for (const item of raw) flattenLootEntries(item, inheritedWeight, out);
    return;
  }
  if (!isRecord(raw)) {
    if (typeof raw === "string") out.push({ item: raw, weight: inheritedWeight });
    return;
  }
  const weight =
    typeof raw.weight === "number" && Number.isFinite(raw.weight) ? raw.weight : inheritedWeight;
  const itemRef =
    raw.item !== undefined
      ? itemRefToString(raw.item)
      : raw.name !== undefined
        ? itemRefToString(raw.name)
        : raw.id !== undefined
          ? itemRefToString(raw.id)
          : null;
  const children = raw.children ?? raw.entries;
  if (children !== undefined && Array.isArray(children)) {
    const before = out.length;
    flattenLootEntries(children, weight, out);
    if (out.length > before) return;
  }
  if (itemRef) out.push({ item: itemRef, weight });
  else out.push({ item: null, weight });
}

function normalizeLootPool(rawPool: unknown): LootPool {
  if (!isRecord(rawPool)) return { rolls: 1, entries: [] };
  let rolls = 1;
  if (typeof rawPool.rolls === "number" && Number.isFinite(rawPool.rolls)) {
    rolls = Math.max(1, rawPool.rolls);
  } else if (typeof rawPool.rolls === "string" && /^\d+(\.\d+)?$/.test(rawPool.rolls)) {
    rolls = Math.max(1, Number(rawPool.rolls));
  }
  const rawEntries: RawLootEntry[] = [];
  const sourceEntries = rawPool.entries;
  if (Array.isArray(sourceEntries)) {
    for (const entry of sourceEntries) flattenLootEntries(entry, 1, rawEntries);
  } else if (isRecord(sourceEntries)) {
    for (const [itemId, value] of Object.entries(sourceEntries)) {
      const weight =
        typeof value === "number" && Number.isFinite(value)
          ? value
          : isRecord(value) && typeof value.weight === "number"
            ? value.weight
            : isRecord(value) && typeof value.chance === "number"
              ? value.chance
              : 1;
      rawEntries.push({ item: itemId, weight });
    }
  }
  const totalWeight = rawEntries.reduce((sum, e) => sum + Math.max(0, e.weight), 0);
  const entries: LootEntry[] = rawEntries.map((e) => {
    const probability = totalWeight > 0 ? Math.max(0, e.weight) / totalWeight : 0;
    const chance = rolls === 1 ? probability : 1 - Math.pow(1 - probability, rolls);
    return { item: e.item, weight: e.weight, chance };
  });
  return { rolls, entries };
}

/**
 * Normalizes a loot table JSON into pools/entries. Accepts full Minecraft loot
 * table JSON (`pools[].entries[].weight`) as well as simplified
 * `entries: [{ item, weight }]` / `entries: { itemId: weight }` shapes.
 */
export function normalizeLootTable(
  raw: unknown,
  fallbackId: string,
  source?: string,
): NormalizedLootTable {
  const obj = isRecord(raw) ? raw : {};
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : fallbackId;
  const pools: LootPool[] = [];
  if (Array.isArray(obj.pools)) {
    for (const pool of obj.pools) pools.push(normalizeLootPool(pool));
  } else if (obj.entries !== undefined) {
    pools.push(normalizeLootPool({ entries: obj.entries, rolls: obj.rolls }));
  }
  return { id, pools, ...(source ? { source } : {}) };
}

/** Combined at-least-once drop chance per item across every pool in a table. */
export function expectedLootChances(table: NormalizedLootTable): Record<string, number> {
  const map = new Map<string, number>();
  for (const pool of table.pools) {
    for (const entry of pool.entries) {
      if (!entry.item || !Number.isFinite(entry.chance)) continue;
      const previous = map.get(entry.item) ?? 0;
      const combined = 1 - (1 - previous) * (1 - Math.max(0, Math.min(1, entry.chance)));
      map.set(entry.item, combined);
    }
  }
  const out: Record<string, number> = {};
  for (const key of [...map.keys()].sort()) out[key] = map.get(key)!;
  return out;
}

// ---------------------------------------------------------------------------
// Jar reading
// ---------------------------------------------------------------------------

const DATA_ENTRY_RE = /^data\/([^/]+)\/(recipes?|loot_tables?)\/(.+)\.json$/i;

export interface ModJarReadResult {
  recipes: NormalizedRecipe[];
  lootTables: NormalizedLootTable[];
  warnings: string[];
}

export function isModDataEntry(name: string): boolean {
  return DATA_ENTRY_RE.test(name);
}

/** Reads one mod jar; corruption/malformed entries become warnings. */
export function readModJarEntries(buffer: Buffer, label: string): ModJarReadResult {
  const recipes: NormalizedRecipe[] = [];
  const lootTables: NormalizedLootTable[] = [];
  const warnings: string[] = [];
  let entries: ZipEntry[];
  try {
    entries = readZipDirectory(buffer);
  } catch (err) {
    return {
      recipes,
      lootTables,
      warnings: [`Skipped corrupt jar '${label}': ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    const match = DATA_ENTRY_RE.exec(entry.name);
    if (!match) continue;
    const namespace = match[1]!;
    const folder = match[2]!.toLowerCase();
    const relPath = match[3]!;
    const id = `${namespace}:${relPath}`;
    let parsed: unknown;
    try {
      const data = readZipEntry(buffer, entry);
      parsed = JSON.parse(data.toString("utf8"));
    } catch (err) {
      warnings.push(
        `Skipped unreadable entry '${entry.name}' in '${label}': ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (folder.startsWith("recipe")) {
      const recipe = normalizeRecipeJson(parsed, id, `${label}!${entry.name}`);
      if (!recipe) {
        warnings.push(`Skipped recipe JSON without a result in '${entry.name}' from '${label}'`);
        continue;
      }
      recipes.push(recipe);
    } else {
      const table = normalizeLootTable(parsed, id, `${label}!${entry.name}`);
      lootTables.push(table);
    }
  }
  return { recipes, lootTables, warnings };
}

export interface ModJarDirectoryResult {
  recipes: NormalizedRecipe[];
  lootTables: NormalizedLootTable[];
  warnings: string[];
  jarsRead: number;
  jarFiles: string[];
}

/** Reads all `*.jar` files in a mods directory (sorted, deterministic). */
export function readModJarsDir(modsDir: string): ModJarDirectoryResult {
  const result: ModJarDirectoryResult = {
    recipes: [],
    lootTables: [],
    warnings: [],
    jarsRead: 0,
    jarFiles: [],
  };
  if (!existsSync(modsDir)) {
    result.warnings.push(`Mods directory not found: ${modsDir}`);
    return result;
  }
  let names: string[];
  try {
    names = readdirSync(modsDir)
      .filter((name) => name.toLowerCase().endsWith(".jar"))
      .sort();
  } catch (err) {
    result.warnings.push(
      `Could not list mods directory '${modsDir}': ${err instanceof Error ? err.message : String(err)}`,
    );
    return result;
  }
  for (const name of names) {
    const jarPath = join(modsDir, name);
    result.jarFiles.push(name);
    let buffer: Buffer;
    try {
      buffer = readFileSync(jarPath);
    } catch (err) {
      result.warnings.push(
        `Skipped unreadable jar '${name}': ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    const read = readModJarEntries(buffer, name);
    result.recipes.push(...read.recipes);
    result.lootTables.push(...read.lootTables);
    result.warnings.push(...read.warnings);
    result.jarsRead++;
  }
  return result;
}

/** Convenience helper for path-based reads (used by tests/inspection). */
export function readModJarFile(jarPath: string): ModJarReadResult {
  try {
    const buffer = readFileSync(jarPath);
    return readModJarEntries(buffer, basename(jarPath));
  } catch (err) {
    return {
      recipes: [],
      lootTables: [],
      warnings: [`Skipped unreadable jar '${jarPath}': ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}
