import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BuilderConfigSchema, type BuilderConfig } from "../config.js";
import { autoOpDevAccount, resolveDevWorldDir } from "./ops.js";

const UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const ACCOUNT_NAME = "DevPlayer";
const SECRET = "secret-access-token-should-never-appear";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pvb-ops-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface FixtureOptions {
  instance?: string;
  worlds?: string[];
  accounts?: boolean;
}

function writeFixture(opts: FixtureOptions = {}): void {
  const instance = opts.instance ?? "gse-test";
  const savesDir = join(tmp, "instances", instance, "minecraft", "saves");
  mkdirSync(savesDir, { recursive: true });
  for (const world of opts.worlds ?? ["DevWorld"]) {
    mkdirSync(join(savesDir, world), { recursive: true });
  }
  if (opts.accounts !== false) {
    writeFileSync(
      join(tmp, "accounts.json"),
      JSON.stringify({
        accounts: [
          {
            type: "MSA",
            active: true,
            profile: { id: UUID, name: ACCOUNT_NAME },
            msa: { access_token: SECRET, refresh_token: `${SECRET}-refresh` },
          },
        ],
      }),
    );
  }
}

function makeConfig(devOverrides: Record<string, unknown> = {}): BuilderConfig {
  return BuilderConfigSchema.parse({
    dev: {
      instance: "gse-test",
      instancesDir: join(tmp, "instances"),
      autoOp: true,
      ...devOverrides,
    },
  });
}

function savesDirOf(instance = "gse-test"): string {
  return join(tmp, "instances", instance, "minecraft", "saves");
}

describe("resolveDevWorldDir", () => {
  it("auto-detects a single world", () => {
    writeFixture({ worlds: ["DevWorld"] });
    expect(resolveDevWorldDir(makeConfig())).toBe(join(savesDirOf(), "DevWorld"));
  });

  it("uses config.dev.world when set", () => {
    writeFixture({ worlds: ["Alpha", "Beta"] });
    expect(resolveDevWorldDir(makeConfig({ world: "Beta" }))).toBe(join(savesDirOf(), "Beta"));
  });

  it("errors with the world list when multiple or no worlds exist", () => {
    writeFixture({ worlds: ["Alpha", "Beta"] });
    expect(() => resolveDevWorldDir(makeConfig())).toThrow(/Alpha, Beta/);

    rmSync(join(savesDirOf(), "Alpha"), { recursive: true, force: true });
    rmSync(join(savesDirOf(), "Beta"), { recursive: true, force: true });
    expect(() => resolveDevWorldDir(makeConfig())).toThrow(/No Minecraft worlds/);
  });

  it("errors for a missing explicit world with available names", () => {
    writeFixture({ worlds: ["DevWorld"] });
    expect(() => resolveDevWorldDir(makeConfig({ world: "Missing" }))).toThrow(
      /does not exist.*DevWorld/,
    );
  });

  it("rejects worlds that escape the saves directory", () => {
    writeFixture({ worlds: ["DevWorld"] });
    expect(() => resolveDevWorldDir(makeConfig({ world: "../../x" }))).toThrow(/escapes/);
    expect(() => resolveDevWorldDir(makeConfig({ world: "/tmp/elsewhere" }))).toThrow(/escapes/);
    expect(() => resolveDevWorldDir(makeConfig({ world: "DevWorld/nested" }))).toThrow(
      /direct subdirectory/,
    );
  });

  it("errors when the saves directory is missing", () => {
    const config = makeConfig({ savesDir: join(tmp, "no-saves") });
    expect(() => resolveDevWorldDir(config)).toThrow(/saves directory does not exist/i);
  });
});

describe("autoOpDevAccount", () => {
  it("creates ops.json with the signed-in account at level 4", () => {
    writeFixture();
    const config = makeConfig();
    const result = autoOpDevAccount({ config });
    expect(result.skipped).toBe(false);
    if (result.skipped) return;
    expect(result.action).toBe("added");
    expect(result.added).toBe(true);
    expect(result.updated).toBe(false);
    expect(result.name).toBe(ACCOUNT_NAME);
    expect(result.uuid).toBe(UUID);
    expect(result.worldDir).toBe(join(savesDirOf(), "DevWorld"));
    expect(result.opsPath).toBe(join(savesDirOf(), "DevWorld", "ops.json"));
    expect(JSON.stringify(result)).not.toContain(SECRET);

    const parsed = JSON.parse(readFileSync(result.opsPath, "utf8")) as unknown[];
    expect(parsed).toEqual([
      { uuid: UUID, name: ACCOUNT_NAME, level: 4, bypassesPlayerLimit: false },
    ]);
    expect(readdirSync(join(savesDirOf(), "DevWorld"))).toEqual(["ops.json"]);
  });

  it("preserves other ops entries and updates an existing entry for the same uuid", () => {
    writeFixture();
    const worldDir = join(savesDirOf(), "DevWorld");
    const other = { uuid: "other-uuid", name: "Other", level: 4, bypassesPlayerLimit: false };
    writeFileSync(
      join(worldDir, "ops.json"),
      JSON.stringify(
        [
          other,
          { uuid: UUID, name: "OldName", level: 1, bypassesPlayerLimit: true, extra: "kept" },
        ],
        null,
        2,
      ),
    );
    const result = autoOpDevAccount({ config: makeConfig() });
    expect(result.skipped).toBe(false);
    if (result.skipped) return;
    expect(result.action).toBe("updated");
    expect(result.added).toBe(false);
    expect(result.updated).toBe(true);

    const parsed = JSON.parse(readFileSync(result.opsPath, "utf8")) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual(other);
    expect(parsed[1]).toMatchObject({
      uuid: UUID,
      name: ACCOUNT_NAME,
      level: 4,
      bypassesPlayerLimit: false,
      extra: "kept",
    });
  });

  it("returns a skipped result when dev.autoOp is disabled and writes nothing", () => {
    writeFixture({ accounts: false });
    const result = autoOpDevAccount({ config: makeConfig({ autoOp: false }) });
    expect(result.skipped).toBe(true);
    if (!result.skipped) return;
    expect(result.reason).toMatch(/autoOp is disabled/);
    expect(existsSync(join(savesDirOf(), "DevWorld", "ops.json"))).toBe(false);
  });

  it("rejects non-allowlisted instances", () => {
    writeFixture({ instance: "other-instance", worlds: ["DevWorld"] });
    expect(() => autoOpDevAccount({ config: makeConfig({ instance: "other-instance" }) })).toThrow(
      /allowlisted/,
    );
    expect(
      existsSync(join(tmp, "instances", "other-instance", "minecraft", "saves", "DevWorld", "ops.json")),
    ).toBe(false);
  });

  it("rejects world path escapes and writes nothing outside the saves dir", () => {
    writeFixture({ worlds: ["DevWorld"] });
    expect(() => autoOpDevAccount({ config: makeConfig({ world: "../../x" }) })).toThrow(/escapes/);
    expect(existsSync(join(tmp, "x", "ops.json"))).toBe(false);
    expect(existsSync(join(tmp, "instances", "x", "ops.json"))).toBe(false);
  });

  it("fails loudly on malformed existing ops.json without overwriting it", () => {
    writeFixture();
    const opsPath = join(savesDirOf(), "DevWorld", "ops.json");
    writeFileSync(opsPath, "{broken");
    expect(() => autoOpDevAccount({ config: makeConfig() })).toThrow(/not valid JSON/);
    expect(readFileSync(opsPath, "utf8")).toBe("{broken");
  });

  it("fails when accounts.json is missing and leaves ops.json untouched", () => {
    writeFixture({ accounts: false });
    expect(() => autoOpDevAccount({ config: makeConfig() })).toThrow(/accounts\.json not found/);
    expect(existsSync(join(savesDirOf(), "DevWorld", "ops.json"))).toBe(false);
  });
});
