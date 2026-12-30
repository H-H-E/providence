import type { StoryPack } from "../schema/story-pack.js";
import { defaultPolicy, type Deck, type Policy } from "../schema/storylets.js";
import { deal } from "../engine/storylets.js";
import { auditStoryPack } from "../audit/audit.js";
import type { LlmConfig } from "../llm/config.js";

// Treat excluded targets as unavailable even when their mod is installed.
// Walk the prerequisite graph until no more cards can become reachable.
function inspect(deck: Deck, exclusions: Set<string>) {
  const reachable = new Set<string>();
  const excluded = (c: Deck["cards"][number]) =>
    c.target && exclusions.has(c.target) ? c.target : undefined;
  for (let pass = 0; pass < deck.cards.length; pass++) {
    const before = reachable.size;
    for (const c of deck.cards) {
      if (!excluded(c) && c.after.every((id) => reachable.has(id))) reachable.add(c.id);
    }
    if (reachable.size === before) break;
  }
  const ready = new Set(deal(deck, []).cards.map((c) => c.id));
  return {
    reachableActions: reachable.size,
    cards: deck.cards.map((c) => ({
      id: c.id,
      title: c.title,
      result: c.result,
      ready: ready.has(c.id) && reachable.has(c.id),
      excluded: excluded(c),
      blockedBy: c.after.filter((id) => !reachable.has(id)),
      after: c.after,
      event: c.event,
      target: c.target,
      unlocks: deck.cards.filter((b) => b.after.includes(c.id)).map((b) => b.id),
    })),
  };
}

function costs(deck: Deck, policy: Policy, reachable: number) {
  const soloActions = policy.mode === "required" ? null : deck.goal;
  const teamActions =
    policy.mode === "solo"
      ? null
      : policy.mode === "optional" || policy.mode === "adaptive"
        ? Math.max(policy.contributors, deck.goal - 1)
        : deck.goal;
  return {
    soloActions,
    teamActions,
    teamContributors: policy.mode === "solo" ? null : policy.contributors,
    adaptive: policy.mode === "adaptive",
    soloReachable: soloActions === null ? null : soloActions <= reachable,
    teamReachable: teamActions === null ? null : teamActions <= reachable,
  };
}

// Read-only structural preview. No model call, adapter session or world required.
export function preview(pack: StoryPack, config: LlmConfig, exclude: string[] = []) {
  const policy = pack.plot.cooperation ?? defaultPolicy;
  const audit = auditStoryPack(pack);
  const exclusions = new Set(exclude);
  const nodes = pack.plot.nodes.map((node) => {
    const deck = node.storylets;
    const inspection = deck && inspect(deck, exclusions);
    const actions = (p: Policy) => deck && inspection && costs(deck, p, inspection.reachableActions);
    return {
      node: node.id,
      ending: node.isEnding,
      leads: pack.leads
        .filter((l) => l.nodeId === node.id)
        .map((l) => ({
          from: l.actorId,
          lead: l.id,
          cooperation: l.cooperation ?? policy,
          costs: actions(l.cooperation ?? policy),
        })),
      mod: deck?.mod,
      goal: deck?.goal,
      packDefaultCosts: actions(policy),
      objectives: node.objectives,
      ...inspection,
      outcomes: node.outcomes.map((o) => ({
        id: o.id,
        route: o.route,
        condition: o.condition,
        next: o.nextNodeIds,
        summary: o.summaryTemplate,
      })),
    };
  });
  return {
    pack: pack.manifest.id,
    excludedTargets: [...exclusions],
    cooperation: policy,
    nodes,
    estimatedPromptTokens: audit.promptTokens,
    limits: {
      calls: config.dailyLimit,
      worldTokens: config.dailyTokens ?? null,
      caseTokens: config.caseTokens ?? null,
    },
    audit: audit.summary,
  };
}
