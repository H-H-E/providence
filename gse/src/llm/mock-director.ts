import type { MacroDirectorOutput, NpcResponderOutput } from "../schema/agent-io.js";
import type { MacroPromptContext, MicroPromptContext } from "./prompts.js";

/**
 * Deterministic offline Macro Director & NPC Responder.
 * Guarantees full playability, CI testing, and graceful fallback when no LLM
 * credentials are configured. Reacts to active plot nodes, player party,
 * relationship score, choices, and free-text intent keywords.
 */
export class MockDirector {
  planMacro(ctx: MacroPromptContext): MacroDirectorOutput {
    const npcUpdates: MacroDirectorOutput["npcUpdates"] = [];
    const proposedCommands: MacroDirectorOutput["proposedCommands"] = [];
    const stateDeltas: MacroDirectorOutput["stateDeltas"] = [];
    const sceneDirectives: string[] = [];

    if (ctx.escalationDirective) {
      const leadNpc = ctx.npcs[0];
      if (leadNpc) {
        npcUpdates.push({
          npcId: leadNpc.npcId,
          mood: "urgent",
          knowledgeNote: `Escalation nudge: ${ctx.escalationDirective}`,
        });
      }
      const primaryNode = ctx.activeNodes.find((n) => n.mode === "forced");
      if (primaryNode && ctx.capabilities.some((c) => c.id === "core:world_announce")) {
        const hint = primaryNode.forcedRecoveryHints[0] ?? primaryNode.summary;
        proposedCommands.push({
          capability: "core:world_announce",
          params: { text: `[Story] ${hint}`, tone: "hint" },
        });
      }
      sceneDirectives.push(ctx.escalationDirective);
    }

    if (ctx.trigger.startsWith("battle_lost:")) {
      const playerId = ctx.players[0]?.playerId;
      sceneDirectives.push("Player lost a key battle; direct them to heal and regroup for a rematch.");
      if (playerId && ctx.capabilities.some((c) => c.id === "core:objective_notify")) {
        proposedCommands.push({
          capability: "core:objective_notify",
          params: {
            playerId,
            title: "Regroup & Rematch",
            description: "Heal your party and challenge again when you are ready.",
          },
        });
      }
    }

    if (ctx.trigger.startsWith("node_entered:")) {
      const nodeId = ctx.trigger.slice("node_entered:".length);
      stateDeltas.push({
        scope: "world",
        key: "emergent.last_macro_beat",
        op: "set",
        value: nodeId,
        reason: "macro acknowledged beat entry",
      });
    }

    return {
      reasoning: `MockDirector handled trigger '${ctx.trigger}' across ${ctx.activeNodes.length} active node(s).`,
      sceneDirectives,
      npcUpdates,
      proposedCommands,
      stateDeltas,
      plotOutcomes: [],
      chronicleEntry: ctx.escalationDirective
        ? `The story nudges forward: ${ctx.escalationDirective}`
        : undefined,
    };
  }

  respondNpc(ctx: MicroPromptContext): NpcResponderOutput {
    const npc = ctx.npcSpec;
    const player = ctx.player;
    const textLower = `${ctx.choiceId ?? ""} ${ctx.playerInput}`.toLowerCase();
    const partyLead = player.party[0];
    const partyRemark = partyLead
      ? ` I see your ${partyLead.species} (Lv.${partyLead.level}) is holding up well.`
      : "";
    const hasCap = (id: string) => ctx.capabilities.some((c) => c.id === id);
    const noPokemon = ctx.partyStatus === "empty";

    // 1) Free-text / choice: Heal request
    if (/\b(heal|rest|recover|center|nurse)\b/.test(textLower) && hasCap("cobblemon:heal_party") && !noPokemon) {
      return {
        spokenText: `Hold on, ${player.name}. Let me patch up your party before you head back out.`,
        tone: "warm",
        choices: [
          { id: "challenge", label: "Challenge me now" },
          { id: "ask_clue", label: "Any new leads?" },
          { id: "goodbye", label: "Thanks, I'll head out" },
        ],
        stateDeltas: [],
        proposedCommands: [
          { capability: "cobblemon:heal_party", params: { playerId: player.playerId } },
        ],
        memoryNote: `Healed ${player.name}'s party.`,
        relationshipDelta: 1,
        endConversation: false,
      };
    }

    // 1b) Shopkeeper NPC shop request
    if (
      npc.shopId &&
      /\b(open_shop|shop|buy|sell|mart|wares|items|store|supply|supplies)\b/.test(textLower) &&
      hasCap("shop:open_shop")
    ) {
      return {
        spokenText: `Of course, ${player.name}! Take a look at what I have stocked today.`,
        tone: "warm",
        choices: [],
        stateDeltas: [],
        proposedCommands: [
          {
            capability: "shop:open_shop",
            params: {
              playerId: player.playerId,
              shopId: npc.shopId,
              actorId: npc.id,
              shopkeeperName: npc.name,
            },
          },
        ],
        memoryNote: `Opened shop '${npc.shopId}' for ${player.name}.`,
        relationshipDelta: 0,
        endConversation: true,
      };
    }

    // 2) Trainer battle challenge
    if (
      npc.trainerProfile &&
      /\b(battle|fight|challenge|gym|match|rematch|duel)\b/.test(textLower) &&
      hasCap("cobblemon:start_trainer_battle") &&
      !noPokemon
    ) {
      return {
        spokenText: `I've been waiting to test your team,${partyRemark} Show me what you've learned!`,
        tone: "determined",
        choices: [],
        stateDeltas: [
          {
            scope: "player",
            key: "emergent.last_challenged_npc",
            op: "set",
            value: npc.id,
          },
        ],
        proposedCommands: [
          {
            capability: "cobblemon:start_trainer_battle",
            params: {
              playerId: player.playerId,
              actorId: npc.id,
              specialty: npc.trainerProfile.specialty,
              badgeId: npc.trainerProfile.badgeId ?? null,
              scalingMode: npc.trainerProfile.scalingMode,
              levelOffset: npc.trainerProfile.levelOffset,
              baseLevel: npc.trainerProfile.baseLevel,
              roster: npc.trainerProfile.roster,
            },
          },
        ],
        memoryNote: `Accepted a battle challenge from ${player.name}.`,
        relationshipDelta: 1,
        endConversation: true,
      };
    }

    // 3) Rift / clue / lore question
    if (/\b(rift|anomaly|clue|investigate|quarry|lead|why|help|story|what now)\b/.test(textLower)) {
      const activeNode = ctx.activeNodes[0];
      const hint = activeNode?.forcedRecoveryHints[0] ?? activeNode?.summary ?? ctx.npcState.agenda;
      const shouldSpawn =
        /\b(investigate|rift|anomaly|spawn)\b/.test(textLower) &&
        hasCap("cobblemon:spawn_pokemon") &&
        activeNode?.id.includes("quarry");
      return {
        spokenText: `Keep your eyes open, ${player.name}. ${hint}${partyRemark}`,
        tone: "serious",
        choices: [
          ...(npc.trainerProfile ? [{ id: "challenge", label: "Test my team in battle" }] : []),
          { id: "ack_lead", label: "I'll check it out" },
          { id: "goodbye", label: "Talk later" },
        ],
        stateDeltas: [
          {
            scope: "player",
            key: "emergent.asked_about_rift",
            op: "set",
            value: true,
          },
        ],
        proposedCommands: shouldSpawn
          ? [
              {
                capability: "cobblemon:spawn_pokemon",
                params: {
                  zoneId: npc.homeZoneId,
                  species: "magnemite",
                  level: Math.max(8, (partyLead?.level ?? 12) + 1),
                  storyTag: "quarry_anomaly",
                  shiny: false,
                },
              },
            ]
          : [],
        memoryNote: `Shared lead about '${activeNode?.id ?? "world"}' with ${player.name}.`,
        relationshipDelta: 0,
        endConversation: false,
      };
    }

    // 4) Goodbye / decline
    if (/\b(bye|goodbye|later|leave|no|refuse|pass)\b/.test(textLower)) {
      return {
        spokenText: `Fair enough, ${player.name}. You know where to find me when you're ready.`,
        tone: "calm",
        choices: [],
        stateDeltas: [],
        proposedCommands: [],
        memoryNote: `${player.name} stepped away from conversation.`,
        relationshipDelta: 0,
        endConversation: true,
      };
    }

    // 5) Opening greeting or general conversation
    const nodeSummary = ctx.activeNodes[0]?.summary ?? ctx.npcState.agenda;
    const starterHint =
      npc.id === "prof_rowan_maple" && player.party.length === 0 && hasCap("cobblemon:give_pokemon")
        ? [
            {
              capability: "cobblemon:give_pokemon",
              params: { playerId: player.playerId, species: "sprigatito", level: 5, storyTag: "starter" },
            },
          ]
        : [];
    const greeting =
      starterHint.length > 0
        ? `Welcome to Amber Vale, ${player.name}! Take this Sprigatito to start your league run — and keep an eye on the rift readings near town.`
        : ctx.npcMemory.length > 0
          ? `Good to see you again, ${player.name}.${partyRemark} Right now: ${ctx.npcState.agenda}`
          : `I'm ${npc.name}, ${npc.role}.${partyRemark} ${nodeSummary}`;

    const choices = [
      ...(npc.shopId && hasCap("shop:open_shop") ? [{ id: "open_shop", label: "Browse Shop" }] : []),
      { id: "ask_clue", label: "What should I do next?" },
      ...(npc.trainerProfile ? [{ id: "challenge", label: `Challenge ${npc.name}` }] : []),
      ...(hasCap("cobblemon:heal_party") && player.party.length > 0 ? [{ id: "heal", label: "Heal my party" }] : []),
      { id: "goodbye", label: "See you around" },
    ].slice(0, 4);

    return {
      spokenText: greeting,
      tone: ctx.npcState.mood,
      choices,
      stateDeltas: [],
      proposedCommands: starterHint,
      memoryNote: `Spoke with ${player.name} (${ctx.inputKind}: ${ctx.playerInput.slice(0, 80)}).`,
      relationshipDelta: starterHint.length > 0 ? 1 : 0,
      endConversation: false,
    };
  }
}
