import { Engine, type Bundle } from "@storylet-studio/runtime";
import type { Deck, Card, Policy } from "../schema/storylets.js";
import type { EventMessage } from "../schema/protocol.js";

export type Credit = { card: string; player: string };
export type Route = "team" | "solo";
type Box = Bundle["boxes"][number];
export function matches(c: Card, e: EventMessage) {
  if (e.eventType !== c.event) return false;
  const target =
    c.event === "player.enter_zone"
      ? e.zoneId
      : c.event === "core:block_placed"
        ? e.payload.blockId
        : c.event === "ars:spell_cast"
          ? e.payload.spellName
          : c.event === "cobblemon:pokemon_captured"
            ? e.payload.species
            : e.payload.itemId;
  return (
    c.target === undefined || (typeof target === "string" && c.target.toLowerCase() === target.toLowerCase())
  );
}

// The runtime evaluates prerequisites and single-use flags. Persist only accepted
// card IDs and contributors, never event bodies, prompts or client-provided state.
function bundle(deck: Deck): Bundle {
  const prop = (id: string) => "played_" + id;
  return {
    schema: "storylets/bundle@0",
    content: { project: "providence", version: "1.0.0", hash: "" },
    metadata: "full",
    settings: { playAdvancesTurns: 1 },
    world: { properties: [] },
    story: { properties: deck.cards.map((c) => ({ name: prop(c.id), type: "number", default: 0 })) },
    boxes: [
      {
        id: "b_case",
        gameId: "investigate",
        ranking: { specificity: false },
        fields: [],
        properties: [],
        tagGroups: [],
        handTemplates: [],
        hands: [{ id: "h_case", gameId: "evidence", rule: { slots: "unbounded" } }],
        decks: [
          {
            id: "k_case",
            gameId: "leads",
            properties: [],
            cards: deck.cards.map((c) => {
              // All operands are binary. played(self) - sum(played(prerequisites)) must equal -N.
              let ast: NonNullable<Box["decks"][number]["cards"][number]["condition"]>["ast"] = [
                "sv",
                "story",
                prop(c.id),
              ];
              for (const id of c.after) ast = ["bin", "-", ast, ["sv", "story", prop(id)]];
              return {
                id: "c_" + c.id,
                gameId: c.id,
                priority: 0,
                redraw: "always",
                condition: {
                  src:
                    [c.id, ...c.after].map((id) => "@story." + prop(id)).join(" - ") +
                    " == " +
                    -c.after.length,
                  ast: ["bin", "==", ast, ["n", -c.after.length]],
                },
                outcomes: [
                  {
                    id: "o_" + c.id,
                    gameId: "record",
                    changes: {
                      ["@story." + prop(c.id)]: { src: "1", ast: ["n", 1] },
                    },
                  },
                ],
              };
            }),
          },
        ],
      },
    ],
  };
}

export function deal(deck: Deck, records: Credit[]) {
  const game = new Engine(bundle(deck), { seed: 1 });
  for (const r of records) game.setProperty("@story.played_" + r.card, 1);
  const flow = game.openFlow("case");
  const hand = flow.deal("h_case");
  return {
    cards: deck.cards.filter((c) => hand.some((h) => h.gameId === c.id)),
    play(c: Card) {
      flow.play("c_" + c.id, "record", "h_case");
      if (game.getProperty("@story.played_" + c.id) !== 1) throw Error("Card was not played");
    },
  };
}

export function progress(policy: Policy, goal: number, records: Credit[], online: number, actor: string) {
  const players = new Set(records.map((r) => r.player));
  const needed =
    policy.mode === "adaptive" ? Math.max(2, Math.min(online, policy.contributors)) : policy.contributors;
  const team = policy.mode !== "solo" && players.size >= needed;
  const shortcut = team && (policy.mode === "optional" || policy.mode === "adaptive");
  const target = shortcut ? Math.max(needed, goal - 1) : goal;
  const reserve =
    policy.mode === "required" && players.has(actor) && goal - records.length <= needed - players.size;
  const route: Route | undefined =
    records.length >= target && (policy.mode !== "required" || team) ? (team ? "team" : "solo") : undefined;
  return { reserve, route, target, needed, contributors: players.size };
}
