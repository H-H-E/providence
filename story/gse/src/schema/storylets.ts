import { z } from "zod";

const id = z.string().regex(/^[a-z][a-z0-9_]{0,40}$/);
const line = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .regex(/^[^\x00-\x1f§]+$/);
export const Cooperation = z
  .object({
    mode: z.enum(["solo", "optional", "interconnected", "required", "adaptive"]),
    contributors: z.number().int().min(2).max(32).default(2),
  })
  .strict();
export type Policy = z.infer<typeof Cooperation>;
export const defaultPolicy: Policy = { mode: "optional", contributors: 2 };

const card = z
  .object({
    id,
    title: line,
    result: line,
    after: z.array(id).default([]),
    event: z.enum([
      "player.item_shown",
      "core:item_crafted",
      "core:item_smelted",
      "core:block_placed",
      "player.enter_zone",
      "cobblemon:pokemon_captured",
      "ars:spell_cast",
    ]),
    target: line.optional(),
  })
  .strict();
export const Storylets = z
  .object({
    mod: id.optional(),
    goal: z.number().int().min(2).max(32),
    cards: z.array(card).min(2).max(32),
  })
  .strict()
  .superRefine(({ goal, cards }, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (goal > cards.length) fail("Goal exceeds available cards");
    if (new Set(cards.map((c) => c.id)).size !== cards.length) fail("Duplicate card ID");
    const seen = new Map<string, Set<string>>();
    for (const c of cards) {
      if (
        c.target &&
        !["ars:spell_cast", "cobblemon:pokemon_captured"].includes(c.event) &&
        !/^[a-z0-9_./:-]+$/.test(c.target)
      )
        fail("Invalid evidence ID on " + c.id);
      if (!c.target && !["ars:spell_cast", "cobblemon:pokemon_captured"].includes(c.event))
        fail("Target required on " + c.id);
      if (
        cards.some(
          (b) =>
            b !== c &&
            b.event === c.event &&
            (!b.target || !c.target || b.target.toLowerCase() === c.target.toLowerCase()),
        )
      )
        fail("Ambiguous evidence on " + c.id);
      if (new Set(c.after).size !== c.after.length) fail("Repeated dependency on " + c.id);
    }
    for (let i = 0; i < cards.length; i++)
      for (const c of cards)
        if (!seen.has(c.id) && c.after.every((k) => seen.has(k))) {
          const prerequisites = new Set(c.after.flatMap((k) => [k, ...seen.get(k)!]));
          if (prerequisites.size >= goal) fail("Card unreachable before goal: " + c.id);
          seen.set(c.id, prerequisites);
        }
    if (seen.size !== cards.length) fail("Missing or circular card prerequisites");
  });
export type Deck = z.infer<typeof Storylets>;
export type Card = Deck["cards"][number];
