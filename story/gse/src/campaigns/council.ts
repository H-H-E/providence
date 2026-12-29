import type { GseDatabase } from "../memory/database.js";
import type { EventMessage, HelloMessage } from "../schema/protocol.js";
import type { StoryPack } from "../schema/story-pack.js";
import type { CapabilityRegistry } from "../engine/capability-registry.js";
import type { LlmClient } from "../llm/provider.js";
import { adapt, catalog, matches, pairs, validatePlan, type Campaign, type Plan, type Task } from "./adapt.js";

type Seat = { id: string; clue?: boolean; proof?: boolean; vote?: number };
type State = {
  plan: Plan;
  settings: string;
  seats: (Seat | null)[];
  links: number[];
  milestones: string[];
  result?: number;
  accepted: string[];
};
type Update = { recipients: string[]; message: string; resolved?: boolean; refresh?: boolean };

const current = (s: State, i: number) => pairs.findIndex((pair, j) => pair.some(p => p === i) && !s.links.includes(j));
const count = (s: State) => s.seats.filter(seat => seat?.vote === 0).length;
const seatIndex = (s: State, id: string) => s.seats.findIndex(seat => seat?.id === id);

// The model can write a scenario, never mutate evidence, select winners, issue
// commands or read ballots. Keep the private ledger out of facts and NPC prompts.
export class Council {
  private readonly invites = new Map<string, { to: string; index: number; expires: number }>();
  private constructor(private db: GseDatabase, private world: string, readonly config: Campaign,
    readonly pack: StoryPack, private tasks: Task[], private milestones: Task[], readonly plan: Plan) {}

  static async open(db: GseDatabase, config: Campaign | undefined, pack: StoryPack, msg: HelloMessage,
    caps: CapabilityRegistry, llm: LlmClient): Promise<Council | undefined> {
    const row = db.db.prepare("SELECT state FROM councils_v1 WHERE world_id=?").get(msg.worldId);
    if (!config) {
      if (row) throw Error("Restore the campaign config for this save.");
      return;
    }
    const available = catalog(config, pack, msg, caps);
    const settings = JSON.stringify({ ...config, base: undefined, pack: pack.manifest.id, version: pack.manifest.version });
    let s: State;
    if (row) {
      s = JSON.parse(String(row.state));
      if (s.settings !== settings) throw Error("Campaign or pack changed. Restore config or use a fresh database.");
      const { source, profile, ...original } = s.plan;
      validatePlan(original, available);
    } else {
      const plan = await adapt(config, available, llm);
      s = { plan, settings, seats: [null, null, null, null], links: [], milestones: [], accepted: [] };
      db.db.prepare("INSERT INTO councils_v1 VALUES (?, ?)").run(msg.worldId, JSON.stringify(s));
    }
    const tasks = s.plan.threads.map(t => config.tasks.find(a => a.id === t.task)!);
    return new Council(db, msg.worldId, config, pack, tasks, available.milestones, s.plan);
  }

  read(): State {
    return JSON.parse(String(this.db.db.prepare("SELECT state FROM councils_v1 WHERE world_id=?").get(this.world)!.state));
  }

  blocksEnding() {
    const s = this.read();
    return s.result === undefined || s.milestones.length !== this.milestones.length;
  }

  private result(s: State) {
    const n = count(s);
    const votes = this.config.votes;
    return n + " " + votes[0]!.id + ", " + (4 - n) + " " + votes[1]!.id + ". " + this.plan.endings[s.result!];
  }

  private name(s: State, role: number) {
    const seat = s.seats[role];
    return seat && this.db.getPlayer(seat.id)?.name || "the " + this.config.roles[role]!.id;
  }

  objective(id: string) {
    const s = this.read();
    const i = seatIndex(s, id);
    const make = (description: string, actorId?: string, zoneId?: string) => ({
      id: "council", scope: "player" as const, title: this.config.title + (i < 0 ? "" : " • " + this.config.roles[i]!.id),
      description, ...(actorId ? { actorId } : {}), ...(zoneId ? { zoneId } : {}),
    });
    if (s.result !== undefined) return make(this.result(s));
    if (i < 0) {
      const open = this.config.roles.filter((_, j) => !s.seats[j]).map(r => r.id);
      return open.length ? make("Choose /pvs council join <role>. Open roles include " + open.join(", ") + ".") : undefined;
    }
    const seat = s.seats[i]!;
    const thread = this.plan.threads[i]!;
    const task = this.tasks[i]!;
    if (!seat.clue) {
      const npc = this.pack.cast.find(n => n.id === thread.contact)!;
      return make("Visit " + npc.name + ". " + thread.start, npc.id);
    }
    const j = current(s, i);
    if (j >= 2 && !seat.proof) return make(task.label, task.actor, task.zone);
    if (j >= 0) {
      const peer = pairs[j]!.find(r => r !== i)!;
      return make("Meet " + this.name(s, peer) + " within six blocks. Both use /pvs council share <player>. " +
        (j < 2 ? thread.clue : thread.proof));
    }
    if (s.links.length < pairs.length) return make("Your evidence is in. The other pair must compare their findings.");
    if (seat.vote !== undefined) return make("Your vote is sealed. Waiting for the other delegates.");
    return make("Use /pvs council vote <choice>. " + this.config.votes.map(v => v.id + " — " + v.label).join(" / "));
  }

  notes(id: string): string[] {
    const s = this.read();
    const i = seatIndex(s, id);
    if (i < 0) return [];
    const seat = s.seats[i]!;
    const row = this.plan.threads[i]!;
    const reports = s.links.filter(j => pairs[j]!.some(p => p === i)).map(j => this.plan.discoveries[j]!);
    return [seat.clue && row.clue, reports[0], seat.proof && row.proof, reports[1],
      seat.vote !== undefined && "Your vote • " + this.config.votes[seat.vote]!.id].filter((v): v is string => !!v);
  }

  handle(e: EventMessage): Update | undefined {
    const id = e.playerId;
    if (!id) return;
    const cmd = e.eventType.startsWith("council.");
    const tell = (message: string, recipients = [id]): Update => ({ recipients, message });
    if (e.eventType === "player.leave") {
      this.invites.delete(id);
      for (const [from, req] of this.invites) if (req.to === id) this.invites.delete(from);
      return;
    }
    if (!cmd && e.eventType !== "npc.interact" && ![...this.tasks, ...this.milestones].some(t => t.event === e.eventType)) return;
    return this.db.transaction(() => {
      const s = this.read();
      if (s.accepted.includes(e.eventId)) return;
      const i = seatIndex(s, id);
      const save = (update?: Update) => {
        s.accepted.push(e.eventId);
        this.db.db.prepare("UPDATE councils_v1 SET state=? WHERE world_id=?").run(JSON.stringify(s), this.world);
        return update && { ...update, refresh: true };
      };
      const earned = this.milestones.filter(t => !s.milestones.includes(t.id) && matches(t, e));
      for (const item of earned) s.milestones.push(item.id);
      if (s.result !== undefined) return cmd ? tell(this.result(s)) : earned.length ? save() : undefined;
      if (e.eventType === "council.status") return tell(this.objective(id)?.description ?? "All four roles are taken.");
      if (e.eventType === "council.join") {
        const pick = this.config.roles.findIndex(r => r.id === e.payload.role);
        if (pick < 0 || i >= 0 || s.seats[pick]) return tell("Each player can hold one open role. Use /pvs council to check yours.");
        s.seats[pick] = { id };
        return save(tell(this.plan.threads[pick]!.start));
      }
      if (i < 0) return cmd ? tell("Join an open role first with /pvs council join <role>.") : earned.length ? save() : undefined;
      const seat = s.seats[i]!;
      const thread = this.plan.threads[i]!;
      const j = current(s, i);
      if (!seat.clue && e.eventType === "npc.interact" && e.actorId === thread.contact) {
        seat.clue = true;
        return save(tell(thread.clue));
      }
      if (j >= 2 && !seat.proof && matches(this.tasks[i]!, e)) {
        seat.proof = true;
        return save(tell(thread.proof));
      }
      if (earned.length) return save();
      if (e.eventType === "council.share") {
        const target = e.payload.target;
        if (j < 0 || typeof target !== "string" || target === id || !e.nearbyPlayerIds.includes(target))
          return tell("Find your current partner within six blocks.");
        const peer = pairs[j]!.find(r => r !== i)!;
        const other = s.seats[peer];
        if (!other || other.id !== target || current(s, peer) !== j) return tell("That partner is on a different lead.");
        if (j < 2 ? !(seat.clue && other.clue) : !(seat.proof && other.proof))
          return tell("One of you still needs evidence. Check both journals.");
        const req = this.invites.get(target);
        if (!req || req.to !== id || req.index !== j || req.expires < Date.now()) {
          this.invites.set(id, { to: target, index: j, expires: Date.now() + 60_000 });
          return tell(this.name(s, i) + " offers to compare notes. Reply within 60s using /pvs council share " + this.name(s, i) + ".", [target]);
        }
        this.invites.delete(id);
        this.invites.delete(target);
        s.links.push(j);
        return save(tell(this.plan.discoveries[j]!, [id, target]));
      }
      if (e.eventType === "council.vote") {
        const vote = this.config.votes.findIndex(v => v.id === e.payload.vote);
        if (s.links.length !== pairs.length) return tell("The council still needs both pairs of witnesses.");
        if (seat.vote !== undefined || vote < 0) return tell("One sealed ballot per witness. Check the options in your journal.");
        seat.vote = vote;
        if (!s.seats.every(p => p?.vote !== undefined)) return save(tell("Your vote is sealed."));
        s.result = count(s) === 2 ? 2 : count(s) > 2 ? 0 : 1;
        const message = this.result(s);
        this.db.addChronicle(this.db.getWorld(this.world)!.act, "council", message, [this.config.id], null);
        return save({ recipients: [], message, resolved: true });
      }
    });
  }
}
