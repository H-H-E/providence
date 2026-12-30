import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseToml, serializeToml } from "./toml.js";

export const PACKWIZ_DIR = "packwiz";
export const PACK_FORMAT = "packwiz:1.1.0";

export type HashFormat = "sha256" | "sha512";
export const HASH_FORMATS: readonly HashFormat[] = ["sha256", "sha512"];
export type ModSide = "both" | "client" | "server";
export const MOD_SIDES: readonly ModSide[] = ["both", "client", "server"];

export interface PackMetadata {
  name: string;
  author: string;
  version: string;
  packFormat: string;
  index: {
    file: string;
    hashFormat: HashFormat;
    hash: string;
  };
  versions: {
    minecraft: string;
    neoforge?: string;
    [key: string]: string | undefined;
  };
}

export interface PackIndexEntry {
  file: string;
  hash: string;
  metafile?: boolean;
}

export interface PackIndex {
  hashFormat: HashFormat;
  files: PackIndexEntry[];
}

export interface ModrinthUpdate {
  modId: string;
  version: string;
}

export interface CurseforgeUpdate {
  projectId: string;
  fileId: string;
}

export interface PackwizUpdate {
  modrinth?: ModrinthUpdate;
  curseforge?: CurseforgeUpdate;
}

export interface PackwizMod {
  /** Metafile stem: mods/<slug>.pw.toml */
  slug: string;
  name: string;
  filename: string;
  side: ModSide;
  download: {
    url: string;
    hashFormat: HashFormat;
    hash: string;
  };
  update?: PackwizUpdate;
}

export interface PackwizPack {
  metadata: PackMetadata;
  index: PackIndex;
  mods: PackwizMod[];
}

export interface PackwizIssue {
  code: string;
  severity: "error" | "warning";
  message: string;
  path?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isHashFormat(value: unknown): value is HashFormat {
  return value === "sha256" || value === "sha512";
}

export function isModSide(value: unknown): value is ModSide {
  return value === "both" || value === "client" || value === "server";
}

/** Compute a hex digest for text or binary content using a supported format. */
export function hashBytes(content: string | Buffer, format: HashFormat): string {
  if (!isHashFormat(format)) {
    throw new Error(`Unsupported hash format '${String(format)}' (expected sha256 or sha512)`);
  }
  return createHash(format).update(content).digest("hex");
}

export function sha256Hex(text: string): string {
  return hashBytes(text, "sha256");
}

export function modPath(slug: string): string {
  return `mods/${slug}.pw.toml`;
}

export function isAllowedMetafilePath(file: string): boolean {
  return /^mods\/[^/]+\.pw\.toml$/.test(file);
}

function isSafeRelativePath(p: string): boolean {
  if (!p || p.includes("\\") || p.includes("\0") || isAbsolute(p)) return false;
  const parts = p.split("/");
  return parts.every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function forbiddenDir(file: string): string | null {
  const lower = file.toLowerCase();
  for (const dir of ["config/", "kubejs/", "resourcepacks/"]) {
    if (lower.startsWith(dir) || lower.includes(`/${dir}`)) return dir.slice(0, -1);
  }
  return null;
}

function parsePackMetadata(raw: Record<string, unknown>): PackMetadata {
  const indexRaw = isPlainObject(raw.index) ? raw.index : {};
  const versionsRaw = isPlainObject(raw.versions) ? raw.versions : {};
  const versions: PackMetadata["versions"] = {
    minecraft: typeof versionsRaw.minecraft === "string" ? versionsRaw.minecraft : "",
  };
  if (typeof versionsRaw.neoforge === "string") versions.neoforge = versionsRaw.neoforge;
  for (const [key, value] of Object.entries(versionsRaw)) {
    if (key === "minecraft" || key === "neoforge") continue;
    if (typeof value === "string") versions[key] = value;
  }
  return {
    name: typeof raw.name === "string" ? raw.name : "",
    author: typeof raw.author === "string" ? raw.author : "",
    version: typeof raw.version === "string" ? raw.version : "",
    packFormat: typeof raw["pack-format"] === "string" ? raw["pack-format"] : "",
    index: {
      file: typeof indexRaw.file === "string" ? indexRaw.file : "index.toml",
      hashFormat: (typeof indexRaw["hash-format"] === "string"
        ? indexRaw["hash-format"]
        : "sha256") as HashFormat,
      hash: typeof indexRaw.hash === "string" ? indexRaw.hash : "",
    },
    versions,
  };
}

export function serializePackMetadata(metadata: PackMetadata): string {
  const versions: Record<string, unknown> = { minecraft: metadata.versions.minecraft };
  if (metadata.versions.neoforge !== undefined) versions.neoforge = metadata.versions.neoforge;
  for (const [key, value] of Object.entries(metadata.versions)) {
    if (key === "minecraft" || key === "neoforge" || value === undefined) continue;
    versions[key] = value;
  }
  return serializeToml({
    name: metadata.name,
    author: metadata.author,
    version: metadata.version,
    "pack-format": metadata.packFormat,
    index: {
      file: metadata.index.file,
      "hash-format": metadata.index.hashFormat,
      hash: metadata.index.hash,
    },
    versions,
  });
}

function parseIndex(raw: Record<string, unknown>): PackIndex {
  const hashFormat = (typeof raw["hash-format"] === "string" ? raw["hash-format"] : "sha256") as HashFormat;
  const filesRaw = Array.isArray(raw.files) ? raw.files : [];
  const files: PackIndexEntry[] = [];
  for (const item of filesRaw) {
    const o = isPlainObject(item) ? item : {};
    const entry: PackIndexEntry = {
      file: typeof o.file === "string" ? o.file : "",
      hash: typeof o.hash === "string" ? o.hash : "",
    };
    if (typeof o.metafile === "boolean") entry.metafile = o.metafile;
    files.push(entry);
  }
  return { hashFormat, files };
}

export function serializeIndex(index: PackIndex): string {
  const root: Record<string, unknown> = { "hash-format": index.hashFormat };
  if (index.files.length > 0) {
    root.files = index.files.map((entry) => ({
      file: entry.file,
      hash: entry.hash,
      ...(entry.metafile === undefined ? {} : { metafile: entry.metafile }),
    }));
  }
  return serializeToml(root);
}

function parseMod(slug: string, raw: Record<string, unknown>): PackwizMod {
  const downloadRaw = isPlainObject(raw.download) ? raw.download : {};
  const updateRaw = isPlainObject(raw.update) ? raw.update : {};
  let update: PackwizUpdate | undefined;
  if (isPlainObject(updateRaw.modrinth)) {
    const m = updateRaw.modrinth;
    update = {
      ...update,
      modrinth: {
        modId:
          typeof m["mod-id"] === "string" ? m["mod-id"] : typeof m.modId === "string" ? m.modId : "",
        version: typeof m.version === "string" ? m.version : "",
      },
    };
  }
  if (isPlainObject(updateRaw.curseforge)) {
    const c = updateRaw.curseforge;
    update = {
      ...update,
      curseforge: {
        projectId:
          typeof c["project-id"] === "string"
            ? c["project-id"]
            : typeof c.projectId === "string"
              ? c.projectId
              : "",
        fileId:
          typeof c["file-id"] === "string"
            ? c["file-id"]
            : typeof c.fileId === "string"
              ? c.fileId
              : "",
      },
    };
  }
  return {
    slug,
    name: typeof raw.name === "string" ? raw.name : "",
    filename: typeof raw.filename === "string" ? raw.filename : "",
    side: (typeof raw.side === "string" ? raw.side : "both") as ModSide,
    download: {
      url: typeof downloadRaw.url === "string" ? downloadRaw.url : "",
      hashFormat: (typeof downloadRaw["hash-format"] === "string"
        ? downloadRaw["hash-format"]
        : "sha512") as HashFormat,
      hash: typeof downloadRaw.hash === "string" ? downloadRaw.hash : "",
    },
    ...(update ? { update } : {}),
  };
}

export function serializeMod(mod: PackwizMod): string {
  const root: Record<string, unknown> = {
    name: mod.name,
    filename: mod.filename,
    side: mod.side,
    download: {
      url: mod.download.url,
      "hash-format": mod.download.hashFormat,
      hash: mod.download.hash,
    },
  };
  if (mod.update && (mod.update.modrinth || mod.update.curseforge)) {
    const update: Record<string, unknown> = {};
    if (mod.update.modrinth) {
      update.modrinth = {
        "mod-id": mod.update.modrinth.modId,
        version: mod.update.modrinth.version,
      };
    }
    if (mod.update.curseforge) {
      update.curseforge = {
        "project-id": mod.update.curseforge.projectId,
        "file-id": mod.update.curseforge.fileId,
      };
    }
    root.update = update;
  }
  return serializeToml(root);
}

/** Resolve a packwiz directory from either the packwiz dir or a project root. */
export function resolvePackwizDir(dir: string): string {
  if (existsSync(join(dir, "pack.toml"))) return dir;
  const nested = join(dir, PACKWIZ_DIR);
  if (existsSync(nested)) return nested;
  return dir;
}

/** Read pack.toml, the index file and all mods/*.pw.toml metafiles from disk. */
export function readPack(dir: string): PackwizPack {
  const packwizDir = resolvePackwizDir(dir);
  const packTomlPath = join(packwizDir, "pack.toml");
  if (!existsSync(packTomlPath)) {
    throw new Error(`Missing pack.toml in ${packwizDir}`);
  }
  let metadata: PackMetadata;
  try {
    metadata = parsePackMetadata(parseToml(readFileSync(packTomlPath, "utf8")));
  } catch (err) {
    throw new Error(`Failed to read pack.toml: ${err instanceof Error ? err.message : String(err)}`);
  }

  const indexRel = isSafeRelativePath(metadata.index.file) ? metadata.index.file : "index.toml";
  const indexPath = join(packwizDir, indexRel);
  let index: PackIndex;
  if (existsSync(indexPath)) {
    try {
      index = parseIndex(parseToml(readFileSync(indexPath, "utf8")));
    } catch (err) {
      throw new Error(`Failed to read ${indexRel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    index = { hashFormat: metadata.index.hashFormat, files: [] };
  }

  const mods: PackwizMod[] = [];
  const modsDir = join(packwizDir, "mods");
  if (existsSync(modsDir) && statSync(modsDir).isDirectory()) {
    const names = readdirSync(modsDir)
      .filter((name) => name.endsWith(".pw.toml"))
      .sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const abs = join(modsDir, name);
      if (!statSync(abs).isFile()) continue;
      const slug = name.slice(0, -".pw.toml".length);
      try {
        mods.push(parseMod(slug, parseToml(readFileSync(abs, "utf8"))));
      } catch (err) {
        throw new Error(`Failed to read mods/${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { metadata, index, mods };
}

/** Read every file under the packwiz directory as a sorted relPath -> content snapshot. */
export function readPackwizSnapshot(dir: string): Record<string, string> {
  const root = resolvePackwizDir(dir);
  const out: Record<string, string> = {};
  if (!existsSync(root) || !statSync(root).isDirectory()) return out;
  const walk = (abs: string, rel: string): void => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childAbs = join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
      } else if (entry.isFile()) {
        out[childRel] = readFileSync(childAbs, "utf8");
      }
    }
  };
  walk(root, "");
  return out;
}

/**
 * Return a canonical copy of the pack with every index entry hash and the
 * pack.toml index hash recomputed from the serialized metafile/index content.
 */
export function recomputePackHashes(pack: PackwizPack): PackwizPack {
  const next = structuredClone(pack);
  next.index.files.sort((a, b) => a.file.localeCompare(b.file));
  next.mods.sort((a, b) => a.slug.localeCompare(b.slug));
  if (!isHashFormat(next.index.hashFormat)) {
    throw new Error(`Unsupported index hash format '${String(next.index.hashFormat)}'`);
  }
  if (!isHashFormat(next.metadata.index.hashFormat)) {
    throw new Error(`Unsupported pack.toml index hash format '${String(next.metadata.index.hashFormat)}'`);
  }
  const modByFile = new Map(next.mods.map((mod) => [modPath(mod.slug), mod]));
  for (const entry of next.index.files) {
    const mod = modByFile.get(entry.file);
    if (mod) {
      entry.hash = hashBytes(serializeMod(mod), next.index.hashFormat);
    }
  }
  next.metadata.index.hash = hashBytes(serializeIndex(next.index), next.metadata.index.hashFormat);
  return next;
}

/**
 * Serialize a complete pack into packwiz-relative paths:
 *   pack.toml, index.toml, mods/<slug>.pw.toml
 * Hashes are always recomputed so the returned files are internally consistent.
 */
export function writePackFiles(pack: PackwizPack): Record<string, string> {
  const next = recomputePackHashes(pack);
  const indexRel = isSafeRelativePath(next.metadata.index.file) ? next.metadata.index.file : "index.toml";
  const files: Record<string, string> = {
    "pack.toml": serializePackMetadata(next.metadata),
    [indexRel]: serializeIndex(next.index),
  };
  for (const mod of next.mods) {
    files[modPath(mod.slug)] = serializeMod(mod);
  }
  return files;
}

/**
 * Validate a pack model. When `snapshot` is provided (packwiz-relative paths ->
 * file text), missing files, unexpected/forbidden files and hashes against the
 * actual on-disk contents are checked. Without a snapshot, hashes are checked
 * against the canonical serialization of the model.
 */
export function validatePack(pack: PackwizPack, snapshot?: Record<string, string>): PackwizIssue[] {
  const issues: PackwizIssue[] = [];
  const add = (
    code: string,
    message: string,
    path?: string,
    severity: PackwizIssue["severity"] = "error",
  ): void => {
    issues.push({ code, message, ...(path ? { path } : {}), severity });
  };

  if (pack.metadata.packFormat !== PACK_FORMAT) {
    add(
      "invalid_pack_format",
      `pack-format must be '${PACK_FORMAT}', found '${pack.metadata.packFormat || "(missing)"}'`,
      "pack.toml",
    );
  }
  if (!pack.metadata.name.trim()) add("missing_pack_name", "pack.toml is missing a name", "pack.toml");
  if (!pack.metadata.versions.minecraft.trim()) {
    add("missing_minecraft_version", "pack.toml [versions] is missing minecraft", "pack.toml");
  }

  const indexFile = pack.metadata.index.file;
  if (!isSafeRelativePath(indexFile)) {
    add("invalid_index_file", `pack.toml [index] file '${indexFile}' must be a safe relative path`, "pack.toml");
  }
  if (!isHashFormat(pack.metadata.index.hashFormat)) {
    add(
      "invalid_hash_format",
      `Unsupported pack.toml index hash-format '${String(pack.metadata.index.hashFormat)}'`,
      "pack.toml",
    );
  }
  if (!isHashFormat(pack.index.hashFormat)) {
    add(
      "invalid_hash_format",
      `Unsupported index hash-format '${String(pack.index.hashFormat)}'`,
      indexFile || "index.toml",
    );
  }

  const modBySlug = new Map<string, PackwizMod>();
  const modByFile = new Map<string, PackwizMod>();
  const seenFilenames = new Map<string, string>();
  for (const mod of pack.mods) {
    const file = modPath(mod.slug);
    if (!/^[A-Za-z0-9._-]+$/.test(mod.slug) || mod.slug === "." || mod.slug === "..") {
      add("invalid_slug", `Invalid mod slug '${mod.slug}' in '${file}'`, file);
    }
    if (modBySlug.has(mod.slug)) {
      add("duplicate_slug", `Duplicate mod slug '${mod.slug}'`, file);
    } else {
      modBySlug.set(mod.slug, mod);
      modByFile.set(file, mod);
    }
    if (!mod.filename.trim()) {
      add("missing_filename", `Mod '${mod.slug}' is missing a filename`, file);
    } else {
      const existing = seenFilenames.get(mod.filename);
      if (existing !== undefined) {
        add(
          "duplicate_filename",
          `Duplicate mod filename '${mod.filename}' (used by '${existing}' and '${mod.slug}')`,
          file,
        );
      } else {
        seenFilenames.set(mod.filename, mod.slug);
      }
    }
    if (!mod.name.trim()) add("missing_name", `Mod '${mod.slug}' is missing a name`, file);
    if (!isModSide(mod.side)) {
      add("invalid_side", `Mod '${mod.slug}' has invalid side '${String(mod.side)}' (use both, client or server)`, file);
    }
    if (!isHashFormat(mod.download.hashFormat)) {
      add(
        "invalid_hash_format",
        `Mod '${mod.slug}' has unsupported download hash-format '${String(mod.download.hashFormat)}'`,
        file,
      );
    }
    if (!mod.download.url.trim()) add("missing_download_url", `Mod '${mod.slug}' is missing download url`, file);
    if (!mod.download.hash.trim()) add("missing_download_hash", `Mod '${mod.slug}' is missing download hash`, file);
    if (mod.update?.modrinth) {
      if (!mod.update.modrinth.modId.trim() || !mod.update.modrinth.version.trim()) {
        add("invalid_update", `Mod '${mod.slug}' has an incomplete [update.modrinth] block`, file);
      }
    }
    if (mod.update?.curseforge) {
      if (!mod.update.curseforge.projectId.trim() || !mod.update.curseforge.fileId.trim()) {
        add("invalid_update", `Mod '${mod.slug}' has an incomplete [update.curseforge] block`, file);
      }
    }
  }

  const seenIndexFiles = new Set<string>();
  const indexedSlugs = new Set<string>();
  for (const entry of pack.index.files) {
    const file = entry.file;
    if (!file) {
      add("invalid_index_entry_path", "Index entry is missing a file path", indexFile || "index.toml");
      continue;
    }
    if (seenIndexFiles.has(file)) {
      add("duplicate_index_entry", `Duplicate index entry for '${file}'`, file);
    } else {
      seenIndexFiles.add(file);
    }
    if (!isSafeRelativePath(file)) {
      add("invalid_index_entry_path", `Index entry path '${file}' must be a safe relative path`, file);
      continue;
    }
    if (!isAllowedMetafilePath(file)) {
      const kind = forbiddenDir(file);
      add(
        "forbidden_non_mod_entry",
        kind
          ? `Forbidden non-mod index entry '${file}' (${kind}/ entries are not allowed; packwiz tracks author-side mods only)`
          : `Forbidden non-mod index entry '${file}' (only mods/*.pw.toml metafiles are allowed)`,
        file,
      );
      continue;
    }
    const slug = file.slice("mods/".length, -".pw.toml".length);
    indexedSlugs.add(slug);
    if (entry.metafile !== true) {
      add("missing_metafile_flag", `Index entry '${file}' should set metafile = true`, file, "warning");
    }
    const mod = modByFile.get(file);
    if (!mod) {
      add("index_missing_metafile", `Index points to missing or undeclared metafile '${file}'`, file);
    }
    const content = snapshot ? snapshot[file] : mod ? serializeMod(mod) : undefined;
    if (snapshot && content === undefined) {
      add("missing_metafile_file", `Metafile '${file}' does not exist in the packwiz directory`, file);
    }
    if (content !== undefined && isHashFormat(pack.index.hashFormat)) {
      const actual = hashBytes(content, pack.index.hashFormat);
      if (actual !== entry.hash) {
        add(
          "hash_mismatch",
          `Index hash for '${file}' does not match the actual metafile content (expected ${actual}, found ${entry.hash || "(empty)"})`,
          file,
        );
      }
    }
  }

  for (const mod of pack.mods) {
    const file = modPath(mod.slug);
    if (!indexedSlugs.has(mod.slug)) {
      add("undeclared_metafile", `Metafile '${file}' is not listed in ${indexFile || "index.toml"}`, file);
    }
    if (snapshot && snapshot[file] === undefined) {
      add("missing_metafile_file", `Metafile '${file}' does not exist in the packwiz directory`, file);
    }
  }

  const actualIndexContent = snapshot ? snapshot[indexFile] : serializeIndex(pack.index);
  if (snapshot && actualIndexContent === undefined) {
    add("missing_index_file", `Index file '${indexFile}' does not exist in the packwiz directory`, indexFile || "index.toml");
  }
  if (actualIndexContent !== undefined && isHashFormat(pack.metadata.index.hashFormat)) {
    const actualHash = hashBytes(actualIndexContent, pack.metadata.index.hashFormat);
    if (actualHash !== pack.metadata.index.hash) {
      add(
        "hash_mismatch",
        `pack.toml [index] hash does not match ${indexFile || "index.toml"} content (expected ${actualHash}, found ${pack.metadata.index.hash || "(empty)"})`,
        "pack.toml",
      );
    }
  }

  if (snapshot) {
    if (snapshot["pack.toml"] === undefined) {
      add("missing_pack_toml", "packwiz/pack.toml is missing", "pack.toml");
    }
    for (const rel of Object.keys(snapshot).sort()) {
      if (rel === "pack.toml" || rel === indexFile || rel === "mods/.gitkeep") continue;
      if (rel.startsWith("mods/")) {
        if (!isAllowedMetafilePath(rel)) {
          add(
            "unexpected_file",
            `Unexpected file '${rel}' in packwiz/mods (only declared *.pw.toml metafiles are allowed)`,
            rel,
          );
          continue;
        }
        const slug = rel.slice("mods/".length, -".pw.toml".length);
        if (!modBySlug.has(slug)) {
          add("undeclared_metafile_file", `Metafile '${rel}' exists on disk but is not declared in the pack`, rel);
        }
        continue;
      }
      const kind = forbiddenDir(rel);
      if (kind) {
        add(
          "forbidden_non_mod_entry",
          `Forbidden non-mod file '${rel}' (${kind}/ is not allowed; packwiz tracks author-side mods only)`,
          rel,
        );
      } else {
        add("forbidden_non_mod_entry", `Unexpected non-mod file '${rel}' in the packwiz directory`, rel);
      }
    }
  }

  return issues;
}
