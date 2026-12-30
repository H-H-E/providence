import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { proposeChangeSet, type FileMutation } from "../changeset.js";
import { expandHome, resolveModsDir } from "../config.js";
import {
  hashBytes,
  isHashFormat,
  modPath,
  PACKWIZ_DIR,
  readPack,
  readPackwizSnapshot,
  recomputePackHashes,
  validatePack,
  writePackFiles,
  type HashFormat,
  type ModSide,
  type PackwizIssue,
  type PackwizMod,
  type PackwizPack,
  type PackwizUpdate,
} from "../packwiz/pack.js";
import { loadProject } from "../project.js";
import { ProjectRefInput, registerTool, type ToolContext, type ToolResult } from "../registry.js";

const SideSchema = z.enum(["both", "client", "server"]);
const HashFormatSchema = z.enum(["sha256", "sha512"]);

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function projectRoot(ctx: ToolContext, project?: string): string {
  return project ? resolve(ctx.cwd, project) : ctx.cwd;
}

function slugifyFilename(filename: string): string {
  const base = filename.replace(/\.jar$/i, "");
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  return slug || "mod";
}

function sanitizeSlugPreservingCase(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isValidSlug(slug: string): boolean {
  return slug.length > 0 && slug !== "." && slug !== ".." && /^[A-Za-z0-9._-]+$/.test(slug);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function packSummary(pack: PackwizPack): Record<string, unknown> {
  return {
    name: pack.metadata.name,
    author: pack.metadata.author,
    version: pack.metadata.version,
    packFormat: pack.metadata.packFormat,
    index: pack.metadata.index,
    versions: pack.metadata.versions,
    minecraft: pack.metadata.versions.minecraft,
    neoforge: pack.metadata.versions.neoforge ?? null,
  };
}

function modEntry(mod: PackwizMod): Record<string, unknown> {
  return {
    slug: mod.slug,
    file: modPath(mod.slug),
    name: mod.name,
    filename: mod.filename,
    side: mod.side,
    download: mod.download,
    update: mod.update ?? null,
    updateSource: mod.update?.modrinth ? "modrinth" : mod.update?.curseforge ? "curseforge" : null,
  };
}

const UpdateSchema = z
  .object({
    modrinth: z
      .object({
        modId: z.string().min(1),
        version: z.string().min(1),
      })
      .optional(),
    curseforge: z
      .object({
        projectId: z.string().min(1),
        fileId: z.string().min(1),
      })
      .optional(),
  })
  .optional();

const MetadataSchema = z.object({
  slug: z.string().min(1).optional(),
  name: z.string().min(1),
  filename: z.string().min(1),
  side: SideSchema.optional(),
  url: z.string().min(1).optional(),
  hash: z.string().min(1).optional(),
  hashFormat: HashFormatSchema.optional(),
  "hash-format": HashFormatSchema.optional(),
  download: z
    .object({
      url: z.string().min(1),
      hash: z.string().min(1),
      hashFormat: HashFormatSchema.optional(),
      "hash-format": HashFormatSchema.optional(),
    })
    .optional(),
  update: UpdateSchema,
});

function normalizeUpdate(update: z.infer<typeof UpdateSchema>): PackwizUpdate | undefined {
  if (!update) return undefined;
  const out: PackwizUpdate = {};
  if (update.modrinth) out.modrinth = { modId: update.modrinth.modId, version: update.modrinth.version };
  if (update.curseforge) {
    out.curseforge = { projectId: update.curseforge.projectId, fileId: update.curseforge.fileId };
  }
  return out.modrinth || out.curseforge ? out : undefined;
}

registerTool({
  name: "packwiz.list",
  description:
    "List author-side packwiz mod entries (slug/file/name/side/download/update source) and pack metadata.",
  readOnly: true,
  positional: ["project"],
  input: ProjectRefInput,
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const project = loadProject(projectRoot(ctx, input.project));
      const dir = join(project.root, PACKWIZ_DIR);
      if (!existsSync(join(dir, "pack.toml"))) {
        return { ok: false, error: `No packwiz pack found in ${dir} (missing pack.toml)` };
      }
      const pack = readPack(dir);
      const entries = pack.mods.map(modEntry);
      return {
        ok: true,
        data: {
          pack: packSummary(pack),
          metadata: packSummary(pack),
          entries,
          mods: entries,
          count: entries.length,
        },
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

registerTool({
  name: "packwiz.validate",
  description:
    "Validate the project's packwiz pack: structure, forbidden non-mod entries, and hashes against actual files.",
  readOnly: true,
  positional: ["project"],
  input: ProjectRefInput,
  handler: (input, ctx: ToolContext): ToolResult => {
    let project;
    try {
      project = loadProject(projectRoot(ctx, input.project));
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
    const dir = join(project.root, PACKWIZ_DIR);
    const snapshot = existsSync(dir) ? readPackwizSnapshot(dir) : {};
    const files = Object.keys(snapshot).sort();
    if (!existsSync(join(dir, "pack.toml"))) {
      const issues: PackwizIssue[] = [
        {
          code: "missing_pack_toml",
          severity: "error",
          message: "packwiz/pack.toml is missing",
          path: "pack.toml",
        },
      ];
      return { ok: true, data: { valid: false, issues, files } };
    }
    try {
      const pack = readPack(dir);
      const issues = validatePack(pack, snapshot);
      const valid = issues.every((issue) => issue.severity !== "error");
      return {
        ok: true,
        data: {
          valid,
          issues,
          pack: packSummary(pack),
          files,
          counts: { mods: pack.mods.length, indexEntries: pack.index.files.length },
        },
      };
    } catch (err) {
      const issues: PackwizIssue[] = [
        {
          code: "packwiz_parse_error",
          severity: "error",
          message: errorMessage(err),
          path: "pack.toml",
        },
      ];
      return { ok: true, data: { valid: false, issues, files } };
    }
  },
});

registerTool({
  name: "packwiz.add",
  description:
    "Propose adding a mod to the packwiz mod list (via change set). Sources: fromFile (hash a local jar, requires url), metadata (explicit complete entry), or modrinth {projectId, versionId} (resolved via the Modrinth API).",
  readOnly: false,
  input: ProjectRefInput.extend({
    slug: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    side: SideSchema.optional(),
    fromFile: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    hashFormat: HashFormatSchema.optional(),
    metadata: MetadataSchema.optional(),
    modrinth: z
      .object({
        projectId: z.string().min(1).optional(),
        versionId: z.string().min(1),
      })
      .optional(),
  }),
  handler: async (input, ctx: ToolContext): Promise<ToolResult> => {
    const sources = [input.fromFile, input.metadata, input.modrinth].filter((s) => s !== undefined);
    if (sources.length !== 1) {
      return { ok: false, error: "Provide exactly one of fromFile, metadata, or modrinth" };
    }

    let mod: PackwizMod | null = null;
    let source = "";

    try {
      if (input.fromFile) {
        const absPath = resolve(ctx.cwd, input.fromFile);
        if (!existsSync(absPath)) return { ok: false, error: `Mod file not found: ${absPath}` };
        if (!statSync(absPath).isFile()) return { ok: false, error: `Not a file: ${absPath}` };
        const url = input.url?.trim();
        if (!url) {
          return { ok: false, error: "url is required when adding a mod from a local file" };
        }
        const filename = basename(absPath);
        const hashFormat: HashFormat = input.hashFormat ?? "sha512";
        if (!isHashFormat(hashFormat)) {
          return { ok: false, error: `Unsupported hash format '${String(hashFormat)}'` };
        }
        const hash = hashBytes(readFileSync(absPath), hashFormat);
        const slug = input.slug ?? slugifyFilename(filename);
        mod = {
          slug,
          name: input.name ?? slug,
          filename,
          side: (input.side ?? "both") as ModSide,
          download: { url, hashFormat, hash },
        };
        source = `file:${absPath}`;
      } else if (input.metadata) {
        const meta = input.metadata;
        const url = meta.url ?? meta.download?.url;
        const hash = meta.hash ?? meta.download?.hash;
        if (!url) {
          return { ok: false, error: "metadata.url (or metadata.download.url) is required" };
        }
        if (!hash) {
          return { ok: false, error: "metadata.hash (or metadata.download.hash) is required" };
        }
        const hashFormat = (meta.hashFormat ??
          meta["hash-format"] ??
          meta.download?.hashFormat ??
          meta.download?.["hash-format"] ??
          "sha512") as HashFormat;
        if (!isHashFormat(hashFormat)) {
          return { ok: false, error: `Unsupported hash format '${String(hashFormat)}'` };
        }
        const slug = input.slug ?? meta.slug ?? slugifyFilename(meta.filename);
        const update = normalizeUpdate(meta.update);
        mod = {
          slug,
          name: input.name ?? meta.name,
          filename: meta.filename,
          side: (input.side ?? meta.side ?? "both") as ModSide,
          download: { url, hashFormat, hash },
          ...(update ? { update } : {}),
        };
        source = "metadata";
      } else if (input.modrinth) {
        const versionId = input.modrinth.versionId;
        const url = `https://api.modrinth.com/v2/version/${encodeURIComponent(versionId)}`;
        let res: Response;
        try {
          res = await globalThis.fetch(url, { headers: { Accept: "application/json" } });
        } catch (err) {
          return { ok: false, error: `Modrinth request failed: ${errorMessage(err)}` };
        }
        const resOk = (res as { ok?: boolean }).ok;
        const resStatus = (res as { status?: number }).status;
        if (resOk === false || (resOk === undefined && typeof resStatus === "number" && resStatus >= 400)) {
          return {
            ok: false,
            error: `Modrinth API returned ${resStatus ?? "an error"} for version '${versionId}'`,
          };
        }
        let body: unknown;
        try {
          body = await res.json();
        } catch (err) {
          return { ok: false, error: `Modrinth API returned invalid JSON: ${errorMessage(err)}` };
        }
        if (!isRecord(body)) {
          return { ok: false, error: `Modrinth API returned an unexpected response for version '${versionId}'` };
        }
        const files = Array.isArray(body.files) ? body.files.filter(isRecord) : [];
        if (files.length === 0) {
          return { ok: false, error: `Modrinth version '${versionId}' has no files` };
        }
        const primary = files.find((file) => file.primary === true) ?? files[0]!;
        const filename = typeof primary.filename === "string" ? primary.filename : "";
        const fileUrl = typeof primary.url === "string" ? primary.url : "";
        const hashes = isRecord(primary.hashes) ? primary.hashes : {};
        const sha512 = typeof hashes.sha512 === "string" ? hashes.sha512 : "";
        if (!filename || !fileUrl || !sha512) {
          return {
            ok: false,
            error: `Modrinth version '${versionId}' is missing primary file filename/url/sha512`,
          };
        }
        const projectId =
          input.modrinth.projectId ?? (typeof body.project_id === "string" ? body.project_id : "");
        if (!projectId) {
          return { ok: false, error: `Could not determine projectId for Modrinth version '${versionId}'` };
        }
        const rawSlug = input.slug ?? projectId;
        const slug = isValidSlug(rawSlug) ? rawSlug : sanitizeSlugPreservingCase(rawSlug);
        const displayName =
          input.name ?? (typeof body.name === "string" && body.name.length > 0 ? body.name : slug);
        mod = {
          slug,
          name: displayName,
          filename,
          side: (input.side ?? "both") as ModSide,
          download: { url: fileUrl, hashFormat: "sha512", hash: sha512 },
          update: { modrinth: { modId: projectId, version: versionId } },
        };
        source = "modrinth";
      }
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }

    if (!mod) return { ok: false, error: "Unable to build a mod entry" };
    if (!isValidSlug(mod.slug)) {
      return {
        ok: false,
        error: `Invalid slug '${mod.slug}' (must match ^[A-Za-z0-9._-]+$ and not be . or ..)`,
      };
    }

    try {
      const project = loadProject(projectRoot(ctx, input.project));
      const dir = join(project.root, PACKWIZ_DIR);
      if (!existsSync(join(dir, "pack.toml"))) {
        return { ok: false, error: `No packwiz pack found in ${dir} (missing pack.toml)` };
      }
      const pack = readPack(dir);
      if (pack.mods.some((existing) => existing.slug === mod!.slug)) {
        return { ok: false, error: `A mod with slug '${mod.slug}' already exists in the pack` };
      }
      if (pack.mods.some((existing) => existing.filename === mod!.filename)) {
        return {
          ok: false,
          error: `A mod with filename '${mod.filename}' already exists in the pack`,
        };
      }
      const file = modPath(mod.slug);
      if (pack.index.files.some((entry) => entry.file === file)) {
        return { ok: false, error: `Index already has an entry for '${file}'` };
      }

      const nextPack: PackwizPack = {
        metadata: pack.metadata,
        index: {
          ...pack.index,
          files: [...pack.index.files, { file, hash: "", metafile: true }],
        },
        mods: [...pack.mods, mod],
      };
      const updated = recomputePackHashes(nextPack);
      const files = writePackFiles(updated);
      const mutations: FileMutation[] = Object.entries(files).map(([relPath, content]) => ({
        path: `${PACKWIZ_DIR}/${relPath}`,
        content,
      }));
      const summary = proposeChangeSet({
        root: project.root,
        description: `Add packwiz mod '${mod.name}' (${mod.slug})`,
        mutations,
        metadata: { tool: "packwiz.add", slug: mod.slug, filename: mod.filename, source },
      });
      const updatedMod = updated.mods.find((entry) => entry.slug === mod!.slug) ?? mod;
      return {
        ok: true,
        data: {
          ...summary,
          slug: mod.slug,
          file: `${PACKWIZ_DIR}/${file}`,
          entry: modEntry(updatedMod),
          mod: modEntry(updatedMod),
        },
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

registerTool({
  name: "packwiz.remove",
  description:
    "Propose removing a mod from the packwiz mod list by slug or filename (deletes its metafile and updates index/pack hashes via change set).",
  readOnly: false,
  positional: ["slug"],
  input: ProjectRefInput.extend({
    slug: z.string().min(1).optional(),
    filename: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    if (!input.slug && !input.filename) {
      return { ok: false, error: "Provide slug or filename of the mod to remove" };
    }
    try {
      const project = loadProject(projectRoot(ctx, input.project));
      const dir = join(project.root, PACKWIZ_DIR);
      if (!existsSync(join(dir, "pack.toml"))) {
        return { ok: false, error: `No packwiz pack found in ${dir} (missing pack.toml)` };
      }
      const pack = readPack(dir);
      let mod: PackwizMod | undefined;
      if (input.slug) mod = pack.mods.find((entry) => entry.slug === input.slug);
      if (!mod && input.filename) mod = pack.mods.find((entry) => entry.filename === input.filename);
      if (!mod) {
        const target = input.slug ?? input.filename ?? "";
        return { ok: false, error: `Mod '${target}' not found in the packwiz pack` };
      }
      const removed = mod;
      const file = modPath(removed.slug);
      const nextPack: PackwizPack = {
        metadata: pack.metadata,
        index: {
          ...pack.index,
          files: pack.index.files.filter((entry) => entry.file !== file),
        },
        mods: pack.mods.filter((entry) => entry.slug !== removed.slug),
      };
      const updated = recomputePackHashes(nextPack);
      const files = writePackFiles(updated);
      const mutations: FileMutation[] = Object.entries(files).map(([relPath, content]) => ({
        path: `${PACKWIZ_DIR}/${relPath}`,
        content,
      }));
      mutations.push({ path: `${PACKWIZ_DIR}/${file}`, content: null });
      const summary = proposeChangeSet({
        root: project.root,
        description: `Remove packwiz mod '${removed.name}' (${removed.slug})`,
        mutations,
        metadata: {
          tool: "packwiz.remove",
          slug: removed.slug,
          filename: removed.filename,
          path: `${PACKWIZ_DIR}/${file}`,
        },
      });
      return {
        ok: true,
        data: {
          ...summary,
          removed: {
            slug: removed.slug,
            filename: removed.filename,
            name: removed.name,
            file: `${PACKWIZ_DIR}/${file}`,
          },
        },
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

registerTool({
  name: "packwiz.diff-instance",
  description:
    "Compare packwiz mod filenames against the actual files in the dev instance mods directory (read-only).",
  readOnly: true,
  positional: ["project"],
  input: ProjectRefInput.extend({
    modsDir: z.string().min(1).optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const project = loadProject(projectRoot(ctx, input.project));
      const dir = join(project.root, PACKWIZ_DIR);
      if (!existsSync(join(dir, "pack.toml"))) {
        return { ok: false, error: `No packwiz pack found in ${dir} (missing pack.toml)` };
      }
      const pack = readPack(dir);
      const packFiles = [...new Set(pack.mods.map((mod) => mod.filename).filter(Boolean))].sort();
      const packSet = new Set(packFiles);
      const modsDir = input.modsDir
        ? resolve(ctx.cwd, expandHome(input.modsDir))
        : resolveModsDir(project.config);

      if (!existsSync(modsDir) || !statSync(modsDir).isDirectory()) {
        return {
          ok: true,
          data: {
            modsDir,
            exists: false,
            matched: [],
            missingInInstance: packFiles,
            extraInInstance: [],
            packFiles,
            instanceFiles: [],
          },
        };
      }

      let instanceFiles: string[];
      try {
        instanceFiles = readdirSync(modsDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() || entry.isSymbolicLink())
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b));
      } catch (err) {
        return { ok: false, error: `Failed to read mods directory ${modsDir}: ${errorMessage(err)}` };
      }
      const instanceSet = new Set(instanceFiles);
      const matched = packFiles.filter((name) => instanceSet.has(name));
      const missingInInstance = packFiles.filter((name) => !instanceSet.has(name));
      const extraInInstance = instanceFiles.filter((name) => !packSet.has(name));
      return {
        ok: true,
        data: {
          modsDir,
          exists: true,
          matched,
          missingInInstance,
          extraInInstance,
          packFiles,
          instanceFiles,
        },
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});
