# Providence Builder — getting started

The Providence Builder is an agent-first authoring toolset for Providence Story packs. It
provides one set of tools through both a CLI and a stdio MCP server. There is no UI, and
nothing is deployed: the builder only edits project files and reads a dev instance when asked.

Every project mutation is a **change set**: the tool returns a validated diff and a
`changeSetId`, and nothing is written until you run `changeset apply <changeSetId>`.

For the full tool list, options and `builder.yaml` reference, see the
[builder README](../../story/builder/README.md). For the agreed design decisions, see the
[builder plan](../../story/docs/BUILDER-PLAN.md).

## Install and build

Requires Node ≥ 22.5 and pnpm. `story/builder` imports the built `story/gse` package, so build
gse first:

```sh
pnpm --dir story/gse install --frozen-lockfile
pnpm --dir story/gse run build
pnpm --dir story/builder install --frozen-lockfile
pnpm --dir story/builder run build
```

From the repository root the CLI is `node story/builder/dist/cli.js` (the package also installs
a `providence-builder` bin). `--help` lists every command. Output is JSON on stdout —
`{"ok":true,"data":...}` or `{"ok":false,"error":...,"details":...}` — and the exit code is 0
only when `ok` is true. Global options: `--cwd <dir>` and `--input '<json object>'`.

## Use it through MCP

The MCP server mirrors the CLI tools one-for-one with the same dotted names (`story.edit`,
`map.layout`, …). Point an MCP host at:

```sh
node story/builder/dist/cli.js mcp --cwd story/packs/lanternwick
```

Tools accept an optional `project` path (default: server cwd). Resources read the project at
server cwd: `providence-builder://schema/story-pack`, `providence-builder://schema/sections`,
`providence-builder://schema/capabilities`,
`providence-builder://project/info|pack|validation|audit|balance|change-sets` and
`providence-builder://project/file/{path}`.

## Start from a project

A builder project is a modular GSE pack directory such as `story/packs/lanternwick/`, the
committed starter project. It holds `manifest.yaml`, `bounds.yaml`, `zones.yaml`, `cast.yaml`,
`leads.yaml`, `plot.yaml` plus optional sections (`map`, `shops`, `recipes`, `extensions`),
a `builder.yaml` config, a `packwiz/` mod list and `generated/` outputs.

```sh
# read-only tour of the starter project
node story/builder/dist/cli.js project info --project story/packs/lanternwick
node story/builder/dist/cli.js validate story/packs/lanternwick
node story/builder/dist/cli.js story show --project story/packs/lanternwick --path "cast[id=keeper]"
```

Create a new project from the starter template, or expand a single-file legacy pack like
`story/packs/wayhouse.yaml`. Both propose a change set, so apply it to write the files:

```sh
node story/builder/dist/cli.js project init my-pack --dir story/packs/my-pack --title "My Pack"
node story/builder/dist/cli.js changeset apply <changeSetId>

node story/builder/dist/cli.js project import story/packs/wayhouse.yaml --dir /tmp/wayhouse
node story/builder/dist/cli.js changeset apply <changeSetId>
```

## The two-step rule

1. Call a mutating tool — it validates the result and returns `changeSetId`, base and new
   file hashes, and a unified diff.
2. Inspect the diff (`changeset show <changeSetId>`, or read the tool output).
3. Apply it with `changeset apply <changeSetId>`.

Apply fails cleanly if any target file changed since the proposal. Pending change sets live
outside the project (in your temp directory, or `$PROVIDENCE_BUILDER_STATE` if set), so
`changeset list` works from any directory. Paths outside the project are rejected.

```sh
node story/builder/dist/cli.js story edit --project story/packs/lanternwick \
  --ops '[{"op":"set","path":"manifest.title","value":"Lanternwick Revised"}]'
node story/builder/dist/cli.js changeset apply cs_xxxxxxxxxxxx
```

`story edit` paths use dot properties, `[0]` indices, `[id=keeper]` matches and quoted keys
(`recipes.prices["minecraft:bread"]`). Ops are `set`, `remove` and `insert`. The edit is
checked against the GSE schema and validator before a change set is proposed.

Cast capability allowlists use the same path grammar (`cast[].capabilities` is an optional
array of capability ids). Set, append or remove an allowlist:

```sh
node story/builder/dist/cli.js story edit --project /tmp/pvb-cap-demo \
  --ops '[{"op":"set","path":"cast[id=keeper].capabilities","value":["shop:open_shop","cobblemon:heal_party","cobblemon:spawn_pokemon"]}]'
node story/builder/dist/cli.js story edit --project /tmp/pvb-cap-demo \
  --ops '[{"op":"insert","path":"cast[id=keeper].capabilities","value":"irons:teach_spell"}]'
node story/builder/dist/cli.js story edit --project /tmp/pvb-cap-demo \
  --ops '[{"op":"remove","path":"cast[id=keeper].capabilities"}]'
node story/builder/dist/cli.js changeset apply <changeSetId>
```

Inspect the central capability policy catalog and effective per-cast capabilities (read-only):

```sh
node story/builder/dist/cli.js capabilities show --project /tmp/pvb-cap-demo
node story/builder/dist/cli.js capabilities show --project /tmp/pvb-cap-demo --npc keeper
```

Setup requirements: `shop:open_shop` needs `cast.shopId`;
`cobblemon:start_trainer_battle` needs `cast.trainerProfile`. `capabilities.show` reports
missing setup as `project.setupIssues` (and per cast in `cast[].setupIssues`). The GSE
validator reports `UNKNOWN_CAPABILITY`, `CAPABILITY_NOT_ASSIGNED_TO_CAST`,
`CAPABILITY_SETUP_MISSING`, `CAPABILITY_ALLOWLIST_OMITTED` (warning) and
`CAPABILITY_EMITTER_DISALLOWED` through `validate` / `project.validation`. An omitted
allowlist keeps legacy allow behavior with the warning; the starter and
`story/packs/lanternwick/` declare explicit lists.

Cobblemon Pokémon grants and NPC trades: `cobblemon:give_pokemon` is pack/engine only and a
full party prompts the player to pick which Pokémon to swap out (moving it to the PC);
`cobblemon:trade_pokemon` is micro/pack, requires a non-empty party and uses the `trade`
dialogue intent, and `cobblemon:faint_party_member` knocks out a selected party slot
(`cobblemon:start_trainer_battle` also takes `preFaint`). `cobblemon:spawn_pokemon` extras
(`aspects`, `heldItem`, `persistent`), `core:item_grant` `displayName`/`lore`, per-player
`shop:set_discount` (`playerId`) and roster-slot `aspects`/`heldItem` are reflected in
`capabilities.show` and the schema resource.

Server state, per-player progress and deterministic decisions (R5–R7): `bounds.statePolicy.declared`
and state deltas/bindings/predicates accept `scope: server` (shared across cases, persisted);
`manifest.progressionMode` controls case joining (`shared`/`hybrid` join open cases,
`per_player` creates a private case); outcomes accept `perPlayer: true`; plot nodes accept
`choicePrompt`, `mustChoose` and authored deterministic `choices`, surfaced through
`core:prompt_choice` without an LLM turn; `bounds.npcActions` rules fire deterministic pack
actions from state predicates (including server-scope facts). Core item helpers expose
`core:item_grant` and `core:item_remove`. Schema resource `providence-builder://schema/story-pack`
includes all new fields and the capability catalog includes the new policies.

### Multi-player NPC scenes

Only some NPCs need to serve several players at once. Set `conversationMode: parallel` on
those cast members (default `exclusive` keeps the single busy line), and let an NPC start a
conversation with `core:npc_engage` actions in plot node entry/outcome actions:

```sh
node story/builder/dist/cli.js story edit --project /tmp/pvb-cap-demo \
  --ops '[{"op":"set","path":"cast[id=keeper].conversationMode","value":"parallel"}]'
node story/builder/dist/cli.js story edit --project /tmp/pvb-cap-demo \
  --ops '[{"op":"set","path":"plot.nodes[id=harbor].outcomes[id=take_key].actions","value":[{"capability":"core:npc_engage","params":{"actorId":"keeper"},"target":"all_players"}]}]'
node story/builder/dist/cli.js changeset apply <changeSetId>
node story/builder/dist/cli.js spawn show --project /tmp/pvb-cap-demo
node story/builder/dist/cli.js capabilities show --project /tmp/pvb-cap-demo --npc keeper
```

`core:npc_engage` must name a cast member in `params.actorId` and use `target: actor` or
`all_players`; validation reports `UNKNOWN_ENGAGE_ACTOR` / `ENGAGE_TARGET_MISSING`. Parallel
NPCs run one conversation instance per player, so an `all_players` engage opens a separate
NPC-first dialogue for each targeted player; exclusive NPCs skip a busy instance.

## Common author tasks

All of these read `--project <dir>`; mutating ones return change sets to apply.

```sh
# map: compiled runtime config, deterministic layout and SVG preview
node story/builder/dist/cli.js map compile --project story/packs/lanternwick
node story/builder/dist/cli.js map layout  --project story/packs/lanternwick
node story/builder/dist/cli.js map svg     --project story/packs/lanternwick

# NPC spawns: read-only model, validation and per-act simulation
node story/builder/dist/cli.js spawn show     --project story/packs/lanternwick
node story/builder/dist/cli.js spawn validate --project story/packs/lanternwick
node story/builder/dist/cli.js spawn simulate --project story/packs/lanternwick

# recipes: story recipes compile to datapack (default) or kubejs;
# packops.yaml compiles datapack-first
node story/builder/dist/cli.js recipes build datapack --project story/packs/lanternwick
node story/builder/dist/cli.js recipes compile --project story/packs/lanternwick

# balance: read-only report first, then apply selected proposal IDs
node story/builder/dist/cli.js balance report --project story/packs/lanternwick
node story/builder/dist/cli.js balance apply --project story/packs/lanternwick --ids '["prop_a","prop_b"]'

# author-side packwiz mod list (mods only)
node story/builder/dist/cli.js packwiz list     --project story/packs/lanternwick
node story/builder/dist/cli.js packwiz validate --project story/packs/lanternwick
```

Generated outputs land under `generated/` by default. `balance apply` proposes edits to the
authored YAML; it never writes directly. `packwiz add` needs `--from-file <jar> --url <url>`,
`--metadata <json>` or `--modrinth <json>` (the only network call).

## Dev-instance helpers (optional, dev only)

These are explicit, allowlist-gated (`gse-test`) and never auto-run or auto-launch:

```sh
node story/builder/dist/cli.js mc status --project story/packs/lanternwick
node story/builder/dist/cli.js mc world  --project story/packs/lanternwick
node story/builder/dist/cli.js mc autoop --project story/packs/lanternwick
node story/builder/dist/cli.js mc launch --project story/packs/lanternwick --dry-run
```

The instance is configured in the project's `builder.yaml`; see the builder README for every
field and the full capability descriptions.

## Where to go next

- [Builder README](../../story/builder/README.md) — all tools, project layout, `builder.yaml`,
  packwiz, map, spawn, balance and dev-env details.
- [Builder plan](../../story/docs/BUILDER-PLAN.md) — agreed scope and decisions D24–D37.
- [Story guide](../../story/README.md) — pack schema, `/pvs` commands and the GSE engine.
