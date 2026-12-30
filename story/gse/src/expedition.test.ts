import {expect,test} from "vitest";
import {parse} from "yaml";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {randomUUID} from "node:crypto";
import {blueprint,check,discover,direct,replay} from "./campaigns/expedition.js";
import {bridge} from "./campaigns/bridge.js";

for(const [name,winner] of Object.entries({create:"strike",ars:"pay",cobblemon:"refuge"})){
  const pack=parse(readFileSync("expeditions/"+name+".yaml","utf8"));
  const p=discover(blueprint.parse(pack.plan),pack.fixture,pack.enabled);
  test(name+" validates both routes and requires everyone",()=>{
    expect(check(p)).toHaveLength(2);
    expect(replay(p,pack.events).ending).toBe(winner);
    for(const role of Object.keys(p.roles)){
      const rest=pack.events.filter((e:{role:string})=>e.role!==role);
      expect(replay(p,rest).ending).toBeUndefined();
    }
    expect(()=>check(discover(p,{items:[]},pack.enabled))).toThrow();
    const broken=structuredClone(p);
    broken.cards[0]!.needs=[broken.cards[0]!.id];
    expect(()=>check(broken)).toThrow();
  });
  test(name+" generated server script with simulated event handlers",()=>{
    const roster=Object.fromEntries(Object.keys(p.roles).map(k=>[k,randomUUID()]));
    const handlers:Record<string,(e:unknown)=>void>={};
    const hooks=new Proxy({},{get:(_,k:string)=>(fn:(e:unknown)=>void)=>handlers[k]=fn});
    let log={events:[]};
    runInNewContext(bridge(p,roster),{ItemEvents:hooks,ArsEvents:hooks,CobblemonEvents:hooks,
      JsonIO:{read:()=>log,write:(_:string,v:typeof log)=>log=JSON.parse(JSON.stringify(v))}});
    for(const e of pack.events){
      const event={player:{uuid:roster[e.role],isShiftKeyDown:()=>true},item:{id:e.target},
        species:e.target,ritualId:e.target,pos:"1",level:{dimension:"overworld"}};
      if(e.kind==="ritual") handlers.ritualStart!(event);
      const hook:Record<string,string>={craft:"crafted",offer:"rightClicked",scan:"pokemonScanned",ritual:"ritualComplete"};
      handlers[hook[e.kind]!]!(event);
    }
    expect(log.events).toEqual(pack.events);
    expect(replay(p,log.events).ending).toBe(winner);
  });
  test(name+" model cannot replace game rules",async()=>{
    await expect(direct(p,{adaptCampaign:async()=>({title:"x",scenes:{},commands:["op"]})})).rejects.toThrow();
  });
}

test("director adaptations must preserve evidence and reachability",async()=>{
  const pack=parse(readFileSync("expeditions/create.yaml","utf8"));
  const p=blueprint.parse(pack.plan);
  const draft=structuredClone(p);
  draft.cards[0]!.needs=["gear"];
  const llm={adaptCampaign:async()=>draft};
  expect((await direct(p,llm)).cards[0]!.needs).toEqual(["gear"]);
  draft.cards[1]!.needs=["ledger"];
  await expect(direct(p,llm)).rejects.toThrow();
  draft.cards[1]!.target="minecraft:diamond";
  await expect(direct(p,llm)).rejects.toThrow("evidence");
});

test.each([
  ["ars", "growth record oath burn", "burn"],
  ["create", "ledger gear link bypass", "bypass"],
  ["cobblemon", "sight public quota stock", "stock"],
])("%s accepts the other route and ignores duplicates", (name,route,outcome)=>{
  const pack=parse(readFileSync("expeditions/"+name+".yaml","utf8"));
  const p=blueprint.parse(pack.plan);
  const events=route.split(" ").map(id=>{
    const {role,kind,target}=p.cards.find(c=>c.id===id)!;
    return {role,kind,target};
  });
  const result=replay(p,[events.at(-1),...events.flatMap(e=>[e,e]),...pack.events]);
  expect(result.ending).toBe(outcome);
  expect(result.history).toHaveLength(events.length);
});

test("a pack with no shaft selects only the authorized substitute",()=>{
  const pack=parse(readFileSync("expeditions/create.yaml","utf8"));
  const source=blueprint.parse(pack.plan);
  pack.fixture.items=pack.fixture.items.filter((i:{id:string})=>i.id!=="create:shaft");
  const p=discover(source,pack.fixture,pack.enabled);
  expect(replay(p,pack.events).available).toEqual(["kit offer minecraft:iron_ingot"]);
  const denied=pack.enabled.filter((s:string)=>!s.endsWith("iron_ingot"));
  expect(()=>check(discover(source,pack.fixture,denied))).toThrow();
});
