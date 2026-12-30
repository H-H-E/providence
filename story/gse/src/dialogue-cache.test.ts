import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { additivePackPath, hello, names } from "./demo.js";
import { loadStoryPack, type CastMember, type StoryPack } from "./schema/story-pack.js";
import type { CommandMessage } from "./schema/protocol.js";
import type { NpcResponderOutput } from "./schema/agent-io.js";
import {
  GseDatabase,
  type PlayerThreadRow,
} from "./memory/database.js";
import { StoryEngine } from "./engine/story-engine.js";
import { LlmClient } from "./llm/provider.js";
import { loadLlmConfig, type DialogueCacheConfig } from "./llm/config.js";
import { buildMicroBaseMessages, type MicroPromptContext } from "./llm/prompts.js";
import {
  DIALOGUE_CACHE_SCHEMA_VERSION,
  DIALOGUE_REGEN_PROVIDERS,
  DialogueCache,
  DialogueCachePayloadSchema,
  buildDialogueCachePlan,
  fromCachePayload,
  isCacheableResponderOutput,
  isFarewellInput,
  isGlobalDialogueIntent,
  neutralizeMicroContextForGlobal,
  normalizeDialogueInput,
  npcSchemaHash,
  stableStringify,
  toCachePayload,
  type DialogueCachePlan,
} from "./engine/dialogue-cache.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LIVE_ENV: NodeJS.ProcessEnv = {
  GSE_MICRO_PROVIDER: "openai",
  GSE_MICRO_API_KEY: "test",
  GSE_MICRO_MODEL: "test-model",
  GSE_MACRO_PROVIDER: "mock",
};

const DEFAULT_META = { worldId: "test", caseId: null, playerId: "p1" };

function npcOutput(overrides: Partial<NpcResponderOutput> = {}): NpcResponderOutput {
  return {
    spokenText: "Good day to you.",
    tone: "calm",
    choices: [{ id: "ask_clue", label: "Any leads?" }],
    stateDeltas: [],
    proposedCommands: [],
    memoryNote: "Greeted traveller.",
    relationshipDelta: 0,
    endConversation: false,
    ...overrides,
  };
}

function openAiBody(output: NpcResponderOutput): unknown {
  return {
    choices: [{ message: { content: JSON.stringify(output) } }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  };
}

type FetchCall = { url: string; body: string };

function stubFetchBodies(responder: (call: FetchCall) => unknown) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    const call = { url, body };
    calls.push(call);
    return new Response(JSON.stringify(responder(call)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

function stubLive(output: NpcResponderOutput) {
  return stubFetchBodies(() => openAiBody(output));
}

function promptOf(body: string): string {
  const parsed = JSON.parse(body) as { messages?: Array<{ content?: string }> };
  return (parsed.messages ?? []).map((message) => message.content ?? "").join("\n");
}

function engineSim(opts: {
  env?: NodeJS.ProcessEnv;
  pack?: StoryPack;
  db?: GseDatabase;
} = {}) {
  const pack = opts.pack ?? loadStoryPack(additivePackPath);
  const db = opts.db ?? new GseDatabase(":memory:");
  const llm = new LlmClient(loadLlmConfig(opts.env ?? {}), db);
  const engine = new StoryEngine(pack, db, llm, "test");
  const commands: CommandMessage[] = [];
  engine.addSink((cmd) => commands.push(cmd));
  const send = (
    i: number,
    eventType: string,
    payload: Record<string, unknown> = {},
    actorId?: string,
    nearbyPlayerIds: string[] = [],
  ) =>
    engine.handleEvent({
      type: "event",
      eventId: randomUUID(),
      timestamp: Date.now(),
      eventType,
      playerId: `user-${i}`,
      playerName: names[i] ?? `Player ${i}`,
      nearbyPlayerIds,
      actorId,
      payload,
    });
  return { engine, db, llm, commands, send, connect: () => engine.handleMessage(hello()) };
}

function lastCommand(
  g: { commands: CommandMessage[] },
  capability: string,
  playerId?: string,
): CommandMessage | undefined {
  return g.commands
    .filter((cmd) => cmd.capability === capability && (playerId === undefined || cmd.params.playerId === playerId))
    .at(-1);
}

function microContext(opts: {
  pack?: StoryPack;
  castId?: string;
  overrides?: Partial<MicroPromptContext>;
} = {}): MicroPromptContext {
  const pack = opts.pack ?? loadStoryPack(additivePackPath);
  const cast = opts.castId
    ? pack.cast.find((candidate) => candidate.id === opts.castId)
    : pack.cast[0];
  if (!cast) throw new Error(`Missing cast member ${opts.castId ?? "(first)"}`);
  const npcState = {
    npcId: cast.id,
    zoneId: cast.homeZoneId,
    movementMode: cast.movementMode as "anchored" | "patrol" | "wandering",
    agenda: cast.agenda,
    mood: "calm",
    beliefs: [...cast.initialKnowledge],
    relationships: {},
    updatedAt: 0,
  };
  const player: PlayerThreadRow = {
    playerId: "p1",
    name: "Traveller",
    zoneId: cast.homeZoneId,
    party: [],
    pokedexSeen: 0,
    pokedexCaught: 0,
    tags: [],
    clues: [],
    badges: [],
    advancements: [],
    craftHistory: [],
    stats: {},
    updatedAt: 0,
  };
  return {
    pack,
    npcSpec: cast,
    npcState,
    player,
    activeNodes: [pack.plot.nodes[0]!],
    inputKind: "interact",
    playerInput: "Hello",
    npcMemory: [],
    chronicle: [],
    worldFacts: [],
    capabilities: [],
    relationship: 0,
    partyStatus: "unknown",
    ...opts.overrides,
  };
}

function playerChoiceContext(
  overrides: Partial<MicroPromptContext> = {},
  pack?: StoryPack,
): MicroPromptContext {
  return microContext({
    ...(pack ? { pack } : {}),
    overrides: {
      inputKind: "choice",
      choiceId: "ask_clue",
      playerInput: "Any leads?",
      ...overrides,
    },
  });
}

function cachePlan(
  choiceId: string,
  meta: { worldId: string; caseId: string | null; playerId: string } = DEFAULT_META,
): DialogueCachePlan {
  return buildDialogueCachePlan(
    microContext({
      overrides: { inputKind: "choice", choiceId, playerInput: choiceId },
    }),
    meta,
  );
}

function cacheRow(plan: DialogueCachePlan, payloadJson: string) {
  return {
    cacheKey: plan.cacheKey,
    scope: plan.scope,
    worldId: DEFAULT_META.worldId,
    caseId: DEFAULT_META.caseId,
    playerId: plan.scope === "player" ? DEFAULT_META.playerId : null,
    npcId: plan.npcId,
    npcSchemaHash: plan.npcSchemaHash,
    signatureJson: plan.signatureJson,
    payloadJson,
    payloadBytes: Buffer.byteLength(payloadJson, "utf8"),
  };
}

describe("dialogue cache module contracts", () => {
  it("parses cache configuration and defaults", () => {
    expect(DIALOGUE_CACHE_SCHEMA_VERSION).toBe("dialogue-cache-v1");
    expect(loadLlmConfig({}).dialogueCache).toEqual({
      enabled: true,
      ttlHours: 0,
      maxBytes: 3_758_096_384,
    });
    for (const raw of ["0", "false", "FALSE", "off", " Off "]) {
      expect(loadLlmConfig({ GSE_DIALOGUE_CACHE: raw }).dialogueCache.enabled).toBe(false);
    }
    expect(loadLlmConfig({ GSE_DIALOGUE_CACHE: "1" }).dialogueCache.enabled).toBe(true);
    expect(loadLlmConfig({ GSE_DIALOGUE_CACHE_TTL_HOURS: "12" }).dialogueCache.ttlHours).toBe(12);
    expect(loadLlmConfig({ GSE_DIALOGUE_CACHE_TTL_HOURS: "-5" }).dialogueCache.ttlHours).toBe(0);
    expect(loadLlmConfig({ GSE_DIALOGUE_CACHE_TTL_HOURS: "nope" }).dialogueCache.ttlHours).toBe(0);
    expect(loadLlmConfig({ GSE_DIALOGUE_CACHE_MAX_BYTES: "1024" }).dialogueCache.maxBytes).toBe(1024);
    expect(loadLlmConfig({ GSE_DIALOGUE_CACHE_MAX_BYTES: "-1" }).dialogueCache.maxBytes).toBe(
      3_758_096_384,
    );
  });

  it("normalizes input, detects farewell/global intents and stable-serializes", () => {
    expect(normalizeDialogueInput("  Hello   THERE \n")).toBe("hello there");
    expect(normalizeDialogueInput("x".repeat(300))).toHaveLength(240);

    expect(isFarewellInput(undefined, "Goodbye!")).toBe(true);
    expect(isFarewellInput(undefined, "  see you later ")).toBe(true);
    expect(isFarewellInput("goodbye", "")).toBe(true);
    expect(isFarewellInput(undefined, "tell me about the mill")).toBe(false);

    expect(isGlobalDialogueIntent(microContext())).toBe(true);
    expect(
      isGlobalDialogueIntent(
        microContext({ overrides: { inputKind: "free_text", playerInput: "Farewell, friend" } }),
      ),
    ).toBe(true);
    expect(isGlobalDialogueIntent(playerChoiceContext())).toBe(false);
    expect(
      isGlobalDialogueIntent(
        microContext({ overrides: { inputKind: "choice", choiceId: "goodbye", playerInput: "Bye" } }),
      ),
    ).toBe(true);

    expect(stableStringify({ b: 1, a: { d: 2, c: [3, 1] } })).toBe(
      stableStringify({ a: { c: [3, 1], d: 2 }, b: 1 }),
    );
    expect(stableStringify({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it("converts pure dialogue payloads and flags action outputs as uncacheable", () => {
    const output = npcOutput({
      relationshipDelta: 2,
      endConversation: true,
      choices: [{ id: "a", label: "A", intentHint: "go" }],
    });
    const payload = toCachePayload(output);
    expect(payload).not.toHaveProperty("stateDeltas");
    expect(payload).not.toHaveProperty("proposedCommands");
    expect(DialogueCachePayloadSchema.safeParse(payload).success).toBe(true);
    expect(fromCachePayload(payload)).toEqual({
      ...payload,
      stateDeltas: [],
      proposedCommands: [],
    });

    expect(isCacheableResponderOutput(output, 0)).toBe(true);
    expect(
      isCacheableResponderOutput(
        { ...output, stateDeltas: [{ scope: "world", key: "cellar_state", op: "set", value: "patched" }] },
        0,
      ),
    ).toBe(false);
    expect(
      isCacheableResponderOutput(
        {
          ...output,
          proposedCommands: [{ capability: "cobblemon:heal_party", params: {} }],
        },
        0,
      ),
    ).toBe(false);
    expect(isCacheableResponderOutput(output, 1)).toBe(false);
    expect(isCacheableResponderOutput({ ...output, spokenText: "" }, 0)).toBe(false);

    const action = npcOutput({
      stateDeltas: [{ scope: "world", key: "cellar_state", op: "set", value: "patched" }],
      proposedCommands: [{ capability: "shop:open_shop", params: {} }],
    });
    const stripped = fromCachePayload(toCachePayload(action));
    expect(stripped.stateDeltas).toEqual([]);
    expect(stripped.proposedCommands).toEqual([]);
  });

  it("hashes cast member schemas stably and changes with schema edits", () => {
    const pack = loadStoryPack(additivePackPath);
    const member = pack.cast[0]!;
    expect(npcSchemaHash(member)).toBe(
      createHash("sha256").update(stableStringify(member)).digest("hex"),
    );
    const clone = structuredClone(member);
    expect(npcSchemaHash(clone)).toBe(npcSchemaHash(member));
    clone.persona = "Changed persona.";
    expect(npcSchemaHash(clone)).not.toBe(npcSchemaHash(member));
  });

  it("builds deterministic dialogue-cache-v1 keys scoped globally or per player", () => {
    const ctx = microContext();
    const meta = DEFAULT_META;
    const globalA = buildDialogueCachePlan(ctx, meta);

    expect(globalA.scope).toBe("global");
    expect(globalA.npcId).toBe("innkeeper");
    expect(globalA.npcSchemaHash).toBe(npcSchemaHash(ctx.npcSpec));
    expect(globalA.cacheKey).toMatch(/^[0-9a-f]{64}$/);
    expect(globalA.cacheKey).toBe(
      createHash("sha256")
        .update(`${DIALOGUE_CACHE_SCHEMA_VERSION}:${globalA.signatureJson}`)
        .digest("hex"),
    );
    expect(
      (JSON.parse(globalA.signatureJson) as Array<{ id: string }>).map((entry) => entry.id),
    ).toEqual([
      "pack",
      "scope",
      "input",
      "conversationPhase",
      "npc",
      "storyState",
      "capabilities",
      "npcFlags",
    ]);
    expect(
      (JSON.parse(globalA.signatureJson) as Array<{ id: string; value: unknown }>).find(
        (entry) => entry.id === "scope",
      )?.value,
    ).toEqual({ worldId: "test", caseId: null, scope: "global", playerId: null });

    expect(buildDialogueCachePlan(ctx, { ...meta, playerId: "p2" }).cacheKey).toBe(globalA.cacheKey);
    expect(buildDialogueCachePlan(ctx, { ...meta, caseId: "case-1" }).cacheKey).not.toBe(
      globalA.cacheKey,
    );
    expect(buildDialogueCachePlan(ctx, { ...meta, worldId: "other" }).cacheKey).not.toBe(
      globalA.cacheKey,
    );

    const playerA = buildDialogueCachePlan(playerChoiceContext(), meta);
    expect(playerA.scope).toBe("player");
    expect(
      (JSON.parse(playerA.signatureJson) as Array<{ id: string }>).map((entry) => entry.id),
    ).toEqual([
      "pack",
      "scope",
      "input",
      "conversationPhase",
      "npc",
      "storyState",
      "capabilities",
      "leads",
      "npcFlags",
      "playerFacts",
    ]);
    expect(
      (JSON.parse(playerA.signatureJson) as Array<{ id: string; value: unknown }>).find(
        (entry) => entry.id === "scope",
      )?.value,
    ).toEqual({ worldId: "test", caseId: null, scope: "player", playerId: "p1" });

    expect(
      buildDialogueCachePlan(playerChoiceContext(), { ...meta, playerId: "p2" }).cacheKey,
    ).not.toBe(playerA.cacheKey);
    expect(
      buildDialogueCachePlan(playerChoiceContext(), { ...meta, caseId: "case-1" }).cacheKey,
    ).not.toBe(playerA.cacheKey);
    expect(
      buildDialogueCachePlan(playerChoiceContext(), { ...meta, worldId: "other" }).cacheKey,
    ).not.toBe(playerA.cacheKey);

    expect(DIALOGUE_REGEN_PROVIDERS.map((provider) => provider.id)).toEqual([
      "pack",
      "scope",
      "input",
      "conversationPhase",
      "npc",
      "storyState",
      "capabilities",
      "leads",
      "npcFlags",
      "playerFacts",
    ]);
  });

  it("changes the player-scope key when any regen provider data changes", () => {
    const meta = DEFAULT_META;
    const baseKey = buildDialogueCachePlan(playerChoiceContext(), meta).cacheKey;
    const ctxWith = (mutate: (ctx: MicroPromptContext) => void, pack?: StoryPack) => {
      const ctx = playerChoiceContext({}, pack);
      mutate(ctx);
      return ctx;
    };
    const variants: Array<[string, MicroPromptContext]> = [];
    variants.push(["input choice", ctxWith((ctx) => { ctx.choiceId = "different_choice"; })]);
    variants.push([
      "input free text",
      microContext({ overrides: { inputKind: "free_text", playerInput: "Something else" } }),
    ]);
    variants.push([
      "party",
      ctxWith((ctx) => {
        ctx.player.party = [{ species: "Pikachu", level: 5, types: ["electric"], hpRatio: 1 }];
      }),
    ]);
    variants.push(["relationship bucket", ctxWith((ctx) => { ctx.relationship = 3; })]);
    variants.push([
      "active node",
      ctxWith((ctx) => {
        ctx.activeNodes = [{ ...ctx.activeNodes[0]!, id: "mill" }];
      }),
    ]);
    variants.push(["npc mood", ctxWith((ctx) => { ctx.npcState.mood = "tense"; })]);
    variants.push(["npc agenda", ctxWith((ctx) => { ctx.npcState.agenda = "A different agenda."; })]);
    variants.push(["beliefs", ctxWith((ctx) => { ctx.npcState.beliefs = ["A new belief."]; })]);
    variants.push([
      "offered lead",
      ctxWith((ctx) => {
        ctx.offeredLeads = [{ id: "cellar", title: "Check the flooded cellar" }];
      }),
    ]);
    variants.push([
      "npc shop flag",
      ctxWith((ctx) => {
        const { shopId: _removed, ...rest } = ctx.npcSpec;
        ctx.npcSpec = rest as CastMember;
      }),
    ]);
    variants.push([
      "npc trainer flag",
      ctxWith((ctx) => {
        ctx.npcSpec = {
          ...ctx.npcSpec,
          trainerProfile: {
            specialty: "fire",
            scalingMode: "match_party",
            levelOffset: 0,
            baseLevel: 10,
            roster: [{ species: "Charmander" }],
          },
        };
      }),
    ]);
    variants.push([
      "capabilities",
      ctxWith((ctx) => {
        ctx.capabilities = [
          {
            id: "shop:open_shop",
            description: "Open shop",
            parameters: {},
            whenToUse: "when asked",
            requires: [],
          },
        ];
      }),
    ]);
    const changedPack = structuredClone(loadStoryPack(additivePackPath));
    changedPack.manifest.version = "1.0.1";
    variants.push(["pack version", playerChoiceContext({}, changedPack)]);
    variants.push([
      "world facts",
      ctxWith((ctx) => {
        ctx.worldFacts = [{ key: "cellar_state", kind: "world", value: "patched" }];
      }),
    ]);
    variants.push(["zone", ctxWith((ctx) => { ctx.player.zoneId = "cellar"; })]);
    variants.push(["badges", ctxWith((ctx) => { ctx.player.badges = ["boulder"]; })]);
    variants.push(["pokedex", ctxWith((ctx) => { ctx.player.pokedexCaught = 4; })]);
    variants.push(["stats", ctxWith((ctx) => { ctx.player.stats = { battles: 2 }; })]);
    variants.push([
      "craft",
      ctxWith((ctx) => {
        ctx.player.craftHistory = [{ itemId: "minecraft:bread", count: 2, lastAt: 1 }];
      }),
    ]);
    variants.push([
      "advancements",
      ctxWith((ctx) => {
        ctx.player.advancements = [{ id: "adv", title: "Adv", at: 1 }];
      }),
    ]);
    variants.push(["partyStatus", ctxWith((ctx) => { ctx.partyStatus = "nonempty"; })]);
    variants.push([
      "companions",
      ctxWith((ctx) => {
        ctx.companionsPresent = [{ name: "Pikachu", minutes: 15 }];
      }),
    ]);
    variants.push([
      "allied helpers",
      ctxWith((ctx) => {
        ctx.alliedHelpers = [{ name: "Tarek" }];
      }),
    ]);

    for (const [label, ctx] of variants) {
      expect(buildDialogueCachePlan(ctx, meta).cacheKey, label).not.toBe(baseKey);
    }

    const acquaintance = ctxWith((ctx) => { ctx.relationship = 1; });
    const sameBucket = ctxWith((ctx) => { ctx.relationship = 2; });
    expect(buildDialogueCachePlan(sameBucket, meta).cacheKey).toBe(
      buildDialogueCachePlan(acquaintance, meta).cacheKey,
    );
  });

  it("keeps global keys free of player data and buckets conversation phase while excluding memory/chronicle", () => {
    const meta = DEFAULT_META;
    const globalKey = buildDialogueCachePlan(microContext(), meta).cacheKey;
    const personalized = microContext();
    personalized.player = {
      ...personalized.player,
      name: "Noura",
      zoneId: "cellar",
      party: [{ species: "Pikachu", level: 12, types: ["electric"], hpRatio: 1 }],
      badges: ["boulder"],
      pokedexCaught: 5,
      stats: { battles: 2 },
      craftHistory: [{ itemId: "minecraft:bread", count: 2, lastAt: 1 }],
      advancements: [{ id: "adv", title: "Adv", at: 1 }],
    };
    personalized.relationship = 4;
    personalized.offeredLeads = [{ id: "cellar", title: "Secret lead" }];
    personalized.worldFacts = [{ key: "secret_fact", kind: "emergent", value: "x" }];
    personalized.companionsPresent = [{ name: "Pikachu", minutes: 5 }];
    personalized.alliedHelpers = [{ name: "Tarek" }];
    personalized.partyStatus = "nonempty";
    personalized.conversationTurn = 5;
    personalized.maxConversationTurns = 6;
    expect(buildDialogueCachePlan(personalized, meta).cacheKey).toBe(globalKey);

    const moody = microContext();
    moody.npcState = { ...moody.npcState, mood: "tense" };
    expect(buildDialogueCachePlan(moody, meta).cacheKey).not.toBe(globalKey);

    const base = playerChoiceContext({ conversationTurn: 2, maxConversationTurns: 6 });
    const baseKey = buildDialogueCachePlan(base, meta).cacheKey;
    const noisy = playerChoiceContext({
      conversationTurn: 4,
      maxConversationTurns: 6,
      npcMemory: [
        {
          id: 1,
          npcId: "innkeeper",
          timestamp: 1,
          kind: "conversation",
          playerId: "p1",
          content: "MEMORY_SECRET",
          tags: [],
        },
      ],
      chronicle: [
        {
          id: 1,
          timestamp: 1,
          act: 1,
          kind: "test",
          summary: "CHRONICLE_SECRET",
          tags: [],
          nodeId: null,
          playerIds: [],
          caseId: null,
        },
      ],
    });
    expect(buildDialogueCachePlan(noisy, meta).cacheKey).toBe(baseKey);

    const penultimate = playerChoiceContext({ conversationTurn: 5, maxConversationTurns: 6 });
    const last = playerChoiceContext({ conversationTurn: 6, maxConversationTurns: 6 });
    const none = playerChoiceContext();
    const penultimateKey = buildDialogueCachePlan(penultimate, meta).cacheKey;
    const lastKey = buildDialogueCachePlan(last, meta).cacheKey;
    expect(penultimateKey).not.toBe(baseKey);
    expect(lastKey).not.toBe(baseKey);
    expect(penultimateKey).not.toBe(lastKey);
    expect(buildDialogueCachePlan(none, meta).cacheKey).not.toBe(baseKey);
  });

  it("normalizes free text and prefers choiceId for the input signature", () => {
    const meta = DEFAULT_META;
    const freeText = (text: string) =>
      buildDialogueCachePlan(
        microContext({ overrides: { inputKind: "free_text", playerInput: text } }),
        meta,
      ).cacheKey;
    expect(freeText("  Hello   THERE ")).toBe(freeText("hello there"));
    expect(freeText("hello there")).not.toBe(freeText("something else"));

    const choice = (choiceId: string, label = "Any leads?") =>
      buildDialogueCachePlan(
        microContext({ overrides: { inputKind: "choice", choiceId, playerInput: label } }),
        meta,
      ).cacheKey;
    expect(choice("ask_clue", "First label")).toBe(choice("ask_clue", "Second label"));
    expect(choice("ask_clue")).not.toBe(choice("help"));
    expect(choice("", "  Hello  There ")).toBe(choice("", "hello there"));
    expect(choice("", "hello there")).not.toBe(choice("", "different text"));
  });

  it("deletes corrupt or schema-invalid cache payloads on read and counts a miss", () => {
    const db = new GseDatabase(":memory:");
    try {
      const config: DialogueCacheConfig = { enabled: true, ttlHours: 0, maxBytes: 1_000_000 };
      const cache = new DialogueCache(db, config);

      const corruptJsonPlan = cachePlan("corrupt_a");
      db.putDialogueCacheEntry(cacheRow(corruptJsonPlan, "{not-json"));
      expect(cache.lookup(corruptJsonPlan)).toBeNull();
      expect(db.getDialogueCacheEntry(corruptJsonPlan.cacheKey)).toBeNull();

      const invalidSchemaPlan = cachePlan("corrupt_b");
      db.putDialogueCacheEntry(
        cacheRow(
          invalidSchemaPlan,
          JSON.stringify({
            spokenText: "",
            tone: "calm",
            choices: [],
            memoryNote: "x",
            relationshipDelta: 0,
            endConversation: false,
          }),
        ),
      );
      expect(cache.lookup(invalidSchemaPlan)).toBeNull();
      expect(db.getDialogueCacheEntry(invalidSchemaPlan.cacheKey)).toBeNull();

      expect(cache.stats("openai")).toMatchObject({
        enabled: true,
        hits: 0,
        misses: 2,
        entries: 0,
        bytes: 0,
      });
    } finally {
      db.close();
    }
  });

  it("stores pure dialogue payloads with byte accounting and returns validated hits", () => {
    const db = new GseDatabase(":memory:");
    try {
      const config: DialogueCacheConfig = { enabled: true, ttlHours: 0, maxBytes: 1_000_000 };
      const cache = new DialogueCache(db, config);
      const plan = cachePlan("roundtrip");
      const output = npcOutput({
        spokenText: "A calm word.",
        memoryNote: "Remembered a calm word.",
        relationshipDelta: 1,
      });
      cache.store(plan, output);

      const row = db.getDialogueCacheEntry(plan.cacheKey)!;
      expect(row).toMatchObject({
        scope: "player",
        worldId: "test",
        caseId: null,
        playerId: "p1",
        npcId: "innkeeper",
        npcSchemaHash: plan.npcSchemaHash,
        signatureJson: plan.signatureJson,
        hits: 0,
      });
      expect(row.payloadJson).not.toContain("stateDeltas");
      expect(row.payloadJson).not.toContain("proposedCommands");
      expect(row.payloadBytes).toBe(Buffer.byteLength(row.payloadJson, "utf8"));

      expect(cache.lookup(plan)).toEqual({
        ...toCachePayload(output),
        stateDeltas: [],
        proposedCommands: [],
      });
      expect(db.getDialogueCacheEntry(plan.cacheKey)!.hits).toBe(1);
      expect(cache.stats("openai")).toMatchObject({
        enabled: true,
        hits: 1,
        misses: 0,
        entries: 1,
      });
      expect(cache.stats("mock").enabled).toBe(false);

      const actionPlan = cachePlan("roundtrip_action");
      cache.store(
        actionPlan,
        npcOutput({
          stateDeltas: [{ scope: "world", key: "cellar_state", op: "set", value: "patched" }],
          proposedCommands: [{ capability: "shop:open_shop", params: {} }],
        }),
      );
      const strippedHit = cache.lookup(actionPlan);
      expect(strippedHit?.stateDeltas).toEqual([]);
      expect(strippedHit?.proposedCommands).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("prunes the least-recently-used entries to stay under maxBytes", () => {
    const db = new GseDatabase(":memory:");
    try {
      const output = npcOutput();
      const payloadBytes = Buffer.byteLength(JSON.stringify(toCachePayload(output)), "utf8");
      const config: DialogueCacheConfig = {
        enabled: true,
        ttlHours: 0,
        maxBytes: payloadBytes * 2,
      };
      let clock = 10_000;
      const cache = new DialogueCache(db, config, { now: () => clock });
      const planA = cachePlan("lru_alpha");
      const planB = cachePlan("lru_beta");
      const planC = cachePlan("lru_gamma");

      cache.store(planA, output);
      db.touchDialogueCacheEntry(planA.cacheKey, 1_000);
      cache.store(planB, output);
      db.touchDialogueCacheEntry(planB.cacheKey, 2_000);
      expect(db.dialogueCacheStats()).toEqual({ entries: 2, bytes: payloadBytes * 2 });

      clock = 3_000;
      expect(cache.lookup(planA)).not.toBeNull();
      expect(cache.stats("openai").hits).toBe(1);

      cache.store(planC, output);
      expect(db.getDialogueCacheEntry(planB.cacheKey)).toBeNull();
      expect(db.getDialogueCacheEntry(planA.cacheKey)).not.toBeNull();
      expect(db.getDialogueCacheEntry(planC.cacheKey)).not.toBeNull();
      const stats = db.dialogueCacheStats();
      expect(stats.entries).toBe(2);
      expect(stats.bytes).toBeLessThanOrEqual(config.maxBytes);
    } finally {
      db.close();
    }
  });

  it("prunes expired rows when ttlHours > 0 and reports deleted counts", () => {
    const db = new GseDatabase(":memory:");
    try {
      const output = npcOutput();
      const hour = 3_600_000;
      let clock = 100 * hour;
      const config: DialogueCacheConfig = {
        enabled: true,
        ttlHours: 1,
        maxBytes: 10_000_000,
      };
      const cache = new DialogueCache(db, config, { now: () => clock });
      const stale = cachePlan("ttl_stale");
      const fresh = cachePlan("ttl_fresh");
      const third = cachePlan("ttl_third");

      cache.store(stale, output);
      db.touchDialogueCacheEntry(stale.cacheKey, clock - 2 * hour);
      cache.store(fresh, output);
      db.touchDialogueCacheEntry(fresh.cacheKey, clock);

      cache.store(third, output);
      expect(db.getDialogueCacheEntry(stale.cacheKey)).toBeNull();
      expect(db.getDialogueCacheEntry(fresh.cacheKey)).not.toBeNull();
      expect(db.getDialogueCacheEntry(third.cacheKey)).not.toBeNull();

      const old = cachePlan("ttl_old_for_return");
      cache.store(old, output);
      db.touchDialogueCacheEntry(old.cacheKey, clock - 2 * hour);
      expect(db.pruneDialogueCache(config.maxBytes, 1, clock)).toBe(1);
      expect(db.getDialogueCacheEntry(old.cacheKey)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("neutralizes global prompts and stores no player-specific fields in global entries", () => {
    const ctx = microContext({
      overrides: {
        inputKind: "interact",
        playerInput: "Hello",
        conversationTurn: 4,
        relationship: 4,
        partyStatus: "nonempty",
        offeredLeads: [{ id: "secret-lead", title: "SECRET_LEAD" }],
        worldFacts: [{ key: "secret_fact", kind: "emergent", value: "SECRET_FACT" }],
        companionsPresent: [{ name: "SECRET_COMPANION", minutes: 12 }],
        alliedHelpers: [{ name: "SECRET_HELPER" }],
        npcMemory: [
          {
            id: 1,
            npcId: "innkeeper",
            timestamp: 1,
            kind: "conversation",
            playerId: "p1",
            content: "SECRET_MEMORY",
            tags: [],
          },
        ],
        chronicle: [
          {
            id: 1,
            timestamp: 1,
            act: 1,
            kind: "test",
            summary: "SECRET_CHRONICLE",
            tags: [],
            nodeId: null,
            playerIds: [],
            caseId: null,
          },
        ],
        capabilities: [
          {
            id: "shop:open_shop",
            description: "Open shop",
            parameters: {},
            whenToUse: "when asked",
            requires: [],
          },
        ],
      },
    });
    ctx.player = {
      ...ctx.player,
      playerId: "user-0",
      name: "Noura SECRET_NAME",
      zoneId: "cellar",
      party: [{ species: "Pikachu", level: 12, types: ["electric"], hpRatio: 1 }],
      badges: ["boulder"],
      pokedexCaught: 5,
      stats: { SECRET_STAT: 7 },
      craftHistory: [{ itemId: "SECRET_CRAFT", count: 1, lastAt: 1 }],
      advancements: [{ id: "adv", title: "SECRET_ADV", at: 1 }],
      tags: ["SECRET_TAG"],
      clues: ["SECRET_CLUE"],
    };

    const neutral = neutralizeMicroContextForGlobal(ctx);
    expect(neutral.player).toMatchObject({
      playerId: "traveller",
      name: "traveller",
      zoneId: null,
      party: [],
      badges: [],
      pokedexCaught: 0,
      stats: {},
      craftHistory: [],
      advancements: [],
      tags: [],
      clues: [],
    });
    expect(neutral.npcMemory).toEqual([]);
    expect(neutral.chronicle).toEqual([]);
    expect(neutral.worldFacts).toEqual([]);
    expect(neutral.relationship).toBe(0);
    expect(neutral.offeredLeads).toEqual([]);
    expect(neutral.partyStatus).toBe("unknown");
    expect(neutral.companionsPresent).toEqual([]);
    expect(neutral.alliedHelpers).toEqual([]);
    expect("conversationTurn" in neutral).toBe(false);
    expect(ctx.player.name).toBe("Noura SECRET_NAME");

    const prompt = buildMicroBaseMessages(neutral);
    const promptText = `${prompt.system}\n${prompt.user}`;
    for (const secret of [
      "Noura",
      "SECRET_NAME",
      "Pikachu",
      "boulder",
      "SECRET_STAT",
      "SECRET_CRAFT",
      "SECRET_ADV",
      "SECRET_TAG",
      "SECRET_CLUE",
      "SECRET_MEMORY",
      "SECRET_CHRONICLE",
      "SECRET_FACT",
      "SECRET_LEAD",
      "SECRET_COMPANION",
      "SECRET_HELPER",
      "user-0",
    ]) {
      expect(promptText, secret).not.toContain(secret);
    }
    expect(promptText).toContain("traveller");

    const meta = { worldId: "test", caseId: null, playerId: "user-0" };
    const plan = buildDialogueCachePlan(ctx, meta);
    expect(plan.scope).toBe("global");
    expect(plan.signatureJson).not.toContain("SECRET");
    expect(plan.signatureJson).not.toContain("Noura");
    expect(plan.signatureJson).not.toContain("user-0");

    const db = new GseDatabase(":memory:");
    try {
      const cache = new DialogueCache(db, {
        enabled: true,
        ttlHours: 0,
        maxBytes: 1_000_000,
      });
      cache.store(plan, npcOutput());
      const row = db.getDialogueCacheEntry(plan.cacheKey)!;
      expect(row.scope).toBe("global");
      expect(row.playerId).toBeNull();
      expect(row.payloadJson).not.toContain("SECRET");
      expect(row.signatureJson).not.toContain("SECRET");
      expect(Object.keys(JSON.parse(row.payloadJson) as Record<string, unknown>).sort()).toEqual([
        "choices",
        "endConversation",
        "memoryNote",
        "relationshipDelta",
        "spokenText",
        "tone",
      ]);
    } finally {
      db.close();
    }
  });
});

describe("engine dialogue cache gates", () => {
  it("gate 1: reuses a global greeting across players with one live provider call", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      await g.send(0, "npc.interact", {}, "innkeeper");
      expect(calls).toHaveLength(1);
      const firstText = lastCommand(g, "core:dialogue_open", "user-0")?.params.text;
      expect(firstText).toBe("Good day to you.");

      await g.send(0, "dialogue.close", {}, "innkeeper");
      await g.send(1, "npc.interact", {}, "innkeeper");
      expect(calls).toHaveLength(1);

      const secondOpen = lastCommand(g, "core:dialogue_open", "user-1");
      expect(secondOpen?.params.text).toBe(firstText);
      expect(
        (secondOpen?.params.choices as Array<{ id: string }> | undefined)?.map((c) => c.id),
      ).toContain("lead:cellar");

      const snapshot = g.engine.statusSnapshot().dialogueCache;
      expect(snapshot).toMatchObject({ enabled: true, hits: 1, misses: 1, entries: 1 });
      expect(snapshot.bytes).toBeGreaterThan(0);

      const cacheAudits = g.engine.auditLog.filter((entry) => entry.source === "cache");
      expect(cacheAudits).toHaveLength(1);
      expect(cacheAudits[0]?.summary).toContain("[cache]");
      expect(g.engine.auditLog.some((entry) => entry.source === "micro")).toBe(true);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 2: reuses per-player entries for the same input across turns and regenerates on input change", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);
      expect(g.engine.statusSnapshot().dialogueCache).toMatchObject({
        enabled: true,
        hits: 1,
        misses: 1,
        entries: 1,
      });
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(1);

      await g.send(0, "dialogue.choice", { choiceId: "help", label: "Can you help me?" }, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(g.engine.statusSnapshot().dialogueCache).toMatchObject({
        hits: 1,
        misses: 2,
        entries: 2,
      });
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(1);
      expect(lastCommand(g, "core:dialogue_update", "user-0")?.params.text).toBe(
        "Good day to you.",
      );
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 2: regenerates when player party changes", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);

      const player = g.db.getPlayer("user-0")!;
      g.db.upsertPlayer({
        ...player,
        party: [{ species: "Pikachu", level: 5, types: ["electric"], hpRatio: 1 }],
        updatedAt: Date.now(),
      });
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(g.engine.statusSnapshot().dialogueCache).toMatchObject({
        hits: 0,
        misses: 2,
        entries: 2,
      });
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 2: regenerates when npc mood or agenda changes", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);

      const npc = g.db.getNpc("innkeeper")!;
      g.db.upsertNpc({ ...npc, mood: "tense" });
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(2);

      const npcAfterMood = g.db.getNpc("innkeeper")!;
      g.db.upsertNpc({ ...npcAfterMood, agenda: `${npcAfterMood.agenda} Before dawn.` });
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(3);
      expect(g.engine.statusSnapshot().dialogueCache).toMatchObject({
        hits: 0,
        misses: 3,
        entries: 3,
      });
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 3: does not cache replies that propose state deltas", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(
      npcOutput({
        spokenText: "The cellar is patched.",
        stateDeltas: [{ scope: "world", key: "cellar_state", op: "set", value: "patched" }],
        memoryNote: "Patched the cellar.",
      }),
    );
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(g.db.dialogueCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(g.engine.statusSnapshot().dialogueCache).toMatchObject({
        enabled: true,
        hits: 0,
        misses: 2,
        entries: 0,
        bytes: 0,
      });
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(0);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 3: does not cache replies that propose commands", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(
      npcOutput({
        spokenText: "Take a look at my wares.",
        proposedCommands: [{ capability: "shop:open_shop", params: {} }],
        memoryNote: "Opened the shop.",
      }),
    );
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(
        g.commands.filter(
          (cmd) => cmd.capability === "shop:open_shop" && cmd.params.playerId === "user-0",
        ),
      ).toHaveLength(2);
      expect(g.db.dialogueCacheStats().entries).toBe(0);
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(0);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 3: does not cache replies whose state proposals require director review", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(
      npcOutput({
        spokenText: "Let me patch up your team.",
        proposedCommands: [
          { capability: "cobblemon:heal_party", params: { playerId: "p1" } },
        ],
        memoryNote: "Healed the party.",
      }),
    );
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "heal", label: "Heal my party" }, "innkeeper");
      const afterFirst = calls.length;
      expect(afterFirst).toBeGreaterThan(0);
      await g.send(0, "dialogue.choice", { choiceId: "heal", label: "Heal my party" }, "innkeeper");
      expect(calls.length).toBeGreaterThan(afterFirst);
      expect(g.db.dialogueCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(0);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 3: cached hit applies relationship delta and flow without duplicating its memory note", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(
      npcOutput({
        spokenText: "A quiet word.",
        memoryNote: "Shared a quiet word.",
        relationshipDelta: 1,
      }),
    );
    try {
      const pack = loadStoryPack(additivePackPath);
      const innkeeper = pack.cast.find((member) => member.id === "innkeeper")!;
      g.db.upsertNpc({
        npcId: "innkeeper",
        zoneId: innkeeper.homeZoneId,
        movementMode: innkeeper.movementMode,
        agenda: innkeeper.agenda,
        mood: "calm",
        beliefs: [...innkeeper.initialKnowledge],
        relationships: { "user-0": 1 },
        updatedAt: Date.now(),
      });
      await g.connect();

      const memoryBefore = g.db.recentNpcMemory("innkeeper", 100).length;
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);
      expect(g.db.getNpc("innkeeper")?.relationships["user-0"]).toBe(2);
      expect(g.db.recentNpcMemory("innkeeper", 100)).toHaveLength(memoryBefore + 1);

      const commandMark = g.commands.length;
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(1);
      expect(g.db.getNpc("innkeeper")?.relationships["user-0"]).toBe(3);

      const memories = g.db.recentNpcMemory("innkeeper", 100);
      expect(memories).toHaveLength(memoryBefore + 1);
      expect(memories.at(-1)?.content).toBe("Shared a quiet word.");

      const emittedOnHit = g.commands.slice(commandMark);
      expect(emittedOnHit.some((cmd) => cmd.capability === "shop:open_shop")).toBe(false);
      expect(emittedOnHit.some((cmd) => cmd.capability === "cobblemon:heal_party")).toBe(false);
      expect(emittedOnHit.some((cmd) => cmd.capability === "core:dialogue_update")).toBe(true);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 4: cached hits count as turns toward maxTurnsPerConversation and spend zero tokens", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(npcOutput({ memoryNote: "Noted the question." }));
    try {
      await g.connect();
      const memoryBefore = g.db.recentNpcMemory("innkeeper", 100).length;
      const choice = { choiceId: "ask_clue", label: "Any leads?" };
      for (let turn = 1; turn <= 5; turn++) {
        await g.send(0, "dialogue.choice", choice, "innkeeper");
        expect(lastCommand(g, "core:dialogue_close", "user-0")).toBeUndefined();
      }
      // Turn 1 normal miss, turns 2-4 normal hits, turn 5 penultimate miss.
      expect(calls).toHaveLength(2);
      expect(g.engine.statusSnapshot().llmUsage).toMatchObject({ calls: 2, interactorTokens: 40 });

      await g.send(0, "dialogue.choice", choice, "innkeeper");
      expect(calls).toHaveLength(3);
      expect(lastCommand(g, "core:dialogue_close", "user-0")?.params.reason).toBe(
        "conversation_limit",
      );
      const snapshot = g.engine.statusSnapshot();
      expect(snapshot.dialogueCache).toMatchObject({ hits: 3, misses: 3 });
      expect(snapshot.llmUsage).toMatchObject({ calls: 3, interactorTokens: 60 });
      const usage = g.db.llmUsageSummary();
      expect(usage.totals.calls).toBe(3);
      expect(usage.totals.totalTokens).toBe(60);
      // Cached hits added no memory rows: only the three real calls did.
      expect(g.db.recentNpcMemory("innkeeper", 100)).toHaveLength(memoryBefore + 3);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 3: cache hits avoid duplicate memory from earlier in the conversation or the latest note", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubFetchBodies(({ body }) =>
      openAiBody(
        npcOutput({
          spokenText: "Noted.",
          memoryNote: body.includes("\\\"help\\\"") ? "Note B" : "Note A",
          relationshipDelta: 0,
        }),
      ),
    );
    try {
      await g.connect();
      const memoryBefore = g.db.recentNpcMemory("innkeeper", 100).length;
      const askClue = { choiceId: "ask_clue", label: "Any leads?" };
      const help = { choiceId: "help", label: "Can you help?" };
      // A miss (Note A), B miss (Note B), then A hit from earlier this conversation: skip duplicate Note A.
      await g.send(0, "dialogue.choice", askClue, "innkeeper");
      await g.send(0, "dialogue.choice", help, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(g.db.recentNpcMemory("innkeeper", 100)).toHaveLength(memoryBefore + 2);

      await g.send(0, "dialogue.choice", askClue, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(g.db.recentNpcMemory("innkeeper", 100)).toHaveLength(memoryBefore + 2);
      expect(g.db.recentNpcMemory("innkeeper", 100).at(-1)?.content).toBe("Note B");

      // A fresh conversation reuses A from the cache; latest note is Note B, so record Note A once, then dedupe.
      await g.send(0, "dialogue.close", {}, "innkeeper");
      await g.send(0, "dialogue.choice", askClue, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(g.db.recentNpcMemory("innkeeper", 100)).toHaveLength(memoryBefore + 3);
      expect(g.db.recentNpcMemory("innkeeper", 100).at(-1)?.content).toBe("Note A");

      await g.send(0, "dialogue.choice", askClue, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(g.db.recentNpcMemory("innkeeper", 100)).toHaveLength(memoryBefore + 3);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 4: cached hit honors maxTurnsPerConversation and force-closes", async () => {
    const pack = structuredClone(loadStoryPack(additivePackPath));
    pack.bounds.dialogue = {
      avoidPhrases: [],
      maxSentences: 3,
      maxTurnsPerConversation: 1,
      maxFreeTextLength: 240,
    };
    const g = engineSim({ env: LIVE_ENV, pack });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(1);
      expect(lastCommand(g, "core:dialogue_close", "user-0")?.params.reason).toBe(
        "conversation_limit",
      );
      expect(lastCommand(g, "core:dialogue_update", "user-0")?.params).toMatchObject({
        text: "Good day to you.",
        choices: [],
        allowFreeText: false,
      });
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 4: never replays a penultimate or last-turn reply on a normal turn", async () => {
    const pack = structuredClone(loadStoryPack(additivePackPath));
    pack.bounds.dialogue = {
      avoidPhrases: [],
      maxSentences: 3,
      maxTurnsPerConversation: 4,
      maxFreeTextLength: 240,
    };
    const g = engineSim({ env: LIVE_ENV, pack });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      // Turns 1 and 2 are both "normal" phase (penultimate is turn 3): reuse.
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);
      // Turn 3 is the penultimate turn: same input regenerates for wrap-up instructions.
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(2);
      // Turn 4 is the last turn: regenerates again and force-closes.
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(3);
      expect(lastCommand(g, "core:dialogue_close", "user-0")?.params.reason).toBe(
        "conversation_limit",
      );
      // A fresh conversation starts at turn 1 (normal phase): the normal entry still hits.
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(3);
      expect(g.engine.statusSnapshot().dialogueCache).toMatchObject({ hits: 2, misses: 3 });
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 4: cached hit appends current lead choices", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(1);
      const choiceIds = (
        lastCommand(g, "core:dialogue_update", "user-0")?.params.choices as
          | Array<{ id: string }>
          | undefined
      )?.map((choice) => choice.id);
      expect(choiceIds).toContain("ask_clue");
      expect(choiceIds).toContain("lead:cellar");
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 4: cached hit closes on endConversation", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(npcOutput({ endConversation: true }));
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(lastCommand(g, "core:dialogue_close", "user-0")?.params.reason).toBe("ended");
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(1);
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(1);
      expect(lastCommand(g, "core:dialogue_close", "user-0")?.params.reason).toBe("ended");
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 5: mock provider stays uncached and repeated turns call the mock responder", async () => {
    const g = engineSim();
    try {
      await g.connect();
      const spy = vi.spyOn(g.llm, "runMicro");
      await g.send(0, "npc.interact", {}, "innkeeper");
      await g.send(
        0,
        "dialogue.choice",
        { choiceId: "ask_clue", label: "What should I do next?" },
        "innkeeper",
      );
      expect(spy).toHaveBeenCalledTimes(2);
      expect(g.db.dialogueCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(g.engine.statusSnapshot().dialogueCache).toEqual({
        enabled: false,
        hits: 0,
        misses: 0,
        entries: 0,
        bytes: 0,
      });
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(0);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 5: GSE_DIALOGUE_CACHE=0 disables caching for live providers", async () => {
    const g = engineSim({ env: { ...LIVE_ENV, GSE_DIALOGUE_CACHE: "0" } });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      await g.send(0, "dialogue.choice", { choiceId: "ask_clue", label: "Any leads?" }, "innkeeper");
      expect(calls).toHaveLength(2);
      expect(g.db.dialogueCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(g.engine.statusSnapshot().dialogueCache).toEqual({
        enabled: false,
        hits: 0,
        misses: 0,
        entries: 0,
        bytes: 0,
      });
      expect(g.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(0);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 6: cache survives reopening a temp-file database with a new engine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gse-dialogue-cache-"));
    const dbPath = join(dir, "story.sqlite");
    let db1: GseDatabase | undefined;
    let db2: GseDatabase | undefined;
    try {
      const { calls } = stubLive(npcOutput());
      db1 = new GseDatabase(dbPath);
      const g1 = engineSim({ db: db1, env: LIVE_ENV });
      await g1.connect();
      await g1.send(0, "npc.interact", {}, "innkeeper");
      expect(calls).toHaveLength(1);
      const firstText = lastCommand(g1, "core:dialogue_open", "user-0")?.params.text;
      expect(db1.dialogueCacheStats().entries).toBe(1);
      db1.close();
      db1 = undefined;

      db2 = new GseDatabase(dbPath);
      const g2 = engineSim({ db: db2, env: LIVE_ENV });
      await g2.connect();
      await g2.send(1, "npc.interact", {}, "innkeeper");
      expect(calls).toHaveLength(1);
      expect(lastCommand(g2, "core:dialogue_open", "user-1")?.params.text).toBe(firstText);
      expect(g2.engine.statusSnapshot().dialogueCache).toMatchObject({
        enabled: true,
        hits: 1,
        misses: 0,
        entries: 1,
      });
      expect(g2.engine.auditLog.filter((entry) => entry.source === "cache")).toHaveLength(1);
    } finally {
      db1?.close();
      db2?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gate 7: live global interact prompt is neutralized and leaks no player data", async () => {
    const g = engineSim({ env: LIVE_ENV });
    const { calls } = stubLive(npcOutput());
    try {
      await g.connect();
      const player = g.db.getPlayer("user-0")!;
      g.db.upsertPlayer({
        ...player,
        name: "Noura",
        zoneId: "cellar",
        party: [{ species: "Pikachu", level: 12, types: ["electric"], hpRatio: 1 }],
        badges: ["boulder"],
        pokedexCaught: 5,
        stats: { SECRET_STAT: 7 },
        craftHistory: [{ itemId: "SECRET_CRAFT", count: 1, lastAt: 1 }],
        advancements: [{ id: "adv", title: "SECRET_ADV", at: 1 }],
        updatedAt: Date.now(),
      });
      g.db.addNpcMemory("innkeeper", "conversation", "SECRET_MEMORY_123", "user-0", ["secret"]);
      g.db.addChronicle(1, "test", "SECRET_CHRONICLE_456", ["secret"]);
      g.db.setFact("world", "emergent.secret", "emergent", "SECRET_FACT_789", "test");

      await g.send(0, "npc.interact", {}, "innkeeper");
      expect(calls).toHaveLength(1);
      const promptText = promptOf(calls[0]!.body);
      for (const secret of [
        "Noura",
        "Pikachu",
        "boulder",
        "SECRET_STAT",
        "SECRET_CRAFT",
        "SECRET_ADV",
        "SECRET_MEMORY_123",
        "SECRET_CHRONICLE_456",
        "SECRET_FACT_789",
        "Check the flooded cellar",
        "user-0",
      ]) {
        expect(promptText, secret).not.toContain(secret);
      }
      expect(promptText).toContain("traveller");
      expect(g.engine.statusSnapshot().dialogueCache.entries).toBe(1);
    } finally {
      g.engine.db.close();
    }
  });

  it("gate 8: startup reconciliation dumps changed and removed NPC schemas while keeping unchanged NPCs", () => {
    const pack = structuredClone(loadStoryPack(additivePackPath));
    const miller = pack.cast.find((member) => member.id === "miller")!;
    pack.cast.push({
      ...structuredClone(miller),
      id: "baker",
      name: "Bram",
      role: "Baker",
      agenda: "Bake bread before the guests wake.",
      homeZoneId: "wayhouse",
    });

    const db = new GseDatabase(":memory:");
    try {
      const config: DialogueCacheConfig = { enabled: true, ttlHours: 0, maxBytes: 1_000_000 };
      const cache = new DialogueCache(db, config);
      const plans = new Map<string, DialogueCachePlan>();
      for (const castId of ["innkeeper", "miller", "baker"]) {
        const ctx = microContext({
          pack,
          castId,
          overrides: { inputKind: "choice", choiceId: "ask_clue", playerInput: "Any leads?" },
        });
        const npcPlan = buildDialogueCachePlan(ctx, {
          ...DEFAULT_META,
          playerId: `p-${castId}`,
        });
        expect(npcPlan.npcId).toBe(castId);
        plans.set(castId, npcPlan);
        cache.store(npcPlan, npcOutput());
      }
      expect(db.dialogueCacheStats().entries).toBe(3);

      // Reconstructing against the unchanged pack leaves every entry intact.
      new StoryEngine(pack, db, new LlmClient(loadLlmConfig({}), db), "test");
      expect(db.dialogueCacheStats().entries).toBe(3);

      const changedPack = structuredClone(pack);
      const changedInnkeeper = changedPack.cast.find((member) => member.id === "innkeeper")!;
      changedInnkeeper.persona = `${changedInnkeeper.persona} (edited)`;
      changedPack.cast = changedPack.cast.filter((member) => member.id !== "miller");
      expect(npcSchemaHash(changedInnkeeper)).not.toBe(
        plans.get("innkeeper")!.npcSchemaHash,
      );

      new StoryEngine(changedPack, db, new LlmClient(loadLlmConfig({}), db), "test");
      expect(db.getDialogueCacheEntry(plans.get("innkeeper")!.cacheKey)).toBeNull();
      expect(db.getDialogueCacheEntry(plans.get("miller")!.cacheKey)).toBeNull();
      expect(db.getDialogueCacheEntry(plans.get("baker")!.cacheKey)).not.toBeNull();
      expect(db.dialogueCacheStats().entries).toBe(1);
    } finally {
      db.close();
    }
  });
});
