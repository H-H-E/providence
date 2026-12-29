# Contributing to Providence

Providence creates situations that give players a reason to talk. A good change lets two people see different sides of the same problem, make a choice and witness a consequence in the same world.

## First checkout

Run `bash scripts/verify.sh` to build and check all three stacks in one go. Use a JDK 21 installation. The wrapper pins Gradle and verifies its distribution. Use a fresh development world. A first run downloads Minecraft, NeoForge and development assets.

```sh
git clone https://github.com/H-H-E/providence.git
cd providence
java -version
./gradlew build
./gradlew runGameTestServer
bash scripts/create-test.sh
bash scripts/cobble-test.sh
```

The three runs use isolated worlds at `run-tests/base/`, `run-tests/create/` and `run-tests/combined/`. The Bash helpers fetch the exact Modrinth dependencies and verify SHA-512 before starting. The combined run requires Create 6.0.10, Cobblemon 1.8.4 and Kotlin for Forge 5.14.0. On Windows use `gradlew.bat` and Git Bash for the helper. For a client, use `./gradlew runClient`.

The simulation and GameTest require no paid credentials. Do not connect a development server to production saves. The game test uses simulated players with in-memory network channels. A real client is still needed for visual review.

## Bring your own director

Start with the [six-session demo](docs/LOCAL-DEMO.md). Run `./gradlew demo --args="--agent python3 scripts/example_agent.py"` and then replay `build/demo/plans.json`. Use `-PdemoTape=build/demo/plans.json` with the combined test script to verify the same actions on NeoForge. Keep generated journals and private clues from actual users out of Git.

## Choose the right test

| Change | Run | Inspect |
| --- | --- | --- |
| Roles, voting, deadlines or economy | `./gradlew simulate` | Per-player participation, stalls, transfers, outcome mix and repeat scenarios |
| Prompt, HTTP or validation | `./gradlew simulate` | Outbound data, invalid replies, timeout behaviour and quota failures |
| Commands, world state, events, inventory | All three server configurations above | Test count, successful server exit, inventory counts and NBT round trip |
| Create integration | `bash scripts/create-test.sh` | The log must show Create loaded and the KINETIC charter exercised |
| Investigations or Cobblemon | `bash scripts/cobble-test.sh` | Both investigators meet, use the correct registered items and finish at a lit campfire |
| Packaging | `./gradlew build` then `jar tf build/libs/providence-1.1.0.jar` | Metadata present, no tests, saves, keys or third-party jars |
| Wording or chat UI | Two clients on a disposable world | Compare journal text, buttons, focus, wrapping and privacy |

For the optional real-model check, provide `AI_GATEWAY_API_KEY` through a trusted process environment, then run `./gradlew simulate --args=--live`. This sends one synthetic request and can incur a charge. Keep live tests outside public CI. Report whether the run used a fixture or a real response.

## A first contribution  ·  add a charter

1. Write the dilemma in one sentence. For example, a damaged aqueduct can supply the dye works or the orchard. Give both options a defensible motive. State what players can actually do in Minecraft.
2. Add an entry to `Campaign.Story`. Choose an obtainable item ID and a small stack size. Use stable enum names. Existing saves store them. Gate modded items in `Campaign.cast` and test the game with that mod absent.
3. Add a preference and four distinct clues to `Director.local`. Alternate Guild and Commons interests. Keep instructions and rewards in server code. The Gateway menu is built from the story catalog.
4. Confirm that each delegate can finish a personal task or arrange a voluntary handoff. Try two players, a split ballot, a disconnect, a timeout, and four players who all prefer the same job.
5. Add or adjust tests in `Simulation` and `CouncilGameTest`. Check why a count changed before updating an expectation. Record the new scenario and commands in the README.

## Change a saved field safely

Keep a small synthetic pre-change ledger for regression tests. Read it with the proposed loader, migrate once, save and read again. Assert participant identities, private tasks, progress, ballots, deadline, claims and the paid-call counter. Preserve unknown versions for investigation. Avoid silently replacing a failed load with an empty campaign. Document rollback and how to restore a backup while the server is stopped.

## Review checklist

- Use a focused branch. Describe what the player will notice and why the rule or interface changed.
- Include reproduction steps, toolchain versions, tests run and actual results. Mention skipped coverage explicitly.
- Check simultaneous claims, repeated commands, a full inventory and recipients who leave mid-charter for transfer changes.
- Verify that private clues and vote choices never reach other players through public messages, logs or hover text.
- Include the source and license for any imported code or asset. Keep Create itself out of version control.
- Run `git diff --check` and review `git diff --cached` before submitting. Remove local config, logs, tokens, world data and personal identifiers.

## Reporting a problem

Give Minecraft, NeoForge, Create and Providence versions, the command sequence, whether Gateway or local mode was active, the expected result and the observed result. Include only a small redacted log excerpt. For a privacy or inventory exploit, contact the maintainer privately before publishing details. Never post an API key or an entire live save.
