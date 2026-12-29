# Providence roadmap

**Next release goal** · A server owner changes a configuration file and gets an interconnected campaign that makes sense for their modpack. The same build must work for a regular party, friends who log in at different times and multiple groups on a public server.

This is a design draft. The examples and milestones below are proposed work. [Current behavior](../README.md#architecture) and [contribution rules](../CONTRIBUTING.md) remain in force. Providence 1.1 stays playable on its own. Prototype new campaign behavior in the optional Story project.

## What we can prove today

The original game rotates 2–4 delegates through one council at a time. Story's [Switchyard](../story/packs/switchyard.yaml) runs a separate four-person mystery. It filters evidence by installed mods and advertised events, chooses a validated plan, and remembers it across reconnects. The Create and Cobblemon examples change the evidence within the same mystery.

Three limits shape the work ahead.

- [Adaptation](../story/gse/src/campaigns/adapt.ts) can choose supported tasks and contacts. The pack still supplies the premise and plot. A mod ID alone cannot tell us which items are obtainable in a custom pack.
- [Council](../story/gse/src/campaigns/council.ts) assumes four reserved roles, four specific meetings and four sealed votes. A player who never returns can block the ending.
- The [database](../story/gse/src/memory/database.ts) keeps one case per world. Parallel groups need separate decisions, progress and private messages.

## The next release

### 1. Preview what a pack supports

Give the operator a way to preview a campaign before anyone joins. Combine the adapter's mod IDs, events and capabilities with verified registry entries and the operator's allowed content, exclusions and progression limits. Let a pack author describe the setting, stakes and constraints without writing every player's route.

For each proposed objective, show the event that proves it, the prerequisites and the fallback. Show why a candidate was rejected. A registered item can still have a disabled recipe. Treat uncertain availability as a reason to ask for a mapping or choose a verified alternative.

**Done when** a maintainer can preview base, Create, Cobblemon and combined profiles, remove an item or event and see the affected objective replaced or blocked with a useful explanation. Preview must work without a model or a live save.

### 2. Let the director design different campaigns

Give the LLM the filtered options and server policy. Ask it to propose personal stakes, contacts, dependencies, evidence, meaningful choices and consequences for a later session. Validate the plan before assigning roles. Reject unreachable goals, circular prerequisites with no starting action, unsupported IDs and any ending one player can trigger alone. Keep a keyless authored fallback and an explicit failure mode when generation is required.

Keep the Providence jars and sidecar build fixed. Change the installed mods and configuration. Here are four campaigns we could use to judge the result.

| Proposed scenario | Why players need each other | What changes next session |
| --- | --- | --- |
| Base game · The Missing Ferry | A passenger holds the map. The pilot can spot the false route only by comparing it with the tide marks in their log. | The pilot returns as a guide or the villagers organize a search. |
| Create · The Mill Strike | The miller’s shift records reveal which drive failed. A mechanic can now request a repair or show the miller the cost of restarting it. | The settlement prioritizes grain or flood control. The other crew needs a replacement supplier. |
| Cobblemon · The Silent Migration | A field researcher records a capture. A ranger compares it with sightings from another habitat before revealing a nesting ground. | Players must choose who learns the route. Their choice changes which NPCs will cooperate. |
| Combined · The Night Crossing | The rail crew needs a ranger’s safe crossing window. The ranger needs their timetable to redirect the herd. Either group can propose a detour for the other to verify. | A delayed shipment causes a shortage or an interrupted migration creates a rescue mission. |

**Done when** the objective sequence, who depends on whom, and the later consequences differ across packs. A renamed NPC or swapped item alone fails this test. Record the validated plan and replay the same observations with one decision changed. Show the difference on the next login.

### 3. Support all three ways to play

Build these tests alongside the planner. Each row is a release requirement. Keep the original four-witness scenario reproducible as its own explicit ruleset.

| Play style | Required behavior | Regression test |
| --- | --- | --- |
| Regular party | Run with 2, 3 and 4 players. Give each player evidence or a choice another player needs. | Complete a two-person case without a third witness. Verify that neither player can self-confirm. |
| Staggered sessions | Let a player deliberately leave evidence for a named recipient. Persist receipt and consent. Offer an agreed replacement or alternate route if someone leaves permanently. | Restart between deposit and pickup. Replay pickup twice. No evidence may vanish, duplicate or leak, and no missing player gets an invented vote. |
| Public server | Run multiple cases in one world. Separate journals, NPC context, ballots and budgets by audience. Let newcomers join eligible work without inheriting private history. | Two groups use the same NPC while a third player changes groups. Verify that no clue, vote or reward reaches the wrong group. |

**Done when** each pack passes all three play styles, including disconnects and restarts. Test the fixed-party sizes individually. Record the player count, simultaneous cases, tick time, response latency and model cost before claiming a supported server capacity.

### 4. Test a modpack the team hasn’t used before

Ask a contributor who did not write the planner to configure a different modpack using the documented settings. Freeze the engine build for this trial. If a new mechanic needs a Java adapter, record the missing observation explicitly and retest after it exists. The trial passes when the contributor can complete a new campaign through configuration alone.

Keep separate evidence for automated replays, model-generated plans, headless NeoForge tests and human play. Run the original [verification matrix](../scripts/verify.sh) throughout. Test timeouts and exhausted quotas. Back up and restore a world with its matching database before shipping any save change.

## How we decide whether it works

For each run, keep a redacted record of the pack version, player schedule, plan source, dependency chain, evidence, outcome and next-session change. Withhold one contribution and show exactly which other player loses an option. Restore it or use an agreed alternate route and verify the group can finish. Ask playtesters what another player knew or did that changed their decision. If the only answer is “we needed another vote,” revise the story.

## First contributions

These tasks can start independently without changing existing saves or player rules.

| Work | Smallest useful pull request |
| --- | --- |
| Pack authoring | Add a combined-mod fixture to [the case tests](../story/gse/src/council.test.ts) that pins the current first-match behavior. Include a missing-event case. |
| Adapter | Capture a synthetic [handshake](../story/gse/src/schema/protocol.ts) for each profile. Compare the advertised events with what the [bridge](../story/src/main/java/dev/providence/story/bridge/) actually sends. Use synthetic player and world IDs in shared fixtures. |
| Multiplayer | Write replay cases for a missing witness, a delayed handoff and two groups meeting one NPC. Document the existing outcome and the desired one separately. |
| Story design | Draft two personal leads and one consequence for each sample pack. Name the evidence each player can obtain and what their partner can do with it. |

## After the pack trial

Consider letting NPCs remember public outcomes from the original councils, starting with a read-only view. Then test longer seasons in which factions respond to unresolved needs. Before connecting the two campaigns, agree with the maintainers on what can cross that boundary, which system owns each decision, and how to disable the integration without losing a save.
