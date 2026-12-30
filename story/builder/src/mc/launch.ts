import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import {
  resolveInstanceDir,
  resolveMinecraftDir,
  type BuilderConfig,
} from "../config.js";
import { autoOpDevAccount, type AutoOpResult, type AutoOpProject } from "./ops.js";
import { assertAllowedDevInstance, resolvePrismBinary } from "./prism.js";

export interface LaunchOptions {
  autoOp?: boolean;
  dryRun?: boolean;
}

export interface LaunchData {
  dryRun: boolean;
  launched: boolean;
  command: string[];
  binary: string;
  args: string[];
  instance: string;
  pid?: number | null;
  autoOp: AutoOpResult;
}

export interface LaunchProject extends AutoOpProject {
  config: BuilderConfig;
}

function assertDirectory(dir: string, label: string): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`${label} does not exist: ${dir}`);
  }
}

/**
 * Explicit, opt-in dev launch. Never called by any other builder tool.
 * Spawns PrismLauncher detached and returns immediately without waiting for
 * the game to exit.
 */
export function launchDevProject(
  project: LaunchProject,
  options: LaunchOptions,
): LaunchData {
  const config = project.config;
  const instance = config.dev.instance;
  assertAllowedDevInstance(instance);

  const instanceDir = resolveInstanceDir(config);
  const minecraftDir = resolveMinecraftDir(config);
  assertDirectory(instanceDir, "Dev instance directory");
  assertDirectory(minecraftDir, "Dev instance minecraft directory");

  let autoOp: AutoOpResult;
  if (config.dev.autoOp && options.autoOp !== false) {
    autoOp = autoOpDevAccount(project);
  } else {
    autoOp = {
      skipped: true,
      reason: config.dev.autoOp ? "autoOp disabled by input" : "dev.autoOp is disabled",
    };
  }

  const binary = resolvePrismBinary();
  const args = ["-l", instance];
  const command = [binary, ...args];

  if (options.dryRun) {
    return {
      dryRun: true,
      launched: false,
      command,
      binary,
      args,
      instance,
      autoOp,
    };
  }

  const child = spawn(binary, args, {
    detached: true,
    stdio: "ignore",
  });
  // Never let an async spawn error escape as an unhandled event.
  child.on("error", () => undefined);
  child.unref();

  return {
    dryRun: false,
    launched: true,
    command,
    binary,
    args,
    instance,
    pid: child.pid ?? null,
    autoOp,
  };
}
