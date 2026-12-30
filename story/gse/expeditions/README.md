# Story expeditions

This opt-in Node 24 runner lives alongside the original Story council. It reads a case from YAML and produces an operator transcript and the next legal actions. It never writes to the council, changes inventories or broadcasts clues. The original game remains the default. No new mods are bundled.

## Reproduce the three cases

From story/gse with pnpm and Node 24 installed, run

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
for pack in create cobblemon ars; do
  node dist/expedition.js expeditions/$pack.yaml --demo
done
```

Inez, Bo, Kit and Sam have different motives in each file. The director authored the scenes and chose these routes directly. Each run uses a minimal synthetic registry and a sequence of simulated events. Each result below is captured CLI output. No inference service runs during replay.

| Case | How players depend on one another | Other route tested |
| --- | --- | --- |
| [The Thirteenth Shift](create.result.json) | Inez and Bo can investigate independently. Kit needs both pieces of evidence to reconstruct the fraud. Sam calls a strike. | Open a bypass and leave the payroll fraud unresolved. |
| [A River Without Shadows](cobblemon.result.json) | Bo finds a nursery. Inez protects its location. The ranger helps Kit confirm a second species. Sam gives up a season of food. | Publish the map and Sam negotiates a quota before Kit restocks the hatchery. |
| [The Orchard of Borrowed Days](ars.result.json) | Bo's harvest costs his mother her memory. Kit traces a debt to Inez. Her confession lets Sam renegotiate the oath. Bo volunteers to pay. | Sam destroys the oath and ends the harvest. |

## Try a server event feed

Use a disposable server and one case at a time. Install KubeJS for NeoForge 1.21.1. Use Create for the industrial case, Cobblemon with Cobblemon KubeJS for the river, or Ars Nouveau with ArsJS for the orchard. Verify event names, recipe availability, ritual IDs and progression on the actual pack. The generated hooks have been tested against simulated handlers only.

1. Run AMI's `/ami dump items`. Use the JSON containing `items[].id` as registry.json. Set `enabled` in the YAML to the role, event and target combinations the operator permits and the pack supports. This includes species and rituals which are outside the item registry. The preview lists missing signals. Registry presence alone cannot guarantee a recipe is accessible.
2. Create a private roster.json mapping each role key to a distinct player UUID. Keep that file and the generated script off Git. Initialize kubejs/config/providence-log.json with `{"events":[]}` on the test server. Archive prior logs separately. Use a fresh log after changing the case or roster.
3. Run the following from story/gse, setting SERVER to the server directory. Review the generated script before installing it under kubejs/server_scripts and restarting. The log stores role aliases and allowed actions only.

```sh
casefile=expeditions/create.yaml
node dist/expedition.js "$casefile" registry.json --preview
node dist/expedition.js "$casefile" registry.json roster.json --bridge > /tmp/providence.js
node dist/expedition.js "$casefile" registry.json "$SERVER/kubejs/config/providence-log.json" --watch
```

Crafting records a player craft. Offer means sneak and right-click with the item to signal a choice. Ordinary Minecraft item use can still happen. Scan records the species. The ritual handler pairs start and completion by location and ritual within the same server session. Restarting mid-ritual loses attribution. Inspect the operator transcript and share scenes with the appropriate players. Watch exits at an ending. Omit --watch for a single replay. Remove the generated script and restart to disable the feed.

## Design a case

Each card has one selected proof and an ID that becomes a fact upon acceptance. The first supported proof wins. For example, removing the Create shaft from the registry makes Kit inspect an iron sample instead. The engine requires all needs, no excluded facts and enough witness trust. A change adjusts trust once. An ending closes the case. Premature actions earn no credit. Repeat the action when it becomes available. Keep mutually exclusive choices symmetric.

Validation walks every reachable set of facts up to 16 cards. It rejects ambiguous simultaneous proofs, unreachable scenes, dead ends and endings that skip a role. It assumes the roster can return. A missing player can still stall these examples. Progress is reconstructed from the private log. This prototype has no automatic HUD delivery, public-server isolation or offline replacement player.

Optionally configure the existing GSE macro provider and run `node dist/expedition.js "$casefile" registry.json --direct > draft.json`. This sends the filtered blueprint to the configured provider and may incur a charge. Use fictional roles only. Review the draft before using it as the case file. Only title, scene prose and validated dependencies can change. Proofs, trust effects and outcomes stay under pack control. The demo always uses the authored path.

The design adapts ideas from [Archipelago](https://github.com/ArchipelagoMW/Archipelago), [Storylet Studio](https://github.com/storylet-studio/storylets) and [Ensemble](https://github.com/ensemble-engine/ensemble). Integrations use [AMI](https://github.com/ashleywr/AutomatedMaterialsIndex), [KubeJS](https://github.com/kube-mods/KubeJS), [Cobblemon KubeJS](https://github.com/RapidMesck/cobblemon_kubejs) and [ArsJS](https://github.com/hp3081925122/ArsJS).
