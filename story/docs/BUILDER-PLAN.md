# Providence Builder — story/pack builder plan

Status: agreed design from grilling rounds 1–6 (2026-12-29). **Implemented on this branch**:
`story/builder` package (`@providence/builder`, bin `providence-builder`) with shared CLI/MCP
tool registry, two-step change sets, modular project tools, datapack-first recipes, author-side
packwiz, world config/map + SVG, NPC spawn validation/simulation, full balance pass, MCP
stdio server/resources and dev-only PrismLauncher tools; starter project at
`story/packs/lanternwick/`. Builder suite: 17 test files / 150 tests green, typecheck/build
clean; gse suite: 13 files / 107 tests green (incl. modular `leads.yaml` loader); root and
story Java compile green.
Branch: `john/providence-builder` (off `main` a9ec0dd).
Companion: [ADDITIVE-STORY-PLAN.md](ADDITIVE-STORY-PLAN.md) (D1–D10),
[EMERGENT-PLAY-PLAN.md](EMERGENT-PLAY-PLAN.md) (D11–D15),
[TOKEN-EFFICIENCY-PLAN.md](TOKEN-EFFICIENCY-PLAN.md) (D16–D23). Decisions below continue at D24.
Not a rewrite of any of them.

## Direction

- One authoring toolset for story packs and pack content: a separate CLI + MCP server, with
  the **agent interface as the primary author view**. No bespoke UI.
- Authoring-only: the builder owns project files. It never manages production deploy, Docker
  containers, mounts or runtime file copying. Dev environment is in scope (explicit PrismLauncher
  dev helpers), production is not.
- Eat our own schema: the builder edits and validates the existing GSE StoryPack schema
  directly (modular YAML). Storylet Studio is not used by the builder; the sandbox stays untouched.
- Datapack first: anything a datapack can express compiles to a datapack. KubeJS output exists
  only for operations a datapack cannot express.
- No silent rewrites: every mutation is a validated, hash-checked change set applied explicitly.
  Balance findings are proposals until applied.
- Keep everything already working: `story/packs/wayhouse.yaml`, the GSE engine/server/CLI,
  sandbox experiments and the Java mod stay untouched/backward-compatible.

## Decisions locked in grilling

| # | Decision |
| --- | --- |
| D24 | **Separate CLI tool**: builder is its own package `story/builder` (`@providence/builder`, bin `providence-builder`), importing gse's schema/validator/audit/compile modules through package exports — no duplicated schema, one shared tool registry. |
| D25 | **Agent interface is the main view**: one tool registry exposed by both an MCP (stdio) server (`providence-builder mcp`) and identical CLI commands; no custom workbench UI. |
| D26 | **Authoring-only; dev env in scope, production out**: no deploy step, no Docker/container/mount management, no runtime file copying. Dev environment tools are explicit and opt-in, never auto-run during edits/builds. |
| D27 | **PrismLauncher dev tools**: opt-in `mc.launch` (allowlisted instance only, default `gse-test`), `mc.status` (instance/process state + optional `latest.log` tail), and a read-only `mc.world` tool (list worlds, read `level.dat`/waypoints from the dev instance saves). Dev-env auto-op of the locally signed-in PrismLauncher account lives in Minecraft's own op config (`ops.json`), never in story data, and only in the dev environment. |
| D28 | **Storylet dropped from the builder**: canonical story source stays the existing GSE pack schema (modular YAML: manifest, bounds, zones, cast, leads, plot, shops, recipes, map), edited/validated/compiled by the builder. Storylet Studio runtime and the sandbox stay untouched. |
| D29 | **Project layout**: each project is a modular pack directory `story/packs/<id>/` with the GSE YAML files + `builder.yaml` + `packwiz/` (author-side mod list) + `kubejs/` (datapack-impossible generated outputs). Single-file packs keep loading as legacy; `story/packs/wayhouse.yaml` stays untouched. `loadStoryPack` gains optional `leads.yaml` support (wayhouse has top-level `leads:`, the modular loader did not read it); `builder import` expands any single-file pack into a modular project. |
| D30 | **Default project**: a brand-new small modular starter pack (new id, with `builder.yaml`) is committed as the builder's default project. Wayhouse stays a single-file legacy pack. |
| D31 | **Packwiz is author-side mod list only**: `pack.toml` + `index.toml` + `mods/*.pw.toml` maintained natively in TypeScript; no player distribution/install flow, no config/kubejs/resourcepack entries. Validate + diff against the dev instance's `mods/` directory. |
| D32 | **Recipes / KubeJS**: story recipes stay in pack `recipes:` YAML compiled via `build-recipes`. Builder recipe/system ops (remove/override/add recipes, tags, loot) compile to a **datapack by default**; KubeJS output only for operations a datapack cannot express (e.g. recipe stages, dynamic conditions), rendered into managed `kubejs/server_scripts/providence_*.js`. |
| D33 | **World config & map**: authored zones/shapes/staging hints/waypoints/dimension settings compiled to runtime config; world map = deterministic layout JSON (zones, shapes, waypoints, connections, act/zone availability) + generated SVG preview from the authored zone graph. No world-save/region parsing. |
| D34 | **NPC spawn logic**: authoring + validation + deterministic spawn simulation — cast home zones, movement modes, patrol waypoints, `map.npcSpawning` rules/active acts, staging-hint anchor resolution per act. No Java spawner changes. |
| D35 | **Balancing is a full pass**: economy/pricing (price vs cost, money loops, starting balance, sell ratios, stock limits, reward budgets), progression pacing (beat/objective counts and costs), trainer/combat scaling, loot/drop rates, spawn densities. Inputs: authored project data, parsed recipe/drop data from dev-instance mod jars, and operator export dumps (AMI item dump, KubeJS/recipe exports). Unknown mod items are flagged for explicit price/recipe anchors, never guessed. Output = findings + proposed numeric diffs with stable IDs. |
| D36 | **Explicit apply**: full balance findings + proposed diffs apply only through an explicit apply step (hash-checked change set). All mutations use two-step propose → apply with a validated diff and base-file hash check; scope is the project directory (plus read-only dev-instance reads). Stale hashes fail cleanly. |
| D37 | **Branch scope**: all listed capabilities on this branch in ordered phases with logical commits — scaffolding → project/config/validate → story+pack editing → datapack/KubeJS recipe ops → packwiz → world config/map + spawn → balance → MCP server → Prism/dev-env tools. |

## Success gates (testable)

1. **Package & parity gate** — `story/builder` builds with its own `providence-builder` bin;
   `typecheck`, `test`, `build` pass; every registered tool has both an MCP entry and the
   identical CLI command (parity asserted by test; `--json` output matches). gse stays green.
2. **Modular loader + import gate** — `loadStoryPack` reads an optional `leads.yaml` in modular
   dirs and yields the same validated pack contents as the equivalent single file; `wayhouse.yaml`
   unchanged and its validation/audit output unchanged; `builder import wayhouse.yaml <dir>`
   produces a modular project that loads/validates identically (including leads), and `project init`
   creates the committed starter pack project.
3. **Story/pack edit gate** — edit tools cover manifest, bounds, cast, zones, leads, plot nodes,
   objectives, outcomes, shops, recipes, map; every proposal runs GSE schema + validator and
   returns a diff + `changeSetId` + base hashes; apply writes atomically; a tampered file makes
   apply fail with no write; no-op proposals report no diff.
4. **Datapack-first recipe gate** — recipe/system ops a datapack can express emit datapack JSON
   only (no `kubejs/` output); an op a datapack cannot express emits a managed
   `kubejs/server_scripts/providence_*.js`; story `recipes:` still compile via `build-recipes`
   for datapack and kubejs targets.
5. **Packwiz gate** — project init scaffolds `packwiz/` with valid `pack.toml` + `index.toml`;
   add/remove/list/validate round-trip TOML; `add --from-file` hashes a fixture jar;
   `diff-instance` compares the mod list with a fixture instance mods dir and reports
   missing/extra; no config/kubejs/resourcepack entries are generated.
6. **Map & spawn gate** — `map compile` output matches gse `compileMapConfig`; `map layout`
   and `map svg` are byte-deterministic for the same inputs; spawn validation catches missing
   home zones, unknown zones/acts and overlarge caps; spawn simulation is deterministic per act
   and resolves staging hints/zone rules the way the engine/Java config documents them.
7. **Balance gate** — report covers pricing/cost, money loops, starting balance, sell ratios,
   stock, reward budgets, pacing, trainer scaling, loot/drop rates and spawn densities; findings
   and proposed diffs carry stable IDs; unknown mod items are flagged; mod-jar and export-dump
   fixtures are consumed; nothing is written until explicit apply, and applied diffs pass
   validation and hash checks.
8. **MCP gate** — stdio server lists all tools and resources (project pack docs, schema,
   validation/balance reports); mutating tools only propose; `apply_change_set` commits with
   hash check; MCP results match CLI JSON; tool/resource schemas are valid.
9. **Dev-env gate** — `mc.status` reports allowlisted instance state and tails `latest.log` from
   fixtures; `mc.launch` refuses non-allowlisted instances and is never called by other tools;
   `mc.world` reads worlds/`level.dat`/waypoints read-only from fixtures; dev-only auto-op writes
   the local Prism account into the dev world's `ops.json` and nowhere else; no production/deploy
   code paths exist.
10. **Repo-integrity gate** — root Java compile (`./gradlew compileJava`), story Java compile
    (`./gradlew -p story compileJava`), gse `typecheck`/`test`/`build` and builder
    `typecheck`/`test`/`build` all pass; `git diff --check` clean.

## Baseline (audit recap)

- `story/gse` is a standalone TypeScript package (`@providence/story`, private, Node ≥22.5,
  pnpm) with CLI commands `demo`, `serve`, `pack validate|build-recipes|audit`, `audit world`,
  `usage`; reusable modules live under `src/schema`, `src/validator`, `src/audit`, `src/tools`.
  Its `package.json` has `bin` only and no library `exports` map.
- `story/gse/src/schema/story-pack.ts`: `loadStoryPack` supports single-file packs and modular
  directories (manifest, bounds, zones, cast, plot + optional map/shops/recipes). Top-level
  `leads` exists in `StoryPackSchema` (default `[]`) and in `wayhouse.yaml` (line 105), but the
  modular loader has no `leads` file support.
- `story/packs/wayhouse.yaml` is the default single-file additive pack; `story/packs/legacy/`
  holds Switchyard and campaigns. No modular pack directory exists in the repo.
- `src/tools/map-tools.ts` compiles map/shop configs (`compileMapConfig`, `compileShopsConfig`);
  `src/tools/recipe-compile.ts` + `kubejs-parse.ts` compile/parse recipes; `src/audit/audit.ts`
  audits money loops, prices, dead facts and prompt budgets.
- Java side: the mod (`story/src/main/java/dev/providence/story`) talks WebSocket to the GSE
  sidecar; `Config.java` reads `config/providence-gse.properties`; `bridge/MapSettingsManager.java`
  reads `serverconfig/providence-map.json` / `config/providence-map.json` and applies
  `core:map_apply_settings`; `npc/NpcManager.java` spawns each NPC at a zone anchor resolved via
  staging hints; `compat/kubejs` only bridges KubeJS player stages. Nothing loads story data
  from `.minecraft` itself.
- Storylet Studio runtime `1.1.4` is a dependency used only by the sandbox experiment
  (`src/campaigns/living.ts`, bundle schema `storylets/bundle@0`), not by the story engine.
- No packwiz, MCP server, builder package, Dockerfile or compose file exists in the repo.
  Local tooling: PrismLauncher CLI at `/opt/homebrew/bin/prismlauncher`; instances include
  `gse-test` (NeoForge 1.21.1, Providence + Cobblemon/CobbleDollars/Xaero mods). `docs/ROADMAP.md`
  lists "full pack CLI (`init`, `validate`, `graph`, `simulate`)", map datapack tooling and a
  Docker sidecar as "worth having, not planned for this release".

## Phases

Estimates are focused days; total ≈ 6–9.5 focused days.

### Phase 0 — Plan + decision record (0.25 d)
- Commit this plan and record the grilling decisions in
  [OPINIONS-AND-DIRECTIONS.md](../../docs/OPINIONS-AND-DIRECTIONS.md).
- Files: `story/docs/BUILDER-PLAN.md`, `docs/OPINIONS-AND-DIRECTIONS.md`.
- Acceptance: plan committed on branch; no code yet.

### Phase 1 — Package scaffolding, config, project model, import (0.5–1 d)
- New `story/builder` pnpm package (`@providence/builder`, bin `providence-builder`, own
  `package.json`/tsconfig/vitest) depending on gse via package exports; add `exports` to
  `story/gse/package.json` without changing gse's existing build/test workflows.
- Shared tool registry (`ToolSpec` with name/group/input schema/handler, CLI + MCP adapters),
  `builder.yaml` schema (project paths, dev instance name/dir, mods dir, dump inputs),
  project store.
- gse `loadStoryPack`: optional `leads.yaml` support + tests; keep single-file validation output
  unchanged.
- `project init <id>` (starter template), committed default starter pack
  `story/packs/<starter>/`, `project import <file.yaml> <dir>` splitting wayhouse into modular
  files incl. leads; `validate` command/tool.
- Acceptance: gates 1–2.
- Files: `story/builder/**`, `story/gse/package.json`, `story/gse/src/schema/story-pack.ts`,
  gse tests, `story/packs/<starter>/**`.

### Phase 2 — Story & pack editing tools with change sets (1–1.5 d)
- Change-set engine: validated diff + `changeSetId` + base file sha256 hashes → atomic apply,
  stale-hash failure, project-scope guard, registry of pending change sets.
- Edit ops for manifest, bounds, cast, zones, leads, plot nodes, objectives, outcomes, shops,
  recipes, map; each proposal validates with GSE schema + validator; human-readable + JSON diff.
- Acceptance: gate 3 (with tests for stale/tampered/no-op/atomicity and roundtrip import→edit).
- Files: `story/builder/src/{changeset,validate,edits}/**`, tests.

### Phase 3 — Datapack-first recipe/system ops (0.75–1 d)
- Structured recipe/system ops (add/override/remove recipe, tags, loot tweaks) compiled to
  datapack JSON by default; capability classifier detects datapack-impossible ops (recipe
  stages, dynamic conditions) and emits managed `kubejs/server_scripts/providence_*.js`.
- Keep story `recipes:` YAML → `build-recipes` flow intact; audit/compile tests.
- Acceptance: gate 4.
- Files: `story/builder/src/recipes/**`, tests.

### Phase 4 — Packwiz author-side mod list (0.5–0.75 d)
- Native TOML reader/writer; `pack.toml`, `index.toml`, `mods/*.pw.toml`; mod add (local jar
  hash or explicit metadata/Modrinth id), remove, list, validate; `diff-instance` against dev
  instance `mods/`; project init scaffolding.
- Acceptance: gate 5.
- Files: `story/builder/src/packwiz/**`, fixtures, tests.

### Phase 5 — World config/map + NPC spawn logic (1–1.5 d)
- `map compile` (reuse gse `compileMapConfig`), deterministic `map layout` JSON and `map svg`
  preview from authored zones/waypoints/connections/act availability.
- Spawn authoring ops for homeZone/movementMode/patrolWaypoints and `map.npcSpawning` rules;
  validation (coverage, unknown zones/acts, caps, patrol paths); deterministic spawn simulation
  per act with staging-hint anchor resolution.
- Acceptance: gate 6.
- Files: `story/builder/src/map/**`, `story/builder/src/spawn/**`, tests.

### Phase 6 — Full balance pass (1–1.5 d)
- Balance engine: pricing/cost (recipes, prices anchors, KubeJS parse), money loops, starting
  balance/sell ratios/stock/reward budgets, progression pacing, trainer scaling, loot/drop
  rates, spawn densities; input adapters for dev-instance mod jars (recipe/loot JSONs) and
  operator dumps (AMI item dump, KubeJS/recipe exports); stable finding/proposal IDs; proposed
  numeric diffs applied only through a change set.
- Acceptance: gate 7.
- Files: `story/builder/src/balance/**`, fixtures, tests.

### Phase 7 — MCP server (0.5–1 d)
- Stdio MCP server exposing the shared registry as tools plus resources (pack docs, schema,
  validation/balance reports, pending change sets); `providence-builder mcp`; MCP/CLI parity
  tests over stdio/in-memory transport.
- Acceptance: gate 8.
- Files: `story/builder/src/mcp/**`, tests.

### Phase 8 — PrismLauncher / dev-env tools (0.5 d)
- `mc.status` (allowlisted instance state + latest.log tail), `mc.launch` (explicit only,
  allowlist enforced), `mc.world` read-only (worlds list, level.dat, waypoints); dev-only
  auto-op of local Prism signed-in account in dev `ops.json`; config defaults for `gse-test`.
- Acceptance: gate 9.
- Files: `story/builder/src/mc/**`, tests, fixtures.

### Phase 9 — Docs, full verification, commits, push (0.25–0.5 d)
- `story/builder/README.md` (CLI/MCP usage, workflows), update `story/README.md` and root
  `README.md` pointers, opinions record kept current; run all gates; logical commits; push.
- Acceptance: gate 10.

## Deferred (explicit)

- Production deploy / Docker / container / mount / Compose management — explicitly out of scope
  (D26); the builder never manages production or runtime deployment.
- Storylet Studio integration in the builder — dropped (D28); sandbox keeps its existing use.
- Converting `wayhouse.yaml` into a modular project — stays legacy single-file; `builder import`
  is available on demand.
- World-save/region parsing for world mapping — excluded (D33); only read-only dev-world data
  reads via `mc.world` (D27).
- Java-side NPC spawner changes — excluded (D34).
- Auto-applied balance tuning — diffs apply only explicitly (D35–D36).
- Player-facing packwiz export/install and config/kubejs tracking in packwiz — excluded (D31).
- Custom web workbench UI — not built; agent interface is primary (D25).
- Auto-launching Minecraft during validate/build — forbidden (D26–D27).

## Risks / notes

- **Package linking**: gse is a standalone pnpm project. Builder depends on it via package
  `exports` (built dist) or workspace; the existing `pnpm --dir story/gse run typecheck|test|build`
  workflow must stay green and avoid duplicate schema copies.
- **gse loader change**: `leads.yaml` support is additive; single-file wayhouse validation and
  audit output must remain byte-compatible in tests.
- **MCP dependency**: prefer the official `@modelcontextprotocol/sdk`; if install/availability is
  a problem, implement the minimal JSON-RPC stdio protocol in-tree behind the same registry.
- **Mod jar parsing**: read recipe/loot JSONs from jars with a small zip reader (or fixture
  extracts); keep parsing offline and deterministic for tests.
- **Prism paths**: instance directories differ per OS; default macOS path is
  `~/Library/Application Support/PrismLauncher/instances/<name>/minecraft`; allowlist enforced;
  tests use fixture dirs, never the real instance.
- **Auto-op safety**: writes only to the configured dev world's `ops.json`, only via the explicit
  dev tool, never to story data or production.

## Next action

Start Phase 1: scaffold `story/builder`, wire the shared tool registry and add gse's `leads.yaml`
modular loader support.
