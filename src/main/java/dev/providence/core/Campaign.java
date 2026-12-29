package dev.providence.core;

import java.util.*;

/**
 * One authoritative timeline per world. Only the server thread mutates this
 * object. A Frame is a detached, pseudonymous view safe to hand to a worker.
 */
public final class Campaign {
    public enum Skill { ENGINEER, MERCHANT, BUILDER, SCOUT, MINER, GUARD, FARMER }
    public enum Side { GUILD, COMMONS }
    public enum Story {
        COPPER("Bell metal", "One last copper shipment. Rewire the foundry or cast a storm bell?",
                "Power the foundry", "Cast the bell", "copper_ingot", 4),
        RAIL("The last carriage", "The ridge line has room for one last carriage before winter.",
                "Ship machine tools", "Bring families home", "iron_ingot", 3),
        HARVEST("A winter on credit", "The granary is full. The mill wants seed grain as collateral.",
                "Finance a new mill", "Keep a seed bank", "wheat", 12),
        LIGHT("The lights below", "A lamp appeared in the abandoned shaft. Two crews want the charter.",
                "Reopen the pit", "Chart a safe passage", "torch", 12),
        ARCHIVE("The drowned ledger", "A ferryman recovered a soaked book of debts. There is time for one copy.",
                "Preserve the contracts", "Print a public record", "paper", 6),
        KINETIC("A wheel for two rivers", "The canal can drive one line of shafts until the thaw.",
                "Drive the assembly line", "Pump water uphill", "create:shaft", 4);

        public final String title, hook, guild, commons, cargo;
        public final int amount;
        Story(String title, String hook, String guild, String commons, String item, int amount) {
            this.title = title;
            this.hook = hook;
            this.guild = guild;
            this.commons = commons;
            cargo = item.contains(":") ? item : "minecraft:" + item;
            this.amount = amount;
        }
    }

    public static final class Profile {
        public boolean enrolled;
        public Map<Skill,Integer> scores = new EnumMap<>(Skill.class);
        public int spotlights, wins, credits, soldAt;

        public int lastX, lastZ;
        public String dimension = "";
        public String receipt = "";
        public Skill specialty() {
            return Arrays.stream(Skill.values()).max(Comparator.comparingInt(s -> scores.getOrDefault(s,0)))
                    .filter(s -> scores.getOrDefault(s,0) > 0).orElse(Skill.SCOUT);
        }
    }

    public static final class Bond {
        public int deliveries, sharedWins, agreements, disagreements;
        public int trust() { return Math.clamp(deliveries + sharedWins + agreements - disagreements, -5, 10); }
    }

    public record Actor(String alias, Skill specialty, Map<Skill,Integer> actions, int previousParts) {}
    public record Frame(List<Actor> cast, Map<String,Integer> trust, List<Story> eligible,
                        int guildLead, int pressure, Map<Story,Integer> shortages, List<String> history, String investigation, boolean create) {}
    public record Brief(Skill task, Side patron, String secret) {}
    public record Plan(Story story, String hook, Map<String,Brief> briefs) {}
    public record Casting(List<UUID> ids, Frame frame) {}
    public record Ending(int number, Story story, String outcome, int contributions, String source) {
        public String summary() { return "#" + number + " " + story.title + " • " + outcome + " • " + contributions + " contributors"; }
    }

    public static final class Part {
        public Brief brief;
        public int progress, required;
        public Side vote;
        public boolean delivered;
        public boolean ready() { return progress >= required; }
    }

    public static final class Chapter {
        public int number, remaining, duration;
        public Story story;
        public String hook, source;
        public Map<UUID,Part> parts = new LinkedHashMap<>();
        public int quorum() { return Math.max(2, (parts.size() + 1) / 2); }
        public int completed() { return (int) parts.values().stream().filter(Part::ready).count(); }
        public boolean canClose() {
            return completed() >= quorum() && parts.values().stream().allMatch(p -> p.ready() && p.vote != null);
        }
    }

    public record Market(int number, Story goods, int price, long closes) {}

    public Market market;
    public Map<Story,Integer> shortages = new EnumMap<>(Story.class);
    public int schema = 1;
    public Trails trails = new Trails();
    public int lastCouncil;
    public Trails.Ending decision;
    public Map<UUID,Profile> people = new LinkedHashMap<>();
    public Map<String,Bond> relations = new HashMap<>();
    public List<Ending> history = new ArrayList<>();
    public Chapter active;
    public boolean paused;
    public long clock, nextAt = 120, budgetDay = -1;
    public int calls, serial, guildLead, pressure;
    public String lastMode = "waiting";

    public Profile profile(UUID id) { return people.computeIfAbsent(id, i -> new Profile()); }
    public boolean enrolled(UUID id) { return people.containsKey(id) && people.get(id).enrolled; }
    public Part part(UUID id) { return active == null ? null : active.parts.get(id); }
    public void join(UUID id) { profile(id).enrolled = true; }
    public void leave(UUID id) {
        profile(id).enrolled = false;
        if (active != null && active.parts.remove(id) != null && active.parts.size() < 2) cancel();
    }

    static String pair(UUID a, UUID b) { return a.compareTo(b) < 0 ? a + "/" + b : b + "/" + a; }
    public Bond bond(UUID a, UUID b) {
        if (a.equals(b)) throw new IllegalArgumentException("self link");
        return relations.computeIfAbsent(pair(a,b), k -> new Bond());
    }

    /** Signals are discrete gameplay actions. Excess activity decays each chapter. */
    public boolean observe(UUID id, Skill skill) {
        if (paused || !enrolled(id)) return false;
        profile(id).scores.compute(skill, (k, v) -> v == null ? 1 : Math.min(200, v + 1));
        Part p = part(id);
        if (p == null || p.ready() || p.brief.task != skill) return false;
        return ++p.progress == p.required;
    }

    public boolean travel(UUID id, String dimension, int x, int z) {
        if (paused || !enrolled(id)) return false;
        Profile p = profile(id);
        if (p.dimension.equals(dimension) && Math.hypot((double)x-p.lastX, (double)z-p.lastZ) < 64) return false;
        boolean moved = !p.dimension.isEmpty();
        p.dimension = dimension;
        p.lastX = x;
        p.lastZ = z;
        return moved && observe(id, Skill.SCOUT);
    }

    public boolean vote(UUID id, Side choice) {
        Part p = part(id);
        if (paused || p == null || !p.ready()) return false;
        p.vote = Objects.requireNonNull(choice);
        return true;
    }

    // The adapter performs the corresponding inventory transfer in this same tick.
    public boolean deliver(UUID sender, UUID recipient, String item, int count) {
        Part a = part(sender), b = part(recipient);
        if (paused || a == null || b == null || a == b || a.ready() || a.delivered ||
                !active.story.cargo.equals(item) || count < active.story.amount) return false;
        a.delivered = true;
        a.progress = a.required;
        bond(sender, recipient).deliveries++;
        return true;
    }

    /** Fairness takes precedence over the DM's preferences. Never send names, UUIDs, coordinates or chat. */
    public Optional<Casting> cast(Collection<UUID> online, boolean create) {
        if (paused || active != null) return Optional.empty();
        var pool = new ArrayList<>(online.stream().distinct().filter(this::enrolled).sorted().toList());
        // Keep equal opportunity while avoiding two fixed parties on an eight-person server.
        Collections.shuffle(pool,new Random(0x51a7eL + serial * 65537L));
        pool.sort(Comparator.comparingInt(i -> profile(i).spotlights));
        List<UUID> ids = List.copyOf(pool.subList(0,Math.min(4,pool.size())));
        if (ids.size() < 2) return Optional.empty();
        var actors = new ArrayList<Actor>();
        var graph = new TreeMap<String,Integer>();
        for (int i=0; i<ids.size(); i++) {
            Profile p = profile(ids.get(i));
            actors.add(new Actor("P"+i, p.specialty(), Collections.unmodifiableMap(new LinkedHashMap<>(p.scores)), p.spotlights));
            for (int j=0; j<i; j++) {
                Bond link = relations.get(pair(ids.get(i),ids.get(j)));
                graph.put("P"+j+"-P"+i, link == null ? 0 : link.trust());
            }
        }
        var allowed = EnumSet.allOf(Story.class);
        if (!create) allowed.remove(Story.KINETIC);
        // Keep at least three choices available to the director. The local planner prefers rarer stories.
        history.stream().skip(Math.max(0,history.size()-2)).forEach(e -> allowed.remove(e.story));
        List<String> recent = history.stream().skip(Math.max(0, history.size()-5)).map(Ending::summary).toList();
        return Optional.of(new Casting(ids, new Frame(List.copyOf(actors), graph, List.copyOf(allowed),
                guildLead, pressure, Map.copyOf(shortages), recent, trails.context(), create)));
    }


    public void start(Casting cast, Plan plan, String source, int duration) {
        if (active != null || paused || !cast.ids.stream().allMatch(this::enrolled))
            throw new IllegalStateException("stale cast");
        Director.validate(cast.frame, plan);
        Chapter c = new Chapter();
        c.number = ++serial;
        c.story = plan.story;
        c.source = lastMode = source;
        c.hook = plan.hook;
        c.duration = c.remaining = duration;
        for (int i=0; i<cast.ids.size(); i++) {
            UUID id = cast.ids.get(i);
            Profile player = profile(id);
            Part p = new Part();
            p.brief = plan.briefs.get("P"+i);
            int base = switch (p.brief.task) {
                case SCOUT, ENGINEER, GUARD, MERCHANT -> 3;
                case BUILDER -> 16;
                case FARMER -> 6;
                case MINER -> 8;
            };
            boolean allies = cast.ids.stream().filter(other -> !other.equals(id))
                    .anyMatch(other -> relations.getOrDefault(pair(id,other),new Bond()).trust() >= 3);
            p.required = base + pressure - (allies ? 1 : 0);
            c.parts.put(id,p);
            player.spotlights++;

            player.scores.replaceAll((k,v) -> v/2);
        }
        active = c;
    }

    public void cancel() {
        if (active != null) record(new Ending(active.number, active.story,"withdrawn",active.completed(),active.source));
        active = null;
        nextAt = clock + 120;
    }

    public String marketView() {
        if (market == null || clock >= market.closes) return "No open orders.";
        return "Village order #" + market.number + " • " + market.goods.amount + " " + market.goods.cargo
                + " for " + market.price + " emeralds • " + (market.closes-clock)
                + "s remaining. Hold the goods near a villager and use /pv sell once.";
    }

    // Inventory and nearby merchant are checked by the Minecraft adapter.
    public boolean sell(UUID id,String cargo,int count) {
        if (paused || market == null || clock >= market.closes || !enrolled(id) ||
                profile(id).soldAt == market.number || !market.goods.cargo.equals(cargo) || count < market.goods.amount)
            return false;
        Profile seller = profile(id);
        seller.soldAt = market.number;
        int amount = market.price + (trails.notes.containsKey(id) && trails.notes.get(id).finished ? 1 : 0);
        seller.credits += amount;
        seller.receipt = "Sold goods for " + amount + " emeralds";
        shortages.compute(market.goods,(k,v) -> Math.max(0,(v==null ? 0 : v)-1));
        return true;
    }

    /** Advance one populated, unpaused second. A ballot only counts after a contribution. */
    public Ending tick(int cooldown) {
        if (paused) return null;
        clock++;
        if (market != null && clock >= market.closes) market = null;
        if (active == null || (--active.remaining > 0 && !active.canClose())) return null;
        Chapter c = active;
        var votes = c.parts.entrySet().stream().filter(e -> e.getValue().ready() && e.getValue().vote != null).toList();
        int margin = votes.stream().mapToInt(e -> e.getValue().vote == Side.GUILD ? 1 : -1).sum();
        boolean failed = votes.size() < c.quorum();
        Side winner = failed || margin == 0 ? null : margin > 0 ? Side.GUILD : Side.COMMONS;
        String outcome = failed ? "Lapsed" : winner == null ? "Truce" : winner == Side.GUILD ? c.story.guild : c.story.commons;
        if (winner != null) guildLead = Math.clamp(guildLead + Integer.signum(margin),-6,6);
        pressure = Math.clamp(pressure + (failed ? 1 : -1),0,3);
        for (int i=0; i<votes.size(); i++) {
            var entry = votes.get(i);
            Profile p = profile(entry.getKey());
            Part part = entry.getValue();
            int credit = 0;
            if (!failed) {
                p.wins++;
                credit = 2 + (winner == part.brief.patron ? 1 : 0);
                p.credits += credit;
            }
            p.receipt = "#" + c.number + " • " + outcome + " • earned " + credit + " emeralds";
            for (int j=0; j<i; j++) {
                var other = votes.get(j);
                Bond link = bond(entry.getKey(),other.getKey());
                if (!failed) link.sharedWins++;
                if (part.vote == other.getValue().vote) link.agreements++;
                else link.disagreements++;
            }
        }
        Ending ending = new Ending(c.number,c.story,outcome,c.completed(),c.source);
        if (!failed) {
            lastCouncil=c.number;
            decision=winner==null ? Trails.Ending.BOTH : winner==Side.GUILD ? Trails.Ending.FREIGHT : Trails.Ending.REFUGE;
        }
        int deficit = shortages.compute(c.story,(k,v) -> Math.min(4,(v==null ? 0 : v) + (failed ? 2 : 1)));
        // Failure leaves unmet demand. The next order for these goods pays more.
        market = failed ? null : new Market(c.number,c.story,deficit + (winner==Side.GUILD ? 2 : 1),clock+cooldown);
        record(ending);
        active = null;
        nextAt = clock + cooldown;
        return ending;
    }

    private void record(Ending e) {
        history.add(e);
        if (history.size() > 128) history.removeFirst();
    }

    public String publicView() {
        if (active == null) return "No open charter.";
        Chapter c = active;
        return "#" + c.number + " " + c.story.title + " • " + c.hook + "\nGuild • " + c.story.guild
                + "   |   Commons • " + c.story.commons + "\n" + c.remaining + "s left • "
                + c.completed() + "/" + c.parts.size() + " tasks complete • " + c.quorum() + " ballots needed.";
    }

    public String privateView(UUID id) {
        Part p = part(id);
        if (p == null) return "You have no private assignment.";
        String task = switch (p.brief.task) {
            case ENGINEER -> "Place Create machinery or craft Create items";
            case MERCHANT -> "Trade with villagers";
            case BUILDER -> "Place building blocks";
            case SCOUT -> "Travel 64-block legs";
            case FARMER -> "Harvest mature crops";
            case MINER -> "Mine ore blocks";
            case GUARD -> "Defeat hostile mobs";
        };
        return "Sealed • " + p.brief.secret + "\nPatron • " + p.brief.patron + " (+1 emerald if they win)"
                + "\n" + task + " • " + p.progress + "/" + p.required
                + (p.ready() ? "\nBallot • " + (p.vote == null ? "pending" : p.vote) + " • /pv vote guild|commons"
                : "\nOr hand " + active.story.amount + " " + active.story.cargo + " to another delegate with /pv deliver <player>.");
    }
}
