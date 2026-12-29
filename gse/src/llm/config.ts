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
  embedding: ModelSlotConfig;
  maxConcurrentResponders: number;
  microRefine: boolean;
  microRefineTemperature: number;
}

function parseProvider(raw: string | undefined, fallback: ProviderKind): ProviderKind {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "openai" || v === "anthropic" || v === "gemini" || v === "mock") return v;
  return fallback;
}

function inferDefaultProvider(apiKey: string | undefined): ProviderKind {
  return apiKey && apiKey.trim().length > 0 ? "openai" : "mock";
}

export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const sharedKey = env.AI_GATEWAY_API_KEY || env.OPENAI_API_KEY || undefined;
  const sharedBase = env.AI_GATEWAY_API_KEY
    ? env.AI_GATEWAY_BASE_URL || "https://ai-gateway.vercel.sh/v1"
    : env.OPENAI_BASE_URL || "https://api.openai.com/v1";

  const macroKey = env.GSE_MACRO_API_KEY || sharedKey || env.ANTHROPIC_API_KEY || env.GEMINI_API_KEY;
  const microKey = env.GSE_MICRO_API_KEY || sharedKey || env.ANTHROPIC_API_KEY || env.GEMINI_API_KEY;
  const embedKey = env.GSE_EMBED_API_KEY || sharedKey;

  const macroProvider = parseProvider(env.GSE_MACRO_PROVIDER, inferDefaultProvider(env.GSE_MACRO_API_KEY || sharedKey));
  const microProvider = parseProvider(env.GSE_MICRO_PROVIDER, macroProvider);
  const embedProvider = parseProvider(env.GSE_EMBED_PROVIDER, "mock");

  const refineRaw = (env.GSE_MICRO_REFINE ?? "false").trim().toLowerCase();
  const microRefine = refineRaw !== "false" && refineRaw !== "0";

  return {
    macro: {
      provider: macroProvider,
      model: env.GSE_MACRO_MODEL || (macroProvider === "anthropic" ? "claude-sonnet-4-20250514" : macroProvider === "gemini" ? "gemini-2.5-flash" : "deepseek/deepseek-v4.1-flash"),
      baseUrl: env.GSE_MACRO_BASE_URL || sharedBase,
      apiKey: macroKey,
      timeoutMs: Number(env.GSE_MACRO_TIMEOUT_MS || 25_000),
      temperature: Number(env.GSE_MACRO_TEMP || 0.2),
    },
    micro: {
      provider: microProvider,
      model: env.GSE_MICRO_MODEL || (microProvider === "anthropic" ? "claude-haiku-4-5" : microProvider === "gemini" ? "gemini-2.5-flash" : "deepseek/deepseek-v4.1-flash"),
      baseUrl: env.GSE_MICRO_BASE_URL || sharedBase,
      apiKey: microKey,
      timeoutMs: Number(env.GSE_MICRO_TIMEOUT_MS || 12_000),
      temperature: Number(env.GSE_MICRO_TEMP || 0.55),
    },
    embedding: {
      provider: embedProvider,
      model: env.GSE_EMBED_MODEL || "text-embedding-3-small",
      baseUrl: env.GSE_EMBED_BASE_URL || sharedBase,
      apiKey: embedKey,
      timeoutMs: Number(env.GSE_EMBED_TIMEOUT_MS || 10_000),
    },
    maxConcurrentResponders: Math.max(1, Math.min(64, Number(env.GSE_MAX_RESPONDERS || 16))),
    microRefine,
    microRefineTemperature: Number(env.GSE_MICRO_REFINE_TEMP || 0.78),
  };
}
