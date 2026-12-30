import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  expandHome,
  resolveInstanceDir,
  type BuilderConfig,
} from "../config.js";

/**
 * The only PrismLauncher instances the dev tools may touch. Anything else is
 * rejected before any filesystem mutation or process launch.
 */
export const ALLOWED_DEV_INSTANCES = ["gse-test"] as const;

export function isAllowedDevInstance(name: string): boolean {
  return (ALLOWED_DEV_INSTANCES as readonly string[]).includes(name);
}

export function assertAllowedDevInstance(name: string): void {
  if (!isAllowedDevInstance(name)) {
    throw new Error(
      `Instance '${name}' is not an allowlisted dev instance (allowed: ${ALLOWED_DEV_INSTANCES.join(", ")})`,
    );
  }
}

/**
 * Directory containing the instance folders (`<prismDataRoot>/instances`).
 * Derived from the resolved instance path so it honors `dev.instancesDir`.
 */
export function resolvePrismInstancesDir(config: BuilderConfig): string {
  return dirname(resolveInstanceDir(config));
}

/**
 * PrismLauncher data root: the parent of the instances directory, which holds
 * `accounts.json` next to `instances/`. Fixtures set `dev.instancesDir` to
 * `<tmp>/instances`, so accounts live at `<tmp>/accounts.json`.
 */
export function resolvePrismDataRoot(config: BuilderConfig): string {
  return dirname(resolvePrismInstancesDir(config));
}

export interface PrismAccount {
  name: string;
  uuid: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read the locally signed-in PrismLauncher account. Only the public profile
 * identity is returned; tokens/MSA fields are never returned or included in
 * error messages.
 */
export function readSignedInPrismAccount(dataRoot: string): PrismAccount {
  const accountsPath = resolve(dataRoot, "accounts.json");
  if (!existsSync(accountsPath)) {
    throw new Error(`PrismLauncher accounts.json not found: ${accountsPath}`);
  }
  let rawText: string;
  try {
    rawText = readFileSync(accountsPath, "utf8");
  } catch (err) {
    throw new Error(
      `Could not read PrismLauncher accounts.json at ${accountsPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`PrismLauncher accounts.json is not valid JSON: ${accountsPath}`);
  }

  let accounts: unknown[];
  if (Array.isArray(parsed)) {
    accounts = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed["accounts"])) {
    accounts = parsed["accounts"];
  } else {
    throw new Error(`PrismLauncher accounts.json has an unexpected format: ${accountsPath}`);
  }
  if (accounts.length === 0) {
    throw new Error(`No PrismLauncher accounts found in ${accountsPath}`);
  }

  const active = accounts.find((entry) => isRecord(entry) && entry["active"] === true);
  let chosen: unknown;
  if (active !== undefined) {
    chosen = active;
  } else if (accounts.length === 1) {
    chosen = accounts[0];
  } else {
    throw new Error(
      `No active PrismLauncher account in ${accountsPath}; mark one account active`,
    );
  }
  if (!isRecord(chosen)) {
    throw new Error(`PrismLauncher account entry is malformed in ${accountsPath}`);
  }

  const profile = isRecord(chosen["profile"]) ? chosen["profile"] : undefined;
  const rawName = profile?.["name"] ?? chosen["username"];
  const rawUuid = profile?.["id"];
  const name = typeof rawName === "string" ? rawName.trim() : "";
  const uuid = typeof rawUuid === "string" ? rawUuid.trim() : "";
  if (!name) {
    throw new Error(`PrismLauncher account has no profile name in ${accountsPath}`);
  }
  if (!uuid) {
    throw new Error(`PrismLauncher account has no profile id in ${accountsPath}`);
  }
  // Deliberately construct a fresh object with only the public identity fields.
  return { name, uuid };
}

/** Resolve the PrismLauncher executable (env override, common paths, PATH). */
export function resolvePrismBinary(): string {
  const envBin = process.env.PROVIDENCE_BUILDER_PRISM_BIN;
  if (envBin && envBin.trim().length > 0) {
    const candidate = resolve(expandHome(envBin.trim()));
    if (!existsSync(candidate)) {
      throw new Error(`PROVIDENCE_BUILDER_PRISM_BIN does not exist: ${candidate}`);
    }
    ensureExecutable(candidate);
    return candidate;
  }

  const candidates = [
    "/opt/homebrew/bin/prismlauncher",
    "/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      ensureExecutable(candidate);
      return candidate;
    }
  }

  const lookup = process.platform === "win32"
    ? spawnSync("where", ["prismlauncher"], { encoding: "utf8" })
    : spawnSync("which", ["prismlauncher"], { encoding: "utf8" });
  if (!lookup.error && lookup.status === 0 && typeof lookup.stdout === "string") {
    const found = lookup.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && existsSync(line));
    if (found) {
      ensureExecutable(found);
      return found;
    }
  }

  throw new Error(
    "PrismLauncher binary not found (checked PROVIDENCE_BUILDER_PRISM_BIN, /opt/homebrew/bin/prismlauncher, /Applications/Prism Launcher.app, and PATH)",
  );
}

function ensureExecutable(path: string): void {
  if (process.platform === "win32") return;
  try {
    accessSync(path, constants.X_OK);
  } catch {
    throw new Error(`PrismLauncher binary is not executable: ${path}`);
  }
}
