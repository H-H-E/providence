import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { unifiedDiff } from "./diff.js";

export interface FileMutation {
  /** Path relative to the change set root. */
  path: string;
  /** New file contents, or null to delete the file. */
  content: string | null;
}

export interface ProposedFileSummary {
  path: string;
  action: "create" | "update" | "delete";
  beforeHash: string | null;
  afterHash: string | null;
  diff: string;
}

export interface ChangeSetSummary {
  changeSetId: string | null;
  noop: boolean;
  root: string;
  description: string;
  files: ProposedFileSummary[];
  metadata?: Record<string, unknown>;
}

export interface PendingFile extends ProposedFileSummary {
  before: string | null;
  after: string | null;
}

export interface PendingChangeSet {
  id: string;
  root: string;
  description: string;
  createdAt: string;
  files: PendingFile[];
  metadata?: Record<string, unknown>;
}

export interface ProposeOptions {
  root: string;
  description: string;
  mutations: FileMutation[];
  metadata?: Record<string, unknown>;
}

export interface ApplySuccess {
  changeSetId: string;
  root: string;
  applied: string[];
}

export function hashContent(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export function builderStateDir(): string {
  return process.env.PROVIDENCE_BUILDER_STATE || join(tmpdir(), "providence-builder-state");
}

function pendingDir(): string {
  return join(builderStateDir(), "pending");
}

/** Normalize and validate a root-relative path; rejects escapes and absolute paths. */
export function normalizeRelativePath(root: string, p: string): string {
  if (typeof p !== "string" || p.length === 0) throw new Error("Empty file path");
  if (p.includes("\0")) throw new Error(`Invalid path '${p}'`);
  if (isAbsolute(p)) throw new Error(`Path must be relative to the project: ${p}`);
  const abs = resolve(root, p);
  const rel = relative(resolve(root), abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Path escapes the project directory: ${p}`);
  }
  return rel.split("\\").join("/");
}

function readCurrent(abs: string): string | null {
  if (!existsSync(abs)) return null;
  const st = statSync(abs);
  if (st.isDirectory()) throw new Error(`Path is a directory, not a file: ${abs}`);
  return readFileSync(abs, "utf8");
}

export function proposeChangeSet(opts: ProposeOptions): ChangeSetSummary {
  const root = resolve(opts.root);
  const seen = new Map<string, FileMutation>();
  for (const m of opts.mutations) {
    const rel = normalizeRelativePath(root, m.path);
    if (seen.has(rel)) {
      const existing = seen.get(rel)!;
      if ((existing.content ?? null) !== (m.content ?? null)) {
        throw new Error(`Conflicting mutations for the same file: ${rel}`);
      }
      continue;
    }
    seen.set(rel, { path: rel, content: m.content });
  }

  const files: PendingFile[] = [];
  for (const m of seen.values()) {
    const abs = join(root, m.path);
    const before = readCurrent(abs);
    if (before === m.content) continue;
    const action = before === null ? "create" : m.content === null ? "delete" : "update";
    files.push({
      path: m.path,
      action,
      beforeHash: before === null ? null : hashContent(before),
      afterHash: m.content === null ? null : hashContent(m.content),
      before,
      after: m.content,
      diff: unifiedDiff(before, m.content, m.path),
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));

  if (files.length === 0) {
    return {
      changeSetId: null,
      noop: true,
      root,
      description: opts.description,
      files: [],
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    };
  }

  const id = `cs_${randomBytes(6).toString("hex")}`;
  const pending: PendingChangeSet = {
    id,
    root,
    description: opts.description,
    createdAt: new Date().toISOString(),
    files,
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
  };
  const dir = pendingDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(pending, null, 2));

  return {
    changeSetId: id,
    noop: false,
    root,
    description: opts.description,
    files: files.map(({ before: _b, after: _a, ...summary }) => summary),
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
  };
}

export function loadPendingChangeSet(id: string): PendingChangeSet | null {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, "");
  if (safe !== id) return null;
  const file = join(pendingDir(), `${id}.json`);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as PendingChangeSet;
}

export function listPendingChangeSets(root?: string): ChangeSetSummary[] {
  const dir = pendingDir();
  if (!existsSync(dir)) return [];
  const resolvedRoot = root ? resolve(root) : null;
  const out: ChangeSetSummary[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const pending = JSON.parse(readFileSync(join(dir, name), "utf8")) as PendingChangeSet;
      if (resolvedRoot && resolve(pending.root) !== resolvedRoot) continue;
      out.push({
        changeSetId: pending.id,
        noop: false,
        root: pending.root,
        description: pending.description,
        files: pending.files.map(({ before: _b, after: _a, ...summary }) => summary),
        ...(pending.metadata ? { metadata: pending.metadata } : {}),
      });
    } catch {
      // Ignore unreadable pending files.
    }
  }
  return out.sort((a, b) => (a.changeSetId ?? "").localeCompare(b.changeSetId ?? ""));
}

export type ApplyResult =
  | { ok: true; data: ApplySuccess }
  | {
      ok: false;
      error: string;
      details?: { changeSetId: string; conflicts: Array<{ path: string; reason: string }> };
    };

export function applyChangeSet(id: string): ApplyResult {
  const pending = loadPendingChangeSet(id);
  if (!pending) return { ok: false, error: `Unknown or expired change set '${id}'` };
  const root = resolve(pending.root);
  const conflicts: Array<{ path: string; reason: string }> = [];
  const prepared: Array<{ rel: string; abs: string; after: string | null; temp?: string }> = [];

  for (const f of pending.files) {
    let rel: string;
    try {
      rel = normalizeRelativePath(root, f.path);
    } catch (err) {
      conflicts.push({ path: f.path, reason: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const abs = join(root, rel);
    const current = readCurrent(abs);
    const currentHash = current === null ? null : hashContent(current);
    if (f.action === "create") {
      if (current !== null) conflicts.push({ path: rel, reason: "File already exists" });
      else prepared.push({ rel, abs, after: f.after });
    } else if (f.action === "update") {
      if (current === null) conflicts.push({ path: rel, reason: "File no longer exists" });
      else if (currentHash !== f.beforeHash) {
        conflicts.push({ path: rel, reason: "File changed since the change set was proposed" });
      } else prepared.push({ rel, abs, after: f.after });
    } else {
      if (current === null) conflicts.push({ path: rel, reason: "File to delete no longer exists" });
      else if (currentHash !== f.beforeHash) {
        conflicts.push({ path: rel, reason: "File changed since the change set was proposed" });
      } else prepared.push({ rel, abs, after: null });
    }
  }

  if (conflicts.length > 0) {
    return {
      ok: false,
      error: "Change set is stale; nothing was written",
      details: { changeSetId: id, conflicts },
    };
  }

  // Stage new contents in temp files next to their targets, then rename into place.
  for (const item of prepared) {
    if (item.after === null) continue;
    mkdirSync(dirname(item.abs), { recursive: true });
    const temp = `${item.abs}.builder-tmp-${randomBytes(4).toString("hex")}`;
    writeFileSync(temp, item.after);
    item.temp = temp;
  }
  for (const item of prepared) {
    if (item.after === null) {
      rmSync(item.abs, { force: true });
    } else if (item.temp) {
      renameSync(item.temp, item.abs);
    }
  }
  rmSync(join(pendingDir(), `${id}.json`), { force: true });
  return {
    ok: true,
    data: {
      changeSetId: id,
      root,
      applied: prepared.map((p) => p.rel),
    },
  };
}
