export type ProviderKind = "mock" | "openai" | "anthropic" | "gemini";

export interface ModelSlotConfig {
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs: number;
  temperature?: number;
}

export interface LlmConfig {
  macro: ModelSlotConfig;
  micro: ModelSlotConfig;
  dailyLimit: number;
  dailyTokens?: number;
  caseTokens?: number;
  maxConcurrentResponders: number;
  microRefine: boolean;
  microRefineTemperature: number;
}

function parseProvider(raw: string | undefined, fallback: ProviderKind): ProviderKind {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "openai" || v === "anthropic" || v === "gemini" || v === "mock") return v;
  return fallback;
}

export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  function limit(key: string) {
    if (env[key] === undefined) return undefined;
    const n = Number(env[key]);
    if (!Number.isSafeInteger(n) || n < 0) throw Error("Invalid " + key);
    return n;
  }
  const macroProvider = parseProvider(env.GSE_MACRO_PROVIDER, "mock");
  const microProvider = parseProvider(env.GSE_MICRO_PROVIDER, "mock");
  const refineRaw = (env.GSE_MICRO_REFINE ?? "false").trim().toLowerCase();
  const microRefine = refineRaw !== "false" && refineRaw !== "0";

  return {
    macro: {
      provider: macroProvider,
      model: env.GSE_MACRO_MODEL || (macroProvider === "anthropic" ? "claude-sonnet-4-20250514" : macroProvider === "gemini" ? "gemini-2.5-flash" : "gpt-4.1-mini"),
      baseUrl: env.GSE_MACRO_BASE_URL || undefined,
      apiKey: env.GSE_MACRO_API_KEY,
      timeoutMs: Number(env.GSE_MACRO_TIMEOUT_MS || 25_000),
      temperature: Number(env.GSE_MACRO_TEMP || 0.2),
    },
    micro: {
      provider: microProvider,
      model: env.GSE_MICRO_MODEL || (microProvider === "anthropic" ? "claude-haiku-4-5" : microProvider === "gemini" ? "gemini-2.5-flash" : "gpt-4.1-mini"),
      baseUrl: env.GSE_MICRO_BASE_URL || undefined,
      apiKey: env.GSE_MICRO_API_KEY,
      timeoutMs: Number(env.GSE_MICRO_TIMEOUT_MS || 12_000),
      temperature: Number(env.GSE_MICRO_TEMP || 0.55),
    },
    dailyTokens: limit("GSE_DAILY_TOKENS"),
    caseTokens: limit("GSE_CASE_DAILY_TOKENS"),
    dailyLimit: Math.min(10000, Math.max(0, Math.floor(Number(env.GSE_DAILY_CALLS ?? 100) || 0))),
    maxConcurrentResponders: Math.max(1, Math.min(64, Number(env.GSE_MAX_RESPONDERS || 16))),
    microRefine,
    microRefineTemperature: Number(env.GSE_MICRO_REFINE_TEMP || 0.78),
  };
}
