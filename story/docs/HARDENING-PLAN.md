# Capability Hardening Plan

Status: implemented on `john/hardening` (2026-12-29). Wave 0 foundation + Wave 1 A–D landed together; verified below.

## Decisions

| ID | Decision |
| --- | --- |
| D1 | The GSE owns one central capability policy table (`story/gse/src/engine/capability-policy.ts`). Adapter descriptors supply human text/parameter descriptions; they do not grant execution or prompt-approval authority. Unknown capability ids are denied for every emitter. |
| D2 | Capabilities are classified as `conversation`, `read`, or `state`. `conversation`/`read` actions may be emitted by allowed emitters without director approval (still subject to requirements, params, active capability, and budgets). `state` actions proposed by the `micro` responder require director approval. `macro` is the director; `pack` and `engine` origins are authored/trusted and pass the same policy checks without a runtime LLM approval. |
| D3 | All model-originated `stateDeltas` (declared and emergent) are normalized as review proposals and require director approval when they originate from `micro`. Deterministic engine, pack, and macro writes keep their existing paths with bounds validation. |
| D4 | `CastMemberSchema.capabilities?: string[]` is an optional per-NPC allowlist. Omitted means legacy allow behavior plus a validator warning; builder starter/examples emit explicit allowlists. Validation fails unknown ids and missing setup (`cast.shopId` for `shop:open_shop`, `cast.trainerProfile` for `cobblemon:start_trainer_battle`). |
| D5 | The responder model is untrusted. The director receives only a normalized `DirectorReviewBrief` (bounded items, primitive params, pack/engine-authored context and a closed topic enum), never micro prose, memory, mood strings, raw player text, or the micro prompt. Invalid/oversized proposals are rejected locally without a provider call. |
| D6 | Every director model call goes through quotas and bounds: per-player and per-world review limits, per-trigger scheduled macro cooldown and world rate cap, global daily call/token budgets, fail-closed errors, and audit entries. Mock macro uses a deterministic policy evaluator (audited) rather than blanket auto-approval. |
| D7 | Standard players have no direct command, event, or packet route to a director prompt. `/pvs talk` and `/pvs choose` validate actor existence, participation, and proximity; inbound dialogue actions are rate limited on both the Java adapter and GSE layers. `adaptCampaign` remains startup/CLI only with a regression test that no runtime event handler calls it. |
| D8 | Builder tools consume the GSE policy catalog: `capabilities.show` tool, `providence-builder://schema/capabilities` resource, `story.edit`/round-trip support for cast capabilities, starter explicit allowlists, setup diagnostics, and updated docs. |

## Frozen contract literals

### Policy API (`@providence/story/engine/capability-policy`)

- `CapabilityClass = "conversation" | "read" | "state"`
- `CapabilityEmitter = "micro" | "macro" | "pack" | "engine"`
- `CapabilityApproval = "director" | "none"`
- `CAPABILITY_POLICIES`, `getCapabilityPolicy(id)`, `listCapabilityPolicies()`
- `emitterAllowed(policy, emitter)`
- `approvalForEmitter(policy, emitter)` — `"director"` only when `policy.class === "state" && emitter === "micro"`, otherwise `"none"`
- `requirementsMet(policy, { npc, partyStatus })`
- `npcAllowsCapability(npc, capabilityId)`
- `capabilitiesOfferedToNpc(policy/catalog, npc, partyStatus)`
- Policy rows carry `params` (required/serverOwned/integer/ranges/enums/patterns/maxStringLength/maxKeys), `budget` (`spawn | grant | heal | currencyGrant | shopDiscount`), `protectedEntities`, `setup`.

### Director review contract (`@providence/story/llm/director-review-contract`)

- `DirectorReviewItem` — normalized `command` or `delta`; primitive params only.
- `DirectorReviewBrief` — `{ npc:{id,name,role}, inputKind, topic, activeNodeIds, canon:{facts,forbiddenTopics,toneRules}, items }`; no micro context/raw player prose.
- `DIRECTOR_REVIEW_LIMITS = { maxItems:4, maxItemBytes:512, maxTotalChars:4096, maxStringLength:120, maxParamKeys:16, maxDepth:2, maxReasonLength:240 }`
- `DIRECTOR_REVIEW_QUOTAS = { perPlayerPerMinute:6, worldPerMinute:24 }`
- `MACRO_TRIGGER_QUOTAS = { sameTriggerCooldownMs:15000, worldPerMinute:24 }`
- `INBOUND_DIALOGUE_LIMITS = { perPlayerPerMinute:20, maxFreeTextLength:240 }`
- `LlmClient.reviewActions(brief, attribution)` returns `{ approvedIndices:number[], rejected:Array<{index:number; reason:string}> }` and is fail-closed.

### Validator and builder literals

- Cast field: `cast[].capabilities?: string[]`.
- Validation codes: `UNKNOWN_CAPABILITY`, `CAPABILITY_NOT_ASSIGNED_TO_CAST`, `CAPABILITY_SETUP_MISSING`, `CAPABILITY_ALLOWLIST_OMITTED` (warning), `CAPABILITY_EMITTER_DISALLOWED`.
- Builder tool/resource: `capabilities.show`, `providence-builder://schema/capabilities`.

## Wave 0 — foundation (serial)

- `story/gse/src/engine/capability-policy.ts`, `story/gse/src/llm/director-review-contract.ts`, `story/gse/src/schema/story-pack.ts` cast field, foundation tests.
- `pnpm --dir story/gse run typecheck && pnpm --dir story/gse test && pnpm --dir story/gse run build`.

## Wave 1 — parallel implementation

| Agent | Exclusive ownership | Scope |
| --- | --- | --- |
| A — Engine authorization | `story/gse/src/engine/story-engine.ts`, `engine/bounds-guard.ts`, `engine/capability-registry.ts`, `validator/validate-pack.ts`, engine tests (`additive.test.ts`, `emergent.test.ts`, `shops.test.ts`, `generic-seams.test.ts`, new `capability-policy-engine.test.ts`); no `llm/**`, builder, Java | Central authorization pipeline for micro/macro/pack/engine; normalized micro proposals for commands + deltas; review integration via `reviewActions`; policy-driven prompt offers; validator diagnostics; macro trigger/dialogue quotas. |
| B — Director boundary | `story/gse/src/llm/**`, `token-efficiency.test.ts`, `dialogue-cache.test.ts`, new `director-boundary.test.ts`; no engine/schema/Java/builder | `reviewActions` bounded briefs and provider call; input sanitization/limits; review quotas; macro prompt sanitization and caps; deterministic mock policy reviewer; fail-closed/audit; adversarial tests. |
| C — Java entry hardening | `story/src/main/java/dev/providence/story/**`, `GseGameTest.java`; no TS/builder | Validate/limit `/pvs talk` and `/pvs choose`; proximity/participation checks; server-side inbound dialogue throttle; GameTest assertions. |
| D — Builder tooling | `story/builder/src/**`, `story/builder/README.md`, `docs/builder/usage.md`, `story/packs/lanternwick/**`, builder tests; no gse/Java/root docs | Policy catalog export, `capabilities.show` + schema resource, cast capabilities round-trip/edit, validation diagnostics, explicit starter allowlists, balance/policy audit, docs/tests. |

## Wave 2 — parent integration

- Re-run GSE typecheck/test/build, builder typecheck/test/build, root and story `compileJava`, headless GameTest checks with real test counts, `git diff --check`, relative link checks.
- Update README/opinions/plan status; commit per workstream; push only if directed.

### Verification log

- `pnpm --dir story/gse run typecheck` — pass.
- `pnpm --dir story/gse test` — 17 files, 202 tests passed.
- `pnpm --dir story/gse run build` — pass.
- `pnpm --dir story/builder run typecheck` — pass.
- `pnpm --dir story/builder test` — 18 files, 163 tests passed.
- `pnpm --dir story/builder run build` — pass.
- `./gradlew -p story compileJava --offline` — BUILD SUCCESSFUL.
- `./gradlew compileJava --offline` — BUILD SUCCESSFUL.
- `./gradlew -p story runGameTestServer --offline` — `All 1 required tests passed` (GSE GameTest passed, cobblemon=false), re-run by the parent on the merged tree.
- `./gradlew runGameTestServer --offline` — `All 1 required tests passed` (Providence classic GameTest unaffected).
- `./gradlew build --offline -x test` — BUILD SUCCESSFUL (includes the prediction/simulation suite).
- `./gradlew -p story build --offline -x test` — BUILD SUCCESSFUL.
- Isolated Create/Cobblemon profiles (`scripts/create-test.sh`, `scripts/cobble-test.sh`) were not run because the Create test jar is not present locally and the change touches only the optional Story module; the Story GameTest covers the loopback adapter path.
- `story/packs/lanternwick` builder validation: valid with explicit cast capabilities; starter pack emits the same capability model.
- Note: adding `cobblemon:*` to `bounds.capabilities.allowlist` in the starter and `story/packs/lanternwick/bounds.yaml` keeps explicit `cobblemon:heal_party` cast capabilities valid; `pack audit` notes that namespace as unused until an authored action references it.
