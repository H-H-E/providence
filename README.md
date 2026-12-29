# Providence

**A multiplayer story director for Minecraft Java 1.21.1** · NeoForge · Create · Cobblemon · DeepSeek Flash

At midnight every third tree in the orchard flowers. A railway worker finds fruit under the floorboards of an empty carriage. The two players receive different letters. It takes both of them to work out what the council is about to vote on.

Providence adds opt-in investigations, secret interests, physical deliveries and a village market to an existing survival world. The characters in the story are the people playing on the server. The interface uses ordinary Minecraft chat, clickable vote buttons and inventory items.

[Get the mod](dist/providence-1.1.0.jar) · [Test evidence](docs/TESTING.md) · [Story guide with spoilers](docs/TRAILS.md) · [Contribute](CONTRIBUTING.md) · [Agent guide](AGENTS.md)

## Demo a season locally

Run these from a checkout with JDK 21. The first command replays [The third carriage](docs/SEASON.md). The second runs an example program that you can replace with your own agent.

```sh
./gradlew demo --args="--replay examples/third-carriage.json"
./gradlew demo --args="--agent python3 scripts/example_agent.py"
```

For a local OpenAI-compatible server set `PROVIDENCE_LOCAL_MODEL` to its model ID and `PROVIDENCE_LOCAL_PORT` to its port, then run `./gradlew demo`. The same variables work in the Minecraft server process. Demo mode requires no Gateway key and never silently substitutes a story. [Local server setup, agent protocol and headless replay](docs/LOCAL-DEMO.md).

## Play the first session

1. Back up the world and stop the server. Install Java 21 and NeoForge 21.1.269 for Minecraft 1.21.1. Put the Providence jar under `mods/`. For the combined experience install [Create](https://modrinth.com/mod/create) 6.0.10, [Cobblemon](https://modrinth.com/mod/cobblemon) 1.8.4 and [Kotlin for Forge](https://modrinth.com/mod/kotlin-for-forge) 5.14.0 on the server and clients. Use matching modpack versions. Providence has no dedicated client UI.
2. Set `AI_GATEWAY_API_KEY` in the **server process environment** for DeepSeek, or use the local model settings above. Keep it out of client packs, command history, server properties and Git. Restart after changing the key. Offline play is available without one.
3. Have at least two players enter `/pv join`. One can follow `/pv trail orchard`, another `/pv trail rail`. Each player can read their own clue with `/pv trail`. Hold the requested sample and use `/pv inspect`.
4. Compare stories. Meet within six blocks and each use `/pv link <otherPlayer>` within one minute. Watch for a council decision. If an operator wants to call the council immediately, use `/pv admin start`.
5. Open `/pv journal` for the shared dilemma and your private assignment. Complete the task or personally hand supplies to a different delegate. Vote for the Guild or Commons. Return to `/pv trail` to see what your decision changed.

Only the investigators who consent to a meeting share progress. You can keep playing independently, skip the investigation or leave. The council continues while at least one enrolled, non-spectating player is online.

## Commands

| Command | Result |
| --- | --- |
| `/pv join`, `/pv leave` | Opt in or stop tracking. Leaving removes an active assignment. Stored progress and credits remain. |
| `/pv trail [orchard or rail]` | Read your letter or take a path. Switching before the ending clears your investigation evidence. |
| `/pv inspect` | Check the main-hand item without consuming it. |
| `/pv link <player>`, `/pv unlink` | Invite a nearby investigator, accept a reciprocal invitation or clear open invitations. |
| `/pv journal` | Check the current charter, your task, patron and sealed ballot. |
| `/pv deliver <player>` | Transfer exactly the specified cargo from your hand to a delegate within six blocks. They need an empty slot. Both players must be in survival or adventure mode. |
| `/pv vote guild`, `/pv vote commons` | Vote after contributing. Revise the ballot until the council closes. |
| `/pv market`, `/pv sell` | Check the current order. Sell plain goods once per order near an adult villager or wandering trader. This consumes goods. |
| `/pv claim` | Collect earned emeralds in an empty inventory slot. |
| `/pv profile`, `/pv history` | Review activity, earnings and the last six outcomes. |
| `/pv admin status` | Check director configuration, calls, pause state, director source and world pressure. Requires permission level 2. |
| `/pv admin start`, `pause`, `resume`, `cancel` | Operator controls. Start bypasses the normal intermission. A cancelled charter awards nothing. |

## What the director controls

The server picks two to four delegates, giving priority to those with the fewest previous assignments. It shuffles tie groups so the same eight friends do not spend every session in two separate parties. Observed activities include machine placement and crafting, building, travel, ore mining, farming, trading and fighting hostile mobs. Activity scores decay after each assignment.

[DeepSeek V4.1 Flash](https://vercel.com/ai-gateway/models/deepseek/deepseek-v4.1-flash) receives a choice of legal charters, anonymous role summaries, pairwise trust, faction balance, shortages, investigation milestones and five recent public outcomes. It chooses a charter, writes a dispatch, and assigns each delegate one activity, patron and private clue. The server validates the plan and sends the result to the appropriate players. Calls run asynchronously against Vercel AI Gateway. A 35-second outer timeout, one pending request per server and a world-level daily limit bound requests. `/pv admin status` shows the last source and whether a request is pending. Key presence alone does not establish successful authentication.

The author-written investigation remains playable with the built-in director. The live model cannot execute console commands, change inventories or set rewards. Text may still be inaccurate. Server instructions in the journal take precedence. The rail and orchard are story settings. Providence does not generate a new railway, orchard or autonomous NPC population.

## Stakes and continuity

- At least two ballots are needed. A fully voted chapter resolves on the next one-second update. Otherwise the deadline decides it. A tie is a truce. Insufficient ballots raise pressure and leave goods in short supply.
- A successful vote gives each voter two emeralds plus one if their patron wins. Online participants receive three minutes of Haste, Speed or Night Vision for a Guild victory, Commons victory or truce respectively.
- A short-lived village order opens for the charter's cargo. Unfilled demand raises subsequent prices. Sales lower the shortage. Finishing the investigation gives a permanent one-emerald bonus per sale.
- Handoffs and shared successes affect pairwise trust. Trusted partners reduce each other's workload. Pressure increases it. The ledger retains 128 council outcomes and stores active assignments, individual progress, economic state, relationships, credits and the daily counter in the overworld's `data/providence.dat`.
- The server stores UUIDs and the last sampled travel position locally. The Gateway receives aliases and aggregated actions. The mod does not read free-form chat or send player names, exact coordinates or UUIDs to the model. Administrators with access to the save can read private state.

## Server settings

Edit `config/providence.properties` after first startup, then restart.

| Key | Default | Meaning |
| --- | --- | --- |
| duration | 1200 | Charter length in active seconds, from 60 to 86400 |
| cooldown | 600 | Seconds between councils and duration of a market order, from 60 to 86400 |
| dailyCalls | 48 | Requests per UTC day per world, including failed attempts. Set to 0 for offline play. |
| fallback | true | Use built-in stories on missing credentials, quota, invalid output or network failure. False delays the next attempt. |

The initial delay is 120 active seconds. Time stops while the campaign is paused or nobody eligible is present. The call limit counts requests, not dollars. Configure spending limits separately at the Gateway.

## Build and verify

```sh
./gradlew build
./gradlew runGameTestServer
bash scripts/create-test.sh
bash scripts/cobble-test.sh
```

For a single command with log checks, use `bash scripts/verify.sh`. Use a JDK 21 installation. The jar is written to `build/libs/`. Each server profile gets a separate test directory. The two helpers verify third-party downloads against pinned SHA-512 digests. For one optional, billable synthetic request run `./gradlew simulate --args=--live` with a server-side key.

## Design references

[Chronicle](https://github.com/Blunthorn-Modding/Chronicles) informed the finite event catalog. [Game Master Claude](https://github.com/Sstobo/Claude-Code-DND-Harness) informed the deadline and persistence design. [StoryMC](https://github.com/canefe/StoryMC) illustrates the separation between narrative direction and Minecraft execution. Providence implements its own rules and uses these projects as design references. None is a runtime dependency.
