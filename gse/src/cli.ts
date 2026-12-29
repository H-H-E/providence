#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadStoryPack } from "./schema/story-pack.js";
import { renderPlotGraph, validateStoryPackPath } from "./validator/validate-pack.js";
import { simulateStoryPack } from "./sim/simulator.js";
import { startGseServer } from "./server/server.js";
import { applyMapToWorld, exportCobblemonDatapack, inspectWorldMap } from "./tools/map-tools.js";

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function initPack(targetDir: string): void {
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(
    join(targetDir, "manifest.yaml"),
    `id: my_story\nversion: 1.0.0\ntitle: My New Story\ndescription: A starter GSE story pack.\nprogressionMode: hybrid\nentryNodeId: opening\nrecommendedCapabilities:\n  - core:*\n`,
  );
  writeFileSync(
    join(targetDir, "bounds.yaml"),
    `canon:\n  facts:\n    - id: world_premise\n      statement: Keep the story grounded and player-driven.\n      tags: [premise]\n  protectedEntities: [guide]\n  forbiddenTopics: []\n  toneRules:\n    - Concise, in-character dialogue.\ncapabilities:\n  allowlist: ["core:*", "cobblemon:*"]\n  denylist: []\n  budgets:\n    maxSpawnsPerBeat: 4\n    maxItemGrantsPerBeat: 6\n    maxPokemonLevel: 60\n    maxLevelAboveParty: 6\n    maxHealPerPlayerMinutes: 2\n    allowBlockMutation: false\n    allowPlayerHarm: false\nstatePolicy:\n  declared:\n    met_guide:\n      scope: world\n      type: boolean\n      default: false\n  emergent:\n    enabled: true\n    namespacePrefix: "emergent."\n    maxKeys: 32\n    maxStringLength: 240\nconvergence:\n  defaultNudgeDelaySec: 300\n  maxEscalationTier: 2\n  escalationRules:\n    - tier: 1\n      afterSec: 300\n      directive: Gently remind the player to meet the guide.\n`,
  );
  writeFileSync(
    join(targetDir, "zones.yaml"),
    `zones:\n  - id: town_square\n    name: Town Square\n    description: The central gathering point.\n    stagingHint:\n      kind: village\n      radius: 20\n    tags: [hub]\n`,
  );
  writeFileSync(
    join(targetDir, "cast.yaml"),
    `cast:\n  - id: guide\n    name: Aria\n    role: Town Guide\n    persona: Warm, observant, and eager to help newcomers.\n    speechStyle: Plain and encouraging.\n    homeZoneId: town_square\n    movementMode: anchored\n    appearance:\n      skinPreset: warden\n      badgeColor: "#38bdf8"\n    initialKnowledge:\n      - Knows the town square is safe for new arrivals.\n    agenda: Welcome new arrivals and point them toward their first objective.\n    protected: true\n    overhearRadius: 10\n`,
  );
  writeFileSync(
    join(targetDir, "plot.yaml"),
    `nodes:\n  - id: opening\n    act: 1\n    title: Arrival\n    summary: Speak with Aria in the Town Square to begin.\n    mode: forced\n    objectives:\n      - id: meet_aria\n        scope: shared\n        title: Meet Aria\n        description: Talk to Aria in Town Square.\n    outcomes:\n      - id: met\n        label: Met Aria\n        condition:\n          fact:\n            scope: world\n            key: met_guide\n            op: eq\n            value: true\n        agentSelectable: true\n        nextNodeIds: [epilogue]\n        summaryTemplate: The players met Aria and began their journey.\n    forcedRecoveryHints:\n      - Head to the Town Square and speak with Aria.\n  - id: epilogue\n    act: 1\n    title: Journey Begins\n    summary: The opening chapter is complete.\n    mode: multi_path\n    isEnding: true\n    outcomes: []\n`,
  );
  console.log(`Initialized starter story pack at ${targetDir}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === "pack") {
    const sub = args[1];
    const target = args[2];
    if (!sub || !target) {
      console.error("Usage: gse pack <init|validate|graph|simulate> <path>");
      process.exit(1);
    }
    if (sub === "init") {
      initPack(target);
      return;
    }
    if (sub === "validate") {
      const report = validateStoryPackPath(target);
      console.log(report.valid ? `VALID (${report.packId} v${report.version})` : "INVALID");
      console.log(`Zones: ${report.zoneCount} | Cast: ${report.castCount} | Nodes: ${report.nodeCount} | Endings: ${report.endingCount}`);
      for (const e of report.errors) console.error(`  ERROR [${e.code}] ${e.location ?? ""}: ${e.message}`);
      for (const w of report.warnings) console.warn(`  WARN  [${w.code}] ${w.location ?? ""}: ${w.message}`);
      if (!report.valid) process.exit(1);
      return;
    }
    if (sub === "graph") {
      const pack = loadStoryPack(target);
      const { ascii, mermaid } = renderPlotGraph(pack);
      console.log(ascii);
      console.log("\n```mermaid\n" + mermaid + "\n```");
      return;
    }
    if (sub === "simulate") {
      const pack = loadStoryPack(target);
      const report = validateStoryPackPath(target);
      if (!report.valid) {
        console.error("Pack failed validation before simulation.");
        process.exit(1);
      }
      const res = await simulateStoryPack(pack);
      console.log(res.passed ? "SIMULATION PASSED" : "SIMULATION FAILED");
      console.log(
        `Commands: ${res.commandsIssued} | NPC spawns: ${res.npcSpawns} | Dialogues: ${res.dialoguesOpened} | Overhears: ${res.overhearNotifications} | Battles: ${res.battlesStarted} | Heals: ${res.healsIssued} | Pokemon spawns: ${res.pokemonSpawned} | Map applied: ${res.mapApplied} | Shop syncs: ${res.shopSyncs} | Shops opened: ${res.shopsOpened}`,
      );
      console.log(`Completed nodes: [${res.completedNodes.join(", ")}]`);
      console.log(`Final active nodes: [${res.finalActiveNodes.join(", ")}] | Reached ending: ${res.reachedEnding}`);
      for (const fail of res.invariantFailures) console.error(`  FAIL: ${fail}`);
      if (!res.passed) process.exit(1);
      return;
    }
  }

  if (cmd === "map") {
    const sub = args[1];
    const target = args[2];
    if (!sub || !target) {
      console.error("Usage: gse map <validate|export-datapack|apply|inspect> <packOrWorldDir> [--out <dir>] [--world <dir>] [--dry-run]");
      process.exit(1);
    }
    if (sub === "validate") {
      const report = validateStoryPackPath(target);
      console.log(report.valid ? `MAP VALID (${report.packId} v${report.version})` : "MAP INVALID");
      for (const e of report.errors) console.error(`  ERROR [${e.code}] ${e.location ?? ""}: ${e.message}`);
      for (const w of report.warnings) console.warn(`  WARN  [${w.code}] ${w.location ?? ""}: ${w.message}`);
      if (!report.valid) process.exit(1);
      return;
    }
    if (sub === "export-datapack") {
      const outDir = argValue(args, "--out");
      if (!outDir) {
        console.error("Missing --out <dir>");
        process.exit(1);
      }
      const pack = loadStoryPack(target);
      const report = validateStoryPackPath(target);
      if (!report.valid) {
        console.error("Pack failed validation before datapack export.");
        process.exit(1);
      }
      const res = exportCobblemonDatapack(pack, outDir);
      console.log(`Exported datapack to ${res.datapackDir} (${res.files.length} files, ${res.customPoolCount} custom spawn pool entries).`);
      return;
    }
    if (sub === "apply") {
      const worldDir = argValue(args, "--world");
      if (!worldDir) {
        console.error("Missing --world <worldDir>");
        process.exit(1);
      }
      const dryRun = args.includes("--dry-run");
      const pack = loadStoryPack(target);
      const report = validateStoryPackPath(target);
      if (!report.valid) {
        console.error("Pack failed validation before world apply.");
        process.exit(1);
      }
      const res = applyMapToWorld(pack, worldDir, { dryRun });
      console.log(
        dryRun
          ? `DRY RUN: would write ${res.plannedFiles.length} file(s) (${res.customPoolCount} custom spawn entries) into ${worldDir}`
          : `Applied map settings to ${worldDir} (${res.writtenFiles.length} files, ${res.customPoolCount} custom spawn entries).`,
      );
      for (const f of dryRun ? res.plannedFiles : res.writtenFiles) console.log(`  - ${f}`);
      return;
    }
    if (sub === "inspect") {
      const info = inspectWorldMap(target);
      console.log(`World: ${info.worldDir}`);
      console.log(`Map config: ${info.hasMapConfig ? `yes (story=${info.storyId}, zones=${info.zoneCount}, npcRules=${info.npcRuleCount}, cobblemonRules=${info.cobblemonRuleCount})` : "no"}`);
      console.log(`Shops config: ${info.hasShopsConfig ? `yes (shops=${info.shopCount})` : "no"}`);
      console.log(`Providence datapacks: ${info.installedDatapacks.length > 0 ? info.installedDatapacks.join(", ") : "(none)"}`);
      return;
    }
  }

  if (cmd === "serve") {
    const packPath = argValue(args, "--pack") ?? "../packs/amber-vale-league";
    const port = Number(argValue(args, "--port") ?? process.env.GSE_PORT ?? 8787);
    const host = argValue(args, "--host") ?? process.env.GSE_HOST ?? "0.0.0.0";
    const dbPath = argValue(args, "--db") ?? process.env.GSE_DB_PATH ?? "./data/gse.sqlite";
    const authToken = argValue(args, "--token") ?? process.env.GSE_AUTH_TOKEN;

    const validation = validateStoryPackPath(packPath);
    if (!validation.valid) {
      console.error(`Story pack at '${packPath}' is invalid:`);
      for (const e of validation.errors) console.error(`  [${e.code}] ${e.message}`);
      process.exit(1);
    }
    const running = await startGseServer({ packPath, host, port, dbPath, authToken });
    console.log(`Providence GSE listening on ${running.url} (WebSocket: ${running.wsUrl})`);
    console.log(`Loaded story pack: ${validation.packId} v${validation.version} (${validation.nodeCount} nodes, ${validation.castCount} cast, ${validation.zoneCount} zones)`);

    const shutdown = async () => {
      await running.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  console.log(`Providence GSE v2.0.0
Usage:
  gse serve --pack <dir|file> [--host 0.0.0.0] [--port 8787] [--db ./data/gse.sqlite] [--token <secret>]
  gse pack init <dir>
  gse pack validate <dir|file>
  gse pack graph <dir|file>
  gse pack simulate <dir|file>
  gse map validate <packDir|file>
  gse map export-datapack <packDir|file> --out <dir>
  gse map apply <packDir|file> --world <worldDir> [--dry-run]
  gse map inspect <worldDir>`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
