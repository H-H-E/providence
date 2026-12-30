/**
 * Frozen contract between the untrusted responder and the director review call.
 * Everything in a DirectorReviewBrief is locally validated and bounded before
 * it can be serialized into a provider prompt.
 */

export type DirectorReviewValue = string | number | boolean;

export type DirectorReviewItem =
  | {
      index: number;
      kind: "command";
      capability: string;
      params: Record<string, DirectorReviewValue>;
    }
  | {
      index: number;
      kind: "delta";
      scope: "world" | "player";
      key: string;
      op: "set" | "increment" | "append_unique";
      value: DirectorReviewValue;
    };

export type DirectorTopic =
  | "heal"
  | "battle"
  | "challenge"
  | "trade"
  | "help"
  | "goodbye"
  | "ask_clue"
  | "clue"
  | "hello"
  | "talk";

export interface DirectorReviewBrief {
  npc: { id: string; name: string; role: string };
  inputKind: "interact" | "choice" | "free_text" | "engage";
  topic: DirectorTopic;
  activeNodeIds: string[];
  canon: { facts: string[]; forbiddenTopics: string[]; toneRules: string[] };
  items: DirectorReviewItem[];
}

export interface DirectorReviewDecision {
  approvedIndices: number[];
  rejected: Array<{ index: number; reason: string }>;
}

export const DIRECTOR_REVIEW_LIMITS = {
  maxItems: 4,
  maxItemBytes: 512,
  maxTotalChars: 4096,
  maxStringLength: 120,
  maxParamKeys: 16,
  maxDepth: 2,
  maxReasonLength: 240,
} as const;

export const DIRECTOR_REVIEW_QUOTAS = {
  perPlayerPerMinute: 6,
  worldPerMinute: 24,
} as const;

export const MACRO_TRIGGER_QUOTAS = {
  sameTriggerCooldownMs: 15_000,
  worldPerMinute: 24,
} as const;

export const INBOUND_DIALOGUE_LIMITS = {
  perPlayerPerMinute: 20,
  maxFreeTextLength: 240,
} as const;
