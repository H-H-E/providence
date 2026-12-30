import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import "../tools.js";
import { applyChangeSet } from "../changeset.js";
import { listTools, runTool } from "../registry.js";

const builderDir = resolve(import.meta.dirname, "../..");
const cliPath = resolve(import.meta.dirname, "../cli.ts");
const tsxBin = join(builderDir, "node_modules", ".bin", "tsx");

let workdir: string;
let stateDir: string;
let projectDir: string;
let client: Client;
let transport: StdioClientTransport;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-mcp-stdio-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
  projectDir = join(workdir, "lanternwick");
  const proposed = await runTool("project.init", { id: "lanternwick", dir: projectDir }, { cwd: workdir });
  if (!proposed.ok) throw new Error("init failed");
  const applied = applyChangeSet((proposed.data as { changeSetId: string }).changeSetId);
  if (!applied.ok) throw new Error("apply failed");

  transport = new StdioClientTransport({
    command: tsxBin,
    args: [cliPath, "mcp", "--cwd", projectDir],
    env: { ...process.env, PROVIDENCE_BUILDER_STATE: stateDir } as Record<string, string>,
    stderr: "ignore",
  });
  client = new Client({ name: "builder-stdio-test", version: "0.0.1" });
  await client.connect(transport);
});

afterEach(async () => {
  await client.close();
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("MCP stdio server", () => {
  it("serves tools and resources over real stdio transport", async () => {
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(listTools().map((t) => t.name).sort());

    const result = await client.callTool({ name: "validate", arguments: {} });
    expect(result.isError).toBe(false);
    const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
    const payload = JSON.parse(text);
    expect(payload.ok).toBe(true);
    expect(payload.data.packId).toBe("lanternwick");

    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toContain("providence-builder://project/pack");
    const pack = await client.readResource({ uri: "providence-builder://project/pack" });
    const packText = (pack.contents[0] as { text?: string }).text ?? "";
    expect(JSON.parse(packText).manifest.id).toBe("lanternwick");
  }, 30_000);
});
