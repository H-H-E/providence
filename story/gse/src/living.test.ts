import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { simulate } from "./campaigns/living.js";

const read=(file:string)=>parse(readFileSync("sandbox/"+file,"utf8"));
for(const [pack,alt,lost,gained] of [
  ["create","turn_crank","move_train","carry_passengers"],
  ["cobblemon","tag","guard_nest","map_grove"],
  ["ars","harvest","scry","decipher"],
] as const){
  const rules=read(pack+".yaml"), log=read(pack+".json");
  it(pack+" deals a new hand to Kit when only Bo changes",()=>{
    const before=simulate(rules,271,[log[0]]);
    const after=simulate(rules,271,[{move:alt,note:"Alternate"}]);
    expect(before.options).toContain(lost);
    expect(after.options).not.toContain(lost);
    expect(after.options).toContain(gained);
    expect(after.actor).toBe("kit");
    expect(()=>simulate(rules,271,[{move:alt,note:"Alternate"},log[1]])).toThrow("cannot play");
  });
  it(pack+" resumes three sessions without relying on prose",()=>{
    const result=simulate(rules,271,log);
    expect(result.session).toBe(3);
    expect(result.history).toHaveLength(15);
    expect(result.actor).toBe("break");
    expect(result.history.every(e=>Object.values(e.stock).every(n=>Number(n)>=0))).toBe(true);
    const blank=log.map(({move}:{move:string})=>({move,note:"x"}));
    expect(simulate(rules,271,blank).stock).toEqual(result.stock);
    for(let i=0;i<12;i++){
      const next=simulate(rules,271,log.slice(0,i),true);
      expect(next.options).toEqual(result.history.filter(e=>e.actor!=="weather")[i]!.options);
    }
  });
}
