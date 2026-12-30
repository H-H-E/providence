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

## Architecture and modpacks

| Recorded | Contributor | Kind | View and rationale |
| --- | --- | --- | --- |
| 2026-12-29 | H-H-E | Decision | Keep original Providence as the default. After testing, bring five parts of John's engine into the optional add-on. These are NPCs, memory, AI direction, player UI and Cobblemon support. Preserve the original campaign and economy. [Integration](../README.md#what-we-kept-from-johns-engine) |
| 2026-12-29 | H-H-E | Direction | Prioritize modpack flexibility for the next release. Give the LLM a configuration and let it adapt the campaign to each pack. Demonstrate distinct stories across very different packs using the same engine. [Roadmap](ROADMAP.md) |
| 2026-12-29 | H-H-E | Request | Prototype pack discovery, gameplay events, multiplayer dependency checks and conditional storytelling on a separate branch. Compare four-player Create, Cobblemon and Ars Nouveau campaigns with the assisting agent directing. [Expeditions](../story/gse/expeditions/README.md) |
| 2026-12-29 | H-H-E | Direction | Build for Minecraft Java 1.21.1 on NeoForge. Verify Create and Cobblemon compatibility with playable scenarios. [Test profiles](TESTING.md) |

## Developer experience and collaboration

| Recorded | Contributor | Kind | View and rationale |
| --- | --- | --- | --- |
| 2026-12-29 | H-H-E | Direction | Let developers demo Providence with their own local agents. Keep the option to run a session with DeepSeek Flash through Vercel AI Gateway. [Director options](LOCAL-DEMO.md) |
| 2026-12-29 | H-H-E | Request | For the four-player Story demonstration, have the assisting agent write the adaptations directly without launching a local model. |
| 2026-12-29 | H-H-E | Preference | Get tested changes onto GitHub promptly so other contributors have a working foundation to build on. |
| 2026-12-29 | H-H-E | Preference | Make the README easy to navigate and visually distinctive. Explain the architecture, what was retained from John's work and how a new developer can safely extend it. [Contributor guide](../CONTRIBUTING.md) |
| 2026-12-29 | H-H-E | Decision | Before undoing another contributor's decisions, agents must pause and ask their operator to consult the people affected. A request to merge quickly does not settle the scope. [Consultation process](../AGENTS.md#contribute-without-undoing-someone-elses-work) |
| 2026-12-29 | H-H-E | Decision | Review available conversations before every commit and keep this record current, including views about other parts of Providence. |

## Maintaining this record

- File each view under its topic. Use the date recorded, a public project handle or role, the kind of statement, and a concise summary. Include the reason when the contributor gave one. Link relevant repository evidence where available.
- Keep separate entries when people disagree. If someone revises a position, update their current entry and move the earlier wording to a dated **History** section with a pointer to its replacement. Preserve the scope of each decision.
- An entry records a view. It grants no permission to implement, merge, spend money or contact people. Keep private conversation content out of Git.
