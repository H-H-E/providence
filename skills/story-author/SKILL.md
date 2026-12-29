---
name: story-author
description: Interview an author and generate a validated Providence GSE Story Pack (manifest, bounds, zones, cast, plot DAG, optional map settings, optional economy/shops) for Minecraft/Cobblemon or any compatible game adapter.
---

# Story Pack Authoring Skill

Use this workflow whenever creating or revising a modular Story Pack under `packs/<pack-id>/`.

## 1. Story Pack Directory Layout

Every modular Story Pack contains five required YAML/JSON files plus two optional files:

1. `manifest.yaml` — `id`, `version`, `title`, `description`, `progressionMode` (`hybrid` | `shared` | `per_player`), `entryNodeId`, `recommendedCapabilities[]`.
2. `bounds.yaml` — Four-part Bounds Contract:
   - `canon`: immutable world facts (`canon.*`), `protectedEntities[]`, `forbiddenTopics[]`, `toneRules[]`.
   - `capabilities`: `allowlist[]` (`core:*`, `cobblemon:*`, `econ:*`, `shop:*`), `denylist[]`, `budgets` (`maxSpawnsPerBeat`, `maxItemGrantsPerBeat`, `maxPokemonLevel`, `maxLevelAboveParty`, `maxHealPerPlayerMinutes`, `maxCurrencyGrantPerBeat`, `maxCurrencyGrantPerCampaign`, `minShopPriceMultiplier`, `maxShopPriceMultiplier`, `allowNegativeBalance: false`, `allowBlockMutation: false`, `allowPlayerHarm: false`).
   - `statePolicy`: typed `declared` variables (`scope`, `type`, `default`, `min`/`max`/`values`, `immutable`) + `emergent` settings (`enabled`, `namespacePrefix: "emergent."`, `maxKeys`, `maxStringLength`).
   - `convergence`: `defaultNudgeDelaySec`, `maxEscalationTier`, and `escalationRules[]` for nudging drifting players back to `forced` beats.
3. `zones.yaml` — named semantic zones with optional `dimension`, optional fixed geometry `shape` (`{ kind: "sphere", x, y, z, radius }` or `{ kind: "box", minX, minY, minZ, maxX, maxY, maxZ }`), and `stagingHint` (`named_zone` | `biome` | `village` | `near_player`).
4. `cast.yaml` — NPCs with `id`, `name`, `role`, `persona`, `speechStyle`, `homeZoneId`, `movementMode` (`anchored` | `patrol` | `wandering`), `appearance` (`skinPreset`, `badgeColor`), `initialKnowledge[]`, `agenda`, `protected`, `overhearRadius`, optional `shopId` + `shopMode` (`direct` | `dialogue_and_shop`), and optional `trainerProfile` (dynamic `match_party` / `party_plus` / `fixed` roster).
5. `plot.yaml` — DAG of `PlotNode`s with `act`, `mode` (`multi_path` | `forced`), optional `preconditions`, `entryActions[]`, `objectives[]` (each supports optional `zoneId` and `actorId` for live Objective HUD distance/compass tracking and optional Xaero's Minimap/World Map waypoints), `outcomes[]`, `forcedRecoveryHints[]`, `allowRetryCycle`, and `isEnding`.
6. `map.yaml` *(optional)* — premade-world map rules:
   - `worldDefaults`: `{ dimension, enforceZoneBounds }`.
   - `npcSpawning`: `{ enabled, respawnMissing, spawnRadiusFromPlayer, maxActivePerZone, defaultOverhearRadius, zoneRules[] }` (per-zone `maxNpcs`, `allowedMovementModes`, `activeInActs`, `patrolWaypoints`).
   - `cobblemonSpawning`: `{ enabled, globalLevelCap?, zoneRules[] }` (per-zone `allowWildSpawns`, `levelMin`/`levelMax`, `shinyMultiplier`, `bucketWeights`, `allowSpecies`, `denySpecies`, `speciesWeightMultipliers`, `customPoolEntries` compiled into a 1.21.1 Cobblemon datapack).
7. `shops.yaml` *(optional)* — economy currency defaults (`name`, `symbol`, `startingBalance`) and `shops[]` (`server` or `npc` kind, `allowSell`, `defaultSellRatio`, `npcActorId`, `categories[]`, `items[]` with `buyPrice`, `sellPrice`, `maxStockPerPlayer`, and predicate-based `unlockCondition`).

## 2. Author Interview Checklist

Before generating files, confirm:
- **Premise & progression mode:** `hybrid`, `shared`, or `per_player`?
- **Canon, safety & economy bounds:** Immutable facts, protected NPCs, max level, reward budgets, currency grant caps, and price multiplier limits?
- **Zones & map rules:** Which landmarks need box/sphere bounds, wild-spawn safe zones, Cobblemon level/species overrides, or custom datapack spawn pools?
- **Cast & shops:** Which NPCs are shopkeepers (`direct` vs `dialogue_and_shop`), what belongs in the keybind `server_shop`, and which items unlock after plot milestones?
- **Anchor plot points:** Which beats are `forced` (with recovery hints / `allowRetryCycle`) vs `multi_path`?

## 3. Generate, Validate & Apply to a World

```sh
cd gse
node dist/cli.js pack validate ../packs/<pack-id>
node dist/cli.js pack graph ../packs/<pack-id>
node dist/cli.js pack simulate ../packs/<pack-id>
node dist/cli.js map validate ../packs/<pack-id>
node dist/cli.js map export-datapack ../packs/<pack-id> --out /path/to/datapack
node dist/cli.js map apply ../packs/<pack-id> --world /path/to/world --dry-run
node dist/cli.js map apply ../packs/<pack-id> --world /path/to/world
node dist/cli.js map inspect /path/to/world
```

Fix EVERY validation error before handing off:
- Zero unreachable endings or dead-end non-ending nodes
- Zero disallowed capabilities or immutable state mutations
- Every `forced` node has `forcedRecoveryHints` or `allowRetryCycle: true`
- Every cast `homeZoneId`, objective `zoneId`/`actorId`, map `zoneRules[].zoneId`, and `cast[].shopId` resolves cleanly
- Box zone bounds satisfy `min <= max`, Cobblemon `levelMin <= levelMax <= maxPokemonLevel`
- Check any `SHOP_ARBITRAGE_WARNING` where `sellPrice > buyPrice`
