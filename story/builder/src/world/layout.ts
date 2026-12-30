import type { StoryPack, Zone, ZoneShape } from "@providence/story/schema/story-pack";

/** Simulation coordinate origin used when resolving shapeless staging hints. */
export const SIMULATION_ORIGIN = { x: 0, y: 64, z: 0 } as const;

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Java String.hashCode(): h = 31*h + char, wrapped to a signed 32-bit int. */
export function javaHashCode(value: string): number {
  let h = 0;
  for (let i = 0; i < value.length; i += 1) {
    h = (Math.imul(31, h) + value.charCodeAt(i)) | 0;
  }
  return h;
}

export function javaAbsHash(value: string): number {
  return Math.abs(javaHashCode(value));
}

/** Java integer division truncates toward zero (unlike Math.floor for negatives). */
export function javaIntDiv(a: number, b: number): number {
  return Math.trunc(a / b);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Mirrors ZoneManager.resolveOrCreate: deterministic offset from the origin
 * derived from Java String.hashCode(zoneId).
 */
export function stagingHintPlaceholderCenter(
  zoneId: string,
  origin: { x: number; y: number; z: number } = SIMULATION_ORIGIN,
): { x: number; y: number; z: number } {
  const h = javaAbsHash(zoneId);
  const offsetDist = 8 + (h % 12);
  const angle = ((h % 360) * Math.PI) / 180;
  return {
    x: origin.x + Math.round(Math.cos(angle) * offsetDist),
    y: origin.y,
    z: origin.z + Math.round(Math.sin(angle) * offsetDist),
  };
}

export interface ZoneGeometry {
  center: { x: number; y: number; z: number };
  radius: number;
  anchorKind: "shape" | "staging_hint_placeholder";
  shapeKind: "sphere" | "box" | "none";
}

/** Derived center/radius for a zone, mirroring Java ZoneManager applyZoneDefinitions. */
export function resolveZoneGeometry(zone: Zone): ZoneGeometry {
  const shape = zone.shape;
  if (!shape) {
    const radius = clamp(zone.stagingHint.radius ?? 18, 4, 128);
    return {
      center: stagingHintPlaceholderCenter(zone.id),
      radius,
      anchorKind: "staging_hint_placeholder",
      shapeKind: "none",
    };
  }
  if (shape.kind === "sphere") {
    return {
      center: { x: shape.x, y: shape.y, z: shape.z },
      radius: clamp(shape.radius, 1, 512),
      anchorKind: "shape",
      shapeKind: "sphere",
    };
  }
  const center = {
    x: javaIntDiv(shape.minX + shape.maxX, 2),
    y: javaIntDiv(shape.minY + shape.maxY, 2),
    z: javaIntDiv(shape.minZ + shape.maxZ, 2),
  };
  const radius = Math.max(
    4,
    javaIntDiv(Math.max(shape.maxX - shape.minX, shape.maxZ - shape.minZ), 2),
  );
  return { center, radius, anchorKind: "shape", shapeKind: "box" };
}

export function waypointInsideZone(
  shape: ZoneShape,
  point: { x: number; y: number; z: number },
): boolean {
  if (shape.kind === "sphere") {
    const dx = point.x - shape.x;
    const dy = point.y - shape.y;
    const dz = point.z - shape.z;
    return dx * dx + dy * dy + dz * dz <= shape.radius * shape.radius;
  }
  return (
    point.x >= shape.minX &&
    point.x <= shape.maxX &&
    point.y >= shape.minY &&
    point.y <= shape.maxY &&
    point.z >= shape.minZ &&
    point.z <= shape.maxZ
  );
}

export interface MapLayoutPoint {
  x: number;
  y: number;
  z: number;
}

export interface MapLayoutZone {
  id: string;
  name: string;
  dimension: string;
  shape: ZoneShape | null;
  shapeKind: "sphere" | "box" | "none";
  stagingHint: Zone["stagingHint"];
  tags: string[];
  center: MapLayoutPoint;
  radius: number;
  anchorKind: "shape" | "staging_hint_placeholder";
}

export interface MapLayoutWaypoint {
  zoneId: string;
  index: number;
  x: number;
  y: number;
  z: number;
}

export interface MapLayoutConnection {
  from: string;
  to: string;
  via: string;
}

export interface MapLayoutAct {
  act: number;
  nodeIds: string[];
  zoneIds: string[];
}

export interface MapLayout {
  schema: 1;
  storyId: string;
  storyVersion: string;
  title: string;
  zones: MapLayoutZone[];
  waypoints: MapLayoutWaypoint[];
  connections: MapLayoutConnection[];
  acts: MapLayoutAct[];
  zoneAvailability: Record<string, number[]>;
}

/** Pure, deterministic projection of a story pack into a top-down map layout. */
export function buildMapLayout(pack: StoryPack): MapLayout {
  const rules = pack.map?.npcSpawning.zoneRules ?? [];

  const zones: MapLayoutZone[] = pack.zones.map((zone) => {
    const geometry = resolveZoneGeometry(zone);
    return {
      id: zone.id,
      name: zone.name,
      dimension: zone.dimension,
      shape: zone.shape ?? null,
      shapeKind: geometry.shapeKind,
      stagingHint: { ...zone.stagingHint },
      tags: [...zone.tags],
      center: geometry.center,
      radius: geometry.radius,
      anchorKind: geometry.anchorKind,
    };
  });

  const waypoints: MapLayoutWaypoint[] = [];
  for (const rule of rules) {
    const list = rule.patrolWaypoints ?? [];
    list.forEach((wp, index) => {
      waypoints.push({ zoneId: rule.zoneId, index, x: wp.x, y: wp.y, z: wp.z });
    });
  }

  const zoneIdsByNode = new Map<string, string[]>();
  for (const node of pack.plot.nodes) {
    const ids = new Set<string>();
    for (const objective of node.objectives) {
      if (objective.zoneId) ids.add(objective.zoneId);
    }
    zoneIdsByNode.set(node.id, [...ids].sort(compareStrings));
  }
  const nodeIds = new Set(pack.plot.nodes.map((node) => node.id));

  const seenConnections = new Set<string>();
  const connections: MapLayoutConnection[] = [];
  for (const node of pack.plot.nodes) {
    const fromZones = zoneIdsByNode.get(node.id) ?? [];
    if (fromZones.length === 0) continue;
    for (const outcome of node.outcomes) {
      for (const nextId of outcome.nextNodeIds) {
        if (!nodeIds.has(nextId)) continue;
        const toZones = zoneIdsByNode.get(nextId) ?? [];
        const via = `${node.id}.${outcome.id}`;
        for (const from of fromZones) {
          for (const to of toZones) {
            if (from === to) continue;
            const key = `${from}\u0000${to}\u0000${via}`;
            if (seenConnections.has(key)) continue;
            seenConnections.add(key);
            connections.push({ from, to, via });
          }
        }
      }
    }
  }
  connections.sort(
    (a, b) =>
      compareStrings(a.from, b.from) ||
      compareStrings(a.to, b.to) ||
      compareStrings(a.via, b.via),
  );

  const actNumbers = new Set<number>();
  for (const node of pack.plot.nodes) actNumbers.add(node.act);
  const acts: MapLayoutAct[] = [...actNumbers]
    .sort((a, b) => a - b)
    .map((act) => {
      const nodes = pack.plot.nodes.filter((node) => node.act === act);
      const zoneSet = new Set<string>();
      for (const node of nodes) {
        for (const objective of node.objectives) {
          if (objective.zoneId) zoneSet.add(objective.zoneId);
        }
      }
      for (const rule of rules) {
        if (rule.activeInActs?.includes(act)) zoneSet.add(rule.zoneId);
      }
      return {
        act,
        nodeIds: nodes.map((node) => node.id),
        zoneIds: [...zoneSet].sort(compareStrings),
      };
    });

  const availability = new Map<string, Set<number>>();
  const orderedZoneIds: string[] = [];
  const seeZone = (zoneId: string): void => {
    if (!availability.has(zoneId)) {
      availability.set(zoneId, new Set());
      orderedZoneIds.push(zoneId);
    }
  };
  for (const zone of pack.zones) seeZone(zone.id);
  for (const node of pack.plot.nodes) {
    for (const objective of node.objectives) {
      if (!objective.zoneId) continue;
      seeZone(objective.zoneId);
      availability.get(objective.zoneId)!.add(node.act);
    }
  }
  const extraRuleZoneIds = new Set<string>();
  for (const rule of rules) {
    if (!availability.has(rule.zoneId)) extraRuleZoneIds.add(rule.zoneId);
  }
  for (const zoneId of [...extraRuleZoneIds].sort(compareStrings)) seeZone(zoneId);
  for (const rule of rules) {
    if (!rule.activeInActs) continue;
    seeZone(rule.zoneId);
    for (const act of rule.activeInActs) availability.get(rule.zoneId)!.add(act);
  }
  const zoneAvailability: Record<string, number[]> = {};
  for (const zoneId of orderedZoneIds) {
    const set = availability.get(zoneId);
    zoneAvailability[zoneId] = set ? [...set].sort((a, b) => a - b) : [];
  }

  return {
    schema: 1,
    storyId: pack.manifest.id,
    storyVersion: pack.manifest.version,
    title: pack.manifest.title,
    zones,
    waypoints,
    connections,
    acts,
    zoneAvailability,
  };
}
