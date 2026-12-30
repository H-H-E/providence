import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cliPath = resolve(import.meta.dirname, "cli.ts");
const builderDir = resolve(import.meta.dirname, "..");
const tsxBin = join(builderDir, "node_modules", ".bin", "tsx");

let workdir: string;
let stateDir: string;

function runCli(args: string[], cwd = workdir): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    tsxBin,
    [cliPath, ...args],
    {
      cwd,
      env: { ...process.env, PROVIDENCE_BUILDER_STATE: stateDir },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-cli-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-state-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("CLI", () => {
  it("prints help with commands", () => {
    const result = runCli(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("providence-builder");
    expect(result.stdout).toContain("project init");
    expect(result.stdout).toContain("changeset apply");
    expect(result.stdout).toContain("MCP server");
  });

  it("runs project init -> changeset apply -> validate via positional args and JSON output", () => {
    const dir = join(workdir, "cli-project");
    const init = runCli(["project", "init", "cli_starter", "--dir", dir, "--title", "CLI Starter"]);
    expect(init.status, init.stderr).toBe(0);
    const initJson = JSON.parse(init.stdout);
    expect(initJson.ok).toBe(true);
    const changeSetId = initJson.data.changeSetId as string;

    const apply = runCli(["changeset", "apply", changeSetId]);
    expect(apply.status, apply.stderr).toBe(0);
    expect(JSON.parse(apply.stdout).ok).toBe(true);

    const validate = runCli(["validate", dir]);
    expect(validate.status, validate.stderr).toBe(0);
    const validated = JSON.parse(validate.stdout);
    expect(validated.ok).toBe(true);
    expect(validated.data.valid).toBe(true);
    expect(validated.data.packId).toBe("cli_starter");
  });

  it("accepts --input JSON and --cwd", () => {
    const dir = join(workdir, "cwd-project");
    const init = runCli(["project", "init", "cwd_starter", "--input", JSON.stringify({ dir })]);
    expect(init.status, init.stderr).toBe(0);
    const apply = runCli(["changeset", "apply", JSON.parse(init.stdout).data.changeSetId]);
    expect(apply.status).toBe(0);
    const info = runCli(["project", "info"], dir);
    expect(info.status, info.stderr).toBe(0);
    expect(JSON.parse(info.stdout).data.packId).toBe("cwd_starter");
  });

  it("accepts a dotted tool name and --npc for capabilities.show", () => {
    const dir = join(workdir, "cap-project");
    const init = runCli(["project", "init", "cap_starter", "--dir", dir]);
    expect(init.status, init.stderr).toBe(0);
    const apply = runCli(["changeset", "apply", JSON.parse(init.stdout).data.changeSetId]);
    expect(apply.status, apply.stderr).toBe(0);
    const caps = runCli([
      "capabilities.show",
      "--project",
      dir,
      "--npc",
      "keeper",
    ]);
    expect(caps.status, caps.stderr).toBe(0);
    const payload = JSON.parse(caps.stdout);
    expect(payload.ok).toBe(true);
    expect(payload.data.project.cast.map((c: { id: string }) => c.id)).toEqual(["keeper"]);
    expect(payload.data.policies.length).toBeGreaterThan(0);
  });

  it("returns non-zero exit and JSON error for bad input and unknown commands", () => {
    const bad = runCli(["project", "init", "Bad Id!"]);
    expect(bad.status).toBe(1);
    const parsed = JSON.parse(bad.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("Invalid input");

    const unknown = runCli(["definitely", "missing"]);
    expect(unknown.status).toBe(1);
    expect(JSON.parse(unknown.stderr).error).toContain("Unknown command");
  });
});

void builderDir;
