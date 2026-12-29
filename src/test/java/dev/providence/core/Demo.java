package dev.providence.core;

import com.google.gson.*;
import static dev.providence.core.Campaign.*;
import java.nio.file.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;

/** Six simulated councils. Strictly local. No Gateway or fallback on failure. */
public final class Demo {
    private static final Gson JSON = new GsonBuilder().setPrettyPrinting().create();
    private static final String[] NAMES = {"Sami","Noura","Mariam","Tarek"};
    private static final Skill[] ROLES = {Skill.ENGINEER,Skill.MERCHANT,Skill.BUILDER,Skill.SCOUT};
    private static final Trails.Kit KIT = new Trails.Kit(true,true);
    private static final int[][] GIFTS = {{1,3},{0,3},{3,2},{2,1},{1,2},{0,1}};
    private static final Path OUTPUT = Path.of("build/demo");
    private static UUID id(int i) { return new UUID(1234567,i+1); }
    private static void require(boolean ok) {
        if (!ok) throw new IllegalStateException("Scenario action rejected");
    }

    // Keep inputs independent of player names even in the synthetic campaign.
    private final List<String> memory = new ArrayList<>();
    record Round(Plan plan, Map<String,Side> votes, String outcome, List<Integer> credits, List<Integer> trust) {}
    private final List<Round> rounds = new ArrayList<>();
    private final StringBuilder journal = new StringBuilder();
    private Campaign world = new Campaign();

    private void log(String s) {
        System.out.println(s);
        journal.append(s).append("\n");
    }

    static String invoke(List<String> command,String request) throws Exception {
        var builder = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.DISCARD);
        builder.environment().remove("AI_GATEWAY_API_KEY");
        var agent = builder.start();
        try {
            var reply = CompletableFuture.supplyAsync(() -> {
                try (var in = agent.getInputStream()) {
                    try (var out = agent.getOutputStream()) {
                        out.write(request.getBytes(StandardCharsets.UTF_8));
                    }
                    var bytes = in.readNBytes(24001);
                    if (bytes.length>24000) throw new IllegalArgumentException("oversized response");
                    return new String(bytes,StandardCharsets.UTF_8);
                } catch (java.io.IOException e) { throw new CompletionException(e); }
            });
            if (!agent.waitFor(120,TimeUnit.SECONDS)) throw new TimeoutException("Agent timed out");
            if (agent.exitValue()!=0) throw new IllegalStateException("Agent exit "+agent.exitValue());
            return reply.get(5,TimeUnit.SECONDS);
        } finally {
            agent.descendants().forEach(ProcessHandle::destroyForcibly);
            agent.destroyForcibly();
        }
    }

    private Side decide(int i, Brief brief) {
        return switch(i) {
            case 0 -> world.trails.notes.containsKey(id(0)) && world.trails.notes.get(id(0)).met
                    ? brief.patron() : Side.GUILD; // Machinist becomes open to a new patron.
            case 1 -> world.guildLead < -1 ? Side.GUILD : brief.patron(); // Protect an underdog.
            case 2 -> world.bond(id(2),id(1)).trust()>=3 ? world.part(id(1)).vote : brief.patron();
            default -> Side.COMMONS; // Scout consistently prioritizes public access.
        };
    }

    private void resolve(int n, Casting cast, Plan plan, String source, Round recorded) {
        var ballots=new LinkedHashMap<String,Side>();
        world.start(cast,plan,source,600);
        Story story=plan.story();
        log("\nSession "+n+" • "+story.title+" • "+plan.hook());
        log("Guild • "+story.guild+" | Commons • "+story.commons);
        int[] gift=GIFTS[n-1];
        var votes=new ArrayList<String>();
        for (int i=0;i<4;i++) {
            UUID me=id(i);
            Part p=world.part(me);
            if (p==null) { log(NAMES[i]+" is away."); continue; }
            String action;
            if (i==gift[0]) {
                require(world.deliver(me,id(gift[1]),story.cargo,story.amount));
                action="gave "+NAMES[gift[1]]+" "+story.amount+" "+story.cargo;
            } else {
                for(int k=0;k<p.required;k++) world.observe(me,p.brief.task());
                action=p.required+" "+p.brief.task()+" actions";
            }
            Side vote=recorded==null?decide(i,p.brief):recorded.votes().get(NAMES[i]);
            require(world.vote(me,vote));
            ballots.put(NAMES[i],vote);
            votes.add(ROLES[i]+" "+p.vote);
            log(NAMES[i]+" • "+p.brief.patron()+" patron • "+p.brief.secret());
            log("  "+action+" • voted "+p.vote);
        }
        var ending=Objects.requireNonNull(world.tick(180));
        log(ending.summary());
        var trails=world.trails;
        if (n==1) for (int i=0;i<4;i++) {
            var path=i%2==0?Trails.Path.RAIL:Trails.Path.ORCHARD;
            require(trails.choose(id(i),path) && trails.inspect(id(i),KIT.sample(path),KIT));
            log(NAMES[i]+" inspected "+KIT.sample(path));
        }
        if (n>=2 && n<=5) {
            int a=n<4?0:2, b=n<4?3:1;
            var rail=KIT.tool(Trails.Path.RAIL,world.decision);
            var fruit=KIT.tool(Trails.Path.ORCHARD,world.decision);
            String result=trails.link(id(a),id(b),rail,fruit,n%2==1,KIT,world);
            log(NAMES[a]+" + "+NAMES[b]+(n%2==1?" • "+rail+" + "+fruit:"")+" • "+Objects.requireNonNull(result));
        }
        if (n==2 || n==5 || n==6) {
            require(world.sell(id(1),story.cargo,story.amount));
            log("Noura • "+world.profile(id(1)).receipt);
        }
        for(int i=0;i<4;i++) for(int j=i+1;j<4;j++)
            log(NAMES[i]+" + "+NAMES[j]+" • trust "+world.bond(id(i),id(j)).trust());
        memory.add(ending.summary()+" • "+plan.hook()+" • "+ROLES[gift[0]]+" gave "+ROLES[gift[1]]+
                " "+story.amount+" "+story.cargo+" • votes "+votes+" • "+trails.context());
        for(int i=0;i<180;i++) world.tick(180);
        world=JSON.fromJson(JSON.toJson(world),Campaign.class);
        var credits=new ArrayList<Integer>();
        var trust=new ArrayList<Integer>();
        for (int i=0;i<4;i++) {
            credits.add(world.profile(id(i)).credits);
            for (int j=i+1;j<4;j++) trust.add(world.bond(id(i),id(j)).trust());
        }
        var round=new Round(plan,ballots,ending.outcome(),credits,trust);
        if (recorded!=null && !round.equals(recorded)) throw new IllegalStateException("Replay diverged at "+n);
        rounds.add(round);
    }

    private void run(List<String> args) throws Exception {
        boolean replay=args.size()==2 && args.getFirst().equals("--replay");
        boolean command=args.size()>=2 && args.getFirst().equals("--agent");
        if (!command && !replay && !args.isEmpty()) throw new IllegalArgumentException("Use --agent PROGRAM [args...] or --replay FILE");
        JsonArray tape=replay?JsonParser.parseString(Files.readString(Path.of(args.get(1)))).getAsJsonArray():null;
        if (replay && tape.size()!=6) throw new IllegalArgumentException("Expected six plans");
        String source=replay?"Replay":command?"Local command":"Local agent";
        var env=command || replay ? Map.of("PROVIDENCE_LOCAL_MODEL","local-agent") : System.getenv();
        if (!env.containsKey("PROVIDENCE_LOCAL_MODEL"))
            throw new IllegalStateException("Set PROVIDENCE_LOCAL_MODEL or use --agent or --replay. No Gateway fallback.");
        try (var dm=new Director(env)) {
            log("Providence • "+source+" • synthetic players • private GM log");
            for(int i=0;i<4;i++) {
                world.join(id(i));
                for(int j=0;j<12;j++) world.observe(id(i),ROLES[i]);
            }
            memory.add("Six sessions. Aliases rotate. Use specialties to follow players. Link physical clues, respect recorded votes, and resolve the mystery in session six.");
            for(int n=1;n<=6;n++) {
                var online=new ArrayList<>(world.people.keySet());
                if(n==3) online.remove(id(1));
                var cast=world.cast(online,true).orElseThrow();
                Frame frame=cast.frame();
                Plan plan;
                try {
                    if (replay) plan=Director.decode(frame,tape.get(n-1).getAsJsonObject().get("plan").toString());
                    else if (command) plan=Director.decode(frame,invoke(args.subList(1,args.size()),dm.request(frame,memory)));
                    else plan=dm.plan(frame,memory).get(130,TimeUnit.SECONDS);
                } catch(Exception ex) {
                    throw new IllegalStateException(source+" failed in session "+n+" ("+ex.getClass().getSimpleName()+"). Check connection, exit code and plan schema. No fallback.");
                }
                resolve(n,cast,plan,source,replay?JSON.fromJson(tape.get(n-1),Round.class):null);
            }
            require(world.trails.completions==4 && world.history.size()==6);
            for(int i=0;i<4;i++) log(NAMES[i]+" earned "+world.profile(id(i)).credits+" emeralds.");
            Files.createDirectories(OUTPUT);
            String prefix=replay?"replay":"season";
            Files.writeString(OUTPUT.resolve(prefix+".txt"),journal);
            if (!replay) Files.writeString(OUTPUT.resolve("plans.json"),JSON.toJson(rounds));
            System.out.println("PASS • 6 councils, 4 investigators • "+OUTPUT.toAbsolutePath());
        }
    }
    public static void main(String[] args) throws Exception { new Demo().run(List.of(args)); }
}
