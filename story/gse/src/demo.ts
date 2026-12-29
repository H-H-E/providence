import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { loadCampaign } from "./campaigns/adapt.js";
import { StoryEngine } from "./engine/story-engine.js";
import { loadLlmConfig } from "./llm/config.js";
import { LlmClient } from "./llm/provider.js";
import { GseDatabase } from "./memory/database.js";
import { CORE_CAPABILITIES, type HelloMessage, type CommandMessage } from "./schema/protocol.js";
import { loadStoryPack } from "./schema/story-pack.js";

const example = (path: string) => fileURLToPath(new URL("../../" + path, import.meta.url));
export const packPath = example("packs/switchyard.yaml");
export const campaignPath = example("campaigns/last-carriage.yaml");
export const names = ["Noura", "Tarek", "Salma", "Idris"] as const;
const roles = ["merchant", "scout", "medic", "engineer"];
const actors = ["clerk", "signalman", "nurse", "mechanic"];
export function hello(mods: string[] = []): HelloMessage {
  return {
    type: "hello", protocolVersion: "1", worldId: "test", adapter: "replay",
    modIds: ["minecraft", ...mods], capabilities: CORE_CAPABILITIES,
    eventTypes: ["npc.interact", "player.item_shown", "council.status", "council.join", "council.vote", "council.share",
      ...(mods.includes("cobblemon") ? ["cobblemon:pokemon_captured"] : [])],
    zones: [], onlinePlayers: names.map((name, i) => ({ name, playerId: "user-" + i })),
  };
}

export function simulation(mods: string[] = [], db = new GseDatabase(":memory:")) {
  const config = loadCampaign(campaignPath);
  const llm = new LlmClient(loadLlmConfig({}));
  const engine = new StoryEngine(loadStoryPack(packPath), db, llm, "test", config);
  const commands: CommandMessage[] = [];
  engine.addSink(cmd => commands.push(cmd));
  const send = (i: number, eventType: string, payload: Record<string, unknown> = {}, actorId?: string,
                nearbyPlayerIds: string[] = [], eventId: string = randomUUID()) =>
    engine.handleEvent({ type: "event", eventId, timestamp: Date.now(), eventType, playerId: "user-" + i,
      playerName: names[i], nearbyPlayerIds, actorId, payload });
  return { engine, llm, config, commands, send, connect: () => engine.handleMessage(hello(mods)) };
}

// Independent game inputs. Never read a task from the plan to manufacture its proof.
export async function play(mods: string[] = [], yes = 3, idle = -1, missingProof = -1) {
  const game = simulation(mods);
  const { engine, send } = game;
  try {
    await game.connect();
    const council = engine.council!;
    const players = [0, 1, 2, 3].filter(i => i !== idle);
    for (const i of players) await send(i, "council.join", { role: roles[i] });
    for (const i of players) await send(i, "npc.interact", {}, actors[i]);
    const meet = async (a: number, b: number) => {
      for (const [i, j] of [[a, b], [b, a]] as const) {
        if (players.includes(i)) await send(i, "council.share", { target: "user-" + j }, undefined,
          players.includes(j) ? ["user-" + j] : []);
      }
    };
    await meet(0, 1);
    await meet(2, 3);
    const samples = ["minecraft:paper", "minecraft:rail", "minecraft:water_bucket",
      mods.includes("create") && !mods.includes("cobblemon") ? "create:cogwheel" : "minecraft:iron_ingot"];
    for (const i of players) {
      if (i === missingProof) continue;
      if (i === 2 && mods.includes("cobblemon")) {
        await send(i, "cobblemon:pokemon_captured", { types: ["electric"], species: "Shinx", level: 9 });
      } else await send(i, "player.item_shown", { itemId: samples[i] });
    }
    await meet(0, 2);
    await meet(1, 3);
    for (const i of players) await send(i, "council.vote", { vote: i < yes ? "families" : "pump" });
    await engine.flushMacro();
    const state = council.read();
    return { state, active: engine.getWorldState().activeNodeIds, notes: names.map((_, i) => council.notes("user-" + i)),
      final: council.objective("user-0")?.description, broadcasts: game.commands.filter(c => c.capability === "core:world_announce") };
  } finally {
    engine.db.close();
  }
}

export async function demo() {
  const { state, final } = await play();
  console.log("The Last Carriage | simulated events, authored plan, no model calls");
  state.plan.threads.forEach((row, i) => console.log(names[i], "—", row.start, row.clue, row.proof));
  for (const link of state.links) console.log(["Noura + Tarek", "Salma + Idris", "Noura + Salma", "Tarek + Idris"][link], state.plan.discoveries[link]);
  console.log(final);
  for (const mods of [["create"], ["cobblemon"]]) {
    const run = await play(mods);
    console.log(mods[0], run.state.plan.threads.map(t => t.task).join(", "), run.active);
  }
  for (const [i, name] of names.entries()) {
    const run = await play([], 3, i);
    console.log("Without", name, "—", run.active, "exchanges", run.state.links.length, "of 4");
  }
}
