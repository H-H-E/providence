import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  resolveInstanceDir,
  resolveMinecraftDir,
  type BuilderConfig,
} from "../config.js";
import { isAllowedDevInstance } from "./prism.js";

export interface InstanceStatus {
  instance: {
    name: string;
    allowlisted: boolean;
    instanceDir: string;
    minecraftDir: string;
    exists: boolean;
  };
  running: boolean | null;
  latestLog: {
    path: string;
    exists: boolean;
    lines: string[];
  };
}

/** Best-effort process table scan for a running process tied to instanceDir. */
export function isInstanceRunning(instanceDir: string): boolean | null {
  if (process.platform === "win32") return null;
  try {
    const result = spawnSync("ps", ["-ax", "-o", "command="], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
      return null;
    }
    const needle = instanceDir;
    return result.stdout
      .split(/\r?\n/)
      .some((line) => line.includes(needle));
  } catch {
    return null;
  }
}

function tailLog(filePath: string, maxLines: number): string[] {
  try {
    const text = readFileSync(filePath, "utf8");
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    if (lines.length <= maxLines) return lines;
    return lines.slice(lines.length - maxLines);
  } catch {
    return [];
  }
}

export function collectInstanceStatus(
  config: BuilderConfig,
  logLines: number,
): InstanceStatus {
  const name = config.dev.instance;
  const instanceDir = resolveInstanceDir(config);
  const minecraftDir = resolveMinecraftDir(config);
  let exists = false;
  try {
    exists = existsSync(instanceDir) && statSync(instanceDir).isDirectory();
  } catch {
    exists = false;
  }
  const logPath = join(minecraftDir, "logs", "latest.log");
  const logExists = existsSync(logPath);
  return {
    instance: {
      name,
      allowlisted: isAllowedDevInstance(name),
      instanceDir,
      minecraftDir,
      exists,
    },
    running: exists ? isInstanceRunning(instanceDir) : false,
    latestLog: {
      path: logPath,
      exists: logExists,
      lines: logExists ? tailLog(logPath, logLines) : [],
    },
  };
}
