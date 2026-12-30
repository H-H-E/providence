# Contributing to Providence

Providence creates situations that give players a reason to talk. A good change lets two people see different sides of the same problem, make a choice and witness a consequence in the same world.

[Architecture](README.md#architecture) · [Development setup](#first-checkout) · [New pack](#build-a-new-story-pack) · [Story task example](#add-a-story-task) · [Test matrix](#choose-the-right-test) · [Roadmap](docs/ROADMAP.md)

## Pick the smallest change

Start a focused branch from current `main`. Check `git status --short --branch`, local diffs, nearby tests, recent commits and related PRs. The original game must keep running on its own. The [five parts adapted from John's GSE](README.md#what-we-kept-from-johns-engine) live under `story/`. Base new work on that integration. Port individual improvements from John's branch so unrelated systems stay out.

| I want to change… | Start here | Keep intact |
| --- | --- | --- |
| A charter, vote, trust or market rule | [Campaign.java](src/main/java/dev/providence/core/Campaign.java) and [Director.java](src/main/java/dev/providence/core/Director.java) | One server-owned timeline. Keep Minecraft types out of the rules so the simulator runs them too. |
| An investigation or item handoff | [Trails.java](src/main/java/dev/providence/core/Trails.java) and [Commands.java](src/main/java/dev/providence/Commands.java) | Inspecting preserves the item. Deliveries check both delegates, the cargo, distance and an empty slot before moving items. |
| A character, location, lead or plot condition | [Wayhouse pack](story/packs/wayhouse.yaml), [legacy Switchyard](story/packs/legacy/switchyard.yaml) and [pack schema](story/gse/src/schema/story-pack.ts) | Stable IDs, valid references and a reachable ending |
| A role, clue or way to prove a task | [Legacy campaign](story/packs/legacy/campaigns/last-carriage.yaml), [plans](story/packs/legacy/campaigns/plans/) and [adaptation](story/gse/src/campaigns/adapt.ts) | A supported task for each role and an authored path for offline play; additive packs use leads and objectives instead |
| A new kind of game event or action | [Java bridge](story/src/main/java/dev/providence/story/bridge/), [protocol](story/gse/src/schema/protocol.ts) and [engine](story/gse/src/engine/story-engine.ts) | Existing adapters still connect. Optional mods can be absent. |
| NPC dialogue, memory or the journal | [LLM](story/gse/src/llm/), [memory](story/gse/src/memory/), [packets](story/src/main/java/dev/providence/story/network/Payloads.java) and [client](story/src/main/java/dev/providence/story/client/) | Keep private notes out of overheard dialogue. Keep client classes off the dedicated server. |

**Talk to the people affected before reversing a shared decision.** Pause before replacing another contributor's work, changing a default or shared interface, breaking saves or discarding one side of a conflict. Explain the impact and a reversible option. Consult the affected contributors or maintainer and record the agreed scope in the PR. [Agents](AGENTS.md) should ask their operator to have that conversation and wait for confirmation. Routine additions can proceed.

## First checkout

### Original mod

For the original mod, run `bash scripts/verify.sh` after cloning, or use the individual steps below. Use a JDK 21 installation. The wrapper pins Gradle and verifies its distribution. Use a fresh development world. A first run downloads Minecraft, NeoForge and development assets.

```sh
git clone https://github.com/H-H-E/providence.git
cd providence
java -version
./gradlew build
./gradlew runGameTestServer
bash scripts/create-test.sh
bash scripts/cobble-test.sh
```

The three runs use isolated worlds at `run-tests/base/`, `run-tests/create/` and `run-tests/combined/`. The Bash helpers fetch the exact Modrinth dependencies and verify SHA-512 before starting. The combined run requires Create 6.0.10, Cobblemon 1.8.4 and Kotlin for Forge 5.14.0. On Windows use `gradlew.bat` and Git Bash for the helper. For a client, use `./gradlew runClient`.

The simulation and GameTest require no paid credentials. Do not connect a development server to production saves. The game test uses simulated players with in-memory network channels. A real client is still needed for visual review.

### Story setup

For YAML and TypeScript work, [run the Story demo and tests](README.md#try-the-npc-mystery-without-minecraft) with Node 24 and pnpm. Return to the repo root for Gradle commands.

For the NeoForge adapter, follow [the add-on build steps](story/README.md#minecraft-1211). The two Gradle builds are independent. The add-on compiles against pinned Cobblemon and Kotlin jars prepared by `bash scripts/cobble-test.sh`, even when the target server runs without them. Copy the rebuilt original jar into both Story test profiles after a core change. Keep third-party jars in ignored test directories.

## Follow an event

**Original game.** [Providence.Session](src/main/java/dev/providence/Providence.java) collects enrolled players' activities. `Campaign.cast` selects delegates and passes a detached, pseudonymous frame to the director. The server checks the participants again when the answer arrives. `Campaign.start` validates the plan. The server thread handles tasks, ballots, deadlines and rewards, and [Ledger](src/main/java/dev/providence/Ledger.java) saves the result. Never wait for a model on a server tick.

**Optional Story.** The [sidecar](story/gse/src/server/server.ts) is a separate Node process listening at `ws://127.0.0.1:8787/ws` by default. At connection time the adapter sends a `hello` with the world ID, mod IDs, events and capabilities. An **event** reports something the server observed. A **capability** is an action the adapter can perform. The pack can restrict advertised capabilities. Denials take precedence.

```mermaid
flowchart TD
    A["NeoForge adapter"] -->|hello| B["Filter available capabilities"]
    C["Pack YAML (leads, nodes, bounds)"] --> B
    B --> D["Validate lead, objective and saved plan"]
    D --> F["Story rules and facts"]
    E["SQLite case"] -->|resume| D
    A -->|verified event| F
    F -->|save progress| E
    F -->|To do / Done journal and HUD| G["Journal and HUD"]
```

Trace accepting a lead on the default Wayhouse pack.

1. Interacting with an NPC sends `npc.interact`. The engine returns deterministic dialogue choices including `lead:cellar` (reserved IDs, not model-invented). Choosing it sends `dialogue.choice` from [Commands.java](story/src/main/java/dev/providence/story/Commands.java) or the dialogue UI; [StoryEngine](story/gse/src/engine/story-engine.ts) accepts the lead and opens or joins a case scoped to the player's group. This proves the opt-in only.
2. [StoryEngine](story/gse/src/engine/story-engine.ts) routes verified events to the open case. `player.enter_zone` for `cellar` sets the `visited:cellar` tag; visiting `millpond` completes the solo route. A second player's visit completes the cheaper co-op outcome instead. A wrong event or replay earns no proof; accepted event IDs are recorded with the case.
3. After a match the engine sends journal updates through the [dispatcher](story/src/main/java/dev/providence/story/bridge/CapabilityDispatcher.java) to individual players: To do objectives on top and Done entries below, plus the one-line HUD. Keep ending outcomes `agentSelectable: false` and never treat generated dialogue as evidence.

**Legacy council.** The old flow traces `/pvs council show` on a Create server: `player.item_shown` routes to [Council.handle](story/gse/src/campaigns/council.ts), which accepts the authored Create plan's `create:cogwheel` proof after the engineer's first exchange, and derives `council_resolved`. It only runs when the legacy Switchyard pack is served explicitly with `--pack` and `--campaign`.

## Bring your own director

**Original game.** Start with the [six-session demo](docs/LOCAL-DEMO.md). Run `./gradlew demo --args="--agent python3 scripts/example_agent.py"` and then replay `build/demo/plans.json`. Use `-PdemoTape=build/demo/plans.json` with the combined test script to verify the same actions on NeoForge. Keep generated journals and private clues from actual users out of Git.

**Story.** In [the sidecar config](story/gse/src/llm/config.ts), `GSE_MACRO_*` controls planning and action review. `GSE_MICRO_*` controls NPC responses. Both providers default to `mock`. Additive packs need no campaign and run their authored leads and plans directly; the legacy [campaign](story/packs/legacy/campaigns/last-carriage.yaml) sets how to choose a plan for a new council case.

| Mode | Behavior |
| --- | --- |
| `authored` | Load the first matching plan in YAML order. This setting only controls campaign adaptation. |
| `auto` | Try the configured macro model up to twice, then use a matching authored plan. With no model, go straight to the authored plan. |
| `required` | Fail setup if no configured macro model returns a valid plan. |

Give the model only eligible tasks and contacts. Validate IDs and role order. Keep player names, UUIDs, coordinates, raw chat, private clues and, in legacy packs, ballots out of prompts. Keep credentials in the server environment. The adapter and SQLite store can contain identifying data, so treat them as private. Nearby participants can overhear NPC speech.

## Build a new story pack

A **modpack** determines what the server can do. A **story pack** supplies the cast, zones, leads, plot, optional shops and recipes, and limits. A **campaign** assigns the work for the legacy four-role council, and a **plan** chooses a concrete task and contact for each role.

1. Copy [the Wayhouse pack](story/packs/wayhouse.yaml) under a new name and give it a distinct `manifest.id`. Declare NPCs and zones, the `leads` they offer, the plot nodes and objectives that follow, and the events/facts that prove them (`bounds.events` holds generic event→fact bindings). Add optional `shops` and `recipes` blocks when the pack needs them.
2. Every normal beat needs a solo route, with a cheaper or shorter co-op route via an `any`/`countPlayers` condition (the Wayhouse cellar drains with two visitors or is patched by one who also visits the millpond). Keep outcomes `agentSelectable: false`, reference real cast and zone IDs, and give shop items unlock conditions based on case facts.
3. Run `node dist/cli.js pack validate ../packs/<name>.yaml`, then `node dist/cli.js pack audit ../packs/<name>.yaml --json` and `pack build-recipes` when the pack ships recipes. Exercise the pack with a simulated handshake and scripted events in a test ([additive.test.ts](story/gse/src/additive.test.ts), [shops.test.ts](story/gse/src/shops.test.ts), [emergent.test.ts](story/gse/src/emergent.test.ts)). Verify the items are obtainable in the actual modpack; a task label cannot establish that.
4. Start `serve` with your own `--pack` and a fresh `--db`, with no campaign, or add a demo fixture. Confirm the expected NPCs, leads, journals, shops and choices in a disposable world. Use a fresh database for a different pack or world.

**Legacy council packs.** The four-seat Switchyard pack lives under `story/packs/legacy/`. Copy [story/packs/legacy/switchyard.yaml](story/packs/legacy/switchyard.yaml) and [story/packs/legacy/campaigns/last-carriage.yaml](story/packs/legacy/campaigns/last-carriage.yaml) under new names and update the campaign's `plans[].packs` filters to match the new `manifest.id`, keeping a base plan last after more specific mod combinations. Copy the applicable plan files from [story/packs/legacy/campaigns/plans/](story/packs/legacy/campaigns/plans/); plan threads must follow the four roles in order, discoveries correspond to role pairs 1+2, 3+4, 1+3 and 2+4, and ending texts follow ballot order, then the tie. Validate with [`validateStoryPackPath`](story/gse/src/validator/validate-pack.ts) and exercise the campaign with a simulated handshake for each supported set of mods. Run it from `story/gse` with explicit flags:

```sh
node dist/cli.js serve --pack ../packs/legacy/switchyard.yaml --campaign ../packs/legacy/campaigns/last-carriage.yaml --db data/yard.sqlite
```

## Add a Story task

Try a separate Create variant in which the engineer checks a pump shaft. This exercises the existing held-item event and preserves the shipped legacy campaign; additive packs add objectives to plot nodes instead and need no campaign.

1. Copy `story/packs/legacy/campaigns/last-carriage.yaml` to `story/packs/legacy/campaigns/shaft-test.yaml`. Set `id: shaft_test` and `adaptation: authored`. In the engineer role change the task list to `[shaft, iron]`. Keep the iron fallback.
2. In the copy, replace the `cog` entry under `tasks` with this rule.

   ```yaml
   - id: shaft
     label: Hold a Create shaft and use /pvs council show to check the pump drive.
     event: player.item_shown
     payload: {itemId: 'create:shaft'}
     mods: [create]
   ```

3. Copy [create.yaml](story/packs/legacy/campaigns/plans/create.yaml) to `story/packs/legacy/campaigns/plans/shaft.yaml`. Set the engineer's `task` to `shaft` and rewrite the proof to explain how removing the drive frees six seats. Point the copied campaign's Create plan at `plans/shaft.yaml`. Plan paths resolve relative to the campaign file.
4. Test in a fresh world with a separate database. From `story/gse` after the TypeScript build, run the following command and connect the modded server.

   ```sh
   node dist/cli.js serve --pack ../packs/legacy/switchyard.yaml --campaign ../packs/legacy/campaigns/shaft-test.yaml --db data/shaft-test.sqlite
   ```

5. As the engineer, exchange clues with the medic. With Create alone, show the old cogwheel and verify the journal stays put. Show the shaft and check that the scout meeting unlocks. Without either optional mod, expect iron. With both installed, the Cobblemon plan comes first and still uses iron for the engineer.

The standalone `demo` command always plays the bundled Wayhouse pack; `node dist/cli.js demo --legacy` plays the legacy Switchyard example. Add a fixture for your variant before submitting it. In the fixture, supply independent player actions. A test that reads the answer from the generated plan and supplies exactly that item will miss a broken mapping.

**When to add Java code.** Showing a shaft cannot prove the player built a working machine. A new observation needs a server-side hook. Follow the [Cobblemon example](story/src/main/java/dev/providence/story/compat/cobblemon/), advertise the event only when supported and test the absent-mod path. For a new action, implement [CapabilityHandler](story/src/main/java/dev/providence/story/bridge/CapabilityHandler.java), register the extension, restrict model proposals in [BoundsGuard](story/gse/src/engine/bounds-guard.ts) and recheck permissions and targets on the server thread. A model must never supply executable commands.

## Choose the right test

| Change | Run | Inspect |
| --- | --- | --- |
| Roles, voting, deadlines or economy | `./gradlew simulate` | Per-player participation, stalls, transfers, outcome mix and repeat scenarios |
| Prompt, HTTP or validation | `./gradlew simulate` | Outbound data, invalid replies, timeout behaviour and quota failures |
| Commands, world state, events, inventory | All three server configurations above | Test count, successful server exit, inventory counts and NBT round trip |
| Create integration | `bash scripts/create-test.sh` | The log must show Create loaded and the KINETIC charter exercised |
| Investigations or Cobblemon | `bash scripts/cobble-test.sh` | Both investigators meet, use the correct registered items and finish at a lit campfire |
| Packaging | `./gradlew build` then `jar tf build/libs/providence-1.1.0.jar` | Metadata present, no tests, saves, keys or third-party jars |
| Story pack, task or director | From `story/gse`, run `pnpm run build`, `pnpm test` (69 tests across 9 files; or `pnpm --dir story/gse test` from the root) and `node dist/cli.js demo`, plus `pack validate` and `pack audit` | [additive.test.ts](story/gse/src/additive.test.ts), [shops.test.ts](story/gse/src/shops.test.ts), [sensors.test.ts](story/gse/src/sensors.test.ts), [sensors-bindings.test.ts](story/gse/src/sensors-bindings.test.ts), [recipes.test.ts](story/gse/src/recipes.test.ts), [audit.test.ts](story/gse/src/audit.test.ts), [generic-seams.test.ts](story/gse/src/generic-seams.test.ts), [emergent.test.ts](story/gse/src/emergent.test.ts) and legacy [council.test.ts](story/gse/src/council.test.ts), plus a fixture for the edited config. Check wrong evidence, missing players, ties, invalid plans and reconnects. |
| Story adapter or protocol | [Both add-on GameTests](story/README.md#minecraft-1211) plus the original matrix | Check `GSE GameTest passed` with and without Cobblemon. Confirm `/pv vote` remains registered. The test uses a loopback stand-in for the sidecar. |
| Changes spanning both sides of the socket | Run the built sidecar and both jars on a disposable server | Exercise the actual handshake, a task, a disconnect and recovery. Check each journal from its intended client. |
| Wording or chat UI | Two clients on a disposable world | Compare journal text, buttons, focus, wrapping and privacy |

For the optional real-model check, provide `AI_GATEWAY_API_KEY` through a trusted process environment, then run `./gradlew simulate --args=--live`. This sends one synthetic request and can incur a charge. Keep live tests outside public CI. Report whether the run used a fixture or a real response.

## Add an original Providence charter

1. Write the dilemma in one sentence. For example, a damaged aqueduct can supply the dye works or the orchard. Give both options a defensible motive. State what players can actually do in Minecraft.
2. Add an entry to `Campaign.Story`. Choose an obtainable item ID and a small stack size. Use stable enum names. Existing saves store them. Gate modded items in `Campaign.cast` and test the game with that mod absent.
3. Add a preference and four distinct clues to `Director.local`. Alternate Guild and Commons interests. Keep instructions and rewards in server code. The Gateway menu is built from the story catalog.
4. Confirm that each delegate can finish a personal task or arrange a voluntary handoff. Try two players, a split ballot, a disconnect, a timeout, and four players who all prefer the same job.
5. Add or adjust tests in `Simulation` and `CouncilGameTest`. Check why a count changed before updating an expectation. Record the new scenario and commands in the README.

**Story differs.** Story adds cases through pack leads and objectives (see [Build a new story pack](#build-a-new-story-pack)), not through `Campaign.Story`; its state lives in the case-scoped SQLite database.

## Change a saved field safely

Keep a small synthetic pre-change ledger for regression tests. Read it with the proposed loader, migrate once, save and read again. Assert participant identities, private tasks, progress, ballots, deadline, claims and the paid-call counter. Preserve unknown versions for investigation. Avoid silently replacing a failed load with an empty campaign. Document rollback and how to restore a backup while the server is stopped.

For Story, stop the game server and the sidecar. Back up the world, its matching SQLite database and the exact configs together. [WorldStateData](story/src/main/java/dev/providence/story/WorldStateData.java) binds the world to zones and NPCs. Cases are scoped in SQLite per world: `cases` plus case-scoped facts, objectives, NPC memory, budgets and balances. [StoryEngine](story/gse/src/engine/story-engine.ts) opens or joins a case from an accepted lead and reuses its saved state; editing pack leads or plans will not reroll a saved case. Use a new test database when iterating. Restore matching versions together for rollback.

## Review checklist

- Describe the player-visible change, affected modules, decisions preserved and rollback steps. Link any team agreement.
- Fetch the latest target and inspect `git diff --name-status origin/main...HEAD` before merging. Check deletions, renames and unexpected changes outside your scope. Recheck affected tests if the target moved.
- Include reproduction steps, toolchain versions, tests run and actual results. Mention skipped coverage explicitly.
- Check simultaneous claims, repeated commands, a full inventory and recipients who leave mid-charter for transfer changes.
- Verify that private clues and vote choices never reach other players through public messages, logs or hover text.
- Include the source and license for any imported code or asset. Keep Create itself out of version control.
- Run `git diff --check` and review `git diff --cached` before submitting. Remove local config, logs, tokens, world data and personal identifiers.

## Reporting a problem

Give Minecraft, NeoForge, Providence and optional mod versions. Mention `/pv` or `/pvs`, the command sequence, the director mode, the expected result and the observed result. For Story, include the pack ID, campaign ID, sidecar revision and whether the case was fresh or resumed. Include only a small redacted log excerpt. For a privacy or inventory exploit, contact the maintainer privately before publishing details. Never post an API key or an entire live save.
