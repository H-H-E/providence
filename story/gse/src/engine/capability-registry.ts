import type { ProposedCommand } from "../schema/agent-io.js";
import type { CapabilityDescriptor } from "../schema/protocol.js";
import type { Bounds, CastMember } from "../schema/story-pack.js";
import type { CapabilityPolicy } from "./capability-policy.js";
import { isCapabilityAllowed } from "./patterns.js";

export type PolicyPrimitive = string | number | boolean;

export type NormalizedPolicyParams =
  | { ok: true; params: Record<string, PolicyPrimitive> }
  | { ok: false; reason: string };

export type ServerOwnedParams =
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; reason: string };

function isPrimitive(value: unknown): value is PolicyPrimitive {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function compilePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

/**
 * Validates model-supplied parameters against the central capability policy.
 * Server-owned fields are stripped (the engine replaces them from authoritative
 * session/cast state) and only primitive values are ever accepted from a model.
 */
export function validateModelPolicyParams(
  policy: CapabilityPolicy,
  rawParams: unknown,
): NormalizedPolicyParams {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    return { ok: false, reason: "Parameters must be an object" };
  }
  const raw = rawParams as Record<string, unknown>;
  const keys = Object.keys(raw);
  const rules = policy.params;
  const serverOwned = new Set(rules?.serverOwned ?? []);
  if (rules?.maxKeys !== undefined && keys.length > rules.maxKeys) {
    return { ok: false, reason: `Too many parameters (max ${rules.maxKeys})` };
  }

  const knownKeys = new Set<string>([
    ...serverOwned,
    ...(rules?.required ?? []),
    ...(rules?.integer ?? []),
    ...(rules?.numbers ?? []),
    ...(rules?.booleans ?? []),
    ...Object.keys(rules?.enums ?? {}),
    ...Object.keys(rules?.ranges ?? {}),
    ...Object.keys(rules?.patterns ?? {}),
    ...(rules?.extraKnown ?? []),
  ]);

  const normalized: Record<string, PolicyPrimitive> = {};
  for (const key of keys) {
    if (serverOwned.has(key)) continue;
    if (!rules?.allowExtraKeys && !knownKeys.has(key)) {
      return { ok: false, reason: `Unexpected parameter '${key}'` };
    }
    const value = raw[key];
    if (!isPrimitive(value)) {
      return { ok: false, reason: `Parameter '${key}' must be a string, number or boolean` };
    }
    if (
      typeof value === "string" &&
      rules?.maxStringLength !== undefined &&
      value.length > rules.maxStringLength
    ) {
      return { ok: false, reason: `Parameter '${key}' exceeds maxStringLength (${rules.maxStringLength})` };
    }
    if (rules?.integer?.includes(key)) {
      if (!(typeof value === "number" && Number.isInteger(value))) {
        return { ok: false, reason: `Parameter '${key}' must be an integer` };
      }
    } else if (rules?.numbers?.includes(key)) {
      if (!(typeof value === "number" && Number.isFinite(value))) {
        return { ok: false, reason: `Parameter '${key}' must be a finite number` };
      }
    }
    if (rules?.booleans?.includes(key) && typeof value !== "boolean") {
      return { ok: false, reason: `Parameter '${key}' must be a boolean` };
    }
    const enumValues = rules?.enums?.[key];
    if (enumValues && (typeof value !== "string" || !enumValues.includes(value))) {
      return { ok: false, reason: `Parameter '${key}' is not an allowed value` };
    }
    const range = rules?.ranges?.[key];
    if (range) {
      if (!(typeof value === "number" && Number.isFinite(value))) {
        return { ok: false, reason: `Parameter '${key}' must be a finite number` };
      }
      if (range.min !== undefined && value < range.min) {
        return { ok: false, reason: `Parameter '${key}' must be >= ${range.min}` };
      }
      if (range.max !== undefined && value > range.max) {
        return { ok: false, reason: `Parameter '${key}' must be <= ${range.max}` };
      }
    }
    const pattern = rules?.patterns?.[key];
    if (pattern !== undefined) {
      const re = compilePattern(pattern);
      if (!re || typeof value !== "string" || !re.test(value)) {
        return { ok: false, reason: `Parameter '${key}' does not match the required pattern` };
      }
    }
    normalized[key] = value;
  }

  for (const required of rules?.required ?? []) {
    if (serverOwned.has(required)) continue;
    if (!(required in normalized)) {
      return { ok: false, reason: `Missing required parameter '${required}'` };
    }
  }

  return { ok: true, params: normalized };
}

/**
 * Resolves policy-declared server-owned parameters from authoritative engine
 * state. Any missing value is a hard rejection so a model can never supply it.
 */
export function resolveServerOwnedPolicyParams(
  policy: CapabilityPolicy,
  ctx: { playerId: string; npc: CastMember },
): ServerOwnedParams {
  const out: Record<string, unknown> = {};
  for (const key of policy.params?.serverOwned ?? []) {
    let value: unknown;
    switch (key) {
      case "playerId":
        value = ctx.playerId;
        break;
      case "actorId":
        value = ctx.npc.id;
        break;
      case "shopId":
        value = ctx.npc.shopId;
        break;
      case "shopkeeperName":
        value = ctx.npc.name;
        break;
      case "specialty":
        value = ctx.npc.trainerProfile?.specialty;
        break;
      case "badgeId":
        value = ctx.npc.trainerProfile?.badgeId ?? null;
        break;
      case "scalingMode":
        value = ctx.npc.trainerProfile?.scalingMode;
        break;
      case "levelOffset":
        value = ctx.npc.trainerProfile?.levelOffset;
        break;
      case "baseLevel":
        value = ctx.npc.trainerProfile?.baseLevel;
        break;
      case "roster":
        value = ctx.npc.trainerProfile?.roster;
        break;
      default:
        value = undefined;
    }
    if (value === undefined) {
      return {
        ok: false,
        reason: `Server-owned parameter '${key}' is unavailable for NPC '${ctx.npc.id}'`,
      };
    }
    out[key] = value;
  }
  return { ok: true, params: out };
}

export function hydratePolicyCommand(
  policy: CapabilityPolicy,
  normalizedModelParams: Record<string, PolicyPrimitive>,
  serverOwned: Record<string, unknown>,
): ProposedCommand {
  return {
    capability: policy.id,
    params: { ...normalizedModelParams, ...serverOwned },
  };
}

/**
 * MCP-style capability index: holds the capabilities advertised by the connected
 * game adapter, intersected with the active Story Pack's allowlist/denylist.
 */
export class CapabilityRegistry {
  private readonly advertised = new Map<string, CapabilityDescriptor>();
  private eventTypes = new Set<string>();

  constructor(private readonly bounds: Bounds) {}

  registerFromHello(descriptors: CapabilityDescriptor[], eventTypes: string[]): void {
    this.advertised.clear();
    for (const d of descriptors) {
      this.advertised.set(d.id, d);
    }
    this.eventTypes = new Set(eventTypes);
  }

  has(capabilityId: string): boolean {
    return this.advertised.has(capabilityId);
  }

  isActive(capabilityId: string): boolean {
    return (
      this.advertised.has(capabilityId) &&
      isCapabilityAllowed(
        capabilityId,
        this.bounds.capabilities.allowlist,
        this.bounds.capabilities.denylist,
      )
    );
  }

  listActive(): CapabilityDescriptor[] {
    return [...this.advertised.values()].filter((d) =>
      isCapabilityAllowed(
        d.id,
        this.bounds.capabilities.allowlist,
        this.bounds.capabilities.denylist,
      ),
    );
  }

  listActiveIds(): string[] {
    return this.listActive().map((d) => d.id).sort();
  }

  listEventTypes(): string[] {
    return [...this.eventTypes].sort();
  }

  /** Compact catalog injected into LLM system/user prompts. */
  promptCatalog(filterTag?: string): Array<{
    id: string;
    description: string;
    parameters: Record<string, unknown>;
    whenToUse?: string;
    requires?: string[];
  }> {
    return this.listActive()
      .filter((d) => !filterTag || d.tags.includes(filterTag))
      .map((d) => ({
        id: d.id,
        description: d.description,
        parameters: d.parameters,
        ...(d.whenToUse ? { whenToUse: d.whenToUse } : {}),
        ...(d.requires && d.requires.length > 0 ? { requires: d.requires } : {}),
      }));
  }
}
