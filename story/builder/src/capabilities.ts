import type { StoryPack } from "@providence/story/schema/story-pack";
import {
  approvalForEmitter,
  capabilitiesOfferedToNpc,
  emitterAllowed,
  getCapabilityPolicy,
  listCapabilityPolicies,
  npcAllowsCapability,
  type CapabilityApproval,
  type CapabilityBudgetKey,
  type CapabilityClass,
  type CapabilityEmitter,
  type CapabilityParamPolicy,
  type CapabilityPolicy,
  type CapabilitySetup,
} from "@providence/story/engine/capability-policy";

export const CAPABILITY_CLASSES: readonly CapabilityClass[] = ["conversation", "read", "state"];
export const CAPABILITY_EMITTERS: readonly CapabilityEmitter[] = ["micro", "macro", "pack", "engine"];

export interface CapabilityPolicyView {
  id: string;
  class: CapabilityClass;
  summary: string;
  emitters: CapabilityEmitter[];
  /** Approval requirement per emitter (`director` only for micro-emitted state changes). */
  approval: Record<CapabilityEmitter, CapabilityApproval>;
  requires: string[];
  setup: CapabilitySetup[];
  params: CapabilityParamPolicy | null;
  budget: CapabilityBudgetKey | null;
  protectedEntities: boolean;
}

export interface CapabilitySetupIssue {
  castId: string;
  capabilityId: string;
  setup: CapabilitySetup;
  message: string;
}

export interface CastCapabilitiesReport {
  id: string;
  name: string;
  role: string;
  /** Explicit allowlist from `cast[].capabilities`; null when omitted (legacy allow-all behavior). */
  declaredCapabilities: string[] | null;
  allowlistOmitted: boolean;
  /** Policy ids the cast allowlist permits (all catalog ids when omitted). */
  allowedCapabilities: string[];
  /** Micro-emittable policy ids the cast may be offered, with cast requirements satisfied. */
  offeredMicroCapabilities: string[];
  /** Declared ids absent from the central policy catalog (always denied at runtime). */
  unknownCapabilities: string[];
  setupIssues: CapabilitySetupIssue[];
}

export interface ProjectCapabilitiesReport {
  packId: string;
  cast: CastCapabilitiesReport[];
  setupIssues: CapabilitySetupIssue[];
}

function approvalByEmitter(policy: CapabilityPolicy): Record<CapabilityEmitter, CapabilityApproval> {
  return {
    micro: approvalForEmitter(policy, "micro"),
    macro: approvalForEmitter(policy, "macro"),
    pack: approvalForEmitter(policy, "pack"),
    engine: approvalForEmitter(policy, "engine"),
  };
}

export function describeCapabilityPolicy(policy: CapabilityPolicy): CapabilityPolicyView {
  return {
    id: policy.id,
    class: policy.class,
    summary: policy.summary,
    emitters: [...policy.emitters],
    approval: approvalByEmitter(policy),
    requires: [...(policy.requires ?? [])],
    setup: [...(policy.setup ?? [])],
    params: policy.params ?? null,
    budget: policy.budget ?? null,
    protectedEntities: policy.protectedEntities ?? false,
  };
}

export function listCapabilityCatalog(): CapabilityPolicyView[] {
  return listCapabilityPolicies().map(describeCapabilityPolicy);
}

export function capabilityCatalogSummary(): {
  classes: CapabilityClass[];
  emitters: CapabilityEmitter[];
  approvalRule: string;
  policies: CapabilityPolicyView[];
} {
  return {
    classes: [...CAPABILITY_CLASSES],
    emitters: [...CAPABILITY_EMITTERS],
    approvalRule:
      "state capabilities emitted by micro require director approval; other emitters and conversation/read capabilities require none",
    policies: listCapabilityCatalog(),
  };
}

function setupIssueMessage(
  castId: string,
  capabilityId: string,
  setup: CapabilitySetup,
): string {
  switch (setup) {
    case "cast.shopId":
      return `Cast member '${castId}' allows '${capabilityId}' but has no shopId (required setup: cast.shopId).`;
    case "cast.trainerProfile":
      return `Cast member '${castId}' allows '${capabilityId}' but has no trainerProfile (required setup: cast.trainerProfile).`;
  }
}

function missingSetup(
  cast: StoryPack["cast"][number],
  setup: CapabilitySetup,
): boolean {
  switch (setup) {
    case "cast.shopId":
      return !cast.shopId;
    case "cast.trainerProfile":
      return !cast.trainerProfile;
  }
}

function castCapabilitiesReport(member: StoryPack["cast"][number]): CastCapabilitiesReport {
  const declared = member.capabilities === undefined ? null : [...member.capabilities];
  const uniqueDeclared = declared === null ? null : [...new Set(declared)];

  const unknownCapabilities = (uniqueDeclared ?? []).filter((id) => !getCapabilityPolicy(id));
  const allowedCapabilities = listCapabilityPolicies()
    .filter((policy) => npcAllowsCapability(member, policy.id))
    .map((policy) => policy.id);
  const offeredMicroCapabilities = capabilitiesOfferedToNpc(member).map((policy) => policy.id);

  const setupIssues: CapabilitySetupIssue[] = [];
  if (uniqueDeclared !== null) {
    for (const capabilityId of uniqueDeclared) {
      const policy = getCapabilityPolicy(capabilityId);
      if (!policy) continue;
      for (const setup of policy.setup ?? []) {
        if (missingSetup(member, setup)) {
          setupIssues.push({
            castId: member.id,
            capabilityId,
            setup,
            message: setupIssueMessage(member.id, capabilityId, setup),
          });
        }
      }
    }
  }

  return {
    id: member.id,
    name: member.name,
    role: member.role,
    declaredCapabilities: declared,
    allowlistOmitted: declared === null,
    allowedCapabilities,
    offeredMicroCapabilities,
    unknownCapabilities,
    setupIssues,
  };
}

/** Per-project effective cast capabilities and setup diagnostics derived from the central policy catalog. */
export function buildProjectCapabilities(
  pack: StoryPack,
  options: { npc?: string } = {},
): ProjectCapabilitiesReport {
  const members =
    options.npc === undefined
      ? pack.cast
      : pack.cast.filter((member) => member.id === options.npc);
  if (options.npc !== undefined && members.length === 0) {
    throw new Error(`Unknown cast member '${options.npc}'`);
  }
  const cast = members.map(castCapabilitiesReport);
  return {
    packId: pack.manifest.id,
    cast,
    setupIssues: cast.flatMap((member) => member.setupIssues),
  };
}

/** Convenience predicate used by builder tests: policy id exists and the emitter may emit it. */
export function capabilityEmitterAllowed(capabilityId: string, emitter: CapabilityEmitter): boolean {
  const policy = getCapabilityPolicy(capabilityId);
  return policy ? emitterAllowed(policy, emitter) : false;
}
