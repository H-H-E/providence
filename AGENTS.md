# Providence agent guide

Applies to this entire repository. Read the nearest more specific guide as well, if present.

## Start here

- Run `git pull` before planning or editing so work starts from the latest remote state.
- Read README.md and CONTRIBUTING.md. Inspect `git status --short --branch` and local diffs before editing. Preserve work you did not create.
- Target Minecraft Java 1.21.1, Java 21 and NeoForge 21.1.269. Create 6 is optional. The test pin is 6.0.10. Check build.gradle and the mod descriptor together when changing versions.
- Follow the requested branch and delivery scope. Never force-push, overwrite someone else's changes or publish a release without authorization. Inspect staged files, including generated files, before pushing.
- Prefer the smallest change that solves the problem. Reproduce a reported bug before fixing it when feasible.

## Contribute without undoing someone else's work

1. Before editing, identify the requested change and what must keep working. Check the relevant tests, docs, recent commits and PR discussions for earlier decisions and overlapping work. Keep original Providence as the default and `story/` optional. Routine fixes and additions within agreed boundaries can proceed.
2. **Pause before making a shared decision on your own.** This includes deleting, reverting or replacing another contributor's work, changing defaults or shared architecture, breaking commands, saves or integrations, making an optional dependency mandatory, or resolving a conflict by discarding someone's intent. If ownership or agreement is unclear, pause the affected work before editing, even on a branch.
3. Tell the human directing you which decision is at stake, who is affected, what would break and what reversible alternative exists. Link the relevant diff or discussion. Ask them to consult the affected contributors or responsible maintainers and bring back an explicit decision. If contributors are unavailable, ask the project maintainer to resolve it. Do not contact anyone on their behalf without permission.

   > This change would replace [existing decision] and affect [people or systems]. We could keep both by [alternative]. Please check with [contributors or maintainers] and confirm which approach the team agreed to before I proceed.

4. Wait for the operator to confirm the agreed scope or point to an existing human decision covering it. Silence, urgency, passing tests and a general request to merge do not settle a disputed design choice. Continue independent work while waiting. Record the decision and its rationale in the PR or commit.
5. Keep changes small and reversible. For a selective merge, list what to keep and exclude, then inspect the full diff against the current target branch, especially deletions and renames. Port only the agreed pieces. If the target moves, recheck the diff and rerun affected tests. Pause again if new conflicts would change the agreement.
6. Test the existing behavior alongside the new path. For `story/` changes, follow [the add-on guide](story/README.md) and verify original Providence still works without the add-on. Report what changed, what stayed intact, checks run, gaps and how to roll back your own change without removing others' work.

## Before every commit

1. **Review the operator's conversations with you.** Review the current thread and all accessible earlier conversations with this operator. Search for Providence discussions even in mixed-topic chats and read each relevant exchange in context. Look for opinions, priorities, objections, corrections and reasons across the whole project, even when unrelated to the diff. If history is incomplete, use what is available and say so in the handoff.
2. **Update [Opinions and directions](docs/OPINIONS-AND-DIRECTIONS.md).** Record who expressed each new or changed view, when, and what it applies to. Paraphrase only what the human actually expressed. Keep a one-run request scoped to that run. Never attribute an agent suggestion to a human without their endorsement.
3. **Preserve disagreement and history.** Follow the document's format. Merge duplicates, retain other contributors' positions and date changes of mind. A personal preference does not authorize changing shared behavior. Use the consultation process above for conflicts.
4. **Review what will be published.** Include only project guidance suitable for the repository. Omit transcripts, private chat links, personal details, credentials and unrelated topics. Stage substantive updates in the same commit. If the record is current, leave it unchanged. Repeat this check for amendments and merge commits.

## Code map

Paths below start at `src/main/java/dev/providence/`.

| File | Responsibility |
| --- | --- |
| core/Campaign.java | Authoritative rules, clock, votes, typed plans, history, trust and eligibility |
| core/Trails.java | Personal investigation paths, shared meetings, market perks and optional item mappings |
| core/Director.java | Pseudonymous request, Vercel client, strict action vocabulary, local story bank |
| Providence.java | NeoForge lifecycle, server signals, cast validation, budget, async completion, messages and effects |
| Commands.java | Brigadier permissions, proximity and inventory transactions |
| Ledger.java | Overworld SavedData and serialized schema |
| Settings.java | Bounded server settings and safe offline defaults |
| CouncilGameTest.java | Development-only NeoForge integration test, excluded from the release jar |

The reproducible season runner lives under `src/test/java/dev/providence/core/`. See [local demo instructions](docs/LOCAL-DEMO.md) for synthetic command agents, HTTP inference and six-session replays. Keep the core independent of Minecraft classes so a simulation and a live world run the same rules.

## Invariants

1. The server owns player identity, eligibility, inventory, rewards, deadlines and outcomes. Advance them on the server thread. Never block a tick for network I/O. A worker receives a detached Frame. Recheck participants and current state before applying its answer.
2. Only opted-in players contribute signals. Keep names, coordinates, UUIDs, raw chat, private clues and keys outside model context. Use per-request aliases. Send private messages to the intended player only. Do not print response bodies or headers on failure.
3. The model may select a legal dilemma, roles, patrons and plain prose. Never interpret prose as commands, selectors, NBT, links or executable components. Reject unknown keys, missing participants, invalid roles and impossible dependencies. Local HTTP must stay on loopback and receive no Gateway token. Command agents belong only in the demo harness. Keep timeouts, daily caps and an offline path.
4. Keep proposals, transfers and claims idempotent. Check the item, quantity, free slot, distance, dimension and consent before mutating the inventory. Mark the ledger dirty for durable changes. Repeated actions must conserve items and credits.
5. Keep serialized identifiers stable. Add a tested migration for breaking changes. Never test on a user's world. Keep dedicated server code free of client classes. Gate optional mod features on runtime availability.
6. Preserve player agency. No forced PvP, sabotage, block destruction, fabricated accusations, arbitrary item grants or NPC claims that silently become server facts. Use bounded rewards and let players decline.

## Before handing off

- Run `./gradlew build` for compilation, packaging and simulation. Use `./gradlew simulate` for iteration.
- For Minecraft-facing changes run `./gradlew runGameTestServer` in a clean run directory, then `bash scripts/create-test.sh` and `bash scripts/cobble-test.sh`. Check the isolated run-tests profiles. Verify the test actually ran. A server that launches with zero tests proves very little.
- Never read or commit credential files. Default tests use loopback HTTP. Only run a paid live test when authorized and configured. Keep the normal build independent of a key.
- Add regression tests for the failure mode you fixed. Clearly separate simulation, mock HTTP, real Gateway, headless GameTest and human playtesting in reports.
- Update docs and test evidence for changed behaviour. Run `git diff --check`. The versioned dist jar and its checksum are intentional release files. Refresh both together for a requested binary delivery. Do not commit build caches, worlds, other mods or raw server logs. If asked to push, verify the resulting remote branch and give the commit link.
