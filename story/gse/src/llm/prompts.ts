import type { NpcResponderOutput } from "../schema/agent-io.js";
import type { CastMember, PlotNode, StoryPack } from "../schema/story-pack.js";
import type { ChronicleRow, NpcMemoryRow, NpcStateRow, PlayerThreadRow } from "../memory/database.js";

export interface PromptCapability {
  id: string;
  description: string;
  parameters: Record<string, unknown>;
  whenToUse?: string;
  requires?: string[];
}

export interface MacroPromptContext {
  pack: StoryPack;
  act: number;
  trigger: string;
  activeNodes: PlotNode[];
  completedNodeIds: string[];
  worldFacts: Array<{ key: string; kind: string; value: unknown }>;
  npcs: NpcStateRow[];
  players: Array<PlayerThreadRow & { companions?: string[] }>;
  chronicle: ChronicleRow[];
  capabilities: PromptCapability[];
  escalationDirective?: string;
}

export interface MicroPromptContext {
  pack: StoryPack;
  npcSpec: CastMember;
  npcState: NpcStateRow;
  player: PlayerThreadRow;
  activeNodes: PlotNode[];
  inputKind: "interact" | "choice" | "free_text";
  playerInput: string;
  choiceId?: string;
  npcMemory: NpcMemoryRow[];
  chronicle: ChronicleRow[];
  worldFacts: Array<{ key: string; kind: string; value: unknown }>;
  capabilities: PromptCapability[];
  relationship: number;
  /** Leads this NPC can offer right now (deterministic choices are appended by the engine). */
  offeredLeads?: Array<{ id: string; title: string }>;
  /** "empty" = confirmed no Pokémon; "unknown" = party never read from the game. */
  partyStatus?: "empty" | "nonempty" | "unknown";
  /** Detected companions of the talking player who are currently nearby. */
  companionsPresent?: Array<{ name: string; minutes: number }>;
  /** Non-member allied helpers of the current case who are nearby. */
  alliedHelpers?: Array<{ name: string }>;
}

export const DEFAULT_BASE_HUMANIZE_PROMPT = [
  "Write like a real person talking out loud—not an AI assistant, wiki page, or stiff RPG quest-giver.",
  "Use natural contractions (I'm, don't, that's, you've), varied rhythm, and plain spoken words.",
  "React straight to what the player just said instead of echoing their words back.",
  "Vary your openings—avoid crutch starters like \"Oh,\", \"Well,\", \"Ah, [name]!\", \"Greetings\", \"Welcome to\", or \"Certainly\".",
  "Never recite your agenda or quest instructions word-for-word; weave hints in naturally.",
].join(" ");

function formatBondLabel(relationship: number): string {
  if (relationship >= 6) return "trusted friend";
  if (relationship >= 3) return "friendly";
  if (relationship >= 1) return "acquaintance";
  if (relationship <= -2) return "wary";
  return "stranger";
}

function zoneName(pack: StoryPack, zoneId: string | null | undefined): string {
  if (!zoneId) return "nearby";
  return pack.zones.find((z) => z.id === zoneId)?.name ?? zoneId;
}

function formatCapabilityLine(cap: PromptCapability): string {
  const when = cap.whenToUse?.trim();
  if (when) return `- ${when}`;
  return `- ${cap.id} — ${cap.description}`;
}

function requirementMet(
  token: string,
  npc: CastMember,
  partyStatus: MicroPromptContext["partyStatus"],
): boolean {
  switch (token) {
    case "party:nonempty":
      return partyStatus !== "empty";
    case "npc:trainerProfile":
      return Boolean(npc.trainerProfile);
    case "npc:shop":
      return Boolean(npc.shopId);
    default:
      // Unknown requirement tokens are treated as unsatisfied, so newer adapters
      // can never accidentally offer an action the engine cannot evaluate.
      return false;
  }
}

/** A micro capability is offered when it declares whenToUse and all requirements hold. */
export function capabilityOfferedForMicro(
  cap: PromptCapability,
  npc: CastMember,
  partyStatus: MicroPromptContext["partyStatus"],
): boolean {
  if (!cap.whenToUse?.trim()) return false;
  return (cap.requires ?? []).every((token) => requirementMet(token, npc, partyStatus));
}

function formatHumanRules(pack: StoryPack): string[] {
  const maxSentences = pack.bounds.dialogue?.maxSentences ?? 3;
  const rules = [
    DEFAULT_BASE_HUMANIZE_PROMPT,
    ...(pack.bounds.dialogue?.basePrompt ? [pack.bounds.dialogue.basePrompt] : []),
    `Keep spokenText to 1-${maxSentences} short plain-text sentences (no markdown, commands, or URLs).`,
  ];
  const avoid = pack.bounds.dialogue?.avoidPhrases ?? [];
  if (avoid.length > 0) {
    rules.push(`Avoid stiff phrases like: ${avoid.map((p) => `"${p}"`).join(", ")}.`);
  }
  return rules;
}

function describeTriggeredActions(draft: NpcResponderOutput, capabilities: PromptCapability[]): string[] {
  const labels: string[] = [];
  for (const cmd of draft.proposedCommands) {
    const cap = capabilities.find((c) => c.id === cmd.capability);
    const label = cap?.whenToUse?.trim() || cap?.description || cmd.capability;
    labels.push(label);
  }
  return labels;
}

export function buildMacroMessages(ctx: MacroPromptContext): { system: string; user: string } {
  const macroCaps = ctx.capabilities.map(formatCapabilityLine);

  const declaredState: Record<string, Record<string, unknown>> = {};
  for (const [key, spec] of Object.entries(ctx.pack.bounds.statePolicy.declared)) {
    if (spec.immutable) continue;
    declaredState[key] = {
      scope: spec.scope,
      type: spec.type,
      ...(spec.values ? { values: spec.values } : {}),
      ...(spec.min !== undefined ? { min: spec.min } : {}),
      ...(spec.max !== undefined ? { max: spec.max } : {}),
    };
  }

  const system = [
    "You are a headless backend narrative state controller for a Generative Story Engine (GSE).",
    "You NEVER talk directly to players. Output strictly concise operational JSON for the engine and NPC actors.",
    "Return ONE valid JSON object matching MacroDirectorOutputSchema:",
    '{ reasoning, sceneDirectives: string[], npcUpdates: [{npcId, agenda?, mood?, zoneId?, movementMode?, knowledgeNote?}], proposedCommands: [{capability, params}], stateDeltas: [{scope:"world"|"player", key, op:"set"|"increment"|"append_unique", value, reason?}], plotOutcomes: [{nodeId, outcomeId, reason}], chronicleEntry? }',
    "Strict rules:",
    "- reasoning: ONE crisp operational sentence (no essay).",
    "- sceneDirectives: 0-2 short plain strings describing narrative/actor staging cues (or []). NEVER objects; do not invent audio/lighting effects.",
    "- npcUpdates: npcId MUST exist in npcs; zoneId MUST exist in zones; movementMode must be anchored|patrol|wandering. Write agenda/knowledgeNote as concrete directives telling the NPC actor what changed.",
    "- proposedCommands: ONLY use allowedCapabilities and exact zone/player/actor IDs. On trigger \"node_entered:*\", OMIT core:objective_notify and core:waypoint_set (the engine already sends them deterministically).",
    "- stateDeltas: ONLY use mutable keys in declaredState (exact scope/type) or emergent.<snake_case>. NEVER mutate canon.* or use scope:\"emergent\". Never invent progress.",
    "- plotOutcomes: ONLY propose outcomes with agentSelectable:true when concrete evidence exists in worldFacts/recentChronicle/players; otherwise [].",
    "- chronicleEntry: optional 1-sentence factual log line; omit if nothing notable changed.",
    "- Prefer minimal, high-signal changes. On forced nodes with drift/escalation, nudge players via NPC agendas, hints, or world announcements.",
    "- Emergent teamwork: players may team up on their own; treat players who keep travelling together as companions; let NPCs acknowledge pairs and offer shared work; never separate or force them; never require co-operation for a beat; never mention cases or mechanics.",
    "- Never split, force, separate, lock or teleport players, and never alter player builds or containers; do not retry actions the guard skipped.",
    "Forbidden topics: " + (ctx.pack.bounds.canon.forbiddenTopics.join(", ") || "none"),
    "Tone rules: " + (ctx.pack.bounds.canon.toneRules.join("; ") || "stay grounded"),
  ].join("\n");

  const user = JSON.stringify({
    story: ctx.pack.manifest.title,
    act: ctx.act,
    trigger: ctx.trigger,
    escalationDirective: ctx.escalationDirective ?? null,
    zones: ctx.pack.zones.map((z) => ({ id: z.id, name: z.name })),
    declaredState,
    canonFacts: ctx.pack.bounds.canon.facts.map((f) => `${f.id}: ${f.statement}`),
    activeNodes: ctx.activeNodes.map((n) => ({
      id: n.id,
      title: n.title,
      mode: n.mode,
      summary: n.summary,
      forcedRecoveryHints: n.forcedRecoveryHints,
      outcomes: n.outcomes.map((o) => ({ id: o.id, label: o.label, agentSelectable: o.agentSelectable })),
    })),
    completedNodeIds: ctx.completedNodeIds,
    worldFacts: ctx.worldFacts,
    npcs: ctx.npcs.map((n) => ({
      npcId: n.npcId,
      zoneId: n.zoneId,
      movementMode: n.movementMode,
      agenda: n.agenda,
      mood: n.mood,
    })),
    players: ctx.players.map((p) => ({
      playerId: p.playerId,
      name: p.name,
      zoneId: p.zoneId,
      companions: p.companions ?? [],
      badges: p.badges,
      party: p.party.map((m) => `${m.species} Lv${m.level}`),
      pokedexCaught: p.pokedexCaught,
      stats: p.stats ?? {},
      recentlyCrafted: p.craftHistory.slice(0, 5).map((c) => `${c.itemId} x${c.count}`),
      advancements: p.advancements.slice(-5).map((a) => a.title),
    })),
    recentChronicle: ctx.chronicle.map((c) => c.summary),
    allowedCapabilities: macroCaps,
  });

  return { system, user };
}

export function buildMicroBaseMessages(ctx: MicroPromptContext): { system: string; user: string } {
  const npc = ctx.npcSpec;
  const microCaps = ctx.capabilities.filter((c) =>
    capabilityOfferedForMicro(c, npc, ctx.partyStatus),
  );

  const knowledge = [...new Set([...npc.initialKnowledge, ...ctx.npcState.beliefs])];
  const bond = formatBondLabel(ctx.relationship);
  const partyText =
    ctx.player.party.length > 0
      ? ctx.player.party.map((m) => `${m.species} Lv.${m.level}`).join(", ")
      : ctx.partyStatus === "unknown"
        ? "unknown (not yet read)"
        : "NONE — the player has no Pokémon";
  const badgesText = ctx.player.badges.length > 0 ? ctx.player.badges.join(", ") : "none";

  const system = [
    `You play ${npc.name} (${npc.role}) in "${ctx.pack.manifest.title}".`,
    `Persona: ${npc.persona}`,
    `Speech style: ${npc.speechStyle}`,
    ...(npc.voicePrompt ? [`Voice cue: ${npc.voicePrompt}`] : []),
    `Current mood: ${ctx.npcState.mood}. Private motivation (never recite verbatim): ${ctx.npcState.agenda}`,
    ...formatHumanRules(ctx.pack),
    "Stay faithful to canon facts. Propose listed actions as soon as the player asks, agrees, or the current story situation calls for them; the director will decide whether they can happen.",
    "Return ONE valid JSON object (omit markdown fences):",
    '{"spokenText":"Short in-character reply.","tone":"calm","choices":[{"id":"ask_topic","label":"What is going on?"},{"id":"goodbye","label":"Catch you later"}],"stateDeltas":[],"proposedCommands":[],"memoryNote":"Short factual summary.","relationshipDelta":0,"endConversation":false}',
    "Rules:",
    "- choices: ALWAYS include 2-3 short things a player would naturally say back (snake_case id, 2-6 natural words label—no meta verbs like \"Ask about\"). Use ids like \"open_shop\", \"challenge\", \"heal\", \"goodbye\" when applicable. ONLY set [] when endConversation is true.",
    "- proposedCommands: propose an action immediately when appropriate, without extra conversation or asking again for permission already given. Actions are reviewed before execution; do not make up unavailable actions.",
    "- stateDeltas: Always [] unless recording a new lasting fact with key \"emergent.<snake_case>\" (never bare keys like rift_activity, current_location, or met_professor, and never canon.*).",
    "- memoryNote: 1 short factual note of what happened this turn.",
    "- Keep your facts accurate to what You know and Talking to (never mix up your Pokémon with the player's). Do not offer to sell items unless you run a shop.",
    "- Acknowledge companions and helpers naturally; never force, split, separate or teleport players, and never touch builds or containers.",
  ].join("\n");

  const lines: string[] = [];
  lines.push(`Location: ${zoneName(ctx.pack, ctx.npcState.zoneId)} (${ctx.npcState.zoneId})`);

  const knowLines = [...knowledge];
  if (npc.trainerProfile) {
    const team = npc.trainerProfile.roster.map((r) => r.species).join(", ");
    knowLines.push(`Your own Pokémon team (${npc.trainerProfile.specialty}): ${team}.`);
    if (npc.trainerProfile.badgeId) {
      knowLines.push(`You award the ${npc.trainerProfile.badgeId.replace(/_/g, " ")} if beaten.`);
    }
  }
  if (npc.shopId) {
    knowLines.push(`You run the shop "${npc.shopId}" and can open it if the player wants to browse, buy, or sell.`);
  }
  lines.push(`You know:\n${knowLines.length > 0 ? knowLines.map((k) => `- ${k}`).join("\n") : "- Local life and rumors."}`);

  const canonLines = ctx.pack.bounds.canon.facts.map((f) => `- ${f.statement}`);
  const beatLines = ctx.activeNodes.map((n) => `- ${n.title}: ${n.summary}`);
  lines.push(`World context:\n${[...canonLines, ...beatLines].join("\n")}`);

  if (ctx.worldFacts.length > 0) {
    lines.push(`Current facts: ${ctx.worldFacts.map((f) => `${f.key}=${JSON.stringify(f.value)}`).join(", ")}`);
  }
  if (ctx.chronicle.length > 0) {
    lines.push(`Recent events:\n${ctx.chronicle.slice(0, 3).map((c) => `- ${c.summary}`).join("\n")}`);
  }

  lines.push(
    `Talking to: ${ctx.player.name} (playerId: ${ctx.player.playerId}), at ${zoneName(ctx.pack, ctx.player.zoneId)}, bond: ${bond} (${ctx.relationship})`,
  );
  const hasProfile = ctx.player.party.length > 0 || ctx.player.badges.length > 0 || ctx.player.pokedexCaught > 0;
  if (hasProfile) {
    lines[lines.length - 1] += `, badges: ${badgesText}, party: ${partyText}, caught: ${ctx.player.pokedexCaught}`;
  }
  const statsText = Object.entries(ctx.player.stats ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  if (statsText) lines[lines.length - 1] += `, stats: ${statsText}`;
  lines[lines.length - 1] += ".";

  if (ctx.player.craftHistory.length > 0) {
    lines.push(
      `Recently crafted: ${ctx.player.craftHistory.slice(0, 5).map((c) => `${c.itemId} x${c.count}`).join(", ")}.`,
    );
  }
  if (ctx.player.advancements.length > 0) {
    lines.push(
      `Advancements earned: ${ctx.player.advancements.slice(-5).map((a) => a.title).join(", ")}.`,
    );
  }

  if (ctx.npcMemory.length > 0) {
    lines.push(`Recent memory with them:\n${ctx.npcMemory.slice(0, 5).map((m) => `- ${m.content}`).join("\n")}`);
  } else {
    lines.push("Recent memory with them: First time meeting.");
  }

  if (ctx.offeredLeads && ctx.offeredLeads.length > 0) {
    lines.push(
      `Leads you can offer (the player may accept them from the dialogue choices; do not invent choices for them):\n${ctx.offeredLeads
        .map((l) => `- ${l.title}`)
        .join("\n")}`,
    );
  }

  if (ctx.companionsPresent && ctx.companionsPresent.length > 0) {
    lines.push(
      `Companions present: ${ctx.companionsPresent
        .map((c) => `${c.name} (~${c.minutes} min together)`)
        .join(", ")}`,
    );
  }
  if (ctx.alliedHelpers && ctx.alliedHelpers.length > 0) {
    for (const helper of ctx.alliedHelpers) {
      lines.push(
        `Allied helper present: ${helper.name} (helping your group, not a member — do not give them objectives)`,
      );
    }
  }

  if (ctx.inputKind === "interact") {
    lines.push("Right now: The player walked up to talk to you. Greet them briefly and move the current situation forward; propose an appropriate story action immediately when warranted.");
  } else {
    const choiceTag = ctx.choiceId ? ` [choiceId: ${ctx.choiceId}]` : "";
    lines.push(`Right now: ${ctx.player.name} said: "${ctx.playerInput}"${choiceTag}`);
  }
  if (ctx.partyStatus === "empty") {
    lines.push("The player has NO Pokémon. Do not offer or start battles or healing; acknowledge it in character and point them toward getting a starter.");
  }

  if (microCaps.length > 0) {
    lines.push(`Available actions (ONLY emit when triggered right now):\n${microCaps.map(formatCapabilityLine).join("\n")}`);
  }

  return { system, user: lines.join("\n\n") };
}

export function buildActionReviewMessages(ctx: MicroPromptContext, commands: NpcResponderOutput["proposedCommands"]): { system: string; user: string } {
  const context = buildMicroBaseMessages(ctx);
  return {
    system: [
      "You are the main story director reviewing an NPC responder's proposed action intents.",
      "Decide whether each intent is appropriate now given the player's input, NPC role, canon, active story and known facts. Act promptly when warranted; do not require redundant dialogue or confirmation.",
      "Do not invent or modify actions. Return one decision for every intent in order, as JSON: {\"decisions\":[{\"index\":0,\"approved\":true,\"reason\":\"brief reason\"}]}. Give a concrete reason for every rejection.",
    ].join("\n"),
    user: JSON.stringify({
      storyContext: context.user,
      canon: ctx.pack.bounds.canon,
      inputKind: ctx.inputKind,
      playerInput: ctx.playerInput,
      choiceId: ctx.choiceId,
      intents: commands.map((command, index) => ({ index, ...command })),
    }),
  };
}

export function buildActionFeedbackMessages(
  ctx: MicroPromptContext,
  draft: NpcResponderOutput,
  rejected: Array<{ item: unknown; reason: string }>,
  approved: NpcResponderOutput["proposedCommands"],
): { system: string; user: string } {
  const context = buildMicroBaseMessages(ctx);
  return {
    system: [
      `You play ${ctx.npcSpec.name}. Revise the NPC response after the director rejected some proposals.`,
      ...formatHumanRules(ctx.pack),
      "Never claim a rejected action happened or will happen now. Acknowledge the reason naturally without exposing backend details. Only the listed approved actions will happen. Keep the conversation open.",
      'Return JSON: {"spokenText":"short reply","choices":[{"id":"goodbye","label":"See you later"}]}.',
    ].join("\n"),
    user: JSON.stringify({ context: context.user, draft: draft.spokenText, rejected, approved }),
  };
}

export function buildMicroRefineMessages(
  ctx: MicroPromptContext,
  draft: NpcResponderOutput,
): { system: string; user: string } {
  const npc = ctx.npcSpec;
  const bond = formatBondLabel(ctx.relationship);
  const needsChoices = !draft.endConversation && draft.choices.length > 0;
  const actions = describeTriggeredActions(draft, ctx.capabilities);
  const partyText =
    ctx.player.party.length > 0
      ? ctx.player.party.map((m) => `${m.species} Lv.${m.level}`).join(", ")
      : "none yet";

  const system = [
    "You are a dialogue polish pass. Rewrite the draft so it sounds genuinely human and unmistakably like this specific character.",
    ...formatHumanRules(ctx.pack),
    "Keep every fact and any triggered action accurate—do NOT invent new rewards, battles, lore, or contradictions.",
    "Voice:",
    `Character: ${npc.name} (${npc.role})`,
    `Persona: ${npc.persona}`,
    `Speech style: ${npc.speechStyle}`,
    ...(npc.voicePrompt ? [`Voice cue: ${npc.voicePrompt}`] : []),
    `Mood: ${draft.tone || ctx.npcState.mood} | Bond with ${ctx.player.name}: ${bond}`,
    needsChoices
      ? 'Rewrite each choice label into a natural 2-6 word thing a player would actually say (no meta phrasing like "Ask about..." or "Talk ... stuff"), keeping the exact same ids. Return a JSON object with keys "spokenText" (string) and "choices" (array of {id, label}).'
      : 'Return a JSON object with key "spokenText" (string).',
  ].join("\n");

  const userLines = [
    ctx.inputKind === "interact"
      ? `${ctx.player.name} walked up to talk to you.`
      : `${ctx.player.name} said: "${ctx.playerInput}"`,
    `Player's party: ${partyText}.`,
    ...(npc.trainerProfile
      ? [`Your own team: ${npc.trainerProfile.roster.map((r) => r.species).join(", ")}.`]
      : []),
    ...(actions.length > 0 ? [`Action happening right now (match it!): ${actions.join(", ")}.`] : []),
    `Draft reply: ${draft.spokenText}`,
    ...(needsChoices
      ? [`Draft choices: ${JSON.stringify(draft.choices.map((c) => ({ id: c.id, label: c.label })))}`]
      : []),
  ];

  return { system, user: userLines.join("\n") };
}

export const buildMicroMessages = buildMicroBaseMessages;
