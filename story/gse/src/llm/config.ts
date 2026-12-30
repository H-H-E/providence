export type ProviderKind = "mock" | "openai" | "anthropic" | "gemini";

export interface ModelSlotConfig {
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  /** Optional routing session id, sent as x-opencode-session for OpenCode Zen endpoints. */
  sessionId?: string;
  timeoutMs: number;
  temperature?: number;
}

function parseSessionId(raw: string | undefined, baseUrl: string | undefined): string | undefined {
  const explicit = (raw ?? "").trim();
  if (explicit) return explicit;
  if (!baseUrl) return undefined;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "opencode.ai" || host.endsWith(".opencode.ai")) {
      return `providence-gse-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    }
  } catch {
    // Non-URL baseUrl: no automatic session id.
  }
  return undefined;
}

export interface DialogueCacheConfig {
  enabled: boolean;   // GSE_DIALOGUE_CACHE; default true; "0" | "false" | "off" disables
  ttlHours: number;   // GSE_DIALOGUE_CACHE_TTL_HOURS; default 0 (never expire)
  maxBytes: number;   // GSE_DIALOGUE_CACHE_MAX_BYTES; default 3_758_096_384 (3.5 GiB)
}

export interface LlmConfig {
  macro: ModelSlotConfig;
  micro: ModelSlotConfig;
  dailyLimit: number;
  /** Daily token budget for interactor/micro-slot calls (GSE_DAILY_TOKENS). */
  dailyTokenLimit: number;
  maxConcurrentResponders: number;
  microRefine: boolean;
  microRefineTemperature: number;
  dialogueCache: DialogueCacheConfig;
}

function parseProvider(raw: string | undefined, fallback: ProviderKind): ProviderKind {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "openai" || v === "anthropic" || v === "gemini" || v === "mock") return v;
  return fallback;
}

export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const macroProvider = parseProvider(env.GSE_MACRO_PROVIDER, "mock");
  const microProvider = parseProvider(env.GSE_MICRO_PROVIDER, "mock");
  const macroBaseUrl = env.GSE_MACRO_BASE_URL || undefined;
  const microBaseUrl = env.GSE_MICRO_BASE_URL || undefined;
  const sharedSession = (env.GSE_SESSION_ID ?? "").trim();
  const macroSessionId = parseSessionId(env.GSE_MACRO_SESSION_ID || sharedSession || undefined, macroBaseUrl);
  const microSessionId = parseSessionId(env.GSE_MICRO_SESSION_ID || sharedSession || undefined, microBaseUrl);
  const refineRaw = (env.GSE_MICRO_REFINE ?? "false").trim().toLowerCase();
  const microRefine = refineRaw !== "false" && refineRaw !== "0";
  const cacheRaw = (env.GSE_DIALOGUE_CACHE ?? "true").trim().toLowerCase();
  const dialogueCacheEnabled = cacheRaw !== "0" && cacheRaw !== "false" && cacheRaw !== "off";
  const cacheTtlRaw = (env.GSE_DIALOGUE_CACHE_TTL_HOURS ?? "").trim();
  const cacheTtlParsed = cacheTtlRaw === "" ? 0 : Number(cacheTtlRaw);
  const dialogueCacheTtlHours = Number.isFinite(cacheTtlParsed) && cacheTtlParsed > 0 ? cacheTtlParsed : 0;
  const cacheMaxRaw = (env.GSE_DIALOGUE_CACHE_MAX_BYTES ?? "").trim();
  const cacheMaxParsed = cacheMaxRaw === "" ? 3_758_096_384 : Number(cacheMaxRaw);
  const dialogueCacheMaxBytes =
    Number.isFinite(cacheMaxParsed) && cacheMaxParsed >= 0 ? Math.floor(cacheMaxParsed) : 3_758_096_384;

  return {
    macro: {
      provider: macroProvider,
      model: env.GSE_MACRO_MODEL || (macroProvider === "anthropic" ? "claude-sonnet-4-20250514" : macroProvider === "gemini" ? "gemini-2.5-flash" : "gpt-4.1-mini"),
      baseUrl: macroBaseUrl,
      apiKey: env.GSE_MACRO_API_KEY,
      ...(macroSessionId ? { sessionId: macroSessionId } : {}),
      timeoutMs: Number(env.GSE_MACRO_TIMEOUT_MS || 25_000),
      temperature: Number(env.GSE_MACRO_TEMP || 0.2),
    },
    micro: {
      provider: microProvider,
      model: env.GSE_MICRO_MODEL || (microProvider === "anthropic" ? "claude-haiku-4-5" : microProvider === "gemini" ? "gemini-2.5-flash" : "gpt-4.1-mini"),
      baseUrl: microBaseUrl,
      apiKey: env.GSE_MICRO_API_KEY,
      ...(microSessionId ? { sessionId: microSessionId } : {}),
      timeoutMs: Number(env.GSE_MICRO_TIMEOUT_MS || 12_000),
      temperature: Number(env.GSE_MICRO_TEMP || 0.55),
    },
    dailyLimit: Math.min(10000, Math.max(0, Math.floor(Number(env.GSE_DAILY_CALLS ?? 100) || 0))),
    dailyTokenLimit:
      env.GSE_DAILY_TOKENS === undefined
        ? 150_000
        : Math.min(10_000_000, Math.max(0, Math.floor(Number(env.GSE_DAILY_TOKENS) || 0))),
    maxConcurrentResponders: Math.max(1, Math.min(64, Number(env.GSE_MAX_RESPONDERS || 16))),
    microRefine,
    microRefineTemperature: Number(env.GSE_MICRO_REFINE_TEMP || 0.78),
    dialogueCache: {
      enabled: dialogueCacheEnabled,
      ttlHours: dialogueCacheTtlHours,
      maxBytes: dialogueCacheMaxBytes,
    },
  };
}
