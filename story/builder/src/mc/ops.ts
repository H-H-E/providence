import { randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveSavesDir, type BuilderConfig } from "../config.js";
import {
  assertAllowedDevInstance,
  readSignedInPrismAccount,
  resolvePrismDataRoot,
} from "./prism.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWithin(base: string, target: string): boolean {
  const rel = relative(resolve(base), resolve(target));
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function listWorldNames(savesDir: string): string[] {
  let entries;
  try {
    entries = readdirSync(savesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Resolve the dev world folder: explicit `config.dev.world` or the single
 * world under saves. Never resolves outside the saves directory.
 */
export function resolveDevWorldDir(config: BuilderConfig): string {
  const savesDir = resolveSavesDir(config);
  if (!existsSync(savesDir) || !statSync(savesDir).isDirectory()) {
    throw new Error(`Dev saves directory does not exist: ${savesDir}`);
  }
  const names = listWorldNames(savesDir);
  if (config.dev.world !== undefined) {
    const candidate = resolve(savesDir, config.dev.world);
    if (!isWithin(savesDir, candidate)) {
      throw new Error(
        `Dev world '${config.dev.world}' escapes the saves directory (${savesDir})`,
      );
    }
    const rel = relative(savesDir, candidate);
    if (rel.includes(sep) || rel.includes("/") || rel.includes("\\")) {
      throw new Error(
        `Dev world '${config.dev.world}' must be a direct subdirectory of ${savesDir}`,
      );
    }
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
      throw new Error(
        `Dev world '${config.dev.world}' does not exist under ${savesDir}${
          names.length > 0 ? ` (available: ${names.join(", ")})` : ""
        }`,
      );
    }
    return candidate;
  }
  if (names.length === 0) {
    throw new Error(`No Minecraft worlds found under ${savesDir}`);
  }
  if (names.length > 1) {
    throw new Error(
      `Multiple Minecraft worlds found under ${savesDir} (${names.join(
        ", ",
      )}); set dev.world to choose one`,
    );
  }
  return join(savesDir, names[0]!);
}

export type AutoOpResult =
  | { skipped: true; reason: string }
  | {
      skipped: false;
      opsPath: string;
      worldDir: string;
      name: string;
      uuid: string;
      action: "added" | "updated";
      added: boolean;
      updated: boolean;
    };

export interface AutoOpProject {
  config: BuilderConfig;
}

/**
 * Write the locally signed-in PrismLauncher account into the dev world's
 * Minecraft `ops.json` (level 4). Dev-only: only the allowlisted instance's
 * configured dev world under savesDir is ever written.
 */
export function autoOpDevAccount(project: AutoOpProject): AutoOpResult {
  const config = project.config;
  if (!config.dev.autoOp) {
    return { skipped: true, reason: "dev.autoOp is disabled" };
  }
  assertAllowedDevInstance(config.dev.instance);

  const worldDir = resolveDevWorldDir(config);
  const savesDir = resolveSavesDir(config);
  if (!isWithin(savesDir, worldDir)) {
    throw new Error(`Resolved dev world escapes the saves directory: ${worldDir}`);
  }

  const account = readSignedInPrismAccount(resolvePrismDataRoot(config));
  const opsPath = join(worldDir, "ops.json");
  if (!isWithin(worldDir, opsPath)) {
    throw new Error(`Resolved ops.json escapes the dev world: ${opsPath}`);
  }

  let entries: unknown[] = [];
  if (existsSync(opsPath)) {
    let raw: string;
    try {
      raw = readFileSync(opsPath, "utf8");
    } catch (err) {
      throw new Error(
        `Could not read existing ops.json at ${opsPath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Existing ops.json is not valid JSON: ${opsPath}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`Existing ops.json is not a JSON array: ${opsPath}`);
    }
    entries = parsed;
  }

  const targetUuid = account.uuid.toLowerCase();
  const existingIndex = entries.findIndex(
    (entry) =>
      isRecord(entry) &&
      typeof entry["uuid"] === "string" &&
      entry["uuid"].toLowerCase() === targetUuid,
  );

  let action: "added" | "updated";
  if (existingIndex >= 0) {
    const existing = entries[existingIndex];
    const base = isRecord(existing) ? existing : {};
    entries[existingIndex] = {
      ...base,
      uuid: account.uuid,
      name: account.name,
      level: 4,
      bypassesPlayerLimit: false,
    };
    action = "updated";
  } else {
    entries.push({
      uuid: account.uuid,
      name: account.name,
      level: 4,
      bypassesPlayerLimit: false,
    });
    action = "added";
  }

  const tempPath = join(
    worldDir,
    `.ops.json.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  try {
    writeFileSync(tempPath, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
    renameSync(tempPath, opsPath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }

  return {
    skipped: false,
    opsPath,
    worldDir,
    name: account.name,
    uuid: account.uuid,
    action,
    added: action === "added",
    updated: action === "updated",
  };
}
