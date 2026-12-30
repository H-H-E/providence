<h1 align="center">
  <img src="docs/art/providence.png" width="100%" alt="Providence — four travellers compare a map between a midnight orchard and a steam railway">
</h1>

<p align="center">
  <strong>A multiplayer dungeon master for Minecraft Java</strong><br>
  A different secret for every player. One decision the whole settlement has to live with.
</p>

<p align="center">
  <a href="https://github.com/H-H-E/providence/raw/refs/heads/main/dist/providence-1.1.0.jar"><strong>Download 1.1.0 ↓</strong></a>
  &nbsp; · &nbsp; <a href="#play-with-friends">Start playing</a>
  &nbsp; · &nbsp; <a href="#run-a-local-demo">Run a demo</a>
  &nbsp; · &nbsp; <a href="docs/SEASON.md">Read the campaign</a>
  &nbsp; · &nbsp; <a href="#architecture">Architecture</a>
  &nbsp; · &nbsp; <a href="docs/ROADMAP.md">Roadmap</a>
</p>

<p align="center">
  <code>Minecraft 1.21.1</code> &nbsp; <code>NeoForge 21.1</code> &nbsp; <code>Java 21</code> &nbsp; <code>2–4 delegates per council</code>
</p>

## The last train leaves tonight

There’s room for one more carriage before winter. The foundry needs machine tools. Families are still waiting on the platform. Everyone sees the same choice in chat. Then the private messages arrive.

| Noura · Merchant | Tarek · Scout |
| :--- | :--- |
| The brass tag on your orchard crate matches a railway axle. Your ledger could free up the carriage. | A rusted pipe runs beneath the tracks. Only the merchant’s tag can tell you where it goes. |
| **Your patron wants the families home.** | **Your patron wants the tools shipped.** |

Noura hands Tarek three iron ingots. He votes against his patron. The families come home **3–1**. One passenger brings back a copper bell clapper that turns out to be part of a pump.

That happened in [a six-session simulation with DeepSeek Flash](docs/SEASON.md). You can replay every vote, swap in your own director, or let your friends make a mess of the railway themselves.

**Which build do I need?** The download above includes the full original campaign. For the optional NPC layer, leads and cases, build [Providence Story](story/README.md) alongside it. Story is additive by default (*The Wayhouse*); the old four-seat Switchyard mystery lives on as a legacy pack. The two systems have separate commands and saves.

## Play with friends

**Install** · Back up your world and stop the server. Use Java 21, Minecraft 1.21.1 and NeoForge 21.1.269. Put [providence-1.1.0.jar](dist/providence-1.1.0.jar) in `mods/` and start the server. Keep client and server modpacks in sync. [Verify the download](dist/SHA256SUMS).

**Choose a director** · Built-in stories work on a fresh install with no API key. Configure a model before startup if you want it to write the dispatches and private clues.

| Director | Server setup |
| :--- | :--- |
| **Built-in** | Leave the model and Gateway variables unset. |
| **Local model** | Set `PROVIDENCE_LOCAL_MODEL` and optionally `PROVIDENCE_LOCAL_PORT`. [Connect your server →](docs/LOCAL-DEMO.md#use-it-in-minecraft) |
| **[DeepSeek V4.1 Flash](https://vercel.com/ai-gateway/models/deepseek/deepseek-v4.1-flash)** | Set `AI_GATEWAY_API_KEY` in the server environment. Calls use Vercel AI Gateway and may incur charges. |

**Open a council** · Have two or more players enter `/pv join`. An operator can use `/pv admin start` right away. Otherwise the first council opens after 120 active seconds.

1. **Read your brief.** Use `/pv journal` for your patron, clue and task. Decide what to tell the others.
2. **Earn a vote.** Complete your task or put the requested supplies in your hand and use `/pv deliver <player>` near another delegate.
3. **Pick a side.** Use the clickable chat buttons, `/pv vote guild` or `/pv vote commons`. You can change your mind until the council closes.
4. **See what changed.** Check `/pv history`, collect emeralds with `/pv claim` and look for a new village order with `/pv market`.

## Two letters, one postmark

<img src="docs/art/field-notes.png" width="100%" alt="A sliced berry with three copper rings and a notched railway axle flank a map of the orchard and the line">

| The Silent Orchard | The Empty Train |
| :--- | :--- |
| *Every third tree flowers at midnight. The beekeeper swears she hears an engine underground.* | *The 00:03 arrives without a driver. In the third carriage, the floorboards are warm and smell of fruit.* |
| `/pv trail orchard` | `/pv trail rail` |
| Inspect sweet berries, or an Oran Berry with **Cobblemon**. | Inspect a rail, or a shaft with **Create**. |

Hold the sample and enter `/pv inspect`. Find someone on the other trail, stand within six blocks and both use `/pv link <player>` within a minute. After the next successful council, check `/pv trail` for what to bring to the campfire.

<details>
<summary><strong>Optional mods and the three endings</strong> · spoilers</summary>

Both trails work in the base mod. The optional integrations change which items you use.

| Tested combination | What it adds |
| :--- | :--- |
| [Create 6.0.10](https://modrinth.com/mod/create) | Engineering tasks, the canal charter, shafts, fluid pipes and cogwheels |
| [Cobblemon 1.8.4](https://modrinth.com/mod/cobblemon) with [Kotlin for Forge 5.14.0](https://modrinth.com/mod/kotlin-for-forge) | Oran Berries, medicinal leeks and red apricorns as evidence and tools |

The Guild can turn the empty carriage into a travelling nursery. The Commons can restore water to a field hospital. A truce gives both plans a chance. Investigators who finish earn an extra emerald on future village orders.

[Read the complete investigation guide →](docs/TRAILS.md)

</details>

## Run a local demo

With a JDK 21 checkout, replay the recorded campaign in the terminal. This checks all six outcomes, the four players’ earnings and every pair’s trust score. It needs no model, Minecraft client or Gateway key.

```sh
./gradlew demo --args="--replay examples/third-carriage.json"
```

**Want to DM it yourself?** Replace the example Python program with your own agent, or point the demo at a local OpenAI-compatible model. Fresh runs write the GM journal and replay to `build/demo/`.

```sh
# Give a local program one council at a time
./gradlew demo --args="--agent python3 scripts/example_agent.py"

# Or use a model already running on this machine
PROVIDENCE_LOCAL_MODEL=qwen3:8b PROVIDENCE_LOCAL_PORT=11434 ./gradlew demo

# Replay the latest successful run on a headless server with Create and Cobblemon
bash scripts/cobble-test.sh -PdemoTape=build/demo/plans.json
```

[Agent protocol and setup](docs/LOCAL-DEMO.md) &nbsp; · &nbsp; [Example agent](scripts/example_agent.py) &nbsp; · &nbsp; [Recorded season](examples/third-carriage.json)

## Architecture

**The root project builds Providence 1.1.** The optional [Story project](story/) depends on it. Playing the original campaign requires neither Node.js nor a model. You can play either campaign on a server with both mods installed. Joining one does not enroll you in the other.

| | Providence · default | Providence Story · optional |
| --- | --- | --- |
| Start | `/pv join` | Talk to an NPC and accept a lead (auto-enrolled on join; `/pvs leave` mutes, `/pvs join` resumes) |
| Players | One council per world, 2–4 delegates selected from enrolled players | Open cases per world, opt-in by lead; soloable beats with cheaper co-op routes |
| Decisions | Earn a vote, then choose Guild or Commons. A deadline and quorum let the council resolve. | Dialogue and objectives in the journal; no votes, ballots, quorums or reserved roles. Every normal beat is soloable; a second player makes it cheaper, shorter or opens an optional outcome. |
| Runtime | One NeoForge mod. Java owns the rules and the village economy. | Both jars plus a Node.js process on the server. Java sends game events over WebSocket to the TypeScript engine that tracks each case. |
| State | Overworld `data/providence.dat` | Overworld `data/providence_gse.dat` for NPC and zone bindings, plus a case-scoped SQLite database per world for cases, facts and shops |
| Configuration | `config/providence.properties` and the [Java director](src/main/java/dev/providence/core/Director.java) | `config/providence-gse.properties`, the default [Wayhouse pack](story/packs/wayhouse.yaml) and optional `GSE_*` settings. The legacy Switchyard pack uses [story/packs/legacy/switchyard.yaml](story/packs/legacy/switchyard.yaml) and [story/packs/legacy/campaigns/last-carriage.yaml](story/packs/legacy/campaigns/last-carriage.yaml). |

A vote to bring families home in the original *Last Carriage* charter affects settlement history, orders and trust. The default [Wayhouse pack](story/packs/wayhouse.yaml) plays as an additive layer: talk to an innkeeper or miller, accept a lead and follow a short case with no votes. The legacy [Switchyard mystery](story/packs/legacy/switchyard.yaml) keeps the four-seat railway council for replay ([spoilers](story/README.md#the-last-carriage--replay-spoilers)) and is reachable only with explicit legacy flags. Its ballot never pays out emeralds or changes the original council.

### What we kept from John's engine

[John's Generative Story Engine (GSE)](https://github.com/H-H-E/providence/tree/ff2d0aa42d1c06be5094d1d524a7f9f9851fdb1e) contributed five parts to [the optional add-on](https://github.com/H-H-E/providence/commit/5a8598bd6bdb13e6420194ada0b4a3d864516796).

| Part | What you can build on |
| --- | --- |
| [NPCs](story/src/main/java/dev/providence/story/npc/) | Place characters in named zones and bind them to persistent Minecraft entities. |
| [Memory](story/gse/src/memory/) | Store relationships, conversation notes and a shared chronicle in SQLite. |
| [AI direction](story/gse/src/llm/) | Use the macro director to plan the story and the micro responder for dialogue. Both have offline defaults. |
| [Player UI](story/src/main/java/dev/providence/story/client/) | Show conversations, a journal, objectives and waypoints. |
| [Cobblemon adapter](story/src/main/java/dev/providence/story/compat/cobblemon/) | Use supported events such as a successful capture when Cobblemon is installed. |
| [Optional mod bridges](story/src/main/java/dev/providence/story/compat/) | Guarded integrations for Waystones, Iron's Spells, FE, Mekanism, Ars Nouveau, AE2 and KubeJS; Cobblemon stays supported and Farmer's Delight cooking uses core item/block events. |

The [four-player rules](story/gse/src/campaigns/council.ts) and [modpack adaptation](story/gse/src/campaigns/adapt.ts) still back the legacy Switchyard pack. Shops, NPC shopkeepers and a built-in economy (or optional CobbleDollars) are restored in Story: `/pvs shop [shopId]`, `/pvs balance` and `/pvs pay <player> <amount>`, with shop items unlocking from case facts. The original `/pv market`, trade and reward rules remain in place. Newer tooling adds `pack validate`, `pack audit`, `pack build-recipes` and `audit world`, plus generic event→fact bindings under `bounds.events`. Authors can use the agent-first [Providence Builder](docs/builder/usage.md) (CLI + MCP server) for modular story/pack editing, datapack-first recipe ops, packwiz mod lists, world maps, NPC spawn simulation, balance passes and explicit dev-instance tools; the [builder reference](story/builder/README.md) covers every command and config field.

### Try the NPC mystery without Minecraft

From the repository root, use Node 24 and pnpm. The demo runs the default *Wayhouse* pack with scripted events, an authored plan and a mock director. It makes no model calls.

```sh
cd story/gse
pnpm install --frozen-lockfile
pnpm run build
pnpm test
node dist/cli.js demo
```

Watch the innkeeper Mara offer `open_shop`, `ask_clue`, `goodbye` and `lead:cellar`. Accepting `lead:cellar` opens a case; visiting the cellar and millpond patches it solo, leaving `cellar_state=patched`. `node dist/cli.js demo --legacy` replays the old four-seat Switchyard council instead.

**What changes with the modpack today?** The *Wayhouse* pack is authored for the base game; packs declare their leads, objectives and optional mod requirements. Optional mod bridges cover Waystones, Iron's Spells, FE, Mekanism, Ars Nouveau, AE2 and KubeJS alongside Cobblemon, while Farmer's Delight cooking uses core item/block events. Generic event→fact bindings live under `bounds.events`, and `pack validate`, `pack audit`, `pack build-recipes` and `audit world` check a pack before anyone joins. The legacy Switchyard pack still swaps in its Create cogwheel and Cobblemon Electric-capture proofs when those mods are installed ([legacy spoilers](story/README.md#the-last-carriage--replay-spoilers)). The [roadmap](docs/ROADMAP.md) describes the additive direction for regular parties, staggered sessions and public servers.

[Build both mods](story/README.md#minecraft-1211) · [Trace a game event](CONTRIBUTING.md#follow-an-event) · [Add a task](CONTRIBUTING.md#add-a-story-task) · [Author a pack](docs/builder/usage.md)

## Field manual

The commands and settings below apply to the original `/pv` campaign. See [the Story guide](story/README.md) for `/pvs`.

<details>
<summary><strong>Commands</strong> · players and operators</summary>

| Command | What it does |
| :--- | :--- |
| `/pv join` · `/pv leave` | Opt in or stop tracking. Leaving withdraws your active assignment. Stored progress and credits remain. |
| `/pv journal` | Read the charter, private brief, task and ballot. |
| `/pv trail` · `/pv trail orchard` · `/pv trail rail` | Read your letter or choose a trail. Changing trails clears unfinished evidence. |
| `/pv inspect` | Check the item in your main hand and keep it. |
| `/pv link <player>` · `/pv unlink` | Invite or accept a meeting, or clear open invitations. |
| `/pv deliver <player>` | Hand over the exact cargo within six blocks. Both players need survival or adventure mode. The recipient needs an empty slot. |
| `/pv vote guild` · `/pv vote commons` | Cast or change a vote after contributing. |
| `/pv market` · `/pv sell` | Check the order. Sell plain goods once per order near an adult villager or wandering trader. The sale consumes the goods. |
| `/pv claim` | Collect earned emeralds in an empty inventory slot. |
| `/pv profile` · `/pv history` | See earnings, activity and the last six outcomes. |
| `/pv admin status` | Check the configured director, last source, pending request, daily budget and world pressure. |
| `/pv admin start` · `pause` · `resume` · `cancel` | Operators with permission level 2 can skip the intermission, pause time, resume or cancel without rewards. |

</details>

<details>
<summary><strong>Votes, trust and the village economy</strong></summary>

- The server prioritizes delegates with fewer previous assignments. Mining, building, farming, machinery, travel, trading and combat affect specialties. Older activity counts decay.
- A full vote resolves on the next one-second update. Otherwise the deadline decides it. A tie is a truce. A missed quorum raises pressure and leaves orders unfilled.
- Each voter in a successful council earns two emeralds, plus one if their patron wins. Online participants get three minutes of Haste for the Guild, Speed for the Commons or Night Vision for a truce.
- Deliveries, shared successes and voting records affect trust. At 3 trust, an ally on the same council reduces your assignment by one action. Pressure increases it.
- Unfilled demand raises future prices. Sales reduce shortages. The overworld ledger at `data/providence.dat` keeps 128 outcomes, assignments, player progress, relationships, credits and the daily counter.

</details>

<details>
<summary><strong>Server settings and privacy</strong></summary>

Edit `config/providence.properties` after first startup and restart. The clock stops while paused or when no enrolled, non-spectating players are online.

| Setting | Default | Effect |
| :--- | ---: | :--- |
| `duration` | 1200 | Active seconds per charter, from 60 to 86400 |
| `cooldown` | 600 | Seconds between councils and duration of market orders, from 60 to 86400 |
| `dailyCalls` | 48 | Requests per UTC day per world, including failures. Set to 0 to disable model calls. |
| `fallback` | true | Issue built-in stories on missing credentials, quota, invalid output or failure. Set to false to delay the next attempt instead. |

The server allows one pending request. The outer timeout is 35 seconds for the Gateway and 125 seconds for local HTTP. The limit counts calls. Configure spending limits separately at the Gateway. Keep credentials out of Git, client packs, command history and server properties.

**What leaves the server** · The model receives rotating aliases, activity counts, trust, eligible choices, faction balance, shortages, investigation milestones and five recent public outcomes. Names, UUIDs, coordinates, private briefs and raw chat stay out of the request. The synthetic demo adds simulated handoffs and votes. Administrators with save access can read private state.

**What the model controls** · It proposes a permitted dilemma, a public dispatch and each player’s activity, patron and clue. The server validates the plan and owns the inventory, rewards and outcome. Fiction can be wrong. Follow the journal for actual requirements. Providence uses chat and existing items. The artwork illustrates the story setting. The mod does not generate railways, orchards or NPC towns.

</details>

<details>
<summary><strong>Build, verify and contribute</strong></summary>

```sh
./gradlew build
./gradlew runGameTestServer
bash scripts/create-test.sh
bash scripts/cobble-test.sh
```

Run the original mod’s three server profiles with `bash scripts/verify.sh`. [Story has a separate test suite](CONTRIBUTING.md#choose-the-right-test). Each profile has a separate test directory. The helpers verify downloads against pinned SHA-512 digests. The jar lands in `build/libs/`. The optional `./gradlew simulate --args=--live` sends one billable Gateway request with a server-side key and local variables unset.

**Design credits** · [Chronicle](https://github.com/Blunthorn-Modding/Chronicles) informed the finite event catalog. [Game Master Claude](https://github.com/Sstobo/Claude-Code-DND-Harness) informed deadlines and persistence. [StoryMC](https://github.com/canefe/StoryMC) illustrates the separation between narrative and game execution. Providence implements its own rules.

</details>

---

<p align="center">
  <a href="docs/TESTING.md">Test evidence</a> &nbsp; · &nbsp;
  <a href="CONTRIBUTING.md">Contributing</a> &nbsp; · &nbsp;
  <a href="docs/ROADMAP.md">Roadmap</a> &nbsp; · &nbsp;
  <a href="AGENTS.md">Agent guide</a> &nbsp; · &nbsp;
  <a href="https://github.com/H-H-E/providence/issues">Report an issue</a>
</p>
