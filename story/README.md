# Providence Story

Original Providence 1.1 is the default. Its build, saves, /pv commands and campaign remain independent. This optional add-on adapts five parts of John's GSE work from john/gse at ff2d0aa. It has a separate mod ID, /pvs commands and one SQLite database per world. Installing it adds a parallel scenario. It does not import existing council progress.

## Run the example

From story/gse with Node 24 and pnpm, run

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm test
node dist/cli.js demo
```

The demo feeds scripted events to the same story engine as the server. It uses authored plans, in-memory saves and no model calls.

## Where to build

| Feature | Start here |
| --- | --- |
| NPCs | [Cast, zones and plot](packs/switchyard.yaml) and [entity code](src/main/java/dev/providence/story/npc) |
| Memory | [SQLite storage and retrieval](gse/src/memory) |
| Director | [Campaign config](campaigns/last-carriage.yaml), [adaptation](gse/src/campaigns/adapt.ts) and [server rules](gse/src/campaigns/council.ts) |
| UI | [Dialogue, journal and objective HUD](src/main/java/dev/providence/story/client) |
| Optional Cobblemon | [Runtime bridge](src/main/java/dev/providence/story/compat/cobblemon) |

Copy the pack and campaign YAML for a new setting. Declare four roles, two ballot choices, supported evidence events and optional mod requirements. The adapter advertises mod IDs, capabilities and event types. New item checks can use player.item_shown with a namespaced itemId. New gameplay events need a server adapter. Keep council_resolved as the ending condition.

The default auto mode uses a configured model or the first compatible [authored plan](campaigns/plans). Cobblemon takes precedence over Create when both are present. Set adaptation to authored to skip model adaptation or required to fail if no validated model plan is available. The model chooses contacts, tasks and prose. The engine validates IDs, checks proof and counts ballots. Pairings are currently fixed for four players. Use a fresh database for a different campaign or world.

Model calls are off by default. Set GSE_MACRO_PROVIDER to openai, anthropic or gemini, then set GSE_MACRO_MODEL and GSE_MACRO_API_KEY in the server environment. GSE_MACRO_BASE_URL supports a compatible endpoint. GSE_MICRO_* independently enables NPC responses. GSE_DAILY_CALLS defaults to 100. Keep credentials out of packs. Use GSE_AUTH_TOKEN and matching authToken in config/providence-gse.properties on shared hosts.

## Minecraft 1.21.1

Use Java 21. From the repository root, build the original mod and prepare the pinned compile dependencies and isolated test worlds.

```sh
./gradlew build
bash scripts/cobble-test.sh
mkdir -p story/run-tests/base/mods story/run-tests/combined/mods
cp build/libs/providence-1.1.0.jar story/run-tests/base/mods/
cp build/libs/providence-1.1.0.jar run-tests/combined/mods/*.jar story/run-tests/combined/mods/
./gradlew -p story build runGameTestServer
./gradlew -p story runGameTestServer -PrequireCobblemon=true
cd story/gse
node dist/cli.js serve --pack ../packs/switchyard.yaml --campaign ../campaigns/last-carriage.yaml --db data/yard.sqlite
```

Install the original jar and story/build/libs/providence-story-1.0.0.jar on the test server and clients. The sidecar listens on loopback port 8787. Start it before the game. Use /pvs council join merchant, scout, medic or engineer, one role per person. Open the journal with J. Talk to the indicated NPC. Both partners must use /pvs council share NAME within six blocks and 60 seconds. Show a held item with /pvs council show or complete the indicated mod event. Vote with /pvs council vote families or /pvs council vote pump. Use /pvs leave to pause participation. Seats stay reserved.

## The Last Carriage · replay spoilers

Noura matches her sister's freight manifest against Tarek's half tickets. Twelve missing crates are twelve children booked as freight to cross a closed border. Salma and Idris discover that each passing train shakes the clinic pump seal loose.

Noura needs Salma's discharge list to identify the children and learn how long the ward can hold. Tarek needs Idris's pump measurements to work out what the bridge can carry. Removing the casing makes room for six children. The vote goes 3–1 for all twelve. Their families spend the night bailing out the clinic. A tie sends six children beside a dismantled pump.

With any one witness absent only one exchange completes. With any one proof withheld the ballot stays locked. Create substitutes a cogwheel for iron. Cobblemon substitutes an Electric-type capture for the water test. These are simulation results. Headless Minecraft tests separately exercise the adapter with a loopback server.

## In-game validation with MCP

Dev client/server runs include [MCPFabric](https://modrinth.com/mod/mcpfabric) as a `localRuntime` dependency in both the root and `story/` builds (it is never bundled in a release jar). It embeds a loopback HTTP bridge inside the game so an AI agent can inspect the world, screenshots, screens and chat while validating UI or behaviour in a real client.

```sh
./gradlew -p story runClient        # or ./gradlew runClient for the original mod
npx -y mcpfabric-mcp-server         # MCP server (stdio); reads ~/.mcpfabric/bridge.json
```

On first launch the mod writes `config/mcpfabric.config.json` in the run directory (`story/run/config/...` or `run/config/...`); the token is not printed, and the address plus token go to `~/.mcpfabric/bridge.json` while the game runs, so the MCP server needs no extra configuration. Keep `host` on `127.0.0.1` and `requireAuth` true. Trim the tool list with `MCPFABRIC_TOOLSETS` (for example `play,devtools`, or `readonly` for read-only checks); `enableDevTools` and `enableUiControl` are off by default. The headless `runGameTestServer` path remains the automated check.
