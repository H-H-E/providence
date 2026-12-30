# Providence Story — additive mode plan

Status: agreed design from grilling rounds 1–2; Phases 0–9 implemented on this branch
(roadmap rewrite, council retired from default, auto-enrol on join, case-scoped state,
leads + Wayhouse default pack, shops/economy/shopkeepers restored, descriptor-driven prompts,
generic player stats + extensions, event→fact bindings, mod bridges + recipe compiler +
audit tooling; 60 TS tests + story/root compile green). Open items: Phase 6 mod queries
(core:item_count/block_count) deferred; Farmer's Delight had no public API so it relies on
core item/block events; KubeJS 1.21.1 rejects recipe stages (stages compile as comments);
large world-mutation co-op requirement left open as agreed.
Branch: `john/gse-merged-enhanced` (off `origin/main` 45cb24b).
Companion: `docs/ROADMAP.md` is rewritten in Phase 0 to match this plan. The earlier
integration draft (`~/.gemini/antigravity/scratch/providence-gse/docs/INTEGRATIONS-PLAN.md`)
is re-homed and folded in from Phase 5.

## Direction

Providence Story becomes an **optional, additive layer** on a server: ambient NPCs and leads
that players can engage with through conversation, with quests/plot driven by authored GSE
plot nodes, facts, events and NPCs. Optional applies to Story as a module, not to the player
experience: ignoring Story is not a neutral choice — the story adds content and interleaves
with the world, so ignoring it gives a player a worse experience. Story is the foreground;
the mod and technical infrastructure are background. It must never become the core
interaction surface:

- No votes, ballots, reserved roles, pairings, sealed phases, quorums, timers or waiting rooms.
- Classic Providence (`/pv`, root mod) is untouched as a system.
- NPCs are a large surface, but the mod should strive to let the gameplay-altering mods be the
  main gameplay. Story stays in the foreground without making Minecraft into dialogue-box hell
  or cookie clicker.
- No opt-out (revised 2026-12-29): `/pvs leave` is not registered, so players cannot mute Story;
  classic `/pv` play and `/pv leave` are untouched.
- Guidance comes from NPCs, the Journal and a one-line HUD — never auto-toasts, teleports,
  forced invites, broadcasts about leads, or grind gates.
- **Co-op is preferred, not required**: every normal beat is completable solo via an alternate
  route; the co-op path is much shorter/cheaper (preferred), never the only option, never
  blocking. A designated large world-mutation beat may be the one exception (kept open, not
  implemented).

## Decisions locked in grilling

| # | Decision |
| --- | --- |
| D1 | Ambient NPCs + conversation opt-in; no opt-out (revised 2026-12-29: `/pvs leave` is deregistered); a player who never talks to an NPC never contributes. |
| D2 | Retire council (4 seats, fixed pair meetings, sealed ballots, `council_resolved`) from default Story. No votes of any kind in Story. Classic `/pv` councils untouched. `switchyard.yaml` + `campaigns/` stay only as a legacy pack. |
| D3 | Bring back **shops + NPC shopkeepers + economy + item/currency rewards** now (the only lost-GSE feature pulled forward this round). |
| D4 | Rewrite ROADMAP.md to the additive GSE model; keep its goals and acceptance gates; add additive/anti-chore gates; mark Switchyard legacy. |
| D5 | Dependency model: co-op is preferred and can be strictly better; every normal beat soloable via alternate route; co-op MAY be required only for designated large world-mutation beats (kept open, not implemented); never quorum/blocking. |
| D6 | Event flow: **auto-enroll on player join** (the `participates` gate goes away as an entry requirement); opt-in is in-fiction; no opt-out — `/pvs leave` is deregistered (revised 2026-12-29); `/pvs join` stays registered as a manual re-enable (normally unnecessary). |
| D7 | **Case-scoped state**: case/group is the unit of plot, world facts, NPC context (state/memory/relationships), objectives and budgets. Join cases freely; one active case per player; parallel cases per world allowed. |
| D8 | Guidance: talk → accept lead in dialogue → Journal + one-line HUD tracking; silent decline; no auto-HUD, no broadcasts, no timers. Objectives complete via facts from events (zone, item held/show, advancement, craft, dialogue choice, shop purchase). |
| D9 | Add a new small additive demo pack as the CLI default; Switchyard + campaigns move to `story/packs/legacy/`. |
| D10 | One plan: this shift first, then genericization → sensor spine → mod bridges → KubeJS → audit. |

## Success gates (testable)

1. **Additive gate** — with no dialogue interaction: no HUD change, no journal entries, no chats,
   no state changes, no commands required. Classic `/pv` and vanilla play are unaffected.
2. **Soloable gate** — for every normal beat in the default pack, a single player can finish
   the case using an alternate route (NPC, item, or `any` precondition). No normal beat requires
   another player; a designated large world-mutation beat may (see gate 3).
3. **Co-op-preferred gate** — with a second player the same beat is strictly cheaper/shorter
   (or unlocks an optional outcome); the co-op path is never the only option for a normal beat.
   **Allowed exception:** designated large world-mutation beats may require co-op. Kept open and
   documented, not implemented.
4. **Anti-chore gate** — no mandatory commands, timers, waiting phases, repeat-grind objectives,
   or notifications outside the Journal/one-line HUD.
5. **No-opt-out gate** — `/pvs leave` is not registered; a player who declines a lead gets no
   objective or message; nothing breaks for others, and no player can block a case ending.
6. **Isolation gate** — two groups using the same NPC in one world see separate facts, journals,
   NPC memory, objectives and budgets; a third player switching groups leaks nothing.
7. **ROADMAP gates kept** — pack preview without model/live save; validated LLM-drafted campaign
   with keyless authored fallback; regular party / staggered sessions / public server; modpack
   trial with separate evidence types.

Note: the large-mutation exception above is the only allowed case where a beat may need more
than one player. It stays in the docs so a pack can use it deliberately; nothing implements it yet.

## Baseline (audit recap)

- Base `john/gse` (ff2d0aa) has things this branch lacks: shops/economy (`shops.yaml`, `econ:*`,
  `shop:*`, `core:item_grant`, `ShopScreen`, `ShopManager`/`EconomyService`/`BuiltinEconomy`,
  CobbleDollars bridge, 6 validator codes, grant/currency budgets), simulator + pack CLI
  (`init/validate/graph/simulate`), map datapack tools, 688-line test suite, 48-code validator,
  story-author skill, Docker sidecar, amber-vale reference pack.
- Current `story/` is a council adaptation of GSE: 13 `core:*` capabilities only, one case per
  world (`councils_v1` keyed by world_id), events gated by `/pvs join` (`participates`).
- Already restored this branch: Xaero minimap+world map bridge, one-line HUD, `core:advancement`
  + `core:item_crafted` sensors (capped per-player storage + prompts), `DESIGN.md`, MCPFabric
  in-game validation setup.

## Phases

### Phase 0 — Roadmap rewrite + docs (0.5 d)

Rewrite ROADMAP.md at `docs/ROADMAP.md` (its `../` links already assume that path):
- New "Next release goal": additive Story layer on a server; same build works for a regular
  party, staggered sessions, and multiple groups; classic unchanged.
- Replace council-centric limits with GSE-model limits: single case per world, events gated by
  `/pvs join`, no shops/economy, no generic sensor layer, no preview/validator.
- Keep and reword goals: (1) preview what a pack supports, (2) director-drafted campaigns
  validated at authoring/preview time with keyless fallback, (3) three play styles as regression
  gates (not forced enrolment), (4) modpack trial, decision framework, first contributions,
  after-trial read-only classic bridge.
- Add the additive, anti-chore, soloable and co-op-preferred gates above.
- Mark Switchyard/council as legacy and move its references to `story/packs/legacy/`.

Acceptance: roadmap reads as one coherent additive document; no ballot/sealed-vote language
outside the legacy note; links valid.

### Phase 1 — Retire council from default; auto-enroll; additive gate (1.5–2 d)

- Move `story/packs/switchyard.yaml` → `story/packs/legacy/switchyard.yaml`; `story/campaigns/`
  → `story/packs/legacy/campaigns/`. Update loader/CLI default paths.
- Make `campaign` optional in `StoryEngine`/server/CLI (`startGseServer` accepts a pack without a
  campaign; `--pack` default points at the new demo pack from Phase 3).
- Adapter: auto-enroll on `PlayerLoggedInEvent` before `player.join`; withdraw on logout. Keep the
  `participates` check only for logout (revised 2026-12-29: `/pvs leave` is not registered, so
  there is no opt-out); `/pvs join` stays a manual re-enable (optional).
  Remove `/pvs council ...` subcommands from default build (kept behind legacy pack docs or
  dropped) — classic `/pv` is untouched.
- Delete/relocate `council.test.ts` into legacy tests (reproducible via legacy pack flag).
- Add the additive-gate regression: connect, wait, assert no objectives/HUD/events for an
  unengaged player.

Files: `story/gse/src/cli.ts`, `story/gse/src/server/server.ts`, `story/gse/src/campaigns/*`,
`story/gse/src/engine/story-engine.ts`, `story/gse/src/council.test.ts`,
`story/src/main/java/dev/providence/story/{Providence,Commands}.java`, `story/src/main/java/dev/providence/story/bridge/GseClient.java`.

### Phase 2 — Case-scoped state (3–5 d)

The largest engine change; replaces one-case-per-world (`councils_v1`, single-tenant `worlds`/`facts`).

- Schema: `cases(case_id, world_id, story_id, story_version, act, clock_sec, active_nodes_json,
  completed_nodes_json, node_entered_at_json, escalation_tiers_json, created_at, closed_at)`.
- Scope all state by case: facts (`case:<id>/world`, `case:<id>/player:<playerId>`), NPC state,
  NPC memory/FTS, relationships, budgets, chronicle, objective/journal payloads.
- Membership: a player is in at most one active case; opening/joining via lead acceptance
  (Phase 3); no `/pvs leave` opt-out (revised 2026-12-29); cases close at ending; multiple cases per world.
- Engine: `StoryEngine` carries the active case; transitions, sync, prompts, escalation per case.
- Isolation tests: two groups same NPC; third player switching; no fact/journal/memory/reward leak;
  per-case budgets independent; restart persistence.

Implementation extensions (R5–R7): a `server` scope exists alongside case world/player scopes for shared season facts (credential-free, persistent, seeded on startup); `manifest.progressionMode` now controls case join behaviour (`shared`/`hybrid` join open cases, `per_player` gives each accepting player their own case); per-player outcome progress lives in `case_player_progress_v1` with optional `nodeCompleted: { id, scope }`; and authored node `choices` drive deterministic `core:prompt_choice` prompts without model involvement. See `story/README.md` for the full contract.

Files: `story/gse/src/memory/database.ts`, `story/gse/src/engine/story-engine.ts`,
`story/gse/src/llm/prompts.ts`, `story/gse/src/llm/mock-director.ts`, tests.

### Phase 3 — Leads: conversation opt-in, guidance, demo pack (2–3 d)

- Pack schema: `leads[]` per pack — `{ id, actorId, title, description, nodeId, requires? }`.
  NPC offers a lead during dialogue only; engine presents deterministic accept/decline choices
  (reserved choice ids, not LLM-invented); accept opens/joins a case and activates the lead;
  decline is silent (re-askable).
- Journal/HUD: objectives only for players in a case; one-line HUD unchanged; no lead broadcast,
  no auto-HUD, no timers. NPC prompt gets "offer if asked" notes only.
- Objective completion via facts from events (zone entry, `player.item_shown`, advancement,
  craft, dialogue choice; shop purchase in Phase 4). Co-op shortcut encoded in the pack with
  `any` conditions (e.g. solo path = 2 extra steps; co-op path via shared evidence).
- New default pack `story/packs/<additive-demo>.yaml`: 2–3 NPCs, 2–3 beats, a solo route and a
  preferred co-op shortcut per beat, one NPC shopkeeper (Phase 4), one world fact + per-player
  facts, one example of evidence handoff.
- Tests: additive gate, solo-completion test, co-op-preferred cost/duration test, decline test.

### Phase 4 — Restore shops, NPC shopkeepers, economy (2–3 d)

Port from `ff2d0aa` and adapt to cases:
- Schema: `ShopsConfigSchema`/`shops.yaml` (server + npc shops, item ids, buy/sell, stock,
  `unlockCondition`, `defaultSellRatio`, currency); modular loader + embedded `shops:` for the
  single-file pack.
- Protocol/capabilities: `econ:get_balance`, `econ:grant_currency`, `econ:charge_currency`,
  `shop:sync_catalog`, `shop:open_shop`, `shop:set_discount`, `core:item_grant`.
- Engine: shop staging/sync, item grants, `econ:balance_changed` / `shop:transaction` handlers,
  BoundsGuard budgets (item grants/beat, currency/beat, currency/campaign, price multipliers,
  no negative balance); shop catalog evaluated per case (unlock predicates on case facts);
  budgets scoped to case.
- Adapter/client: `shop/ShopManager`, `econ/{EconomyProvider,BuiltinEconomy,EconomyService}`,
  `compat/cobbledollars/*`, `client/ShopScreen`, shop payloads, keybind `B`, `/pvs shop|balance`
  (additive — never required); NPC shopkeeper reachable by dialogue `shop:open_shop` only when
  asked.
- Validator: restore 6 shop codes (`UNKNOWN_SHOP_NPC`, `DUPLICATE_SHOP*`, `INVALID_ITEM_ID`,
  `SHOP_ARBITRAGE_WARNING`, `UNKNOWN_CAST_SHOP`).
- Tests: port shop/econ/budget cases; arbitrage; case isolation of balances/budgets.

### Phase 5 — Generic seams (descriptor prompt metadata, generic player profile, extensions) (1–2 d)

From the integration plan: capability descriptors carry `whenToUse`/`playerRequires`/`promptParams`;
player model becomes `roster/stats/tags` with adapter-declared labels; Cobblemon-only schema bits
(`trainerProfile`, `maxPokemonLevel`, `cobblemonSpawning`) move under `extensions.cobblemon`;
DB migration. Acceptance: a `core:*`-only pack validates and simulates with no Cobblemon.

### Phase 6 — Sensor spine + event→fact bindings (2–3 d)

Generic events (`item_crafted`, `item_smelted`, `item_picked_up`, `block_placed/broken`,
`entity_killed`, `entity_tamed`, `advancement`, `dimension_entered`, `container_opened`,
`villager_traded`, `item_consumed`) + queries (`core:item_count`, `core:block_count`); declarative
`events:` bindings in `bounds.yaml` (`on/match/set/increment/once/maxTriggers/cooldownSec`,
`$payload` fields) → declared facts + optional chronicle; snapshot routing for mod state.

### Phase 7 — Mod bridges (6–8 d total)

Order: `waystones` (0.5 d) → `irons` (0.5–1 d) → `fe`+`mek` (1.5 d) → `fd` (~0) → `ars` (1–1.5 d)
→ `ae2` (1.5–2 d). Each: `compat/<mod>` package, reflection guard, descriptor prose, fake shim
for tests. `kjs:` stages optionally with Phase 8.

### Phase 8 — KubeJS, builder recipes and stages (2–3 d)

`recipes.yaml` (shaped/shapeless/smelting/smithing/cutting/custom, optional stage/unlock) +
`pack build-recipes --target datapack|kubejs`; best-effort KubeJS script parse for the cost graph;
`kjs:set_stage` / `stage_added`.

### Phase 9 — Shop hardening + balance audit tooling (2–4 d)

`pack audit` (money: arbitrage cross-shop, price vs recipe cost, free-money loops, reward caps,
starting-balance pacing; facts/plot: dead facts, unbound events, unreachable nodes; LLM surface:
prompt token estimate), cost graph (`recipes.yaml` + KubeJS + `prices.yaml`), `audit world --db`
with an economy ledger, `simulate --budget`, `manifest.audit.ignore`.

## Deferred (from Q3 and Q10 sequencing)

- Simulator + `pack init|validate|graph|simulate` CLI revival, full gse.test.ts suite port.
- Map datapack tooling (export/apply/inspect) and Docker sidecar.
- story-author skill + rich reference pack (amber-vale-style; the new additive demo pack covers
  the default need).
- Any restore of the old council mechanics beyond legacy pack reproducibility.

## Risks / notes

- Case scoping (Phase 2) touches every table and prompt path — do it before leads/shops so
  nothing is built twice; write the isolation tests first.
- Porting shops from `ff2d0aa` means re-adding code deleted in the main restructure; watch for
  drift between story's trimmed engine and base GSE (protocol, prompts, bounds guard).
- The additive demo pack must prove the co-op-preferred rule numerically (solo steps vs co-op
  steps) or it's untested.
- Keep classic root untouched; every `story/` change stays buildable with `./gradlew -p story
  compileJava`, `pnpm --dir story/gse test`, and root `./gradlew compileJava`.
