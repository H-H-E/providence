import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoryEngine } from "./engine/story-engine.js";
import { GseDatabase } from "./memory/database.js";
import { LlmClient } from "./llm/provider.js";
import { loadLlmConfig } from "./llm/config.js";
import { loadStoryPack, serverPack, StoryPackSchema } from "./schema/story-pack.js";
import { hello } from "./demo.js";
import type { Policy } from "./schema/storylets.js";
import type { CommandMessage } from "./schema/protocol.js";
import { preview } from "./tools/preview.js";

async function play(mode: Policy["mode"], contributors = 2, path = ":memory:", mod = "create") {
  const pack = loadStoryPack("../packs/live/" + mod + ".yaml");
  pack.plot.cooperation = { mode, contributors };
  const db = new GseDatabase(path);
  const engine = new StoryEngine(pack, db, new LlmClient(loadLlmConfig({}), db), "test");
  const out: CommandMessage[] = [];
  engine.addSink((c) => out.push(c));
  await engine.handleMessage(hello([mod]));
  const commands = (i: number) =>
    out.filter((c) => c.capability === "core:journal_sync" && c.params.playerId === "user-" + i);
  const send = (i: number, item: string, id = randomUUID() as string) =>
    engine.handleMessage({
      type: "event",
      timestamp: Date.now(),
      eventId: id,
      playerId: "user-" + i,
      nearbyPlayerIds: [],
      eventType:
        item === "join" ? "dialogue.choice" : item === "leave" ? "player.leave" : "player.item_shown",
      actorId: "guide",
      payload: item === "join" ? { choiceId: "lead:survey" } : { itemId: mod + ":" + item },
    });
  const row = (i: number) => db.findLatestCaseForPlayer("test", "user-" + i);
  return { db, engine, pack, send, row, last: (i: number) => commands(i).at(-1)!.params };
}

describe("live Storylet journals", () => {
  for (const [mod, sequence] of Object.entries({
    create: ["shaft", "cogwheel", "belt_connector", "steam_whistle"],
    cobblemon: ["oran_berry", "red_apricorn", "pecha_berry", "sitrus_berry"],
    ars_nouveau: ["source_gem", "source_jar", "fire_essence", "wand"],
  }))
    it(mod + " persists four contributions with private hands and one ending", async () => {
      const dir = mkdtempSync(join(tmpdir(), "storylet-"));
      const path = join(dir, "server.sqlite");
      let g = await play("required", 4, path, mod);
      try {
        await g.send(0, sequence[0]!);
        expect(g.row(0)).toBeNull();
        for (let i = 0; i < 4; i++) await g.send(i, "join");
        await g.send(2, sequence[3]!);
        expect(g.last(2).done).toHaveLength(0);
        await g.send(0, sequence[0]!, "once");
        await g.send(1, sequence[1]!, "once");
        await g.send(0, sequence[1]!);
        expect(g.last(1).done).toHaveLength(1);
        expect(g.last(0).objectives).toMatchObject([{ id: "handoff" }]);
        await g.send(1, sequence[1]!);
        g.db.close();
        g = await play("required", 4, path, mod);
        expect(g.last(2).done).toHaveLength(2);
        await g.send(2, sequence[2]!);
        expect(g.row(0)?.closedAt).toBeNull();
        await g.send(3, sequence[3]!);
        for (let i = 0; i < 4; i++) {
          expect(g.row(i)?.closedAt).toBeTruthy();
          g.engine.syncJournal("user-"+i);
          expect(g.last(i).done).toHaveLength(5);
          expect(JSON.stringify(g.last(i).done)).toContain("Shared discovery");
        }
      } finally {
        g.db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  it("isolates solo acceptances and ignores a macro bypass", async () => {
    const g = await play("solo");
    try {
      await g.send(0, "join");
      await g.send(1, "join");
      expect(g.row(0)?.caseId).not.toEqual(g.row(1)?.caseId);
      const node = g.pack.plot.nodes[0]!;
      g.engine.completeOutcome(node, node.outcomes[0]!, undefined, g.row(0)!.caseId);
      expect(g.row(0)?.closedAt).toBeNull();
      for (const item of ["shaft", "cogwheel", "gearshift", "steam_whistle"]) await g.send(0, item);
      expect(JSON.stringify(g.last(0).done)).toContain("Personal discovery");
      expect(g.last(1).done).toHaveLength(0);
    } finally {
      g.db.close();
    }
  });
  it.each(["optional", "interconnected", "adaptive"] as const)(
    "%s enforces the selected cost",
    async (mode) => {
      const g = await play(mode, mode === "adaptive" ? 4 : 2);
      try {
        for (let i = 0; i < 3; i++) await g.send(i, "join");
        await g.send(0, "shaft");
        await g.send(1, "cogwheel");
        if (mode === "adaptive") await g.send(2, "leave");
        await g.send(0, "belt_connector");
        if (mode === "interconnected") {
          expect(g.row(0)?.closedAt).toBeNull();
          await g.send(1, "steam_whistle");
        }
        expect(JSON.stringify(g.last(0).done)).toContain("Shared discovery");
      } finally {
        g.db.close();
      }
    },
  );
  it("refuses a missing mod and cyclic deck, previews initial choices", async () => {
    const g = await play("required");
    try {
      await expect(g.engine.handleMessage(hello())).rejects.toThrow("Missing mod");
      const result = preview(g.pack, loadLlmConfig({}));
      expect(result.nodes[0]!.cards!.filter((c) => c.ready)).toHaveLength(2);
      const deck = g.pack.plot.nodes[0]!.storylets!;
      deck.cards[4]!.after = ["shaft", "cog", "belt", "switch"];
      expect(() => StoryPackSchema.parse(g.pack)).toThrow(/unreachable/);
      deck.cards[0]!.after = ["belt"];
      expect(() => StoryPackSchema.parse(g.pack)).toThrow(/circular/);
    } finally {
      g.db.close();
    }
  });
});

it("uses the accepted lead policy and respects a server override without changing the pack", async () => {
  const g = await play("required", 4);
  try {
    g.pack.leads[0]!.cooperation = { mode: "solo", contributors: 2 };
    const forced = serverPack(g.pack, '{"mode":"optional","contributors":3}');
    expect(forced.leads[0]!.cooperation).toBeUndefined();
    expect(forced.plot.cooperation?.contributors).toBe(3);
    expect(() => serverPack(g.pack, '{"mode":"required","contributors":5}')).toThrow(/contributors/);
    await g.send(0, "join");
    await g.send(1, "join");
    expect(g.row(0)?.caseId).not.toEqual(g.row(1)?.caseId);
  } finally {
    g.db.close();
  }
});

it("shows which choices disappear when a pack disables a recipe", () => {
  const pack = loadStoryPack("../packs/live/create.yaml");
  const result = preview(pack, loadLlmConfig({}), ["create:shaft"]).nodes[0]!;
  expect(result.packDefaultCosts).toMatchObject({ soloReachable: null, teamReachable: false });
  expect(result.cards!.find((c) => c.id === "belt")!.blockedBy).toEqual(["shaft"]);
  expect(result.reachableActions).toBe(2);
  expect(preview(pack, loadLlmConfig({})).nodes[0]!.reachableActions).toBe(5);
});
