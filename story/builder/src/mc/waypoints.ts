import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/**
 * Xaero waypoint line assumption:
 *   `waypoint:name:initials:x:y:z:color:disabled:type:set`
 * (some Xaero builds use `|` as the separator; both are accepted). Unknown or
 * malformed lines are skipped with a warning. Waypoint files are only read.
 */
export interface WaypointEntry {
  name: string;
  initials: string;
  x: number;
  y: number;
  z: number;
  color: number;
  disabled: boolean;
  type: number | string;
  set: number | string;
}

export interface WaypointFile {
  path: string;
  entries: WaypointEntry[];
}

export interface WaypointScan {
  files: WaypointFile[];
  total: number;
  warnings: string[];
}

function collectWaypointFiles(root: string, found: Set<string>, warnings: string[]): void {
  if (!existsSync(root)) return;
  let isDirectory = false;
  try {
    isDirectory = statSync(root).isDirectory();
  } catch (err) {
    warnings.push(
      `Could not inspect waypoint path ${root}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  if (!isDirectory) {
    if (basename(root).toLowerCase() === "waypoints.txt") found.add(resolve(root));
    return;
  }
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (err) {
    warnings.push(
      `Could not read waypoint directory ${root}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      collectWaypointFiles(full, found, warnings);
    } else if (entry.isFile() && entry.name.toLowerCase() === "waypoints.txt") {
      found.add(resolve(full));
    }
  }
}

function numberOrString(raw: string): number | string {
  if (raw.trim() === "") return raw;
  const value = Number(raw);
  return Number.isFinite(value) ? value : raw;
}

function parseWaypointLine(line: string): WaypointEntry | null {
  let delimiter: string;
  if (line.startsWith("waypoint:")) delimiter = ":";
  else if (line.startsWith("waypoint|")) delimiter = "|";
  else return null;

  const fields = line.split(delimiter);
  if (fields.length < 10) return null;

  const tail = fields.slice(fields.length - 8);
  const initials = tail[0];
  const xRaw = tail[1];
  const yRaw = tail[2];
  const zRaw = tail[3];
  const colorRaw = tail[4];
  const disabledRaw = tail[5];
  const typeRaw = tail[6];
  const setRaw = tail[7];
  if (
    initials === undefined ||
    xRaw === undefined ||
    yRaw === undefined ||
    zRaw === undefined ||
    colorRaw === undefined ||
    disabledRaw === undefined ||
    typeRaw === undefined ||
    setRaw === undefined
  ) {
    return null;
  }

  const name = fields.slice(1, fields.length - 8).join(delimiter);
  const x = Number(xRaw);
  const y = Number(yRaw);
  const z = Number(zRaw);
  const color = Number(colorRaw);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(color)) {
    return null;
  }
  const disabledLower = disabledRaw.toLowerCase();
  const disabled = disabledLower === "true" ? true : disabledLower === "false" ? false : null;
  if (disabled === null) return null;

  return {
    name,
    initials,
    x,
    y,
    z,
    color,
    disabled,
    type: numberOrString(typeRaw),
    set: numberOrString(setRaw),
  };
}

function scanWaypointFile(filePath: string, warnings: string[]): WaypointFile {
  const entries: WaypointEntry[] = [];
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    warnings.push(
      `Could not read waypoint file ${filePath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return { path: filePath, entries };
  }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    const parsed = parseWaypointLine(line);
    if (parsed === null) {
      warnings.push(`Skipped unrecognized waypoint line ${i + 1} in ${filePath}`);
      continue;
    }
    entries.push(parsed);
  }
  return { path: filePath, entries };
}

/**
 * Discover waypoints.txt files under the dev instance's xaero directory,
 * `XaeroWaypoints*` backup directories, and the selected world directory.
 */
export function scanWaypoints(
  minecraftDir: string,
  worldDir: string,
  warnings: string[],
): WaypointScan {
  const found = new Set<string>();
  collectWaypointFiles(join(minecraftDir, "xaero"), found, warnings);

  if (existsSync(minecraftDir)) {
    try {
      for (const entry of readdirSync(minecraftDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^XaeroWaypoints/i.test(entry.name)) {
          collectWaypointFiles(join(minecraftDir, entry.name), found, warnings);
        }
      }
    } catch (err) {
      warnings.push(
        `Could not scan ${minecraftDir} for Xaero backups: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  collectWaypointFiles(worldDir, found, warnings);

  const files: WaypointFile[] = [];
  let total = 0;
  for (const filePath of [...found].sort()) {
    const parsed = scanWaypointFile(filePath, warnings);
    total += parsed.entries.length;
    files.push(parsed);
  }
  return { files, total, warnings };
}
