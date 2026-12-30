# Providence Builder

Agent-first authoring toolset for Providence story packs and pack content. It ships one tool
registry through both a CLI and a stdio MCP server — there is no bespoke UI. Every project
mutation is a validated, hash-checked change set proposed first and applied explicitly.

See the [builder plan](../docs/BUILDER-PLAN.md) for the agreed design and decisions.

## Setup

Requires Node ≥ 22.5 and pnpm. `story/builder` depends on the built `story/gse` package
(`@providence/story`), so build gse first:

```sh
pnpm --dir story/gse install --frozen-lockfile
pnpm --dir story/gse run build
pnpm --dir story/builder install --frozen-lockfile
pnpm --dir story/builder run build
```

Verify:

```sh
pnpm --dir story/gse run typecheck && pnpm --dir story/gse test && pnpm --dir story/gse run build
pnpm --dir story/builder run typecheck && pnpm --dir story/builder test && pnpm --dir story/builder run build
```

The CLI is `providence-builder` (bin in `story/builder/package.json`). From a checkout that is
`node story/builder/dist/cli.js`; symlink it or set an alias `pvb` if you prefer.

Output is JSON on stdout (`{ok:true,data}` or `{ok:false,error,details}`); exit code 0 on ok.

## MCP server (primary author view)

```sh
node story/builder/dist/cli.js mcp --cwd story/packs/lanternwick
```

Point an MCP host at that command. Tools take an optional `project` path (default: server cwd);
resources read the project at server cwd. Exposed resources:

- `providence-builder://schema/story-pack` — JSON Schema of the GSE StoryPack
- `providence-builder://schema/sections` — pack sections and modular file names
- `providence-builder://schema/capabilities` — central GSE capability policy catalog
  (classes, emitters, approval rules, requirements, setup, params and budgets)
- `providence-builder://project/info` · `pack` · `validation` · `audit` · `balance` · `change-sets`
- `providence-builder://project/file/{path}` — read-only project file access

Tool list (each is also a CLI command, e.g. `story edit`, `map layout`, `packwiz validate`):

| Group | Tools |
| --- | --- |
| project | `project.init`, `project.import`, `project.info`, `validate` |
| changeset | `changeset.apply`, `changeset.list`, `changeset.show` |
| story | `story.show`, `story.edit` |
| capabilities | `capabilities.show` |
| recipes | `recipes.show`, `recipes.edit`, `recipes.compile`, `recipes.build` |
| packwiz | `packwiz.list`, `packwiz.validate`, `packwiz.add`, `packwiz.remove`, `packwiz.diff-instance` |
| map | `map.compile`, `map.layout`, `map.svg` |
| spawn | `spawn.show`, `spawn.validate`, `spawn.simulate` |
| balance | `balance.report`, `balance.apply` |
| mc (dev only) | `mc.status`, `mc.launch`, `mc.world`, `mc.autoop` |

## Project layout

A builder project is a modular GSE pack directory:

```
story/packs/<id>/
  builder.yaml          # builder config (dev instance, balance inputs, outputs dir)
  manifest.yaml  bounds.yaml  zones.yaml  cast.yaml  leads.yaml  plot.yaml
  map.yaml  shops.yaml  recipes.yaml  extensions.yaml   # optional sections
  packops.yaml          # optional builder recipe/system ops (datapack-first)
  packwiz/              # author-side mod list: pack.toml, index.toml, mods/*.pw.toml
  kubejs/server_scripts/  # managed outputs only for datapack-impossible ops
  generated/            # compiled outputs (datapack, map, reports); safe to ignore in git
```

`story/packs/wayhouse.yaml` stays the legacy single-file pack; `story/packs/lanternwick/` is the
committed modular starter project. Expand any single-file pack with `project import`.

```sh
# from the repo root
node story/builder/dist/cli.js project init my-pack --dir story/packs/my-pack --title "My Pack"
node story/builder/dist/cli.js changeset apply <changeSetId>
node story/builder/dist/cli.js project import story/packs/wayhouse.yaml --dir /tmp/wayhouse
```

## Mutations are two-step

Every mutation tool returns a change set (validated diff + `changeSetId` + base sha256 hashes);
nothing is written until `changeset apply <id>`. Apply fails cleanly if any file changed since
the proposal. Paths are confined to the project root; paths that escape are rejected.

```sh
node story/builder/dist/cli.js story edit --project story/packs/lanternwick \
  --ops '[{"op":"set","path":"manifest.title","value":"Lanternwick Revised"}]'
node story/builder/dist/cli.js changeset apply cs_xxxxxxxxxxxx
```

`story.edit` path grammar: dot properties, bracket index `[0]`, bracket match `[id=keeper]`,
quoted keys `["minecraft:bread"]`. Covers manifest, bounds, cast (including
`cast[id=keeper].capabilities` and `cast[id=keeper].conversationMode`), zones, leads, plot nodes,
objectives, outcomes, actions, shops, recipes, map and extensions. Ops: `set`, `remove`, `insert`.

## Capabilities

### Capability policy and cast allowlists

The GSE owns one central capability policy table (`@providence/story/engine/capability-policy`):
execution authority, approval class (`conversation` / `read` / `state`), emitters, requirements,
setup, parameter rules and budget hooks. Unknown capability ids are denied for every emitter.
`capabilities.show` (read-only) returns that catalog plus the effective per-cast capabilities for
a project, and `providence-builder://schema/capabilities` exposes the catalog as an MCP resource:

```sh
node story/builder/dist/cli.js capabilities show --project story/packs/lanternwick
node story/builder/dist/cli.js capabilities show --project story/packs/lanternwick --npc keeper
```

Each cast member may declare an explicit allowlist:

```yaml
cast:
  - id: keeper
    shopId: harbor_store
    capabilities:
      - shop:open_shop
      - cobblemon:heal_party
```

- `cast[].capabilities` is optional; omitting it keeps legacy allow behavior and validation warns
  (`CAPABILITY_ALLOWLIST_OMITTED`). The starter and `story/packs/lanternwick/` emit explicit lists.
- `core:npc_engage` lets a pack action have an NPC start a conversation with a target player
  (`params.actorId`, `target: actor` or `all_players`); the GSE runs the opening turn and emits
  `core:dialogue_open`. Validation rejects an unknown actor (`UNKNOWN_ENGAGE_ACTOR`) and
  `target: none` (`ENGAGE_TARGET_MISSING`). Author it in `entryActions` / `outcomes[].actions`.
- `cast[].conversationMode` is `exclusive` (default) or `parallel`; `parallel` runs one
  conversation instance per player for that NPC so multiplayer scenes and several players talking
  to one NPC work at once. `spawn.show` reports it per cast member; the starter sets `parallel`
  on the shopkeeper.
- `shop:open_shop` requires `cast.shopId`; `cobblemon:start_trainer_battle` requires
  `cast.trainerProfile`. `capabilities.show` lists missing setup per cast (`setupIssues`).
- Cobblemon story grants: `cobblemon:give_pokemon` (pack/engine only; a full party opens a
  deterministic player prompt to choose which Pokémon to swap out, with that Pokémon moved
  to the PC), `cobblemon:trade_pokemon` (NPC trade; the player chooses an eligible party
  Pokémon, and the `trade` dialogue intent points responders at the capability), and
  `cobblemon:faint_party_member` (knock out a selected party slot before/outside battle;
  `cobblemon:start_trainer_battle` also accepts `preFaint` selectors). `cobblemon:spawn_pokemon`
  accepts `aspects`, `heldItem` and `persistent`; `core:item_grant` accepts `displayName`/`lore`;
  `shop:set_discount` accepts `playerId` for a persistent per-player multiplier.
  `cobblemon:start_trainer_battle` roster slots honour `aspects` and `heldItem`.
- Edit allowlists through `story.edit`, e.g.
  `cast[id=keeper].capabilities` with a `set` (array), `insert` (append one id) or `remove` op.
- R5–R7 authoring: `bounds.statePolicy.declared` variables, state deltas, event bindings and fact predicates support `scope: server` (shared season facts); `manifest.progressionMode` semantics are `shared`/`hybrid` (join open cases) vs `per_player` (own case, no auto-join); outcomes accept `perPlayer: true`; plot nodes accept `choicePrompt`, `mustChoose` and `choices` (`id`, `label`, optional `when`, `stateDeltas`, `actions`, `nextNodeIds`), surfaced through `core:prompt_choice`; `bounds.npcActions` rules (`when`, `actions`, optional `perPlayer`, `once` default true, `maxTriggers`/`cooldownSec`) fire deterministic pack actions from state without a model call.
- Core inventory capabilities: `core:item_grant` (adds items; leftovers drop at the player) and `core:item_remove` (atomic removal, fails without consuming if quantity is missing); both are pack/engine-safe and `core:item_grant` may remain micro-emitted with director approval.
- Validator diagnostics: `UNKNOWN_CAPABILITY`, `CAPABILITY_NOT_ASSIGNED_TO_CAST`,
  `CAPABILITY_SETUP_MISSING`, `CAPABILITY_ALLOWLIST_OMITTED` (warning),
  `CAPABILITY_EMITTER_DISALLOWED`, `DUPLICATE_CHOICE`, `CHOICES_MISSING`, `DUPLICATE_NPC_ACTION`.
  `validate` surfaces them in `validation`.

### Datapack first; KubeJS only when a datapack cannot do it

Story recipes stay in pack `recipes:` and compile through the GSE recipe compiler
(`recipes build datapack|kubejs`). Builder system ops live in `packops.yaml` and compile with
`recipes compile`:

- `add` / `override` recipes, item tags, loot tables → datapack under `generated/datapack/`
- recipe `remove` and `custom` types → managed `kubejs/server_scripts/providence_system.js`

If all ops are datapack-expressible, no KubeJS script is emitted (and a stale managed script is
proposed for deletion).

### Packwiz (author-side mod list)

`packwiz/` is a valid packwiz pack covering mods only (`pack.toml`, `index.toml`,
`mods/*.pw.toml`); configs, kubejs and resource packs are intentionally not tracked there.
There is no player-facing export/install flow.

```sh
node story/builder/dist/cli.js packwiz add --project <dir> --from-file /path/to/mod.jar --url https://example.invalid/mod.jar --slug my-mod
node story/builder/dist/cli.js packwiz validate --project <dir>
node story/builder/dist/cli.js packwiz diff-instance --project <dir>
node story/builder/dist/cli.js packwiz remove my-mod --project <dir>
```

`packwiz.add` also accepts explicit `metadata` or `modrinth` (`{projectId, versionId}`, resolved
via the Modrinth API; the only network call in the builder).

### World config & map

`map.compile` returns the GSE `compileMapConfig` output and proposes `generated/map-config.json`.
`map.layout` builds a deterministic top-down layout (zones, shapes, waypoints, plot-derived
connections, acts, zone availability) and proposes `generated/map/layout.json`. `map.svg`
renders a byte-deterministic `generated/map/preview.svg` from the authored zone graph. No world
saves or region files are parsed.

### NPC spawn logic

Author cast home zones, movement modes, patrol waypoints and `map.npcSpawning` rules via
`story.edit`. Then:

- `spawn.show` — effective spawn and conversation model per cast member (including `conversationMode`)
- `spawn.validate` — zone refs, caps, movement modes, patrol waypoints, acts, staging hints
- `spawn.simulate` — deterministic per-act spawn simulation (zone rule filters, caps, mirroring
  Java `ZoneManager` staging-hint anchor resolution and `NpcManager` jitter)

No Java spawner changes are required.

### Balance pass

`balance.report` is read-only and covers economy/pricing (price vs cost, money loops, starting
balance, sell ratios, stock, reward budgets), progression pacing, trainer scaling, loot/drop
rates and spawn densities. Inputs: authored project data, recipe/loot JSONs parsed from the dev
instance's mod jars, and operator dumps (AMI item dump, recipe/KubeJS exports). Unknown mod items
are flagged for explicit anchors rather than guessed. Findings and proposed numeric diffs carry
stable IDs.

`balance.apply --ids '["prop_a","prop_b"]'` (or all proposals when `ids` is omitted) validates and
proposes a change set; it never writes directly.

### Dev environment (PrismLauncher, explicit & dev-only)

Authoring-only for production: the builder has no deploy, Docker, container or mount management.
Dev env tools are opt-in and **never** auto-launched by other tools:

- `mc.status` — allowlisted instance state + `latest.log` tail (read-only)
- `mc.world` — read-only world list, `level.dat` metadata and Xaero waypoints
- `mc.autoop` — writes the locally signed-in PrismLauncher account into the dev world's
  `ops.json` (Minecraft's own op config; never story data; dev instance only)
- `mc.launch` — launches the allowlisted PrismLauncher instance explicitly (detached), auto-op
  first when `dev.autoOp` is true; `--dry-run` returns the command without launching

Allowlist: only `gse-test` (see `src/mc/prism.ts`). Accounts parsing returns only name/uuid and
never reads tokens into output. Opt-in `mc.launch` is for dev tests only.

## `builder.yaml`

```yaml
schema: 1
dev:
  instance: gse-test                  # allowlisted dev instance
  instancesDir: ~/.../PrismLauncher/instances   # optional override (macOS default shown by code)
  modsDir: ...                        # optional; default <instance>/minecraft/mods
  savesDir: ...                       # optional; default <instance>/minecraft/saves
  world: Arkanor                      # optional; auto-detected if one world exists
  autoOp: true                        # dev-only auto-op of local Prism account
balance:
  itemDumps: []                       # operator export dumps (e.g. AMI item dump JSON)
  recipeDumps: []                     # operator recipe/KubeJS export dumps
  parseModJars: true                  # parse recipe/loot JSONs from dev instance mod jars
outputs:
  dir: generated
```

## Out of scope (by design)

No production deploy / Docker / container / mount management; no Storylet Studio in the builder
(sandbox keeps its own use); no world-save/region parsing; no Java spawner changes; no
auto-applied balance tuning; no player-facing packwiz export/install; no bespoke UI; no
auto-launching Minecraft.
