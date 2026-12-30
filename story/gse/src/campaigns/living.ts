import { Engine, type Bundle } from "@storylet-studio/runtime";
import { createHash } from "node:crypto";
import { z } from "zod";

const key = z.string().regex(/^[a-z][a-z_]{0,35}$/).refine(k=>!(k in Object.prototype));
const values = z.record(key,z.number().int().min(-100).max(100));
export const rules = z.object({
  stock: values,
  actions: z.record(key,z.record(key,values))
}).strict().superRefine(({stock,actions},ctx)=>{
  const fail=(message:string)=>ctx.addIssue({code:"custom",message});
  if(Object.values(stock).some(n=>n<0)) fail("Negative starting stock");
  if(Object.keys(actions).length!==5 || !actions.weather) fail("Need weather and four players");
  for(const cards of Object.values(actions)){
    if(!Object.values(cards).some(v=>Object.values(v).every(n=>n>=0))) fail("Missing free move");
    for(const delta of Object.values(cards)){
      if(Object.keys(delta).some(k=>!(k in stock))) fail("Unknown stock");
      if(Object.values(delta).filter(x=>x<0).length>1) fail("Only one cost per move");
    }
  }
});
type Rules = z.infer<typeof rules>;
type Box = Bundle["boxes"][number];
function box(owner:string, moves:Rules["actions"][string]):Box {
  return {
    id:"b_"+owner, gameId:owner, ranking:{specificity:false},fields:[],properties:[],tagGroups:[],
    handTemplates:[],hands:[{id:"h_"+owner,gameId:"hand_"+owner,rule:{slots:owner==="weather"?1:2}}],
    decks:[{id:"k_"+owner,gameId:"deck_"+owner,properties:[],
      cards:Object.entries(moves).map(([move,delta])=>{
        const cost=Object.entries(delta).find(([,n])=>n<0);
        const id=owner+"_"+move;
        return {id:"c_"+id,gameId:move,priority:0,redraw:"always",
          ...(cost?{condition:{src:"@story."+cost[0]+" >= "+(-cost[1]),
            ast:["bin",">=",["sv","story",cost[0]],["n",-cost[1]]]}}:{}),
          outcomes:[{id:"o_"+id,gameId:"take",changes:Object.fromEntries(
            Object.entries(delta).map(([k,n])=>["@story."+k,{
              src:"@story."+k+" + ("+n+")",ast:["bin","+",["sv","story",k],["n",n]]
            }]))}]
        };
      })}]
  };
}

export const turn = z.object({move:key,note:z.string().trim().min(1).max(500)}).strict();
export function simulate(raw:unknown, seed:number, input:unknown, resume=false) {
  const pack=rules.parse(raw);
  const journal=z.array(turn).parse(input);
  const actors=["weather",...Object.keys(pack.actions).filter(k=>k!=="weather")];
  const bundle:Bundle={
    schema:"storylets/bundle@0",content:{project:"providence",version:"1.0.0",
      hash:createHash("sha256").update(JSON.stringify(pack)).digest("hex")},
    metadata:"full",settings:{playAdvancesTurns:1},world:{properties:[]},
    story:{properties:Object.entries(pack.stock).map(([name,n])=>({name,type:"number",default:n}))},
    boxes:actors.map(k=>box(k,pack.actions[k]!))
  };
  let engine=new Engine(bundle,{seed});
  actors.forEach((k,i)=>engine.openFlow(k,{seed:seed+i*103}));
  const state=()=>Object.fromEntries(Object.keys(pack.stock).map(k=>[k,engine.getProperty("@story."+k)]));
  const history=[];
  let index=0;
  for(let session=1;;session++){
    for(const actor of actors){
      const flow=engine.getFlow(actor)!;
      const hand="h_"+actor;
      const options=flow.deal(hand).map(c=>c.gameId);
      const entry=actor==="weather"?{move:options[0],note:""}:journal[index++];
      if(!entry) return {history,session,actor,stock:state(),options};
      if(!entry.move || !options.includes(entry.move)) throw Error(actor+" cannot play "+entry.move);
      flow.play("c_"+actor+"_"+entry.move,"take",hand);
      history.push({session,actor,options,...entry,stock:state()});
    }
    const save=JSON.parse(JSON.stringify(engine.saveGame()));
    engine=new Engine(bundle,{seed});
    engine.loadGame(save);
    if(!resume && index===journal.length) return {history,session,actor:"break",stock:state(),options:[]};
  }
}
