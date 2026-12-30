# Token efficiency + monitoring — plan

Status: agreed design from grilling rounds 1–2 (2026-12-29). **Implemented on this branch**:
85 TS tests green (incl. `token-efficiency.test.ts`), typecheck/build clean; Wayhouse audit prompt
estimate macro 929 / micro 966 / total 1895 (was 1375/901/2276), macro user payload 348–531 tokens
under the 700-token budget; story + root compile green.
Branch: `john/bean-counting` (off `john/gse-merged-enhanced` 2ae000f).
Companion: [ADDITIVE-STORY-PLAN.md](ADDITIVE-STORY-PLAN.md) (D1–D10) and
[EMERGENT-PLAY-PLAN.md](EMERGENT-PLAY-PLAN.md) (D11–D15). Decisions below continue at D16.
Not a rewrite of either plan.

## Direction

- Bound interactor (micro/NPC responder) overuse with a **per-conversation turn limit** and a
  **global interactor token limit**; do not add a hard per-player daily quota. Per-player usage
  is still accounted and reported for monitoring.
- NPCs drop irrelevant conversations and are unwilling to have long conversations: deterministic
  server-side filtering + prompt rules, 6-turn hard cap, deterministic close.
- Keep the existing privacy invariant strict: remote providers never receive NPC memory,
  chronicle, world facts, raw free text, names or UUIDs. Remote interactor active window stays
  the current turn only (sanitized topic keyword).
- Cut director (macro) context to a compact snapshot + a small active chronicle window + a
  trigger-gated RAG top-up under a hard user-payload token budget; full history stays in SQLite.
- Always record every real provider call (slot, purpose, attribution, tokens, latency, ok) in
  SQLite + structured logs; expose via `audit world`, `statusSnapshot()` and a `usage` CLI command.
- Offline/mock providers remain free (no network, no budget/usage consumption); classic root mod
  and additive Story behavior stay intact.

## Decisions locked in grilling

| # | Decision |
| --- | --- |
| D16 | **No hard per-player quota** (user override). Overuse is limited by a per-conversation turn cap — hard cap **6 micro turns per conversation** (`bounds.dialogue.maxTurnsPerConversation`, default 6, range 1–12). The opening `npc.interact` counts as turn 1; lead acceptance, `dialogue.close` and deterministic dismissal count rules below. Prompt tells the NPC to wrap up on the penultimate turn and require `endConversation: true` on the last; if the model does not end, the engine deterministically closes and releases the lock. No separate cooldown. Per-player usage is recorded for monitoring only. |
| D17 | **Global interactor token limit**: `GSE_DAILY_TOKENS` default **150,000 tokens/UTC day**, enforced on micro-slot calls only (`micro_base`, `micro_refine`, `action_feedback`). The existing `GSE_DAILY_CALLS` (default 100) global call cap stays as the safety net covering all slots. When exhausted (or next call would exceed): deterministic in-character refusal + close, **no model call**; mid-turn secondary calls (refine/review/feedback) are skipped if the budget runs out; macro skips the network call and uses the MockDirector fallback. Blocks are counted. |
| D18 | **Irrelevant conversations**: hybrid deterministic pre-filter + model prompt rule. Deterministic filter (no model call, short in-character dismissal, counts as a turn, no NPC memory write): empty input, free text over `bounds.dialogue.maxFreeTextLength` (default 240), symbol-only/no letters-digits, spam/repeated characters or words, URLs/links, and meta/OOC/jailbreak/LLM/real-world prompts. Prompt rule lets the model dismiss off-topic/spam/OOC input with a brief refusal and `endConversation: true`. Normal in-world small talk stays allowed within the turn cap. Dropped turns are not persisted to `npc_memory` and are excluded from active context. |
| D19 | **Deterministic goodbye shortcut**: a dialogue choice with id `goodbye` closes deterministically with a short in-character line, no model call and no memory write (`dialogue_close` reason `goodbye`). |
| D20 | **Interactor privacy stays strict**: remote prompts send no NPC memory, chronicle, world facts or raw free text (current sanitized topic keyword only); active window = current turn + turn counter. |
| D21 | **Director context split**: active window = compact current world/NPC/player snapshot + last **4** case chronicle summaries; memory = full chronicle, NPC memory, audit stay in SQLite and are never sent; RAG = `HybridRetriever` top **3** older case chronicle entries matching the trigger, included only when non-empty; hard **700 estimated-token macro user-payload budget** with priority trimming (RAG first, then oldest window lines; never current state). Macro `allowedCapabilities` lists only `core:world_announce` (the only proposed command `runMacroNow` consumes) and is empty in additive mode; macro player summaries drop pokedex/craft/advancements/badges (micro keeps the full profile); completed node ids are clipped to the last 8. |
| D22 | **Monitoring surfaces**: SQLite `llm_usage` table, structured console log lines (no names/raw chat), a usage section in `audit world`, today's counters in `engine.statusSnapshot()`, and a dedicated `node dist/cli.js usage --db <sqlite> [--day YYYY-MM-DD] [--json]` command. |
| D23 | **Config placement**: conversation behavior knobs in pack `bounds.dialogue` (`maxTurnsPerConversation` default 6, range 1–12; `maxFreeTextLength` default 240, range 40–1000); global spend caps in env (`GSE_DAILY_TOKENS`, `GSE_DAILY_CALLS`). |

## Success gates (testable)

1. **Turn-cap gate** — a 6th successful model turn with `endConversation: false` is closed by the
   engine with `dialogue_close` reason `conversation_limit`; a 7th input in the same conversation
   gets the deterministic closing line with **zero** provider calls; a `dialogue.close`, lead
   acceptance, or explicit goodbye resets the counter; `maxTurnsPerConversation` from the pack is honored.
2. **Irrelevance gate** — each deterministic filter category returns a dismissal
   `core:dialogue_update` with zero provider calls and zero new `npc_memory` rows; it increments
   the turn counter; normal in-world free text still reaches the model; the micro system prompt
   includes the dismissal rule.
3. **Goodbye gate** — a `goodbye` choice emits `dialogue_update` + `dialogue_close` reason
   `goodbye`, zero provider calls and zero new `npc_memory` rows.
4. **Token-budget gate** — with a low `GSE_DAILY_TOKENS` (or a pre-filled budget counter), a
   micro turn gets the deterministic refusal + close with zero provider calls and a `blocked`
   counter; a mid-turn refine/review/feedback call does not fire past the limit; macro falls back
   to mock without network; usage rows are recorded with `player_id`/`case_id` attribution.
5. **Telemetry gate** — fake OpenAI/Anthropic/Gemini HTTP responses capture real usage numbers
   (`prompt_tokens`/`completion_tokens`, `input_tokens`/`output_tokens`, `usageMetadata`);
   missing usage falls back to `ceil(chars/4)` with `estimated=1`; one `llm_usage` row per real
   call; `audit world` and `cli usage` render totals by day/slot/purpose/model and per player;
   `statusSnapshot()` reports today's calls, interactor tokens, limits and blocks; logs contain no
   names or chat text.
6. **Director context gate** — `buildMacroMessages` on Wayhouse produces a user payload ≤ 700
   estimated tokens; `recentChronicle` carries at most the last 4 case entries; RAG adds only
   non-empty trigger-relevant older entries (≤3) and is trimmed first when over budget, then
   oldest window lines; `allowedCapabilities` contains only `core:world_announce` when supplied,
   `[]` in additive engine runs; players carry no `recentlyCrafted`/`advancements`/`pokedexCaught`
   in macro; `completedNodeIds` ≤ 8; micro prompt keeps the full player profile and existing
   companion/allied-helper lines.
7. **Privacy gate** — with a real (non-mock) provider config, the micro prompt contains no NPC
   memory contents, chronicle summaries, world facts, player name, or raw free text. Existing
   `additive`, `emergent`, `shops`, `sensors`, `audit`, `recipes`, `council`, `generic-seams` suites
   stay green; `pnpm --dir story/gse run typecheck`, `test`, `build`, story and root
   `./gradlew compileJava` stay green.

## Baseline (audit recap)

- `story/gse/src/llm/provider.ts`: `request()` enforces one global daily call counter
  (`director:${day}`, key `calls`, `GSE_DAILY_CALLS` default 100) for every real call; provider
  response `usage`/`usageMetadata` is discarded (callJsonModel returns content only). `runMicro`
  base max_tokens 420; optional second refine call (220) when `microRefine` and no proposed
  commands; `reviewNpcActions` uses the macro slot (400 tokens); `respondToActionFeedback` uses
  the micro slot (220). Mock providers bypass `request()` entirely.
- `story/gse/src/engine/story-engine.ts`: conversation lock is per NPC (90s idle) only; no turn
  counter or cap. Remote micro context (lines ~1653–1678) strips memory, chronicle, world facts
  and replaces raw input with a keyword topic (`intent()`), so relevance must be decided
  server-side. Micro prompt still includes up to 5 memory notes and all non-canon world facts in
  local mode; `searchNpcMemory` returns 8 rows and prompt takes the first 5.
- `story/gse/src/llm/prompts.ts` + audit: Wayhouse empty-state prompt estimate is macro 1,375
  (system 580 + user 808) and micro 901 (system 600 + user 299), total 2,276/4,000. Macro user
  payload is 1,819 chars (~450 tokens) of `allowedCapabilities` for 20 capabilities, while
  `runMacroNow` only consumes `core:world_announce` (and additive mode blocks that); macro
  `chronicle` is always `[]`; macro players include party, pokedex, stats, 5 craft entries and 5
  advancements; `HybridRetriever.searchChronicle` already provides case-scoped FTS+recency RAG.
- `story/gse/src/memory/database.ts`: `budget_counters(bucket, key, count, updated_at)` exists;
  `npc_memory` + FTS and `chronicle` + FTS exist; no `llm_usage` table. `auditWorldDatabase`
  reads cases/facts/chronicle/budgets; `statusSnapshot()` reports engine counts and audit tail.
- Existing tests `sensors.test.ts` assert macro player `recentlyCrafted`/`advancements`
  (intentional change: micro keeps them, macro drops them); `generic-seams.test.ts` expects the
  exact `- core:world_announce — Announce something.` line in `allowedCapabilities` (kept).

## Design contracts

### Telemetry (`llm_usage`)
- Table: `llm_usage(id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER, day TEXT,
  slot TEXT, purpose TEXT, provider TEXT, model TEXT, player_id TEXT, case_id TEXT,
  input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, estimated INTEGER,
  duration_ms INTEGER, ok INTEGER)`; indexes on `(day)`, `(day, player_id)`, `(day, slot)`.
- Slots: `macro | micro`. Purposes: `macro | adapt_campaign | micro_base | micro_refine |
  action_review | action_feedback`.
- Attribution: engine passes `{ playerId, caseId }` to `runMicro`, `reviewNpcActions`,
  `respondToActionFeedback`; `runMacro` passes `{ caseId }`. `adaptCampaign` has no attribution.
- Token capture: real provider `usage` parsed (OpenAI `prompt_tokens`/`completion_tokens`/`total_tokens`,
  Anthropic `input_tokens`/`output_tokens`, Gemini `usageMetadata.promptTokenCount`/
  `candidatesTokenCount`/`totalTokenCount`); fallback estimate `ceil(chars/4)` on system+user
  (input) and content (output), `estimated=1` if any part missing. Failed HTTP attempts record
  `ok=0` with zero tokens; successful HTTP calls record usage even if JSON validation later fails.
- Budgets: global call bucket `director:${day}` key `calls` (all real calls, unchanged); interactor
  token bucket `interactor:${day}` keys `tokens` (incremented by total_tokens on micro-slot
  success) and `blocked` (incremented when a turn is refused for budget/turn limit/irrelevance? —
  `blocked` counts budget blocks only; keep it budget-specific). `LlmClient.canRunMicro()` checks
  call cap and micro token cap; `request()` re-checks synchronously and throws `LlmBudgetError`
  with `kind: "calls" | "tokens"`.
- Logs: one line per real call, e.g.
  `[gse:llm] slot=micro purpose=micro_base model=gpt-4.1-mini player=<id|-> in=850 out=120 total=970 est=0 ms=412 ok=1`
  (never names or chat text). Summary report via DB/CLI.

### Monitoring surfaces
- `GseDatabase.recordLlmUsage(...)`, `llmUsageSummary(day?)`, `recentLlmUsage(...)` (tests/debug).
- `engine.statusSnapshot()` gains `llmUsage: { day, calls, callLimit, interactorTokens,
  tokenLimit, blocked }`.
- `auditWorldDatabase(dbPath)` gains `llmUsage` summary (tables: totals, byDay, bySlot,
  byPurpose, byModel, byPlayer, blocks) and `renderWorldAuditText` prints usage lines.
- CLI: `node dist/cli.js usage --db <sqlite> [--day YYYY-MM-DD] [--json]`; text output prints
  totals, by-day, by-slot/purpose/model, per-player rows (`playerId: calls=x tokens=y`), and budget
  blocks; `--json` prints the report object. Update usage/help text.

### Conversation behavior
- `bounds.dialogue` adds `maxTurnsPerConversation` (int 1–12, default 6) and
  `maxFreeTextLength` (int 40–1000, default 240). Engine helpers default when `dialogue` absent.
- Conversation state in `StoryEngine`: map keyed by NPC lock key → `{ playerId, turns, lastAt }`;
  reset on new holder, idle gap > 90s, `dialogue.close`, conversation end, lead acceptance, and
  player leave. Only opening `npc.interact`, non-lead `dialogue.choice` and `dialogue.free_text`
  consume turns; deterministic dismissals count; goodbye/lead/close do not.
- Gates in `handleNpcTurnSerial` (after lock acquisition, before any model work):
  1. `choiceId === "goodbye"` → deterministic close (reason `goodbye`), release lock, clear turns.
  2. budget exhausted (`!llm.canRunMicro()`, real micro provider only) → count `blocked`,
     dismiss line + close (reason `interactor_budget`), release lock, clear turns, audit.
  3. `turnNumber > maxTurns` → deterministic close (reason `conversation_limit`), release lock,
     clear turns, audit.
  4. deterministic irrelevant input → count turn; dismissal update
     (`tone: "wary"`, choices `[{ id: "goodbye", label: "Leave them be" }]`,
     `allowFreeText: false`, text `"Let's keep to what matters here."`), no memory, audit; if
     this was the last allowed turn, close with reason `conversation_limit`.
  5. model turn: pass `conversationTurn`/`maxConversationTurns` into `MicroPromptContext`; if
     `turnNumber >= maxTurns` force close with reason `conversation_limit` after delivering the
     reply. Catch `LlmBudgetError` around `runMicro` → same deterministic budget refusal + close.
- Deterministic lines: budget `"I haven't got more to say right now. Come back later."`;
  turn cap `"That's enough talk for now. We'll pick it up another time."`; goodbye
  `"See you around."`. All deterministic closes emit `core:dialogue_update` (choices [],
  allowFreeText false, shop meta when applicable) then `core:dialogue_close`, write no memory,
  no relationship/state deltas.
- Irrelevance filter (engine helper, pure/testable): skip `interact`; trim; empty → `empty`;
  length > maxFreeTextLength → `too_long`; no `[\p{L}\p{N}]` → `symbols`; repeated char/word
  spam patterns → `spam`; URL/www → `link`; case-insensitive meta/OOC/jailbreak/LLM/real-world
  phrase list → `meta`. Choice labels are filtered the same way.
- Prompt additions: system rule about staying brief, dismissing off-topic/spam/meta/OOC input
  with `endConversation: true`, never answering it; user line `Conversation turn: X/Y` plus
  wrap-up hint on penultimate (`Next turn is the last — start wrapping up now.`) and mandatory
  close on last (`This is the last turn: keep it short, wrap up, and set endConversation to true
  with choices: [].`), otherwise `You are not here for a long conversation; keep it brief.`
- Privacy unchanged: remote micro context keeps `npcMemory: []`, `chronicle: []`,
  `worldFacts: []`, `playerInput: topic`, `choiceId: topic`; local mode keeps existing memory/
  chronicle/worldFacts behavior (fix prompt to use most recent/relevant memory rows, cap 5).

### Director context
- `buildMacroMessages` user payload:
  `{ story, act, trigger, escalationDirective, zones, declaredState (mutable only), canonFacts,
  activeNodes (compact), completedNodeIds (last ≤8), worldFacts, npcs [{npcId,zoneId,movementMode,
  agenda,mood}], players [{playerId, zoneId, companions, party: "Species LvN"[], stats? (top 8
  sorted keys)}], recentChronicle: string[] (≤4), retrievedChronicle?: string[] (only when
  non-empty, ≤3), allowedCapabilities }`.
- `MacroPromptContext` adds optional `retrievedChronicle?: string[]`; `chronicle` is the active
  window. Engine `runMacroNow` fetches last 4 case chronicle rows (ambient `null` scope in
  additive mode) and queries `HybridRetriever.searchChronicle` with trigger + active node titles
  (limit 5, case-scoped), excluding window ids, taking ≤3 summaries; passes filtered
  capabilities `[]` in additive mode and only `core:world_announce` otherwise.
- Hard trimming inside `buildMacroMessages`: estimate user JSON tokens as `ceil(length/4)`;
  while over 700 remove in order: `retrievedChronicle`, oldest `recentChronicle` entries,
  player `stats`, then clip player party/active node summaries if still over; never drop
  `worldFacts`, `activeNodes` core fields, `npcs`, or declared state.
- Audit prompt estimate uses the same compact builder; keep the 4000-token pack budget warning.

## Phases

### Phase 1 — Telemetry, budgets, monitoring (~0.5–1 d)
- DB `llm_usage` schema/methods/summary; `LlmConfig.dailyTokenLimit` (`GSE_DAILY_TOKENS`,
  default 150000); provider usage capture + `LlmBudgetError` + recording + structured logs +
  micro-slot token metering; engine attribution args and pre-check/catch; `statusSnapshot()`
  counters; audit world usage summary + `audit usage`/`usage` CLI command; tests with fake
  fetch for OpenAI/Anthropic/Gemini usage and budget exhaustion.
- Acceptance: gates 4–5; existing suites green.

### Phase 2 — Conversation limits + irrelevance (~0.5–1 d)
- `bounds.dialogue` schema fields; micro prompt turn/dismissal rules; engine conversation turn
  map, deterministic goodbye/budget/turn-cap/dismissal paths, forced close at cap, memory
  no-write on dropped turns; tests for gates 1–3 and privacy gate.
- Acceptance: gates 1–3, 7; existing suites green.

### Phase 3 — Director context optimization (~0.5 d)
- Compact macro payload + active window + RAG wiring + 700-token trim + additive capability
  filtering + compact player summaries; update audit prompt estimate; update `sensors.test.ts`
  expectations for macro vs micro profile fields; tests for gate 6.
- Acceptance: gate 6; all suites green.

### Phase 4 — Docs + verification (~0.25 d)
- README Story model-call section (env vars, turn cap, usage CLI), plan status update, opinions
  record if any new view; `pnpm --dir story/gse run typecheck`, `test`, `build`;
  `./gradlew -p story compileJava`; root `./gradlew compileJava`; `git diff --check`.
- Acceptance: every gate above verified; report separate simulation/mock-http/GameTest evidence.

## Deferred (explicit)
- Hard per-player daily quota — user chose per-conversation turn cap + global interactor token
  limit instead; per-player usage is monitoring only.
- Dollar cost estimation/model pricing table — tokens and calls only for now.
- Sending sanitized memory summaries to remote interactors — privacy stays strict per D20.
- Prompt caching, provider batch APIs, embedding generation for RAG — existing FTS+recency RAG
  and optional embeddings table stay.
- In-game `/pvs usage` command — CLI/DB/log/status surfaces only.
- Caching repeated `(npc, choiceId)` responses or deterministic opening greetings — only the
  explicit `goodbye` shortcut is in scope.
- Pruning old `npc_memory` rows / summarizing old conversations — dropped turns are not stored;
  existing rows stay.

## Risks / notes
- Remote privacy: never move memory/free text into remote prompts; keep a regression test.
- Budget counters increment before calls (calls) and after responses (tokens); concurrent
  responders are bounded by `ResponderPool`; the engine pre-check is best-effort and the
  provider guard catches mid-turn exhaustion (secondary calls skip; base rejects deterministically).
- `mock` providers must remain free and leave budgets untouched; tests exercising budget/usage
  must use a real-provider config with fake `fetch` or pre-filled DB counters.
- Macro trimming must drop only window/RAG/cosmetic fields, never current state; keep the
  priority order tested.
- `sensors.test.ts` intentionally changes for macro profile fields; micro keeps the full profile.

## Next action
Phases 1–4 implemented and verified on `john/bean-counting`; no open work items.
