# Providence Story

Original Providence 1.1 is the default. Its build, saves, /pv commands and campaign remain independent. This optional add-on adapts five parts of John's GSE work from john/gse at ff2d0aa. It has a separate mod ID, /pvs commands and one SQLite database per world. Installing it adds ambient NPCs and leads, not a parallel scenario. It does not import existing council progress.

## Additive mode

Story plays as an optional layer on a server as a module, not as an optional experience. Story is the foreground — it adds content and interleaves with the world, so ignoring it gives a worse experience — while the mod and technical infrastructure stay in the background. Classic Providence (`/pv`, root mod) is untouched as a system. Technically, a player who declines a lead gets no case objective and no message; a case opens only when they accept a lead in dialogue. Story has no opt-out: `/pvs leave` is not registered, players are auto-enrolled on join and `/pvs join` only re-enables manually. [Refined direction](../docs/OPINIONS-AND-DIRECTIONS.md#gameplay-and-multiplayer)

- **Default pack** · `packs/wayhouse.yaml` (*The Wayhouse*) — a small case with a few NPCs and beats, each with a solo route and a cheaper co-op route. `serve` and `demo` use it with no campaign and no flags.
- **Opting in** · talk to an NPC and accept a lead in the dialogue choices. Declining is silent and the lead stays on offer. Accepting opens a case scoped to your group.
- **Journal and HUD** · objectives appear in the journal (`J`) and the one-line HUD only after you accept a lead. The default journal tab is a **To do / Done** list: active objectives (from world facts: entering a zone, showing or holding an item, an advancement, a craft or a dialogue choice) above the group's completed objectives and resolved beats. Cast & Bonds and Chronicle stay as secondary tabs. No broadcasts, timers or forced prompts.
- **Solo and co-op** · every normal beat is finishable alone; a second player makes it cheaper, shorter or opens an optional outcome.
- **Emergent teams and allies** · players who keep travelling together are detected as companions from proximity pings and surfaced to the NPC/director prompts so NPCs can lean into the pair. Accepting a lead while a companion has an open case joins their case. A nearby non-member companion counts as an **allied helper** for co-op conditions but never gets membership, objectives, journal or HUD. Story never splits, forces, teleports or locks players, and never touches their builds or containers. World-mutating outputs (NPC spawn/move/despawn, map settings, announcements, discounts) are skipped while players are active nearby, over a per-case rate cap, or in conflict with another open case — each skip is written to the audit log instead of forcing through.
- **Shops and economy** · NPC shopkeepers open their shop from the same dialogue (or with the Shop button) and `/pvs shop [shopId]` opens the server shop; `/pvs balance` and `/pvs pay <player> <amount>` handle coins. Built-in economy by default, optional CobbleDollars. Shop items can unlock from case facts.
- **Commands** · `/pvs status`, `/pvs journal`, `/pvs waypoint`, `/pvs join` (manual re-enable), `/pvs shop [shopId]`, `/pvs balance`, `/pvs pay <player> <amount>`. `/pvs leave` is not registered. `/pvs council …` exists only with the legacy pack.
- **Legacy Switchyard** · the four-seat council mystery stays in `packs/legacy/switchyard.yaml`, with its campaigns in `packs/legacy/campaigns/`. Run it explicitly:
  `node dist/cli.js serve --pack ../packs/legacy/switchyard.yaml --campaign ../packs/legacy/campaigns/last-carriage.yaml --db data/yard.sqlite`

Paths are relative to `story/gse`. Auto-enrol on join, case-scoped state, leads and NPC shopkeepers are implemented on this branch.

## Optional campaign experiments

These two tools run separately from the Wayhouse server and the legacy council. Neither changes the default game or an existing save.

- [Storylet Studio sandbox](gse/sandbox/README.md) deals each player a hand of actions in a shared world. Improvise a new story turn by turn or replay three recorded sessions for each pack.
- [Four-player expeditions](gse/expeditions/README.md) run authored cases for Create, Cobblemon and Ars Nouveau. Preview an AMI item registry, check dependencies or generate an experimental KubeJS event script for a test server.

## Run the example

From story/gse with Node 24 and pnpm, run

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm test
node dist/cli.js demo
```

The demo feeds scripted events to the same story engine as the server. It runs the default Wayhouse pack with authored plans, in-memory saves and no model calls.

Authoring and audit tools share the same build:

```sh
node dist/cli.js pack validate ../packs/wayhouse.yaml
node dist/cli.js pack audit ../packs/wayhouse.yaml [--json] [--kubejs <dir>]
node dist/cli.js pack build-recipes ../packs/wayhouse.yaml --target datapack --out build/recipes
node dist/cli.js pack build-recipes ../packs/wayhouse.yaml --target kubejs --out build/kubejs
node dist/cli.js audit world --db data/wayhouse.sqlite [--json]
```

`pack audit` checks money loops and price-versus-cost (from pack recipes, parsed KubeJS scripts and `recipes.prices` anchors), dead facts, unused or unknown capability namespaces and prompt-token budgets; add `manifest.audit.ignore` to suppress specific findings. KubeJS 1.21.1 does not support recipe stages, so recipe `stage`/`unlock` are compiled as comments and reported as warnings. Event→fact bindings live under `bounds.events`: world/player bindings fire for players with an open case, while server-scoped bindings fire even without a case.

**Server state, per-player progress and deterministic decisions (R5–R7):** declared state, state deltas, event bindings and fact predicates now accept `scope: "server"` in addition to `world` and `player`. Server-scope facts live once per world (`server` ledger scope), are shared by every case/player, seed defaults on startup and survive restarts. `manifest.progressionMode` now has real semantics: `shared`/`hybrid` join the open same-lead or companion case, while `per_player` gives every accepting player their own case and never auto-joins (hybrid commonly pairs shared cases with per-player outcomes; server facts are shared in every mode). Outcomes can set `perPlayer: true` to complete only for the matching player, with progress stored in `case_player_progress_v1`; `nodeCompleted` accepts an optional `{ id, scope: "shared" | "player" }`. Plot nodes can define deterministic `choices` (with optional `when` predicates, `stateDeltas`, `actions` and `nextNodeIds`), `choicePrompt` and `mustChoose`; the engine emits `core:prompt_choice` and handles picks locally via the synthetic `prompt_node_<nodeId>` actor without an LLM turn (mandatory prompts cannot be bypassed by talking to an NPC and re-offer on close/relog). Pack actions can also be triggered deterministically from state via `bounds.npcActions` rules (`when` predicate over server/world/player facts, `actions`, optional `perPlayer`, `once` default true, `maxTriggers`/`cooldownSec`); rules run after state changes and outcomes through the normal bounds/policy pipeline. Core inventory helpers include `core:item_grant` and `core:item_remove` (atomic removal, additions drop leftovers at the player), and deterministic prompts/capabilities are exposed to the builder via the central catalog.

**Action feedback:** player-facing story actions confirm themselves with a gold `✦` chat line: `core:item_grant` ("Received 2× Name."), `core:item_remove` ("Handed over 2× Name."), `econ:grant_currency` / `econ:charge_currency` ("Received 12₽. Balance: 132₽." / "Paid 20₽. Balance: 112₽."), `cobblemon:give_pokemon` ("Mew Lv. 30 joined your party." / "was sent to your PC."), alongside the existing heal and trade lines, plus `irons:teach_spell` and `ars:unlock_glyph`. Modded clients also receive a `providence_story:feedback` payload that draws the same line inside an open NPC dialogue window (and on the action bar behind other screens), because the vanilla chat HUD is hidden while a screen is open.

## Pack builder (agent-first)

[`story/builder`](builder/README.md) is the dedicated authoring toolset for story packs and pack content: one tool registry exposed through a CLI (`providence-builder`) and a stdio MCP server, with no custom UI. It edits modular projects under `story/packs/<id>/` (the new starter project is [`packs/lanternwick/`](packs/lanternwick/builder.yaml); `packs/wayhouse.yaml` stays the legacy single-file pack) and covers:

- **Story & pack editing**: validated path-based edits across every pack section through two-step, hash-checked change sets (propose with diff → explicit apply).
- **Recipes**: story recipes stay in pack `recipes:` YAML; builder system ops in `packops.yaml` compile datapack-first, emitting KubeJS only for what a datapack cannot express.
- **Packwiz mod list**: author-side `packwiz/` pack (`pack.toml`, `index.toml`, `mods/*.pw.toml`) with add/remove/validate and a diff against the dev instance's mods; no player export flow.
- **World config & map**: compiled map config plus deterministic layout JSON and SVG preview from the authored zone graph (no save parsing).
- **NPC spawn logic**: authored home zones/movement/patrol waypoints and `map.npcSpawning` rules with validation and deterministic per-act spawn simulation (no Java spawner changes).
- **Balance pass**: economy/pricing, progression pacing, trainer scaling, loot/drop rates and spawn densities from authored data, dev-instance mod jars and operator dumps; findings and proposed diffs apply only explicitly.
- **Dev environment**: explicit, opt-in PrismLauncher tools for the allowlisted `gse-test` dev instance (`mc.status`, `mc.world` read-only; `mc.launch`; dev-only auto-op of the locally signed-in account through Minecraft's `ops.json`). No production deploy, Docker/container or mount management.

See [the builder guide](builder/README.md) for setup, MCP configuration, commands and safety rules, and [the plan](docs/BUILDER-PLAN.md) for the decisions behind it.

## Where to build

| Feature | Start here |
| --- | --- |
| NPCs and leads | [Cast, zones and leads](packs/wayhouse.yaml) and [entity code](src/main/java/dev/providence/story/npc) |
| Memory | [SQLite storage and retrieval](gse/src/memory) |
| Dialogue and cases | [Story engine](gse/src/engine/story-engine.ts), [dialogue, journal and objective HUD](src/main/java/dev/providence/story/client) and [NPC responses](gse/src/llm) |
| Legacy council | [Switchyard pack](packs/legacy/switchyard.yaml), [campaign config](packs/legacy/campaigns/last-carriage.yaml) and [council rules](gse/src/campaigns/council.ts) |
| Optional mod bridges | [Waystones, Iron's Spells, FE, Mekanism, Ars Nouveau, AE2, KubeJS](src/main/java/dev/providence/story/compat) (guarded: load only when the mod is present; Farmer's Delight cooking is covered by core item/block events) |
| Authoring and audit | [Recipes compiler and KubeJS parser](gse/src/tools), [audit checks](gse/src/audit) |

Copy the pack YAML for a new setting. Declare NPCs and zones, the leads they offer, the objectives that follow and the events that prove them, plus optional mod requirements. The adapter advertises mod IDs, capabilities and event types. New item checks can use player.item_shown with a namespaced itemId. New gameplay events need a server adapter. The legacy council pack additionally declares four roles, its ballot choices and `council_resolved` as its ending; additive packs do not.

When model drafting is enabled for a campaign, the default auto mode uses a configured model or the first compatible [authored plan](packs/legacy/campaigns/plans). Set adaptation to authored to skip model adaptation or required to fail if no validated model plan is available. The model proposes contacts, tasks and prose; the engine validates IDs and checks proof. The legacy Switchyard campaign still fixes pairings for four players. Use a fresh database for a different pack or world.

Model calls are off by default. Set GSE_MACRO_PROVIDER to openai, anthropic or gemini, then set GSE_MACRO_MODEL and GSE_MACRO_API_KEY in the server environment. GSE_MACRO_BASE_URL supports a compatible endpoint. GSE_MICRO_* independently enables NPC responses. GSE_DAILY_CALLS defaults to 100 (global calls); GSE_DAILY_TOKENS defaults to 150,000 interactor/micro-slot tokens per UTC day, and an exhausted budget gets a deterministic in-character refusal with no model call. NPC conversations are capped at `bounds.dialogue.maxTurnsPerConversation` turns (default 6) with prompt wrap-up and a deterministic close; deterministic filters drop spam/meta/over-long/off-topic input without a model call or memory write, and a `goodbye` choice closes without a call. Director prompts send a compact snapshot, the last 4 case chronicle lines and trigger-gated RAG capped at a 700-token user payload. Usage is recorded in SQLite (`llm_usage`), structured console lines, `audit world`, `engine.statusSnapshot()` and `node dist/cli.js usage --db <sqlite> [--day YYYY-MM-DD] [--json]`. Keep credentials out of packs. Use GSE_AUTH_TOKEN and matching authToken in config/providence-gse.properties on shared hosts.

NPC dialogue prompts apply a dialogue craft floor: each cast member's persona, speech style and optional voice cue are treated as a voice card (want, rhythm, diction, what they would never say), every line is a move that reacts to the player instead of echoing or reciting lore, stock clichés and chatbot openers are ruled out, and the optional refine pass is a line edit that checks the cover-name test, cuts greetings and "as you know" dumps, and shows feeling through wording or action. Pack `bounds.dialogue.basePrompt`, `avoidPhrases` and `maxSentences` layer on top.

NPC micro replies from live providers are cached by default in the world SQLite DB (`dialogue_cache_v1`), keyed by structured regen data from all exposed context interfaces and regenerated when that data changes. Two scopes: global, player-neutral greetings and standalone farewells, and per-player replies predicated on input or player state; only pure-dialogue turns are cached — turns proposing commands or state deltas always regenerate, and the same entry can be reused. Mock providers stay uncached. Eviction is size-driven LRU under `GSE_DIALOGUE_CACHE_MAX_BYTES` (default 3,758,096,384 bytes, ~3.5 GiB), with optional `GSE_DIALOGUE_CACHE_TTL_HOURS` (default 0, no time expiry); `GSE_DIALOGUE_CACHE=0` disables. A changed NPC schema dumps that NPC's cached entries at startup. Cache hits add `dialogueCache` counters to `engine.statusSnapshot()` and `cache` audit entries without `llm_usage` rows. Hits spend no provider tokens and write no budget counters, still count as a turn toward `maxTurnsPerConversation`, and skip duplicate `npc_memory` notes (keys already recorded this conversation or identical to the latest note) so later interactor context stays compact.

## Multi-player scenes

NPCs are single-conversation by default: while one player is talking to an NPC, others get the "speaking with ..." line. Only cast members that should support several players at once opt into parallel instances:

- `cast[].conversationMode` is `exclusive` (default) or `parallel`. `parallel` gives each player their own conversation instance for that NPC — independent busy lock, turn counter, cache dedupe and conversation memory — so several players can talk to the same NPC at the same time. Shared NPC state (mood, beliefs, per-player relationships) stays on one NPC row.
- `core:npc_engage` starts a conversation from the NPC's side for a target player: the GSE runs a normal NPC turn with the responder prompted to open the conversation itself and emits `core:dialogue_open`. Use it in pack static actions (`plot.nodes[].entryActions` or `outcomes[].actions`) with `params.actorId` and `target: actor` or `all_players`. Parallel NPCs engage every targeted player concurrently; exclusive NPCs skip a target while their single conversation instance is busy. The command is handled inside the GSE and never sent to the adapter.
- Author both through the builder: `story.edit` paths `cast[id=…].conversationMode`, `plot.nodes[id=…].entryActions` and `plot.nodes[id=…].outcomes[id=…].actions`; `capabilities.show` lists `core:npc_engage`, and `spawn.show` reports each cast member's `conversationMode`. Validation rejects an unknown engage actor (`UNKNOWN_ENGAGE_ACTOR`) or `target: none` (`ENGAGE_TARGET_MISSING`).

## Capability and model hardening

NPC actions go through one central capability policy (`gse/src/engine/capability-policy.ts`): each capability is `conversation`, `read` or `state`, declares allowed emitters (`micro`, `macro`, `pack`, `engine`), requirements (`party:nonempty`, `npc:shop`, `npc:trainerProfile`), setup and parameter/budget rules. Unknown ids are denied everywhere. Cast members can carry an explicit `capabilities` allowlist; `story/builder` exposes the catalog and effective per-NPC actions with `capabilities.show` / `providence-builder://schema/capabilities`. Conversation/UI actions such as `shop:open_shop` and dialogue updates run without director approval; state-mutating actions proposed by the responder (item grants, healing, battles, spawns, spell/glyph/stage grants) and all responder `stateDeltas` are batched into one bounded director review per turn.

## Cobblemon story additions

Cobblemon story additions: the Cobblemon bridge requires RCTAPI (`rctapi`, optional in the mod descriptor but required at runtime whenever Cobblemon is loaded) and uses its trainer/battle AI for `cobblemon:start_trainer_battle`. `cobblemon:give_pokemon` grants a configured Pokémon to the party or PC (a full party opens a deterministic prompt where the player chooses which Pokémon to swap out and move to the PC; supports aspects, moves, shiny, nature, ability, held item, nickname and story tag) and emits `cobblemon:pokemon_given`. `cobblemon:trade_pokemon` offers an NPC trade with a `trade` dialogue intent, `party:nonempty` requirement and player-chosen eligible party Pokémon, using Cobblemon's trade manager and emitting `cobblemon:pokemon_traded`. `cobblemon:faint_party_member` (and `start_trainer_battle`'s `preFaint` selectors) knocks out chosen party Pokémon before battle. `cobblemon:spawn_pokemon` accepts `aspects`, `heldItem` and `persistent`; `cobblemon:start_trainer_battle` roster slots honour `aspects`, `heldItem` and a `mega` hint (`true`/`"x"`/`"y"` → mega aspect); `core:item_grant` accepts `displayName`/`lore`; `shop:set_discount` accepts `playerId` for persistent per-player multipliers. Both new bridges reuse the dialogue UI through a server-side deterministic pending-choice registry, so these prompts never enter the LLM loop.

The responder is treated as untrusted. Director review receives only a sanitized `DirectorReviewBrief` (NPC public config, closed topic enum, pack canon and normalized primitive proposals — never micro prose, memory, moods, raw player text or server-owned params). Requests over the item/byte/string/key/depth limits are rejected locally with no provider call; live reviews are fail-closed and capped at 6/player/minute and 24/world/minute, with scheduled macro triggers limited to one per trigger per case per 15s and 24/world/minute. Mock macro uses a deterministic policy evaluator instead of blanket auto-approval and consumes no provider budget. `/pvs talk`, `/pvs choose`, NPC right-clicks and dialogue replies enforce actor existence, same-dimension 8-block proximity and a shared 20 events/player/minute bound in both the Java adapter and GSE. See [the hardening plan](docs/HARDENING-PLAN.md).

## Minecraft 1.21.1

Use Java 21. From the repository root, build the original mod and prepare the pinned compile dependencies and isolated test worlds. The Cobblemon test stack also installs RCTAPI and Architectury (RCTAPI is required whenever Cobblemon is loaded).

```sh
./gradlew build
bash scripts/cobble-test.sh
mkdir -p story/run-tests/base/mods story/run-tests/combined/mods
cp build/libs/providence-1.1.0.jar story/run-tests/base/mods/
cp build/libs/providence-1.1.0.jar run-tests/combined/mods/*.jar story/run-tests/combined/mods/
./gradlew -p story build runGameTestServer
./gradlew -p story runGameTestServer -PrequireCobblemon=true
cd story/gse
node dist/cli.js serve --db data/wayhouse.sqlite
# legacy council pack:
node dist/cli.js serve --pack ../packs/legacy/switchyard.yaml --campaign ../packs/legacy/campaigns/last-carriage.yaml --db data/yard.sqlite
```

Install the original jar and story/build/libs/providence-story-1.0.0.jar on the test server and clients. The sidecar listens on loopback port 8787. Start it before the game. Talk to an NPC, accept its lead in dialogue and open the journal with J; `/pvs waypoint` points at the current objective and `/pvs status` shows the case. `/pvs leave` is not registered — Story has no opt-out. With the legacy pack only, `/pvs council join merchant, scout, medic or engineer` reserves a seat, both partners use `/pvs council share NAME` within six blocks and 60 seconds, `/pvs council show` presents a held item, and `/pvs council vote families` or `pump` tallies the ending.

## The Last Carriage · replay spoilers

Spoilers for the legacy Switchyard pack. Noura matches her sister's freight manifest against Tarek's half tickets. Twelve missing crates are twelve children booked as freight to cross a closed border. Salma and Idris discover that each passing train shakes the clinic pump seal loose.

Noura needs Salma's discharge list to identify the children and learn how long the ward can hold. Tarek needs Idris's pump measurements to work out what the bridge can carry. Removing the casing makes room for six children. The vote goes 3–1 for all twelve. Their families spend the night bailing out the clinic. A tie sends six children beside a dismantled pump.

With any one witness absent only one exchange completes. With any one proof withheld the ballot stays locked. Create substitutes a cogwheel for iron. Cobblemon substitutes an Electric-type capture for the water test. These are simulation results. Headless Minecraft tests separately exercise the adapter with a loopback server.

## In-game validation with MCP

Dev client/server runs include [MCPFabric](https://modrinth.com/mod/mcpfabric) as a `localRuntime` dependency in both the root and `story/` builds (it is never bundled in a release jar). It embeds a loopback HTTP bridge inside the game so an AI agent can inspect the world, screenshots, screens and chat while validating UI or behaviour in a real client.

```sh
./gradlew -p story runClient        # or ./gradlew runClient for the original mod
npx -y mcpfabric-mcp-server         # MCP server (stdio); reads ~/.mcpfabric/bridge.json
```

On first launch the mod writes `config/mcpfabric.config.json` in the run directory (`story/run/config/...` or `run/config/...`); the token is not printed, and the address plus token go to `~/.mcpfabric/bridge.json` while the game runs, so the MCP server needs no extra configuration. Keep `host` on `127.0.0.1` and `requireAuth` true. Trim the tool list with `MCPFABRIC_TOOLSETS` (for example `play,devtools`, or `readonly` for read-only checks); `enableDevTools` and `enableUiControl` are off by default. The headless `runGameTestServer` path remains the automated check.
