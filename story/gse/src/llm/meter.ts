import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import { GseDatabase } from "../memory/database.js";
import type { LlmConfig, ModelSlotConfig } from "./config.js";

type Usage = { input: number; output: number };
const number = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

export function readUsage(raw: unknown): Usage | undefined {
  const body = object(raw);
  const u = object(body.usage ?? body.usageMetadata);
  const input = u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount;
  const output = u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount;
  if (!number(input) || !number(output)) return;
  const cache = [u.cache_creation_input_tokens, u.cache_read_input_tokens]
    .filter(number)
    .reduce((a, b) => a + b, 0);
  const total = u.total_tokens ?? u.totalTokenCount;
  return { input: input + cache, output: Math.max(output, number(total) ? total - input - cache : 0) };
}

export function usageReport(
  db: DatabaseSync,
  config: LlmConfig,
  day = new Date().toISOString().slice(0, 10),
) {
  // A read-only report must not migrate older worlds or imply their usage was zero.
  const metered = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='token_usage_v1'")
    .get();
  const rows = metered
    ? db
        .prepare(
          `SELECT scope,slot,provider,model,status,count(*) attempts,
    sum(input) input, sum(output) output, sum(charged) charged, sum(elapsed_ms) elapsedMs
    FROM token_usage_v1 WHERE day=? GROUP BY scope,slot,provider,model,status
    ORDER BY scope,slot,provider,model,status`,
        )
        .all(day)
    : [];
  const charged = rows.reduce((sum, r) => sum + Number(r.charged), 0);
  const calls = db
    .prepare("SELECT count FROM budget_counters WHERE bucket=? AND key='calls'")
    .get("director:" + day);
  const byCase = new Map<string, number>();
  let reportedInput = 0,
    reportedOutput = 0,
    blocked = 0;
  for (const row of rows) {
    const id = String(row.scope);
    byCase.set(id, (byCase.get(id) ?? 0) + Number(row.charged));
    reportedInput += Number(row.input ?? 0);
    reportedOutput += Number(row.output ?? 0);
    if (String(row.status).startsWith("blocked_")) blocked += Number(row.attempts);
  }
  const cases = Array.from(byCase, ([scope, amount]) => ({
    scope,
    charged: amount,
    remaining: config.caseTokens === undefined ? null : Math.max(0, config.caseTokens - amount),
  }));
  return {
    day,
    metered,
    charged,
    reportedInput,
    reportedOutput,
    unconfirmed: charged - reportedInput - reportedOutput,
    blocked,
    cases,
    calls: Number(calls?.count ?? 0),
    callsLimit: config.dailyLimit,
    dailyLimit: config.dailyTokens ?? null,
    caseDailyLimit: config.caseTokens ?? null,
    remaining:
      !metered || config.dailyTokens === undefined ? null : Math.max(0, config.dailyTokens - charged),
    rows,
  };
}

export class Meter {
  private readonly current = new AsyncLocalStorage<string>();
  constructor(
    private readonly config: LlmConfig,
    private store?: GseDatabase,
  ) {}
  inCase<T>(id: string | undefined, fn: () => T): T {
    return this.current.run(id ?? "ambient", fn);
  }

  // Reserve before every HTTP attempt, including format retries. A crashed
  // process leaves its reservation charged until the UTC day rolls over.
  async send(slot: ModelSlotConfig, maxOutput: number, url: string, init: RequestInit) {
    const db = (this.store ??= new GseDatabase(":memory:"));
    const started = Date.now(),
      day = new Date(started).toISOString().slice(0, 10);
    const scope = this.current.getStore() ?? "ambient";
    const bucket = "director:" + day;
    const reserve = Buffer.byteLength(String(init.body), "utf8") + maxOutput;
    const id = db.transaction(() => {
      const totals = db.db
        .prepare(
          `SELECT coalesce(sum(charged),0) world,
        coalesce(sum(CASE WHEN scope=? THEN charged ELSE 0 END),0) local
        FROM token_usage_v1 WHERE day=?`,
        )
        .get(scope, day)!;
      const blocked =
        db.getBudget(bucket, "calls") >= this.config.dailyLimit
          ? "calls"
          : Number(totals.world) + reserve > (this.config.dailyTokens ?? Infinity)
            ? "world"
            : Number(totals.local) + reserve > (this.config.caseTokens ?? Infinity)
              ? "case"
              : null;
      const row = db.db
        .prepare(
          `INSERT INTO token_usage_v1
        (day,scope,slot,provider,model,status,charged,started) VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          day,
          scope,
          slot === this.config.macro ? "macro" : "micro",
          slot.provider,
          slot.model,
          blocked ? "blocked_" + blocked : "pending",
          blocked ? 0 : reserve,
          started,
        );
      if (blocked) return null;
      db.incrementBudget(bucket, "calls");
      return row.lastInsertRowid;
    });
    if (id === null) throw Error("Director budget reached");
    let usage: Usage | undefined;
    let status = "failed";
    try {
      const response = await fetch(url, init);
      if (response.ok) {
        const json: unknown = await response.json();
        usage = readUsage(json);
        status = usage ? "reported" : "estimated";
        return { ok: true, status: response.status, json: async () => json };
      }
      return { ok: false, status: response.status, json: async () => undefined };
    } finally {
      db.db
        .prepare(`UPDATE token_usage_v1 SET status=?,input=?,output=?,charged=?,elapsed_ms=? WHERE id=?`)
        .run(
          status,
          usage?.input ?? null,
          usage?.output ?? null,
          usage ? usage.input + usage.output : reserve,
          Date.now() - started,
          id,
        );
    }
  }
}
