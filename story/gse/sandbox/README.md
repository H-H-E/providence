# Four players, no plotted ending

[Create · The Third Receipt](create.md) · [Cobblemon · The Silent Ferry](cobblemon.md) · [Ars Nouveau · Button](ars.md)

These are three-session runs with the same seed and players. Each YAML has only initial quantities and legal actions. No scene text, named NPCs, session gates or endings. Each JSON journal records the director's choices and improvised fiction after seeing the available hand. The markdown reports show every hand, choice and resulting balance. The titles were added afterwards.

## Run your own

Inside story/gse, use Node 24 and pnpm. Start a new private journal outside the repository.

```sh
pnpm install --frozen-lockfile
pnpm build
journal=$(mktemp)
echo '[]' > "$journal"
node dist/living.js sandbox/create.yaml "$journal" 271 --next
```

Choose a move from the offered options and append one object to the JSON array, for example `{"move":"feed_shift","note":"Bo shares the last meal with the crank crew."}`. Repeat the last command. Each fourth choice ends a session. Omit --next to stop at a break. To replay a recorded run use `node dist/living.js sandbox/ars.yaml sandbox/ars.json 271`. Keep the seed, rule order and rules fixed for that journal. Use a fresh journal to change packs or seeds.

## How it works

[The adapter](../src/campaigns/living.ts) builds a bundle for [Storylet Studio](https://github.com/storylet-studio/storylets)'s published JS runtime 1.1.4. Four player flows share story properties. A fifth flow deals one environmental event per session. The runtime deals up to two moves per player, checks a resource threshold, and applies outcome writes. A move can consume one resource and produce several. Every actor needs a free option. Unplayed eligible cards may stay in hand. Each break serializes the engine save and loads it into a new Engine. The journal is the durable record. Reopening the CLI reconstructs the run from the seed and accepted moves.

The test suite swaps Bo's opening move while holding everything else fixed and checks that Kit loses the original option. It also replays every prefix against the recorded path. Prose has no mechanical authority. For instance the ferry bell exists in the director's account. Only berries, sightings, eggs and wild population are tracked. These are abstract simulations, separate from the authored expedition examples, KubeJS event log and live Minecraft council. No model or server is required.
