import { z } from "zod";
import type { LlmClient } from "../llm/provider.js";

const key = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/).refine(k=>!(k in Object.prototype) && k!=="prototype");
const prose = z.string().trim().min(1).max(400).regex(/^[^\x00-\x1f§]+$/);
const item = z.string().regex(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/);
const proof = z.object({
  role: key, kind: z.enum(["craft","offer","scan","ritual"]), target: item
}).strict();
const card = proof.extend({
  id: key, needs: z.array(key).default([]), excludes: z.array(key).default([]),
  trust: z.number().int().default(0), change: z.number().int().default(0),
  ending: z.boolean().default(false), scene: prose,
  alternatives: z.array(proof.omit({role:true}).extend({scene:prose})).max(8).default([])
});
export const blueprint = z.object({
  title: prose, witness: prose, roles: z.record(key, prose),
  cards: z.array(card).min(2).max(16)
}).strict();
export type Plan = z.infer<typeof blueprint>;
type State = Set<string>;
export const registry = z.object({items:z.array(z.object({id:item}))});
export const feed = z.array(proof);
export const signal = (c:z.infer<typeof proof>) => [c.role,c.kind,c.target].join(" ");

export function discover(plan:Plan, dump:unknown, enabled:string[]) {
  const items = new Set(registry.parse(dump).items.map(i=>i.id));
  const cards = plan.cards.flatMap(({alternatives,...card})=>{
    const candidates = [card, ...alternatives.map(alt=>({...card,...alt}))];
    const choice = candidates.find(c=>enabled.includes(signal(c)) &&
      (c.kind==="scan" || c.kind==="ritual" || items.has(c.target)));
    return choice ? [{...choice,alternatives:[]}] : [];
  });
  return {...plan,cards};
}

function standing(p:Plan, s:State) {
  return p.cards.reduce((v,c)=>v+(s.has(c.id)?c.change:0),0);
}
function next(p:Plan,s:State) {
  const score = standing(p,s);
  return p.cards.filter(c=>!s.has(c.id) && c.trust<=score &&
    c.needs.every(x=>s.has(x)) && !c.excludes.some(x=>s.has(x)));
}

// Enumerate all attainable fact sets. No accepted move can strand a party.
export function check(p:Plan) {
  const ids = new Set(p.cards.map(c=>c.id));
  if(ids.size!==p.cards.length || !ids.size) throw Error("Missing or duplicate cards");
  const roles = Object.keys(p.roles);
  if(roles.length<2 || p.cards.some(c=>!roles.includes(c.role) ||
    [...c.needs,...c.excludes].some(x=>!ids.has(x)))) throw Error("Unknown role or missing prerequisite");
  const visited = new Set<string>(), seen = new Set<string>(), outcomes = new Set<string>();
  function walk(s:State) {
    const k = [...s].sort().join(",");
    if(visited.has(k)) return;
    visited.add(k);
    const options = next(p,s);
    if(!options.length) throw Error("Dead end after "+k);
    if(new Set(options.map(signal)).size!==options.length) throw Error("Ambiguous proof");
    for(const c of options) {
      seen.add(c.id);
      const after = new Set([...s,c.id]);
      if(!c.ending) walk(after);
      else {
        for(const role of roles) {
          if(!p.cards.some(a=>a.role===role && after.has(a.id)))
            throw Error("Ending bypasses "+role);
        }
        outcomes.add(c.id);
      }
    }
  }
  walk(new Set());
  for(const id of ids) if(!seen.has(id)) throw Error("Unreachable "+id);
  return [...outcomes];
}

export function replay(p:Plan, events:unknown) {
  const outcomes = check(p);
  const facts:State = new Set();
  const history:string[] = [];
  let ending:string|undefined;
  for(const ev of feed.parse(events)) {
    if(ending) break;
    const c = next(p,facts).find(a=>signal(a)===signal(ev));
    if(!c) continue;
    facts.add(c.id);
    history.push(c.role+" · "+c.scene+" ("+p.witness+" trust "+standing(p,facts)+")");
    if(c.ending) ending=c.id;
  }
  return {title:p.title, outcomes, history, ending, available:ending?[]:next(p,facts).map(signal)};
}

// Let the macro director change dependencies and scenes within the pack's evidence budget.
export async function direct(p:Plan,llm:Pick<LlmClient,"adaptCampaign">) {
  check(p);
  const result = await llm.adaptCampaign(
    "Return the same campaign JSON shape. Adapt title, scenes and needs to the pack. " +
    "Keep IDs, roles, evidence, trust, exclusions and ending flags. Make clues cross roles. " +
    "Every possible ending must require all players. Plain text only.",
    JSON.stringify(p));
  const proposal = blueprint.parse(result);
  const cards = p.cards.map(original=>{
    const draft = proposal.cards.find(c=>c.id===original.id);
    if(!draft || signal(draft)!==signal(original)) throw Error("Missing or changed evidence");
    return {...original,scene:draft.scene,needs:draft.needs};
  });
  const adapted = {...p,title:proposal.title,cards};
  check(adapted);
  return adapted;
}
