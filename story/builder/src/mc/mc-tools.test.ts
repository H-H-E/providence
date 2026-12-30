import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BuilderConfigSchema, serializeBuilderConfig, type BuilderConfig } from "../config.js";
import { applyChangeSet } from "../changeset.js";
import { runTool } from "../registry.js";
import "../tools.js";
import "../tools/mc.js";

const UUID = "12345678-1234-1234-1234-123456789abc";
const SECRET = "launch-secret-token-never-leak";

let workdir: string;
let stateDir: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;
const originalPrismBin = process.env.PROVIDENCE_BUILDER_PRISM_BIN;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-mc-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-mc-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
});

afterEach(() => {
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  if (originalPrismBin === undefined) delete process.env.PROVIDENCE_BUILDER_PRISM_BIN;
  else process.env.PROVIDENCE_BUILDER_PRISM_BIN = originalPrismBin;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

function baseConfig(devOverrides: Record<string, unknown> = {}): BuilderConfig {
  return BuilderConfigSchema.parse({
    dev: {
      instance: "gse-test",
      instancesDir: join(workdir, "instances"),
      autoOp: true,
      ...devOverrides,
    },
  });
}

async function createProject(config: BuilderConfig): Promise<string> {
  const dir = join(workdir, "project");
  const proposed = await runTool("project.init", { id: "mc-test", dir }, { cwd: workdir });
  if (!proposed.ok) throw new Error(`init failed: ${JSON.stringify(proposed)}`);
  const id = (proposed.data as { changeSetId: string }).changeSetId;
  const applied = applyChangeSet(id);
  if (!applied.ok) throw new Error(`apply failed: ${JSON.stringify(applied)}`);
  writeFileSync(join(dir, "builder.yaml"), serializeBuilderConfig(config));
  return dir;
}

function writeAccounts(): void {
  writeFileSync(
    join(workdir, "accounts.json"),
    JSON.stringify({
      accounts: [
        {
          type: "MSA",
          active: true,
          profile: { id: UUID, name: "DevPlayer" },
          msa: { access_token: SECRET, refresh_token: `${SECRET}-refresh` },
        },
      ],
    }),
  );
}

interface Fixture {
  instanceDir: string;
  minecraftDir: string;
  savesDir: string;
}

function makeInstanceFixture(instance = "gse-test", worlds: string[] = ["TestWorld"]): Fixture {
  const instanceDir = join(workdir, "instances", instance);
  const minecraftDir = join(instanceDir, "minecraft");
  const savesDir = join(minecraftDir, "saves");
  mkdirSync(join(minecraftDir, "logs"), { recursive: true });
  mkdirSync(savesDir, { recursive: true });
  for (const world of worlds) mkdirSync(join(savesDir, world), { recursive: true });
  return { instanceDir, minecraftDir, savesDir };
}

// --- minimal NBT fixture builder (known root compound with Data) ---
function nbtString(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  const len = Buffer.alloc(2);
  len.writeUInt16BE(bytes.length);
  return Buffer.concat([len, bytes]);
}
function nbtTag(type: number, name: string, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([type]), nbtString(name), payload]);
}
function nbtCompound(children: Buffer[]): Buffer {
  return Buffer.concat([...children, Buffer.from([0])]);
}
function nbtInt(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(value);
  return b;
}
function nbtLong(value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(BigInt(value));
  return b;
}
function nbtDouble(value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(value);
  return b;
}
function makeLevelDat(): Buffer {
  const data = nbtTag(
    10,
    "Data",
    nbtCompound([
      nbtTag(8, "LevelName", nbtString("Test World")),
      nbtTag(3, "SpawnX", nbtInt(12)),
      nbtTag(3, "SpawnY", nbtInt(64)),
      nbtTag(3, "SpawnZ", nbtInt(-7)),
      nbtTag(3, "GameType", nbtInt(1)),
      nbtTag(4, "LastPlayed", nbtLong(1700000000000)),
      nbtTag(10, "Version", nbtCompound([nbtTag(8, "Name", nbtString("1.21.1"))])),
      nbtTag(1, "Hardcore", Buffer.from([0])),
      nbtTag(6, "Random", nbtDouble(3.25)),
      nbtTag(9, "SomeList", Buffer.concat([Buffer.from([3]), nbtInt(2), nbtInt(1), nbtInt(2)])),
    ]),
  );
  return gzipSync(nbtTag(10, "", nbtCompound([data])));
}

async function waitForFile(path: string, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return existsSync(path);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function writeFakePrism(): { scriptPath: string; recordPath: string } {
  const recordPath = join(workdir, "launch-args.txt");
  const scriptPath = join(workdir, "fake-prism.sh");
  writeFileSync(scriptPath, `#!/bin/sh\nprintf '%s\\n' "$@" > "${recordPath}"\n`);
  chmodSync(scriptPath, 0o755);
  process.env.PROVIDENCE_BUILDER_PRISM_BIN = scriptPath;
  return { scriptPath, recordPath };
}

describe("mc.status", () => {
  it("reports allowlisted instance state and tails latest.log", async () => {
    const fixture = makeInstanceFixture();
    const logPath = join(fixture.minecraftDir, "logs", "latest.log");
    const allLines = Array.from({ length: 60 }, (_, i) => `log line ${i + 1}`);
    writeFileSync(logPath, `${allLines.join("\n")}\n`);
    const projectDir = await createProject(baseConfig());

    const result = await runTool("mc.status", { project: projectDir, logLines: 5 }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      instance: {
        name: string;
        allowlisted: boolean;
        instanceDir: string;
        minecraftDir: string;
        exists: boolean;
      };
      running: boolean | null;
      latestLog: { path: string; exists: boolean; lines: string[] };
    };
    expect(data.instance).toEqual({
      name: "gse-test",
      allowlisted: true,
      instanceDir: fixture.instanceDir,
      minecraftDir: fixture.minecraftDir,
      exists: true,
    });
    expect([true, false, null]).toContain(data.running);
    expect(data.latestLog.path).toBe(logPath);
    expect(data.latestLog.exists).toBe(true);
    expect(data.latestLog.lines).toEqual(allLines.slice(-5));

    // Default logLines is 40.
    const defaults = await runTool("mc.status", { project: projectDir }, { cwd: workdir });
    expect(defaults.ok).toBe(true);
    if (!defaults.ok) return;
    expect((defaults.data as { latestLog: { lines: string[] } }).latestLog.lines).toHaveLength(40);
  });

  it("reports non-allowlisted instances with allowlisted:false without throwing", async () => {
    makeInstanceFixture("other-instance");
    const projectDir = await createProject(baseConfig({ instance: "other-instance" }));
    const result = await runTool("mc.status", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as { instance: { name: string; allowlisted: boolean; exists: boolean } };
    expect(data.instance.name).toBe("other-instance");
    expect(data.instance.allowlisted).toBe(false);
    expect(data.instance.exists).toBe(true);
  });

  it("returns missing log and missing instance gracefully", async () => {
    mkdirSync(join(workdir, "instances"), { recursive: true });
    const projectDir = await createProject(baseConfig());
    const result = await runTool("mc.status", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      instance: { exists: boolean; allowlisted: boolean };
      running: boolean | null;
      latestLog: { exists: boolean; lines: string[] };
    };
    expect(data.instance.exists).toBe(false);
    expect(data.instance.allowlisted).toBe(true);
    expect(data.latestLog.exists).toBe(false);
    expect(data.latestLog.lines).toEqual([]);
    expect(data.running).toBe(false);
  });
});

describe("mc.launch", () => {
  it("auto-ops the dev account and launches the allowlisted instance with -l gse-test", async () => {
    const fixture = makeInstanceFixture("gse-test", ["TestWorld"]);
    writeAccounts();
    const { scriptPath, recordPath } = writeFakePrism();
    const projectDir = await createProject(baseConfig());

    const result = await runTool("mc.launch", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      dryRun: boolean;
      launched: boolean;
      command: string[];
      args: string[];
      instance: string;
      pid: number | null;
      autoOp: { skipped: boolean; opsPath?: string; name?: string; uuid?: string };
    };
    expect(data.dryRun).toBe(false);
    expect(data.launched).toBe(true);
    expect(data.command).toEqual([scriptPath, "-l", "gse-test"]);
    expect(data.args).toEqual(["-l", "gse-test"]);
    expect(data.instance).toBe("gse-test");
    expect(data.pid === null || typeof data.pid === "number").toBe(true);
    expect(data.autoOp.skipped).toBe(false);
    expect(data.autoOp.name).toBe("DevPlayer");
    expect(data.autoOp.uuid).toBe(UUID);
    expect(JSON.stringify(data)).not.toContain(SECRET);

    const opsPath = join(fixture.savesDir, "TestWorld", "ops.json");
    expect(existsSync(opsPath)).toBe(true);
    expect(JSON.parse(readFileSync(opsPath, "utf8"))).toEqual([
      { uuid: UUID, name: "DevPlayer", level: 4, bypassesPlayerLimit: false },
    ]);

    expect(await waitForFile(recordPath)).toBe(true);
    const recorded = readFileSync(recordPath, "utf8").split(/\r?\n/).filter(Boolean);
    expect(recorded).toEqual(["-l", "gse-test"]);
  });

  it("supports dryRun without spawning but still returns the command", async () => {
    makeInstanceFixture("gse-test", ["TestWorld"]);
    writeAccounts();
    const { scriptPath, recordPath } = writeFakePrism();
    const projectDir = await createProject(baseConfig());

    const result = await runTool(
      "mc.launch",
      { project: projectDir, dryRun: true },
      { cwd: workdir },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      dryRun: boolean;
      launched: boolean;
      command: string[];
      autoOp: { skipped: boolean };
    };
    expect(data.dryRun).toBe(true);
    expect(data.launched).toBe(false);
    expect(data.command).toEqual([scriptPath, "-l", "gse-test"]);
    expect(data.autoOp.skipped).toBe(false);
    await sleep(300);
    expect(existsSync(recordPath)).toBe(false);
  });

  it("rejects non-allowlisted instances before doing anything", async () => {
    makeInstanceFixture("evil-instance", ["TestWorld"]);
    writeAccounts();
    const { recordPath } = writeFakePrism();
    const projectDir = await createProject(baseConfig({ instance: "evil-instance" }));

    const result = await runTool("mc.launch", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/allowlisted/);
    await sleep(200);
    expect(existsSync(recordPath)).toBe(false);
    expect(
      existsSync(join(workdir, "instances", "evil-instance", "minecraft", "saves", "TestWorld", "ops.json")),
    ).toBe(false);
  });

  it("skips auto-op when dev.autoOp is false or input.autoOp is false", async () => {
    const fixture = makeInstanceFixture("gse-test", ["TestWorld"]);
    writeAccounts();
    const { recordPath } = writeFakePrism();
    const projectDir = await createProject(baseConfig({ autoOp: false }));

    const disabled = await runTool("mc.launch", { project: projectDir }, { cwd: workdir });
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;
    const disabledData = disabled.data as { autoOp: { skipped: boolean; reason?: string } };
    expect(disabledData.autoOp.skipped).toBe(true);
    expect(disabledData.autoOp.reason).toMatch(/autoOp/);
    expect(existsSync(join(fixture.savesDir, "TestWorld", "ops.json"))).toBe(false);
    expect(await waitForFile(recordPath)).toBe(true);

    rmSync(recordPath, { force: true });
    rmSync(join(workdir, "project"), { recursive: true, force: true });
    const projectDir2 = await createProject(baseConfig({ autoOp: true }));
    const overridden = await runTool(
      "mc.launch",
      { project: projectDir2, autoOp: false },
      { cwd: workdir },
    );
    expect(overridden.ok).toBe(true);
    if (!overridden.ok) return;
    const overriddenData = overridden.data as { autoOp: { skipped: boolean; reason?: string } };
    expect(overriddenData.autoOp.skipped).toBe(true);
    expect(overriddenData.autoOp.reason).toMatch(/disabled by input/);
    expect(existsSync(join(fixture.savesDir, "TestWorld", "ops.json"))).toBe(false);
  });

  it("errors when the PrismLauncher binary is missing", async () => {
    makeInstanceFixture();
    const projectDir = await createProject(baseConfig({ autoOp: false }));
    process.env.PROVIDENCE_BUILDER_PRISM_BIN = join(workdir, "missing-prism");
    const result = await runTool("mc.launch", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/PROVIDENCE_BUILDER_PRISM_BIN does not exist/);
  });

  it("is never referenced by any other source module", () => {
    const srcRoot = resolve(import.meta.dirname, "..");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (full === resolve(srcRoot, "mc")) continue;
          walk(full);
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          if (full === resolve(srcRoot, "tools", "mc.ts")) continue;
          const text = readFileSync(full, "utf8");
          if (text.includes("mc.launch") || text.includes("launchDevProject")) {
            offenders.push(full);
          }
        }
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual([]);
  });
});

describe("mc.world", () => {
  it("parses level.dat and Xaero waypoints read-only", async () => {
    const fixture = makeInstanceFixture("gse-test", ["TestWorld"]);
    const worldDir = join(fixture.savesDir, "TestWorld");
    const levelPath = join(worldDir, "level.dat");
    writeFileSync(levelPath, makeLevelDat());

    const waypointMain = join(fixture.minecraftDir, "xaero", "minimap", "TestWorld", "mw$default", "waypoints.txt");
    mkdirSync(resolve(waypointMain, ".."), { recursive: true });
    writeFileSync(
      waypointMain,
      [
        "waypoint:Harbor::10:64:-20:4:false:0:0",
        "waypoint:Gate:G:5:70:8:2:true:1:0",
        "not a waypoint line",
      ].join("\n"),
    );
    const waypointBackup = join(fixture.minecraftDir, "XaeroWaypoints_backup", "TestWorld", "waypoints.txt");
    mkdirSync(resolve(waypointBackup, ".."), { recursive: true });
    writeFileSync(waypointBackup, "waypoint|Camp|C|100|80|200|6|false|2|1\n");

    const before = {
      levelMtime: statSync(levelPath).mtimeMs,
      levelBytes: readFileSync(levelPath),
      mainBytes: readFileSync(waypointMain),
      mainMtime: statSync(waypointMain).mtimeMs,
    };

    const projectDir = await createProject(baseConfig());
    const result = await runTool("mc.world", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      worlds: Array<{
        dir: string;
        name: string;
        level: Record<string, unknown>;
        waypoints: { files: Array<{ path: string; entries: Array<Record<string, unknown>> }>; total: number };
      }>;
      warnings: string[];
    };
    expect(data.worlds).toHaveLength(1);
    const world = data.worlds[0]!;
    expect(world.dir).toBe(worldDir);
    expect(world.name).toBe("TestWorld");
    expect(world.level).toEqual({
      levelName: "Test World",
      spawnX: 12,
      spawnY: 64,
      spawnZ: -7,
      gameType: 1,
      versionName: "1.21.1",
      lastPlayed: 1700000000000,
    });
    expect(world.waypoints.total).toBe(3);
    expect(world.waypoints.files).toHaveLength(2);
    const mainFile = world.waypoints.files.find((f) => f.path === waypointMain)!;
    expect(mainFile.entries).toEqual([
      {
        name: "Harbor",
        initials: "",
        x: 10,
        y: 64,
        z: -20,
        color: 4,
        disabled: false,
        type: 0,
        set: 0,
      },
      {
        name: "Gate",
        initials: "G",
        x: 5,
        y: 70,
        z: 8,
        color: 2,
        disabled: true,
        type: 1,
        set: 0,
      },
    ]);
    const backupFile = world.waypoints.files.find((f) => f.path === waypointBackup)!;
    expect(backupFile.entries[0]).toMatchObject({
      name: "Camp",
      initials: "C",
      x: 100,
      y: 80,
      z: 200,
      disabled: false,
    });
    expect(data.warnings.some((w) => /Skipped unrecognized waypoint line/.test(w))).toBe(true);

    // Read-only assertions.
    expect(statSync(levelPath).mtimeMs).toBe(before.levelMtime);
    expect(readFileSync(levelPath).equals(before.levelBytes)).toBe(true);
    expect(readFileSync(waypointMain, "utf8")).toBe(before.mainBytes.toString("utf8"));
    expect(statSync(waypointMain).mtimeMs).toBe(before.mainMtime);
  });

  it("filters by world and warns for an unknown filter", async () => {
    const fixture = makeInstanceFixture("gse-test", ["TestWorld", "SecondWorld"]);
    writeFileSync(join(fixture.savesDir, "TestWorld", "level.dat"), makeLevelDat());
    writeFileSync(join(fixture.savesDir, "SecondWorld", "level.dat"), makeLevelDat());
    const projectDir = await createProject(baseConfig());

    const filtered = await runTool("mc.world", { project: projectDir, world: "TestWorld" }, { cwd: workdir });
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) return;
    const filteredData = filtered.data as { worlds: Array<{ name: string }>; warnings: string[] };
    expect(filteredData.worlds.map((w) => w.name)).toEqual(["TestWorld"]);

    const missing = await runTool("mc.world", { project: projectDir, world: "Nope" }, { cwd: workdir });
    expect(missing.ok).toBe(true);
    if (!missing.ok) return;
    const missingData = missing.data as { worlds: unknown[]; warnings: string[] };
    expect(missingData.worlds).toEqual([]);
    expect(missingData.warnings.some((w) => w.includes("Nope"))).toBe(true);
  });

  it("handles missing saves, missing world and corrupt level.dat gracefully", async () => {
    // Missing saves directory.
    const noSavesDir = await createProject(
      baseConfig({ savesDir: join(workdir, "no-such-saves") }),
    );
    const noSaves = await runTool("mc.world", { project: noSavesDir }, { cwd: workdir });
    expect(noSaves.ok).toBe(true);
    if (!noSaves.ok) return;
    const noSavesData = noSaves.data as { worlds: unknown[]; warnings: string[] };
    expect(noSavesData.worlds).toEqual([]);
    expect(noSavesData.warnings.some((w) => /Saves directory does not exist/.test(w))).toBe(true);

    // Second project with worlds: one missing level.dat, one corrupt.
    rmSync(join(workdir, "project"), { recursive: true, force: true });
    const fixture = makeInstanceFixture("gse-test", ["NoLevel", "Corrupt"]);
    writeFileSync(join(fixture.savesDir, "Corrupt", "level.dat"), "not a gzipped nbt file");
    const projectDir = await createProject(baseConfig());
    const result = await runTool("mc.world", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as {
      worlds: Array<{ name: string; level: Record<string, unknown>; waypoints: { total: number } }>;
      warnings: string[];
    };
    expect(data.worlds.map((w) => w.name).sort()).toEqual(["Corrupt", "NoLevel"]);
    for (const world of data.worlds) {
      expect(world.level).toEqual({
        levelName: null,
        spawnX: null,
        spawnY: null,
        spawnZ: null,
        gameType: null,
        versionName: null,
        lastPlayed: null,
      });
      expect(world.waypoints.total).toBe(0);
    }
    expect(data.warnings.some((w) => /has no level\.dat/.test(w))).toBe(true);
    expect(data.warnings.some((w) => /Could not parse level\.dat/.test(w))).toBe(true);
  });
});

describe("mc.autoop tool", () => {
  it("writes ops.json for the dev world", async () => {
    const fixture = makeInstanceFixture("gse-test", ["TestWorld"]);
    writeAccounts();
    const projectDir = await createProject(baseConfig());
    const result = await runTool("mc.autoop", { project: projectDir }, { cwd: workdir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as { skipped: boolean; opsPath?: string };
    expect(data.skipped).toBe(false);
    const opsPath = join(fixture.savesDir, "TestWorld", "ops.json");
    expect(data.opsPath).toBe(opsPath);
    expect(existsSync(opsPath)).toBe(true);
  });

  it("reports skipped when disabled and errors for non-allowlisted instances", async () => {
    makeInstanceFixture("gse-test", ["TestWorld"]);
    const disabledDir = await createProject(baseConfig({ autoOp: false }));
    const disabled = await runTool("mc.autoop", { project: disabledDir }, { cwd: workdir });
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;
    expect((disabled.data as { skipped: boolean }).skipped).toBe(true);

    rmSync(join(workdir, "project"), { recursive: true, force: true });
    makeInstanceFixture("other-instance", ["TestWorld"]);
    const otherDir = await createProject(baseConfig({ instance: "other-instance" }));
    const other = await runTool("mc.autoop", { project: otherDir }, { cwd: workdir });
    expect(other.ok).toBe(false);
    if (other.ok) return;
    expect(other.error).toMatch(/allowlisted/);
  });
});
