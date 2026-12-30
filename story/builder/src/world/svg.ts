import type { StoryPack } from "@providence/story/schema/story-pack";
import {
  buildMapLayout,
  type MapLayout,
  type MapLayoutWaypoint,
  type MapLayoutZone,
} from "./layout.js";

const WIDTH = 960;
const HEIGHT = 640;
const PLOT_LEFT = 48;
const PLOT_TOP = 64;
const PLOT_RIGHT = 48;
const PLOT_BOTTOM = 492;
const PLOT_WIDTH = WIDTH - PLOT_LEFT - PLOT_RIGHT;
const PLOT_HEIGHT = PLOT_BOTTOM - PLOT_TOP;
const LEGEND_X = 40;
const LEGEND_Y = 504;
const LEGEND_WIDTH = 880;
const LEGEND_HEIGHT = 124;

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmt(value: number): string {
  return value.toFixed(2);
}

interface Extent {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function zoneExtent(zone: MapLayoutZone): Extent {
  if (zone.shape?.kind === "box") {
    return {
      minX: zone.shape.minX,
      maxX: zone.shape.maxX,
      minZ: zone.shape.minZ,
      maxZ: zone.shape.maxZ,
    };
  }
  return {
    minX: zone.center.x - zone.radius,
    maxX: zone.center.x + zone.radius,
    minZ: zone.center.z - zone.radius,
    maxZ: zone.center.z + zone.radius,
  };
}

/** Pure, byte-deterministic SVG preview of a story pack's map layout. */
export function renderMapSvg(pack: StoryPack): string {
  return renderLayoutSvg(buildMapLayout(pack));
}

export function renderLayoutSvg(layout: MapLayout): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${escapeXml(`${layout.title} map preview`)}">`,
  );
  lines.push("  <defs>");
  lines.push('    <pattern id="shapeless-grid" width="10" height="10" patternUnits="userSpaceOnUse">');
  lines.push('      <rect width="10" height="10" fill="#1e293b"/>');
  lines.push('      <path d="M 10 0 L 0 0 0 10" fill="none" stroke="#64748b" stroke-width="0.75"/>');
  lines.push("    </pattern>");
  lines.push(
    '    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">',
  );
  lines.push('      <path d="M 0 0 L 10 5 L 0 10 z" fill="#38bdf8"/>');
  lines.push("    </marker>");
  lines.push("  </defs>");
  lines.push(`  <rect width="${WIDTH}" height="${HEIGHT}" fill="#0f172a"/>`);

  lines.push(
    `  <text x="${PLOT_LEFT}" y="34" font-family="monospace" font-size="18" font-weight="bold" fill="#f8fafc">${escapeXml(layout.title)} — Map Preview</text>`,
  );
  lines.push(
    `  <text x="${PLOT_LEFT}" y="52" font-family="monospace" font-size="11" fill="#94a3b8">${escapeXml(
      `${layout.storyId} v${layout.storyVersion} · ${layout.zones.length} zones · ${layout.connections.length} transitions · ${layout.waypoints.length} waypoints`,
    )}</text>`,
  );

  // Derive a stable world -> screen transform from all zone extents.
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (const zone of layout.zones) {
    const extent = zoneExtent(zone);
    minX = Math.min(minX, extent.minX);
    maxX = Math.max(maxX, extent.maxX);
    minZ = Math.min(minZ, extent.minZ);
    maxZ = Math.max(maxZ, extent.maxZ);
  }
  if (!Number.isFinite(minX)) {
    minX = -50;
    maxX = 50;
    minZ = -50;
    maxZ = 50;
  }
  const rawSpanX = maxX - minX;
  const rawSpanZ = maxZ - minZ;
  const padX = rawSpanX === 0 ? 16 : rawSpanX * 0.1;
  const padZ = rawSpanZ === 0 ? 16 : rawSpanZ * 0.1;
  minX -= padX;
  maxX += padX;
  minZ -= padZ;
  maxZ += padZ;
  const spanX = Math.max(1e-6, maxX - minX);
  const spanZ = Math.max(1e-6, maxZ - minZ);
  const scale = Math.min(PLOT_WIDTH / spanX, PLOT_HEIGHT / spanZ);
  const offsetX = PLOT_LEFT + (PLOT_WIDTH - spanX * scale) / 2;
  const offsetY = PLOT_TOP + (PLOT_HEIGHT - spanZ * scale) / 2;
  const sx = (x: number): number => offsetX + (x - minX) * scale;
  const sy = (z: number): number => offsetY + (z - minZ) * scale;

  lines.push(
    `  <rect class="plot-frame" x="${PLOT_LEFT}" y="${PLOT_TOP}" width="${PLOT_WIDTH}" height="${PLOT_HEIGHT}" rx="8" fill="#0b1324" stroke="#1e293b"/>`,
  );

  const zoneScreenCenters = new Map<string, { x: number; y: number }>();
  for (const zone of layout.zones) {
    if (!zoneScreenCenters.has(zone.id)) {
      zoneScreenCenters.set(zone.id, { x: sx(zone.center.x), y: sy(zone.center.z) });
    }
  }

  // Plot transitions behind zones.
  lines.push('  <g id="connections">');
  for (const connection of layout.connections) {
    const from = zoneScreenCenters.get(connection.from);
    const to = zoneScreenCenters.get(connection.to);
    if (!from || !to) continue;
    const title = `${connection.from} -> ${connection.to} via ${connection.via}`;
    lines.push(
      `    <line class="connection" data-from="${escapeXml(connection.from)}" data-to="${escapeXml(connection.to)}" data-via="${escapeXml(connection.via)}" x1="${fmt(from.x)}" y1="${fmt(from.y)}" x2="${fmt(to.x)}" y2="${fmt(to.y)}" stroke="#38bdf8" stroke-opacity="0.6" stroke-width="1.5" stroke-dasharray="6 4" marker-end="url(#arrow)"><title>${escapeXml(title)}</title></line>`,
    );
  }
  lines.push("  </g>");

  lines.push('  <g id="zones">');
  for (const zone of layout.zones) {
    const cx = sx(zone.center.x);
    const cy = sy(zone.center.z);
    const title = `${zone.name} (${zone.id}) · ${zone.dimension} · ${zone.anchorKind}`;
    if (zone.shape?.kind === "box") {
      const x1 = sx(zone.shape.minX);
      const x2 = sx(zone.shape.maxX);
      const y1 = sy(zone.shape.minZ);
      const y2 = sy(zone.shape.maxZ);
      const rx = Math.min(x1, x2);
      const ry = Math.min(y1, y2);
      const rw = Math.abs(x2 - x1);
      const rh = Math.abs(y2 - y1);
      lines.push(
        `    <rect class="zone zone-box" data-zone="${escapeXml(zone.id)}" data-shape="box" x="${fmt(rx)}" y="${fmt(ry)}" width="${fmt(rw)}" height="${fmt(rh)}" rx="4" fill="#0ea5e9" fill-opacity="0.12" stroke="#38bdf8" stroke-width="2"><title>${escapeXml(title)}</title></rect>`,
      );
    } else if (zone.shape?.kind === "sphere") {
      const r = zone.radius * scale;
      lines.push(
        `    <circle class="zone zone-sphere" data-zone="${escapeXml(zone.id)}" data-shape="sphere" cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r)}" fill="#ec4899" fill-opacity="0.12" stroke="#f472b6" stroke-width="2"><title>${escapeXml(title)}</title></circle>`,
      );
    } else {
      const r = zone.radius * scale;
      const rx = cx - r;
      const ry = cy - r;
      lines.push(
        `    <rect class="zone zone-shapeless" data-zone="${escapeXml(zone.id)}" data-shape="shapeless" x="${fmt(rx)}" y="${fmt(ry)}" width="${fmt(r * 2)}" height="${fmt(r * 2)}" rx="4" fill="url(#shapeless-grid)" stroke="#a78bfa" stroke-width="2" stroke-dasharray="5 4"><title>${escapeXml(title)}</title></rect>`,
      );
    }
    lines.push(
      `    <text class="zone-label" x="${fmt(cx)}" y="${fmt(cy - 4)}" text-anchor="middle" font-family="monospace" font-size="11" font-weight="bold" fill="#e2e8f0">${escapeXml(zone.name)}</text>`,
    );
    lines.push(
      `    <text class="zone-label-id" x="${fmt(cx)}" y="${fmt(cy + 10)}" text-anchor="middle" font-family="monospace" font-size="9" fill="#94a3b8">${escapeXml(zone.id)}</text>`,
    );
  }
  lines.push("  </g>");

  // Patrol waypoints with sequential paths per zone.
  lines.push('  <g id="waypoints">');
  const waypointGroups = new Map<string, MapLayoutWaypoint[]>();
  for (const wp of layout.waypoints) {
    const list = waypointGroups.get(wp.zoneId) ?? [];
    list.push(wp);
    waypointGroups.set(wp.zoneId, list);
  }
  for (const [zoneId, list] of waypointGroups) {
    if (list.length < 2) continue;
    const points = list
      .map((wp) => `${fmt(sx(wp.x))},${fmt(sy(wp.z))}`)
      .join(" ");
    lines.push(
      `    <polyline class="patrol-path" data-zone="${escapeXml(zoneId)}" points="${points}" fill="none" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="3 3"/>`,
    );
  }
  for (const wp of layout.waypoints) {
    const label = `${wp.zoneId} waypoint #${wp.index} (${wp.x}, ${wp.y}, ${wp.z})`;
    lines.push(
      `    <circle class="waypoint" data-zone="${escapeXml(wp.zoneId)}" data-index="${wp.index}" cx="${fmt(sx(wp.x))}" cy="${fmt(sy(wp.z))}" r="3.5" fill="#f59e0b" stroke="#0f172a" stroke-width="1"><title>${escapeXml(label)}</title></circle>`,
    );
  }
  lines.push("  </g>");

  // Legend with shape keys, transition/waypoint keys and act availability.
  lines.push('  <g id="legend" font-family="monospace" font-size="11" fill="#cbd5e1">');
  lines.push(
    `    <rect x="${LEGEND_X}" y="${LEGEND_Y}" width="${LEGEND_WIDTH}" height="${LEGEND_HEIGHT}" rx="8" fill="#111c2e" stroke="#334155"/>`,
  );
  lines.push(
    `    <text x="${LEGEND_X + 16}" y="${LEGEND_Y + 18}" font-size="12" font-weight="bold" fill="#f8fafc">Legend</text>`,
  );
  // Row 1: box zone.
  lines.push(
    `    <rect x="${LEGEND_X + 16}" y="${LEGEND_Y + 34}" width="12" height="12" rx="2" fill="#0ea5e9" fill-opacity="0.12" stroke="#38bdf8" stroke-width="1.5"/>`,
  );
  lines.push(`    <text x="${LEGEND_X + 36}" y="${LEGEND_Y + 44}">box zone</text>`);
  // Row 2: sphere zone.
  lines.push(
    `    <circle cx="${LEGEND_X + 22}" cy="${LEGEND_Y + 58}" r="6" fill="#ec4899" fill-opacity="0.12" stroke="#f472b6" stroke-width="1.5"/>`,
  );
  lines.push(`    <text x="${LEGEND_X + 36}" y="${LEGEND_Y + 62}">sphere zone</text>`);
  // Row 3: shapeless grid.
  lines.push(
    `    <rect x="${LEGEND_X + 16}" y="${LEGEND_Y + 70}" width="12" height="12" rx="2" fill="url(#shapeless-grid)" stroke="#a78bfa" stroke-width="1.5" stroke-dasharray="4 3"/>`,
  );
  lines.push(`    <text x="${LEGEND_X + 36}" y="${LEGEND_Y + 80}">shapeless zone (staging-hint grid placeholder)</text>`);
  // Row 4: transition line.
  lines.push(
    `    <line x1="${LEGEND_X + 14}" y1="${LEGEND_Y + 98}" x2="${LEGEND_X + 30}" y2="${LEGEND_Y + 98}" stroke="#38bdf8" stroke-width="1.5" stroke-dasharray="5 3"/>`,
  );
  lines.push(`    <text x="${LEGEND_X + 36}" y="${LEGEND_Y + 102}">plot transition (via = node.outcome)</text>`);
  // Row 5: waypoint.
  lines.push(
    `    <circle cx="${LEGEND_X + 22}" cy="${LEGEND_Y + 114}" r="3.5" fill="#f59e0b" stroke="#0f172a" stroke-width="1"/>`,
  );
  lines.push(`    <text x="${LEGEND_X + 36}" y="${LEGEND_Y + 118}">patrol waypoint (in rule order)</text>`);

  // Right column: act availability from the layout's zoneAvailability map.
  const availabilityLines = Object.entries(layout.zoneAvailability).map(([zoneId, acts]) =>
    acts.length > 0 ? `${zoneId}: acts ${acts.join(", ")}` : `${zoneId}: no acts`,
  );
  lines.push(
    `    <text x="${LEGEND_X + 388}" y="${LEGEND_Y + 18}" font-size="12" font-weight="bold" fill="#f8fafc">Act availability</text>`,
  );
  const maxRows = 6;
  const shownAvailability =
    availabilityLines.length > maxRows
      ? [
          ...availabilityLines.slice(0, maxRows - 1),
          `+${availabilityLines.length - (maxRows - 1)} more zone(s)`,
        ]
      : availabilityLines;
  shownAvailability.forEach((line, index) => {
    lines.push(
      `    <text x="${LEGEND_X + 388}" y="${LEGEND_Y + 38 + index * 15}" fill="#94a3b8">${escapeXml(line)}</text>`,
    );
  });
  lines.push("  </g>");

  lines.push("</svg>");
  return `${lines.join("\n")}\n`;
}
