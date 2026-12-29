package dev.providence.core;

import static dev.providence.core.Campaign.*;
import com.google.gson.*;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CompletableFuture;

/** The model can cast an eligible dilemma and write fiction. It has no command or reward channel. */
public final class Director implements AutoCloseable {
    public static final String MODEL = "deepseek/deepseek-v4.1-flash";
    private static final URI URL = URI.create("https://ai-gateway.vercel.sh/v1/chat/completions");
    private static final Gson JSON = new Gson();
    private final HttpClient http;
    private final URI url;
    private final String key;
    private final String model;
    private final boolean loopback;

    public Director() { this(System.getenv()); }
    Director(Map<String,String> env) {
        loopback = env.containsKey("PROVIDENCE_LOCAL_MODEL") || env.containsKey("PROVIDENCE_LOCAL_PORT");
        if (loopback) {
            model = env.getOrDefault("PROVIDENCE_LOCAL_MODEL","").strip();
            int port = Integer.parseInt(env.getOrDefault("PROVIDENCE_LOCAL_PORT","11434"));
            if (port < 1 || port > 65535 || model.isEmpty() || model.length()>200)
                throw new IllegalArgumentException("Set PROVIDENCE_LOCAL_MODEL and a valid PROVIDENCE_LOCAL_PORT");
            url = URI.create("http://127.0.0.1:"+port+"/v1/chat/completions");
            key = null;
        } else {
            model = MODEL;
            url = URL;
            key = env.get("AI_GATEWAY_API_KEY");
        }
        http = client(loopback);
    }

    private static HttpClient client(boolean local) {
        var builder = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(6));
        if (local) builder.proxy(HttpClient.Builder.NO_PROXY).version(HttpClient.Version.HTTP_1_1);
        return builder.build();
    }

    // Loopback Gateway fixture for tests.
    Director(URI url, String key) {
        this.url = url;
        this.key = key;
        model = MODEL;
        loopback = false;
        http = client(false);
    }
    public String source() { return loopback ? "Local agent" : "DeepSeek"; }
    public boolean connected() { return loopback || (key != null && !key.isBlank()); }
    public void close() { http.shutdownNow(); }

    private static final String SYSTEM = """
        You run Providence, a multiplayer industrial frontier. Return one compact JSON object only.
        Shape {"story":"COPPER","hook":"A public dispatch","briefs":{"P0":{"task":"SCOUT",
        "patron":"COMMONS","secret":"Private motive"},"P1":{"task":"MINER","patron":"GUILD","secret":"Different motive"}}}
        Pick one eligible story. Use exactly the cast aliases as keys. Every task must be one of
        SCOUT, BUILDER, MINER, GUARD, FARMER, MERCHANT, ENGINEER. No ENGINEER without Create.
        Choose each player's specialty where possible. Both GUILD and COMMONS must have a patron.
        Give every player a DIFFERENT private clue, temptation or bargaining chip grounded in the dilemma.
        Make them want to talk. Use relationship scores, faction balance, pressure and the last decision.
        When field notes match, hint at the buried pump linking the orchard and the railway.
        Reference settled investigation decisions as local history. Positive guildLead means the Guild leads. High shortages indicate unmet local demand. Do not imply real player misconduct or invent game mechanics.
        No usernames, aliases in prose, URLs, commands, formatting codes, rewards, or coordinates.
        One plain English sentence each, 8 to 160 characters. Hook is public. Secrets are private.
        """;

    public String request(Frame frame) { return request(frame,List.of()); }

    String request(Frame frame, List<String> simulation) {
        var menu = new LinkedHashMap<String,String>();
        for (Story s : frame.eligible()) menu.put(s.name(),s.hook + " Guild = " + s.guild + ". Commons = " + s.commons);
        var payload = new LinkedHashMap<String,Object>();
        payload.put("world",frame);
        payload.put("dilemmas",menu);
        if (!simulation.isEmpty()) payload.put("syntheticSeason",simulation);
        String context = JSON.toJson(payload);
        return JSON.toJson(Map.of("model",model, "max_tokens",2200, "stream",false,
                "response_format",Map.of("type","json_object"),
                "messages",List.of(Map.of("role","system","content",SYSTEM),
                        Map.of("role","user","content",context))));
    }

    public CompletableFuture<Plan> plan(Frame frame) { return plan(frame,List.of()); }

    CompletableFuture<Plan> plan(Frame frame, List<String> simulation) {
        if (!connected()) return CompletableFuture.failedFuture(new IllegalStateException("missing key"));
        var builder = HttpRequest.newBuilder(url).timeout(Duration.ofSeconds(loopback ? 120 : 30))
                .header("Content-Type","application/json");
        if (!loopback) builder.header("Authorization","Bearer " + key);
        HttpRequest req = builder
                .POST(HttpRequest.BodyPublishers.ofString(request(frame,simulation))).build();
        return http.sendAsync(req,HttpResponse.BodyHandlers.ofString())
                .thenApplyAsync(response -> {
                    if (response.statusCode() != 200 || response.body().length() > 100_000)
                        throw new IllegalArgumentException("Director HTTP " + response.statusCode());
                    String content = JsonParser.parseString(response.body()).getAsJsonObject()
                            .getAsJsonArray("choices").get(0).getAsJsonObject().getAsJsonObject("message")
                            .get("content").getAsString();
                    return decode(frame,content);
                }).orTimeout(loopback ? 125 : 35,java.util.concurrent.TimeUnit.SECONDS);
    }

    static Plan decode(Frame f, String json) {
        if (json.length() > 6000) throw new IllegalArgumentException("plan too large");
        JsonObject o = JsonParser.parseString(json).getAsJsonObject();
        if (!o.keySet().equals(Set.of("story","hook","briefs"))) throw new IllegalArgumentException("fields");
        for (JsonElement b : o.getAsJsonObject("briefs").asMap().values()) {
            if (!b.getAsJsonObject().keySet().equals(Set.of("task","patron","secret")))
                throw new IllegalArgumentException("brief fields");
        }
        Plan p = JSON.fromJson(o,Plan.class);
        validate(f,p);
        return p;
    }

    private static void prose(String s) {
        if (s == null || s.isBlank() || s.length() < 8 || s.length() > 160 ||
                s.matches("(?is).*(?:[\\p{C}\\p{Zl}\\p{Zp}§/]|www\\.|https?:|\\bP[0-9]+\\b).*"))
            throw new IllegalArgumentException("unsafe prose");
    }

    static void validate(Frame frame, Plan p) {
        if (!frame.eligible().contains(p.story()) || p.briefs().size() != frame.cast().size())
            throw new IllegalArgumentException("cast or story");
        prose(p.hook());
        var patrons = EnumSet.noneOf(Side.class);
        var secrets = new HashSet<String>();
        for (Actor actor : frame.cast()) {
            Brief b = Objects.requireNonNull(p.briefs().get(actor.alias()));
            prose(b.secret());
            if (b.task() == null || (b.task()==Skill.ENGINEER && !frame.create()) ||
                    !secrets.add(b.secret().strip().toLowerCase(Locale.ROOT)))
                throw new IllegalArgumentException("invalid assignment");
            patrons.add(Objects.requireNonNull(b.patron()));
        }
        if (patrons.size()!=2) throw new IllegalArgumentException("unopposed");
    }

    public static Plan local(Frame f) {
        var fresh = f.eligible().stream().filter(t -> f.history().stream().noneMatch(h -> h.contains(" " + t.title + " •"))).toList();
        var options = fresh.isEmpty() ? f.eligible() : fresh;
        Story s = options.stream().filter(t -> switch (t) {
            case KINETIC -> has(f,Skill.ENGINEER);
            case COPPER -> has(f,Skill.MINER);
            case HARVEST -> has(f,Skill.FARMER);
            case RAIL -> has(f,Skill.BUILDER);
            case LIGHT -> has(f,Skill.SCOUT) || has(f,Skill.GUARD);
            case ARCHIVE -> has(f,Skill.MERCHANT);
        }).findFirst().orElse(options.getFirst());
        if (options.contains(Story.KINETIC) && has(f,Skill.ENGINEER)) s = Story.KINETIC;
        String[] notes = switch(s) {
            case COPPER -> new String[]{"The foundry has one shift of fuel left.", "The last storm took the old bell tower and three boats.",
                    "The smiths can melt down the old dies if persuaded.", "The boat crews will back whoever warns the shore."};
            case RAIL -> new String[]{"Without those tools the line may never run again.", "The waiting families include the only winter doctor.",
                    "The chief engineer is willing to travel in the freight car.", "A porter knows which seats can fold away."};
            case HARVEST -> new String[]{"The miller offers flour on credit until the thaw.", "One bad frost could wipe out the remaining seed.",
                    "The old millstone is cracked clean through.", "The gardeners have hidden three hardy varieties."};
            case LIGHT -> new String[]{"The lower seam could keep every furnace lit.", "The lamp belongs to a missing survey crew.",
                    "The mine owners have a second entrance on their map.", "Three knocks came from beneath the flooded gallery."};
            case ARCHIVE -> new String[]{"The book holds proof of unpaid guild wages.", "The book records who took the village well.",
                    "A clerk can read the cipher in the margins.", "The ferryman kept a rubbing of the final page."};
            case KINETIC -> new String[]{"The line is one gearbox away from making spare pumps.", "The upper cistern runs dry at sundown.",
                    "The foreman can spare a crew after the first shift.", "A shepherd found the old spillway behind the mill."};
        };
        Map<String,Brief> briefs = new LinkedHashMap<>();
        int n = 0;
        for (Actor actor : f.cast()) {
            int i = (n++ + (f.guildLead() > 0 ? 1 : 0)) % notes.length;
            Skill skill = actor.specialty() == Skill.ENGINEER && !f.create() ? Skill.BUILDER : actor.specialty();
            briefs.put(actor.alias(),new Brief(skill,Side.values()[i%2],notes[i]));
        }
        return new Plan(s,s.hook,briefs);
    }

    private static boolean has(Frame f, Skill skill) { return f.cast().stream().anyMatch(a -> a.specialty()==skill); }
}
