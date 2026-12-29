import { z } from "zod";
import { MovementModeSchema, StateDeltaSchema } from "./story-pack.js";

export const ProposedCommandSchema = z.object({
  capability: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type ProposedCommand = z.infer<typeof ProposedCommandSchema>;

export const NpcUpdateSchema = z.object({
  npcId: z.string().min(1),
  agenda: z.string().min(1).max(240).optional(),
  mood: z.string().min(1).max(40).optional(),
  zoneId: z.string().min(1).optional(),
  movementMode: MovementModeSchema.optional(),
  knowledgeNote: z.string().min(1).max(240).optional(),
});

export const MacroOutcomeProposalSchema = z.object({
  nodeId: z.string().min(1),
  outcomeId: z.string().min(1),
  reason: z.string().min(1).max(240),
});

export const MacroDirectorOutputSchema = z.object({
  reasoning: z.string().min(1).max(600),
  sceneDirectives: z.array(z.string().min(1).max(240)).max(6).default([]),
  npcUpdates: z.array(NpcUpdateSchema).max(8).default([]),
  proposedCommands: z.array(ProposedCommandSchema).max(8).default([]),
  stateDeltas: z.array(StateDeltaSchema).max(12).default([]),
  plotOutcomes: z.array(MacroOutcomeProposalSchema).max(4).default([]),
  chronicleEntry: z.string().min(1).max(280).optional(),
});
export type MacroDirectorOutput = z.infer<typeof MacroDirectorOutputSchema>;

export const DialogueChoiceSchema = z.object({
  id: z.string().min(1).max(48),
  label: z.string().min(1).max(80),
  intentHint: z.string().max(120).optional(),
});
export type DialogueChoice = z.infer<typeof DialogueChoiceSchema>;

export const NpcResponderOutputSchema = z.object({
  spokenText: z.string().min(1).max(600),
  tone: z.string().min(1).max(40).default("neutral"),
  choices: z.array(DialogueChoiceSchema).max(4).default([]),
  stateDeltas: z.array(StateDeltaSchema).max(6).default([]),
  proposedCommands: z.array(ProposedCommandSchema).max(4).default([]),
  memoryNote: z.string().min(1).max(240),
  relationshipDelta: z.number().int().min(-2).max(2).default(0),
  endConversation: z.boolean().default(false),
});
export type NpcResponderOutput = z.infer<typeof NpcResponderOutputSchema>;

export const MicroRefineOutputSchema = z.object({
  spokenText: z.string().min(1).max(600),
  choices: z.array(DialogueChoiceSchema).max(4).optional(),
});
export type MicroRefineOutput = z.infer<typeof MicroRefineOutputSchema>;
