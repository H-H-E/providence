# Providence roadmap

**Next release goal** · A server owner installs Providence Story and leaves it alone. Players who never speak to an NPC get the game they had before. Players who do get ambient NPCs, leads offered in conversation, and a case that makes sense for their modpack. The same build must work for a regular party, friends who log in at different times and several groups on a public server.

This is a design draft; the examples and milestones are proposed work. [Current behavior](../README.md), [contribution rules](../CONTRIBUTING.md) and the [additive Story plan](../story/docs/ADDITIVE-STORY-PLAN.md) remain the reference. Providence 1.1 classic stays playable on its own and its `/pv` councils are untouched. Story is the optional add-on where this work happens.

## What we can prove today

Providence 1.1 runs its four-delegate councils from the root mod. Story installs beside it as a separate mod ID with its own `/pvs` commands and one SQLite database per world. Today Story still carries the old council adaptation: [Switchyard](../story/packs/legacy/switchyard.yaml) runs a four-person mystery that filters evidence by installed mods, validates a plan and remembers it across reconnects; the Create and Cobblemon variants change the evidence inside it. That adaptation is moving to the legacy pack.

Story is moving to an additive design:

- NPCs stand in the world. Nothing is assigned, announced or counted against a player who never talks to them. A player opts in by accepting a lead in dialogue; declining is silent and the lead can be offered again.
- Accepting a lead opens a **case** scoped to that player's group; objectives reach the Journal and one-line HUD only after acceptance.
- Every normal beat can be finished alone; a second player can make it cheaper, shorter or open an optional outcome. Nothing waits on a reservation, a phase or a countdown, and nobody can block anyone else's ending.

Current limits shape the work ahead.

- The [database](../story/gse/src/memory/database.ts) keeps one case per world; parallel groups need separate facts, journals, NPC memory, objectives and budgets. **Being fixed.** The adapter also feeds events only to players who have used `/pvs join`. **Being fixed.**
- No shops or economy; NPC shopkeepers and currency were lost when Story was trimmed. **Being restored.**
- No generic sensor layer or event-to-fact binding, so evidence is coded per event; no preview or validator CLI, so an author cannot see what a pack supports without running the server.
- Adaptation can choose supported tasks and contacts, but the pack still supplies the premise and plot, only Cobblemon and Create are supported, and there are no bridges for other mods.

## The next release

### 1. Preview what a pack supports

Give the operator a way to preview a pack before anyone joins, without a model or a live save. Combine the adapter's mod IDs, events and capabilities with the operator's allowed content, exclusions and progression limits. For each lead and objective, show the proving event, prerequisites, fallback and the solo and co-op routes, and show why a candidate was rejected. A registered item can still have a disabled recipe; treat uncertain availability as a reason to ask for a mapping or pick a verified alternative.

**Done when** a maintainer can preview base, Create, Cobblemon and combined profiles, remove an item or event and see the affected objective replaced or blocked with a useful explanation — with no model and no live save.

### 2. Author campaigns that the director can draft

Let the director propose leads, NPCs, objectives, evidence, choices and consequences from the filtered options and server policy. Validate at authoring and preview time, before any player could receive the plan. Reject unreachable goals, circular prerequisites with no starting action, unsupported IDs and any normal beat with no solo route. Keep a keyless authored fallback and an explicit failure mode when generation is required.

Four packs we could use to judge the result, differing in solo and co-op cost rather than forcing two players to show up.

| Proposed scenario | Solo route | What co-op adds | What changes next session |
| --- | --- | --- | --- |
| Base game · The Missing Ferry | Read the tide log, walk the false route, report it. | A partner's map confirms the route in one exchange, not two trips, and unlocks the guide ending. | Corrected route posted; a guide offers passage if co-op fired. |
| Create · The Mill Strike | Ask the miller, inspect the mill, read three shift records. | A mechanic brings a cogwheel, collapsing inspection and records into one beat. | Grain or flood control wins; the other crew's supplier changes. |
| Cobblemon · The Silent Migration | Survey one habitat, record a capture, report the nesting ground. | A ranger compares a second habitat, skipping a survey and opening who learns the route. | Who cooperates depends on who was told. |
| Combined · The Night Crossing | Read the timetable, walk the crossing, warn the herd. | Crew and ranger swap timetable and safe window once, adding a verified detour ending. | Delay or interrupted migration adds follow-up work. |

**Done when** the objective sequence, solo-versus-co-op cost and later consequences differ across packs. A renamed NPC or swapped item alone fails. Record the validated plan and replay the same observations with one decision changed; show the difference on the next login.

### 3. Support all three ways to play

Build these tests alongside the preview and planner; each row is a release requirement. The old four-seat Switchyard scenario stays reproducible only as the legacy pack.

| Play style | Required behavior | Regression test |
| --- | --- | --- |
| Regular party | 2, 3 and 4 players. Each can accept and finish a case alone; the co-op route is cheaper or opens an optional outcome. | Finish a two-person case solo with each player in turn, then together. No objective names another player; the co-op path is shorter by a measured margin. |
| Staggered sessions | A player can leave evidence or a lead for a named recipient. If that player never returns, solo still finishes the case. | Restart between deposit and pickup; replay pickup twice. Nothing vanishes, duplicates or leaks, and no absent player's choice is invented. |
| Public server | Several cases per world with separate journals, NPC context, objectives and budgets. Newcomers accept an open lead without inheriting private history. | Two groups share an NPC while a third player switches cases. No clue, memory or reward reaches the wrong group. |

**Done when** each pack passes all three play styles, including disconnects and restarts. Test the fixed-party sizes individually. Record player count, simultaneous cases, tick time, response latency and model cost before claiming a supported server capacity.

### Gates every pack must pass

- **Additive** — connect, wait, never talk to an NPC: no HUD change, journal entry, chat, state change or required command. Classic `/pv` play unchanged.
- **Anti-chore** — no mandatory commands, timers, waiting phases, repeat-grind objectives or notices outside the Journal and one-line HUD.
- **Soloable** — every normal beat in the default pack completes alone through an alternate route.
- **Co-op-preferred** — with a second player the beat is strictly cheaper, shorter or opens an optional outcome, never the only route for a normal beat. Designated large world-mutation beats may require co-op; kept open, not implemented.
- **No opt-out** — `/pvs leave` is not registered (Story is not optional for players); `/pvs join` only re-enables manually; nothing breaks for others and no player can block an ending.
- **Isolation** — two groups on one NPC, and a third player switching cases, leak no fact, journal entry, NPC memory, objective or budget.

### 4. Test a modpack the team hasn't used before

Ask a contributor who did not write the planner to configure a different modpack from the documented settings, with the engine build frozen. If a new mechanic needs a Java adapter, record the missing observation and retest after it exists. The trial passes when that contributor completes a new case through configuration alone.

Keep separate evidence for automated replays, model-drafted plans, headless NeoForge tests and human play. Run the original [verification matrix](../scripts/verify.sh) throughout. Test timeouts and exhausted quotas. Back up and restore a world with its matching database before shipping any save change.

## How we decide whether it works

For each run, keep a redacted record of the pack version, player schedule, plan source, lead accepted, objectives, evidence, outcome and next-session change. Withhold a co-op contribution and show where the solo route gets more expensive or slower, then verify the solo player can still finish. Ask playtesters what another player knew or did that changed their decision. If the only answer is “we needed another vote,” revise the story. If a player who ignored Story can point to any change at all, fix the additive gate first.

## Legacy: Switchyard and councils

The council adaptation is kept as a legacy pack: `story/packs/legacy/switchyard.yaml` with the campaigns under `story/packs/legacy/campaigns/` still reproduces the four-seat mystery and its sealed votes, and the legacy command line runs it. It keeps old saves readable and the old scenario testable; it is not the default, shares no entry point with additive mode, and is not where new work goes. Classic `/pv` councils in the root mod are separate and unchanged.

## Deferred

Worth having, not planned for this release: the simulator and full pack CLI (`init`, `validate`, `graph`, `simulate`), the larger test suite port, map datapack tooling, a Docker sidecar and a story-author skill. The new default pack covers everyday authoring.

## First contributions

These can start independently without changing saves or classic player rules.

| Work | Smallest useful pull request |
| --- | --- |
| Case and lead tests | A replay that starts two cases in one world, hands one a fact and asserts the other's journal is unchanged. |
| Demo pack beats | One beat in the default pack with a named event for the solo route and a cheaper co-op route, with the step count pinned in a test. |
| Shops | Port one economy guard fixture (arbitrage across two shops, no negative balance) to a case-scoped balance. |
| Event to fact | Bind one event type to a fact in a test pack and prove it increments once, not on replay. |
| Preview CLI | A `pack preview` skeleton printing one beat's proving event, prerequisites and fallback with no model and no save. |
| Adapter capture | A synthetic [handshake](../story/gse/src/schema/protocol.ts) per profile compared with what the [bridge](../story/src/main/java/dev/providence/story/bridge/) sends, using synthetic IDs. |

## After the pack trial

Consider letting NPCs remember public outcomes from the classic councils, starting with a read-only view. Then test longer seasons in which factions respond to unresolved needs. Before connecting the two, agree with the maintainers on what can cross that boundary, which system owns each decision, and how to disable the integration without losing a save.
