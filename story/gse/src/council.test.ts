import { expect, it, vi } from "vitest";
import { play, simulation, packPath } from "./demo.js";
import { validateStoryPackPath } from "./validator/validate-pack.js";

it("validates the example pack", () => expect(validateStoryPackPath(packPath).errors).toEqual([]));
it.each([0,1,2,3])("cannot skip witness %i or their evidence", async i => {
  expect((await play([], 3, i)).active).toEqual(["platform"]);
  expect((await play([], 3, -1, i)).state.result).toBeUndefined();
});
it.each([1,2,3])("resolves only after four sealed ballots (%i for families)", async n => {
  const run = await play([], n);
  expect(run.state.links).toEqual([0,1,2,3]);
  expect(run.active).toEqual(["departure"]);
  expect(run.state.result).toBe(n === 2 ? 2 : n > 2 ? 0 : 1);
  expect(run.notes[0]).not.toContain(run.state.plan.threads[1]!.clue);
});
it.each(["create","cobblemon"])("uses supported evidence for %s", async mod => {
  const run = await play([mod]);
  expect(run.active).toEqual(["departure"]);
  expect(run.state.plan.threads.map(t => t.task)).toContain(mod === "create" ? "cog" : "battery");
});
it("rejects invented tasks, retries and preserves the validated plan across reconnect", async () => {
  const {source, profile, ...plan} = (await play()).state.plan;
  const g = simulation();
  try {
    g.config.adaptation = "required";
    g.llm.config.macro.provider = "openai";
    const bad = structuredClone(plan);
    bad.threads[0]!.task = "illegal";
    const stub = vi.spyOn(g.llm, "adaptCampaign").mockResolvedValueOnce(bad).mockResolvedValue(plan);
    await g.connect();
    await g.send(0,"council.join",{role:"merchant"});
    await g.connect();
    expect(stub).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(stub.mock.calls)).not.toMatch(/Noura|user-0/);
    expect(g.engine.council!.read().seats[0]?.id).toBe("user-0");
  } finally { g.engine.db.close(); }
});
