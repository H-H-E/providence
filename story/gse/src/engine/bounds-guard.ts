import type { ProposedCommand } from "../schema/agent-io.js";
import type { PlotNode, StateDelta, StoryPack } from "../schema/story-pack.js";
import type { GseDatabase } from "../memory/database.js";
import type { CapabilityRegistry } from "./capability-registry.js";
import { getCapabilityPolicy } from "./capability-policy.js";

export interface GuardResult {
  approvedDeltas: StateDelta[];
  approvedCommands: ProposedCommand[];
  approvedOutcomes: Array<{ nodeId: string; outcomeId: string; reason: string }>;
  rejected: Array<{ kind: "delta" | "command" | "outcome"; item: unknown; reason: string }>;
}

/**
 * Enforces the Four-Part Bounds Contract on every agent proposal BEFORE any
 * state mutation or world command reaches the game server.
 */
export class BoundsGuard {
  constructor(
    private readonly pack: StoryPack,
    private readonly db: GseDatabase,
    private readonly capabilities: CapabilityRegistry,
  ) {}

  validate(input: {
    beatBucket: string;
    playerId?: string;
    /** Additive case scope for emergent-key lookups and case-scoped budgets. */
    caseId?: string;
    maxPartyLevel?: number;
    /** "empty" = player confirmed to have no Pokémon; party-dependent commands are rejected. */
    partyStatus?: "empty" | "nonempty" | "unknown";
    activeNodes: PlotNode[];
    deltas: StateDelta[];
    commands: ProposedCommand[];
    outcomes?: Array<{ nodeId: string; outcomeId: string; reason: string }>;
  }): GuardResult {
    const approvedDeltas: StateDelta[] = [];
    const approvedCommands: ProposedCommand[] = [];
    const approvedOutcomes: Array<{ nodeId: string; outcomeId: string; reason: string }> = [];
    const rejected: GuardResult["rejected"] = [];

    const statePolicy = this.pack.bounds.statePolicy;
    let emergentCount = this.db.countEmergentKeys();

    for (const delta of input.deltas) {
      if (delta.key.startsWith("canon.")) {
        rejected.push({ kind: "delta", item: delta, reason: "Cannot mutate immutable canon facts" });
        continue;
      }
      const declared = statePolicy.declared[delta.key];
      if (declared) {
        if (declared.immutable) {
          rejected.push({ kind: "delta", item: delta, reason: `Declared key '${delta.key}' is immutable` });
          continue;
        }
        if (declared.scope !== delta.scope) {
          rejected.push({ kind: "delta", item: delta, reason: `Scope mismatch for '${delta.key}'` });
          continue;
        }
        if (declared.type === "boolean" && typeof delta.value !== "boolean") {
          rejected.push({ kind: "delta", item: delta, reason: `Expected boolean for '${delta.key}'` });
          continue;
        }
        if (declared.type === "number" && typeof delta.value !== "number") {
          rejected.push({ kind: "delta", item: delta, reason: `Expected number for '${delta.key}'` });
          continue;
        }
        if (declared.type === "enum" && (typeof delta.value !== "string" || !declared.values?.includes(delta.value))) {
          rejected.push({ kind: "delta", item: delta, reason: `Invalid enum value for '${delta.key}'` });
          continue;
        }
        if (declared.type === "string" && typeof delta.value !== "string") {
          rejected.push({ kind: "delta", item: delta, reason: `Expected string for '${delta.key}'` });
          continue;
        }
        approvedDeltas.push(delta);
        continue;
      }

      if (!statePolicy.emergent.enabled || !delta.key.startsWith(statePolicy.emergent.namespacePrefix)) {
        rejected.push({ kind: "delta", item: delta, reason: `Undeclared state key '${delta.key}' outside emergent namespace` });
        continue;
      }
      if (typeof delta.value === "string" && delta.value.length > statePolicy.emergent.maxStringLength) {
        rejected.push({ kind: "delta", item: delta, reason: `Emergent string exceeds maxStringLength` });
        continue;
      }
      const worldScope = input.caseId ? `case:${input.caseId}:world` : "world";
      const existing = this.db.getFact(
        delta.scope === "player" && input.playerId
          ? input.caseId
            ? `case:${input.caseId}:player:${input.playerId}`
            : `player:${input.playerId}`
          : worldScope,
        delta.key,
      );
      if (!existing) {
        if (emergentCount >= statePolicy.emergent.maxKeys) {
          rejected.push({ kind: "delta", item: delta, reason: `Emergent key cap (${statePolicy.emergent.maxKeys}) reached` });
          continue;
        }
        emergentCount++;
      }
      approvedDeltas.push(delta);
    }

    const budgets = this.pack.bounds.capabilities.budgets;
    const protectedIds = new Set([
      ...this.pack.bounds.canon.protectedEntities,
      ...this.pack.cast.filter((c) => c.protected).map((c) => c.id),
    ]);
    // Additive cases get their own budget buckets so parallel cases do not share limits.
    const budgetPrefix = input.caseId ? `case:${input.caseId}:` : "";
    const beatBucket = input.caseId && !input.beatBucket.startsWith(budgetPrefix)
      ? `${budgetPrefix}${input.beatBucket}`
      : input.beatBucket;
    const campaignBucket = input.caseId ? `${budgetPrefix}campaign` : "campaign";
    let beatSpawns = this.db.getBudget(beatBucket, "spawns");
    let beatGrants = this.db.getBudget(beatBucket, "grants");

    for (const cmd of input.commands) {
      const policy = getCapabilityPolicy(cmd.capability);
      if (!policy) {
        rejected.push({ kind: "command", item: cmd, reason: `Unknown capability '${cmd.capability}' is denied` });
        continue;
      }
      if (!this.capabilities.isActive(cmd.capability)) {
        rejected.push({ kind: "command", item: cmd, reason: `Capability '${cmd.capability}' is not active/allowed` });
        continue;
      }
      const params = { ...cmd.params };

      // Protect canon entities from despawn (policy-driven protected entity check).
      if (policy.protectedEntities && typeof params.actorId === "string" && protectedIds.has(params.actorId)) {
        rejected.push({ kind: "command", item: cmd, reason: `Cannot despawn protected entity '${params.actorId}'` });
        continue;
      }

      // Guard block mutation / player harm flags
      if (!budgets.allowBlockMutation && /block_set|destroy|explode/i.test(cmd.capability)) {
        rejected.push({ kind: "command", item: cmd, reason: "Block mutation is disallowed by pack bounds" });
        continue;
      }
      if (!budgets.allowPlayerHarm && /damage|kill_player|harm/i.test(cmd.capability)) {
        rejected.push({ kind: "command", item: cmd, reason: "Player harm is disallowed by pack bounds" });
        continue;
      }

      // Party-dependent capabilities are derived from the policy requirement tokens.
      if (
        input.partyStatus === "empty" &&
        (policy.requires ?? []).includes("party:nonempty")
      ) {
        rejected.push({ kind: "command", item: cmd, reason: `Player has no Pokémon; '${cmd.capability}' requires a party` });
        continue;
      }

      // Budgets and clamps are driven by the policy's declared budget key.
      switch (policy.budget) {
        case "spawn": {
          if (beatSpawns >= budgets.maxSpawnsPerBeat) {
            rejected.push({ kind: "command", item: cmd, reason: `Beat spawn budget (${budgets.maxSpawnsPerBeat}) reached` });
            continue;
          }
          const levelCap =
            input.maxPartyLevel && input.maxPartyLevel > 0
              ? Math.min(budgets.maxPokemonLevel, input.maxPartyLevel + budgets.maxLevelAboveParty)
              : budgets.maxPokemonLevel;
          if (typeof params.level === "number") {
            params.level = Math.max(1, Math.min(levelCap, Math.floor(params.level)));
          }
          beatSpawns++;
          this.db.incrementBudget(beatBucket, "spawns", 1);
          break;
        }
        case "grant": {
          if (beatGrants >= budgets.maxItemGrantsPerBeat) {
            rejected.push({ kind: "command", item: cmd, reason: `Beat grant budget (${budgets.maxItemGrantsPerBeat}) reached` });
            continue;
          }
          if (typeof params.count === "number") {
            params.count = Math.max(1, Math.min(64, Math.floor(params.count)));
          }
          beatGrants++;
          this.db.incrementBudget(beatBucket, "grants", 1);
          break;
        }
        case "heal": {
          // Per-player heal cooldown bucket (minute granularity)
          const pid = typeof params.playerId === "string" ? params.playerId : input.playerId ?? "unknown";
          const minuteBucket = `heal:${Math.floor(Date.now() / 60_000)}`;
          const used = this.db.getBudget(minuteBucket, pid);
          if (used >= budgets.maxHealPerPlayerMinutes) {
            rejected.push({ kind: "command", item: cmd, reason: `Heal limit (${budgets.maxHealPerPlayerMinutes}/min) reached for ${pid}` });
            continue;
          }
          this.db.incrementBudget(minuteBucket, pid, 1);
          break;
        }
        case "currencyGrant": {
          const rawAmt = typeof params.amount === "number" ? Math.floor(params.amount) : 0;
          if (rawAmt <= 0) {
            rejected.push({ kind: "command", item: cmd, reason: `${cmd.capability} requires positive integer amount` });
            continue;
          }
          const beatCurrency = this.db.getBudget(beatBucket, "currency_granted");
          const campaignCurrency = this.db.getBudget(campaignBucket, "currency_granted");
          if (beatCurrency + rawAmt > budgets.maxCurrencyGrantPerBeat) {
            rejected.push({
              kind: "command",
              item: cmd,
              reason: `Beat currency grant cap (${budgets.maxCurrencyGrantPerBeat}) exceeded`,
            });
            continue;
          }
          if (campaignCurrency + rawAmt > budgets.maxCurrencyGrantPerCampaign) {
            rejected.push({
              kind: "command",
              item: cmd,
              reason: `Campaign currency grant cap (${budgets.maxCurrencyGrantPerCampaign}) exceeded`,
            });
            continue;
          }
          params.amount = rawAmt;
          this.db.incrementBudget(beatBucket, "currency_granted", rawAmt);
          this.db.incrementBudget(campaignBucket, "currency_granted", rawAmt);
          break;
        }
        case "shopDiscount": {
          const rawMult = typeof params.multiplier === "number" ? params.multiplier : 1.0;
          params.multiplier = Math.max(
            budgets.minShopPriceMultiplier,
            Math.min(budgets.maxShopPriceMultiplier, rawMult),
          );
          break;
        }
        default:
          break;
      }

      // Currency debits never accept a non-positive amount.
      if (cmd.capability === "econ:charge_currency") {
        const rawAmt = typeof params.amount === "number" ? Math.floor(params.amount) : 0;
        if (rawAmt <= 0) {
          rejected.push({ kind: "command", item: cmd, reason: "econ:charge_currency requires positive integer amount" });
          continue;
        }
        params.amount = rawAmt;
      }

      approvedCommands.push({ capability: cmd.capability, params });
    }

    if (input.outcomes) {
      const nodeMap = new Map(input.activeNodes.map((n) => [n.id, n]));
      for (const prop of input.outcomes) {
        const node = nodeMap.get(prop.nodeId);
        if (!node) {
          rejected.push({ kind: "outcome", item: prop, reason: `Node '${prop.nodeId}' is not currently active` });
          continue;
        }
        const outcome = node.outcomes.find((o) => o.id === prop.outcomeId);
        if (!outcome) {
          rejected.push({ kind: "outcome", item: prop, reason: `Unknown outcome '${prop.outcomeId}' on node '${prop.nodeId}'` });
          continue;
        }
        if (!outcome.agentSelectable) {
          rejected.push({ kind: "outcome", item: prop, reason: `Outcome '${prop.outcomeId}' is not agentSelectable` });
          continue;
        }
        approvedOutcomes.push(prop);
      }
    }

    return { approvedDeltas, approvedCommands, approvedOutcomes, rejected };
  }
}
