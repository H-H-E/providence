import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hello } from "./demo.js";
import { StoryEngine } from "./engine/story-engine.js";
import { loadStoryPack } from "./schema/story-pack.js";
import { GseDatabase } from "./memory/database.js";
import { loadLlmConfig } from "./llm/config.js";
import { LlmClient } from "./llm/provider.js";
import { readUsage, usageReport } from "./llm/meter.js";

afterEach(() => vi.unstubAllGlobals());
const reply = (measured = true) =>
  Response.json({
    choices: [{ message: { content: '{"ok":true}' } }],
    ...(measured ? { usage: { prompt_tokens: 17, completion_tokens: 8, total_tokens: 25 } } : {}),
  });
const config = (world = "10000", perCase = "5000") =>
  loadLlmConfig({
    GSE_MACRO_PROVIDER: "openai",
    GSE_MACRO_BASE_URL: "http://127.0.0.1:1",
    GSE_DAILY_TOKENS: world,
    GSE_CASE_DAILY_TOKENS: perCase,
  });

it("normalizes reported tokens including cache and thinking", () => {
  expect(
    readUsage({
      usage: {
        input_tokens: 1,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 2,
        output_tokens: 5,
      },
    }),
  ).toEqual({ input: 33, output: 5 });
  expect(
    readUsage({ usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 2, totalTokenCount: 30 } }),
  ).toEqual({ input: 11, output: 19 });
  expect(readUsage({ usage: { prompt_tokens: -1, completion_tokens: 5 } })).toBeUndefined();
  expect(() => config("NaN")).toThrow();
});

it("reserves before concurrent calls, refunds to usage, and keeps cases separate across restarts", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "meter-"));
  const path = join(tmp, "usage.sqlite");
  let db = new GseDatabase(path);
  const cfg = config("7000", "3500");
  const send = vi.fn(async () => reply());
  vi.stubGlobal("fetch", send);
  try {
    const llm = new LlmClient(cfg, db);
    const ask = (id: string) =>
      llm.meter.inCase(id, () => llm.adaptCampaign("private system", "private clue"));
    const results = await Promise.allSettled([ask("first"), ask("first"), ask("second")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(usageReport(db.db, cfg).charged).toBe(50);
    await ask("first");
    db.close();
    db = new GseDatabase(path);
    expect(usageReport(db.db, cfg)).toMatchObject({
      calls: 3,
      charged: 75,
      remaining: 6925,
      blocked: 1,
      reportedInput: 51,
      reportedOutput: 24,
      unconfirmed: 0,
      cases: [
        { scope: "first", remaining: 3450 },
        { scope: "second", remaining: 3475 },
      ],
    });
    expect(JSON.stringify(usageReport(db.db, cfg))).not.toContain("private");
    await expect(new LlmClient(config("75"), db).adaptCampaign("a", "b")).rejects.toThrow(/budget/);
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

it("keeps missing usage and transport failures separate from measured spend", async () => {
  const db = new GseDatabase(":memory:");
  const cfg = config("10000", "10000");
  const llm = new LlmClient(cfg, db);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(reply(false)).mockRejectedValueOnce(Error("timeout")));
  try {
    await llm.adaptCampaign("a", "b");
    await expect(llm.adaptCampaign("a", "b")).rejects.toThrow(/timeout/);
    const report = usageReport(db.db, cfg);
    expect(report.rows.map((r) => r.status)).toEqual(["estimated", "failed"]);
    expect(report.rows.every((r) => r.input === null && r.output === null)).toBe(true);
    expect(report.charged).toBeGreaterThan(5200);
    expect(report.unconfirmed).toBe(report.charged);
    expect(usageReport(db.db, cfg, "2000-01-01").charged).toBe(0);
  } finally {
    db.close();
  }
});

it("honors a zero budget before any network access", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  const db = new GseDatabase(":memory:");
  try {
    await expect(new LlmClient(config("0"), db).adaptCampaign("a", "b")).rejects.toThrow(/budget/);
    expect(send).not.toHaveBeenCalled();
    expect(usageReport(db.db, config("0")).rows[0]).toMatchObject({ status: "blocked_world", charged: 0 });
  } finally {
    db.close();
  }
});

it("recognizes an unmetered database without migrating it", () => {
  const db = new GseDatabase(":memory:");
  try {
    db.db.exec("DROP TABLE token_usage_v1");
    expect(usageReport(db.db, config())).toMatchObject({ metered: false, remaining: null });
    expect(db.db.prepare("SELECT 1 FROM sqlite_master WHERE name='token_usage_v1'").get()).toBeUndefined();
  } finally {
    db.close();
  }
});

it("meters the NPC format retry and blocks a director request in the same case", async () => {
  const db = new GseDatabase(":memory:");
  const cfg = loadLlmConfig({
    GSE_DAILY_CALLS: "2",
    GSE_MICRO_PROVIDER: "openai",
    GSE_MACRO_PROVIDER: "openai",
    GSE_MICRO_BASE_URL: "http://127.0.0.1:1",
    GSE_MACRO_BASE_URL: "http://127.0.0.1:1",
  });
  const llm = new LlmClient(cfg, db);
  const engine = new StoryEngine(loadStoryPack("../packs/live/create.yaml"), db, llm, "test");
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                spokenText: "The flour wagon is still here.",
                tone: "calm",
                choices: [],
                stateDeltas: [],
                proposedCommands: [],
                memoryNote: "Discussed the freight.",
                relationshipDelta: 0,
                endConversation: false,
              }),
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 30 },
      }),
    );
  vi.stubGlobal("fetch", send);
  try {
    await engine.handleMessage(hello(["create"]));
    const act = (choiceId: string) =>
      engine.handleMessage({
        type: "event",
        eventId: choiceId,
        timestamp: Date.now(),
        playerId: "user-0",
        nearbyPlayerIds: [],
        eventType: "dialogue.choice",
        actorId: "guide",
        payload: { choiceId },
      });
    await act("lead:survey");
    const caseId = db.findOpenCaseForPlayer("test", "user-0")!.caseId;
    await act("ask_clue");
    await engine.runMacroNow("manual", undefined, caseId);
    expect(send).toHaveBeenCalledTimes(2);
    const report = usageReport(db.db, cfg);
    expect(report.cases.map((c) => c.scope)).toEqual([caseId]);
    expect(report.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slot: "micro", status: "failed" }),
        expect.objectContaining({ slot: "micro", status: "reported", charged: 150 }),
        expect.objectContaining({ slot: "macro", status: "blocked_calls", charged: 0 }),
      ]),
    );
    expect(report.unconfirmed).toBeGreaterThan(0);
    expect(db.getCase(caseId)?.closedAt).toBeNull();
  } finally {
    db.close();
  }
});
