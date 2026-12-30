import type { ConversationMode, MovementMode, StoryPack, Zone } from "@providence/story/schema/story-pack";
import {
  SIMULATION_ORIGIN,
  javaAbsHash,
  resolveZoneGeometry,
  waypointInsideZone,
} from "./layout.js";

export type NpcZoneSpawnRule = NonNullable<StoryPack["map"]>["npcSpawning"]["zoneRules"][number];
export type Waypoint = NonNullable<NpcZoneSpawnRule["patrolWaypoints"]>[number];

export const DEFAULT_MAX_ACTIVE_PER_ZONE = 8;

export interface SpawnIssue {
  code: string;
  message: string;
  location?: string;
}

export interface SpawnValidationReport {
  valid: boolean;
  errors: SpawnIssue[];
  warnings: SpawnIssue[];
}

export interface SpawnCaps {
  globalMaxActivePerZone: number;
  ruleMaxNpcs: number | null;
  effectiveMaxNpcs: number;
}

export interface EffectiveCastSpawnModel {
  actorId: string;
  name: string;
  role: string;
  homeZoneId: string;
  movementMode: MovementMode;
  conversationMode: ConversationMode;
  hasRule: boolean;
  ruleEnabled: boolean;
  activeInActs: number[] | null;
  allowedMovementModes: MovementMode[] | null;
  patrolWaypoints: Waypoint[];
  caps: SpawnCaps;
}

export interface SpawnModel {
  storyId: string;
  map: {
    worldDefaults: { dimension: string; enforceZoneBounds: boolean };
    npcSpawning: {
      enabled: boolean;
      respawnMissing: boolean;
      spawnRadiusFromPlayer: number;
      maxActivePerZone: number;
      defaultOverhearRadius: number;
      zoneRuleCount: number;
      ruleZoneIds: string[];
    };
  };
  cast: EffectiveCastSpawnModel[];
}

interface NpcSettings {
  enabled: boolean;
  respawnMissing: boolean;
  spawnRadiusFromPlayer: number;
  maxActivePerZone: number;
  defaultOverhearRadius: number;
  zoneRules: NpcZoneSpawnRule[];
}

function npcSettings(pack: StoryPack): NpcSettings {
  const npc = pack.map?.npcSpawning;
  return {
    enabled: npc?.enabled ?? true,
    respawnMissing: npc?.respawnMissing ?? true,
    spawnRadiusFromPlayer: npc?.spawnRadiusFromPlayer ?? 24,
    maxActivePerZone: npc?.maxActivePerZone ?? DEFAULT_MAX_ACTIVE_PER_ZONE,
    defaultOverhearRadius: npc?.defaultOverhearRadius ?? 10,
    zoneRules: npc?.zoneRules ?? [],
  };
}

export function ruleForZone(
  rules: NpcZoneSpawnRule[],
  zoneId: string,
): NpcZoneSpawnRule | null {
  return rules.find((rule) => rule.zoneId === zoneId) ?? null;
}

function cloneWaypoints(waypoints: Waypoint[] | undefined): Waypoint[] {
  return (waypoints ?? []).map((wp) => ({ x: wp.x, y: wp.y, z: wp.z }));
}

/** Read-only effective spawn model for every cast member plus map settings summary. */
export function buildSpawnModel(pack: StoryPack): SpawnModel {
  const settings = npcSettings(pack);
  const worldDefaults = pack.map?.worldDefaults ?? {
    dimension: "minecraft:overworld",
    enforceZoneBounds: true,
  };
  const cast: EffectiveCastSpawnModel[] = pack.cast.map((member) => {
    const rule = ruleForZone(settings.zoneRules, member.homeZoneId);
    const ruleMaxNpcs = rule?.maxNpcs ?? null;
    return {
      actorId: member.id,
      name: member.name,
      role: member.role,
      homeZoneId: member.homeZoneId,
      movementMode: member.movementMode,
      conversationMode: member.conversationMode,
      hasRule: rule !== null,
      ruleEnabled: rule ? rule.enabled !== false : true,
      activeInActs: rule?.activeInActs ? [...rule.activeInActs] : null,
      allowedMovementModes: rule?.allowedMovementModes ? [...rule.allowedMovementModes] : null,
      patrolWaypoints: cloneWaypoints(rule?.patrolWaypoints),
      caps: {
        globalMaxActivePerZone: settings.maxActivePerZone,
        ruleMaxNpcs,
        effectiveMaxNpcs: ruleMaxNpcs ?? settings.maxActivePerZone,
      },
    };
  });
  return {
    storyId: pack.manifest.id,
    map: {
      worldDefaults: {
        dimension: worldDefaults.dimension,
        enforceZoneBounds: worldDefaults.enforceZoneBounds,
      },
      npcSpawning: {
        enabled: settings.enabled,
        respawnMissing: settings.respawnMissing,
        spawnRadiusFromPlayer: settings.spawnRadiusFromPlayer,
        maxActivePerZone: settings.maxActivePerZone,
        defaultOverhearRadius: settings.defaultOverhearRadius,
        zoneRuleCount: settings.zoneRules.length,
        ruleZoneIds: settings.zoneRules.map((rule) => rule.zoneId),
      },
    },
    cast,
  };
}

/** Read-only structural/rule validation of NPC spawn authoring. */
export function validateSpawnModel(pack: StoryPack): SpawnValidationReport {
  const errors: SpawnIssue[] = [];
  const warnings: SpawnIssue[] = [];
  const zoneIds = new Set(pack.zones.map((zone) => zone.id));
  const plotActs = new Set(pack.plot.nodes.map((node) => node.act));
  const settings = npcSettings(pack);
  const rules = settings.zoneRules;

  const seenRuleZones = new Map<string, number>();
  rules.forEach((rule, index) => {
    const location = `map.npcSpawning.zoneRules[${index}]`;
    const prior = seenRuleZones.get(rule.zoneId);
    if (prior !== undefined) {
      errors.push({
        code: "DUPLICATE_ZONE_RULE",
        location,
        message: `Zone '${rule.zoneId}' has multiple NPC spawn rules (first at index ${prior}).`,
      });
    } else {
      seenRuleZones.set(rule.zoneId, index);
    }

    if (!zoneIds.has(rule.zoneId)) {
      errors.push({
        code: "UNKNOWN_ZONE_REF",
        location,
        message: `NPC spawn rule references unknown zoneId '${rule.zoneId}'.`,
      });
    }

    if (rule.maxNpcs !== undefined && rule.maxNpcs > settings.maxActivePerZone) {
      errors.push({
        code: "RULE_CAP_ABOVE_GLOBAL",
        location: `${location}.maxNpcs`,
        message: `Zone rule '${rule.zoneId}' maxNpcs (${rule.maxNpcs}) exceeds map.npcSpawning.maxActivePerZone (${settings.maxActivePerZone}).`,
      });
    }

    const homedCast = pack.cast.filter((member) => member.homeZoneId === rule.zoneId);
    if (rule.maxNpcs === 0 && homedCast.length > 0) {
      errors.push({
        code: "ZERO_CAP_WITH_CAST",
        location: `${location}.maxNpcs`,
        message: `Zone rule '${rule.zoneId}' has maxNpcs 0 but cast member(s) ${homedCast
          .map((member) => `'${member.id}'`)
          .join(", ")} spawn in that zone.`,
      });
    }

    if (rule.activeInActs) {
      const unknownActs = [...new Set(rule.activeInActs)]
        .filter((act) => !plotActs.has(act))
        .sort((a, b) => a - b);
      if (unknownActs.length > 0) {
        errors.push({
          code: "UNUSED_ACT_RULE",
          location: `${location}.activeInActs`,
          message: `Zone rule '${rule.zoneId}' references act(s) ${unknownActs.join(
            ", ",
          )} not present in plot nodes.`,
        });
      }
    }

    const zone = pack.zones.find((candidate) => candidate.id === rule.zoneId);
    const shape = zone?.shape;
    if (shape && rule.patrolWaypoints) {
      rule.patrolWaypoints.forEach((wp, wpIndex) => {
        if (!waypointInsideZone(shape, wp)) {
          errors.push({
            code: "WAYPOINT_OUTSIDE_ZONE",
            location: `${location}.patrolWaypoints[${wpIndex}]`,
            message: `Patrol waypoint ${wpIndex} for zone '${rule.zoneId}' (${wp.x}, ${wp.y}, ${wp.z}) lies outside the zone's ${shape.kind} shape.`,
          });
        }
      });
    }
  });

  const castsByMissingRuleZone = new Map<string, string[]>();
  const patrolMissingByZone = new Map<string, string[]>();

  for (const member of pack.cast) {
    const location = `cast.${member.id}`;
    if (!zoneIds.has(member.homeZoneId)) {
      errors.push({
        code: "UNKNOWN_ZONE_REF",
        location,
        message: `Cast member '${member.id}' references unknown homeZoneId '${member.homeZoneId}'.`,
      });
    }

    const rule = ruleForZone(rules, member.homeZoneId);
    if (!rule) {
      if (zoneIds.has(member.homeZoneId)) {
        const list = castsByMissingRuleZone.get(member.homeZoneId) ?? [];
        list.push(member.id);
        castsByMissingRuleZone.set(member.homeZoneId, list);
      }
      continue;
    }

    if (
      rule.allowedMovementModes &&
      !rule.allowedMovementModes.includes(member.movementMode)
    ) {
      errors.push({
        code: "CAST_MOVEMENT_NOT_ALLOWED",
        location,
        message: `Cast member '${member.id}' uses movementMode '${member.movementMode}', which zone rule '${rule.zoneId}' disallows (allowed: ${rule.allowedMovementModes.join(
          ", ",
        )}).`,
      });
    }

    if (member.movementMode === "patrol" && (rule.patrolWaypoints ?? []).length === 0) {
      const list = patrolMissingByZone.get(rule.zoneId) ?? [];
      list.push(member.id);
      patrolMissingByZone.set(rule.zoneId, list);
    }
  }

  for (const [zoneId, castIds] of patrolMissingByZone) {
    errors.push({
      code: "PATROL_MISSING_WAYPOINTS",
      location: `map.npcSpawning.zoneRules.${zoneId}`,
      message: `Patrol cast member(s) ${castIds
        .map((id) => `'${id}'`)
        .join(", ")} in zone '${zoneId}' have no patrolWaypoints on the zone rule.`,
    });
  }

  for (const [zoneId, castIds] of castsByMissingRuleZone) {
    warnings.push({
      code: "ZONE_HAS_CAST_NO_RULE",
      location: `zones.${zoneId}`,
      message: `Zone '${zoneId}' has cast member(s) ${castIds
        .map((id) => `'${id}'`)
        .join(", ")} but no NPC spawn rule.`,
    });
  }

  for (const zone of pack.zones) {
    if (zone.stagingHint.kind === "biome" && !zone.stagingHint.biome) {
      warnings.push({
        code: "BIOME_HINT_MISSING",
        location: `zones.${zone.id}`,
        message: `Zone '${zone.id}' uses stagingHint.kind='biome' without specifying 'biome'.`,
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export interface SimulatedSpawnAnchor {
  mode: "shape" | "staging_hint_placeholder";
  shapeKind?: "sphere" | "box";
  x: number;
  y: number;
  z: number;
  radius: number;
  hint: Zone["stagingHint"];
  origin?: { x: number; y: number; z: number };
  originNote?: string;
}

export interface SimulatedSpawn {
  actorId: string;
  name: string;
  role: string;
  act: number;
  zoneId: string;
  dimension: string;
  movementMode: MovementMode;
  anchor: SimulatedSpawnAnchor;
  jitter: number;
  position: { x: number; y: number; z: number };
  patrolWaypoints: Waypoint[];
}

export type SkipReason =
  | "npc_spawning_disabled"
  | "rule_disabled"
  | "inactive_act"
  | "movement_not_allowed"
  | "cap"
  | "unknown_zone";

export interface SkippedCast {
  actorId: string;
  zoneId: string;
  movementMode: MovementMode;
  reason: SkipReason;
}

export interface ActSpawnPlan {
  act: number;
  spawns: SimulatedSpawn[];
  skipped: SkippedCast[];
}

export interface SpawnSimulation {
  acts: ActSpawnPlan[];
  notes: string[];
}

/**
 * Anchor resolution mirroring Java ZoneManager:
 * - sphere/box zones resolve to their absolute shape center (box uses Java integer division);
 * - shapeless zones use a deterministic staging-hint placeholder offset from (0,64,0)
 *   derived from Java String.hashCode(zoneId).
 */
export function resolveSpawnAnchor(zone: Zone): SimulatedSpawnAnchor {
  const geometry = resolveZoneGeometry(zone);
  if (zone.shape) {
    return {
      mode: "shape",
      shapeKind: zone.shape.kind,
      x: geometry.center.x,
      y: geometry.center.y,
      z: geometry.center.z,
      radius: geometry.radius,
      hint: { ...zone.stagingHint },
    };
  }
  return {
    mode: "staging_hint_placeholder",
    x: geometry.center.x,
    y: geometry.center.y,
    z: geometry.center.z,
    radius: geometry.radius,
    hint: { ...zone.stagingHint },
    origin: { ...SIMULATION_ORIGIN },
    originNote:
      "Relative to simulation origin (0,64,0); the live server resolves staging hints near the shared spawn or first player and a safe surface Y.",
  };
}

/** Deterministic per-act NPC spawn simulation. Read-only; no randomness or clock. */
export function simulateSpawns(pack: StoryPack, requestedActs?: number[]): SpawnSimulation {
  const settings = npcSettings(pack);
  const rules = settings.zoneRules;
  const zoneById = new Map(pack.zones.map((zone) => [zone.id, zone]));
  const plotActs = [...new Set(pack.plot.nodes.map((node) => node.act))].sort((a, b) => a - b);
  const acts =
    requestedActs && requestedActs.length > 0
      ? [...new Set(requestedActs)].sort((a, b) => a - b)
      : plotActs;

  let usedPlaceholder = false;

  const plans: ActSpawnPlan[] = acts.map((act) => {
    const spawns: SimulatedSpawn[] = [];
    const skippedWithOrder: Array<{ order: number; entry: SkippedCast }> = [];
    const candidates: Array<{
      order: number;
      member: StoryPack["cast"][number];
      rule: NpcZoneSpawnRule | null;
    }> = [];

    pack.cast.forEach((member, order) => {
      const base = {
        actorId: member.id,
        zoneId: member.homeZoneId,
        movementMode: member.movementMode,
      };
      if (!settings.enabled) {
        skippedWithOrder.push({ order, entry: { ...base, reason: "npc_spawning_disabled" } });
        return;
      }
      const rule = ruleForZone(rules, member.homeZoneId);
      if (rule && rule.enabled === false) {
        skippedWithOrder.push({ order, entry: { ...base, reason: "rule_disabled" } });
        return;
      }
      if (rule?.activeInActs && !rule.activeInActs.includes(act)) {
        skippedWithOrder.push({ order, entry: { ...base, reason: "inactive_act" } });
        return;
      }
      if (
        rule?.allowedMovementModes &&
        !rule.allowedMovementModes.includes(member.movementMode)
      ) {
        skippedWithOrder.push({ order, entry: { ...base, reason: "movement_not_allowed" } });
        return;
      }
      candidates.push({ order, member, rule });
    });

    const countsByZone = new Map<string, number>();
    for (const { order, member, rule } of candidates) {
      const zoneId = member.homeZoneId;
      const cap = rule?.maxNpcs ?? settings.maxActivePerZone;
      const used = countsByZone.get(zoneId) ?? 0;
      if (used >= cap) {
        skippedWithOrder.push({
          order,
          entry: {
            actorId: member.id,
            zoneId,
            movementMode: member.movementMode,
            reason: "cap",
          },
        });
        continue;
      }
      const zone = zoneById.get(zoneId);
      if (!zone) {
        skippedWithOrder.push({
          order,
          entry: {
            actorId: member.id,
            zoneId,
            movementMode: member.movementMode,
            reason: "unknown_zone",
          },
        });
        continue;
      }
      countsByZone.set(zoneId, used + 1);

      const anchor = resolveSpawnAnchor(zone);
      if (anchor.mode === "staging_hint_placeholder") usedPlaceholder = true;
      const jitter = javaAbsHash(member.id) % 5;
      const position = {
        x: anchor.x + 0.5 + (jitter - 2),
        y: anchor.y,
        z: anchor.z + 0.5,
      };
      const patrolWaypoints =
        member.movementMode === "patrol" ? cloneWaypoints(rule?.patrolWaypoints) : [];
      spawns.push({
        actorId: member.id,
        name: member.name,
        role: member.role,
        act,
        zoneId,
        dimension: zone.dimension,
        movementMode: member.movementMode,
        anchor,
        jitter,
        position,
        patrolWaypoints,
      });
    }

    const skipped = skippedWithOrder
      .sort((a, b) => a.order - b.order)
      .map((item) => item.entry);
    return { act, spawns, skipped };
  });

  const notes = [
    "Deterministic simulation: acts sorted ascending; cast evaluated in pack cast order.",
    "Per-zone cap = zoneRule.maxNpcs ?? map.npcSpawning.maxActivePerZone (default 8); the first N eligible cast members in pack order spawn.",
    "Shaped zones (sphere/box) resolve to their absolute anchor center; box centers use Java integer division on min/max and radius is max(4, max(dx,dz)/2).",
    "Jitter mirrors NpcManager: spawn x = anchor.x + 0.5 + (abs(actorId.hashCode()) % 5 - 2), z = anchor.z + 0.5, y = anchor.y.",
  ];
  if (usedPlaceholder) {
    notes.push(
      "Shapeless zones use staging-hint placeholder anchors derived from Java String.hashCode(zoneId) relative to simulation origin (0,64,0).",
    );
  }
  return { acts: plans, notes };
}
