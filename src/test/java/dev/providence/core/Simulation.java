package dev.providence.core;

import static dev.providence.core.Campaign.*;
import com.google.gson.*;
import com.sun.net.httpserver.HttpServer;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.TimeUnit;

/** Executable integration checks. Uses production state transitions and the real HTTP client. */
public final class Simulation {
    record Bot(String name,Skill skill,Side side,int diligence) {
        UUID id() { return UUID.nameUUIDFromBytes(name.getBytes(StandardCharsets.UTF_8)); }
    }
    static final List<Bot> bots = List.of(
            new Bot("Hussein",Skill.ENGINEER,Side.GUILD,96),
            new Bot("Adam",Skill.MERCHANT,Side.GUILD,84),
            new Bot("Sarah",Skill.BUILDER,Side.COMMONS,95),
            new Bot("Omar",Skill.SCOUT,Side.COMMONS,72),
            new Bot("Noor",Skill.FARMER,Side.COMMONS,81),
            new Bot("Rami",Skill.GUARD,Side.GUILD,68),
            new Bot("Layla",Skill.MINER,Side.COMMONS,89),
            new Bot("Ziad",Skill.SCOUT,Side.GUILD,63));
    static final Gson gson = new Gson();
    static int checks;
    static void check(boolean condition,String name) {
        if (!condition) throw new AssertionError(name);
        checks++;
    }
    static void reject(Runnable attempt) {
        try { attempt.run(); }
        catch (RuntimeException expected) { checks++; return; }
        throw new AssertionError("invalid plan accepted");
    }
    static Campaign setup(int count) {
        var w = new Campaign();
        for (var bot : bots.subList(0,count)) {
            w.join(bot.id());
            for (int k=0;k<12;k++) w.observe(bot.id(),bot.skill());
        }
        return w;
    }

    static void season(boolean create) {
        Campaign w = setup(8);
        var rng = new Random(1701);
        Map<String,Integer> stats = new TreeMap<>();
        Set<Story> stories = EnumSet.noneOf(Story.class);
        int deliveries = 0;
        for (int n=0;n<160;n++) {
            var c = w.cast(w.people.keySet(),create).orElseThrow();
            Plan plan = Director.local(c.frame());
            check(create || plan.story()!=Story.KINETIC,"Create gate");
            check(w.history.stream().skip(Math.max(0,w.history.size()-2)).noneMatch(e -> e.story()==plan.story()),"repeat");
            w.start(c,plan,"local",40);
            stories.add(plan.story());
            if (n==0 && create) System.out.println(w.publicView());
            for (Bot bot : bots) {
                UUID id = bot.id();
                Part p = w.part(id);
                if (p==null) continue;
                check(!w.vote(id,bot.side()),"no free ballot");
                for (UUID peer : c.ids()) if (!peer.equals(id))
                    check(!w.privateView(peer).contains(p.brief.secret()) && !w.publicView().contains(p.brief.secret()),"secret leak");
                if (n==0 && create)
                    System.out.println(bot.name()+" • "+p.brief.task()+" • "+p.brief.patron()+" • "+p.brief.secret());
                if (n>0 && rng.nextInt(100)>=bot.diligence()) continue;
                if (bot.skill()==Skill.MERCHANT || (!create && bot.skill()==Skill.ENGINEER)) {
                    UUID other = c.ids().stream().filter(i -> !i.equals(id)).findFirst().orElseThrow();
                    check(!w.deliver(id,id,plan.story().cargo,64),"self transfer");
                    check(!w.deliver(id,other,plan.story().cargo,0),"empty transfer");
                    check(w.deliver(id,other,plan.story().cargo,plan.story().amount),"delivery");
                    check(!w.deliver(id,other,plan.story().cargo,64),"duplicate delivery");
                    deliveries++;
                } else {
                    for (int j=0;j<p.required;j++) w.observe(id,p.brief.task());
                }
                Side vote = rng.nextInt(100)<70 ? bot.side() : p.brief.patron();
                check(w.vote(id,vote),"ballot");
            }
            String saved = gson.toJson(w);
            w = gson.fromJson(saved,Campaign.class);
            check(gson.toJson(w).equals(saved),"lossy save");
            Ending result = null;
            for (int t=0;t<40 && result==null;t++) result=w.tick(10);
            check(result!=null,"stuck");
            String outcome = result.outcome();
            stats.merge(outcome.equals(plan.story().guild)?"Guild":outcome.equals(plan.story().commons)?"Commons":outcome,1,Integer::sum);
            for (int k=0;k<10;k++) w.tick(10);
            for (var bot:bots) w.observe(bot.id(),bot.skill());
        }
        check(w.people.values().stream().allMatch(p -> p.spotlights==80),"starvation");
        check(w.history.size()==128,"history bound");
        check(stories.size()==(create?6:5),"scenario coverage " + stories);
        System.out.println("Create="+create+" • 160 charters • 80 assignments per player • "+stories.size()+" dilemmas • "+deliveries+" cargo transfers • "+stats);
    }

    static void edgeCases() {
        Campaign w = setup(3);
        var ids = new ArrayList<>(w.people.keySet());
        check(w.cast(List.of(ids.getFirst()),false).isEmpty(),"solo");
        Casting c = w.cast(ids,true).orElseThrow();
        Plan plan = Director.local(c.frame());
        w.start(c,plan,"local",2);
        w.paused=true;
        check(w.tick(5)==null && w.active.remaining==2,"paused deadline");
        w.paused=false;
        w.tick(5);
        check(w.tick(5).outcome().equals("Lapsed") && w.pressure==1,"expiry");
        w.start(c,plan,"local",30);
        w.leave(ids.getFirst());
        w.leave(ids.get(1));
        check(w.active==null && w.people.values().stream().allMatch(p -> p.credits==0),"no quorum");
        reject(() -> w.start(c,plan,"local",60));
        check(!w.observe(ids.getFirst(),Skill.MINER),"opt-out");
        String raw = gson.toJson(plan);
        reject(() -> Director.decode(c.frame(),raw.replace(plan.hook(),"/give @a minecraft:diamond")));
        reject(() -> Director.decode(c.frame(),raw.replaceFirst("\\{","{\"command\":\"stop\",")));
        reject(() -> Director.decode(c.frame(),"{}"));
        reject(() -> Director.decode(c.frame(),raw.replace("P1","P9")));
        reject(() -> Director.decode(c.frame(),raw.replace("COMMONS","GUILD")));
        reject(() -> Director.decode(c.frame(),raw.replace("ENGINEER","OPERATOR")));
        reject(() -> Director.decode(c.frame(),raw.replace(plan.hook(),"x".repeat(300))));
        var vanilla = setup(3);
        var f = vanilla.cast(ids,false).orElseThrow().frame();
        reject(() -> Director.decode(f,raw));
    }

    static void gateway(boolean live) throws Exception {
        Campaign w=setup(4);
        var c=w.cast(w.people.keySet(),true).orElseThrow();
        var frame=c.frame();
        if (live) {
            try (var d = new Director()) {
                check(d.connected(),"set AI_GATEWAY_API_KEY in the process environment");
                Plan answer = d.plan(frame).get(40,TimeUnit.SECONDS);
                w.start(c,answer,"DeepSeek",90);
                System.out.println("Live Gateway accepted • "+answer.story());
            }
            return;
        }
        var hits = new AtomicInteger();
        var server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        server.createContext("/v1/chat/completions",exchange -> {
            try (exchange) {
                String body = new String(exchange.getRequestBody().readAllBytes(),StandardCharsets.UTF_8);
                var o=JsonParser.parseString(body).getAsJsonObject();
                if (!"Bearer mock".equals(exchange.getRequestHeaders().getFirst("Authorization"))
                        || !o.get("model").getAsString().equals(Director.MODEL)
                        || bots.stream().anyMatch(b -> body.contains(b.name()) || body.contains(b.id().toString()))
                        || !exchange.getRequestMethod().equals("POST")) {
                    exchange.sendResponseHeaders(400,-1);
                    return;
                }
                int n = hits.incrementAndGet();
                String text = n==1 ? gson.toJson(Director.local(frame)) : "{\"command\":\"op\"}";
                byte[] reply=gson.toJson(Map.of("choices",List.of(Map.of("message",Map.of("content",text)))))
                        .getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(n==3 ? 429 : 200,reply.length);
                exchange.getResponseBody().write(reply);
            }
        });
        server.start();
        try (var d = new Director(URI.create("http://127.0.0.1:"+server.getAddress().getPort()+"/v1/chat/completions"),"mock")) {
            check(d.plan(frame).join().equals(Director.local(frame)),"mock round trip");
            reject(() -> d.plan(frame).join());
            reject(() -> d.plan(frame).join());
            check(hits.get()==3,"unexpected retries");
        } finally { server.stop(0); }
        System.out.println("Loopback Gateway • valid JSON, rejected malicious plan, HTTP 429 • no live calls");
    }

    public static void main(String[] args) throws Exception {
        if (Arrays.asList(args).contains("--live")) { gateway(true); return; }
        edgeCases();
        season(true);
        season(false);
        gateway(false);
        System.out.println("PASS • "+checks+" checks");
    }
}
