import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type {
  ActionSpec,
  PlotNode,
  Predicate,
  RecipeDef,
  StoryPack,
} from "../schema/story-pack.js";
import { CORE_CAPABILITIES } from "../schema/protocol.js";
import { buildMacroMessages, buildMicroBaseMessages, type PromptCapability } from "../llm/prompts.js";
import { isCapabilityAllowed } from "../engine/patterns.js";
import { parseKubejsServerScripts, type KubejsParseResult } from "../tools/kubejs-parse.js";
import type { NpcStateRow, PlayerThreadRow } from "../memory/database.js";

export type AuditSeverity = "error" | "warning";

export interface AuditFinding {
  severity: AuditSeverity;
  code: string;
  location: string;
  message: string;
}

export interface PromptTokenEstimate {
  macro: number;
  micro: number;
  total: number;
  threshold: number;
}

export interface PackAuditReport {
  packId: string;
  findings: AuditFinding[];
  summary: {
    errors: number;
    warnings: number;
    ignored: number;
  };
  costs: {
    known: string[];
    unknown: string[];
  };
  promptTokens: PromptTokenEstimate;
}

export interface PackAuditOptions {
  /** Optional kubejs root (or server_scripts dir) to include in the cost graph. */
  kubejsDir?: string;
  /** Optional pre-parsed KubeJS result (tests). */
  kubejs?: KubejsParseResult;
}

const KNOWN_PROVIDER_NAMESPACES = new Set([
  "core",
  "cobblemon",
  "shop",
  "econ",
  "fe",
  "mek",
  "irons",
  "ars",
  "ae2",
  "fd",
  "waystones",
  "kjs",
]);

const PROMPT_TOKEN_BUDGET = 4000;

interface CostRecipe {
  resultItem: string;
  resultCount: number;
  inputs: string[];
}

function buildCostRecipes(pack: StoryPack, parsed?: KubejsParseResult): Map<string, CostRecipe[]> {
  const defs = new Map<string, CostRecipe[]>();
  const add = (recipe: CostRecipe): void => {
    if (!recipe.resultItem || recipe.inputs.length === 0) return;
    const list = defs.get(recipe.resultItem) ?? [];
    list.push(recipe);
    defs.set(recipe.resultItem, list);
  };

  for (const recipe of pack.recipes?.recipes ?? []) {
    const inputs = recipeInputs(recipe);
    if (!inputs) continue;
    add({
      resultItem: recipe.result.item,
      resultCount: recipe.result.count ?? 1,
      inputs,
    });
  }

  for (const recipe of parsed?.recipes ?? []) {
    if (!recipe.result || recipe.kind === "custom") continue;
    let inputs: string[] | null = null;
    if (recipe.kind === "shaped") {
      inputs = shapedInputs(recipe.pattern ?? [], recipe.key ?? {});
    } else if (recipe.kind === "shapeless") {
      inputs = recipe.ingredients ?? null;
    } else if (recipe.kind === "smelting") {
      inputs = recipe.ingredient ? [recipe.ingredient] : null;
    } else if (recipe.kind === "smithing") {
      inputs = [recipe.template, recipe.base, recipe.addition].filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      );
    }
    if (!inputs) continue;
    add({ resultItem: recipe.result.item, resultCount: recipe.result.count ?? 1, inputs });
  }

  return defs;
}

function shapedInputs(pattern: string[], key: Record<string, string>): string[] | null {
  const inputs: string[] = [];
  for (const row of pattern) {
    for (const ch of row) {
      if (ch === " ") continue;
      const item = key[ch];
      if (!item) return null;
      inputs.push(item);
    }
  }
  return inputs.length > 0 ? inputs : null;
}

function recipeInputs(recipe: RecipeDef): string[] | null {
  switch (recipe.type) {
    case "shaped":
      return shapedInputs(recipe.pattern ?? [], recipe.key ?? {});
    case "shapeless":
      return recipe.ingredients && recipe.ingredients.length > 0 ? recipe.ingredients : null;
    case "smelting":
      return recipe.ingredient ? [recipe.ingredient] : null;
    case "smithing": {
      const inputs = [recipe.template, recipe.base, recipe.addition].filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      );
      return inputs.length > 0 ? inputs : null;
    }
    case "custom":
      return null;
  }
}

function createCostResolver(
  anchors: Record<string, number>,
  defs: Map<string, CostRecipe[]>,
): (item: string) => number | undefined {
  const memo = new Map<string, number | undefined>();
  const visiting = new Set<string>();
  const resolve = (item: string): number | undefined => {
    if (Object.prototype.hasOwnProperty.call(anchors, item)) {
      const anchor = anchors[item];
      if (typeof anchor === "number" && Number.isFinite(anchor)) return anchor;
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
      const unitCost = total / Math.max(1, def.resultCount);
      if (best === undefined || unitCost < best) best = unitCost;
    }
    visiting.delete(item);
    memo.set(item, best);
    return best;
  };
  return resolve;
}

function collectPredicateKeys(pred: unknown, out: Set<string>): void {
  if (!pred || typeof pred !== "object") return;
  if (Array.isArray(pred)) {
    for (const item of pred) collectPredicateKeys(item, out);
    return;
  }
  const obj = pred as Record<string, unknown>;
  if (obj.fact && typeof obj.fact === "object") {
    const fact = obj.fact as Record<string, unknown>;
    if (typeof fact.key === "string") out.add(fact.key);
  }
  for (const value of Object.values(obj)) collectPredicateKeys(value, out);
}

function actionLocations(node: PlotNode): Array<{ location: string; actions: ActionSpec[] }> {
  const groups: Array<{ location: string; actions: ActionSpec[] }> = [];
  if (node.entryActions.length > 0) {
    groups.push({ location: `plot.${node.id}.entryActions`, actions: node.entryActions });
  }
  for (const outcome of node.outcomes) {
    if (outcome.actions.length > 0) {
      groups.push({ location: `plot.${node.id}.${outcome.id}.actions`, actions: outcome.actions });
    }
  }
  return groups;
}

function namespaceOf(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed || trimmed === "*") return null;
  const colon = trimmed.indexOf(":");
  const ns = colon >= 0 ? trimmed.slice(0, colon) : trimmed.replace(/\*+$/, "");
  if (!ns || ns === "*") return null;
  return ns;
}

function estimatePromptTokens(pack: StoryPack): PromptTokenEstimate {
  const cast = pack.cast[0];
  const node = pack.plot.nodes.find((n) => n.id === pack.manifest.entryNodeId) ?? pack.plot.nodes[0];
  if (!cast || !node) {
    return { macro: 0, micro: 0, total: 0, threshold: PROMPT_TOKEN_BUDGET };
  }

  const { allowlist, denylist } = pack.bounds.capabilities;
  const capabilities: PromptCapability[] = CORE_CAPABILITIES.filter((cap) =>
    isCapabilityAllowed(cap.id, allowlist, denylist),
  ).map((cap) => ({
    id: cap.id,
    description: cap.description,
    parameters: cap.parameters,
    ...(cap.whenToUse ? { whenToUse: cap.whenToUse } : {}),
    ...(cap.requires ? { requires: cap.requires as string[] } : {}),
  }));

  const npcState: NpcStateRow = {
    npcId: cast.id,
    zoneId: cast.homeZoneId,
    movementMode: cast.movementMode,
    agenda: cast.agenda,
    mood: "calm",
    beliefs: [],
    relationships: {},
    updatedAt: 0,
  };
  const player: PlayerThreadRow = {
    playerId: "probe-player",
    name: "Traveller",
    zoneId: cast.homeZoneId,
    party: [],
    pokedexSeen: 0,
    pokedexCaught: 0,
    tags: [],
    clues: [],
    badges: [],
    advancements: [],
    craftHistory: [],
    stats: {},
    updatedAt: 0,
  };

  const macro = buildMacroMessages({
    pack,
    act: node.act,
    trigger: `probe:${node.id}`,
    activeNodes: [node],
    completedNodeIds: [],
    worldFacts: [],
    npcs: [npcState],
    players: [player],
    chronicle: [],
    capabilities,
  });
  const micro = buildMicroBaseMessages({
    pack,
    npcSpec: cast,
    npcState,
    player,
    activeNodes: [node],
    inputKind: "interact",
    playerInput: "Hello",
    npcMemory: [],
    chronicle: [],
    worldFacts: [],
    capabilities,
    relationship: 0,
    offeredLeads: pack.leads
      .filter((lead) => lead.actorId === cast.id)
      .map((lead) => ({ id: lead.id, title: lead.title })),
    partyStatus: "unknown",
  });

  const macroTokens = Math.ceil((macro.system.length + macro.user.length) / 4);
  const microTokens = Math.ceil((micro.system.length + micro.user.length) / 4);
  return {
    macro: macroTokens,
    micro: microTokens,
    total: macroTokens + microTokens,
    threshold: PROMPT_TOKEN_BUDGET,
  };
}

function ignoredByManifest(pack: StoryPack, finding: AuditFinding): boolean {
  const ignores = pack.manifest.audit?.ignore ?? [];
  return ignores.some((ignore) => {
    if (ignore.code !== finding.code) return false;
    if (!ignore.path) return true;
    const path = ignore.path;
    return (
      finding.location === path ||
      finding.location.startsWith(`${path}.`) ||
      finding.location.startsWith(`${path}/`)
    );
  });
}

/** Static pack audit: money, facts/plot, and LLM prompt surface. */
export function auditStoryPack(pack: StoryPack, options: PackAuditOptions = {}): PackAuditReport {
  const findings: AuditFinding[] = [];
  const parsed = options.kubejs ?? (options.kubejsDir ? parseKubejsServerScripts(options.kubejsDir) : undefined);
  for (const warning of parsed?.warnings ?? []) {
    findings.push({
      severity: "warning",
      code: "KUBEJS_PARSE_WARNING",
      location: warning.file ? `${warning.file}${warning.line ? `:${warning.line}` : ""}` : "kubejs",
      message: warning.message,
    });
  }

  const anchors = pack.recipes?.prices ?? {};
  const costDefs = buildCostRecipes(pack, parsed);
  const resolveCost = createCostResolver(anchors, costDefs);

  // --- Money: shops, arbitrage, cost graph ---
  const listings: Array<{
    shopId: string;
    shopAllowSell: boolean;
    itemId: string;
    itemKey: string;
    count: number;
    unitBuy: number;
    unitSell: number | undefined;
  }> = [];
  const sellableItems = new Map<string, Array<{ shopId: string; unitSell: number }>>();

  for (const shop of pack.shops?.shops ?? []) {
    for (const item of shop.items) {
      const listing = {
        shopId: shop.id,
        shopAllowSell: shop.allowSell,
        itemId: item.itemId,
        itemKey: item.id,
        count: Math.max(1, item.count),
        unitBuy: item.buyPrice / Math.max(1, item.count),
        unitSell: item.sellPrice !== undefined ? item.sellPrice / Math.max(1, item.count) : undefined,
      };
      listings.push(listing);
      if (shop.allowSell && item.sellPrice !== undefined && item.sellPrice > 0) {
        const sells = sellableItems.get(item.itemId) ?? [];
        sells.push({ shopId: shop.id, unitSell: listing.unitSell! });
        sellableItems.set(item.itemId, sells);
      }
    }
  }

  // Cross-shop arbitrage: buy in shop A <= sell in shop B (A !== B).
  const arbitragePairs = new Set<string>();
  for (const buyer of listings) {
    for (const seller of listings) {
      if (buyer.itemId !== seller.itemId) continue;
      if (buyer.shopId === seller.shopId) continue;
      if (!seller.shopAllowSell || seller.unitSell === undefined || seller.unitSell <= 0) continue;
      if (buyer.unitBuy > seller.unitSell + 1e-9) continue;
      const key = `${buyer.shopId}->${seller.shopId}:${buyer.itemId}`;
      if (arbitragePairs.has(key)) continue;
      arbitragePairs.add(key);
      const profit = seller.unitSell - buyer.unitBuy;
      findings.push({
        severity: "warning",
        code: "SHOP_CROSS_ARBITRAGE",
        location: `shops.${seller.shopId}.${seller.itemKey}`,
        message: `Buy '${buyer.itemId}' at shop '${buyer.shopId}' for ${buyer.unitBuy}/unit and sell at '${seller.shopId}' for ${seller.unitSell}/unit (profit ${profit}/unit).`,
      });
    }
  }

  // Price vs recipe cost.
  const moneyItemIds = new Set<string>();
  for (const listing of listings) moneyItemIds.add(listing.itemId);
  for (const recipe of pack.recipes?.recipes ?? []) moneyItemIds.add(recipe.result.item);
  for (const recipe of parsed?.recipes ?? []) if (recipe.result) moneyItemIds.add(recipe.result.item);
  for (const item of Object.keys(anchors)) moneyItemIds.add(item);
  const knownCosts: string[] = [];
  const unknownCosts: string[] = [];
  for (const itemId of [...moneyItemIds].sort()) {
    if (resolveCost(itemId) === undefined) unknownCosts.push(itemId);
    else knownCosts.push(itemId);
  }

  for (const listing of listings) {
    const cost = resolveCost(listing.itemId);
    if (cost === undefined) continue;
    const loc = `shops.${listing.shopId}.${listing.itemKey}`;
    if (listing.unitBuy < cost - 1e-9) {
      findings.push({
        severity: "warning",
        code: "PRICE_BELOW_COST",
        location: loc,
        message: `Shop '${listing.shopId}' sells '${listing.itemId}' at ${listing.unitBuy}/unit, below its cost ${cost}/unit (loss per sale).`,
      });
    }
    if (
      listing.shopAllowSell &&
      listing.unitSell !== undefined &&
      listing.unitSell > 0 &&
      listing.unitSell >= cost - 1e-9
    ) {
      findings.push({
        severity: "error",
        code: "PRICE_ABOVE_COST",
        location: loc,
        message: `Shop '${listing.shopId}' buys '${listing.itemId}' at ${listing.unitSell}/unit, at or above its cost ${cost}/unit (craft-and-sell profit loop).`,
      });
    }
  }

  // --- Facts/plot: free money loop + reward budgets ---
  const budgets = pack.bounds.capabilities.budgets;
  for (const node of pack.plot.nodes) {
    for (const outcome of node.outcomes) {
      for (const action of outcome.actions) {
        const loc = `plot.${node.id}.${outcome.id}.actions`;
        if (action.capability === "core:item_grant") {
          const itemId =
            typeof action.params.itemId === "string"
              ? action.params.itemId
              : typeof action.params.item === "string"
                ? action.params.item
                : undefined;
          const count = Number(action.params.count ?? 1);
          if (itemId) {
            const sells = sellableItems.get(itemId);
            if (sells && sells.length > 0) {
              const best = sells.reduce((a, b) => (b.unitSell > a.unitSell ? b : a));
              findings.push({
                severity: "error",
                code: "FREE_MONEY_LOOP",
                location: loc,
                message: `Outcome grants '${itemId}' (x${Number.isFinite(count) ? count : 1}) which can be sold at shop '${best.shopId}' for ${best.unitSell}/unit; grants turn into currency.`,
              });
            }
          }
          if (Number.isFinite(count) && count > budgets.maxItemGrantsPerBeat) {
            findings.push({
              severity: "error",
              code: "REWARD_EXCEEDS_BUDGET",
              location: loc,
              message: `Outcome grants ${count} items, exceeding maxItemGrantsPerBeat (${budgets.maxItemGrantsPerBeat}).`,
            });
          }
        }
        if (action.capability === "econ:grant_currency") {
          const amount = Number(action.params.amount ?? 0);
          if (Number.isFinite(amount) && amount > budgets.maxCurrencyGrantPerBeat) {
            findings.push({
              severity: "error",
              code: "REWARD_EXCEEDS_BUDGET",
              location: loc,
              message: `Outcome grants ${amount} currency, exceeding maxCurrencyGrantPerBeat (${budgets.maxCurrencyGrantPerBeat}).`,
            });
          }
        }
      }
    }
  }

  // --- Facts/plot: dead facts ---
  const referencedKeys = new Set<string>();
  for (const node of pack.plot.nodes) {
    collectPredicateKeys(node.preconditions, referencedKeys);
    for (const outcome of node.outcomes) {
      collectPredicateKeys(outcome.condition, referencedKeys);
      for (const delta of outcome.stateDeltas) referencedKeys.add(delta.key);
    }
  }
  for (const lead of pack.leads) collectPredicateKeys(lead.requires as Predicate | undefined, referencedKeys);
  for (const shop of pack.shops?.shops ?? []) {
    for (const item of shop.items) collectPredicateKeys(item.unlockCondition, referencedKeys);
  }
  for (const recipe of pack.recipes?.recipes ?? []) collectPredicateKeys(recipe.unlock, referencedKeys);
  for (const binding of pack.bounds.events) {
    if (binding.set) referencedKeys.add(binding.set.key);
    if (binding.increment) referencedKeys.add(binding.increment.key);
  }
  for (const key of Object.keys(pack.bounds.statePolicy.declared)) {
    if (!referencedKeys.has(key)) {
      findings.push({
        severity: "warning",
        code: "DEAD_FACT",
        location: `bounds.statePolicy.declared.${key}`,
        message: `Declared state key '${key}' is never referenced by a predicate, stateDelta, event binding, shop unlockCondition or recipe unlock.`,
      });
    }
  }

  // --- Facts/plot: capability usage + namespace providers ---
  const usedNamespaces = new Set<string>(["core"]);
  for (const node of pack.plot.nodes) {
    for (const group of actionLocations(node)) {
      for (const action of group.actions) {
        const idx = action.capability.indexOf(":");
        usedNamespaces.add(idx >= 0 ? action.capability.slice(0, idx) : action.capability);
      }
    }
  }
  if ((pack.shops?.shops.length ?? 0) > 0) {
    usedNamespaces.add("shop");
    usedNamespaces.add("econ");
  }
  if (pack.cast.some((c) => Boolean(c.trainerProfile) || Boolean(c.extensions && "cobblemon" in c.extensions))) {
    usedNamespaces.add("cobblemon");
  }
  if ((pack.recipes?.stages?.length ?? 0) > 0) usedNamespaces.add("kjs");

  const flaggedUnused = new Set<string>();
  for (const entry of pack.bounds.capabilities.allowlist) {
    const ns = namespaceOf(entry);
    if (!ns || usedNamespaces.has(ns) || flaggedUnused.has(ns)) continue;
    flaggedUnused.add(ns);
    findings.push({
      severity: "warning",
      code: "CAPABILITY_UNUSED",
      location: "bounds.capabilities.allowlist",
      message: `Allowed namespace '${ns}' is never used by an action, cast, shop or recipe stage.`,
    });
  }

  const flaggedUnknown = new Set<string>();
  const checkNamespaceProvider = (entry: string, location: string): void => {
    const ns = namespaceOf(entry);
    if (!ns || KNOWN_PROVIDER_NAMESPACES.has(ns) || flaggedUnknown.has(ns)) return;
    flaggedUnknown.add(ns);
    findings.push({
      severity: "warning",
      code: "PACK_NAMESPACE_UNKNOWN",
      location,
      message: `Namespace '${ns}' is not provided by a known module (${[...KNOWN_PROVIDER_NAMESPACES].join(", ")}).`,
    });
  };
  for (const entry of pack.bounds.capabilities.allowlist) {
    checkNamespaceProvider(entry, "bounds.capabilities.allowlist");
  }
  for (const entry of pack.manifest.recommendedCapabilities) {
    checkNamespaceProvider(entry, "manifest.recommendedCapabilities");
  }

  // --- LLM surface ---
  const promptTokens = estimatePromptTokens(pack);
  if (promptTokens.total > promptTokens.threshold) {
    findings.push({
      severity: "warning",
      code: "PROMPT_TOKEN_ESTIMATE",
      location: "llm.prompts",
      message: `Estimated macro + micro prompt size is ${promptTokens.total} tokens (macro ${promptTokens.macro}, micro ${promptTokens.micro}), above the ${promptTokens.threshold}-token budget.`,
    });
  }

  // Suppress findings listed in manifest.audit.ignore.
  const kept: AuditFinding[] = [];
  let ignored = 0;
  for (const finding of findings) {
    if (ignoredByManifest(pack, finding)) ignored++;
    else kept.push(finding);
  }

  return {
    packId: pack.manifest.id,
    findings: kept,
    summary: {
      errors: kept.filter((f) => f.severity === "error").length,
      warnings: kept.filter((f) => f.severity === "warning").length,
      ignored,
    },
    costs: { known: knownCosts, unknown: unknownCosts },
    promptTokens,
  };
}

export function renderPackAuditText(report: PackAuditReport): string {
  const lines: string[] = [];
  const { errors, warnings, ignored } = report.summary;
  lines.push(`Pack audit: ${report.packId} — ${errors} error(s), ${warnings} warning(s)${ignored > 0 ? ` (${ignored} ignored)` : ""}`);
  if (report.findings.length === 0) {
    lines.push("No findings.");
  } else {
    for (const finding of report.findings) {
      lines.push(`  [${finding.severity.toUpperCase()}] ${finding.code} ${finding.location}: ${finding.message}`);
    }
  }
  lines.push(
    `Prompt tokens: macro=${report.promptTokens.macro} micro=${report.promptTokens.micro} total=${report.promptTokens.total} (budget ${report.promptTokens.threshold})`,
  );
  lines.push(
    `Costs: known=${report.costs.known.length}${report.costs.known.length > 0 ? ` (${report.costs.known.join(", ")})` : ""}, unknown=${report.costs.unknown.length}${report.costs.unknown.length > 0 ? ` (${report.costs.unknown.join(", ")})` : ""}`,
  );
  return lines.join("\n");
}

// --- World DB audit ---

export interface WorldAuditCase {
  caseId: string;
  lead: string | null;
  title: string | null;
  act: number | null;
  activeNodes: string[];
  completedNodes: string[];
  members: string[];
  open: boolean;
  createdAt: number;
  closedAt: number | null;
}

export interface UsageBreakdown {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface UsageTotals extends UsageBreakdown {
  okCalls: number;
  failedCalls: number;
  estimatedCalls: number;
}

export interface UsageReport {
  dbPath: string;
  day: string | null;
  totals: UsageTotals;
  byDay: Array<UsageBreakdown & { day: string }>;
  bySlot: Record<string, UsageBreakdown>;
  byPurpose: Record<string, { calls: number; totalTokens: number }>;
  byModel: Record<string, { calls: number; totalTokens: number }>;
  byPlayer: Array<UsageBreakdown & { playerId: string }>;
  blocks: Array<{ day: string; count: number }>;
}

export interface WorldAuditReport {
  dbPath: string;
  cases: WorldAuditCase[];
  players: number;
  chronicle: {
    total: number;
    byKind: Record<string, number>;
  };
  facts: {
    total: number;
    byKind: Record<string, number>;
    byScope: Record<string, number>;
  };
  shopTransactions: {
    count: number;
    parsed: number;
    totalValue: number;
    byAction: Record<string, number>;
  };
  budgetCounters: {
    present: boolean;
    rows: number;
    buckets: string[];
  };
  llmUsage: UsageReport;
}

function parseJsonArray(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? "[]")) as unknown;
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as Record<string, unknown> | undefined;
  return Boolean(row);
}

function buildUsageReport(db: DatabaseSync, dbPath: string, day?: string): UsageReport {
  const rows: Array<Record<string, unknown>> = [];
  if (tableExists(db, "llm_usage")) {
    const raw = day
      ? db.prepare("SELECT * FROM llm_usage WHERE day = ? ORDER BY id").all(day)
      : db.prepare("SELECT * FROM llm_usage ORDER BY id").all();
    rows.push(...(raw as Array<Record<string, unknown>>));
  }

  const totals: UsageTotals = {
    calls: 0,
    okCalls: 0,
    failedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCalls: 0,
  };
  const byDayMap = new Map<string, UsageBreakdown>();
  const bySlot: Record<string, UsageBreakdown> = {};
  const byPurpose: Record<string, { calls: number; totalTokens: number }> = {};
  const byModel: Record<string, { calls: number; totalTokens: number }> = {};
  const byPlayerMap = new Map<string, UsageBreakdown>();

  const bump = (target: UsageBreakdown, input: number, output: number, total: number): void => {
    target.calls += 1;
    target.inputTokens += input;
    target.outputTokens += output;
    target.totalTokens += total;
  };

  for (const raw of rows) {
    const rowDay = String(raw.day ?? "");
    const slot = String(raw.slot ?? "");
    const purpose = String(raw.purpose ?? "");
    const model = String(raw.model ?? "");
    const playerId = raw.player_id === null || raw.player_id === undefined ? null : String(raw.player_id);
    const input = Number(raw.input_tokens ?? 0);
    const output = Number(raw.output_tokens ?? 0);
    const total = Number(raw.total_tokens ?? 0);
    const estimated = Number(raw.estimated ?? 0) === 1;
    const ok = Number(raw.ok ?? 1) === 1;

    totals.calls += 1;
    if (ok) totals.okCalls += 1;
    else totals.failedCalls += 1;
    if (estimated) totals.estimatedCalls += 1;
    totals.inputTokens += input;
    totals.outputTokens += output;
    totals.totalTokens += total;

    let dayEntry = byDayMap.get(rowDay);
    if (!dayEntry) {
      dayEntry = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      byDayMap.set(rowDay, dayEntry);
    }
    bump(dayEntry, input, output, total);

    let slotEntry = bySlot[slot];
    if (!slotEntry) {
      slotEntry = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      bySlot[slot] = slotEntry;
    }
    bump(slotEntry, input, output, total);

    const purposeEntry = byPurpose[purpose] ?? { calls: 0, totalTokens: 0 };
    purposeEntry.calls += 1;
    purposeEntry.totalTokens += total;
    byPurpose[purpose] = purposeEntry;

    const modelEntry = byModel[model] ?? { calls: 0, totalTokens: 0 };
    modelEntry.calls += 1;
    modelEntry.totalTokens += total;
    byModel[model] = modelEntry;

    if (playerId) {
      let playerEntry = byPlayerMap.get(playerId);
      if (!playerEntry) {
        playerEntry = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        byPlayerMap.set(playerId, playerEntry);
      }
      bump(playerEntry, input, output, total);
    }
  }

  const blocks: Array<{ day: string; count: number }> = [];
  if (tableExists(db, "budget_counters")) {
    const blockRows = (
      day
        ? db
            .prepare("SELECT bucket, count FROM budget_counters WHERE key = 'blocked' AND bucket = ?")
            .all(`interactor:${day}`)
        : db
            .prepare("SELECT bucket, count FROM budget_counters WHERE key = 'blocked' AND bucket LIKE 'interactor:%' ORDER BY bucket")
            .all()
    ) as Array<Record<string, unknown>>;
    for (const row of blockRows) {
      const entryDay = String(row.bucket ?? "").slice("interactor:".length);
      if (!entryDay || (day && entryDay !== day)) continue;
      blocks.push({ day: entryDay, count: Number(row.count ?? 0) });
    }
    blocks.sort((a, b) => a.day.localeCompare(b.day));
  }

  return {
    dbPath,
    day: day ?? null,
    totals,
    byDay: [...byDayMap.entries()]
      .map(([entryDay, entry]) => ({ day: entryDay, ...entry }))
      .sort((a, b) => a.day.localeCompare(b.day)),
    bySlot,
    byPurpose,
    byModel,
    byPlayer: [...byPlayerMap.entries()]
      .map(([playerId, entry]) => ({ playerId, ...entry }))
      .sort((a, b) => b.totalTokens - a.totalTokens || a.playerId.localeCompare(b.playerId)),
    blocks,
  };
}

/** Read-only LLM usage report for a Providence Story SQLite database. */
export function auditUsageDatabase(dbPath: string, opts: { day?: string } = {}): UsageReport {
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return buildUsageReport(db, dbPath, opts.day);
  } finally {
    db.close();
  }
}

function renderUsageLines(report: UsageReport): string[] {
  const lines: string[] = [];
  const t = report.totals;
  lines.push(
    `Usage: ${t.calls} call(s) (ok=${t.okCalls}, failed=${t.failedCalls}, est=${t.estimatedCalls}) tokens total=${t.totalTokens} (in=${t.inputTokens}, out=${t.outputTokens})`,
  );
  for (const entry of report.byDay) {
    lines.push(`  day ${entry.day}: calls=${entry.calls} tokens=${entry.totalTokens} (in=${entry.inputTokens}, out=${entry.outputTokens})`);
  }
  const slots = Object.entries(report.bySlot)
    .map(([slot, entry]) => `${slot} calls=${entry.calls} tokens=${entry.totalTokens}`)
    .join(", ");
  if (slots) lines.push(`  slots: ${slots}`);
  const purposes = Object.entries(report.byPurpose)
    .map(([purpose, entry]) => `${purpose} calls=${entry.calls} tokens=${entry.totalTokens}`)
    .join(", ");
  if (purposes) lines.push(`  purposes: ${purposes}`);
  const models = Object.entries(report.byModel)
    .map(([model, entry]) => `${model} calls=${entry.calls} tokens=${entry.totalTokens}`)
    .join(", ");
  if (models) lines.push(`  models: ${models}`);
  const players = report.byPlayer
    .map((entry) => `${entry.playerId}: calls=${entry.calls} tokens=${entry.totalTokens}`)
    .join("; ");
  if (players) lines.push(`  players: ${players}`);
  if (report.blocks.length > 0) {
    const blocks = report.blocks.map((entry) => `${entry.day}=${entry.count}`).join(", ");
    lines.push(`  budget blocks: ${blocks}`);
  }
  return lines;
}

export function renderUsageText(report: UsageReport): string {
  const lines = [`LLM usage: ${report.dbPath}`];
  lines.push(`Day: ${report.day ?? "all days"}`);
  lines.push(...renderUsageLines(report));
  return lines.join("\n");
}

/** Read-only audit of a Providence Story SQLite database. */
export function auditWorldDatabase(dbPath: string): WorldAuditReport {
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = (name: string): boolean => {
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) as Record<string, unknown> | undefined;
      return Boolean(row);
    };

    const cases: WorldAuditCase[] = [];
    if (hasTable("cases_v1")) {
      const rows = db.prepare("SELECT * FROM cases_v1 ORDER BY created_at, case_id").all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const caseId = String(row.case_id);
        const closedAt = row.closed_at !== null && row.closed_at !== undefined ? Number(row.closed_at) : null;
        let act: number | null = null;
        let activeNodes: string[] = [];
        let completedNodes: string[] = [];
        if (hasTable("worlds")) {
          const world = db
            .prepare("SELECT * FROM worlds WHERE world_id = ?")
            .get(`case:${caseId}`) as Record<string, unknown> | undefined;
          if (world) {
            act = Number(world.act);
            activeNodes = parseJsonArray(world.active_nodes_json);
            completedNodes = parseJsonArray(world.completed_nodes_json);
          }
        }
        let members: string[] = [];
        if (hasTable("case_members_v1")) {
          const memberRows = db
            .prepare("SELECT player_id FROM case_members_v1 WHERE case_id = ? ORDER BY joined_at, player_id")
            .all(caseId) as Array<Record<string, unknown>>;
          members = memberRows.map((m) => String(m.player_id));
        }
        cases.push({
          caseId,
          lead: row.lead_id ? String(row.lead_id) : null,
          title: row.title ? String(row.title) : null,
          act,
          activeNodes,
          completedNodes,
          members,
          open: closedAt === null,
          createdAt: Number(row.created_at),
          closedAt,
        });
      }
    }

    let players = 0;
    if (hasTable("player_threads")) {
      const row = db.prepare("SELECT COUNT(*) AS c FROM player_threads").get() as Record<string, unknown>;
      players = Number(row.c ?? 0);
    }

    const chronicleByKind: Record<string, number> = {};
    let chronicleTotal = 0;
    if (hasTable("chronicle")) {
      const rows = db
        .prepare("SELECT kind, COUNT(*) AS c FROM chronicle GROUP BY kind ORDER BY kind")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const count = Number(row.c ?? 0);
        chronicleByKind[String(row.kind)] = count;
        chronicleTotal += count;
      }
    }

    const factsByKind: Record<string, number> = {};
    const factsByScope: Record<string, number> = {};
    let factsTotal = 0;
    if (hasTable("facts")) {
      for (const row of db
        .prepare("SELECT kind, COUNT(*) AS c FROM facts GROUP BY kind ORDER BY kind")
        .all() as Array<Record<string, unknown>>) {
        factsByKind[String(row.kind)] = Number(row.c ?? 0);
        factsTotal += Number(row.c ?? 0);
      }
      for (const row of db
        .prepare("SELECT scope, COUNT(*) AS c FROM facts GROUP BY scope ORDER BY scope")
        .all() as Array<Record<string, unknown>>) {
        factsByScope[String(row.scope)] = Number(row.c ?? 0);
      }
    }

    const shopTransactions = {
      count: 0,
      parsed: 0,
      totalValue: 0,
      byAction: {} as Record<string, number>,
    };
    if (hasTable("chronicle")) {
      const rows = db
        .prepare("SELECT summary, tags_json FROM chronicle WHERE kind = 'shop_transaction' ORDER BY id")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        shopTransactions.count++;
        const summary = String(row.summary ?? "");
        const tags = parseJsonArray(row.tags_json);
        const action = tags.includes("sell") ? "sell" : tags.includes("buy") ? "buy" : /\bsold\b/.test(summary) ? "sell" : "buy";
        shopTransactions.byAction[action] = (shopTransactions.byAction[action] ?? 0) + 1;
        const match = / for (-?\d+(?:\.\d+)?)\.?\s*$/.exec(summary);
        if (match) {
          shopTransactions.parsed++;
          shopTransactions.totalValue += Number(match[1]);
        }
      }
    }

    const budgetCounters = { present: false, rows: 0, buckets: [] as string[] };
    if (hasTable("budget_counters")) {
      budgetCounters.present = true;
      const row = db.prepare("SELECT COUNT(*) AS c FROM budget_counters").get() as Record<string, unknown>;
      budgetCounters.rows = Number(row.c ?? 0);
      budgetCounters.buckets = (
        db.prepare("SELECT DISTINCT bucket FROM budget_counters ORDER BY bucket").all() as Array<Record<string, unknown>>
      ).map((r) => String(r.bucket));
    }

    const llmUsage = buildUsageReport(db, dbPath);

    return {
      dbPath,
      cases,
      players,
      chronicle: { total: chronicleTotal, byKind: chronicleByKind },
      facts: { total: factsTotal, byKind: factsByKind, byScope: factsByScope },
      shopTransactions,
      budgetCounters,
      llmUsage,
    };
  } finally {
    db.close();
  }
}

export function renderWorldAuditText(report: WorldAuditReport): string {
  const lines: string[] = [];
  const open = report.cases.filter((c) => c.open).length;
  lines.push(`World audit: ${report.dbPath}`);
  lines.push(`Players: ${report.players}`);
  lines.push(`Cases: ${report.cases.length} (${open} open, ${report.cases.length - open} closed)`);
  for (const c of report.cases) {
    lines.push(
      `  - ${c.caseId} [${c.open ? "open" : "closed"}] lead=${c.lead ?? "-"} title=${c.title ?? "-"} act=${c.act ?? "-"} members=${c.members.join(",") || "-"} active=[${c.activeNodes.join(",")}] completed=[${c.completedNodes.join(",")}]`,
    );
  }
  const chronicleKinds = Object.entries(report.chronicle.byKind)
    .map(([kind, count]) => `${kind}=${count}`)
    .join(", ");
  lines.push(`Chronicle: ${report.chronicle.total}${chronicleKinds ? ` (${chronicleKinds})` : ""}`);
  const factKinds = Object.entries(report.facts.byKind)
    .map(([kind, count]) => `${kind}=${count}`)
    .join(", ");
  const factScopes = Object.entries(report.facts.byScope)
    .map(([scope, count]) => `${scope}=${count}`)
    .join(", ");
  lines.push(`Facts: ${report.facts.total}${factKinds ? ` byKind (${factKinds})` : ""}${factScopes ? ` byScope (${factScopes})` : ""}`);
  const actions = Object.entries(report.shopTransactions.byAction)
    .map(([action, count]) => `${action}=${count}`)
    .join(", ");
  lines.push(
    `Shop transactions: ${report.shopTransactions.count} (parsed ${report.shopTransactions.parsed}, total ${report.shopTransactions.totalValue}${actions ? `, ${actions}` : ""})`,
  );
  lines.push(
    `Budget counters: ${report.budgetCounters.present ? `${report.budgetCounters.rows} row(s)${report.budgetCounters.buckets.length > 0 ? ` buckets=[${report.budgetCounters.buckets.join(", ")}]` : ""}` : "not present"}`,
  );
  lines.push(...renderUsageLines(report.llmUsage));
  return lines.join("\n");
}
