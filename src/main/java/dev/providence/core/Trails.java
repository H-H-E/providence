package dev.providence.core;

import java.util.*;

/**
 * Two private investigations converge. Evidence is inspected, never removed.
 * Each player keeps their own progress, so another partner can step in.
 */
public final class Trails {
    public enum Path { ORCHARD, RAIL }
    public enum Ending { FREIGHT, REFUGE, BOTH }
    public static final class Notebook {
        public Path path;
        public boolean sample, met, finished;
        public int witnessedAt;
        public Ending ending;
    }
    public record Kit(boolean cobble, boolean create) {
        public String sample(Path path) {
            if (path == Path.ORCHARD) return cobble ? "cobblemon:oran_berry" : "minecraft:sweet_berries";
            return create ? "create:shaft" : "minecraft:rail";
        }
        public String tool(Path path, Ending ending) {
            if (path == Path.ORCHARD) {
                if (ending == Ending.FREIGHT) return cobble ? "cobblemon:red_apricorn" : "minecraft:apple";
                return cobble ? "cobblemon:medicinal_leek" : "minecraft:honey_bottle";
            }
            if (ending == Ending.REFUGE) return create ? "create:fluid_pipe" : "minecraft:water_bucket";
            return create ? "create:cogwheel" : "minecraft:redstone";
        }
    }
    public Map<UUID,Notebook> notes = new HashMap<>();
    public int witnesses, completions;
    public Ending lastEnding;

    public String context() {
        return "Orchard and railway • " + witnesses + " field notes matched • " + completions
                + " investigators finished • last decision " + (lastEnding==null ? "pending" : lastEnding.name());
    }

    public boolean choose(UUID id,Path path) {
        Notebook n = notes.computeIfAbsent(id,k -> new Notebook());
        if (n.finished || n.path==path) return false;
        n.path=path;
        n.sample=false;
        n.met=false;
        n.witnessedAt=0;
        return true;
    }

    public boolean inspect(UUID id,String item,Kit kit) {
        Notebook n = notes.get(id);
        if (n==null || n.sample || !kit.sample(n.path).equals(item)) return false;
        n.sample=true;
        return true;
    }

    private static String finale(Ending result) {
        return switch(result) {
            case FREIGHT -> "The Night Freight • The train carries orchard cuttings to every station. The empty carriage is a travelling nursery.";
            case REFUGE -> "The Water Road • The old rail bed is a culvert. Water runs uphill to a field hospital. The first passenger walks home.";
            case BOTH -> "The Two Timetables • By day the line carries fruit. By night its pumps fill the sanctuary. Both clocks finally agree.";
        };
    }

    public String view(UUID id, Kit kit, Campaign w) {
        Notebook n=notes.get(id);
        if (n==null) return "Two letters arrived with the same postmark. Choose /pv trail orchard or /pv trail rail. You can change paths before finishing, at the cost of your evidence.";
        if (n.finished) return finale(n.ending) + " Your village orders now pay one extra emerald.";
        String title=n.path==Path.ORCHARD ? "I • The Silent Orchard" : "I • The Empty Train";
        if (!n.sample) {
            String opener=n.path==Path.ORCHARD
                    ? "Every third tree flowers at midnight. The beekeeper swears she hears an engine underground."
                    : "The 00:03 arrives without a driver. In the third carriage, the floorboards are warm and smell of fruit.";
            return title+"\n"+opener+"\nHold "+kit.sample(n.path)+" and use /pv inspect. You keep the item.";
        }
        if (!n.met) {
            String secret=n.path==Path.ORCHARD
                    ? "Under the skin, three copper rings. Each ring points toward the old siding. Find a rail investigator."
                    : "Three cuts on the axle spell the initials of an orchard that closed thirty years ago. Find an orchard investigator.";
            return title+"\n"+secret+"\nMeet within six blocks. Both use /pv link <player> within 60 seconds.";
        }
        if (w.lastCouncil <= n.witnessedAt) return "II • Low Water\nThe two drawings fit. A buried pump links the track and the orchard. Wait for the next successful council vote. The winning side will decide which parts you need.";
        Ending end=w.decision;
        return "III • The Third Carriage\n" + switch(end) {
            case FREIGHT -> "The Guild paid for the nursery. Send living stock down the line.";
            case REFUGE -> "The Commons opened the ward. Restore the water supply.";
            case BOTH -> "A tied vote bought you one night to make both plans work.";
        } + "\nBring " + kit.tool(n.path,end) + " in your main hand to a campfire with the opposite investigator. Both use /pv link <player>. Keep your tools.";
    }

    public boolean compatible(UUID a,UUID b) {
        Notebook x=notes.get(a),y=notes.get(b);
        return !a.equals(b) && x!=null && y!=null && x.sample && y.sample && x.path!=y.path;
    }

    /** Call only after reciprocal, short-lived consent and a distance check. */
    public String link(UUID a,UUID b,String heldA,String heldB,boolean fire,Kit kit,Campaign w) {
        if (w.paused || !w.enrolled(a) || !w.enrolled(b) || !compatible(a,b)) return null;
        Notebook x=notes.get(a), y=notes.get(b);
        if (!x.met || !y.met) {
            for (Notebook n : List.of(x,y)) {
                if (n.met) continue;
                n.met=true;
                n.witnessedAt=w.lastCouncil;
                witnesses++;
            }
            return "Your drawings overlap. Someone built a pump beneath the line. /pv trail";
        }
        if (!fire || (x.finished && y.finished) || w.lastCouncil<=Math.max(x.witnessedAt,y.witnessedAt)
                || !kit.tool(x.path,w.decision).equals(heldA) || !kit.tool(y.path,w.decision).equals(heldB)) return null;
        for (UUID id : List.of(a,b)) {
            Notebook n=notes.get(id);
            if (n.finished) continue;
            n.finished=true;
            n.ending=w.decision;
            completions++;
            w.profile(id).credits+=4;
            w.profile(id).receipt="Third Carriage • four emeralds";
        }
        lastEnding=w.decision;
        w.bond(a,b).sharedWins++;
        return finale(lastEnding);
    }
}
