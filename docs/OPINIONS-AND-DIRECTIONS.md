# Providence opinions and directions

Use this record to understand what contributors want and why. Check the [README](../README.md#architecture) for shipped behavior, the [roadmap](ROADMAP.md) for proposed work and the [agent guide](../AGENTS.md#before-every-commit) for the review process.

A **preference** describes someone's view. A **direction** names a goal they want pursued. A **decision** records an explicit choice within its stated scope. A **request** can apply to a single task. Each entry speaks for its author. Resolve conflicts through [human consultation](../AGENTS.md#contribute-without-undoing-someone-elses-work) before changing shared behavior.

## Gameplay and multiplayer

| Recorded | Contributor | Kind | View and rationale |
| --- | --- | --- | --- |
| 2026-12-29 | H-H-E | Direction | Give players different personal stories that gradually intersect. One player's discovery should give someone else a reason to seek them out, share evidence or ask for help. |
| 2026-12-29 | H-H-E | Direction | Support all three ways to play. Design for a regular 2–4 player party, friends who log in at different times and larger public servers with overlapping groups. [Multiplayer goals](ROADMAP.md#3-support-all-three-ways-to-play) |
| 2026-12-29 | H-H-E | Preference | Demonstrate the story with players who have different personalities. Follow them across sessions and show when each starts needing the others. [Recorded season](SEASON.md) |
| 2026-12-29 | H-H-E | Request | Use the actual Storylet Studio runtime to let four-player stories emerge across sessions in all three packs. Direct each turn from the available choices without scripting the campaigns in advance. [Sandbox](../story/gse/sandbox/README.md) |
| 2026-12-29 | H-H-E | Direction | Let server owners choose whether to require cooperation through configuration. Keep ordinary objectives soloable unless the operator explicitly requests required cooperation. |
| 2026-12-29 | codecraft3r | Direction | Make Story an optional additive mode built on the GSE model, not a replacement for classic Providence ("the GSE model is meant to be the future but we aren't replacing anything"). Refined 2026-12-29: optional applies to Story as a module, not to the player experience — a player who plays without it does not get an unchanged experience, because the story is the core "point" of the world and is not meant to be ignored. The story is foreground; the mod and technical infrastructure are background. The mod must not become the primary *interface* through which all player interaction has to flow; story guides through NPCs and leads without becoming the core interaction surface. [Additive plan](../story/docs/ADDITIVE-STORY-PLAN.md) · [History](#history) |
| 2026-12-29 | codecraft3r | Decision | Story's default must not use main's earlier voting/council structure: forced ballots push players into interactions and turn the story into a chore. Retire the council to a legacy optional pack; opt-in happens in dialogue by accepting a lead, players are auto-enrolled on login, and `/pvs leave` mutes. [Wayhouse default pack](../story/packs/wayhouse.yaml) |
| 2026-12-29 | codecraft3r | Decision | Co-op depth is preferred and can be strictly better than the solo route, but never the only option for normal beats; making co-op required for large world mutations is left open. [Plan D5](../story/docs/ADDITIVE-STORY-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | State is case-scoped per group so parallel groups on one server do not leak facts, journals, NPC memory or rewards. [Plan D7](../story/docs/ADDITIVE-STORY-PLAN.md) |
| 2026-12-29 | codecraft3r | Direction | Let emergent player-to-player and player-to-world play stand: do not obstruct players who team up on their own; notice emergent teams and lean in, count helpers as allied but not members, and only intervene if something becomes gamebreaking. [Emergent play plan](../story/docs/EMERGENT-PLAY-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | The Journal is a "what I've done and what I need to do still" list: default To do / Done tab (case-wide done entries), with Cast & Bonds and Chronicle as secondary tabs; the HUD stays a minimal one-line tracker. [Journal spec](../DESIGN.md) |
| 2026-12-29 | codecraft3r | Preference | Keep the HUD to the absolute minimum of useful info; make waypoints work with Xaero's world map; read player advancements and craft history as evidence. |
| 2026-12-29 | codecraft3r | Decision | Limit interactor overuse with a per-conversation turn limit (6 turns default, pack-tunable) and a global interactor token limit (`GSE_DAILY_TOKENS`, default 150,000/day), not per-player daily quotas; per-player usage is recorded for monitoring. [Token plan](../story/docs/TOKEN-EFFICIENCY-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | NPCs should drop irrelevant conversations (spam, meta/OOC/jailbreak, over-long input dismissed deterministically with no model call and no memory) and be unwilling to hold long conversations; an explicit goodbye choice closes without an LLM call. Remote interactor prompts stay privacy-safe: no memory, chronicle, world facts or raw chat sent. [Token plan](../story/docs/TOKEN-EFFICIENCY-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | Cut the director model context to a compact current-state snapshot, the last 4 case chronicle lines as an active window, and trigger-gated RAG top 3 older entries under a hard ~700-token macro user-payload budget; full chronicle and NPC memory stay in SQLite and macro capabilities are limited to what it can emit. [Token plan](../story/docs/TOKEN-EFFICIENCY-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | Monitor LLM spend with a SQLite `llm_usage` table, structured logs, an `audit world` usage section, `statusSnapshot()` counters, and a `node dist/cli.js usage` command; conversation limit knobs live in pack `bounds.dialogue` and global caps in environment variables. [Token plan](../story/docs/TOKEN-EFFICIENCY-PLAN.md) |

## Architecture and modpacks

| Recorded | Contributor | Kind | View and rationale |
| --- | --- | --- | --- |
| 2026-12-29 | H-H-E | Decision | Keep original Providence as the default. After testing, bring five parts of John's engine into the optional add-on. These are NPCs, memory, AI direction, player UI and Cobblemon support. Preserve the original campaign and economy. [Integration](../README.md#what-we-kept-from-johns-engine) |
| 2026-12-29 | H-H-E | Direction | Prioritize modpack flexibility for the next release. Give the LLM a configuration and let it adapt the campaign to each pack. Demonstrate distinct stories across very different packs using the same engine. [Roadmap](ROADMAP.md) |
| 2026-12-29 | H-H-E | Request | Prototype pack discovery, gameplay events, multiplayer dependency checks and conditional storytelling on a separate branch. Compare four-player Create, Cobblemon and Ars Nouveau campaigns with the assisting agent directing. [Expeditions](../story/gse/expeditions/README.md) |
| 2026-12-29 | H-H-E | Direction | Build for Minecraft Java 1.21.1 on NeoForge. Verify Create and Cobblemon compatibility with playable scenarios. [Test profiles](TESTING.md) |
| 2026-12-29 | codecraft3r | Direction | Keep story systems generic across modded Minecraft — do not require or limit the mod to Cobblemon. Add optional bridges for other mods (Create, AE2, Iron's Spells, Ars Nouveau, Mekanism, Farmer's Delight, Waystones) plus KubeJS custom recipes, shop/NPC shopkeepers and balance audit tools for the builder toolset. |
| 2026-12-29 | codecraft3r | Decision | Restore the shops/economy/NPC shopkeeper layer dropped during the restructure, case-scoped and budgeted; the builder toolset also carries balance audit tooling. [Additive plan](../story/docs/ADDITIVE-STORY-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | The additive roadmap supersedes the council-era docs/ROADMAP.md draft for Story. Merge resolution 2026-12-29: keep the additive roadmap at docs/ROADMAP.md, leave H-H-E's council draft in history at `9edf7ce`, and reconcile README/CONTRIBUTING with the additive model. [Roadmap](ROADMAP.md) |

## Developer experience and collaboration

| Recorded | Contributor | Kind | View and rationale |
| --- | --- | --- | --- |
| 2026-12-29 | H-H-E | Direction | Let developers demo Providence with their own local agents. Keep the option to run a session with DeepSeek Flash through Vercel AI Gateway. [Director options](LOCAL-DEMO.md) |
| 2026-12-29 | H-H-E | Request | For the four-player Story demonstration, have the assisting agent write the adaptations directly without launching a local model. |
| 2026-12-29 | H-H-E | Preference | Get tested changes onto GitHub promptly so other contributors have a working foundation to build on. |
| 2026-12-29 | H-H-E | Preference | Make the README easy to navigate and visually distinctive. Explain the architecture, what was retained from John's work and how a new developer can safely extend it. [Contributor guide](../CONTRIBUTING.md) |
| 2026-12-29 | H-H-E | Decision | Before undoing another contributor's decisions, agents must pause and ask their operator to consult the people affected. A request to merge quickly does not settle the scope. [Consultation process](../AGENTS.md#contribute-without-undoing-someone-elses-work) |
| 2026-12-29 | H-H-E | Decision | Review available conversations before every commit and keep this record current, including views about other parts of Providence. |
| 2026-12-29 | codecraft3r | Preference | Verify and push tested changes back to main promptly ("we build to push back to main"); pull main's changes into the working branch like a pull, resolve doc conflicts explicitly, and avoid force-pushes. |
| 2026-12-29 | codecraft3r | Request | For the merge of john/gse-merged-enhanced into main: pull origin/main into the branch with a merge commit, take the additive roadmap on the docs/ROADMAP.md conflict, reconcile README/CONTRIBUTING with the additive model, and record these views here. |
| 2026-12-29 | codecraft3r | Decision | Always run `git pull` before planning or editing so work starts from the latest remote state. [Agent guide](../AGENTS.md#start-here) |
| 2026-12-29 | codecraft3r | Direction | Build a separate story/pack builder toolset for authors with the agent interface as the main view: an MCP server plus identical CLI, no bespoke UI; it handles story/pack editing, packwiz author-side mod lists, datapack-first recipe/system ops (KubeJS only for what a datapack can't do), balancing, world config/map, NPC spawn authoring/simulation. [Builder plan](../story/docs/BUILDER-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | The builder is authoring-only for production/runtime (no deploy, Docker, container or mount management) but does care about the dev environment: opt-in PrismLauncher `mc.launch`/`mc.status` (never auto-launched) and a read-only dev-world data tool; the locally signed-in Prism account is auto-opped in dev via Minecraft's own op config, never story data. [Builder plan](../story/docs/BUILDER-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | Drop Storylet Studio from the builder: canonical story source stays the existing GSE pack schema in modular YAML. Storylet remains only for the sandbox experiments. A new small modular starter pack is the builder's default project; `wayhouse.yaml` stays the untouched legacy single-file pack (`leads.yaml` modular loader + `builder import` added). [Builder plan](../story/docs/BUILDER-PLAN.md) |
| 2026-12-29 | codecraft3r | Decision | Builder mutations are two-step hash-checked change sets (propose with diff → explicit apply); the full balance pass reports findings + stable-ID proposed numeric diffs, reading authored project data, dev-instance mod jars and operator exports, and applies only on explicit confirmation. [Builder plan](../story/docs/BUILDER-PLAN.md) |
| 2026-12-29 | codecraft3r | Direction | Document the builder further under `docs/builder/`: `docs/builder/usage.md` is the getting-started guide linked from the README, with room for deeper pages beside it. [Getting started](builder/usage.md) |

## History

Earlier wording kept for context; current positions live in the topic tables above.

| Recorded | Contributor | Kind | Earlier wording and why it changed |
| --- | --- | --- | --- |
| 2026-12-29 | codecraft3r | Direction (refined 2026-12-29) | "A player who ignores Story keeps an unchanged experience; story guides through NPCs and leads instead of becoming the core interaction surface." Revised because that holds for Story as a module, not for the player experience: the story is the core point of the world and is not meant to be ignored, while the mod and technical infrastructure stay in the background. The caution against becoming the core interaction surface is about the mod as the primary interface, not about the story itself. Replaced by the refined direction in [Gameplay and multiplayer](#gameplay-and-multiplayer). |

## Maintaining this record

- File each view under its topic. Use the date recorded, a public project handle or role, the kind of statement, and a concise summary. Include the reason when the contributor gave one. Link relevant repository evidence where available.
- Keep separate entries when people disagree. If someone revises a position, update their current entry and move the earlier wording to a dated **History** section with a pointer to its replacement. Preserve the scope of each decision.
- An entry records a view. It grants no permission to implement, merge, spend money or contact people. Keep private conversation content out of Git.
