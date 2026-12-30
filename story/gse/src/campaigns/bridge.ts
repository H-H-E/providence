import { z } from "zod";
import { check, signal, type Plan } from "./expedition.js";

// Only constants and validated identifiers enter server scripts. Never interpolate narration.
export function bridge(plan:Plan, mapping:unknown) {
  check(plan);
  const roster = z.record(z.string().uuid()).parse(mapping);
  const roles = Object.keys(plan.roles);
  if(roles.some(k=>!Object.hasOwn(roster,k)) || roles.length!==Object.keys(roster).length ||
    new Set(Object.values(roster).map(s=>s.toLowerCase())).size!==roles.length)
    throw Error("Assign exactly one distinct UUID per role");
  const byId = Object.fromEntries(roles.map(k=>[roster[k]!.toLowerCase(),k]));
  const uses = (kind:string)=>plan.cards.some(c=>c.kind===kind);
  return `// Generated for one private case. Keep this file on the server.
const pvRoles = ${JSON.stringify(byId)}
const pvAllowed = ${JSON.stringify(plan.cards.map(signal))}
const pvPath = "kubejs/config/providence-log.json"
function pvRecord(player, kind, target) {
  if (!player) return
  const role = pvRoles[String(player.uuid).toLowerCase()]
  if (!role || pvAllowed.indexOf(role + " " + kind + " " + target) < 0) return
  const prior = JsonIO.read(pvPath)
  const events = prior && prior.events ? Array.from(prior.events) : []
  events.push({role:role, kind:kind, target:String(target)})
  JsonIO.write(pvPath, {events:events})
}
ItemEvents.crafted(e => pvRecord(e.player, "craft", e.item.id))
ItemEvents.rightClicked(e => {
  if (e.player.isShiftKeyDown()) pvRecord(e.player, "offer", e.item.id)
})
${uses("scan") ? 'CobblemonEvents.pokemonScanned(e => pvRecord(e.player, "scan", e.species))' : ""}
${uses("ritual") ? `
const pvRites = {}
function pvKey(e) { return String(e.level.dimension) + "/" + e.pos + "/" + e.ritualId }
ArsEvents.ritualStart(e => { pvRites[pvKey(e)] = e.player })
ArsEvents.ritualComplete(e => {
  const k = pvKey(e)
  pvRecord(pvRites[k], "ritual", e.ritualId)
  delete pvRites[k]
})` : ""}
`;
}
