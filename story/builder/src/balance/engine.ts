import { createHash } from "node:crypto";
import type { StoryPack } from "@providence/story/schema/story-pack";
import { expectedLootChances, type NormalizedRecipe } from "./modjar.js";
import { packRecipeToNormalized, type BalanceInputs } from "./inputs.js";

export const BALANCE_CATEGORIES = ["economy", "pacing", "trainer", "loot", "spawn"] as const;
export type BalanceCategory = (typeof BALANCE_CATEGORIES)[number];

export type BalanceSeverity = "error" | "warning" | "info";

export interface BalanceFinding {
  id: string;
  category: BalanceCategory;
  severity: BalanceSeverity;
  code: string;
  message: string;
  location?: string;
}

export interface BalanceProposal {
  id: string;
  findingId: string;
  category: BalanceCategory;
  description: string;
  /** story.edit-compatible path on the story pack (never packops). */
  path: string;
  current: unknown;
  proposed: unknown;
}

export interface BalanceReport {
  summary: {
    packId: string;
    findings: {
      total: number;
      errors: number;
      warnings: number;
      infos: number;
      byCategory: Record<BalanceCategory, number>;
    };
    proposals: {
      total: number;
      byCategory: Record<BalanceCategory, number>;
    };
    categories: BalanceCategory[];
    pacing: {
      nodes: number;
      acts: number;
      objectivesTotal: number;
      objectivesByNode: Record<string, number>;
    };
    inputs: {
      itemIds: number;
      recipes: number;
      lootTables: number;
      unknownItems: string[];
      provenance: BalanceInputs["knowledge"]["provenance"];
      warnings: string[];
    };
  };
  findings: BalanceFinding[];
  proposals: BalanceProposal[];
}

const NEAR_CERTAIN_THRESHOLD = 0.5;
const MAX_OBJECTIVES_PER_NODE = 4;
const DEFAULT_SELL_RATIO = 0.5;

function shortHash(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);
}

function findingId(code: string, location: string | undefined, values: unknown[]): string {
  return `bf_${shortHash(["finding", code, location ?? "", ...values])}`;
}

function proposalId(
  finding: string,
  path: string,
  current: unknown,
  proposed: unknown,
): string {
  return `bp_${shortHash(["proposal", finding, path, current, proposed])}`;
}

function emptyCategoryCounts(): Record<BalanceCategory, number> {
  return { economy: 0, pacing: 0, trainer: 0, loot: 0, spawn: 0 };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

interface CostRecipeDef {
  item: string;
  count: number;
  inputs: string[];
}

function buildCostDefs(pack: StoryPack, knowledge: BalanceInputs["knowledge"]): Map<string, CostRecipeDef[]> {
  const defs = new Map<string, CostRecipeDef[]>();
  const add = (recipe: NormalizedRecipe): void => {
    const output = recipe.result?.item ?? recipe.output;
    if (!output) return;
    const inputs = recipe.ingredients.filter((item) => typeof item === "string" && item.length > 0);
    if (inputs.length === 0) return;
    const list = defs.get(output) ?? [];
    list.push({ item: output, count: Math.max(1, recipe.result?.count ?? recipe.outputCount ?? 1), inputs });
    defs.set(output, list);
  };
  for (const recipe of pack.recipes?.recipes ?? []) add(packRecipeToNormalized(pack, recipe));
  for (const recipe of knowledge.recipes) add(recipe);
  return defs;
}

function createCostResolver(
  anchors: Record<string, number>,
  defs: Map<string, CostRecipeDef[]>,
): (item: string) => number | undefined {
  const memo = new Map<string, number | undefined>();
  const visiting = new Set<string>();
  const resolve = (item: string): number | undefined => {
    if (item.startsWith("#")) return undefined;
    if (Object.prototype.hasOwnProperty.call(anchors, item)) {
      const anchor = anchors[item];
      if (typeof anchor === "number" && Number.isFinite(anchor) && anchor >= 0) return anchor;
    }
    if (memo.has(item)) return memo.get(item);
    if (visiting.has(item)) return undefined;
    visiting.add(item);
    let best: number | undefined;
    for (const def of defs.get(item) ?? []) {
      let total = 0;
      let ok = true;
      for (const input of def.inputs) {
        const unit = resolve(input);
        if (unit === undefined) {
          ok = false;
          break;
        }
        total += unit;
      }
      if (!ok) continue;
      const unitCost = total / Math.max(1, def.count);
      if (best === undefined || unitCost < best) best = unitCost;
    }
    visiting.delete(item);
    memo.set(item, best);
    return best;
  };
  return resolve;
}

function fmt(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 1000) / 1000);
}

/** Runs the deterministic full balance pass over authored data + merged knowledge. */
export function analyzeBalance(inputs: BalanceInputs): BalanceReport {
  const pack = inputs.pack;
  const knowledge = inputs.knowledge;
  const budgets = pack.bounds.capabilities.budgets;
  const anchors: Record<string, number> = pack.recipes?.prices ?? {};
  const costDefs = buildCostDefs(pack, knowledge);
  const resolveCost = createCostResolver(anchors, costDefs);
  const recipeCostIgnoringAnchor = (itemId: string): number | undefined => {
    const ingredientAnchors: Record<string, number> = { ...anchors };
    delete ingredientAnchors[itemId];
    return createCostResolver(ingredientAnchors, costDefs)(itemId);
  };

  const findingMap = new Map<string, BalanceFinding>();
  const proposalMap = new Map<string, BalanceProposal>();

  const addFinding = (
    category: BalanceCategory,
    severity: BalanceSeverity,
    code: string,
    location: string | undefined,
    message: string,
    values: unknown[] = [],
  ): BalanceFinding => {
    const id = findingId(code, location, [message, ...values]);
    const existing = findingMap.get(id);
    if (existing) return existing;
    const finding: BalanceFinding = {
      id,
      category,
      severity,
      code,
      message,
      ...(location !== undefined ? { location } : {}),
    };
    findingMap.set(id, finding);
    return finding;
  };

  const addProposal = (
    finding: BalanceFinding,
    description: string,
    path: string,
    current: unknown,
    proposed: unknown,
  ): void => {
    const id = proposalId(finding.id, path, current, proposed);
    if (proposalMap.has(id)) return;
    proposalMap.set(id, {
      id,
      findingId: finding.id,
      category: finding.category,
      description,
      path,
      current,
      proposed,
    });
  };

  // -------------------------------------------------------------------------
  // Economy — shops, prices, costs, loops, starting balance, rewards
  // -------------------------------------------------------------------------
  interface Listing {
    shopId: string;
    shopAllowSell: boolean;
    shopDefaultSellRatio: number;
    itemKey: string;
    itemId: string;
    count: number;
    buyPrice: number;
    sellPrice: number | undefined;
    unitBuy: number;
    unitSell: number | undefined;
  }
  const listings: Listing[] = [];
  for (const shop of pack.shops?.shops ?? []) {
    for (const item of shop.items) {
      const count = Math.max(1, item.count);
      listings.push({
        shopId: shop.id,
        shopAllowSell: shop.allowSell,
        shopDefaultSellRatio: shop.defaultSellRatio,
        itemKey: item.id,
        itemId: item.itemId,
        count,
        buyPrice: item.buyPrice,
        sellPrice: item.sellPrice,
        unitBuy: item.buyPrice / count,
        unitSell: item.sellPrice !== undefined ? item.sellPrice / count : undefined,
      });
    }
  }

  const sellable = new Map<string, Array<{ shopId: string; unitSell: number }>>();
  for (const listing of listings) {
    if (listing.shopAllowSell && listing.sellPrice !== undefined && listing.sellPrice > 0) {
      const list = sellable.get(listing.itemId) ?? [];
      list.push({ shopId: listing.shopId, unitSell: listing.unitSell! });
      sellable.set(listing.itemId, list);
    }
  }

  for (const listing of listings) {
    const loc = `shops.shops[id=${listing.shopId}].items[id=${listing.itemKey}]`;
    const cost = resolveCost(listing.itemId);

    // Sell price at or above buy price => self-arbitrage / infinite money.
    if (
      listing.sellPrice !== undefined &&
      listing.sellPrice >= listing.buyPrice &&
      !(listing.buyPrice === 0 && listing.sellPrice === 0)
    ) {
      const ratio = clamp(listing.shopDefaultSellRatio, 0, 1);
      let target = Math.floor(listing.buyPrice * ratio);
      if (target >= listing.buyPrice) target = listing.buyPrice - 1;
      if (target < 0) target = 0;
      const finding = addFinding(
        "economy",
        "error",
        "SELL_ABOVE_BUY",
        loc,
        `Shop '${listing.shopId}' item '${listing.itemKey}' (${listing.itemId}) has sellPrice ${listing.sellPrice} >= buyPrice ${listing.buyPrice}; players can buy and sell back for profit.`,
        [listing.buyPrice, listing.sellPrice],
      );
      if (target !== listing.sellPrice) {
        addProposal(
          finding,
          `Lower sellPrice of '${listing.itemId}' in '${listing.shopId}' from ${listing.sellPrice} to ${target} (floor(buyPrice * defaultSellRatio ${ratio})).`,
          `${loc}.sellPrice`,
          listing.sellPrice,
          target,
        );
      }
    }

    if (cost === undefined) {
      addFinding(
        "economy",
        "warning",
        "UNKNOWN_ITEM_PRICE",
        loc,
        `Shop '${listing.shopId}' lists '${listing.itemId}' with no price anchor or recipe cost; add an explicit recipes.prices anchor or recipe instead of guessing.`,
      );
    } else if (listing.unitBuy < cost - 1e-9) {
      const bundleCost = cost * listing.count;
      const proposedBuy = Math.max(listing.buyPrice + 1, Math.ceil(bundleCost - 1e-9));
      const finding = addFinding(
        "economy",
        "error",
        "BUY_BELOW_COST",
        loc,
        `Shop '${listing.shopId}' sells '${listing.itemId}' at ${fmt(listing.unitBuy)}/unit (buyPrice ${listing.buyPrice}), below computed cost ${fmt(cost)}/unit.`,
        [listing.buyPrice, cost],
      );
      addProposal(
        finding,
        `Raise buyPrice of '${listing.itemId}' in '${listing.shopId}' from ${listing.buyPrice} to ${proposedBuy} (ceil of computed cost ${fmt(bundleCost)} for ${listing.count}).`,
        `${loc}.buyPrice`,
        listing.buyPrice,
        proposedBuy,
      );
    }
  }

  // Price anchor vs recipe cost mismatch.
  for (const itemId of Object.keys(anchors).sort()) {
    const anchor = anchors[itemId];
    if (typeof anchor !== "number" || !Number.isFinite(anchor)) continue;
    const recipeCost = recipeCostIgnoringAnchor(itemId);
    if (recipeCost === undefined || !Number.isFinite(recipeCost)) continue;
    if (Math.abs(anchor - recipeCost) <= 1e-9) continue;
    const location = `recipes.prices["${itemId}"]`;
    const finding = addFinding(
      "economy",
      "warning",
      "PRICE_ANCHOR_MISMATCH",
      location,
      `Price anchor for '${itemId}' is ${fmt(anchor)} but recipe cost resolves to ${fmt(recipeCost)}.`,
      [anchor, recipeCost],
    );
    if (anchor < recipeCost - 1e-9) {
      const proposedAnchor = Math.ceil(recipeCost - 1e-9);
      addProposal(
        finding,
        `Raise price anchor for '${itemId}' from ${fmt(anchor)} to ${proposedAnchor} (ceil of recipe cost ${fmt(recipeCost)}).`,
        location,
        anchor,
        proposedAnchor,
      );
    }
  }

  // Cross-shop arbitrage: buy at A <= sell at B (A !== B).
  const arbSeen = new Set<string>();
  for (const buyer of listings) {
    for (const seller of listings) {
      if (buyer.itemId !== seller.itemId) continue;
      if (buyer.shopId === seller.shopId) continue;
      if (!seller.shopAllowSell || seller.unitSell === undefined || seller.unitSell <= 0) continue;
      if (buyer.unitBuy > seller.unitSell + 1e-9) continue;
      const key = `${buyer.shopId}->${seller.shopId}:${buyer.itemId}`;
      if (arbSeen.has(key)) continue;
      arbSeen.add(key);
      const profit = seller.unitSell - buyer.unitBuy;
      addFinding(
        "economy",
        "error",
        "CROSS_SHOP_ARBITRAGE",
        `shops.shops[id=${seller.shopId}].items[id=${seller.itemKey}]`,
        `Buy '${buyer.itemId}' at '${buyer.shopId}' for ${fmt(buyer.unitBuy)}/unit and sell at '${seller.shopId}' for ${fmt(seller.unitSell)}/unit (profit ${fmt(profit)}/unit).`,
        [buyer.shopId, seller.shopId, buyer.itemId],
      );
    }
  }

  // Sell ratios and stock limits.
  for (const shop of pack.shops?.shops ?? []) {
    const loc = `shops.shops[id=${shop.id}]`;
    if (shop.allowSell && shop.defaultSellRatio > 0.5 + 1e-9) {
      const finding = addFinding(
        "economy",
        "warning",
        "SELL_RATIO_HIGH",
        loc,
        `Shop '${shop.id}' defaultSellRatio is ${fmt(shop.defaultSellRatio)}; selling above half of buy price invites buy/sell loops.`,
        [shop.defaultSellRatio],
      );
      addProposal(
        finding,
        `Lower defaultSellRatio of shop '${shop.id}' from ${fmt(shop.defaultSellRatio)} to ${DEFAULT_SELL_RATIO}.`,
        `${loc}.defaultSellRatio`,
        shop.defaultSellRatio,
        DEFAULT_SELL_RATIO,
      );
    }
    for (const item of shop.items) {
      if (item.buyPrice === 0 && item.maxStockPerPlayer === undefined) {
        addFinding(
          "economy",
          "warning",
          "STOCK_LIMIT_MISSING",
          `${loc}.items[id=${item.id}]`,
          `Shop '${shop.id}' item '${item.id}' (${item.itemId}) is free with no maxStockPerPlayer; players can take unlimited copies.`,
        );
      }
    }
  }

  // Starting balance vs cheapest shop price.
  const startingBalance = pack.shops?.currency.startingBalance;
  if (pack.shops && startingBalance !== undefined && listings.length > 0) {
    const cheapest = Math.min(...listings.map((l) => l.unitBuy));
    if (startingBalance < cheapest - 1e-9) {
      addFinding(
        "economy",
        "warning",
        "STARTING_BALANCE_LOW",
        "shops.currency.startingBalance",
        `Starting balance ${startingBalance} cannot afford the cheapest shop item (${fmt(cheapest)}/unit).`,
        [startingBalance, cheapest],
      );
    }
  }

  // Reward budgets and money loops from outcome/entry actions.
  let totalCurrencyGrant = 0;
  const actionGroups: Array<{ loc: string; nodeId: string; outcomeId: string | null; actions: StoryPack["plot"]["nodes"][number]["entryActions"] }> = [];
  for (const node of pack.plot.nodes) {
    if (node.entryActions.length > 0) {
      actionGroups.push({
        loc: `plot.nodes[id=${node.id}].entryActions`,
        nodeId: node.id,
        outcomeId: null,
        actions: node.entryActions,
      });
    }
    for (const outcome of node.outcomes) {
      if (outcome.actions.length > 0) {
        actionGroups.push({
          loc: `plot.nodes[id=${node.id}].outcomes[id=${outcome.id}].actions`,
          nodeId: node.id,
          outcomeId: outcome.id,
          actions: outcome.actions,
        });
      }
    }
  }
  for (const group of actionGroups) {
    group.actions.forEach((action, index) => {
      const loc = `${group.loc}[${index}]`;
      if (action.capability === "econ:grant_currency") {
        const amount = Number(action.params.amount ?? 0);
        if (!Number.isFinite(amount)) return;
        if (amount > 0) totalCurrencyGrant += amount;
        if (amount > budgets.maxCurrencyGrantPerBeat) {
          const finding = addFinding(
            "economy",
            "error",
            "REWARD_EXCEEDS_BUDGET",
            loc,
            `Action grants ${fmt(amount)} currency, above maxCurrencyGrantPerBeat (${budgets.maxCurrencyGrantPerBeat}).`,
            [amount, budgets.maxCurrencyGrantPerBeat],
          );
          addProposal(
            finding,
            `Lower currency grant from ${fmt(amount)} to the beat budget ${budgets.maxCurrencyGrantPerBeat}.`,
            `${loc}.params.amount`,
            amount,
            budgets.maxCurrencyGrantPerBeat,
          );
        }
      }
      if (action.capability === "core:item_grant") {
        const itemId =
          typeof action.params.itemId === "string"
            ? action.params.itemId
            : typeof action.params.item === "string"
              ? action.params.item
              : undefined;
        const count = Number(action.params.count ?? 1);
        if (Number.isFinite(count) && count > budgets.maxItemGrantsPerBeat) {
          const finding = addFinding(
            "economy",
            "error",
            "REWARD_EXCEEDS_BUDGET",
            loc,
            `Action grants ${fmt(count)} items, above maxItemGrantsPerBeat (${budgets.maxItemGrantsPerBeat}).`,
            [count, budgets.maxItemGrantsPerBeat],
          );
          addProposal(
            finding,
            `Lower item grant count from ${fmt(count)} to the beat budget ${budgets.maxItemGrantsPerBeat}.`,
            `${loc}.params.count`,
            count,
            budgets.maxItemGrantsPerBeat,
          );
        }
        if (itemId && sellable.has(itemId)) {
          const best = [...sellable.get(itemId)!].sort((a, b) =>
            b.unitSell !== a.unitSell ? b.unitSell - a.unitSell : a.shopId.localeCompare(b.shopId),
          )[0]!;
          addFinding(
            "economy",
            "error",
            "FREE_MONEY_LOOP",
            loc,
            `Action grants '${itemId}' which can be sold at shop '${best.shopId}' for ${fmt(best.unitSell)}/unit; grants convert into currency.`,
          );
        }
      }
    });
  }
  if (totalCurrencyGrant > budgets.maxCurrencyGrantPerCampaign) {
    addFinding(
      "economy",
      "error",
      "CAMPAIGN_REWARD_BUDGET",
      "bounds.capabilities.budgets.maxCurrencyGrantPerCampaign",
      `Total authored currency grants (${fmt(totalCurrencyGrant)}) exceed maxCurrencyGrantPerCampaign (${budgets.maxCurrencyGrantPerCampaign}).`,
      [totalCurrencyGrant, budgets.maxCurrencyGrantPerCampaign],
    );
  }

  // -------------------------------------------------------------------------
  // Progression pacing — beats/objectives, act distribution, graph health
  // -------------------------------------------------------------------------
  const nodes = pack.plot.nodes;
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const objectivesByNode: Record<string, number> = {};
  let objectivesTotal = 0;
  for (const node of nodes) {
    const count = node.objectives.length;
    objectivesByNode[node.id] = count;
    objectivesTotal += count;
    const loc = `plot.nodes[id=${node.id}]`;
    if (count === 0 && !node.isEnding) {
      addFinding(
        "pacing",
        "warning",
        "PACING_NO_OBJECTIVES",
        loc,
        `Plot node '${node.id}' has no objectives; pacing beat is undefined.`,
      );
    }
    if (count > MAX_OBJECTIVES_PER_NODE) {
      addFinding(
        "pacing",
        "warning",
        "PACING_OBJECTIVES_HEAVY",
        loc,
        `Plot node '${node.id}' has ${count} objectives (recommended <= ${MAX_OBJECTIVES_PER_NODE}).`,
      );
    }
    const hasOutgoing = node.outcomes.some((o) => o.nextNodeIds.length > 0);
    if (!node.isEnding && (!hasOutgoing || node.outcomes.length === 0)) {
      addFinding(
        "pacing",
        "warning",
        "PACING_DEAD_END_NODE",
        loc,
        `Non-ending plot node '${node.id}' has no outcomes leading to another node.`,
      );
    }
  }
  if (nodes.length > 0 && objectivesTotal > nodes.length * MAX_OBJECTIVES_PER_NODE) {
    addFinding(
      "pacing",
      "warning",
      "PACING_TOTAL_OBJECTIVES_HIGH",
      "plot.nodes",
      `Total objectives (${objectivesTotal}) exceed ${MAX_OBJECTIVES_PER_NODE} per node across ${nodes.length} nodes.`,
    );
  }

  // Reachability from entry node.
  const reachable = new Set<string>();
  const queue: string[] = [];
  if (nodeMap.has(pack.manifest.entryNodeId)) {
    reachable.add(pack.manifest.entryNodeId);
    queue.push(pack.manifest.entryNodeId);
  }
  while (queue.length > 0) {
    const id = queue.shift()!;
    const node = nodeMap.get(id);
    if (!node) continue;
    for (const outcome of node.outcomes) {
      for (const nextId of outcome.nextNodeIds) {
        if (nodeMap.has(nextId) && !reachable.has(nextId)) {
          reachable.add(nextId);
          queue.push(nextId);
        }
      }
    }
  }
  for (const node of nodes) {
    if (!reachable.has(node.id)) {
      addFinding(
        "pacing",
        "warning",
        "PACING_UNREACHABLE_NODE",
        `plot.nodes[id=${node.id}]`,
        `Plot node '${node.id}' is unreachable from entryNodeId '${pack.manifest.entryNodeId}'.`,
      );
    }
  }

  // Act distribution: missing acts + dominant act.
  const acts = [...new Set(nodes.map((n) => n.act))].sort((a, b) => a - b);
  const maxAct = acts.length > 0 ? Math.max(...acts) : 0;
  if (acts.length > 0) {
    const actSet = new Set(acts);
    if (maxAct <= 1000) {
      for (let act = 1; act <= maxAct; act++) {
        if (!actSet.has(act)) {
          addFinding(
            "pacing",
            "warning",
            "PACING_ACT_GAP",
            "plot.acts",
            `Act ${act} has no plot nodes while act ${maxAct} is used.`,
            [act],
          );
        }
      }
    }
    if (nodes.length >= 4) {
      for (const act of acts) {
        const count = nodes.filter((n) => n.act === act).length;
        if (count / nodes.length > 0.6) {
          addFinding(
            "pacing",
            "warning",
            "PACING_ACT_DOMINANT",
            "plot.acts",
            `Act ${act} holds ${count}/${nodes.length} plot nodes; act pacing is lopsided.`,
            [act, count],
          );
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Trainer / combat scaling
  // -------------------------------------------------------------------------
  const maxPokemonLevel = budgets.maxPokemonLevel;
  for (const cast of pack.cast) {
    const profile = cast.trainerProfile;
    if (!profile) continue;
    const loc = `cast[id=${cast.id}].trainerProfile`;
    let baseLevel = profile.baseLevel;
    let levelOffset = profile.levelOffset;
    if (baseLevel < 1 || baseLevel > maxPokemonLevel) {
      const targetBase = clamp(baseLevel, 1, maxPokemonLevel);
      const finding = addFinding(
        "trainer",
        "error",
        "TRAINER_BASE_LEVEL_OUT_OF_BOUNDS",
        loc,
        `Trainer '${cast.id}' baseLevel ${baseLevel} is outside 1..maxPokemonLevel (${maxPokemonLevel}).`,
        [baseLevel, maxPokemonLevel],
      );
      addProposal(
        finding,
        `Clamp trainer '${cast.id}' baseLevel from ${baseLevel} to ${targetBase}.`,
        `${loc}.baseLevel`,
        baseLevel,
        targetBase,
      );
      baseLevel = targetBase;
    }
    let effective = baseLevel + levelOffset;
    if (effective > maxPokemonLevel) {
      const targetOffset = maxPokemonLevel - baseLevel;
      const finding = addFinding(
        "trainer",
        "error",
        "TRAINER_LEVEL_OVER_CAP",
        loc,
        `Trainer '${cast.id}' effective level ${effective} (baseLevel ${baseLevel} + levelOffset ${levelOffset}) exceeds maxPokemonLevel ${maxPokemonLevel}.`,
        [baseLevel, levelOffset, maxPokemonLevel],
      );
      if (targetOffset !== levelOffset) {
        addProposal(
          finding,
          `Clamp trainer '${cast.id}' levelOffset from ${levelOffset} to ${targetOffset} (maxPokemonLevel ${maxPokemonLevel} - baseLevel ${baseLevel}).`,
          `${loc}.levelOffset`,
          levelOffset,
          targetOffset,
        );
      }
    } else if (effective < 1) {
      const targetOffset = clamp(1 - baseLevel, -10, 15);
      const finding = addFinding(
        "trainer",
        "error",
        "TRAINER_LEVEL_BELOW_MIN",
        loc,
        `Trainer '${cast.id}' effective level ${effective} (baseLevel ${baseLevel} + levelOffset ${levelOffset}) is non-positive.`,
        [baseLevel, levelOffset],
      );
      if (targetOffset !== levelOffset) {
        addProposal(
          finding,
          `Clamp trainer '${cast.id}' levelOffset from ${levelOffset} to ${targetOffset}.`,
          `${loc}.levelOffset`,
          levelOffset,
          targetOffset,
        );
      }
    }
    profile.roster.forEach((slot, index) => {
      if (slot.level === undefined) return;
      if (slot.level < 1 || slot.level > maxPokemonLevel) {
        const target = clamp(slot.level, 1, maxPokemonLevel);
        const slotLoc = `${loc}.roster[${index}].level`;
        const finding = addFinding(
          "trainer",
          "error",
          "TRAINER_ROSTER_LEVEL_OUT_OF_BOUNDS",
          slotLoc,
          `Trainer '${cast.id}' roster slot '${slot.species}' level ${slot.level} is outside 1..maxPokemonLevel (${maxPokemonLevel}).`,
          [slot.species, slot.level, maxPokemonLevel],
        );
        addProposal(
          finding,
          `Clamp trainer '${cast.id}' roster species '${slot.species}' level from ${slot.level} to ${target}.`,
          slotLoc,
          slot.level,
          target,
        );
      }
    });
  }

  // -------------------------------------------------------------------------
  // Loot / drop rates
  // -------------------------------------------------------------------------
  for (const table of knowledge.lootTables) {
    const loc = `loot.${table.id}`;
    let validEntries = 0;
    let malformed = 0;
    table.pools.forEach((pool, poolIndex) => {
      for (const entry of pool.entries) {
        if (!entry.item) {
          malformed++;
          addFinding(
            "loot",
            "warning",
            "LOOT_MALFORMED_ENTRY",
            `${loc}.pools[${poolIndex}]`,
            `Loot table '${table.id}' pool ${poolIndex} has an entry without an item reference.`,
            [poolIndex],
          );
          continue;
        }
        if (!Number.isFinite(entry.weight) || entry.weight <= 0) {
          malformed++;
          addFinding(
            "loot",
            "warning",
            "LOOT_MALFORMED_ENTRY",
            `${loc}.${entry.item}`,
            `Loot table '${table.id}' entry '${entry.item}' has a non-positive weight (${entry.weight}).`,
            [entry.item, entry.weight],
          );
          continue;
        }
        validEntries++;
      }
    });
    if (table.pools.length === 0 || validEntries === 0) {
      addFinding(
        "loot",
        "warning",
        "LOOT_EMPTY_TABLE",
        loc,
        `Loot table '${table.id}' has no usable pools/entries${malformed > 0 ? ` (${malformed} malformed)` : ""}.`,
      );
      continue;
    }
    const chances = expectedLootChances(table);
    for (const itemId of Object.keys(chances).sort()) {
      const chance = chances[itemId]!;
      if (chance > NEAR_CERTAIN_THRESHOLD) {
        addFinding(
          "loot",
          "warning",
          "LOOT_DROP_NEAR_CERTAIN",
          `${loc}.${itemId}`,
          `Loot table '${table.id}' drops '${itemId}' with expected chance ${fmt(chance)} (> ${NEAR_CERTAIN_THRESHOLD}).`,
          [itemId, Math.round(chance * 1000) / 1000],
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Spawn densities
  // -------------------------------------------------------------------------
  if (pack.map) {
    const maxActive = pack.map.npcSpawning.maxActivePerZone;
    const rules = pack.map.npcSpawning.zoneRules;
    const seenZones = new Set<string>();
    const ruleZones = new Set<string>();
    for (const rule of rules) {
      const loc = `map.npcSpawning.zoneRules[zoneId=${rule.zoneId}]`;
      if (seenZones.has(rule.zoneId)) {
        addFinding(
          "spawn",
          "warning",
          "SPAWN_DUPLICATE_ZONE_RULE",
          loc,
          `Zone '${rule.zoneId}' has more than one NPC spawn rule.`,
        );
      }
      seenZones.add(rule.zoneId);
      ruleZones.add(rule.zoneId);
      if (rule.maxNpcs !== undefined && rule.maxNpcs > maxActive) {
        const finding = addFinding(
          "spawn",
          "warning",
          "SPAWN_RULE_EXCEEDS_ZONE_CAP",
          loc,
          `Zone rule for '${rule.zoneId}' allows ${rule.maxNpcs} NPCs, above maxActivePerZone (${maxActive}).`,
          [rule.maxNpcs, maxActive],
        );
        addProposal(
          finding,
          `Clamp zone rule '${rule.zoneId}' maxNpcs from ${rule.maxNpcs} to maxActivePerZone ${maxActive}.`,
          `${loc}.maxNpcs`,
          rule.maxNpcs,
          maxActive,
        );
      }
      const castInZone = pack.cast.filter((c) => c.homeZoneId === rule.zoneId).length;
      const cap = rule.maxNpcs ?? maxActive;
      if (castInZone > cap) {
        addFinding(
          "spawn",
          "warning",
          "SPAWN_CAST_EXCEEDS_RULE",
          loc,
          `Zone '${rule.zoneId}' has ${castInZone} cast members but its spawn cap is ${cap}.`,
          [castInZone, cap],
        );
      }
    }
    for (const cast of pack.cast) {
      if (!ruleZones.has(cast.homeZoneId)) {
        addFinding(
          "spawn",
          "warning",
          "SPAWN_ZONE_NO_RULE",
          `cast[id=${cast.id}]`,
          `Cast member '${cast.id}' lives in zone '${cast.homeZoneId}' which has no NPC spawn rule.`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Sort, summarize
  // -------------------------------------------------------------------------
  const findings = [...findingMap.values()].sort(
    (a, b) =>
      a.category.localeCompare(b.category) ||
      a.code.localeCompare(b.code) ||
      (a.location ?? "").localeCompare(b.location ?? "") ||
      a.id.localeCompare(b.id),
  );
  const proposals = [...proposalMap.values()].sort(
    (a, b) =>
      a.category.localeCompare(b.category) ||
      a.path.localeCompare(b.path) ||
      a.id.localeCompare(b.id),
  );

  const findingsByCategory = emptyCategoryCounts();
  for (const finding of findings) findingsByCategory[finding.category]++;
  const proposalsByCategory = emptyCategoryCounts();
  for (const proposal of proposals) proposalsByCategory[proposal.category]++;

  const usedCategories = BALANCE_CATEGORIES.filter(
    (category) => findingsByCategory[category] > 0 || proposalsByCategory[category] > 0,
  );

  return {
    summary: {
      packId: pack.manifest.id,
      findings: {
        total: findings.length,
        errors: findings.filter((f) => f.severity === "error").length,
        warnings: findings.filter((f) => f.severity === "warning").length,
        infos: findings.filter((f) => f.severity === "info").length,
        byCategory: findingsByCategory,
      },
      proposals: {
        total: proposals.length,
        byCategory: proposalsByCategory,
      },
      categories: usedCategories,
      pacing: {
        nodes: nodes.length,
        acts: acts.length,
        objectivesTotal,
        objectivesByNode,
      },
      inputs: {
        itemIds: knowledge.itemIds.length,
        recipes: knowledge.recipes.length,
        lootTables: knowledge.lootTables.length,
        unknownItems: knowledge.unknownItems,
        provenance: knowledge.provenance,
        warnings: inputs.warnings,
      },
    },
    findings,
    proposals,
  };
}
