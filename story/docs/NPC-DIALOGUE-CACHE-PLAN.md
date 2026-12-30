# NPC dialogue caching — plan

Status: implemented and audited on this branch (2026-12-29); 138 gse tests green (31 in
`dialogue-cache.test.ts`), gse typecheck/build, story and root Gradle compile green.
Branch: `john/npc-cache` (off `main`).
Companion: [TOKEN-EFFICIENCY-PLAN.md](TOKEN-EFFICIENCY-PLAN.md) (D16–D23). Decisions below continue at D24.

## Direction

- Cache **NPC micro-responder** replies only (never macro/refine calls on their own; refine is part of
  the cached `runMicro` result). On by default for live micro providers; `mock` stays uncached.
- **Only generate when we need to.** A reply is reused unless its "when to regen" data changes.
  Every data interface exposed to the micro context contributes a regen signature, so the cache is
  extensible: new pack fields, capabilities, facts or player-thread data plugs in as one provider,
  not a rewrite of the key builder.
- Cache **two scopes**: global (player-neutral greetings / standalone farewells) and per-player
  (anything predicated on player input or player state). Lookup per-player first, then global.
- **Pure-dialogue turns only**: never cache or replay turns that propose commands or state deltas
  (heals, battles, shop opens, item grants), so side effects are never replayed and guards always
  see fresh state. The same cached entry may be served repeatedly; regenerate only when the regen
  data changes or a replay would be stilted/not make sense.
- **Dialogue flow stays intact on a hit**: turn counter and guards still run, the cached
  `memoryNote`/`relationshipDelta` still apply through the normal transaction, lead choices are
  still appended from the current player's offers, and the turn cap still force-closes.
- Offline/mock providers remain free and uncached; classic root mod and additive Story behavior
  stay intact. Global entries never carry player names, party, badges, stats, companions, memory,
  chronicle or world facts; global entries stay case-scoped so parallel groups never share text.
- Eviction is **size-driven and long-lived**: no practical time expiry; total cached text stays
  under ~3.5 GiB, LRU-evicting the oldest-used entries.

## Decisions locked in grilling

| # | Decision |
| --- | --- |
| D24 | **Micro-only, pure-dialogue cache**: only `llm.runMicro` results are cached, and only when `source === "llm"` (mock fallback outputs are never stored) and the final output has empty `proposedCommands` and empty `stateDeltas` and no rejected actions. Mock micro provider bypasses the cache (uncached, deterministic). Same cache entry can be served repeatedly (no once-per-conversation ban). |
| D25 | **Two scopes**: global for player-neutral intents — `npc.interact` greeting and standalone farewells (free-text farewell intent or farewell choice id; the explicit `goodbye` choice keeps its deterministic guard) — generated from a neutralized micro context; everything else per-player. Lookup order: per-player entry, then global entry; global miss writes global only. Global entries are keyed with `caseId` (when in a case) and never include player-specific fields. |
| D26 | **Extensible "when to regen" data**: every micro-context data interface exposes a regen provider `{id, scope, collect()}`; the cache signature is canonical JSON of all providers' values and `cache_key = sha256("dialogue-cache-v1:" + signature_json)`. Built-in providers cover pack content (hash of whole pack JSON), scope (world/case/player), input (kind + choiceId or normalized free text), conversation phase (coarse `none`/`normal`/`penultimate`/`last` so wrap-up turns never replay mid-conversation replies), NPC (id/zone/mood/agenda/beliefs), story state (active node ids + exposed world facts), capabilities catalog, offered leads, NPC flags (shop/trainer), and player facts (zone, party species+level, badges, pokedex count, stats, recent craft, recent advancements, partyStatus, companions with minutes, allied helpers, relationship bucket). Global signatures are collected from the neutralized context. Memory text, chronicle text and the raw turn number are excluded. Regenerate only when a provider's value changes (cache key changes → miss). |
| D27 | **Hit path**: on a hit skip `runMicro`, action review, hydration and `BoundsGuard` (cached output has no commands/deltas), then run the normal transaction/emit path: clamp relationship delta, update mood, append `npc_memory` (deduped per D33), enforce `forceClose = output.endConversation || turnNumber >= maxTurns`, append current `lead:*` choices, emit `core:dialogue_open`/`core:dialogue_update`/`core:dialogue_close`, overhear notify, transitions/journal/shops. |
| D28 | **Storage**: SQLite table `dialogue_cache_v1` in the existing world DB (see contract below); payload JSON is the dialogue-only subset (`spokenText, tone, choices, memoryNote, relationshipDelta, endConversation`) validated on read. Eviction is size-based LRU on total `payload_bytes`; default cap **3,758,096,384 bytes (3.5 GiB)**; default TTL **0 (no expiry)** — timing is not the bound, size is. |
| D29 | **Config**: `GSE_DIALOGUE_CACHE=0` disables (default on), `GSE_DIALOGUE_CACHE_TTL_HOURS` optional time expiry (default 0 = never), `GSE_DIALOGUE_CACHE_MAX_BYTES` caps total payload text (default 3758096384). Effective enable = `dialogueCache.enabled && micro.provider !== "mock"`. |
| D30 | **Telemetry**: `EngineAuditEntry.source` gains `"cache"`; hits emit a cache audit entry; `statusSnapshot()` adds `dialogueCache: { enabled, hits, misses, entries, bytes }`. Cache hits do not write `llm_usage` rows; misses that call the provider record usage as today. |
| D31 | **Tests use a stubbed live provider**: `GSE_MICRO_PROVIDER=openai` + stubbed `fetch` exercises caching; existing mock-provider suites stay unchanged. |
| D32 | **NPC schema change dumps that NPC's cache**: every row stores `npc_schema_hash = sha256(stableStringify(castMember))`. On engine startup (pack loaded once per process) reconcile against the current cast: delete every cached row for an NPC whose stored hash differs from its current schema hash, and every row whose `npc_id` is no longer in the pack's cast. Entries for unchanged NPCs survive. The pack hash stays in the signature, so correctness never depends on reconcile timing; reconcile reclaims stale text promptly. |
| D33 | **Cache-hit token and context efficiency**: hits spend zero provider tokens — no `runMicro`, no `llm_usage` rows, no budget-counter increments — while still counting as a model turn toward `maxTurnsPerConversation` (cap force-close applies). To keep context resent on future turns compact, a hit skips appending `npc_memory` when that cache key was already recorded in the current conversation (including the original miss that created it) or when its `memoryNote` equals the latest conversation memory row for that player/NPC; otherwise the note is written once and the key remembered for the rest of the conversation. Relationship delta/flow still apply as D27. |

## Success gates (testable)

1. **Global reuse gate** — with a stubbed live micro provider, two different players in the same
   world/case send `npc.interact`: the first makes one provider call, the second makes zero
   additional calls and gets the same player-neutral text; `statusSnapshot().dialogueCache.hits`
   increments and an audit entry with `source: "cache"` exists.
2. **Per-player & input gate** — the same player sending the same choice/free-text twice (even
   across turns) hits the cache and makes one provider call total; changing the choice, free text,
   party, relationship bucket, active node, mood, offered lead, shop/trainer flag, capability
   catalog, pack version or world facts produces a new key and regenerates.
3. **No side-effect replay gate** — a reply with `proposedCommands` (e.g. heal) or `stateDeltas` is
   not cached; repeating the input calls the provider again. A cached hit performs no capability
   command but still writes `npc_memory` (unless deduped per D33), applies the cached relationship
   delta once per hit and counts a conversation turn. Cache hits spend zero provider tokens: no
   `llm_usage` rows, no budget-counter changes, `llmUsage` counters unchanged, while hits still
   advance the turn counter toward `maxTurnsPerConversation` and force-close.
4. **Flow gate** — a cached hit still honors `bounds.dialogue.maxTurnsPerConversation`
   (force-close on the last turn), appends current `lead:<id>` choices, and closes on
   `endConversation`.
5. **Mock & disable gate** — with the default mock provider, repeated turns call the mock
   responder every time and store no rows; `GSE_DIALOGUE_CACHE=0` disables caching for live
   providers too.
6. **Eviction gate** — with a small `GSE_DIALOGUE_CACHE_MAX_BYTES` (and/or TTL), inserting entries
   prunes oldest-used rows until total `payload_bytes` ≤ cap (and expired rows when TTL > 0); a
   cache survives reopening the same SQLite file (new engine/db instance).
7. **Privacy gate** — global entries contain no player name, party, badges, stats, companions,
   memory, chronicle, world facts or offered leads; global prompts use the neutralized context.
   Existing `additive`, `emergent`, `shops`, `sensors`, `audit`, `token-efficiency`, `recipes`,
   `council`, `generic-seams` suites stay green; `pnpm --dir story/gse run typecheck`,
   `pnpm --dir story/gse test`, `pnpm --dir story/gse run build`, `./gradlew -p story compileJava`
   and root `./gradlew compileJava` stay green.
8. **NPC schema dump gate** — entries written for an NPC whose cast schema then changes (persona,
   speech style, knowledge, agenda, shop/trainer profile, etc. — any CastMember field) are deleted
   on the next engine startup; entries for an NPC whose schema is unchanged survive; entries for
   an NPC removed from the cast are deleted too.

## Baseline (audit recap)

- `story/gse/src/engine/story-engine.ts` `handleNpcTurnSerial` (~1640–1992): per-NPC lock, turn
  counter (90s idle reset, default cap 6), guards, `runMicro`, `reviewNpcActions`, hydration,
  `BoundsGuard.validate`, `respondToActionFeedback`, transaction and emits. No response cache.
- `story/gse/src/llm/provider.ts` `runMicro`: mock returns `MockDirector.respondNpc`; live does
  `micro_base` + optional `micro_refine`; provider failure falls back to mock (`source: "mock"`).
- `story/gse/src/llm/prompts.ts` `buildMicroBaseMessages`: micro prompt fields are pack, NPC spec +
  state, player profile (party/badges/pokedex/stats/craft/advancements/zone), active nodes, canon,
  world facts, chronicle, memory, offered leads, companions, allied helpers, shop/trainer flags,
  capabilities catalog, conversation turn. Remote mode (`provider !== "mock"`) strips memory,
  chronicle, world facts, raw free text (uses `intent()` topic) and aliases player as `traveller`.
- `story/gse/src/llm/config.ts`: `LlmConfig` from env (`GSE_MICRO_*`, `GSE_DAILY_*`).
- `story/gse/src/memory/database.ts`: `llm_usage`, `budget_counters`, `npc_memory`, etc.; schema
  created in `migrate()`.
- `story/gse/src/llm/mock-director.ts`: deterministic responder; greetings/farewells contain
  player-specific party remarks and memory-conditioned wording, so mock cannot be shared globally.
- `story/src/main/java/.../DialogueScreen.java`: only UI line-wrap cache (`cachedLines`); no Java
  change needed.

## Contract literals (implementation must match exactly)

### Config (`story/gse/src/llm/config.ts`)

```ts
export interface DialogueCacheConfig {
  enabled: boolean;   // GSE_DIALOGUE_CACHE; default true; "0" | "false" | "off" disables
  ttlHours: number;   // GSE_DIALOGUE_CACHE_TTL_HOURS; default 0 (never expire)
  maxBytes: number;   // GSE_DIALOGUE_CACHE_MAX_BYTES; default 3_758_096_384 (3.5 GiB)
}
// LlmConfig gains: dialogueCache: DialogueCacheConfig
```

### SQLite (`story/gse/src/memory/database.ts`)

```sql
CREATE TABLE IF NOT EXISTS dialogue_cache_v1 (
  cache_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  world_id TEXT NOT NULL,
  case_id TEXT,
  player_id TEXT,
  npc_id TEXT NOT NULL,
  npc_schema_hash TEXT NOT NULL,
  signature_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_dialogue_cache_lru ON dialogue_cache_v1(last_used_at);
```

```ts
export interface DialogueCacheRow {
  cacheKey: string;
  scope: "global" | "player";
  worldId: string;
  caseId: string | null;
  playerId: string | null;
  npcId: string;
  npcSchemaHash: string;
  signatureJson: string;
  payloadJson: string;
  payloadBytes: number;
  createdAt: number;
  lastUsedAt: number;
  hits: number;
}
getDialogueCacheEntry(cacheKey: string): DialogueCacheRow | null;
putDialogueCacheEntry(row: Omit<DialogueCacheRow, "createdAt" | "lastUsedAt" | "hits">): void;
touchDialogueCacheEntry(cacheKey: string, now?: number): void; // hits += 1, last_used_at = now
deleteDialogueCacheEntry(cacheKey: string): void;
pruneDialogueCache(maxBytes: number, ttlHours: number, now?: number): number; // returns deleted count
reconcileDialogueCacheNpcSchemas(currentHashes: Record<string, string>): number; // delete rows for npcs whose stored hash differs or who are absent from the map; returns deleted count
dialogueCacheStats(): { entries: number; bytes: number };
```

`payload_bytes` = UTF-8 byte length of `payload_json`. Prune deletes expired rows when
`ttlHours > 0`, then deletes oldest `last_used_at` (tiebreak `created_at`, `cache_key`) rows until
`SUM(payload_bytes) <= maxBytes`.

### Cache module (`story/gse/src/engine/dialogue-cache.ts`)

```ts
export const DIALOGUE_CACHE_SCHEMA_VERSION = "dialogue-cache-v1";
export function stableStringify(value: unknown): string; // sorted object keys, deterministic
export function normalizeDialogueInput(text: string): string; // trim, lowercase, collapse spaces, cap 240
export function isFarewellInput(choiceId: string | undefined, text: string): boolean;
export function isGlobalDialogueIntent(ctx: MicroPromptContext): boolean;
export function neutralizeMicroContextForGlobal(ctx: MicroPromptContext): MicroPromptContext;
export function isCacheableResponderOutput(out: NpcResponderOutput, rejectedCount: number): boolean;
export function npcSchemaHash(npc: CastMember): string; // sha256(stableStringify(npc))
export const DialogueCachePayloadSchema = z.object({
  spokenText: z.string().min(1).max(600),
  tone: z.string().min(1).max(40),
  choices: z.array(DialogueChoiceSchema).max(4),
  memoryNote: z.string().min(1).max(240),
  relationshipDelta: z.number().int().min(-2).max(2),
  endConversation: z.boolean(),
});
export function toCachePayload(out: NpcResponderOutput): DialogueCachePayload;
export function fromCachePayload(p: DialogueCachePayload): NpcResponderOutput; // stateDeltas: [], proposedCommands: []
export interface DialogueRegenProvider {
  id: string; // "pack" | "scope" | "input" | "conversationPhase" | "npc" | "storyState" | "capabilities" | "leads" | "npcFlags" | "playerFacts"
  scope: "global" | "player" | "both";
  collect(ctx: MicroPromptContext, meta: { worldId: string; caseId: string | null; playerId: string; scope: "global" | "player" }): unknown;
}
export const DIALOGUE_REGEN_PROVIDERS: DialogueRegenProvider[];
export interface DialogueCachePlan { scope: "global" | "player"; cacheKey: string; signatureJson: string; npcId: string; npcSchemaHash: string; }
export function buildDialogueCachePlan(ctx: MicroPromptContext, meta: { worldId: string; caseId: string | null; playerId: string }): DialogueCachePlan;
export class DialogueCache {
  constructor(db: GseDatabase, config: DialogueCacheConfig, opts?: { now?: () => number });
  enabled(microProvider: string): boolean;
  reconcileNpcSchemas(cast: Iterable<CastMember>): number; // computes npcSchemaHash per cast member, calls db.reconcileDialogueCacheNpcSchemas
  lookup(plan: DialogueCachePlan): NpcResponderOutput | null; // validates payload; corrupt entry deleted + miss
  store(plan: DialogueCachePlan, output: NpcResponderOutput): void; // upsert (with plan.npcSchemaHash) + prune
  stats(microProvider: string): { enabled: boolean; hits: number; misses: number; entries: number; bytes: number };
}
```

Global farewell predicate (normalized input): `/^(?:bye|goodbye|good-bye|farewell|see (?:you|ya)(?: later| soon)?|later|take care|gotta go|i(?:'m| am) (?:off|going))\b/i`.

`neutralizeMicroContextForGlobal` sets player to a neutral traveller (`playerId`/`name` `"traveller"`,
empty tags/clues/party/badges/stats/craft/advancements, `pokedexCaught: 0`, `zoneId: null`),
`npcMemory: []`, `chronicle: []`, `worldFacts: []`, `relationship: 0`, `offeredLeads: []`,
`partyStatus: "unknown"`, `companionsPresent: []`, `alliedHelpers: []`, and clears
`conversationTurn`.

Regen provider contents:
- `pack` (both): `{ id, version, hash }` where `hash = sha256(stableStringify(pack))`.
- `scope` (both): `{ worldId, caseId, scope, playerId: scope === "player" ? meta.playerId : null }`.
- `input` (both): `{ inputKind, input }` where input is choiceId for `choice` (fallback normalized text),
  normalized text for `free_text`, `""` for `interact`.
- `conversationPhase` (both): `"none"` when `conversationTurn`/`maxConversationTurns` is undefined,
  else `"last"` (turn ≥ max), `"penultimate"` (turn = max − 1), otherwise `"normal"`. Global
  signatures are collected from `neutralizeMicroContextForGlobal(ctx)`, so global entries are
  always `"none"` (same context used for the prompt).
- `npc` (both): `{ npcId, zoneId, mood, agenda, beliefs }` from the active `npcState`.
- `storyState` (both): `{ activeNodeIds: sorted ids, worldFacts: sorted {key, kind, value} }` (global: `[]`).
- `capabilities` (both): sorted `{id, description, parameters, whenToUse, requires}` hashed.
- `leads` (player only; global `[]`): sorted `{id, title}` from `offeredLeads`.
- `npcFlags` (both): `{ shopId: npcSpec.shopId ?? null, trainer: Boolean(npcSpec.trainerProfile) }`.
- `playerFacts` (player only; global `[]`): hash of `{ zoneId, party: [{species, level}], badges,
  pokedexCaught, stats, craftHistory: top 5 {itemId, count}, advancements: last 5 titles,
  partyStatus, companionsPresent: [{name, minutes}], alliedHelpers: names, relationshipBucket }`.
  `relationshipBucket` uses the existing bond labels: `trusted friend` (≥6), `friendly` (≥3),
  `acquaintance` (≥1), `wary` (≤-2), otherwise `stranger`.

### Engine integration (`story/gse/src/engine/story-engine.ts`)

- Construct one `DialogueCache` (new `DialogueCache(db, llm.config.dialogueCache)`) and, right after,
  call `this.dialogueCache.reconcileNpcSchemas(this.castMap.values())` so a changed or removed NPC
  schema dumps that NPC's cached responses at startup.
- In `handleNpcTurnSerial`, after the existing guards and `conv` bookkeeping and inside
  `responderPool.run`, build `microContext` as today, then:
  1. plan = cache enabled ? `buildDialogueCachePlan(microContext, { worldId: this.worldId, caseId: caseId ?? null, playerId: player.playerId })` : null.
  2. If plan and `cache.lookup(plan)` hits: use cached output as `output`, `source = "cache"`, skip
     `runMicro`/review/hydration/guard/feedback (approved commands/deltas stay empty).
  3. On miss: if plan scope is global call `runMicro(neutralizeMicroContextForGlobal(microContext), ...)`,
     otherwise call as today. After review/guard/feedback, if `source === "llm"` and plan and
     `isCacheableResponderOutput(output, rejected.length)` then `cache.store(plan, output)`.
  4. Apply the existing transaction with `output.memoryNote` / `output.relationshipDelta` for both
     fresh and cached turns; emit `source: "cache"` audit on hits instead of `"micro"`.
- `EngineAuditEntry.source` union adds `"cache"`.
- `statusSnapshot()` adds `dialogueCache: this.dialogueCache.stats(this.llm.config.micro.provider)`.

## Phases

### Phase 1 — DB, config, cache module (parallel, ~1 d)
- A: `memory/database.ts` table + methods (including `npc_schema_hash` + `reconcileDialogueCacheNpcSchemas`); `llm/config.ts` `DialogueCacheConfig` + env parse.
- B: new `engine/dialogue-cache.ts` with the contract above (keys, providers, neutralizer, payload
  schema, `npcSchemaHash` + `reconcileNpcSchemas`, `DialogueCache` class).
- Acceptance: gse typecheck; unit-level reasoning against contract; no engine changes yet.

### Phase 2 — Engine integration + tests (parallel, ~1 d)
- C: wire cache into `handleNpcTurnSerial`, audit source, `statusSnapshot()`.
- D: new `dialogue-cache.test.ts` covering all success gates using stubbed live micro provider.
- Depends on Phase 1 contracts.

### Phase 3 — Docs + verification (~0.5 d)
- Update `story/README.md` cache env paragraph; plan status line; opinions record row already in
  plan commit. Run typecheck, gse tests, gse build, story + root Gradle compile, link check.

## Deferred (explicit)

- Prompt-cache (`cache_control`) support at the provider layer — separate from response caching.
- Cross-world/global sharing beyond the current world DB — unnecessary; DB is per world.
- Cache for macro director outputs — out of scope (micro only).
- Per-pack cache toggles/schema fields — env knobs are enough for now.

## Regen-condition audit (post-implementation)

Audit performed against `buildMicroBaseMessages`, `buildMicroRefineMessages`, `buildActionReviewMessages`,
`buildActionFeedbackMessages`, and the engine's live-mode context construction
(`handleNpcTurnSerial`: `remote` strips memory/chronicle/world facts, aliases the player, and maps
input/choiceId to a topic). Every exposed input either has a provider or an explicit reason.

| Exposed input | Regen handling | Notes |
| --- | --- | --- |
| Pack manifest, canon, tone/dialogue bounds, cast, zones, leads, plot nodes, shops, capability config | `pack` provider hashes the whole pack | Any pack edit changes the key; no stale prompt bytes. |
| NPC cast-member schema (persona, speech style, knowledge, agenda, profile, appearance) | `npcSchemaHash` stored per row + startup `reconcileNpcSchemas`; also covered by pack hash | D32 dumps changed/removed NPC rows on engine startup. |
| World / case / player identity | `scope` provider (`worldId`, `caseId`, `scope`, `playerId` for player scope) | Global entries null `playerId` and stay case-scoped. |
| Input kind, choiceId, free text | `input` provider | Live remote mode shows the model the sanitized topic/choiceId, so the key matches the model-visible input; raw text is not exposed to the model. |
| Conversation turn / wrap-up instructions | **`conversationPhase` provider (audit fix)** | Raw turn number excluded so repeated normal turns hit; penultimate/last phases get separate keys so wrap-up reply (`endConversation` etc.) is never replayed mid-conversation (and vice versa). |
| NPC state: zone, mood, agenda, beliefs; shop/trainer flags | `npc`, `npcFlags`, plus pack hash | Relationship map is consumed via `relationship` below. |
| Active plot nodes, world facts | `storyState` provider | World facts are empty for live remote prompts (stripped) but included for player scope for future local providers. |
| Capabilities catalog (id, description, parameters, whenToUse, requires) | `capabilities` provider hashes sorted catalog | Offered actions also filter on `partyStatus` and NPC flags, which are keyed. |
| Offered leads | `leads` provider (player scope) | Global entries carry `[]`; lead choices are appended fresh on emit after a hit. |
| Player profile: zone, party species+level, badges, pokedexCaught, stats, craft top 5, advancements last 5, partyStatus, companions name+minutes, allied helpers | `playerFacts` provider hash | Matches the fields the micro base prompt renders (plus `relationshipBucket`). |
| Relationship value | `relationshipBucket` label | Base prompt also prints the raw number; bucket thresholds match `formatBondLabel`, refine uses only the label. Accepted approximation: including the raw number would defeat reuse because relationship rises on hits; responses do not vocalize the number. |
| NPC memory, chronicle, world facts text | Excluded by D26 | While caching is active the provider is live/remote, and `handleNpcTurnSerial` sets these arrays to `[]` before `runMicro`, so the cached prompt never contains them; mock mode is uncached. |
| Turn counter | Excluded (see `conversationPhase`) | Only coarse phase matters for prompt instructions. |
| Micro provider/model/temperature/refine config | Not in the signature | Changing model config reuses existing text (still valid in-world; voice may differ). Add a provider if model-change invalidation is wanted later. |

Other audit notes:

- **Token accounting on hits**: hits skip `runMicro` entirely, so no provider call, `llm_usage` row or
  budget counter changes, yet the turn counter increments/force-closes as usual. Memory notes for a
  cache key already recorded this conversation (or identical to the latest note) are not duplicated,
  keeping future context compact; tests assert zero token spend across cached turns.
- **Global signature matches global prompt**: the plan for a global entry is now collected from the
  neutralized context (same object passed to `runMicro`), so the key and the prompt see identical
  inputs; global greetings/farewells intentionally omit memory/personalization and lead choices are
  appended per player after the hit.
- **Budget guard precedes lookup**: an exhausted daily micro budget returns the deterministic refusal
  before the cache lookup, so cached (zero-cost) replies are not served while the budget is blocked.
  This is not a missed-regen gap; serving cache hits past budget could be a later optimization.
- **Global neutral party status**: `partyStatus` is neutral `"unknown"` in global prompts (generic
  `party:nonempty` capabilities remain offered), so a cached global greeting could suggest a
  party-related choice to a player with none; engine guards still reject the action. If this is
  observed in play, sanitize global choices or include party status in the global key.
- Tests cover key invalidation for every provider, phase separation, exclusion of memory/chronicle/raw
  turn, global privacy/neutralization, side-effect turns not cached, flow preservation, eviction,
  persistence, mock/disable bypass, and NPC schema dump.

## Risks / notes

- Provider fallbacks (`source: "mock"` on live failure) must not be cached or a canned fallback
  would stick; guarded by the `source === "llm"` store rule.
- Global greeting/farewell caches use a neutralized prompt, so they will be plainer than a live
  personalized line by design; per-player dialogues retain personalization.
- Memory/chronicle text and the raw turn counter are excluded from the signature per D26 (coarse
  conversation phase is included); replies may be generic rather than referencing the latest
  memory, but story-state providers still invalidate on node, fact, mood, lead, party,
  relationship-bucket, capability, phase or pack/NPC-schema changes.

## Next action
Done on this branch; run the verification commands above and commit/push when approved.
