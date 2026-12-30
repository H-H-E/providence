# Building a story that survives contact with players

Classic Providence runs by itself. The optional Story server still opens The Wayhouse by default. The three packs in [packs/live](../packs/live) opt into four different contributors to exercise handoffs. Use a separate database per world and pack. Keep the pack version, card IDs and policy stable during a case.

## Try the builder

From `story/gse` with Node 24 and pnpm installed, run the following.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
node dist/cli.js pack preview ../packs/live/create.yaml
node dist/cli.js pack preview ../packs/live/create.yaml --exclude create:shaft
```

The first preview deals the opening hand with the Storylet Studio runtime. Follow each lead to its node. Each card lists its evidence, prerequisites, result and immediate successors. All prerequisites must hold. The second preview models a disabled recipe. Losing the shaft cuts off the belt and whistle. Only the cogwheel and gearshift remain reachable, so the four-step case cannot finish. Repeat `--exclude` for multiple targets. This is a read-only planning check. It does not scan installed recipes, replace missing items or change a live pack.

Start with one question, one NPC and two independent ways to get evidence. Decide what each finding changes for the next player. Put those dependencies in `after`. Add the two server-controlled outcomes with `route: solo` and `route: team`. Keep their next nodes in the usual plot. See [The Monday Freight](../packs/live/create.yaml) for a complete example.

The schema rejects duplicate or ambiguous cards, missing prerequisites, cycles, cards gated beyond the goal and impossible contributor counts. A Storylet node is single-use. On connection the server requires its declared mod and events. For item evidence, use a full registry ID. A registered item can still be unobtainable in survival.

## Decide who needs whom

Set `plot.cooperation` in the pack. A lead can specify its own `cooperation` for the case it opens. Leads with incompatible policies stay separate. The server can override all leads with one JSON setting. Preview and serve read the same override.

```sh
export GSE_COOPERATION='{"mode":"optional","contributors":2}'
node dist/cli.js pack preview ../packs/live/create.yaml
node dist/cli.js serve --pack ../packs/live/create.yaml --db data/freight.sqlite
```

Unset `GSE_COOPERATION` to use the YAML again. The default is optional with two contributors. For a four-action Storylet goal the rules are as follows.

| Mode | If one person plays | What a team changes |
| --- | --- | --- |
| solo | Four actions in a private case | Other players start their own cases |
| optional | Four actions | Three actions with two contributors |
| interconnected | Four actions | Four actions, with a distinct team outcome at the threshold |
| required | Waits for enough different contributors | Four actions, with the remaining slots reserved for missing contributors |
| adaptive | Four actions | As optional, with the threshold capped at online case membership and a floor of two |

The shortcut never drops below the contributor threshold. The preview uses the configured threshold before anyone joins. Existing predicate-based nodes like The Wayhouse keep their authored action costs. Their marked team route needs both its original player-count condition and the configured threshold. Unmarked legacy outcomes still use their original predicates.

## What reaches the player

1. Accept the lead offered by the NPC. Walking past the NPC does not contribute evidence.
2. The sidecar builds a Storylet Studio bundle and restores the case's accepted cards from SQLite. The dealt hand supplies journal objectives. The NPC prompt includes the previous finding and up to three next choices.
3. For the sample packs, hold an item in the main hand and run `/pvs show`. The Minecraft server reads the item ID. Showing an item leaves it in the inventory. Other supported evidence includes crafting, smelting, block placement, zone entry, Pokémon captures and spell casts.
4. The server plays one eligible card, rejects duplicates and records the finding. The last credit and the outcome commit together. A player who must hand off sees that instruction instead of a task they cannot complete. Refreshing the journal after closure retains the ending.

## Monitor the director and NPCs

Set limits in the Story server environment. These example values are for a test world. Run the report in a second shell with the same limits and database.

```sh
export GSE_DAILY_CALLS=100
export GSE_DAILY_TOKENS=120000
export GSE_CASE_DAILY_TOKENS=30000
node dist/cli.js usage --db data/freight.sqlite
node dist/cli.js usage --db data/freight.sqlite --day 2026-12-29
```

- **Plan.** The preview estimates one sample director prompt and one NPC prompt using the existing audit. It excludes replies, retries and future conversation state.
- **Admit.** An immediate SQLite transaction checks the world and case before each HTTP attempt, including retries. The reservation is the UTF-8 request body size in bytes plus the requested output token limit. This is intentionally conservative. Missing token limits mean unlimited. Zero blocks requests. The existing default is 100 calls per UTC day. Ambient work shares one separate case allowance.
- **Reconcile.** Provider counts replace the reservation when available. The report lists input, output, unconfirmed reservations, remaining capacity, blocked attempts and elapsed milliseconds by case, model and slot. Failed, interrupted and unreported attempts retain their reservations for the day. A block costs zero. Older databases without metering show unavailable history.
- **Interpret.** These are admission limits. Providers may count additional hidden tokens. They cannot guarantee an invoice ceiling. No provider credentials, prompts, responses or raw player text enter the usage table. Offline NPC replies and legal card progression remain available without model calls. Classic Providence has its own independent limits.

## Four-player checks

The repeatable GameTests use a dedicated NeoForge server, the real mod jars and a loopback Story server. Each simulated player accepts Rin's lead. The test puts a registered item in their hand and invokes the game command. The test waits for all four updated journals between steps. The routes below are regression fixtures.

| Pack | Bo | Kit | Inez | Sam | Shared result |
| --- | --- | --- | --- | --- | --- |
| Create | Shaft fits a flour wagon | Cogwheel fits a passenger lift | Belt bridges the broken track | Whistle calls a crew | The dispatcher gives the crew the yard until dawn |
| Cobblemon | Oran berry reveals tracks | Red apricorn holds wet fur | Pecha stain leads to the orchard | Sitrus reveals a high path | The ranger keeps the nursery off public maps and gives the group the watch |
| Ars Nouveau | A source gem pulses twice | An empty jar hums | Heat reveals an argument | A wand separates two voices | The scribe leaves the seal open so the witnesses can answer |

I also directed a second pass in the sidecar, choosing from each new hand and reopening the database between decisions. In Create, Kit followed the lift first. Sam found reverse gear, leaving Bo's shaft as the only next move. Inez called the crew. In Cobblemon, Sam and Inez found fur and tracks. Kit picked the rescue team's ball, leaving Bo to trace the orchard instead of finding the upper path. In Ars Nouveau, Inez and Kit paired the jar and gem. Sam chose water to reveal a name, then Bo heated the seal. The group heard an argument without separating the voices. The evidence changed across plays. Each example still has one authored ending per route. Generating a new case from unanswered questions remains future work.

### Reproduce the server checks

Follow the [Minecraft setup](../README.md#minecraft-1211) first. In each clean `story/run-tests/storylets-<profile>/mods/` directory put the built classic Providence jar and the corresponding NeoForge mods below. Gradle loads Story from source. Use disposable worlds only.

| Profile | Tested mods |
| --- | --- |
| create | Create 6.0.10 |
| cobblemon | Cobblemon 1.8.4 and Kotlin for Forge 5.14.0 |
| ars_nouveau | Ars Nouveau 5.14.0, Curios 9.6.1, GeckoLib 4.9.6 and Patchouli 93 |

From the repository root run each profile separately.

```sh
bash story/scripts/live-test.sh create
bash story/scripts/live-test.sh cobblemon
bash story/scripts/live-test.sh ars_nouveau
```

Look for `STORYLETS VERIFIED`, a required test pass and zero provider calls. Each run uses a fresh SQLite database and mock NPC responses. The TypeScript suite separately exercises a restart midway through each case, duplicate and premature evidence, handoffs and budget contention. Neither suite establishes human playability, survival acquisition, mod-specific progression or compatibility with every mod in a distribution.
