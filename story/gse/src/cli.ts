#!/usr/bin/env node
import { DatabaseSync } from "node:sqlite";
import { usageReport } from "./llm/meter.js";
import { loadLlmConfig } from "./llm/config.js";
import { preview } from "./tools/preview.js";
import { parseArgs } from "node:util";
import { additivePackPath, demo, legacyDemo } from "./demo.js";
import { startGseServer } from "./server/server.js";
import { loadStoryPack, serverPack } from "./schema/story-pack.js";
import { validateStoryPackPath } from "./validator/validate-pack.js";
import { buildRecipes, type RecipesTarget } from "./tools/recipe-compile.js";
import { auditStoryPack, auditWorldDatabase, renderPackAuditText, renderWorldAuditText } from "./audit/audit.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    pack: { type: "string", default: additivePackPath },
    campaign: { type: "string" },
    day: { type: "string" },
    exclude: { type: "string", multiple: true },
    db: { type: "string", default: "data/story.sqlite" },
    port: { type: "string", default: "8787" },
    legacy: { type: "boolean", default: false },
    target: { type: "string" },
    out: { type: "string" },
    json: { type: "boolean", default: false },
    kubejs: { type: "string" },
  },
});

function usage(): void {
  console.log(`Usage:
  node dist/cli.js demo [--legacy]
  node dist/cli.js serve [--pack file] [--campaign file] [--db file] [--port n]
  node dist/cli.js usage --db file [--day YYYY-MM-DD]
  node dist/cli.js pack preview <packPath> [--exclude targetId ...]
  node dist/cli.js pack validate <packPath>
  node dist/cli.js pack build-recipes <packPath> --target datapack|kubejs --out <dir>
  node dist/cli.js pack audit <packPath> [--json] [--kubejs <dir>]
  node dist/cli.js audit world --db <sqlite> [--json]`);
}

function runPackValidate(packPath: string): void {
  const report = validateStoryPackPath(packPath);
  console.log(report.valid ? `VALID (${report.packId} v${report.version})` : "INVALID");
  console.log(
    `Zones: ${report.zoneCount} | Cast: ${report.castCount} | Nodes: ${report.nodeCount} | Endings: ${report.endingCount}`,
  );
  for (const e of report.errors) console.error(`  ERROR [${e.code}] ${e.location ?? ""}: ${e.message}`);
  for (const w of report.warnings) console.warn(`  WARN  [${w.code}] ${w.location ?? ""}: ${w.message}`);
  if (!report.valid) process.exitCode = 1;
}

function runPackBuildRecipes(packPath: string): void {
  const target = values.target;
  if (target !== "datapack" && target !== "kubejs") {
    console.error("Missing or invalid --target (expected datapack|kubejs).");
    process.exitCode = 2;
    return;
  }
  if (!values.out) {
    console.error("Missing --out <dir>.");
    process.exitCode = 2;
    return;
  }
  const report = validateStoryPackPath(packPath);
  if (!report.valid) {
    console.error(`Story pack at '${packPath}' failed validation:`);
    for (const e of report.errors) console.error(`  ERROR [${e.code}] ${e.location ?? ""}: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  const pack = loadStoryPack(packPath);
  if (!pack.recipes) {
    console.error(`Pack '${pack.manifest.id}' has no recipes block (add recipes: or a modular recipes.yaml).`);
    process.exitCode = 1;
    return;
  }
  const result = buildRecipes(pack, target as RecipesTarget, values.out);
  console.log(
    `Built ${result.recipeCount} ${target} recipe(s) for pack '${pack.manifest.id}' into ${values.out}`,
  );
  for (const file of result.files) console.log(`  - ${file}`);
  for (const skipped of result.skipped) console.warn(`  SKIP ${skipped.id}: ${skipped.reason}`);
  for (const warning of result.warnings) console.warn(`  WARN ${warning}`);
}

function runPackAudit(packPath: string): void {
  let pack;
  try {
    pack = loadStoryPack(packPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (values.json) {
      console.log(JSON.stringify({ error: message }, null, 2));
    } else {
      console.error(`Failed to load pack '${packPath}': ${message}`);
    }
    process.exitCode = 1;
    return;
  }
  const report = auditStoryPack(pack, values.kubejs ? { kubejsDir: values.kubejs } : {});
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else console.log(renderPackAuditText(report));
  if (report.summary.errors > 0) process.exitCode = 1;
}

function runAuditWorld(): void {
  try {
    const report = auditWorldDatabase(values.db);
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else console.log(renderWorldAuditText(report));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(message);
    process.exitCode = 1;
  }
}

if (positionals[0] === "usage") {
  const db = new DatabaseSync(values.db, { readOnly: true });
  try {
    const report = usageReport(db, loadLlmConfig(), values.day);
    const output = report.metered ? report : {
      day: report.day, metered: false, calls: report.calls, charged: null,
      warning: "This database predates token metering. No historical token counts are available."
    };
    console.log(JSON.stringify(output, null, 2));
  } finally { db.close(); }
} else if (positionals[0] === "demo") {
  if (values.legacy) await legacyDemo();
  else await demo();
} else if (positionals[0] === "serve") {
  const server = await startGseServer({
    packPath: values.pack,
    campaignPath: values.campaign,
    dbPath: values.db,
    port: Number(values.port),
    authToken: process.env.GSE_AUTH_TOKEN,
  });
  console.log("Providence Story waiting for the game at", server.wsUrl);
  const stop = async () => {
    await server.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} else if (positionals[0] === "pack") {
  const sub = positionals[1];
  const packPath = positionals[2];
  if (!sub || !packPath) {
    usage();
    process.exitCode = 2;
  } else if (sub === "preview") {
    if (!validateStoryPackPath(packPath).valid) runPackValidate(packPath);
    else {
      const pack = serverPack(loadStoryPack(packPath));
      console.log(JSON.stringify(preview(pack, loadLlmConfig(), values.exclude), null, 2));
    }
  } else if (sub === "validate") {
    runPackValidate(packPath);
  } else if (sub === "build-recipes") {
    runPackBuildRecipes(packPath);
  } else if (sub === "audit") {
    runPackAudit(packPath);
  } else {
    usage();
    process.exitCode = 2;
  }
} else if (positionals[0] === "audit") {
  if (positionals[1] === "world") {
    runAuditWorld();
  } else {
    usage();
    process.exitCode = 2;
  }
} else {
  usage();
  process.exitCode = 2;
}
