import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BuilderConfigSchema } from "../config.js";
import {
  ALLOWED_DEV_INSTANCES,
  assertAllowedDevInstance,
  isAllowedDevInstance,
  readSignedInPrismAccount,
  resolvePrismBinary,
  resolvePrismDataRoot,
} from "./prism.js";

const SECRET = "super-secret-access-token-do-not-leak";
const REFRESH = "super-secret-refresh-token-do-not-leak";
const YGG_TOKEN = "ygg-secret-token-do-not-leak";
const OTHER_SECRET = "other-account-secret-token-do-not-leak";
const UUID = "11111111-2222-3333-4444-555555555555";

let tmp: string;
const originalPrismBin = process.env.PROVIDENCE_BUILDER_PRISM_BIN;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pvb-prism-"));
});

afterEach(() => {
  if (originalPrismBin === undefined) delete process.env.PROVIDENCE_BUILDER_PRISM_BIN;
  else process.env.PROVIDENCE_BUILDER_PRISM_BIN = originalPrismBin;
  rmSync(tmp, { recursive: true, force: true });
});

function account(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "MSA",
    active: true,
    profile: { id: UUID, name: "DevPlayer" },
    username: "dev@example.com",
    msa: { access_token: SECRET, refresh_token: REFRESH, expires_in: 3600 },
    ygg: { token: YGG_TOKEN, session: "ygg-session-do-not-leak" },
    ...overrides,
  };
}

function writeAccounts(value: unknown): string {
  writeFileSync(join(tmp, "accounts.json"), JSON.stringify(value, null, 2));
  return tmp;
}

describe("prism allowlist", () => {
  it("only allows gse-test", () => {
    expect([...ALLOWED_DEV_INSTANCES]).toEqual(["gse-test"]);
    expect(isAllowedDevInstance("gse-test")).toBe(true);
    expect(isAllowedDevInstance("other-instance")).toBe(false);
    expect(isAllowedDevInstance("gse-test/../other")).toBe(false);
    expect(() => assertAllowedDevInstance("gse-test")).not.toThrow();
    expect(() => assertAllowedDevInstance("other-instance")).toThrow(/allowlisted/);
  });
});

describe("resolvePrismDataRoot", () => {
  it("resolves the parent of the instances directory so accounts.json sits beside instances/", () => {
    const config = BuilderConfigSchema.parse({
      dev: { instance: "gse-test", instancesDir: join(tmp, "instances") },
    });
    expect(resolvePrismDataRoot(config)).toBe(tmp);
    writeAccounts({ accounts: [account()] });
    expect(existsSync(join(resolvePrismDataRoot(config), "accounts.json"))).toBe(true);
    expect(readSignedInPrismAccount(resolvePrismDataRoot(config))).toEqual({
      name: "DevPlayer",
      uuid: UUID,
    });
  });
});

describe("readSignedInPrismAccount", () => {
  it("picks the active account from { accounts: [...] } and returns only name/uuid", () => {
    const dataRoot = writeAccounts({
      formatVersion: 3,
      accounts: [
        account({
          active: false,
          profile: { id: "99999999-9999-9999-9999-999999999999", name: "Other" },
          msa: { access_token: OTHER_SECRET },
        }),
        account(),
      ],
    });
    const result = readSignedInPrismAccount(dataRoot);
    expect(result).toEqual({ name: "DevPlayer", uuid: UUID });
    expect(Object.keys(result).sort()).toEqual(["name", "uuid"]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(REFRESH);
    expect(serialized).not.toContain(YGG_TOKEN);
    expect(serialized).not.toContain(OTHER_SECRET);
    expect(serialized).not.toContain("dev@example.com");
  });

  it("accepts a bare array and falls back to username when profile.name is absent", () => {
    const dataRoot = writeAccounts([
      account({
        active: false,
        profile: { id: UUID },
        username: "FallbackName",
      }),
    ]);
    const result = readSignedInPrismAccount(dataRoot);
    expect(result).toEqual({ name: "FallbackName", uuid: UUID });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("ignores a single inactive account's secrets and picks the single account", () => {
    const dataRoot = writeAccounts([account({ active: false })]);
    expect(readSignedInPrismAccount(dataRoot)).toEqual({ name: "DevPlayer", uuid: UUID });
  });

  it("errors clearly when accounts are missing, malformed, or ambiguous", () => {
    expect(() => readSignedInPrismAccount(join(tmp, "missing"))).toThrow(/accounts\.json not found/);

    writeFileSync(join(tmp, "accounts.json"), "{not json");
    expect(() => readSignedInPrismAccount(tmp)).toThrow(/not valid JSON/);

    writeAccounts({ something: "else" });
    expect(() => readSignedInPrismAccount(tmp)).toThrow(/unexpected format/);

    writeAccounts({ accounts: [] });
    expect(() => readSignedInPrismAccount(tmp)).toThrow(/No PrismLauncher accounts/);

    writeAccounts({
      accounts: [
        account({ active: false }),
        account({ active: false, profile: { id: UUID, name: "Second" } }),
      ],
    });
    expect(() => readSignedInPrismAccount(tmp)).toThrow(/No active PrismLauncher account/);

    writeAccounts({ accounts: [account({ profile: { name: "NoId" } })] });
    expect(() => readSignedInPrismAccount(tmp)).toThrow(/profile id/);

    writeAccounts({ accounts: [account({ profile: { id: UUID }, username: undefined })] });
    expect(() => readSignedInPrismAccount(tmp)).toThrow(/profile name/);
  });

  it("never leaks tokens in error messages", () => {
    const dataRoot = writeAccounts([account({ profile: { name: "NoId" }, msa: { access_token: SECRET } })]);
    try {
      readSignedInPrismAccount(dataRoot);
      throw new Error("expected failure");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toMatch(/profile id/);
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(REFRESH);
    }
  });
});

describe("resolvePrismBinary", () => {
  it("honors PROVIDENCE_BUILDER_PRISM_BIN and rejects missing paths", () => {
    const script = join(tmp, "fake-prism.sh");
    writeFileSync(script, "#!/bin/sh\nexit 0\n");
    chmodSync(script, 0o755);
    process.env.PROVIDENCE_BUILDER_PRISM_BIN = script;
    expect(resolvePrismBinary()).toBe(script);

    process.env.PROVIDENCE_BUILDER_PRISM_BIN = join(tmp, "missing-prism");
    expect(() => resolvePrismBinary()).toThrow(/PROVIDENCE_BUILDER_PRISM_BIN does not exist/);
  });
});
