# Providence GSE agent guide

Applies to this entire repository on branch `john/gse`.

## Architecture

- **`gse/`** — Standalone TypeScript (Node >= 22.5) Generative Story Engine sidecar (`node:sqlite` + FTS5 + optional Float32 vector RRF, Zod schemas, BoundsGuard, per-NPC lock + concurrent Responder pool, `MockDirector`, WebSocket `v1` server, CLI).
- **`packs/`** — Modular YAML/JSON Story Packs (`manifest`, `bounds`, `zones`, `cast`, `plot`). Flagship pack: `packs/amber-vale-league/`.
- **`skills/story-author/SKILL.md`** — Authoring skill spec for creating validated Story Packs.
- **`src/main/java/dev/providence/`** — Thin NeoForge 21.1.269 (Minecraft 1.21.1, Java 21) Client + Server mod:
  - `Providence.java`, `Config.java`, `WorldStateData.java`, `Commands.java`
  - `bridge/` — `GseClient.java` (async WebSocket), `ZoneManager.java` (sphere/box zones), `MapSettingsManager.java`, `CapabilityHandler.java`, `CapabilityDispatcher.java`
  - `econ/` — `EconomyProvider.java`, `BuiltinEconomy.java`, `EconomyService.java`
  - `shop/` — `ShopManager.java` (NPC + keybind server shop)
  - `npc/` — `StoryNpcEntity.java` (custom `PathfinderMob`, zero Cobblemon deps, optional shopkeeper), `NpcManager.java`
  - `network/Payloads.java` — Optional NeoForge `CustomPacketPayload` codecs
  - `client/` — Strictly `Dist.CLIENT` renderer, `DialogueScreen`, `JournalScreen`, `ShopScreen`, `ObjectiveHudOverlay`, `client/compat/xaero/XaeroWaypointBridge` (reflection-only, `providence:objectives` namespace), `ProvidenceClient` (`J` journal + `B` shop + `O` objective HUD keybinds)
  - `compat/cobblemon/` — Optional Cobblemon 1.8.4 bridge (`CobblemonHook.java` reflection-only; `CobblemonBridge.java` holds all `com.cobblemon.*` and `kotlin.*` imports + live `SpawningInfluence` rules)
  - `compat/cobbledollars/` — Optional CobbleDollars 2.0.0+Beta-6.1 bridge (`CobbleDollarsHook.java` + reflective `CobbleDollarsEconomy.java`, zero compile-time jar)
  - `GseGameTest.java` — Development-only headless GameTest, excluded from the release jar.

## Invariants

1. **Zero hard dependency on Cobblemon, CobbleDollars, Xaero's Minimap/World Map, or other non-library mods.** Keep `cobblemon`, `cobbledollars`, `xaerominimap`, and `xaeroworldmap` as `type="optional"` in `neoforge.mods.toml`. All `com.cobblemon.*` and `kotlin.*` imports live strictly in `dev.providence.compat.cobblemon.CobblemonBridge`; CobbleDollars and Xaero use reflection only (`CobbleDollarsEconomy`, `XaeroWaypointBridge`). Xaero writes are scoped strictly to the `providence:objectives` custom waypoint namespace.
2. **Strict client/server separation.** Keep all `Screen`, `EntityRenderer`, `KeyMapping`, and `Minecraft` references strictly under `dev.providence.client.*`.
3. **Never block the Minecraft server tick.** WebSocket I/O runs asynchronously; inbound commands queue in `ConcurrentLinkedQueue` and drain on `ServerTickEvent.Post`.
4. **Deterministic-first offloading.** Zone resolution, NPC movement modes, predicate evaluation, level scaling, overhear radius checks, locks, and budget enforcement run deterministically in code.
5. **Four-part Bounds Contract.** Every Macro Director and NPC Responder proposal passes through `BoundsGuard` before mutating state or emitting world commands. Canon facts (`canon.*`) and protected NPCs cannot be mutated/despawned.
6. **Per-NPC linear memory.** `NpcLockManager` enforces one active conversation per NPC while `ResponderPool` serves distinct NPCs concurrently.
7. **Always inspect bytecode before editing `CobblemonBridge`.** Verify exact signatures with `$JAVA_HOME/bin/javap` against `run-tests/cobblemon/mods/cobblemon-1.8.4.jar`.

## Verification

- GSE: `pnpm --dir gse run typecheck && pnpm --dir gse test && pnpm --dir gse run build && node gse/dist/cli.js pack validate packs/amber-vale-league && node gse/dist/cli.js pack simulate packs/amber-vale-league`
- NeoForge (set `JAVA_HOME` to JDK 21):
  - `./gradlew build`
  - `./gradlew runGameTestServer` (must pass `GSE GameTest passed (cobblemon=false, economy=builtin)`)
  - `bash scripts/cobble-test.sh` (must pass `GSE GameTest passed (cobblemon=true, economy=cobbledollars)`)
- Release jar hygiene: verify `META-INF/neoforge.mods.toml` and NPC textures are included, and `GseGameTest` / `council.nbt` are excluded.
- Run `git status --short --branch` and `git diff --check`.
