import {
  MacroDirectorOutputSchema,
  MicroRefineOutputSchema,
  NpcResponderOutputSchema,
  type MacroDirectorOutput,
  type NpcResponderOutput,
  type ProposedCommand,
} from "../schema/agent-io.js";
import { z } from "zod";
import type { LlmConfig, ModelSlotConfig } from "./config.js";
import { MockDirector } from "./mock-director.js";
import {
  buildMacroMessages,
  buildActionReviewMessages,
  buildActionFeedbackMessages,
  buildMicroBaseMessages,
  buildMicroRefineMessages,
  type MacroPromptContext,
  type MicroPromptContext,
} from "./prompts.js";
import {
  DIRECTOR_REVIEW_LIMITS,
  DIRECTOR_REVIEW_QUOTAS,
  type DirectorReviewBrief,
  type DirectorReviewDecision,
  type DirectorReviewItem,
  type DirectorTopic,
} from "./director-review-contract.js";
import {
  REVIEW_FAILURE_REASON,
  evaluateDirectorReviewMock,
  rawReviewItemIndices,
  rejectAllReviewItems,
  validateDirectorReviewBrief,
} from "./director-guard.js";
import { sanitizePromptText } from "./sanitize.js";
import {
  approvalForEmitter,
  emitterAllowed,
  getCapabilityPolicy,
} from "../engine/capability-policy.js";

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null) continue;
      out[k] = stripNulls(v);
    }
    return out;
  }
  return value;
}

function clampString(val: unknown, max: number): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

function isPrimitiveDeltaValue(val: unknown): val is boolean | number | string {
  return (
    typeof val === "boolean" ||
    typeof val === "string" ||
    (typeof val === "number" && Number.isFinite(val))
  );
}

const VALID_MOVEMENT_MODES = new Set(["anchored", "patrol", "wandering"]);
const VALID_DELTA_OPS = new Set(["set", "increment", "append_unique"]);

export function normalizeStateDeltas(raw: unknown, max: number): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const pushDelta = (scopeRaw: unknown, keyRaw: unknown, opRaw: unknown, val: unknown, reasonRaw?: unknown) => {
    if (out.length >= max) return;
    let key = clampString(keyRaw, 128);
    if (!key) return;
    const scopeStr = typeof scopeRaw === "string" ? scopeRaw.trim().toLowerCase() : "world";
    const scope: "world" | "player" = scopeStr === "player" ? "player" : "world";
    if (scopeStr === "emergent" && !key.startsWith("emergent.")) {
      key = `emergent.${key}`;
    }
    const opStr = typeof opRaw === "string" ? opRaw.trim().toLowerCase() : "set";
    const op = VALID_DELTA_OPS.has(opStr) ? opStr : "set";
    if (!isPrimitiveDeltaValue(val)) return;
    const reason = clampString(reasonRaw, 200);
    out.push(reason ? { scope, key, op, value: val, reason } : { scope, key, op, value: val });
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const d = entry as Record<string, unknown>;
      pushDelta(d.scope, d.key, d.op, d.value, d.reason);
      if (out.length >= max) break;
    }
    return out;
  }

  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (out.length >= max) break;
      const lk = k.trim().toLowerCase();
      if ((lk === "world" || lk === "player" || lk === "emergent") && v && typeof v === "object" && !Array.isArray(v)) {
        for (const [innerKey, innerVal] of Object.entries(v as Record<string, unknown>)) {
          pushDelta(lk, innerKey, "set", innerVal);
          if (out.length >= max) break;
        }
      } else {
        pushDelta("world", k, "set", v);
      }
    }
  }
  return out;
}

function normalizeProposedCommands(raw: unknown, max: number): Array<{ capability: string; params: Record<string, unknown> }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ capability: string; params: Record<string, unknown> }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const c = entry as Record<string, unknown>;
    const capability = clampString(c.capability, 128);
    if (!capability) continue;
    const params =
      c.params && typeof c.params === "object" && !Array.isArray(c.params)
        ? (c.params as Record<string, unknown>)
        : {};
    out.push({ capability, params });
    if (out.length >= max) break;
  }
  return out;
}

function normalizeChoices(raw: unknown): Array<{ id: string; label: string; intentHint?: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 4)
    .map((c) => {
      if (!c || typeof c !== "object" || Array.isArray(c)) return null;
      const nc = c as Record<string, unknown>;
      const id = clampString(nc.id, 48);
      const label = clampString(nc.label, 80);
      if (!id || !label) return null;
      const intentHint = clampString(nc.intentHint, 120);
      return intentHint ? { id, label, intentHint } : { id, label };
    })
    .filter((c): c is NonNullable<typeof c> => c !== null);
}

export function normalizeMacroOutput(raw: unknown): unknown {
  const cleaned = stripNulls(raw);
  if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned)) return cleaned;
  const obj = { ...(cleaned as Record<string, unknown>) };
  obj.reasoning = clampString(obj.reasoning, 600) ?? "Macro director update.";
  const chronicle = clampString(obj.chronicleEntry, 280);
  if (chronicle) obj.chronicleEntry = chronicle;
  else delete obj.chronicleEntry;
  if (Array.isArray(obj.sceneDirectives)) {
    obj.sceneDirectives = obj.sceneDirectives
      .map((s) => {
        const direct = clampString(s, 240);
        if (direct) return direct;
        if (s && typeof s === "object" && !Array.isArray(s)) {
          const item = s as Record<string, unknown>;
          return clampString(item.description ?? item.directive ?? item.text ?? item.action, 240);
        }
        return undefined;
      })
      .filter((s): s is string => Boolean(s))
      .slice(0, 6);
  }
  if (Array.isArray(obj.npcUpdates)) {
    obj.npcUpdates = obj.npcUpdates
      .map((u) => {
        if (!u || typeof u !== "object" || Array.isArray(u)) return null;
        const nu = { ...(u as Record<string, unknown>) };
        const npcId = clampString(nu.npcId, 128);
        if (!npcId) return null;
        nu.npcId = npcId;
        if (nu.agenda !== undefined) {
          const v = clampString(nu.agenda, 240);
          if (v) nu.agenda = v;
          else delete nu.agenda;
        }
        if (nu.mood !== undefined) {
          const v = clampString(nu.mood, 40);
          if (v) nu.mood = v;
          else delete nu.mood;
        }
        if (nu.knowledgeNote !== undefined) {
          const v = clampString(nu.knowledgeNote, 240);
          if (v) nu.knowledgeNote = v;
          else delete nu.knowledgeNote;
        }
        if (nu.movementMode !== undefined && !VALID_MOVEMENT_MODES.has(String(nu.movementMode))) {
          delete nu.movementMode;
        }
        return nu;
      })
      .filter((u): u is NonNullable<typeof u> => u !== null)
      .slice(0, 8);
  }
  obj.proposedCommands = normalizeProposedCommands(obj.proposedCommands, 8);
  obj.stateDeltas = normalizeStateDeltas(obj.stateDeltas, 12);
  if (Array.isArray(obj.plotOutcomes)) {
    obj.plotOutcomes = obj.plotOutcomes
      .map((o) => {
        if (!o || typeof o !== "object" || Array.isArray(o)) return null;
        const no = o as Record<string, unknown>;
        const nodeId = clampString(no.nodeId, 128);
        const outcomeId = clampString(no.outcomeId, 128);
        if (!nodeId || !outcomeId) return null;
        return { nodeId, outcomeId, reason: clampString(no.reason, 240) ?? "plot update" };
      })
      .filter((o): o is NonNullable<typeof o> => o !== null)
      .slice(0, 4);
  }
  return obj;
}

export function normalizeMicroOutput(raw: unknown): unknown {
  const cleaned = stripNulls(raw);
  if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned)) return cleaned;
  const obj = { ...(cleaned as Record<string, unknown>) };
  const spoken = clampString(obj.spokenText, 600);
  if (spoken !== undefined) obj.spokenText = spoken;
  obj.tone = clampString(obj.tone, 40) ?? "neutral";
  if (obj.choices !== undefined) {
    obj.choices = normalizeChoices(obj.choices);
  }
  obj.stateDeltas = normalizeStateDeltas(obj.stateDeltas, 6);
  obj.proposedCommands = normalizeProposedCommands(obj.proposedCommands, 4);
  obj.memoryNote =
    clampString(obj.memoryNote, 240) ??
    (spoken ? spoken.slice(0, 200) : "Spoke with trainer.");
  const rel = Number(obj.relationshipDelta);
  obj.relationshipDelta = Number.isFinite(rel) ? Math.max(-2, Math.min(2, Math.round(rel))) : 0;
  obj.endConversation = typeof obj.endConversation === "boolean" ? obj.endConversation : false;
  return obj;
}

export function normalizeMicroRefineOutput(raw: unknown): unknown {
  const cleaned = stripNulls(raw);
  if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned)) return cleaned;
  const obj = { ...(cleaned as Record<string, unknown>) };
  const spoken = clampString(obj.spokenText, 600);
  if (spoken !== undefined) obj.spokenText = spoken;
  if (obj.choices !== undefined) {
    obj.choices = normalizeChoices(obj.choices);
  }
  return obj;
}

export function mergeMicroRefine(base: NpcResponderOutput, rawRefine: unknown): NpcResponderOutput {
  const refined = MicroRefineOutputSchema.parse(normalizeMicroRefineOutput(rawRefine));
  const mergedChoices =
    base.endConversation || base.choices.length === 0 || !refined.choices?.length
      ? base.choices
      : refined.choices.slice(0, base.choices.length).map((rc, idx) => {
          const byId = base.choices.find((bc) => bc.id === rc.id);
          const matched = byId ?? base.choices[idx];
          const id = matched?.id ?? rc.id;
          const intentHint = matched?.intentHint ?? rc.intentHint;
          return intentHint ? { id, label: rc.label, intentHint } : { id, label: rc.label };
        });
  return {
    ...base,
    spokenText: refined.spokenText,
    choices: mergedChoices,
  };
}

const STATE_DELTA_JSON_SCHEMA = {
  type: "object",
  properties: {
    scope: { type: "string", enum: ["world", "player"] },
    key: { type: "string" },
    op: { type: "string", enum: ["set", "increment", "append_unique"] },
    value: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] },
    reason: { type: "string" },
  },
  required: ["scope", "key", "op", "value"],
  additionalProperties: false,
};

const PROPOSED_COMMAND_JSON_SCHEMA = {
  type: "object",
  properties: {
    capability: { type: "string" },
    params: { type: "object" },
  },
  required: ["capability", "params"],
  additionalProperties: false,
};

const CHOICE_JSON_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
  },
  required: ["id", "label"],
  additionalProperties: false,
};

export const MACRO_JSON_SCHEMA = {
  name: "macro_director_output",
  schema: {
    type: "object",
    properties: {
      reasoning: { type: "string" },
      sceneDirectives: { type: "array", items: { type: "string" } },
      npcUpdates: {
        type: "array",
        items: {
          type: "object",
          properties: {
            npcId: { type: "string" },
            agenda: { type: "string" },
            mood: { type: "string" },
            zoneId: { type: "string" },
            movementMode: { type: "string", enum: ["anchored", "patrol", "wandering"] },
            knowledgeNote: { type: "string" },
          },
          required: ["npcId"],
          additionalProperties: false,
        },
      },
      proposedCommands: { type: "array", items: PROPOSED_COMMAND_JSON_SCHEMA },
      stateDeltas: { type: "array", items: STATE_DELTA_JSON_SCHEMA },
      plotOutcomes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            nodeId: { type: "string" },
            outcomeId: { type: "string" },
            reason: { type: "string" },
          },
          required: ["nodeId", "outcomeId", "reason"],
          additionalProperties: false,
        },
      },
      chronicleEntry: { type: "string" },
    },
    required: ["reasoning", "sceneDirectives", "npcUpdates", "proposedCommands", "stateDeltas", "plotOutcomes"],
    additionalProperties: false,
  },
};

export const MICRO_BASE_JSON_SCHEMA = {
  name: "npc_responder_base",
  schema: {
    type: "object",
    properties: {
      spokenText: { type: "string" },
      tone: { type: "string" },
      choices: { type: "array", items: CHOICE_JSON_SCHEMA },
      stateDeltas: { type: "array", items: STATE_DELTA_JSON_SCHEMA },
      proposedCommands: { type: "array", items: PROPOSED_COMMAND_JSON_SCHEMA },
      memoryNote: { type: "string" },
      relationshipDelta: { type: "integer", minimum: -2, maximum: 2 },
      endConversation: { type: "boolean" },
    },
    required: ["spokenText", "tone", "choices", "stateDeltas", "proposedCommands", "memoryNote", "relationshipDelta", "endConversation"],
    additionalProperties: false,
  },
};

export const MICRO_REFINE_JSON_SCHEMA = {
  name: "npc_responder_refine",
  schema: {
    type: "object",
    properties: {
      spokenText: { type: "string" },
      choices: { type: "array", items: CHOICE_JSON_SCHEMA },
    },
    required: ["spokenText", "choices"],
    additionalProperties: false,
  },
};

export const MICRO_REFINE_TEXT_JSON_SCHEMA = {
  name: "npc_responder_refine_text",
  schema: {
    type: "object",
    properties: {
      spokenText: { type: "string" },
    },
    required: ["spokenText"],
    additionalProperties: false,
  },
};

const ACTION_REVIEW_SCHEMA = z
  .object({
    decisions: z
      .array(
        z
          .object({
            index: z.number().int().nonnegative(),
            approved: z.boolean(),
            reason: z.string().trim().min(1).max(DIRECTOR_REVIEW_LIMITS.maxReasonLength),
          })
          .strict(),
      )
      .max(DIRECTOR_REVIEW_LIMITS.maxItems),
  })
  .strict();

const REVIEW_QUOTA_PLAYER_REASON = "You're asking the story director too often. Try again shortly.";
const REVIEW_QUOTA_WORLD_REASON = "The story director is busy right now. Try again shortly.";
const REVIEW_QUOTA_BUCKET = "director_review";

export interface UsageAttribution {
  playerId?: string;
  caseId?: string;
}

export interface LlmUsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimated: boolean;
}

export interface JsonModelResult {
  content: string;
  usage: LlmUsageTotals;
}

export class LlmBudgetError extends Error {
  constructor(readonly kind: "calls" | "tokens") {
    super(kind === "calls" ? "Director budget reached" : "Interactor token budget reached");
    this.name = "LlmBudgetError";
  }
}

export function estimatePromptTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function estimateUsage(system: string, user: string, content: string): LlmUsageTotals {
  const inputTokens = estimatePromptTokens(system + user);
  const outputTokens = estimatePromptTokens(content);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true };
}

function resolveUsage(
  raw: { input?: unknown; output?: unknown; total?: unknown },
  system: string,
  user: string,
  content: string,
): LlmUsageTotals {
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  const input = num(raw.input);
  const output = num(raw.output);
  if (input === undefined || output === undefined) return estimateUsage(system, user, content);
  const total = num(raw.total) ?? input + output;
  return { inputTokens: input, outputTokens: output, totalTokens: total, estimated: false };
}

interface RequestMeta {
  slot: "macro" | "micro";
  purpose:
    | "macro"
    | "adapt_campaign"
    | "micro_base"
    | "micro_refine"
    | "action_review"
    | "action_feedback";
  attribution?: UsageAttribution;
}

async function callJsonModel(
  slot: ModelSlotConfig,
  system: string,
  user: string,
  maxTokens = 1024,
  temperature = slot.temperature ?? 0.5,
  jsonSchema?: { name: string; schema: Record<string, unknown> },
): Promise<JsonModelResult> {
  if (slot.baseUrl) {
    const url = new URL(slot.baseUrl);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((local && slot.apiKey) || (!local && url.protocol !== "https:")) throw Error("Invalid model endpoint");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), slot.timeoutMs);
  try {
    if (slot.provider === "openai") {
      const base = (slot.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (slot.apiKey) headers.Authorization = `Bearer ${slot.apiKey}`;
      if (slot.sessionId) headers["x-opencode-session"] = slot.sessionId;
      const doPost = async (responseFormat: Record<string, unknown>) =>
        fetch(`${base}/chat/completions`, {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model: slot.model,
            temperature,
            max_tokens: maxTokens,
            response_format: responseFormat,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          }),
        });
      let res = await doPost(
        jsonSchema ? { type: "json_schema", json_schema: jsonSchema } : { type: "json_object" },
      );
      if (jsonSchema && (res.status === 400 || res.status === 422)) {
        res = await doPost({ type: "json_object" });
      }
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const content = json.choices?.[0]?.message?.content ?? "";
      return {
        content,
        usage: resolveUsage(
          { input: json.usage?.prompt_tokens, output: json.usage?.completion_tokens, total: json.usage?.total_tokens },
          system,
          user,
          content,
        ),
      };
    }

    if (slot.provider === "anthropic") {
      const base = (slot.baseUrl ?? "https://api.anthropic.com/v1").replace(/\/$/, "");
      const res = await fetch(`${base}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": slot.apiKey ?? "",
          "anthropic-version": "2023-06-01",
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: slot.model,
          max_tokens: maxTokens,
          temperature,
          system,
          messages: [{ role: "user", content: user }],
        }),
      });
      if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
      const json = (await res.json()) as {
        content?: Array<{ text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const content = json.content?.[0]?.text ?? "";
      return {
        content,
        usage: resolveUsage(
          { input: json.usage?.input_tokens, output: json.usage?.output_tokens },
          system,
          user,
          content,
        ),
      };
    }

    if (slot.provider === "gemini") {
      const base = (slot.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
      const res = await fetch(`${base}/models/${encodeURIComponent(slot.model)}:generateContent?key=${encodeURIComponent(slot.apiKey ?? "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { responseMimeType: "application/json", temperature, maxOutputTokens: maxTokens },
        }),
      });
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
      };
      const content = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      return {
        content,
        usage: resolveUsage(
          {
            input: json.usageMetadata?.promptTokenCount,
            output: json.usageMetadata?.candidatesTokenCount,
            total: json.usageMetadata?.totalTokenCount,
          },
          system,
          user,
          content,
        ),
      };
    }

    throw new Error(`Unsupported LLM provider '${slot.provider}'`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Provider-agnostic LLM client with independent Macro Director, Fast two-pass
 * NPC Responder (grounded turn + voice humanize/refine), and optional Embedding slots.
 * Always falls back cleanly to MockDirector on error.
 */
export class LlmClient {
  private readonly mock = new MockDirector();

  constructor(readonly config: LlmConfig, private readonly budgets?: import("../memory/database.js").GseDatabase) {}

  private calls = new Map<string, number>();
  private microTokens = new Map<string, number>();
  private blocks = new Map<string, number>();
  /** In-memory fallback for director review quotas when no GseDatabase is attached. */
  private reviewCounts = new Map<string, number>();

  private dayKey(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private callCount(day: string): number {
    return this.budgets?.getBudget(`director:${day}`, "calls") ?? this.calls.get(day) ?? 0;
  }

  private microTokenCount(day: string): number {
    return this.budgets?.getBudget(`interactor:${day}`, "tokens") ?? this.microTokens.get(day) ?? 0;
  }

  private blockedCount(day: string): number {
    return this.budgets?.getBudget(`interactor:${day}`, "blocked") ?? this.blocks.get(day) ?? 0;
  }

  private incrementCalls(day: string): void {
    if (this.budgets) this.budgets.incrementBudget(`director:${day}`, "calls");
    else this.calls.set(day, (this.calls.get(day) ?? 0) + 1);
  }

  private addMicroTokens(day: string, tokens: number): void {
    if (tokens <= 0) return;
    if (this.budgets) this.budgets.incrementBudget(`interactor:${day}`, "tokens", tokens);
    else this.microTokens.set(day, (this.microTokens.get(day) ?? 0) + tokens);
  }

  recordInteractorBlock(): void {
    const day = this.dayKey();
    if (this.budgets) this.budgets.incrementBudget(`interactor:${day}`, "blocked");
    else this.blocks.set(day, (this.blocks.get(day) ?? 0) + 1);
  }

  /** UTC day+minute key shared by the per-player and world review windows. */
  private reviewMinuteKey(): string {
    return new Date().toISOString().slice(0, 16);
  }

  private pruneReviewCounts(minute: string): void {
    for (const key of this.reviewCounts.keys()) {
      if (!key.endsWith(`:${minute}`)) this.reviewCounts.delete(key);
    }
  }

  private readReviewCount(bucket: "world" | "player", subject: string, minute: string): number {
    const key = `${bucket}:${subject}:${minute}`;
    if (this.budgets) return this.budgets.getBudget(REVIEW_QUOTA_BUCKET, key);
    return this.reviewCounts.get(key) ?? 0;
  }

  private incrementReviewCount(bucket: "world" | "player", subject: string, minute: string): void {
    const key = `${bucket}:${subject}:${minute}`;
    if (this.budgets) this.budgets.incrementBudget(REVIEW_QUOTA_BUCKET, key);
    else this.reviewCounts.set(key, (this.reviewCounts.get(key) ?? 0) + 1);
  }

  /**
   * Reserve one live review slot for the current UTC minute. Counts attempts
   * (including provider failures) for both the player and the world so a flood
   * cannot bypass quotas by rotating players or retrying. Denied requests make
   * no provider call and are not counted.
   */
  private reserveReviewQuota(
    playerId?: string,
  ): { ok: true } | { ok: false; scope: "player" | "world"; reason: string } {
    const minute = this.reviewMinuteKey();
    const subject = (playerId && playerId.trim() ? playerId.trim() : "anonymous").slice(0, 128);
    this.pruneReviewCounts(minute);
    if (
      this.readReviewCount("player", subject, minute) >=
      DIRECTOR_REVIEW_QUOTAS.perPlayerPerMinute
    ) {
      return { ok: false, scope: "player", reason: REVIEW_QUOTA_PLAYER_REASON };
    }
    if (this.readReviewCount("world", "world", minute) >= DIRECTOR_REVIEW_QUOTAS.worldPerMinute) {
      return { ok: false, scope: "world", reason: REVIEW_QUOTA_WORLD_REASON };
    }
    this.incrementReviewCount("player", subject, minute);
    this.incrementReviewCount("world", "world", minute);
    return { ok: true };
  }

  /** True when a micro-slot call may still be made today. Mock providers are always free. */
  canRunMicro(): boolean {
    if (this.config.micro.provider === "mock") return true;
    const day = this.dayKey();
    if (this.callCount(day) >= this.config.dailyLimit) return false;
    if (this.microTokenCount(day) >= this.config.dailyTokenLimit) return false;
    return true;
  }

  usageToday(): {
    day: string;
    calls: number;
    callLimit: number;
    interactorTokens: number;
    tokenLimit: number;
    blocked: number;
  } {
    const day = this.dayKey();
    return {
      day,
      calls: this.callCount(day),
      callLimit: this.config.dailyLimit,
      interactorTokens: this.microTokenCount(day),
      tokenLimit: this.config.dailyTokenLimit,
      blocked: this.blockedCount(day),
    };
  }

  private recordUsage(
    meta: RequestMeta,
    slot: ModelSlotConfig,
    day: string,
    usage: LlmUsageTotals,
    durationMs: number,
    ok: boolean,
  ): void {
    this.budgets?.recordLlmUsage({
      day,
      slot: meta.slot,
      purpose: meta.purpose,
      provider: slot.provider,
      model: slot.model,
      playerId: meta.attribution?.playerId ?? null,
      caseId: meta.attribution?.caseId ?? null,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      estimated: usage.estimated,
      durationMs,
      ok,
    });
    console.log(
      `[gse:llm] slot=${meta.slot} purpose=${meta.purpose} model=${slot.model} provider=${slot.provider} player=${meta.attribution?.playerId ?? "-"} in=${usage.inputTokens} out=${usage.outputTokens} total=${usage.totalTokens} est=${usage.estimated ? 1 : 0} ms=${durationMs} ok=${ok ? 1 : 0}`,
    );
  }

  private async request(
    slot: ModelSlotConfig,
    system: string,
    user: string,
    maxTokens: number,
    temperature: number,
    jsonSchema: { name: string; schema: Record<string, unknown> } | undefined,
    meta: RequestMeta,
  ): Promise<string> {
    const day = this.dayKey();
    if (this.callCount(day) >= this.config.dailyLimit) throw new LlmBudgetError("calls");
    if (meta.slot === "micro" && this.microTokenCount(day) >= this.config.dailyTokenLimit) {
      throw new LlmBudgetError("tokens");
    }
    this.incrementCalls(day);
    const started = Date.now();
    let result: JsonModelResult;
    try {
      result = await callJsonModel(slot, system, user, maxTokens, temperature, jsonSchema);
    } catch (err) {
      const failedUsage: LlmUsageTotals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: false };
      this.recordUsage(meta, slot, day, failedUsage, Date.now() - started, false);
      throw err;
    }
    const durationMs = Date.now() - started;
    if (meta.slot === "micro") this.addMicroTokens(day, result.usage.totalTokens);
    this.recordUsage(meta, slot, day, result.usage, durationMs, true);
    return result.content;
  }

  async adaptCampaign(system: string, user: string): Promise<unknown> {
    const response = await this.request(
      this.config.macro,
      system,
      user,
      2600,
      this.config.macro.temperature ?? 0.5,
      undefined,
      { slot: "macro", purpose: "adapt_campaign" },
    );
    return JSON.parse(extractJsonObject(response));
  }

  async runMacro(
    ctx: MacroPromptContext,
    attribution?: UsageAttribution,
  ): Promise<{ output: MacroDirectorOutput; source: "llm" | "mock" }> {
    if (this.config.macro.provider === "mock") {
      return { output: this.mock.planMacro(ctx), source: "mock" };
    }
    const { system, user } = buildMacroMessages(ctx);
    const temp = this.config.macro.temperature ?? 0.2;
    for (let attempt = 0; attempt < 2; attempt++) {
      const t0 = Date.now();
      try {
        const raw = await this.request(this.config.macro, system, user, 900, temp, MACRO_JSON_SCHEMA, {
          slot: "macro",
          purpose: "macro",
          attribution,
        });
        const normalized = normalizeMacroOutput(JSON.parse(extractJsonObject(raw)));
        const parsed = MacroDirectorOutputSchema.parse(normalized);
        console.log(`[gse:llm] macro ok model=${this.config.macro.model} trigger=${ctx.trigger} ms=${Date.now() - t0}`);
        return { output: parsed, source: "llm" };
      } catch (err) {
        if (err instanceof LlmBudgetError) {
          console.warn(`[gse:llm] macro budget reached (${err.kind}) trigger=${ctx.trigger}`);
          break;
        }
        console.warn(
          `[gse:llm] macro attempt ${attempt + 1} failed (${this.config.macro.model})`,
        );
      }
    }
    console.warn(`[gse:llm] Falling back to MockDirector for macro trigger=${ctx.trigger}`);
    return { output: this.mock.planMacro(ctx), source: "mock" };
  }

  async runMicro(
    ctx: MicroPromptContext,
    attribution?: UsageAttribution,
  ): Promise<{ output: NpcResponderOutput; source: "llm" | "mock" }> {
    if (this.config.micro.provider === "mock") {
      return { output: this.mock.respondNpc(ctx), source: "mock" };
    }
    const { system, user } = buildMicroBaseMessages(ctx);
    const baseTemp = this.config.micro.temperature ?? 0.65;
    let baseOutput: NpcResponderOutput | null = null;
    let baseMs = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const t0 = Date.now();
      try {
        const raw = await this.request(this.config.micro, system, user, 420, baseTemp, MICRO_BASE_JSON_SCHEMA, {
          slot: "micro",
          purpose: "micro_base",
          attribution,
        });
        const normalized = normalizeMicroOutput(JSON.parse(extractJsonObject(raw)));
        baseOutput = NpcResponderOutputSchema.parse(normalized);
        baseMs = Date.now() - t0;
        break;
      } catch (err) {
        if (err instanceof LlmBudgetError) throw err;
        console.warn(
          `[gse:llm] micro base attempt ${attempt + 1} failed (${this.config.micro.model})`,
        );
      }
    }
    if (!baseOutput) {
      console.warn(`[gse:llm] Falling back to MockDirector for micro npc=${ctx.npcSpec.id}`);
      return { output: this.mock.respondNpc(ctx), source: "mock" };
    }

    if (!this.config.microRefine || baseOutput.proposedCommands.length > 0) {
      console.log(`[gse:llm] micro ok model=${this.config.micro.model} npc=${ctx.npcSpec.id} base=${baseMs}ms refine=off`);
      return { output: baseOutput, source: "llm" };
    }

    const r0 = Date.now();
    try {
      const refineMsgs = buildMicroRefineMessages(ctx, baseOutput);
      const needsChoices = !baseOutput.endConversation && baseOutput.choices.length > 0;
      const rawRefine = await this.request(
        this.config.micro,
        refineMsgs.system,
        refineMsgs.user,
        220,
        this.config.microRefineTemperature ?? 0.78,
        needsChoices ? MICRO_REFINE_JSON_SCHEMA : MICRO_REFINE_TEXT_JSON_SCHEMA,
        { slot: "micro", purpose: "micro_refine", attribution },
      );
      const merged = mergeMicroRefine(baseOutput, JSON.parse(extractJsonObject(rawRefine)));
      console.log(
        `[gse:llm] micro ok model=${this.config.micro.model} npc=${ctx.npcSpec.id} base=${baseMs}ms refine=${Date.now() - r0}ms`,
      );
      return { output: merged, source: "llm" };
    } catch (err) {
      console.warn(
        `[gse:llm] micro refine skipped (${this.config.micro.model}, npc=${ctx.npcSpec.id})`,
      );
      console.log(`[gse:llm] micro ok model=${this.config.micro.model} npc=${ctx.npcSpec.id} base=${baseMs}ms refine=fallback`);
      return { output: baseOutput, source: "llm" };
    }
  }

  /**
   * Bounded, fail-closed director review of proposed actions/state deltas.
   *
   * Contract: one provider call max. The brief is validated and sanitized
   * locally first; any violation rejects every item with no provider call.
   * Live calls pass through per-player and per-world minute quotas and the
   * global daily call/token budgets via request(). The mock provider uses a
   * deterministic policy evaluator and consumes neither provider budget nor
   * review quotas so local/CI play stays usable.
   */
  async reviewActions(
    brief: DirectorReviewBrief,
    attribution?: UsageAttribution,
  ): Promise<DirectorReviewDecision> {
    const validation = validateDirectorReviewBrief(brief);
    if (!validation.ok) {
      const indices =
        validation.indices.length > 0
          ? validation.indices
          : rawReviewItemIndices((brief as { items?: unknown } | null)?.items);
      console.warn(`[gse:llm] review rejected locally code=${validation.code}`);
      return rejectAllReviewItems(indices, validation.reason);
    }
    const clean = validation.brief;
    if (clean.items.length === 0) return { approvedIndices: [], rejected: [] };

    if (this.config.macro.provider === "mock") {
      // Deterministic policy evaluator: no provider call, no quota/budget use.
      const decision = evaluateDirectorReviewMock(clean);
      console.log(
        `[gse:llm] review mock items=${clean.items.length} approved=${decision.approvedIndices.length} rejected=${decision.rejected.length}`,
      );
      return decision;
    }

    const quota = this.reserveReviewQuota(attribution?.playerId);
    if (!quota.ok) {
      console.warn(`[gse:llm] review quota exceeded scope=${quota.scope}`);
      return rejectAllReviewItems(
        clean.items.map((item) => item.index),
        quota.reason,
      );
    }

    const { system, user } = buildActionReviewMessages(clean);
    try {
      const raw = await this.request(
        this.config.macro,
        system,
        user,
        400,
        this.config.macro.temperature ?? 0.2,
        undefined,
        { slot: "macro", purpose: "action_review", attribution },
      );
      const { decisions } = ACTION_REVIEW_SCHEMA.parse(JSON.parse(extractJsonObject(raw)));
      if (decisions.length !== clean.items.length || decisions.some((d, i) => d.index !== i)) {
        throw new Error("Director must return one ordered decision per proposal");
      }
      const approvedIndices: number[] = [];
      const rejected: Array<{ index: number; reason: string }> = [];
      decisions.forEach((decision, index) => {
        if (decision.approved) {
          approvedIndices.push(index);
          return;
        }
        const reason =
          sanitizePromptText(decision.reason, DIRECTOR_REVIEW_LIMITS.maxReasonLength) ||
          "The proposed action was rejected.";
        rejected.push({ index, reason });
      });
      console.log(
        `[gse:llm] review live model=${this.config.macro.model} items=${clean.items.length} approved=${approvedIndices.length} rejected=${rejected.length}`,
      );
      return { approvedIndices, rejected };
    } catch (err) {
      if (err instanceof LlmBudgetError) {
        console.warn(`[gse:llm] review budget reached (${err.kind})`);
      }
      console.warn(`[gse:llm] review failed (${this.config.macro.model})`);
      return rejectAllReviewItems(
        clean.items.map((item) => item.index),
        REVIEW_FAILURE_REASON,
      );
    }
  }

  /**
   * @deprecated Use `reviewActions(brief, attribution)`. Thin compatibility
   * shim for the previous engine call site: known capabilities that are not
   * micro-emitted state actions needing director approval keep their legacy
   * pass-through (the engine guard still enforces them), while micro state
   * proposals are normalized into a bounded brief and reviewed by
   * `reviewActions`. Unknown capabilities fail closed in `reviewActions`.
   */
  async reviewNpcActions(
    ctx: MicroPromptContext,
    commands: ProposedCommand[],
    attribution?: UsageAttribution,
  ): Promise<{
    approved: ProposedCommand[];
    rejected: Array<{ kind: "command"; item: ProposedCommand; reason: string }>;
  }> {
    if (commands.length === 0) return { approved: [], rejected: [] };
    const autoApproved = new Set<number>();
    const pending: Array<{ commandIndex: number; command: ProposedCommand; item: DirectorReviewItem }> = [];
    for (let i = 0; i < commands.length; i++) {
      const command = commands[i]!;
      const policy = getCapabilityPolicy(command.capability);
      if (
        policy &&
        !(emitterAllowed(policy, "micro") && approvalForEmitter(policy, "micro") === "director")
      ) {
        autoApproved.add(i);
        continue;
      }
      const params: Record<string, string | number | boolean> = {};
      for (const [rawKey, rawValue] of Object.entries(command.params ?? {})) {
        const key = sanitizePromptText(rawKey, DIRECTOR_REVIEW_LIMITS.maxStringLength);
        if (!key) continue;
        if (typeof rawValue === "string") {
          params[key] = sanitizePromptText(rawValue, DIRECTOR_REVIEW_LIMITS.maxStringLength);
        } else if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
          params[key] = rawValue;
        } else if (typeof rawValue === "boolean") {
          params[key] = rawValue;
        }
      }
      pending.push({
        commandIndex: i,
        command,
        item: {
          index: pending.length,
          kind: "command",
          capability: sanitizePromptText(
            command.capability,
            DIRECTOR_REVIEW_LIMITS.maxStringLength,
          ),
          params,
        },
      });
    }
    if (pending.length === 0) return { approved: commands, rejected: [] };

    const knownTopics = new Set<DirectorTopic>([
      "heal",
      "battle",
      "challenge",
      "help",
      "goodbye",
      "ask_clue",
      "clue",
      "hello",
      "talk",
    ]);
    const topicCandidate = (ctx.choiceId ?? "").trim() as DirectorTopic;
    const topic: DirectorTopic = knownTopics.has(topicCandidate) ? topicCandidate : "talk";
    const brief: DirectorReviewBrief = {
      npc: { id: ctx.npcSpec.id, name: ctx.npcSpec.name, role: ctx.npcSpec.role },
      inputKind: ctx.inputKind,
      topic,
      activeNodeIds: ctx.activeNodes.map((node) => node.id),
      canon: {
        facts: ctx.pack.bounds.canon.facts.map((fact) => fact.statement),
        forbiddenTopics: [...ctx.pack.bounds.canon.forbiddenTopics],
        toneRules: [...ctx.pack.bounds.canon.toneRules],
      },
      items: pending.map((entry) => entry.item),
    };
    const decision = await this.reviewActions(brief, attribution);
    const pendingByCommand = new Map(pending.map((entry) => [entry.commandIndex, entry.item.index]));
    const approvedPending = new Set(decision.approvedIndices);
    const rejectedPending = new Map(decision.rejected.map((entry) => [entry.index, entry.reason]));
    const approved: ProposedCommand[] = [];
    const rejected: Array<{ kind: "command"; item: ProposedCommand; reason: string }> = [];
    for (let i = 0; i < commands.length; i++) {
      const command = commands[i]!;
      if (autoApproved.has(i)) {
        approved.push(command);
        continue;
      }
      const pendingIndex = pendingByCommand.get(i);
      if (pendingIndex !== undefined && approvedPending.has(pendingIndex)) {
        approved.push(command);
        continue;
      }
      const reason =
        (pendingIndex !== undefined ? rejectedPending.get(pendingIndex) : undefined) ??
        REVIEW_FAILURE_REASON;
      rejected.push({
        kind: "command",
        item: command,
        reason: sanitizePromptText(reason, DIRECTOR_REVIEW_LIMITS.maxReasonLength) || REVIEW_FAILURE_REASON,
      });
    }
    return { approved, rejected };
  }

  async respondToActionFeedback(
    ctx: MicroPromptContext,
    draft: NpcResponderOutput,
    rejected: Array<{ item: unknown; reason: string }>,
    approved: ProposedCommand[],
    attribution?: UsageAttribution,
  ): Promise<NpcResponderOutput> {
    const fallback: NpcResponderOutput = {
      ...draft,
      spokenText: "I can't do all of that right now.",
      choices: [{ id: "goodbye", label: "See you later" }],
      memoryNote: `Spoke with ${ctx.player.name}; some proposed actions could not be completed.`,
      relationshipDelta: 0,
      endConversation: false,
    };
    if (this.config.micro.provider === "mock") return fallback;
    // A rejected or hydrated argument can contain a real player ID.
    const { system, user } = buildActionFeedbackMessages(ctx, draft,
      rejected.map(() => ({ item: "action", reason: "Not permitted" })),
      approved.map(c => ({ capability: c.capability, params: {} })));
    try {
      const raw = await this.request(
        this.config.micro,
        system,
        user,
        220,
        this.config.micro.temperature ?? 0.55,
        MICRO_REFINE_JSON_SCHEMA,
        { slot: "micro", purpose: "action_feedback", attribution },
      );
      const refined = MicroRefineOutputSchema.parse(normalizeMicroRefineOutput(JSON.parse(extractJsonObject(raw))));
      return { ...fallback, spokenText: refined.spokenText, choices: refined.choices?.length ? refined.choices : fallback.choices };
    } catch (err) {
      console.warn(`[gse:llm] action feedback failed (${this.config.micro.model})`);
      return fallback;
    }
  }

}
