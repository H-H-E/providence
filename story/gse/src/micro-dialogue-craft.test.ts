import { describe, expect, it } from "vitest";
import { additivePackPath } from "./demo.js";
import { auditStoryPack } from "./audit/audit.js";
import { loadStoryPack, type StoryPack } from "./schema/story-pack.js";
import {
  buildActionFeedbackMessages,
  buildMicroBaseMessages,
  buildMicroRefineMessages,
  DEFAULT_BASE_HUMANIZE_PROMPT,
  type MicroPromptContext,
} from "./llm/prompts.js";

function craftContext(pack: StoryPack, overrides: Partial<MicroPromptContext> = {}): MicroPromptContext {
  const cast = pack.cast[0]!;
  return {
    pack,
    npcSpec: cast,
    npcState: {
      npcId: cast.id,
      zoneId: cast.homeZoneId,
      movementMode: cast.movementMode,
      agenda: cast.agenda,
      mood: "calm",
      beliefs: [...cast.initialKnowledge],
      relationships: {},
      updatedAt: 0,
    },
    player: {
      playerId: "p1",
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
    },
    activeNodes: [pack.plot.nodes[0]!],
    inputKind: "interact",
    playerInput: "Hello",
    npcMemory: [],
    chronicle: [],
    worldFacts: [],
    capabilities: [],
    relationship: 0,
    partyStatus: "unknown",
    ...overrides,
  };
}

const draft = {
  spokenText: "Of course. As you know, the mill has been silent for weeks.",
  tone: "calm",
  choices: [{ id: "ask_mill", label: "Ask about the mill" }],
  stateDeltas: [],
  proposedCommands: [],
  memoryNote: "Greeted traveller.",
  relationshipDelta: 0,
  endConversation: false,
};

describe("micro dialogue craft floor", () => {
  it("keeps the shared humanize rule set aligned with the inkwell dialogue floor", () => {
    const lower = DEFAULT_BASE_HUMANIZE_PROMPT.toLowerCase();
    expect(lower).toContain("every line is a move");
    expect(lower).toContain("as you know");
    expect(lower).toContain("never name the emotion");
    expect(lower).toContain("phonetic accent");
    expect(lower).toContain("vary your openings");
  });

  it("gives the micro responder a voice card and tells it to act rather than recite", () => {
    const pack = structuredClone(loadStoryPack(additivePackPath));
    pack.cast[0]!.voicePrompt = "Dry understatement; counts everything in buckets.";
    pack.bounds.dialogue = {
      basePrompt: "Keep the Wayhouse damp and practical.",
      avoidPhrases: ["at the end of the day"],
      maxSentences: 2,
      maxTurnsPerConversation: 6,
      maxFreeTextLength: 240,
    };
    const messages = buildMicroBaseMessages(craftContext(pack));
    const system = messages.system.toLowerCase();
    expect(system).toContain(pack.cast[0]!.persona.toLowerCase());
    expect(system).toContain(pack.cast[0]!.speechStyle.toLowerCase());
    expect(system).toContain("dry understatement; counts everything in buckets.");
    expect(system).toContain("blank the name");
    expect(system).toContain("dialogue is action");
    expect(system).toContain("no history lectures");
    expect(system).toContain("no quoting canon facts");
    expect(system).toContain("as you know");
    expect(system).toContain("never name the emotion");
    expect(system).toContain("phonetic accent");
    expect(system).toContain("keep spokentext to 1-2");
    expect(system).toContain("keep the wayhouse damp and practical.");
    expect(system).toContain('"at the end of the day"');
  });

  it("turns the refine pass into a line edit with cover-name, cut-lore and show-don't-tell checks", () => {
    const pack = structuredClone(loadStoryPack(additivePackPath));
    pack.cast[0]!.voicePrompt = "Dry understatement; counts everything in buckets.";
    const messages = buildMicroRefineMessages(craftContext(pack), draft);
    const system = messages.system.toLowerCase();
    expect(system).toContain("line-editing pass");
    expect(system).toContain("cover the name");
    expect(system).toContain("every line is a move");
    expect(system).toContain("cut 'as you know'");
    expect(system).toContain("never name the emotion");
    expect(system).toContain("one strong adjective");
    expect(system).toContain("match the voice");
    expect(system).toContain(pack.cast[0]!.voicePrompt.toLowerCase());
    expect(system).toContain("keep every fact and any triggered action accurate");
    expect(system).toContain("keeping the exact same ids");
  });

  it("keeps the revise-after-rejection reply in the same voice and below the pack sentence cap", () => {
    const pack = structuredClone(loadStoryPack(additivePackPath));
    pack.cast[0]!.voicePrompt = "Dry understatement; counts everything in buckets.";
    const ctx = craftContext(pack);
    const messages = buildActionFeedbackMessages(
      ctx,
      draft,
      [{ item: { capability: "cobblemon:heal_party" }, reason: "Not now." }],
      [],
    );
    const system = messages.system.toLowerCase();
    expect(system).toContain(pack.cast[0]!.persona.toLowerCase());
    expect(system).toContain(pack.cast[0]!.speechStyle.toLowerCase());
    expect(system).toContain("dry understatement; counts everything in buckets.");
    expect(system).toContain("stay in character");
    expect(system).toContain("never claim a rejected action happened");
  });

  it("keeps the micro prompt inside the pack audit token budget", () => {
    const pack = loadStoryPack(additivePackPath);
    const report = auditStoryPack(pack);
    expect(report.promptTokens.total).toBeLessThanOrEqual(report.promptTokens.threshold);
    const base = buildMicroBaseMessages(craftContext(pack));
    expect(Math.ceil((base.system.length + base.user.length) / 4)).toBeLessThan(1400);
  });

  it("drops the choice-rewrite clause when the draft has no choices left", () => {
    const pack = loadStoryPack(additivePackPath);
    const closed = { ...draft, choices: [], endConversation: true };
    const messages = buildMicroRefineMessages(craftContext(pack), closed);
    expect(messages.system).toContain('Return a JSON object with key "spokenText" (string).');
    expect(messages.system).not.toContain("keeping the exact same ids");
  });
});
