import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import { StoryPackSchema } from "@providence/story/schema/story-pack";
import { auditStoryPack } from "@providence/story/audit/audit";
import { capabilityCatalogSummary } from "../capabilities.js";
import { loadBuilderConfig } from "../config.js";
import { listPendingChangeSets } from "../changeset.js";
import { loadProject } from "../project.js";
import { getTool, listTools, runTool, type ToolContext } from "../registry.js";
import "../tools.js";

export const SERVER_NAME = "providence-builder";
export const SERVER_VERSION = "1.0.0";

export interface McpServerOptions {
  /** Base working directory for relative project paths. */
  cwd?: string;
}

const URI_SCHEME = "providence-builder://";

export function toolInputJsonSchema(input: unknown): Record<string, unknown> {
  const schema = zodToJsonSchema(input as never, {
    $refStrategy: "none",
    target: "jsonSchema7",
  }) as Record<string, unknown>;
  delete schema.$schema;
  if (schema.type !== "object") {
    return { type: "object", properties: {}, ...schema };
  }
  return schema;
}

function isProjectDir(dir: string): boolean {
  try {
    return existsSync(join(dir, "builder.yaml")) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function projectResources(cwd: string): Array<{
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}> {
  if (!isProjectDir(cwd)) return [];
  return [
    {
      uri: `${URI_SCHEME}project/info`,
      name: "Project info",
      description: "Project configuration, pack summary, modular files and validation state.",
      mimeType: "application/json",
    },
    {
      uri: `${URI_SCHEME}project/pack`,
      name: "Story pack",
      description: "The parsed GSE StoryPack for this project (JSON).",
      mimeType: "application/json",
    },
    {
      uri: `${URI_SCHEME}project/validation`,
      name: "Validation report",
      description: "Latest GSE schema/validator report for the project pack.",
      mimeType: "application/json",
    },
    {
      uri: `${URI_SCHEME}project/audit`,
      name: "Pack audit",
      description: "GSE static pack audit findings (money, facts/plot, prompt budgets).",
      mimeType: "application/json",
    },
    {
      uri: `${URI_SCHEME}project/balance`,
      name: "Balance report",
      description: "Full balance pass report (findings and proposed diffs) for this project.",
      mimeType: "application/json",
    },
    {
      uri: `${URI_SCHEME}project/change-sets`,
      name: "Pending change sets",
      description: "Pending two-step change sets awaiting explicit apply.",
      mimeType: "application/json",
    },
  ];
}

function schemaResources(): Array<{
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}> {
  return [
    {
      uri: `${URI_SCHEME}schema/story-pack`,
      name: "StoryPack JSON Schema",
      description: "JSON Schema derived from the GSE StoryPack Zod schema.",
      mimeType: "application/json",
    },
    {
      uri: `${URI_SCHEME}schema/sections`,
      name: "Pack sections",
      description: "Top-level pack sections, their modular file names and required/optional status.",
      mimeType: "application/json",
    },
    {
      uri: `${URI_SCHEME}schema/capabilities`,
      name: "Capability policy catalog",
      description:
        "Central GSE capability policy catalog: classes, emitters, approval rules, requirements, setup, params and budgets.",
      mimeType: "application/json",
    },
  ];
}

function safeProjectFile(projectRoot: string, relPath: string): string {
  const abs = resolve(projectRoot, relPath);
  const rel = relative(resolve(projectRoot), abs);
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) {
    throw new McpError(ErrorCode.InvalidParams, `Path escapes the project: ${relPath}`);
  }
  if (!existsSync(abs)) {
    throw new McpError(ErrorCode.InvalidParams, `File not found: ${relPath}`);
  }
  if (statSync(abs).isDirectory()) {
    throw new McpError(ErrorCode.InvalidParams, `Path is a directory: ${relPath}`);
  }
  if (statSync(abs).size > 1024 * 1024) {
    throw new McpError(ErrorCode.InvalidParams, `File is too large to read as a resource: ${relPath}`);
  }
  return abs;
}

function mimeForFile(path: string): string {
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".toml")) return "application/toml";
  if (path.endsWith(".yaml") || path.endsWith(".yml")) return "application/yaml";
  if (path.endsWith(".md")) return "text/markdown";
  return "text/plain";
}

export function createMcpServer(options: McpServerOptions = {}): Server {
  const cwd = options.cwd ?? process.env.PROVIDENCE_BUILDER_CWD ?? process.cwd();
  const ctx: ToolContext = { cwd };

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions:
        "Providence Builder authoring tools. Mutations are two-step: propose returns a change set with a diff, then call changeset.apply with its changeSetId. Read project docs via builder resources.",
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: listTools().map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: toolInputJsonSchema(tool.input) as {
          type: "object";
          properties?: Record<string, object>;
          required?: string[];
        },
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: !tool.readOnly,
        },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const tool = getTool(name);
    if (!tool) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: false, error: `Unknown tool '${name}'` }, null, 2),
          },
        ],
        isError: true,
      };
    }
    const result = await runTool(name, request.params.arguments ?? {}, ctx);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      isError: !result.ok,
    };
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [...schemaResources(), ...projectResources(cwd)],
    };
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    return {
      resourceTemplates: [
        {
          uriTemplate: `${URI_SCHEME}project/file/{path}`,
          name: "Project file",
          description: "Read a file from the current builder project (read-only).",
          mimeType: "text/plain",
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (!uri.startsWith(URI_SCHEME)) {
      throw new McpError(ErrorCode.InvalidParams, `Unsupported resource URI: ${uri}`);
    }
    const path = uri.slice(URI_SCHEME.length);
    if (path === "schema/story-pack") {
      const schema = zodToJsonSchema(StoryPackSchema as never, {
        $refStrategy: "none",
        target: "jsonSchema7",
      });
      return {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(schema, null, 2) }],
      };
    }
    if (path === "schema/sections") {
      const sections = {
        required: ["manifest", "bounds", "zones", "cast", "plot"],
        optional: ["leads", "map", "shops", "recipes", "extensions"],
        files: {
          manifest: "manifest.yaml",
          bounds: "bounds.yaml",
          zones: "zones.yaml",
          cast: "cast.yaml",
          leads: "leads.yaml",
          plot: "plot.yaml",
          map: "map.yaml",
          shops: "shops.yaml",
          recipes: "recipes.yaml",
          extensions: "extensions.yaml",
        },
        note: "leads.yaml and extensions.yaml are read when present; optional files may be omitted.",
      };
      return {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(sections, null, 2) }],
      };
    }
    if (path === "schema/capabilities") {
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(capabilityCatalogSummary(), null, 2),
          },
        ],
      };
    }
    if (path.startsWith("project/")) {
      if (!isProjectDir(cwd)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `No builder project at ${cwd} (missing builder.yaml); set PROVIDENCE_BUILDER_CWD or run in a project.`,
        );
      }
      if (path === "project/info") {
        const project = loadProject(cwd);
        return {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(
                {
                  root: project.root,
                  packId: project.pack.manifest.id,
                  version: project.pack.manifest.version,
                  title: project.pack.manifest.title,
                  files: project.files,
                  counts: {
                    zones: project.pack.zones.length,
                    cast: project.pack.cast.length,
                    leads: project.pack.leads.length,
                    nodes: project.pack.plot.nodes.length,
                  },
                  config: loadBuilderConfig(project.root),
                  validation: project.validation,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      if (path === "project/pack") {
        const project = loadProject(cwd);
        return {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(project.pack, null, 2) }],
        };
      }
      if (path === "project/validation") {
        const project = loadProject(cwd);
        return {
          contents: [
            { uri, mimeType: "application/json", text: JSON.stringify(project.validation, null, 2) },
          ],
        };
      }
      if (path === "project/audit") {
        const project = loadProject(cwd);
        return {
          contents: [
            { uri, mimeType: "application/json", text: JSON.stringify(auditStoryPack(project.pack), null, 2) },
          ],
        };
      }
      if (path === "project/balance") {
        const result = await runTool("balance.report", {}, ctx);
        return {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(result, null, 2) }],
        };
      }
      if (path === "project/change-sets") {
        return {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify({ changeSets: listPendingChangeSets(resolve(cwd)) }, null, 2),
            },
          ],
        };
      }
      if (path.startsWith("project/file/")) {
        const rel = decodeURIComponent(path.slice("project/file/".length));
        const abs = safeProjectFile(cwd, rel);
        return {
          contents: [
            {
              uri,
              mimeType: mimeForFile(abs),
              text: readFileSync(abs, "utf8"),
            },
          ],
        };
      }
    }
    throw new McpError(ErrorCode.InvalidParams, `Unknown resource URI: ${uri}`);
  });

  return server;
}

export async function startMcpServer(options: McpServerOptions = {}): Promise<void> {
  const server = createMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Keep the process alive while stdio is open.
  await new Promise<void>((resolvePromise) => {
    process.stdin.on("close", () => resolvePromise());
    process.on("SIGINT", () => resolvePromise());
  });
}
