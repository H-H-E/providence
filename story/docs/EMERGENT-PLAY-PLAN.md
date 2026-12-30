# Emergent play + Done/To-do Journal — plan

Status: agreed with the user (grilling round, 2026-12-29). **Implemented on this branch**:
69 TS tests green (incl. `emergent.test.ts`), typecheck/build clean, story + root compile green,
wayhouse audit prompt budget 2276/4000. Builds on [ADDITIVE-STORY-PLAN.md](ADDITIVE-STORY-PLAN.md).
Branch `john/gse-merged-enhanced`.

## Problem

1. The Journal screen exists (`J`, `/pvs journal`) with Quests / Cast & Bonds / Chronicle,
   but has no "what I've done" data — `core:journal_sync` only carries active objectives and
   8 recent chronicle lines.
2. The story agent only sees individuals and `nearbyPlayerIds` for overhearing. It cannot
   notice players who team up on their own, and the engine has no notion of helpers.
3. There is nothing stopping a story output from moving/removing an NPC or changing map
   settings while players are around it, and no cap on world-affecting outputs per case.

## Decisions (from grilling)

| # | Decision |
| --- | --- |
| D11 | Journal default tab is a **To do / Done** list: active objectives on top, completed objectives + resolved beat/outcome summaries below. Cast & Bonds and Chronicle stay as secondary tabs. |
| D12 | Done entries are **case-wide**: completed objectives and resolved beats for the group, stored per case, shown to every member. |
| D13 | **Companions** are detected from sustained co-presence (proximity pings, decayed). The engine surfaces them to the macro + NPC prompts so the agent can lean into emergent teams (acknowledge pairs, offer shared work); it never forces them. Accepting any lead while a companion has an open case **joins the companion's case** (activating the lead node there) instead of opening a new one. |
| D14 | **Allied helpers** (user override): a player who is not a member, is a detected companion of a member, and is currently near that member counts as an **ally, not a member** for co-op predicates (`countPlayers` and tag checks). Allies get no membership, no objectives, no journal/HUD, no done entries. Members trigger/sync everything. |
| D15 | Guardrails for "don't get in the way unless gamebreaking": prompts forbid splitting teams, forcing, teleporting, touching player builds/containers; additive mode suppresses world-mutating commands (`core:npc_spawn`, `core:npc_assign_zone`, `core:npc_despawn`, `core:map_apply_settings`, `core:world_announce`, `shop:set_discount`) while a player is active nearby, rate-caps world-affecting outputs per case per minute, and skips conflicting NPC/zone bindings from another open case — each skip is written to the audit log, never fatal. Existing grant/currency budgets and discount clamps stay. |

## Design contracts

### Journal (`core:journal_sync`)
- DB: `case_done_v1(case_id, seq, kind, title, description, created_at)`.
  On `completeOutcome` in additive mode: append each node objective (`kind: "objective"`)
  then the outcome (`kind: "beat"`, title = outcome label, description = rendered summary).
- `journal_sync` params gain `done: [{kind, title, description}]` (additive in-case only;
  `[]` for ambient players and legacy mode). `objectives` stays the "To do" list.
- Java `JournalScreen` parses `done`, renders the default tab as two sections
  **TO DO** / **DONE**, tab label "Journal" (or "To do / Done"); Cast & Bonds and
  Chronicle remain secondary tabs. Dispatcher descriptor params list `done`.

### Companionship (`core:proximity` event)
- Adapter emits `core:proximity` every ~10s with payload `{pairs: [[a,b], ...], windowSec}`
  for online players within ~16 blocks in the same dimension (one event, no playerId required;
  add `GseClient.sendServerEvent(eventType, payload)` if the current helper requires a player).
  Add `core:proximity` to `CORE_EVENTS`.
- DB: `companionship_v1(adapter_world_id, player_a, player_b, seconds, last_seen_at, near_until)`
  with `a < b`. Engine bumps `seconds` by `windowSec` (clamped) and sets `near_until = now + windowSec*1000`.
  Pairs unseen for 30 min read as 0. Companion threshold: `seconds >= 180`.
- Engine helpers: `companionsOf(playerId)` (name/short id + seconds + near), `isCompanion(a,b)`,
  `isNear(a,b, now?)`, `alliedHelpersOfCase(caseId, now?)` = open-case non-members who are
  companions of a member and near one (a player with an open case of their own is not an ally).
- Prompt surfaces (short, keep the 4000-token audit budget): macro players get `companions`
  names + an emergent-teamwork instruction block; micro prompt gets a "Companions present" /
  "Allied helper present" line + guidance (acknowledge, never force/split, don't give allies objectives).

### Allies (D14)
- When a non-member ally's event updates their tags (zone visit, advancement, craft, etc.),
  the engine also evaluates transitions for each allied case they are helping, using that
  case's predicate context: `countPlayers` counts members + currently-allied helpers with the tag;
  `playerHasTag` uses the helper's own tags. Player-scope facts for an ally read the ally's
  ambient scope. Outcome effects apply to the case (world scope) and to the case's members;
  allies get no membership/journal/HUD/done entries. Sync only members.
- Isolation: a member of another open case is not an ally; tests must prove no cross-case leak.

### Case alignment on lead acceptance (D13)
`acceptLead(player, leadId)` with no open case:
1. If a detected companion (companionship >= threshold) is a member of an open case in this
   adapter world, join that companion's case (highest co-presence wins) and activate the
   lead's node there if not already active/completed.
2. Else keep the existing same-lead case join.
3. Else create a new case as today.

### Guardrails (D15)
- Schema: optional `bounds.emergent { activeWindowSec=120, maxWorldOpsPerMinute=6, conflictGuard=true }`.
- Engine tracks per-player recent activity `{zoneId, at}` from event timestamps.
- World-mutating ops (`core:npc_spawn`, `core:npc_assign_zone`, `core:npc_despawn`,
  `core:map_apply_settings`, `core:world_announce`, `shop:set_discount`) from LLM commands or
  outcome actions in additive mode are: suppressed if an active player is in the target/current
  NPC zone (map settings: any active player); skipped if a per-case rolling-60s rate cap is hit;
  skipped if another open case has bound the same NPC actor to a different zone where its players
  are active (`case_npc_zone_v1(case_id, actor_id, zone_id, updated_at)`). Every skip is an
  audit entry; grant/currency budgets and discount clamps stay; legacy council behaviour unchanged.
- Prompt rules in macro + micro: never split/force/teleport/lock players or touch builds/containers;
  don't retry skipped world actions.

## Acceptance tests

`emergent.test.ts` (TS) + existing suites (60) stay green:
- done list: solo completion records objective + beat in `journal_sync.done`; next To do objective remains.
- companions: proximity pings below threshold → none; at/above → macro prompt lists companion name and micro prompt line.
- alignment: companion accepts a different lead → joins the existing case; non-companion creates their own.
- allies: ally's zone visit completes a `countPlayers >= 2` outcome for the member's case; ally has no membership/journal/done; member of another case is not counted.
- guardrails: nearby-activity suppression, per-case rate cap, cross-case NPC zone conflict, each audited; legacy council tests unchanged.

Java: proximity tick compiles, dispatcher advertises `core:proximity` + journal `done`, JournalScreen renders To do/Done default tab; `./gradlew -p story compileJava` green.

## Workstreams (parallel)

1. **TS engine** — journal done storage/payload, companionship ledger, ally evaluation, lead alignment, guardrails + schema + prompts + tests.
2. **Java adapter/UI** — proximity ping, dispatcher journal/proximity metadata, JournalScreen To do/Done default tab; compile.
3. **Docs** — DESIGN.md journal spec, README addendum, plan status (after the two streams land).
