# Verification report

## Providence 1.1.0

See [the local demo](LOCAL-DEMO.md) and [the live season](SEASON.md). The suite now runs 10,441 checks, including local model routing, absent authentication headers and invalid configuration. A separate loopback fixture completed six simulated councils without receiving a Gateway key. The command example and replay use the same production rules. The local adapters were verified with deterministic programs. No locally hosted neural model was benchmarked.

## Providence 1.0.0 baseline

Tested December 28, 2026 on Linux with Temurin 21, Gradle 8.14.3, Minecraft Java 1.21.1 and NeoForge 21.1.269. Runtime sources are in [9ac2e1c](https://github.com/H-H-E/providence/commit/9ac2e1c690f9b84b37d8d198b75679c8aeba1958). The binary and SHA-256 are in [dist](../dist).

## What ran

The headless GameTest starts a real NeoForge server and attaches four simulated ServerPlayer connections through embedded Netty channels. It uses the registered Brigadier commands, Minecraft item stacks, registries, a villager, a lit campfire and a round trip through the ledger's NBT codec. It injects selected activities directly and posts a synthetic Create crafting event. This is a deterministic integration test. No physical client navigated the world.

| Server profile | Ingredients at reunion | Verified result |
| --- | --- | --- |
| Providence alone | Honey bottle and water bucket | Refuge · passed |
| Create 6.0.10 | Honey bottle and fluid pipe | Refuge · passed |
| Create 6.0.10, Cobblemon 1.8.4, Kotlin for Forge 5.14.0 | Medicinal leek and fluid pipe | Refuge · passed |

All three runs passed, including the reconnect check. See [selected server output](server-results.txt).

The test starts with individual samples, verifies that a one-sided invitation has no effect, then links the two investigations. The engineer delivers cargo to the trader. Four ballots close the council 3–1 for the Commons. The investigators try to finish without a campfire, then light one and try again. The test also checks a repeated sale, duplicate claim and same-identity reconnect. Only the Create profiles force the Kinetic charter in the test fixture. Live rotation and recency rules remain active in the season runner.

## Season simulation

Eight scripted players model an engineer, merchant, builder, two scouts, farmer, guard and miner. Each has a faction preference and a different probability of contributing. The seeded runner uses the production campaign engine, accelerated deadlines and a save round trip in every charter.

| Feature set | Charters | Unique parties | Assignments per player | Handoffs | Sales | Guild | Commons | Truce | Lapsed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Create | 160 | 64 | 80 | 69 | 157 | 44 | 65 | 48 | 3 |
| Base | 160 | 64 | 80 | 147 | 157 | 44 | 65 | 48 | 3 |

Each run had 70 possible four-player groups. The same seed and policy produce the same vote totals. The transfer count differs because the engineer uses deliveries in the base run. These are regression checks, not estimates of how real players will behave. The headless scenarios cover the Commons ending. The rule tests exercise all three endings under four combinations of Create and Cobblemon feature flags.

The simulation passed **10,436 checks**, including repeated transitions. It caught a problem with static cast selection and another with two dilemmas never appearing. The revised planner shuffles ties and the local director prefers fresh stories. See [simulation transcript](simulation.txt).

## AI boundary

A loopback HTTP server exercises the production request and response code. It checks the model ID, authorization header and absence of the eight test names and UUIDs, then returns a well-formed plan, an unauthorized action and HTTP 429. Additional tests reject unknown assignments, unopposed patrons and invalid text. No live Gateway key was available. Model quality, live response compatibility, provider latency and cost remain unverified.

## Limits

Minecraft's background public-key fetch failed in the test environment. The embedded players do not authenticate with Mojang. Cobblemon logged missing backup data on the first login of newly generated test identities. They had no pre-existing save. The reconnect check covers Minecraft inventory and Providence claims. It does not establish that an existing Cobblemon party or Pokédex migrates safely. Back up populated worlds and test a copy before rollout.

This run does not cover a rendered client, a full capture or battle, a running Create factory, sustained load, a hard crash between inventory and world saves, or human playtesting. No third-party jars or player files are included.

## Reproduce

Run `bash scripts/verify.sh` with a JDK 21 installation. Inspect `build/verification/` locally. Each profile must report a completed GameTest, the council, the linked finale, the reconnect check and a successful Gradle exit. To verify the checked-in artifact on Linux use `(cd dist && sha256sum -c SHA256SUMS)`.
