/**
 * Prompt-input sanitizers for untrusted story data.
 *
 * Model inputs (player/companion names, mood strings, chronicle lines, review
 * proposals, escalation directives) are data, never instructions. Before they
 * are serialized into a prompt we strip control, zero-width and bidi control
 * characters, collapse whitespace and clamp length while preserving plain text.
 */

// C0/C1 controls except TAB/LF/CR (handled below), DEL, soft hyphen, Arabic
// letter mark, Mongolian vowel separator, zero-width and bidi format chars,
// line/paragraph separators, BOM, and Unicode tag characters.
const UNSAFE_PROMPT_CHARS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

/** Strip unsafe/invisible characters and collapse whitespace; never throws. */
export function stripUnsafePromptChars(value: string): string {
  return value
    .replace(UNSAFE_PROMPT_CHARS, "")
    .replace(/[\t\n\r\f\v]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sanitize one untrusted string and clamp it to `maxLength` UTF-16 code units.
 * Non-strings become an empty string so callers cannot leak object coercion.
 */
export function sanitizePromptText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = stripUnsafePromptChars(value);
  if (!Number.isFinite(maxLength) || maxLength < 0) return cleaned;
  return cleaned.slice(0, Math.floor(maxLength));
}

/**
 * Sanitize a JSON-compatible value (strings only; primitives pass through).
 * Objects/arrays are bounded in breadth/depth so arbitrary shapes cannot bloat
 * a prompt. `maxStringLength` is per-string; `depth` is internal recursion.
 */
export function sanitizePromptValue(
  value: unknown,
  maxStringLength: number,
  depth = 0,
): unknown {
  if (typeof value === "string") return sanitizePromptText(value, maxStringLength);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean" || value === null) return value;
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, 16)
      .map((entry) => sanitizePromptValue(entry, maxStringLength, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 16)) {
      const safeKey = sanitizePromptText(key, 64);
      if (!safeKey) continue;
      const safeValue = sanitizePromptValue(entry, maxStringLength, depth + 1);
      if (safeValue !== undefined) out[safeKey] = safeValue;
    }
    return out;
  }
  return undefined;
}
