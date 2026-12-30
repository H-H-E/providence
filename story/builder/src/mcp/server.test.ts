import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import "../tools.js";
import { applyChangeSet } from "../changeset.js";
import { listTools, runTool } from "../registry.js";
import { createMcpServer } from "./server.js";

let workdir: string;
let stateDir: string;
let projectDir: string;
let client: Client;
let server: Server;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  if (!content || content[0]?.type !== "text" || content[0].text === undefined) {
    throw new Error("Expected text content");
  }
  return content[0].text;
}

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-mcp-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
  projectDir = join(workdir, "lanternwick");
  const proposed = await runTool("project.init", { id: "lanternwick", dir: projectDir }, { cwd: workdir });
  if (!proposed.ok) throw new Error("init failed");
  const applied = applyChangeSet((proposed.data as { changeSetId: string }).changeSetId);
  if (!applied.ok) throw new Error("apply failed");

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  server = createMcpServer({ cwd: projectDir });
  client = new Client({ name: "builder-test", version: "0.0.1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("MCP server parity with registry", () => {
  it("lists every registered tool with a usable object input schema", async () => {
    const listed = await client.listTools();
    const registryNames = listTools().map((t) => t.name).sort();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(registryNames);
    for (const tool of listed.tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations?.readOnlyHint).toBeTypeOf("boolean");
    }
  });

  it("returned results match direct runTool output for a read-only tool", async () => {
    const viaMcp = await client.callTool({ name: "validate", arguments: {} });
    expect(viaMcp.isError).toBe(false);
    const viaRegistry = await runTool("validate", {}, { cwd: projectDir });
    expect(JSON.parse(textOf(viaMcp))).toEqual(JSON.parse(JSON.stringify(viaRegistry)));
  });

  it("runs a two-step edit then apply entirely through MCP", async () => {
    const edit = await client.callTool({
      name: "story.edit",
      arguments: {
        ops: [{ op: "set", path: "manifest.title", value: "MCP Revised" }],
        description: "rename via mcp",
      },
    });
    expect(edit.isError).toBe(false);
    const editPayload = JSON.parse(textOf(edit));
    expect(editPayload.ok).toBe(true);
    expect(editPayload.data.files[0].path).toBe("manifest.yaml");
    // Not yet written.
    expect(JSON.parse(textOf(await client.callTool({ name: "story.show", arguments: {} }))).data.pack.manifest.title)
      .toBe("Lanternwick");

    const apply = await client.callTool({
      name: "changeset.apply",
      arguments: { changeSetId: editPayload.data.changeSetId },
    });
    expect(apply.isError).toBe(false);
    expect(JSON.parse(textOf(apply)).ok).toBe(true);
    expect(readFileSync(join(projectDir, "manifest.yaml"), "utf8")).toContain("MCP Revised");
  });

  it("reports unknown tools and invalid input as errors", async () => {
    const unknown = await client.callTool({ name: "does.not.exist", arguments: {} });
    expect(unknown.isError).toBe(true);
    expect(JSON.parse(textOf(unknown)).error).toContain("Unknown tool");

    const bad = await client.callTool({ name: "project.info", arguments: { project: 123 } });
    expect(bad.isError).toBe(true);
    const payload = JSON.parse(textOf(bad));
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("Invalid input");
  });
});

describe("MCP resources", () => {
  it("lists schema, project and report resources plus the file template", async () => {
    const listed = await client.listResources();
    const uris = listed.resources.map((r) => r.uri);
    expect(uris).toContain("providence-builder://schema/story-pack");
    expect(uris).toContain("providence-builder://schema/sections");
    expect(uris).toContain("providence-builder://schema/capabilities");
    expect(uris).toContain("providence-builder://project/pack");
    expect(uris).toContain("providence-builder://project/info");
    expect(uris).toContain("providence-builder://project/validation");
    expect(uris).toContain("providence-builder://project/balance");
    expect(uris).toContain("providence-builder://project/change-sets");
    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toContain(
      "providence-builder://project/file/{path}",
    );
  });

  it("reads project pack, schema, files and reports", async () => {
    const packRes = await client.readResource({ uri: "providence-builder://project/pack" });
    const packText = (packRes.contents[0] as { text?: string }).text ?? "";
    expect(JSON.parse(packText).manifest.id).toBe("lanternwick");

    const schemaRes = await client.readResource({ uri: "providence-builder://schema/story-pack" });
    const schema = JSON.parse((schemaRes.contents[0] as { text?: string }).text ?? "{}");
    expect(schema.type).toBe("object");
    expect(schema.properties).toHaveProperty("manifest");

    const capabilitiesRes = await client.readResource({
      uri: "providence-builder://schema/capabilities",
    });
    const capabilities = JSON.parse(
      (capabilitiesRes.contents[0] as { text?: string }).text ?? "{}",
    );
    expect(capabilities.policies.map((policy: { id: string }) => policy.id)).toContain(
      "shop:open_shop",
    );
    expect(capabilities.emitters).toEqual(["micro", "macro", "pack", "engine"]);

    const viaMcpCaps = await client.callTool({ name: "capabilities.show", arguments: {} });
    expect(viaMcpCaps.isError).toBe(false);
    const viaRegistryCaps = await runTool("capabilities.show", {}, { cwd: projectDir });
    expect(JSON.parse(textOf(viaMcpCaps))).toEqual(JSON.parse(JSON.stringify(viaRegistryCaps)));

    const fileRes = await client.readResource({ uri: "providence-builder://project/file/cast.yaml" });
    expect((fileRes.contents[0] as { text?: string }).text ?? "").toContain("keeper");

    const balanceRes = await client.readResource({ uri: "providence-builder://project/balance" });
    const balancePayload = JSON.parse((balanceRes.contents[0] as { text?: string }).text ?? "{}");
    expect(balancePayload).toHaveProperty("ok");
  });

  it("rejects file resource paths that escape the project", async () => {
    writeFileSync(join(workdir, "secret.txt"), "nope");
    await expect(
      client.readResource({ uri: "providence-builder://project/file/..%2Fsecret.txt" }),
    ).rejects.toThrow();
  });
});
