import type { FactOperator, Predicate } from "../schema/story-pack.js";

export interface PredicateContext {
  getFact(scope: "world" | "player" | "server", key: string, playerId?: string): unknown;
  isNodeCompleted(nodeId: string, scope?: "shared" | "player", playerId?: string): boolean;
  playerHasTag(playerId: string | undefined, tag: string): boolean;
  /** Number of players in the current case (legacy: all known players) carrying the tag. */
  countPlayersWithTag(tag: string): number;
  playerId?: string;
}

function compareFact(actual: unknown, op: FactOperator, expected: boolean | number | string): boolean {
  switch (op) {
    case "eq":
      return actual === expected;
    case "neq":
      return actual !== expected;
    case "gt":
      return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "gte":
      return typeof actual === "number" && typeof expected === "number" && actual >= expected;
    case "lt":
      return typeof actual === "number" && typeof expected === "number" && actual < expected;
    case "lte":
      return typeof actual === "number" && typeof expected === "number" && actual <= expected;
    case "contains":
      if (Array.isArray(actual)) return actual.includes(expected);
      if (typeof actual === "string" && typeof expected === "string") {
        return actual.toLowerCase().includes(expected.toLowerCase());
      }
      return false;
  }
}

export function evaluatePredicate(predicate: Predicate | undefined, ctx: PredicateContext): boolean {
  if (!predicate) return true;
  if ("all" in predicate) {
    return predicate.all.every((child) => evaluatePredicate(child, ctx));
  }
  if ("any" in predicate) {
    return predicate.any.some((child) => evaluatePredicate(child, ctx));
  }
  if ("not" in predicate) {
    return !evaluatePredicate(predicate.not, ctx);
  }
  if ("nodeCompleted" in predicate) {
    const spec = predicate.nodeCompleted;
    if (typeof spec === "string") return ctx.isNodeCompleted(spec);
    return ctx.isNodeCompleted(spec.id, spec.scope ?? "shared", ctx.playerId);
  }
  if ("playerHasTag" in predicate) {
    return ctx.playerHasTag(ctx.playerId, predicate.playerHasTag);
  }
  if ("countPlayers" in predicate) {
    const { tag, op, value } = predicate.countPlayers;
    return compareFact(ctx.countPlayersWithTag(tag), op, value);
  }
  const actual = ctx.getFact(predicate.fact.scope, predicate.fact.key, ctx.playerId);
  return compareFact(actual, predicate.fact.op, predicate.fact.value);
}
