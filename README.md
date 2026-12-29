# Providence GSE

**A game-agnostic Generative Story Engine (GSE)** running as a lightweight TypeScript (Node 22) sidecar server paired with a thin **NeoForge 1.21.1 (Java 21)** client/server adapter for Minecraft with custom Story NPCs, dialogue/journal UI, semantic zones, and **optional** native **Cobblemon 1.8.4** integration.

## Architecture

- **`gse/`** — Standalone TypeScript/Node 22 GSE sidecar:
  - **Four-part Bounds Contract** (`canon`, `capabilities`, `statePolicy`, `convergence`) enforced deterministically by `BoundsGuard` before any mutation or world command reaches the game.
  - **3-layer SQLite Memory + Lightweight Hybrid RAG** using Node 22's built-in `node:sqlite` + FTS5 BM25 + optional Float32 vector cosine similarity via Reciprocal Rank Fusion (zero external DB).
  - **Two-tier Agent Architecture**: Macro Director for pacing/escalation/forced-beat nudging + pooled concurrent Fast NPC Responders with strict per-NPC single-interaction locks and overhearing propagation.
  - **Provider-agnostic LLM config** (`mock | openai | anthropic | gemini`) with independent slots for `macro`, `micro`, and `embedding`, plus a deterministic offline `MockDirector`.
  - **Versioned `v1` WebSocket protocol** with MCP-style adapter capability discovery (`core:*` + optional `cobblemon:*`).
  - **Standalone Story Pack Validator, Plot Graph (ASCII/Mermaid), Map Toolset, & Simulator CLI** (`gse pack init|validate|graph|simulate`, `gse map validate|export-datapack|apply|inspect`).
- **`packs/amber-vale-league/`** — Flagship 3-Gym Cobblemon Story Pack (*The Rift of Amber Vale*): 8 semantic zones, 7 zone-assigned NPCs (including shopkeeper Clerk Tessa), `map.yaml` (safe zones, route/quarry Cobblemon spawn rules, datapack spawn pools), `shops.yaml` (progression-unlocked server & NPC shops), and 9 plot nodes through Gym 3.
- **`skills/story-author/SKILL.md`** — Authoring skill spec for interviewing authors and generating validated Story Packs (including `map.yaml` and `shops.yaml`).
- **`src/main/java/dev/providence/`** — Thin NeoForge 1.21.1 adapter (zero hard dependency on Cobblemon, CobbleDollars, Xaero's Minimap, or Xaero's World Map):
  - `npc/StoryNpcEntity.java` — Custom protected humanoid NPC with deterministic `anchored`, `patrol` (custom waypoints), and `wandering` zone AI, plus optional shopkeeper mode (`direct` or `dialogue_and_shop`).
  - `bridge/` — Async Java 21 WebSocket client, deterministic `ZoneManager` (sphere & box zones), `MapSettingsManager`, and `CapabilityDispatcher` (including live NPC/zone objective coordinate resolution & `core:waypoint_clear`).
  - `econ/` & `compat/cobbledollars/` — `EconomyProvider` supporting `auto | cobbledollars | builtin` (`CobbleDollarsEconomy` uses reflection only; `BuiltinEconomy` persists in `WorldStateData`).
  - `shop/` — Server-authoritative `ShopManager` supporting NPC shopkeepers, stock limits, discounts, Buy/Sell, and progression unlocks.
  - `client/` — Strictly `Dist.CLIENT` `StoryNpcRenderer` (4 bundled 64x64 skins), `DialogueScreen` (choices + free-text + shop button), `JournalScreen` (`J` keybind), `ShopScreen` (`B` keybind server shop + NPC shops with item icons/tooltips), `ObjectiveHudOverlay` (`O` keybind "What's Next" HUD with live distance & compass arrow), and reflection-only `client/compat/xaero/XaeroWaypointBridge` (writes exclusively to Xaero's `providence:objectives` custom waypoint namespace).
  - `compat/cobblemon/` — Optional native Cobblemon 1.8.4 bridge (`CobblemonHook` reflection guard + `CobblemonBridge` subscribing to `CobblemonEvents`, enforcing live `SpawningInfluence` rules, and running scaled trainer battles via `AIBattleActor` + `BattleRegistry`).
- **`docker-compose.yml` & `gse/Dockerfile`** — Low-memory (`256m`) non-root sidecar container.

## Quickstart

### 1. Run & verify the GSE sidecar locally
```sh
cd gse
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
node dist/cli.js pack validate ../packs/amber-vale-league
node dist/cli.js pack graph ../packs/amber-vale-league
node dist/cli.js pack simulate ../packs/amber-vale-league
node dist/cli.js map validate ../packs/amber-vale-league
node dist/cli.js map export-datapack ../packs/amber-vale-league --out /tmp/amber-vale-dp
node dist/cli.js map apply ../packs/amber-vale-league --world /path/to/world --dry-run
node dist/cli.js map inspect /path/to/world
node dist/cli.js serve --pack ../packs/amber-vale-league --port 8787 --db ./data/gse.sqlite
```

### 2. Run via Docker Compose
```sh
docker compose up --build
```
Configure LLM keys (optional — defaults to offline deterministic `mock`) via `GSE_MACRO_PROVIDER`, `GSE_MICRO_PROVIDER`, `GSE_MACRO_MODEL`, `GSE_MICRO_MODEL`, and `AI_GATEWAY_API_KEY` (or provider-specific keys).

NPC responders propose actions immediately when appropriate. The macro model reviews each intent, then the deterministic bounds guard checks approved actions; rejections are fed back to the responder before dialogue is shown. If director review fails, actions are rejected. With the mock director, review defers to the bounds guard. Dialogue polishing is off by default for faster responses; set `GSE_MICRO_REFINE=true` to enable it for turns without actions.

### 3. Build & test the NeoForge 1.21.1 mod
Requires Java 21 on `JAVA_HOME`:
```sh
./gradlew build
./gradlew runGameTestServer          # Base NeoForge (no Cobblemon)
bash scripts/cobble-test.sh          # With verified Cobblemon 1.8.4 + Kotlin for Forge 5.14.0
```
Or run everything with `bash scripts/verify.sh`.

## In-Game Commands & Keybinds
- **`J`** / `/pv journal` — Sync and view the Story Journal.
- **`O`** — Toggle the top-right "What's Next" Objective HUD (automatically shifts below Xaero's Minimap when installed).
- **`B`** / `/pv shop [shopId]` — Open the server shop (or specified shop) GUI.
- `/pv waypoint` | `/pv waypoint clear` — Show active objective/custom waypoint coordinates and distance, or clear a custom waypoint.
- `/pv balance` | `/pv pay <player> <amount>` — Check balance or pay another player (Built-in or CobbleDollars).
- `/pv status` (alias `/gse`) — Show sidecar connection, active story, economy provider, capabilities, zones, and NPCs.
- `/pv talk <actorId> <message>` / `/pv choose <actorId> <choiceId>` — Chat fallback for NPC interaction.
- `/pv admin econ give|take|set <player> <amount>` — Manage player balances.
- `/pv admin map status|reload|export` — Inspect, reload, or export `providence-map.json`.
- `/pv admin zone define <id> <radius>` | `box <id> <x1> <y1> <z1> <x2> <y2> <z2>` | `list` | `remove <id>` — Manage sphere/box zone overrides.
- `/pv admin reconnect` — Trigger immediate sidecar reconnect.

Config file: `config/providence-gse.properties` (`enabled`, `gseUrl`, `authToken`, `defaultOverhearRadius`, `reconnectSeconds`, `economyProvider`, `currencyName`, `currencySymbol`, `startingBalance`, `serverShopId`).
