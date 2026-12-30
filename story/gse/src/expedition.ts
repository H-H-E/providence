import { readFileSync, watchFile, unwatchFile } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { bridge } from "./campaigns/bridge.js";
import { blueprint, check, discover, direct, replay, signal } from "./campaigns/expedition.js";
import { LlmClient } from "./llm/provider.js";
import { loadLlmConfig } from "./llm/config.js";

const [config, registry, argument, mode] = process.argv.slice(2);
if (!config || !registry) throw Error("Supply a pack YAML and either --demo or an AMI registry JSON");
const read = (path:string) => readFileSync(path, "utf8");
const print = (value:unknown) => console.log(JSON.stringify(value, null, 2));
const pack = parse(read(config));
const demo = registry === "--demo";
const source = blueprint.parse(pack.plan);
const enabled = z.array(z.string()).parse(pack.enabled);
const plan = discover(source, demo ? pack.fixture : JSON.parse(read(registry)), enabled);

if (demo) {
  print(replay(plan, pack.events));
} else if (argument === "--preview") {
  print({
    supported: plan.cards.map(signal),
    missing: source.cards.filter(c => !plan.cards.some(a=>a.id===c.id)).map(signal),
  });
  print(replay(plan, []));
} else if (argument === "--direct") {
  const config = loadLlmConfig();
  if (config.macro.provider === "mock") throw Error("Configure an explicit macro provider or use --demo");
  print({ plan:await direct(plan, new LlmClient(config)), enabled });
} else if (!argument) {
  throw Error("Supply an event log, --preview or --direct");
} else if (mode === "--bridge") {
  console.log(bridge(plan, parse(read(argument))));
} else if (mode === "--watch") {
  check(plan);
  let previous = "";
  const refresh = () => {
    try {
      const result = replay(plan, JSON.parse(read(argument)).events);
      if (JSON.stringify(result) !== previous) print(result);
      previous = JSON.stringify(result);
      if (result.ending) unwatchFile(argument);
    } catch (e) {
      console.error("Waiting for a complete event log", e);
    }
  };
  watchFile(argument, {interval:1000}, refresh);
  refresh();
} else {
  print(replay(plan, JSON.parse(read(argument)).events));
}
