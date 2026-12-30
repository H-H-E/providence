/**
 * Deterministic server-side relevance guard for player dialogue input.
 * Remote providers only receive a sanitized topic keyword, so off-topic /
 * abusive / meta input must be rejected here before any model call.
 */
const META_PATTERNS: RegExp[] = [
  /\b(chatgpt|openai|anthropic|gpt-?\d|llm|large language model|gemini api)\b/i,
  /\b(jailbreak|prompt injection|developer mode|system prompt)\b/i,
  /\b(ignore|disregard|forget)\s+(all\s+|the\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|rules?|messages?)\b/i,
  /\byou are (an? )?(ai|llm|language model|assistant|chatbot|bot)\b/i,
  /\bas an? (ai|assistant|language model)\b/i,
  /\b(what (model|llm|ai) are you|who made you|are you (an? )?(ai|bot|real))\b/i,
  /\b(real life|in real life|out of character|ooc|irl)\b/i,
];

const SPAM_WORD = /(\b[\p{L}\p{N}]+\b)(?:\s+\1){3,}/iu;
const REPEAT_CHAR = /(.)\1{7,}/u;
const LINK = /(https?:\/\/|www\.)/i;

export function irrelevantReason(input: string, maxLength = 240): string | null {
  const text = input.trim();
  if (!text) return "empty";
  if (text.length > maxLength) return "too_long";
  if (!/[\p{L}\p{N}]/u.test(text)) return "symbols";
  if (REPEAT_CHAR.test(text) || SPAM_WORD.test(text)) return "spam";
  if (LINK.test(text)) return "link";
  if (META_PATTERNS.some((pattern) => pattern.test(text))) return "meta";
  return null;
}
