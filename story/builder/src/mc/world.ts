import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
  resolveMinecraftDir,
  resolveSavesDir,
  type BuilderConfig,
} from "../config.js";
import { emptyLevelInfo, parseLevelDat, type LevelInfo } from "./nbt.js";
import { scanWaypoints, type WaypointFile } from "./waypoints.js";

export interface WorldInfo {
  dir: string;
  name: string;
  level: LevelInfo;
  waypoints: {
    files: WaypointFile[];
    total: number;
  };
}

export interface WorldsScan {
  worlds: WorldInfo[];
  warnings: string[];
}

function listWorldDirs(savesDir: string, warnings: string[]): string[] {
  if (!existsSync(savesDir)) {
    warnings.push(`Saves directory does not exist: ${savesDir}`);
    return [];
  }
  let entries;
  try {
    entries = readdirSync(savesDir, { withFileTypes: true });
  } catch (err) {
    warnings.push(
      `Could not read saves directory ${savesDir}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return [];
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(savesDir, entry.name));
  const hasLevel = (dir: string): number => (existsSync(join(dir, "level.dat")) ? 0 : 1);
  dirs.sort(
    (a, b) => hasLevel(a) - hasLevel(b) || basename(a).localeCompare(basename(b)),
  );
  return dirs;
}

/** Read-only scan of dev worlds, level.dat metadata and Xaero waypoints. */
export function collectWorlds(config: BuilderConfig, filter?: string): WorldsScan {
  const warnings: string[] = [];
  const savesDir = resolveSavesDir(config);
  const minecraftDir = resolveMinecraftDir(config);

  const allDirs = listWorldDirs(savesDir, warnings);
  if (existsSync(savesDir) && allDirs.length === 0) {
    warnings.push(`No worlds found under ${savesDir}`);
  }

  let selected = allDirs;
  if (filter !== undefined) {
    selected = allDirs.filter((dir) => basename(dir) === filter);
    if (selected.length === 0 && existsSync(savesDir)) {
      warnings.push(`World '${filter}' was not found under ${savesDir}`);
    }
  }

  const worlds: WorldInfo[] = [];
  for (const worldDir of selected) {
    const worldName = basename(worldDir);
    const levelPath = join(worldDir, "level.dat");
    let level = emptyLevelInfo();
    if (!existsSync(levelPath)) {
      warnings.push(`World '${worldName}' has no level.dat`);
    } else {
      const parsed = parseLevelDat(levelPath);
      level = parsed.level;
      if (parsed.warning) warnings.push(parsed.warning);
    }

    const waypointWarnings: string[] = [];
    const waypoints = scanWaypoints(minecraftDir, worldDir, waypointWarnings);
    warnings.push(...waypointWarnings);

    worlds.push({
      dir: worldDir,
      name: worldName,
      level,
      waypoints: {
        files: waypoints.files,
        total: waypoints.total,
      },
    });
  }
  return { worlds, warnings };
}
