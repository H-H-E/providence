/**
 * Local director-review guard: validates and sanitizes a DirectorReviewBrief
 * before any provider prompt is built, and evaluates proposals deterministically
 * for the mock provider. Everything here is fail-closed: a malformed, oversized
 * or unknown request never reaches a provider.
 */

import {
  DIRECTOR_REVIEW_LIMITS,
  type DirectorReviewBrief,
  type DirectorReviewDecision,
  type DirectorReviewItem,
  type DirectorReviewValue,
  type DirectorTopic,
} from "./director-review-contract.js";
import {
  approvalForEmitter,
  emitterAllowed,
  getCapabilityPolicy,
} from "../engine/capability-policy.js";
import { sanitizePromptText } from "./sanitize.js";

export const REVIEW_FAILURE_REASON = "The story director could not review this action.";
export const REVIEW_TOO_MANY_REASON = "Too many actions were proposed at once.";
export const REVIEW_MALFORMED_REASON = "The proposed action could not be reviewed.";
export const REVIEW_TOO_LARGE_REASON = "The proposed action was too large to review.";
export const REVIEW_UNKNOWN_CAPABILITY_REASON = "That action is not available.";
export const REVIEW_INVALID_DELTA_REASON = "That story change is not permitted.";
export const REVIEW_NOT_REQUIRED_REASON = "That action does not require director approval.";
export const REVIEW_EMITTER_DISALLOWED_REASON = "This NPC cannot perform that action.";

const MAX_REJECTED_ENTRIES = 64;
const MAX_BRIEF_ARRAY = 12;
const MAX_NODE_IDS = 16;
const VALID_TOPICS: readonly DirectorTopic[] = [
  "heal",
  "battle",
  "challenge",
  "trade",
  "help",
  "goodbye",
  "ask_clue",
  "clue",
  "hello",
  "talk",
];
const VALID_INPUT_KINDS = new Set(["interact", "choice", "free_text", "engage"]);
const VALID_SCOPES = new Set(["world", "player"]);
const VALID_DELTA_OPS = new Set(["set", "increment", "append_unique"]);

type PlainRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is PlainRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(record: PlainRecord, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

/** Structural nesting depth: primitives 0, `{a:1}` 1, `{a:{b:1}}` 2, etc. */
export function reviewValueDepth(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + value.reduce<number>((max, entry) => Math.max(max, reviewValueDepth(entry)), 0);
  }
  if (isPlainRecord(value)) {
    return (
      1 +
      Object.values(value).reduce<number>(
        (max, entry) => Math.max(max, reviewValueDepth(entry)),
        0,
      )
    );
  }
  return 0;
}

export function isPrimitiveReviewValue(value: unknown): value is DirectorReviewValue {
  return (
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function boundedString(
  value: unknown,
  maxLength: number,
): { ok: true; value: string } | { ok: false } {
  if (typeof value !== "string") return { ok: false };
  if (value.length > maxLength) return { ok: false };
  return { ok: true, value: sanitizePromptText(value, maxLength) };
}

function itemRejectionIndex(entry: unknown, position: number): number {
  if (isPlainRecord(entry)) {
    const index = entry.index;
    if (typeof index === "number" && Number.isInteger(index) && index >= 0 && index < 1000) {
      return index;
    }
  }
  return position;
}

export function rawReviewItemIndices(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, MAX_REJECTED_ENTRIES)
    .map((entry, position) => itemRejectionIndex(entry, position));
}

/** Build a fail-closed rejection decision covering every proposed item. */
export function rejectAllReviewItems(indices: readonly number[], reason: string): DirectorReviewDecision {
  const boundedReason = sanitizePromptText(reason, DIRECTOR_REVIEW_LIMITS.maxReasonLength);
  const safeReason = boundedReason || REVIEW_FAILURE_REASON;
  return {
    approvedIndices: [],
    rejected: indices.slice(0, MAX_REJECTED_ENTRIES).map((index) => ({
      index,
      reason: safeReason,
    })),
  };
}

export type DirectorReviewValidation =
  | { ok: true; brief: DirectorReviewBrief }
  | { ok: false; indices: number[]; code: string; reason: string };

type ItemResult =
  | { ok: true; item: DirectorReviewItem }
  | { ok: false; code: string; reason: string };

function validateCommandItem(
  raw: PlainRecord,
  index: number,
): ItemResult {
  if (!hasOnlyKeys(raw, ["index", "kind", "capability", "params"])) {
    return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
  }
  const capability = boundedString(raw.capability, DIRECTOR_REVIEW_LIMITS.maxStringLength);
  if (!capability.ok || capability.value.length === 0) {
    return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
  }
  if (!isPlainRecord(raw.params)) {
    return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
  }
  const paramEntries = Object.entries(raw.params);
  if (paramEntries.length > DIRECTOR_REVIEW_LIMITS.maxParamKeys) {
    return { ok: false, code: "too_many_params", reason: REVIEW_TOO_LARGE_REASON };
  }
  const params: Record<string, DirectorReviewValue> = {};
  for (const [rawKey, rawValue] of paramEntries) {
    const key = boundedString(rawKey, DIRECTOR_REVIEW_LIMITS.maxStringLength);
    if (!key.ok || key.value.length === 0 || key.value !== rawKey) {
      return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
    }
    if (Object.prototype.hasOwnProperty.call(params, key.value)) {
      return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
    }
    if (typeof rawValue === "string") {
      const value = boundedString(rawValue, DIRECTOR_REVIEW_LIMITS.maxStringLength);
      if (!value.ok) {
        return { ok: false, code: "string_too_long", reason: REVIEW_TOO_LARGE_REASON };
      }
      params[key.value] = value.value;
    } else if (typeof rawValue === "number") {
      if (!Number.isFinite(rawValue)) {
        return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
      }
      params[key.value] = rawValue;
    } else if (typeof rawValue === "boolean") {
      params[key.value] = rawValue;
    } else {
      return { ok: false, code: "non_primitive_param", reason: REVIEW_MALFORMED_REASON };
    }
  }
  const item: DirectorReviewItem = {
    index,
    kind: "command",
    capability: capability.value,
    params,
  };
  if (!getCapabilityPolicy(item.capability)) {
    return { ok: false, code: "unknown_capability", reason: REVIEW_UNKNOWN_CAPABILITY_REASON };
  }
  return { ok: true, item };
}

function validateDeltaItem(raw: PlainRecord, index: number): ItemResult {
  if (!hasOnlyKeys(raw, ["index", "kind", "scope", "key", "op", "value"])) {
    return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
  }
  if (typeof raw.scope !== "string" || !VALID_SCOPES.has(raw.scope)) {
    return { ok: false, code: "invalid_scope", reason: REVIEW_INVALID_DELTA_REASON };
  }
  if (typeof raw.op !== "string" || !VALID_DELTA_OPS.has(raw.op)) {
    return { ok: false, code: "invalid_op", reason: REVIEW_INVALID_DELTA_REASON };
  }
  const key = boundedString(raw.key, DIRECTOR_REVIEW_LIMITS.maxStringLength);
  if (!key.ok || key.value.length === 0) {
    return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
  }
  if (typeof raw.value === "string") {
    const value = boundedString(raw.value, DIRECTOR_REVIEW_LIMITS.maxStringLength);
    if (!value.ok) {
      return { ok: false, code: "string_too_long", reason: REVIEW_TOO_LARGE_REASON };
    }
    const item: DirectorReviewItem = {
      index,
      kind: "delta",
      scope: raw.scope as "world" | "player",
      key: key.value,
      op: raw.op as "set" | "increment" | "append_unique",
      value: value.value,
    };
    return { ok: true, item };
  }
  if (!isPrimitiveReviewValue(raw.value)) {
    return { ok: false, code: "non_primitive_value", reason: REVIEW_INVALID_DELTA_REASON };
  }
  const item: DirectorReviewItem = {
    index,
    kind: "delta",
    scope: raw.scope as "world" | "player",
    key: key.value,
    op: raw.op as "set" | "increment" | "append_unique",
    value: raw.value,
  };
  return { ok: true, item };
}

function validateReviewItem(raw: unknown, expectedIndex: number): ItemResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, code: "malformed", reason: REVIEW_MALFORMED_REASON };
  }
  if (raw.index !== expectedIndex) {
    return { ok: false, code: "index_mismatch", reason: REVIEW_MALFORMED_REASON };
  }
  if (reviewValueDepth(raw) > DIRECTOR_REVIEW_LIMITS.maxDepth) {
    return { ok: false, code: "too_deep", reason: REVIEW_TOO_LARGE_REASON };
  }
  let result: ItemResult;
  if (raw.kind === "command") result = validateCommandItem(raw, expectedIndex);
  else if (raw.kind === "delta") result = validateDeltaItem(raw, expectedIndex);
  else return { ok: false, code: "invalid_kind", reason: REVIEW_MALFORMED_REASON };

  if (result.ok) {
    const bytes = Buffer.byteLength(JSON.stringify(result.item), "utf8");
    if (bytes > DIRECTOR_REVIEW_LIMITS.maxItemBytes) {
      return { ok: false, code: "item_too_large", reason: REVIEW_TOO_LARGE_REASON };
    }
  }
  return result;
}

/**
 * Validate and sanitize a DirectorReviewBrief against the frozen limits.
 * Any structural/size/policy violation rejects the whole batch before a
 * provider call is made.
 */
export function validateDirectorReviewBrief(raw: unknown): DirectorReviewValidation {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      indices: [],
      code: "malformed_brief",
      reason: REVIEW_MALFORMED_REASON,
    };
  }
  const rawItems = raw.items;
  if (!Array.isArray(rawItems)) {
    return {
      ok: false,
      indices: [],
      code: "malformed_items",
      reason: REVIEW_MALFORMED_REASON,
    };
  }
  const indices = rawReviewItemIndices(rawItems);
  const rejectAll = (code: string, reason: string): DirectorReviewValidation => ({
    ok: false,
    indices,
    code,
    reason,
  });

  if (rawItems.length === 0) {
    return { ok: true, brief: { ...emptyBrief(), items: [] } };
  }
  if (rawItems.length > DIRECTOR_REVIEW_LIMITS.maxItems) {
    return rejectAll("too_many_items", REVIEW_TOO_MANY_REASON);
  }

  // NPC identity: engine-built strings, still treated as untrusted prompt data.
  if (!isPlainRecord(raw.npc)) return rejectAll("malformed_npc", REVIEW_MALFORMED_REASON);
  const npcId = boundedString(raw.npc.id, DIRECTOR_REVIEW_LIMITS.maxStringLength);
  const npcName = boundedString(raw.npc.name, DIRECTOR_REVIEW_LIMITS.maxStringLength);
  const npcRole = boundedString(raw.npc.role, DIRECTOR_REVIEW_LIMITS.maxStringLength);
  if (!npcId.ok || npcId.value.length === 0 || !npcName.ok || !npcRole.ok) {
    return rejectAll("malformed_npc", REVIEW_MALFORMED_REASON);
  }

  if (typeof raw.inputKind !== "string" || !VALID_INPUT_KINDS.has(raw.inputKind)) {
    return rejectAll("invalid_input_kind", REVIEW_MALFORMED_REASON);
  }

  // Unknown topics are narrowed to the closed enum instead of reaching a prompt.
  const topic: DirectorTopic =
    typeof raw.topic === "string" && (VALID_TOPICS as readonly string[]).includes(raw.topic)
      ? (raw.topic as DirectorTopic)
      : "talk";

  if (!Array.isArray(raw.activeNodeIds)) {
    return rejectAll("malformed_nodes", REVIEW_MALFORMED_REASON);
  }
  const activeNodeIds: string[] = [];
  for (const entry of raw.activeNodeIds.slice(0, MAX_NODE_IDS)) {
    const nodeId = boundedString(entry, DIRECTOR_REVIEW_LIMITS.maxStringLength);
    if (!nodeId.ok) return rejectAll("malformed_nodes", REVIEW_MALFORMED_REASON);
    if (nodeId.value.length > 0) activeNodeIds.push(nodeId.value);
  }

  if (!isPlainRecord(raw.canon)) return rejectAll("malformed_canon", REVIEW_MALFORMED_REASON);
  const canon = raw.canon;
  if (
    !Array.isArray(canon.facts) ||
    !Array.isArray(canon.forbiddenTopics) ||
    !Array.isArray(canon.toneRules)
  ) {
    return rejectAll("malformed_canon", REVIEW_MALFORMED_REASON);
  }
  const sanitizeCanonList = (list: unknown[]): string[] | null => {
    const out: string[] = [];
    for (const entry of list.slice(0, MAX_BRIEF_ARRAY)) {
      if (typeof entry !== "string") return null;
      out.push(sanitizePromptText(entry, DIRECTOR_REVIEW_LIMITS.maxStringLength));
    }
    return out;
  };
  const facts = sanitizeCanonList(canon.facts);
  const forbiddenTopics = sanitizeCanonList(canon.forbiddenTopics);
  const toneRules = sanitizeCanonList(canon.toneRules);
  if (!facts || !forbiddenTopics || !toneRules) {
    return rejectAll("malformed_canon", REVIEW_MALFORMED_REASON);
  }

  const items: DirectorReviewItem[] = [];
  for (let i = 0; i < rawItems.length; i++) {
    const result = validateReviewItem(rawItems[i], i);
    if (!result.ok) return rejectAll(result.code, result.reason);
    items.push(result.item);
  }

  const brief: DirectorReviewBrief = {
    npc: { id: npcId.value, name: npcName.value, role: npcRole.value },
    inputKind: raw.inputKind as DirectorReviewBrief["inputKind"],
    topic,
    activeNodeIds,
    canon: { facts, forbiddenTopics, toneRules },
    items,
  };
  const serialized = JSON.stringify(brief);
  if (serialized.length > DIRECTOR_REVIEW_LIMITS.maxTotalChars) {
    return rejectAll("serialized_too_large", REVIEW_TOO_LARGE_REASON);
  }
  return { ok: true, brief };
}

function emptyBrief(): DirectorReviewBrief {
  return {
    npc: { id: "", name: "", role: "" },
    inputKind: "interact",
    topic: "talk",
    activeNodeIds: [],
    canon: { facts: [], forbiddenTopics: [], toneRules: [] },
    items: [],
  };
}

/**
 * Best-effort sanitizer used by the prompt builder itself, so even a brief
 * passed directly to the builder cannot inject control/bidi characters or
 * unbounded strings. Provider calls pre-validate with validateDirectorReviewBrief.
 */
export function sanitizeDirectorReviewBrief(brief: DirectorReviewBrief): DirectorReviewBrief {
  const maxString = DIRECTOR_REVIEW_LIMITS.maxStringLength;
  const cleanList = (list: unknown, maxEntries: number): string[] => {
    if (!Array.isArray(list)) return [];
    return list
      .slice(0, maxEntries)
      .map((entry) => sanitizePromptText(entry, maxString))
      .filter((entry) => entry.length > 0);
  };
  const cleanValue = (value: unknown): DirectorReviewValue | undefined => {
    if (typeof value === "string") return sanitizePromptText(value, maxString);
    if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
    if (typeof value === "boolean") return value;
    return undefined;
  };
  const topic: DirectorTopic =
    typeof brief?.topic === "string" && (VALID_TOPICS as readonly string[]).includes(brief.topic)
      ? brief.topic
      : "talk";
  const inputKind = VALID_INPUT_KINDS.has(brief?.inputKind) ? brief.inputKind : "interact";
  const items: DirectorReviewItem[] = [];
  const rawItems = Array.isArray(brief?.items) ? brief.items.slice(0, DIRECTOR_REVIEW_LIMITS.maxItems) : [];
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i] as unknown;
    if (!isPlainRecord(raw)) continue;
    if (raw.kind === "command") {
      const capability = sanitizePromptText(raw.capability, maxString);
      if (!capability || !isPlainRecord(raw.params)) continue;
      const params: Record<string, DirectorReviewValue> = {};
      for (const [rawKey, rawValue] of Object.entries(raw.params).slice(
        0,
        DIRECTOR_REVIEW_LIMITS.maxParamKeys,
      )) {
        const key = sanitizePromptText(rawKey, maxString);
        if (!key) continue;
        const value = cleanValue(rawValue);
        if (value !== undefined) params[key] = value;
      }
      items.push({ index: i, kind: "command", capability, params });
    } else if (raw.kind === "delta") {
      const key = sanitizePromptText(raw.key, maxString);
      const value = cleanValue(raw.value);
      if (
        !key ||
        value === undefined ||
        typeof raw.scope !== "string" ||
        !VALID_SCOPES.has(raw.scope) ||
        typeof raw.op !== "string" ||
        !VALID_DELTA_OPS.has(raw.op)
      ) {
        continue;
      }
      items.push({
        index: i,
        kind: "delta",
        scope: raw.scope as "world" | "player",
        key,
        op: raw.op as "set" | "increment" | "append_unique",
        value,
      });
    }
  }
  for (let i = 0; i < items.length; i++) items[i] = { ...items[i]!, index: i };
  return {
    npc: {
      id: sanitizePromptText(brief?.npc?.id, maxString),
      name: sanitizePromptText(brief?.npc?.name, maxString),
      role: sanitizePromptText(brief?.npc?.role, maxString),
    },
    inputKind,
    topic,
    activeNodeIds: cleanList(brief?.activeNodeIds, MAX_NODE_IDS),
    canon: {
      facts: cleanList(brief?.canon?.facts, MAX_BRIEF_ARRAY),
      forbiddenTopics: cleanList(brief?.canon?.forbiddenTopics, MAX_BRIEF_ARRAY),
      toneRules: cleanList(brief?.canon?.toneRules, MAX_BRIEF_ARRAY),
    },
    items,
  };
}

/**
 * Deterministic mock reviewer: no provider call, no quota/budget consumption.
 * Approves only items the capability policy says the micro emitter may propose
 * AND that require director approval (state commands) or valid primitive delta
 * proposals (scope/bounds remain the engine's job).
 */
export function evaluateDirectorReviewMock(brief: DirectorReviewBrief): DirectorReviewDecision {
  const approvedIndices: number[] = [];
  const rejected: Array<{ index: number; reason: string }> = [];
  for (const item of brief.items) {
    if (item.kind === "command") {
      const policy = getCapabilityPolicy(item.capability);
      if (!policy) {
        rejected.push({ index: item.index, reason: REVIEW_UNKNOWN_CAPABILITY_REASON });
        continue;
      }
      if (!emitterAllowed(policy, "micro")) {
        rejected.push({ index: item.index, reason: REVIEW_EMITTER_DISALLOWED_REASON });
        continue;
      }
      if (approvalForEmitter(policy, "micro") !== "director") {
        rejected.push({ index: item.index, reason: REVIEW_NOT_REQUIRED_REASON });
        continue;
      }
      approvedIndices.push(item.index);
      continue;
    }
    if (
      typeof item.key !== "string" ||
      item.key.length === 0 ||
      item.key.length > DIRECTOR_REVIEW_LIMITS.maxStringLength ||
      !isPrimitiveReviewValue(item.value)
    ) {
      rejected.push({ index: item.index, reason: REVIEW_INVALID_DELTA_REASON });
      continue;
    }
    approvedIndices.push(item.index);
  }
  return { approvedIndices, rejected };
}
