import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StoryPackSchema, type StoryPack } from "@providence/story/schema/story-pack";
import { buildStarterPack } from "../starter.js";
import "../tools.js";
import "../tools/world.js";
import { applyChangeSet } from "../changeset.js";
import { loadProject } from "../project.js";
import { runTool } from "../registry.js";
import { javaHashCode, stagingHintPlaceholderCenter } from "./layout.js";
import {
  buildSpawnModel,
  simulateSpawns,
  validateSpawnModel,
  type SpawnIssue,
  type SpawnValidationReport,
} from "./spawn.js";

let workdir: string;
let stateDir: string;
let projectDir: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

async function initProject(): Promise<string> {
  projectDir = join(workdir, "p");
  const proposed = await runTool("project.init", { id: "lanternwick", dir: projectDir }, { cwd: workdir });
  if (!proposed.ok) throw new Error(`init failed: ${JSON.stringify(proposed)}`);
  const id = (proposed.data as { changeSetId: string }).changeSetId;
  const applied = applyChangeSet(id);
  if (!applied.ok) throw new Error(`apply failed: ${JSON.stringify(applied)}`);
  return projectDir;
}

async function runOk(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await runTool(name, input, { cwd: workdir });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(result.error);
  return result.data as Record<string, unknown>;
}

function basePack(): StoryPack {
  return buildStarterPack({ id: "fixture" });
}

function mutatedPack(mutator: (pack: StoryPack) => void): StoryPack {
  const pack = structuredClone(basePack());
  mutator(pack);
  return StoryPackSchema.parse(pack);
}

function addCast(pack: StoryPack, sourceId: string, newId: string, overrides: Partial<StoryPack["cast"][number]> = {}): void {
  const source = pack.cast.find((member) => member.id === sourceId)!;
  const clone = structuredClone(source);
  clone.id = newId;
  clone.name = `${source.name} II`;
  delete clone.shopId;
  delete clone.trainerProfile;
  Object.assign(clone, overrides);
  pack.cast.push(clone);
}

function issueCodes(issues: SpawnIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

async function edit(ops: unknown[]) {
  return runTool("story.edit", { project: projectDir, ops }, { cwd: workdir });
}

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-spawn-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
  await initProject();
});

afterEach(() => {
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("spawn.show", () => {
  it("shows effective spawn model per cast and map settings summary", () => {
    const model = buildSpawnModel(basePack());
    expect(model.storyId).toBe("fixture");
    expect(model.map).toEqual({
      worldDefaults: { dimension: "minecraft:overworld", enforceZoneBounds: false },
      npcSpawning: {
        enabled: true,
        respawnMissing: true,
        spawnRadiusFromPlayer: 24,
        maxActivePerZone: 4,
        defaultOverhearRadius: 10,
        zoneRuleCount: 2,
        ruleZoneIds: ["harbor", "lighthouse"],
      },
    });
    expect(model.cast.map((member) => member.actorId)).toEqual(["keeper", "lamplighter"]);

    const keeper = model.cast.find((member) => member.actorId === "keeper")!;
    expect(keeper).toMatchObject({
      homeZoneId: "harbor",
      movementMode: "anchored",
      conversationMode: "parallel",
      hasRule: true,
      ruleEnabled: true,
      activeInActs: [1, 2],
      allowedMovementModes: ["anchored", "patrol"],
      patrolWaypoints: [],
      caps: { globalMaxActivePerZone: 4, ruleMaxNpcs: 2, effectiveMaxNpcs: 2 },
    });

    const lamplighter = model.cast.find((member) => member.actorId === "lamplighter")!;
    expect(lamplighter).toMatchObject({
      homeZoneId: "lighthouse",
      movementMode: "patrol",
      conversationMode: "exclusive",
      activeInActs: [1, 2],
      allowedMovementModes: ["patrol"],
      patrolWaypoints: [
        { x: 120, y: 64, z: -30 },
        { x: 132, y: 64, z: -20 },
      ],
      caps: { globalMaxActivePerZone: 4, ruleMaxNpcs: 1, effectiveMaxNpcs: 1 },
    });
  });

  it("tool returns the model from a project fixture", async () => {
    const data = await runOk("spawn.show", { project: projectDir });
    expect(data.storyId).toBe("lanternwick");
    expect((data.cast as unknown[]).length).toBe(2);
    expect((data.map as { npcSpawning: { maxActivePerZone: number } }).npcSpawning.maxActivePerZone).toBe(4);
  });
});

describe("spawn.validate", () => {
  it("accepts the starter pack with no errors or warnings", () => {
    expect(validateSpawnModel(basePack())).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it("reports DUPLICATE_ZONE_RULE", () => {
    const report = validateSpawnModel(
      mutatedPack((pack) => {
        const rule = pack.map!.npcSpawning.zoneRules[0]!;
        pack.map!.npcSpawning.zoneRules.push(structuredClone(rule));
      }),
    );
    expect(report.valid).toBe(false);
    expect(issueCodes(report.errors)).toContain("DUPLICATE_ZONE_RULE");
  });

  it("reports UNKNOWN_ZONE_REF for rules and cast home zones", () => {
    const ruleReport = validateSpawnModel(
      mutatedPack((pack) => {
        const rule = structuredClone(pack.map!.npcSpawning.zoneRules[0]!);
        rule.zoneId = "nowhere";
        pack.map!.npcSpawning.zoneRules.push(rule);
      }),
    );
    expect(issueCodes(ruleReport.errors)).toContain("UNKNOWN_ZONE_REF");
    expect(ruleReport.errors.some((issue) => issue.message.includes("nowhere"))).toBe(true);

    const castReport = validateSpawnModel(
      mutatedPack((pack) => {
        pack.cast.find((member) => member.id === "keeper")!.homeZoneId = "missing_zone";
      }),
    );
    expect(issueCodes(castReport.errors)).toContain("UNKNOWN_ZONE_REF");
    expect(castReport.errors.some((issue) => issue.message.includes("missing_zone"))).toBe(true);
  });

  it("reports CAST_MOVEMENT_NOT_ALLOWED", () => {
    const report = validateSpawnModel(
      mutatedPack((pack) => {
        pack.map!.npcSpawning.zoneRules[0]!.allowedMovementModes = ["patrol"];
      }),
    );
    expect(report.valid).toBe(false);
    expect(issueCodes(report.errors)).toContain("CAST_MOVEMENT_NOT_ALLOWED");
    expect(report.errors.some((issue) => issue.message.includes("keeper"))).toBe(true);
  });

  it("reports PATROL_MISSING_WAYPOINTS", () => {
    const report = validateSpawnModel(
      mutatedPack((pack) => {
        delete pack.map!.npcSpawning.zoneRules[1]!.patrolWaypoints;
      }),
    );
    expect(report.valid).toBe(false);
    expect(issueCodes(report.errors)).toContain("PATROL_MISSING_WAYPOINTS");
    expect(report.errors.some((issue) => issue.message.includes("lamplighter"))).toBe(true);
  });

  it("reports WAYPOINT_OUTSIDE_ZONE for sphere and box shapes", () => {
    const sphereReport = validateSpawnModel(
      mutatedPack((pack) => {
        pack.map!.npcSpawning.zoneRules[1]!.patrolWaypoints!.push({ x: 200, y: 64, z: -30 });
      }),
    );
    expect(issueCodes(sphereReport.errors)).toEqual(["WAYPOINT_OUTSIDE_ZONE"]);

    const boxReport = validateSpawnModel(
      mutatedPack((pack) => {
        pack.map!.npcSpawning.zoneRules[0]!.patrolWaypoints = [{ x: 100, y: 70, z: 20 }];
      }),
    );
    expect(issueCodes(boxReport.errors)).toEqual(["WAYPOINT_OUTSIDE_ZONE"]);
  });

  it("reports RULE_CAP_ABOVE_GLOBAL and ZERO_CAP_WITH_CAST", () => {
    const above = validateSpawnModel(
      mutatedPack((pack) => {
        pack.map!.npcSpawning.zoneRules[1]!.maxNpcs = 10;
      }),
    );
    expect(issueCodes(above.errors)).toContain("RULE_CAP_ABOVE_GLOBAL");

    const zero = validateSpawnModel(
      mutatedPack((pack) => {
        pack.map!.npcSpawning.zoneRules[0]!.maxNpcs = 0;
      }),
    );
    expect(issueCodes(zero.errors)).toContain("ZERO_CAP_WITH_CAST");

    // A zero-cap rule for a zone with no cast is not an error.
    const zeroNoCast = validateSpawnModel(
      mutatedPack((pack) => {
        pack.map!.npcSpawning.zoneRules.push({ zoneId: "market", enabled: true, maxNpcs: 0 });
      }),
    );
    expect(zeroNoCast.valid).toBe(true);
    expect(issueCodes(zeroNoCast.errors)).not.toContain("ZERO_CAP_WITH_CAST");
  });

  it("reports UNUSED_ACT_RULE", () => {
    const report = validateSpawnModel(
      mutatedPack((pack) => {
        pack.map!.npcSpawning.zoneRules[0]!.activeInActs = [1, 2, 5];
      }),
    );
    expect(report.valid).toBe(false);
    expect(issueCodes(report.errors)).toContain("UNUSED_ACT_RULE");
    expect(report.errors.some((issue) => issue.message.includes("5"))).toBe(true);
  });

  it("warns ZONE_HAS_CAST_NO_RULE without failing validation", () => {
    const report = validateSpawnModel(
      mutatedPack((pack) => {
        pack.map!.npcSpawning.zoneRules = pack.map!.npcSpawning.zoneRules.filter(
          (rule) => rule.zoneId !== "harbor",
        );
      }),
    );
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
    expect(issueCodes(report.warnings)).toContain("ZONE_HAS_CAST_NO_RULE");
    expect(report.warnings.some((issue) => issue.location === "zones.harbor")).toBe(true);
  });

  it("warns BIOME_HINT_MISSING without failing validation", () => {
    const report = validateSpawnModel(
      mutatedPack((pack) => {
        pack.zones.find((zone) => zone.id === "market")!.stagingHint = {
          kind: "biome",
          radius: 18,
        };
      }),
    );
    expect(report.valid).toBe(true);
    expect(issueCodes(report.warnings)).toContain("BIOME_HINT_MISSING");
  });

  it("tool validates a project fixture and catches edited regressions", async () => {
    const clean = (await runOk("spawn.validate", { project: projectDir })) as unknown as SpawnValidationReport;
    expect(clean.valid).toBe(true);
    expect(clean.errors).toEqual([]);
    expect(clean.warnings).toEqual([]);

    const removed = await edit([{ op: "remove", path: "map.npcSpawning.zoneRules[1].patrolWaypoints" }]);
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    if (!removed.ok) return;
    const applied = applyChangeSet((removed.data as { changeSetId: string }).changeSetId);
    expect(applied.ok, JSON.stringify(applied)).toBe(true);

    const project = loadProject(projectDir);
    expect(project.validation.valid).toBe(true);

    const report = (await runOk("spawn.validate", { project: projectDir })) as unknown as SpawnValidationReport;
    expect(report.valid).toBe(false);
    expect(issueCodes(report.errors)).toContain("PATROL_MISSING_WAYPOINTS");
  });
});

describe("spawn.simulate", () => {
  it("simulates deterministic per-act spawns with anchors, jitter and patrol waypoints", () => {
    const result = simulateSpawns(basePack());
    expect(result.acts.map((plan) => plan.act)).toEqual([1, 2]);
    expect(result.notes.length).toBeGreaterThan(0);

    for (const plan of result.acts) {
      expect(plan.skipped).toEqual([]);
      expect(plan.spawns.map((spawn) => spawn.actorId)).toEqual(["keeper", "lamplighter"]);

      const keeper = plan.spawns[0]!;
      const keeperJitter = Math.abs(javaHashCode("keeper")) % 5;
      expect(keeper.zoneId).toBe("harbor");
      expect(keeper.dimension).toBe("minecraft:overworld");
      expect(keeper.movementMode).toBe("anchored");
      expect(keeper.anchor).toEqual({
        mode: "shape",
        shapeKind: "box",
        x: 20,
        y: 70,
        z: 20,
        radius: 20,
        hint: { kind: "near_player", radius: 18 },
      });
      expect(keeper.jitter).toBe(keeperJitter);
      expect(keeper.position).toEqual({
        x: 20 + 0.5 + (keeperJitter - 2),
        y: 70,
        z: 20.5,
      });
      expect(keeper.patrolWaypoints).toEqual([]);

      const lamplighter = plan.spawns[1]!;
      const lamplighterJitter = Math.abs(javaHashCode("lamplighter")) % 5;
      expect(lamplighter.zoneId).toBe("lighthouse");
      expect(lamplighter.movementMode).toBe("patrol");
      expect(lamplighter.anchor).toMatchObject({
        mode: "shape",
        shapeKind: "sphere",
        x: 120,
        y: 64,
        z: -30,
        radius: 16,
      });
      expect(lamplighter.position).toEqual({
        x: 120 + 0.5 + (lamplighterJitter - 2),
        y: 64,
        z: -29.5,
      });
      expect(lamplighter.patrolWaypoints).toEqual([
        { x: 120, y: 64, z: -30 },
        { x: 132, y: 64, z: -20 },
      ]);
    }
  });

  it("is deterministic across repeated runs and fresh pack instances", () => {
    const first = JSON.stringify(simulateSpawns(basePack()));
    const second = JSON.stringify(simulateSpawns(basePack()));
    expect(first).toBe(second);
    expect(JSON.stringify(simulateSpawns(basePack(), [2, 1]))).toBe(JSON.stringify(simulateSpawns(basePack(), [1, 2])));
  });

  it("honors the acts filter, sorting and deduping requested acts", () => {
    const pack = basePack();
    const picked = simulateSpawns(pack, [2, 1, 2]);
    expect(picked.acts.map((plan) => plan.act)).toEqual([1, 2]);

    const onlyTwo = simulateSpawns(pack, [2]);
    expect(onlyTwo.acts.map((plan) => plan.act)).toEqual([2]);
    expect(onlyTwo.acts[0]!.spawns.map((spawn) => spawn.actorId)).toEqual(["keeper", "lamplighter"]);

    const absentAct = simulateSpawns(pack, [3]);
    expect(absentAct.acts).toHaveLength(1);
    expect(absentAct.acts[0]!.spawns).toEqual([]);
    expect(absentAct.acts[0]!.skipped.map((entry) => entry.reason)).toEqual([
      "inactive_act",
      "inactive_act",
    ]);
  });

  it("skips casts in a disabled zone rule", () => {
    const pack = mutatedPack((p) => {
      p.map!.npcSpawning.zoneRules[0]!.enabled = false;
    });
    const result = simulateSpawns(pack);
    for (const plan of result.acts) {
      expect(plan.spawns.map((spawn) => spawn.actorId)).toEqual(["lamplighter"]);
      expect(plan.skipped).toEqual([
        { actorId: "keeper", zoneId: "harbor", movementMode: "anchored", reason: "rule_disabled" },
      ]);
    }
  });

  it("skips casts outside their rule's activeInActs", () => {
    const pack = mutatedPack((p) => {
      p.map!.npcSpawning.zoneRules[0]!.activeInActs = [1];
    });
    const result = simulateSpawns(pack);
    expect(result.acts[0]!.spawns.map((spawn) => spawn.actorId)).toEqual(["keeper", "lamplighter"]);
    const act2 = result.acts[1]!;
    expect(act2.spawns.map((spawn) => spawn.actorId)).toEqual(["lamplighter"]);
    expect(act2.skipped).toEqual([
      { actorId: "keeper", zoneId: "harbor", movementMode: "anchored", reason: "inactive_act" },
    ]);
  });

  it("skips casts whose movementMode is disallowed by the zone rule", () => {
    const pack = mutatedPack((p) => {
      p.map!.npcSpawning.zoneRules[0]!.allowedMovementModes = ["patrol"];
    });
    const result = simulateSpawns(pack);
    for (const plan of result.acts) {
      expect(plan.spawns.map((spawn) => spawn.actorId)).toEqual(["lamplighter"]);
      expect(plan.skipped).toEqual([
        {
          actorId: "keeper",
          zoneId: "harbor",
          movementMode: "anchored",
          reason: "movement_not_allowed",
        },
      ]);
    }
  });

  it("enforces the zone rule cap in pack cast order", () => {
    const pack = mutatedPack((p) => {
      p.map!.npcSpawning.zoneRules[0]!.maxNpcs = 1;
      addCast(p, "keeper", "keeper2");
    });
    const result = simulateSpawns(pack);
    for (const plan of result.acts) {
      expect(plan.spawns.map((spawn) => spawn.actorId)).toEqual(["keeper", "lamplighter"]);
      expect(plan.skipped).toEqual([
        { actorId: "keeper2", zoneId: "harbor", movementMode: "anchored", reason: "cap" },
      ]);
    }
  });

  it("falls back to map.npcSpawning.maxActivePerZone when a rule has no maxNpcs", () => {
    const pack = mutatedPack((p) => {
      p.map!.npcSpawning.maxActivePerZone = 1;
      p.map!.npcSpawning.zoneRules = p.map!.npcSpawning.zoneRules.filter(
        (rule) => rule.zoneId !== "harbor",
      );
      addCast(p, "keeper", "keeper2");
    });
    const result = simulateSpawns(pack);
    for (const plan of result.acts) {
      expect(plan.spawns.map((spawn) => spawn.actorId)).toEqual(["keeper", "lamplighter"]);
      expect(plan.skipped).toEqual([
        { actorId: "keeper2", zoneId: "harbor", movementMode: "anchored", reason: "cap" },
      ]);
    }
  });

  it("skips everything when map.npcSpawning.enabled is false", () => {
    const pack = mutatedPack((p) => {
      p.map!.npcSpawning.enabled = false;
    });
    const result = simulateSpawns(pack);
    for (const plan of result.acts) {
      expect(plan.spawns).toEqual([]);
      expect(plan.skipped.map((entry) => entry.reason)).toEqual([
        "npc_spawning_disabled",
        "npc_spawning_disabled",
      ]);
    }
  });

  it("resolves shapeless zones to deterministic staging-hint placeholder anchors", () => {
    const pack = mutatedPack((p) => {
      addCast(p, "keeper", "market_maker", { homeZoneId: "market", movementMode: "anchored" });
    });
    const result = simulateSpawns(pack);
    const spawn = result.acts[0]!.spawns.find((entry) => entry.actorId === "market_maker")!;
    const expectedCenter = stagingHintPlaceholderCenter("market", { x: 0, y: 64, z: 0 });
    const jitter = Math.abs(javaHashCode("market_maker")) % 5;
    expect(spawn.anchor.mode).toBe("staging_hint_placeholder");
    expect(spawn.anchor).toMatchObject({
      mode: "staging_hint_placeholder",
      x: expectedCenter.x,
      y: 64,
      z: expectedCenter.z,
      radius: 18,
      hint: { kind: "near_player", radius: 18 },
      origin: { x: 0, y: 64, z: 0 },
    });
    expect(spawn.anchor.originNote).toContain("(0,64,0)");
    expect(spawn.position).toEqual({
      x: expectedCenter.x + 0.5 + (jitter - 2),
      y: 64,
      z: expectedCenter.z + 0.5,
    });
    expect(result.notes.some((note) => note.includes("Shapeless zones"))).toBe(true);
  });

  it("carries biome staging-hint details on placeholder anchors", () => {
    const pack = mutatedPack((p) => {
      p.zones.find((zone) => zone.id === "market")!.stagingHint = {
        kind: "biome",
        biome: "minecraft:forest",
        radius: 22,
      };
      addCast(p, "keeper", "market_maker", { homeZoneId: "market" });
    });
    const result = simulateSpawns(pack);
    const spawn = result.acts[0]!.spawns.find((entry) => entry.actorId === "market_maker")!;
    expect(spawn.anchor.mode).toBe("staging_hint_placeholder");
    expect(spawn.anchor.radius).toBe(22);
    expect(spawn.anchor.hint).toEqual({ kind: "biome", biome: "minecraft:forest", radius: 22 });
  });

  it("tool simulates from a project fixture deterministically", async () => {
    const first = await runOk("spawn.simulate", { project: projectDir });
    const second = await runOk("spawn.simulate", { project: projectDir });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const acts = first.acts as Array<{ act: number; spawns: Array<Record<string, unknown>>; skipped: unknown[] }>;
    expect(acts.map((plan) => plan.act)).toEqual([1, 2]);
    for (const plan of acts) {
      expect(plan.spawns.map((spawn) => spawn.actorId)).toEqual(["keeper", "lamplighter"]);
      expect(plan.skipped).toEqual([]);
    }

    const onlyTwo = await runOk("spawn.simulate", { project: projectDir, acts: [2] });
    const filtered = onlyTwo.acts as Array<{ act: number; spawns: unknown[] }>;
    expect(filtered.map((plan) => plan.act)).toEqual([2]);
    expect(filtered[0]!.spawns).toHaveLength(2);
  });
});
