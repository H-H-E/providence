package dev.providence.story.compat.cobblemon;

import com.cobblemon.mod.common.Cobblemon;
import com.cobblemon.mod.common.api.battles.model.PokemonBattle;
import com.cobblemon.mod.common.api.battles.model.actor.BattleActor;
import com.cobblemon.mod.common.api.events.CobblemonEvents;
import com.cobblemon.mod.common.api.pokemon.PokemonProperties;
import com.cobblemon.mod.common.api.pokedex.AbstractPokedexManager;
import com.cobblemon.mod.common.api.pokedex.PokedexEntryProgress;
import com.cobblemon.mod.common.api.pokedex.SpeciesDexRecord;
import com.cobblemon.mod.common.api.reactive.ObservableSubscription;
import com.cobblemon.mod.common.api.spawning.detail.PokemonSpawnDetail;
import com.cobblemon.mod.common.api.spawning.detail.SpawnDetail;
import com.cobblemon.mod.common.api.spawning.influence.SpawningInfluence;
import com.cobblemon.mod.common.api.spawning.position.SpawnablePosition;
import com.cobblemon.mod.common.api.spawning.position.calculators.SpawnablePositionCalculator;
import com.cobblemon.mod.common.api.spawning.spawner.PlayerSpawnerFactory;
import com.cobblemon.mod.common.api.storage.party.PartyPosition;
import com.cobblemon.mod.common.api.storage.party.PartyStore;
import com.cobblemon.mod.common.api.storage.party.PlayerPartyStore;
import com.cobblemon.mod.common.api.storage.pc.PCPosition;
import com.cobblemon.mod.common.api.storage.pc.PCStore;
import com.cobblemon.mod.common.api.types.ElementalType;
import com.cobblemon.mod.common.trade.ActiveTrade;
import com.cobblemon.mod.common.trade.PlayerTradeParticipant;
import com.cobblemon.mod.common.trade.TradeManager;
import com.cobblemon.mod.common.trade.TradeParticipant;
import com.gitlab.srcmc.rctapi.api.RCTApi;
import com.gitlab.srcmc.rctapi.api.ai.RCTBattleAI;
import com.gitlab.srcmc.rctapi.api.battle.BattleRules;
import com.gitlab.srcmc.rctapi.api.trainer.TrainerBag;
import com.gitlab.srcmc.rctapi.api.trainer.TrainerNPC;
import com.gitlab.srcmc.rctapi.api.trainer.TrainerPlayer;
import com.gitlab.srcmc.rctapi.api.trainer.TrainerRegistry;
import com.gitlab.srcmc.rctapi.api.util.Text;
import com.google.gson.JsonParser;
import com.cobblemon.mod.common.battles.pokemon.BattlePokemon;
import com.cobblemon.mod.common.entity.pokemon.PokemonEntity;
import com.cobblemon.mod.common.pokemon.Pokemon;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import dev.providence.story.Providence;
import dev.providence.story.WorldStateData;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.Feedback;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.MapSettingsManager;
import dev.providence.story.bridge.PendingChoices;
import dev.providence.story.bridge.PlayerJoinAware;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.network.Payloads;
import dev.providence.story.npc.NpcManager;
import dev.providence.story.npc.StoryNpcEntity;
import net.minecraft.ChatFormatting;
import kotlin.jvm.functions.Function1;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.phys.Vec3;

import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Optional native Cobblemon 1.8.4 bridge. Never loaded unless ModList reports "cobblemon".
 * Subscribes to CobblemonEvents and exposes cobblemon:* capabilities backed by StoryNpcEntity.
 */
public final class CobblemonBridge implements CapabilityHandler, PlayerJoinAware, AutoCloseable {
    private static final String STORY_TAG_KEY = "providence_story_tag";
    private static final String SWAP_ACTOR_ID = "providence_party_swap";
    private static final String TRADE_ACTOR_ID = "providence_trade_offer";

    public static CapabilityHandler create(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones,
            NpcManager npcs,
            MapSettingsManager mapSettings
    ) {
        return new CobblemonBridge(server, client, zones, npcs, mapSettings);
    }

    private static final class ZoneSpawnRule {
        boolean allowWildSpawns = true;
        int levelMin = 1;
        int levelMax = 100;
        double shinyMultiplier = 1.0;
        final Set<String> allowSpecies = new HashSet<>();
        final Set<String> denySpecies = new HashSet<>();
        final Map<String, Float> speciesWeightMultipliers = new HashMap<>();
    }

    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor("cobblemon:spawn_pokemon", "Spawn a tagged wild/story Pokémon in a zone.",
                    Map.of("zoneId", "string", "species", "string", "level", "number", "storyTag", "string?", "shiny", "boolean?", "aspects", "string[]?", "heldItem", "string?", "persistent", "boolean?"),
                    List.of("cobblemon", "world"),
                    "- cobblemon:spawn_pokemon({species, level, zoneId}) — emit NOW if the scene calls for a wild or story Pokémon to appear nearby",
                    List.of()),
            new Descriptor("cobblemon:apply_spawn_rules", "Apply live per-zone Cobblemon wild spawn rules (safe zones, level bounds, species filters/weights).",
                    Map.of("enabled", "boolean", "globalLevelCap", "number?", "zoneRules", "array"),
                    List.of("cobblemon", "map")),
            new Descriptor("cobblemon:start_trainer_battle", "Start a dynamically scaled Cobblemon battle against a StoryNpcEntity.",
                    Map.of("playerId", "string", "actorId", "string", "scalingMode", "string?", "levelOffset", "number?", "baseLevel", "number?", "roster", "array", "preFaint", "array?"),
                    List.of("cobblemon", "battle"),
                    "- cobblemon:start_trainer_battle({playerId}) — emit NOW if the player asks or agrees to battle/fight this NPC",
                    List.of("party:nonempty", "npc:trainerProfile")),
            new Descriptor("cobblemon:inspect_party", "Read a player's active Pokémon party and Pokédex milestones.",
                    Map.of("playerId", "string"),
                    List.of("cobblemon", "query")),
            new Descriptor("cobblemon:heal_party", "Fully heal a player's active Pokémon party.",
                    Map.of("playerId", "string"),
                    List.of("cobblemon", "utility"),
                    "- cobblemon:heal_party({playerId}) — emit NOW if the player asks to heal or rest their Pokémon",
                    List.of("party:nonempty")),
            new Descriptor("cobblemon:give_pokemon", "Grant a configured Pokémon to a player (party or PC; a full party asks the player which Pokémon to swap out).",
                    new java.util.LinkedHashMap<>() {{
                        put("playerId", "string");
                        put("species", "string");
                        put("level", "number?");
                        put("destination", "party|pc?");
                        put("overflow", "pc|fail?");
                        put("aspects", "string[]?");
                        put("moves", "string[]?");
                        put("shiny", "boolean?");
                        put("ability", "string?");
                        put("nature", "string?");
                        put("heldItem", "string?");
                        put("nickname", "string?");
                        put("storyTag", "string?");
                    }},
                    List.of("cobblemon", "reward")),
            new Descriptor("cobblemon:trade_pokemon", "Offer a Pokémon trade with a story NPC; the player chooses which party Pokémon to give.",
                    new java.util.LinkedHashMap<>() {{
                        put("playerId", "string");
                        put("actorId", "string?");
                        put("species", "string");
                        put("level", "number?");
                        put("aspects", "string[]?");
                        put("moves", "string[]?");
                        put("shiny", "boolean?");
                        put("ability", "string?");
                        put("nature", "string?");
                        put("heldItem", "string?");
                        put("nickname", "string?");
                        put("storyTag", "string?");
                        put("wantSpecies", "string?");
                        put("wantStoryTag", "string?");
                        put("wantLevel", "number?");
                        put("wantMinLevel", "number?");
                        put("wantMaxLevel", "number?");
                        put("wantShiny", "boolean?");
                    }},
                    List.of("cobblemon", "trade"),
                    "- cobblemon:trade_pokemon({species, level}) — emit NOW if the player asks or agrees to trade Pokémon with this NPC",
                    List.of("party:nonempty")),
            new Descriptor("cobblemon:faint_party_member", "Knock out one selected party Pokémon (usable before a battle or outside one).",
                    Map.of("playerId", "string", "species", "string?", "storyTag", "string?", "slot", "number?"),
                    List.of("cobblemon", "battle"),
                    null,
                    List.of("party:nonempty"))
    );

    private static final List<String> EVENT_TYPES = List.of(
            "cobblemon:party_snapshot",
            "cobblemon:pokemon_captured",
            "cobblemon:pokemon_fainted",
            "cobblemon:pokemon_evolved",
            "cobblemon:level_up",
            "cobblemon:pokedex_updated",
            "cobblemon:battle_started",
            "cobblemon:battle_victory",
            "cobblemon:battle_lost",
            "cobblemon:battle_fled",
            "cobblemon:pokemon_given",
            "cobblemon:pokemon_traded"
    );

    private final MinecraftServer server;
    private final WorldStateData data;
    private final GseClient client;
    private final ZoneManager zones;
    private final NpcManager npcs;
    private final List<ObservableSubscription<?>> subscriptions = new ArrayList<>();
    private final Map<UUID, String> battleActors = new ConcurrentHashMap<>();
    private final Map<UUID, String> battleNpcKeys = new ConcurrentHashMap<>();
    private final Map<String, ZoneSpawnRule> spawnRules = new ConcurrentHashMap<>();
    private final Random spawnRng = new Random();
    private volatile boolean spawnRulesEnabled = true;
    private volatile int globalLevelCap = 100;
    private Function1<ServerPlayer, SpawningInfluence> influenceBuilder;
    private RCTApi rctApi;
    private boolean rctRegistryInitialized;

    CobblemonBridge(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones,
            NpcManager npcs,
            MapSettingsManager mapSettings
    ) {
        this.server = server;
        this.data = WorldStateData.get(server);
        this.client = client;
        this.zones = zones;
        this.npcs = npcs;
        subscribeEvents();
        registerSpawnInfluence();
        if (mapSettings != null) mapSettings.addCobbleRulesListener(this::applySpawnRules);
        Providence.LOG.info("Cobblemon 1.8.4 bridge initialized ({} capabilities).", DESCRIPTORS.size());
    }

    private void registerSpawnInfluence() {
        SpawningInfluence influence = new SpawningInfluence() {
            @Override
            public boolean isAllowedPosition(ServerLevel level, BlockPos pos, SpawnablePositionCalculator<?, ?> calc) {
                if (!spawnRulesEnabled || spawnRules.isEmpty()) return true;
                String zoneId = zones.zoneAt(level, pos);
                if (zoneId == null) return true;
                ZoneSpawnRule rule = spawnRules.get(zoneId);
                return rule == null || rule.allowWildSpawns;
            }

            @Override
            public boolean affectSpawnable(SpawnDetail detail, SpawnablePosition pos) {
                if (!spawnRulesEnabled || spawnRules.isEmpty() || !(detail instanceof PokemonSpawnDetail pd)) return true;
                String zoneId = zones.zoneAt(pos.getWorld(), pos.getPosition());
                if (zoneId == null) return true;
                ZoneSpawnRule rule = spawnRules.get(zoneId);
                if (rule == null) return true;
                if (!rule.allowWildSpawns) return false;
                String species = pd.getPokemon().getSpecies();
                if (species == null) return true;
                String lower = species.toLowerCase(Locale.ROOT);
                if (!rule.denySpecies.isEmpty() && rule.denySpecies.contains(lower)) return false;
                if (!rule.allowSpecies.isEmpty() && !rule.allowSpecies.contains(lower)) return false;
                return true;
            }

            @Override
            public float affectWeight(SpawnDetail detail, SpawnablePosition pos, float weight) {
                if (!spawnRulesEnabled || spawnRules.isEmpty() || !(detail instanceof PokemonSpawnDetail pd)) return weight;
                String zoneId = zones.zoneAt(pos.getWorld(), pos.getPosition());
                if (zoneId == null) return weight;
                ZoneSpawnRule rule = spawnRules.get(zoneId);
                if (rule == null) return weight;
                String species = pd.getPokemon().getSpecies();
                if (species == null) return weight;
                Float mult = rule.speciesWeightMultipliers.get(species.toLowerCase(Locale.ROOT));
                return mult != null ? weight * mult : weight;
            }
        };
        this.influenceBuilder = ignored -> influence;
        try {
            PlayerSpawnerFactory.INSTANCE.getInfluenceBuilders().add(this.influenceBuilder);
        } catch (RuntimeException ex) {
            Providence.LOG.warn("Could not register Cobblemon SpawningInfluence builder ({}); using POKEMON_ENTITY_SPAWN event fallback.", ex.toString());
            this.influenceBuilder = null;
        }
    }

    public JsonObject applySpawnRules(JsonObject params) {
        spawnRules.clear();
        spawnRulesEnabled = !params.has("enabled") || params.get("enabled").getAsBoolean();
        globalLevelCap = params.has("globalLevelCap") ? Math.clamp(params.get("globalLevelCap").getAsInt(), 1, 100) : 100;
        if (params.has("zoneRules") && params.get("zoneRules").isJsonArray()) {
            for (JsonElement el : params.getAsJsonArray("zoneRules")) {
                if (!el.isJsonObject()) continue;
                JsonObject ro = el.getAsJsonObject();
                if (!ro.has("zoneId")) continue;
                String zoneId = ro.get("zoneId").getAsString();
                ZoneSpawnRule r = new ZoneSpawnRule();
                r.allowWildSpawns = !ro.has("allowWildSpawns") || ro.get("allowWildSpawns").getAsBoolean();
                r.levelMin = ro.has("levelMin") ? Math.clamp(ro.get("levelMin").getAsInt(), 1, 100) : 1;
                r.levelMax = ro.has("levelMax") ? Math.clamp(ro.get("levelMax").getAsInt(), r.levelMin, 100) : 100;
                r.shinyMultiplier = ro.has("shinyMultiplier") ? Math.clamp(ro.get("shinyMultiplier").getAsDouble(), 0.0, 100.0) : 1.0;
                if (ro.has("allowSpecies") && ro.get("allowSpecies").isJsonArray()) {
                    for (JsonElement s : ro.getAsJsonArray("allowSpecies")) r.allowSpecies.add(s.getAsString().toLowerCase(Locale.ROOT));
                }
                if (ro.has("denySpecies") && ro.get("denySpecies").isJsonArray()) {
                    for (JsonElement s : ro.getAsJsonArray("denySpecies")) r.denySpecies.add(s.getAsString().toLowerCase(Locale.ROOT));
                }
                if (ro.has("speciesWeightMultipliers") && ro.get("speciesWeightMultipliers").isJsonObject()) {
                    for (var entry : ro.getAsJsonObject("speciesWeightMultipliers").entrySet()) {
                        r.speciesWeightMultipliers.put(entry.getKey().toLowerCase(Locale.ROOT), entry.getValue().getAsFloat());
                    }
                }
                spawnRules.put(zoneId, r);
            }
        }
        JsonObject out = new JsonObject();
        out.addProperty("enabled", spawnRulesEnabled);
        out.addProperty("globalLevelCap", globalLevelCap);
        out.addProperty("rulesApplied", spawnRules.size());
        return out;
    }

    private void subscribeEvents() {
        subscriptions.add(CobblemonEvents.POKEMON_CAPTURED.subscribe(e -> {
            ServerPlayer p = e.getPlayer();
            Pokemon mon = e.getPokemon();
            JsonObject payload = new JsonObject();
            payload.addProperty("species", mon.getSpecies().getName());
            payload.addProperty("level", mon.getLevel());
            JsonArray types = new JsonArray();
            for (ElementalType t : mon.getTypes()) types.add(t.getName().toLowerCase(java.util.Locale.ROOT));
            payload.add("types", types);
            String tag = mon.getPersistentData().getString(STORY_TAG_KEY);
            if (!tag.isEmpty()) payload.addProperty("storyTag", tag);
            client.sendEvent("cobblemon:pokemon_captured", p.getUUID().toString(), p.getGameProfile().getName(),
                    zones.zoneAt(p), null, List.of(), payload);
        }));

        subscriptions.add(CobblemonEvents.POKEMON_FAINTED.subscribe(e -> {
            ServerPlayer p = e.getPokemon().getOwnerPlayer();
            if (p == null) return;
            JsonObject payload = new JsonObject();
            payload.addProperty("species", e.getPokemon().getSpecies().getName());
            payload.addProperty("level", e.getPokemon().getLevel());
            client.sendEvent("cobblemon:pokemon_fainted", p.getUUID().toString(), p.getGameProfile().getName(),
                    zones.zoneAt(p), null, List.of(), payload);
        }));

        subscriptions.add(CobblemonEvents.EVOLUTION_COMPLETE.subscribe(e -> {
            ServerPlayer p = e.getPokemon().getOwnerPlayer();
            if (p == null) return;
            JsonObject payload = new JsonObject();
            payload.addProperty("species", e.getPokemon().getSpecies().getName());
            payload.addProperty("previousSpecies", e.getSourcePokemon().getSpecies().getName());
            client.sendEvent("cobblemon:pokemon_evolved", p.getUUID().toString(), p.getGameProfile().getName(),
                    zones.zoneAt(p), null, List.of(), payload);
        }));

        subscriptions.add(CobblemonEvents.LEVEL_UP_EVENT.subscribe(e -> {
            ServerPlayer p = e.getPokemon().getOwnerPlayer();
            if (p == null) return;
            JsonObject payload = new JsonObject();
            payload.addProperty("species", e.getPokemon().getSpecies().getName());
            payload.addProperty("oldLevel", e.getOldLevel());
            payload.addProperty("newLevel", e.getNewLevel());
            client.sendEvent("cobblemon:level_up", p.getUUID().toString(), p.getGameProfile().getName(),
                    zones.zoneAt(p), null, List.of(), payload);
        }));

        subscriptions.add(CobblemonEvents.POKEDEX_DATA_CHANGED_POST.subscribe(e -> {
            ServerPlayer p = server.getPlayerList().getPlayer(e.getPlayerUUID());
            if (p == null) return;
            int[] counts = countDex(e.getPokedexManager());
            JsonObject payload = new JsonObject();
            payload.addProperty("pokedexSeen", counts[0]);
            payload.addProperty("pokedexCaught", counts[1]);
            client.sendEvent("cobblemon:pokedex_updated", p.getUUID().toString(), p.getGameProfile().getName(),
                    zones.zoneAt(p), null, List.of(), payload);
        }));

        subscriptions.add(CobblemonEvents.BATTLE_STARTED_POST.subscribe(e -> {
            String actorId = battleActors.get(e.getBattle().getBattleId());
            for (BattleActor actor : e.getBattle().getActors()) {
                for (UUID pid : actor.getPlayerUUIDs()) {
                    ServerPlayer p = server.getPlayerList().getPlayer(pid);
                    if (p == null) continue;
                    JsonObject payload = new JsonObject();
                    payload.addProperty("battleId", e.getBattle().getBattleId().toString());
                    if (actorId != null) payload.addProperty("actorId", actorId);
                    client.sendEvent("cobblemon:battle_started", p.getUUID().toString(), p.getGameProfile().getName(),
                            zones.zoneAt(p), actorId, List.of(), payload);
                }
            }
        }));

        subscriptions.add(CobblemonEvents.BATTLE_VICTORY.subscribe(e -> {
            UUID bid = e.getBattle().getBattleId();
            String actorId = battleActors.remove(bid);
            releaseNpcTrainer(bid);
            for (BattleActor w : e.getWinners()) {
                for (UUID pid : w.getPlayerUUIDs()) {
                    ServerPlayer p = server.getPlayerList().getPlayer(pid);
                    if (p == null) continue;
                    JsonObject payload = new JsonObject();
                    payload.addProperty("wasWildCapture", e.getWasWildCapture());
                    if (actorId != null) payload.addProperty("actorId", actorId);
                    client.sendEvent("cobblemon:battle_victory", p.getUUID().toString(), p.getGameProfile().getName(),
                            zones.zoneAt(p), actorId, List.of(), payload);
                }
            }
            for (BattleActor l : e.getLosers()) {
                for (UUID pid : l.getPlayerUUIDs()) {
                    ServerPlayer p = server.getPlayerList().getPlayer(pid);
                    if (p == null) continue;
                    JsonObject payload = new JsonObject();
                    if (actorId != null) payload.addProperty("actorId", actorId);
                    client.sendEvent("cobblemon:battle_lost", p.getUUID().toString(), p.getGameProfile().getName(),
                            zones.zoneAt(p), actorId, List.of(), payload);
                }
            }
        }));

        subscriptions.add(CobblemonEvents.BATTLE_FLED.subscribe(e -> {
            UUID bid = e.getBattle().getBattleId();
            String actorId = battleActors.remove(bid);
            releaseNpcTrainer(bid);
            ServerPlayer p = e.getPlayer().getEntity();
            if (p != null) {
                JsonObject payload = new JsonObject();
                if (actorId != null) payload.addProperty("actorId", actorId);
                client.sendEvent("cobblemon:battle_fled", p.getUUID().toString(), p.getGameProfile().getName(),
                        zones.zoneAt(p), actorId, List.of(), payload);
            }
        }));

        subscriptions.add(CobblemonEvents.POKEMON_ENTITY_SPAWN.subscribe(e -> {
            if (!spawnRulesEnabled) return;
            Pokemon mon = e.getEntity().getPokemon();
            if (mon.getPersistentData().contains(STORY_TAG_KEY)) return;
            SpawnablePosition pos = e.getSpawnablePosition();
            String zoneId = zones.zoneAt(pos.getWorld(), pos.getPosition());
            ZoneSpawnRule rule = zoneId == null ? null : spawnRules.get(zoneId);
            if (rule != null && !rule.allowWildSpawns) {
                e.cancel();
                return;
            }
            int minLv = rule != null ? rule.levelMin : 1;
            int maxLv = Math.min(globalLevelCap, rule != null ? rule.levelMax : globalLevelCap);
            if (maxLv < minLv) maxLv = minLv;
            int clamped = Math.clamp(mon.getLevel(), minLv, maxLv);
            if (clamped != mon.getLevel()) mon.setLevel(clamped);
            if (rule != null && rule.shinyMultiplier > 1.0 && spawnRng.nextDouble() < ((rule.shinyMultiplier - 1.0) / 8192.0)) {
                mon.setShiny(true);
            }
        }));
    }

    @Override public List<Descriptor> descriptors() { return DESCRIPTORS; }
    @Override public List<String> eventTypes() { return EVENT_TYPES; }
    @Override public boolean supports(String capabilityId) { return capabilityId.startsWith("cobblemon:"); }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return switch (capabilityId) {
                case "cobblemon:inspect_party" -> inspectParty(params);
                case "cobblemon:heal_party" -> healParty(params);
                case "cobblemon:spawn_pokemon" -> spawnPokemon(params);
                case "cobblemon:apply_spawn_rules" -> CommandResult.success(applySpawnRules(params));
                case "cobblemon:start_trainer_battle" -> startTrainerBattle(params);
                case "cobblemon:give_pokemon" -> givePokemon(params);
                case "cobblemon:trade_pokemon" -> tradePokemon(params);
                case "cobblemon:faint_party_member" -> faintPartyMember(params);
                default -> CommandResult.failure("Unknown cobblemon capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }

    private ServerPlayer findPlayer(JsonObject params) {
        if (!params.has("playerId")) return null;
        try {
            return server.getPlayerList().getPlayer(UUID.fromString(params.get("playerId").getAsString()));
        } catch (IllegalArgumentException ex) {
            return null;
        }
    }

    private int[] countDex(AbstractPokedexManager dex) {
        int seen = 0, caught = 0;
        for (SpeciesDexRecord rec : dex.getSpeciesRecords().values()) {
            if (rec.hasAtLeast(PokedexEntryProgress.SEEN)) seen++;
            if (rec.hasAtLeast(PokedexEntryProgress.OWNED)) caught++;
        }
        return new int[]{seen, caught};
    }

    private JsonObject buildPartySnapshot(ServerPlayer p) {
        PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(p);
        JsonArray list = new JsonArray();
        for (int i = 0; i < party.size(); i++) {
            Pokemon mon = party.get(i);
            if (mon == null) continue;
            JsonObject m = new JsonObject();
            m.addProperty("species", mon.getSpecies().getName());
            m.addProperty("level", mon.getLevel());
            float maxHp = Math.max(1f, mon.getMaxHealth());
            m.addProperty("hpRatio", Math.clamp(mon.getCurrentHealth() / maxHp, 0f, 1f));
            JsonArray types = new JsonArray();
            for (ElementalType t : mon.getTypes()) types.add(t.getName().toLowerCase(java.util.Locale.ROOT));
            m.add("types", types);
            list.add(m);
        }
        int[] dex = countDex(Cobblemon.INSTANCE.getPlayerDataManager().getPokedexData(p));
        JsonObject out = new JsonObject();
        out.add("party", list);
        out.addProperty("pokedexSeen", dex[0]);
        out.addProperty("pokedexCaught", dex[1]);
        return out;
    }

    private CommandResult inspectParty(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        JsonObject snap = buildPartySnapshot(p);
        client.sendEvent("cobblemon:party_snapshot", p.getUUID().toString(), p.getGameProfile().getName(),
                zones.zoneAt(p), null, List.of(), snap);
        return CommandResult.success(snap);
    }

    private CommandResult healParty(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        Cobblemon.INSTANCE.getStorage().getParty(p).heal();
        p.sendSystemMessage(Component.literal("✦ Your Pokémon party has been fully healed."));
        JsonObject snap = buildPartySnapshot(p);
        client.sendEvent("cobblemon:party_snapshot", p.getUUID().toString(), p.getGameProfile().getName(),
                zones.zoneAt(p), null, List.of(), snap);
        return CommandResult.success(snap);
    }

    private CommandResult spawnPokemon(JsonObject params) {
        String species = params.get("species").getAsString();
        int level = params.has("level") ? Math.clamp(params.get("level").getAsInt(), 1, 100) : 10;
        String zoneId = params.has("zoneId") ? params.get("zoneId").getAsString() : "spawn";
        WorldStateData.ZoneAnchor zone = zones.resolveOrCreate(zoneId, zoneId, null);
        ServerLevel levelWorld = zones.levelFor(zone);

        PokemonProperties props = PokemonProperties.Companion.parse(species + " level=" + level);
        if (params.has("shiny") && params.get("shiny").getAsBoolean()) props.setShiny(true);
        if (params.has("aspects") && params.get("aspects").isJsonArray()) {
            Set<String> aspects = new HashSet<>();
            for (JsonElement el : params.getAsJsonArray("aspects")) {
                if (el.isJsonPrimitive()) aspects.add(el.getAsString());
            }
            if (!aspects.isEmpty()) props.setAspects(aspects);
        }
        if (params.has("heldItem") && !params.get("heldItem").isJsonNull()) {
            String heldItem = params.get("heldItem").getAsString().trim();
            if (!heldItem.isEmpty()) props.setHeldItem(heldItem);
        }
        PokemonEntity entity = props.createEntity(levelWorld);
        String storyTag = params.has("storyTag") ? params.get("storyTag").getAsString() : "story_spawn";
        entity.getPokemon().getPersistentData().putString(STORY_TAG_KEY, storyTag);
        entity.addTag("providence_story:" + storyTag);
        if (params.has("persistent") && params.get("persistent").getAsBoolean()) {
            entity.setPersistenceRequired();
        }
        entity.moveTo(zone.x + 1.5, zone.y, zone.z + 1.5, 0.0F, 0.0F);
        levelWorld.addFreshEntity(entity);

        JsonObject res = new JsonObject();
        res.addProperty("entityUuid", entity.getUUID().toString());
        res.addProperty("species", entity.getPokemon().getSpecies().getName());
        res.addProperty("level", entity.getPokemon().getLevel());
        res.addProperty("storyTag", storyTag);
        res.addProperty("persistent", entity.isPersistenceRequired());
        return CommandResult.success(res);
    }

    private synchronized RCTApi ensureRctApi() {
        if (rctApi == null) {
            rctApi = RCTApi.initInstance("providence_story");
        }
        if (!rctRegistryInitialized) {
            rctApi.getTrainerRegistry().init(server);
            rctRegistryInitialized = true;
        }
        return rctApi;
    }

    private void releaseNpcTrainer(UUID battleId) {
        String key = battleNpcKeys.remove(battleId);
        if (key != null && rctApi != null) {
            try {
                rctApi.getTrainerRegistry().unregisterById(key);
            } catch (RuntimeException ignored) {}
        }
    }

    private CommandResult startTrainerBattle(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        String actorId = params.get("actorId").getAsString();
        StoryNpcEntity npc = npcs.find(actorId);
        String trainerName = npc != null ? npc.displayName() : actorId;

        PlayerPartyStore playerParty = Cobblemon.INSTANCE.getStorage().getParty(p);
        JsonArray preFaint = params.has("preFaint") && params.get("preFaint").isJsonArray()
                ? params.getAsJsonArray("preFaint")
                : new JsonArray();
        for (JsonElement el : preFaint) {
            if (el.isJsonObject()) faintMatching(playerParty, el.getAsJsonObject());
        }
        if (preFaint.size() > 0) sendPartySnapshot(p);
        List<BattlePokemon> playerTeam = playerParty.toBattleTeam(false, false, null);
        if (playerTeam.isEmpty()) {
            return CommandResult.failure("Player has no usable Pokémon in party");
        }

        int maxPartyLevel = 5;
        for (int i = 0; i < playerParty.size(); i++) {
            Pokemon m = playerParty.get(i);
            if (m != null) maxPartyLevel = Math.max(maxPartyLevel, m.getLevel());
        }

        String scalingMode = params.has("scalingMode") ? params.get("scalingMode").getAsString() : "match_party";
        int levelOffset = params.has("levelOffset") ? params.get("levelOffset").getAsInt() : 0;
        int baseLevel = params.has("baseLevel") ? params.get("baseLevel").getAsInt() : 10;
        int scaledLevel = switch (scalingMode) {
            case "fixed" -> Math.clamp(baseLevel, 1, 100);
            case "party_plus" -> Math.clamp(Math.max(baseLevel, maxPartyLevel + levelOffset), 1, 100);
            default -> Math.clamp(maxPartyLevel + levelOffset, 1, 100);
        };

        List<Pokemon> npcMons = new ArrayList<>();
        JsonArray roster = params.has("roster") && params.get("roster").isJsonArray()
                ? params.getAsJsonArray("roster")
                : new JsonArray();
        for (JsonElement el : roster) {
            JsonObject slot = el.getAsJsonObject();
            String species = slot.get("species").getAsString();
            int lv = slot.has("level") ? Math.clamp(slot.get("level").getAsInt(), 1, 100) : scaledLevel;
            PokemonProperties props = PokemonProperties.Companion.parse(species + " level=" + lv);
            if (slot.has("shiny") && slot.get("shiny").getAsBoolean()) props.setShiny(true);
            Set<String> aspects = new HashSet<>();
            if (slot.has("aspects") && slot.get("aspects").isJsonArray()) {
                for (JsonElement a : slot.getAsJsonArray("aspects")) {
                    if (a.isJsonPrimitive()) aspects.add(a.getAsString());
                }
            }
            if (slot.has("mega") && !slot.get("mega").isJsonNull()) {
                if (slot.get("mega").isJsonPrimitive() && slot.get("mega").getAsJsonPrimitive().isBoolean()) {
                    if (slot.get("mega").getAsBoolean()) aspects.add("mega");
                } else {
                    String choice = slot.get("mega").getAsString().toLowerCase(Locale.ROOT);
                    if ("x".equals(choice)) aspects.add("mega_x");
                    else if ("y".equals(choice)) aspects.add("mega_y");
                    else if ("true".equals(choice)) aspects.add("mega");
                }
            }
            if (!aspects.isEmpty()) props.setAspects(aspects);
            if (slot.has("heldItem") && !slot.get("heldItem").isJsonNull()) {
                String held = slot.get("heldItem").getAsString().trim();
                if (!held.isEmpty()) props.setHeldItem(held);
            }
            if (slot.has("moves") && slot.get("moves").isJsonArray()) {
                List<String> moves = new ArrayList<>();
                for (JsonElement mv : slot.getAsJsonArray("moves")) moves.add(mv.getAsString());
                if (!moves.isEmpty()) props.setMoves(moves);
            }
            Pokemon mon = props.create();
            if (slot.has("mega") && !slot.get("mega").isJsonNull()) {
                // Mark once so RCTAPI's AI can treat the form as a mega form if needed.
                mon.getPersistentData().putBoolean("providence_mega", true);
            }
            npcMons.add(mon);
        }
        if (npcMons.isEmpty()) {
            return CommandResult.failure("Trainer roster is empty");
        }

        // RCTAPI supplies the in-battle AI (move selection, switching, items, gimmicks) and
        // accepts a LivingEntity-backed trainer, so the story NPC becomes the battle actor.
        try {
            RCTApi api = ensureRctApi();
            TrainerRegistry registry = api.getTrainerRegistry();
            String playerKey = "providence_player:" + p.getUUID();
            registry.unregisterById(playerKey);
            TrainerPlayer playerTrainer = registry.registerPlayer(playerKey, p);
            String npcKey = "providence_npc:" + actorId + ":" + UUID.randomUUID();
            TrainerNPC trainer = new TrainerNPC(
                    Text.literal(trainerName),
                    npcMons.toArray(new Pokemon[0]),
                    new TrainerNPC.GimmicksMap(),
                    new TrainerBag(),
                    new RCTBattleAI(),
                    npc != null ? npc : TrainerNPC.getDummyEntity(server)
            );
            registry.registerNPC(npcKey, trainer);
            UUID battleId = api.getBattleManager().startBattle(
                    List.of(playerTrainer),
                    List.of(trainer),
                    com.gitlab.srcmc.rctapi.api.battle.BattleFormat.GEN_9_SINGLES,
                    new BattleRules()
            );
            if (battleId == null) {
                registry.unregisterById(npcKey);
                return CommandResult.failure("RCTAPI could not start the battle");
            }
            battleActors.put(battleId, actorId);
            battleNpcKeys.put(battleId, npcKey);
            JsonObject res = new JsonObject();
            res.addProperty("battleId", battleId.toString());
            res.addProperty("actorId", actorId);
            res.addProperty("scaledLevel", scaledLevel);
            res.addProperty("ai", "rctapi");
            return CommandResult.success(res);
        } catch (Throwable ex) {
            Providence.LOG.warn("RCTAPI trainer battle failed: {}", ex.toString());
            return CommandResult.failure("RCTAPI trainer battle failed: " + ex.getMessage());
        }
    }

    // --- Pokéball-free grants and NPC trades -------------------------------------------

    private CommandResult givePokemon(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        if (hasPendingChoice(p)) return CommandResult.failure("Player already has a pending choice");
        String destination = params.has("destination") ? params.get("destination").getAsString() : "party";
        if (!"party".equals(destination) && !"pc".equals(destination)) {
            return CommandResult.failure("Unknown destination: " + destination);
        }

        Pokemon mon;
        try {
            mon = buildPokemon(params, p);
        } catch (RuntimeException ex) {
            return CommandResult.failure("Invalid Pokémon: " + ex.getMessage());
        }

        PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(p);
        PCStore pc = Cobblemon.INSTANCE.getStorage().getPC(p);

        if ("pc".equals(destination)) {
            PCPosition pos = pc.getFirstAvailablePosition();
            if (pos == null) return CommandResult.failure("PC is full");
            pc.set(pos, mon);
            notifyGiven(p, mon, "pc");
            emitGiven(p, mon, "pc", pos, null);
            return CommandResult.success(giveResult(mon, "pc", pos, null));
        }

        PartyPosition slot = party.getFirstAvailablePosition();
        if (slot != null) {
            party.set(slot, mon);
            notifyGiven(p, mon, "party");
            emitGiven(p, mon, "party", null, slot);
            return CommandResult.success(giveResult(mon, "party", null, slot));
        }

        // Full party: never overwrite or silently reroute — the player chooses who leaves.
        if (pc.getFirstAvailablePosition() == null) {
            return CommandResult.failure("Party and PC are both full; cannot give " + mon.getSpecies().getName());
        }
        savePending(p, "give_pokemon", params);
        showSwapPrompt(p, params, mon);
        JsonObject res = new JsonObject();
        res.addProperty("pendingSwap", true);
        res.addProperty("species", mon.getSpecies().getName());
        res.addProperty("level", mon.getLevel());
        res.addProperty("destination", "party");
        return CommandResult.success(res);
    }

    private CommandResult tradePokemon(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        if (hasPendingChoice(p)) return CommandResult.failure("Player already has a pending choice");
        if (!params.has("species")) return CommandResult.failure("Missing offered species");

        Pokemon offered;
        try {
            offered = buildPokemon(params, p);
        } catch (RuntimeException ex) {
            return CommandResult.failure("Invalid offered Pokémon: " + ex.getMessage());
        }
        if (!hasEligibleTradeMon(p, params)) {
            return CommandResult.failure("Player has no eligible Pokémon to trade");
        }

        savePending(p, "trade_pokemon", params);
        showTradePrompt(p, params, offered);
        JsonObject res = new JsonObject();
        res.addProperty("pendingTrade", true);
        res.addProperty("species", offered.getSpecies().getName());
        res.addProperty("level", offered.getLevel());
        return CommandResult.success(res);
    }

    private Pokemon buildPokemon(JsonObject params, ServerPlayer p) {
        String species = params.get("species").getAsString().trim().toLowerCase(Locale.ROOT);
        if (species.isEmpty()) throw new IllegalArgumentException("species is empty");
        int level = params.has("level") && !params.get("level").isJsonNull()
                ? Math.clamp(params.get("level").getAsInt(), 1, 100)
                : 5;
        PokemonProperties props = PokemonProperties.Companion.parse(species + " level=" + level);
        if (params.has("shiny") && params.get("shiny").getAsBoolean()) props.setShiny(true);
        if (params.has("aspects") && params.get("aspects").isJsonArray()) {
            Set<String> aspects = new HashSet<>();
            for (JsonElement el : params.getAsJsonArray("aspects")) {
                if (el.isJsonPrimitive()) aspects.add(el.getAsString());
            }
            if (!aspects.isEmpty()) props.setAspects(aspects);
        }
        if (params.has("moves") && params.get("moves").isJsonArray()) {
            List<String> moves = new ArrayList<>();
            for (JsonElement el : params.getAsJsonArray("moves")) {
                if (el.isJsonPrimitive() && moves.size() < 4) moves.add(el.getAsString());
            }
            if (!moves.isEmpty()) props.setMoves(moves);
        }
        if (params.has("ability") && !params.get("ability").isJsonNull()) {
            String ability = params.get("ability").getAsString().trim();
            if (!ability.isEmpty()) props.setAbility(ability);
        }
        if (params.has("nature") && !params.get("nature").isJsonNull()) {
            String nature = params.get("nature").getAsString().trim();
            if (!nature.isEmpty()) props.setNature(nature);
        }
        if (params.has("heldItem") && !params.get("heldItem").isJsonNull()) {
            String heldItem = params.get("heldItem").getAsString().trim();
            if (!heldItem.isEmpty()) props.setHeldItem(heldItem);
        }
        if (params.has("nickname") && !params.get("nickname").isJsonNull()) {
            String nickname = params.get("nickname").getAsString().trim();
            if (!nickname.isEmpty()) props.setNickname(Component.literal(nickname));
        }
        Pokemon mon = props.create(p);
        if (params.has("storyTag") && !params.get("storyTag").isJsonNull()) {
            String tag = params.get("storyTag").getAsString().trim();
            if (!tag.isEmpty()) mon.getPersistentData().putString(STORY_TAG_KEY, tag);
        }
        return mon;
    }

    private void showSwapPrompt(ServerPlayer p, JsonObject params, Pokemon preview) {
        PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(p);
        List<Payloads.ChoiceEntry> choices = new ArrayList<>();
        for (int i = 0; i < party.size(); i++) {
            Pokemon m = party.get(i);
            if (m == null) continue;
            choices.add(new Payloads.ChoiceEntry("swap_" + i, choiceLabel("Swap out ", m)));
        }
        String text = "Your party is full. Choose which Pokémon to swap out for "
                + preview.getSpecies().getName() + " Lv." + preview.getLevel() + ".";
        Payloads.OpenDialoguePayload payload = new Payloads.OpenDialoguePayload(
                SWAP_ACTOR_ID, "Party full", "Choose a Pokémon to swap out",
                "professor", "#f59e0b", text, "neutral", false, "", choices);
        PendingChoices.register(p, payload, (player, choiceId) -> handleSwapChoice(player, choiceId));
    }

    private boolean handleSwapChoice(ServerPlayer player, String choiceId) {
        JsonObject root = loadPending(player);
        if (root == null || !"give_pokemon".equals(root.get("kind").getAsString())) return true;
        JsonObject params = root.getAsJsonObject("params");
        if (choiceId == null || !choiceId.startsWith("swap_")) return false;
        int idx;
        try {
            idx = Integer.parseInt(choiceId.substring("swap_".length()));
        } catch (NumberFormatException ex) {
            return false;
        }
        PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(player);
        if (idx < 0 || idx >= party.size() || party.get(idx) == null) return false;
        Pokemon old = party.get(idx);
        PCStore pc = Cobblemon.INSTANCE.getStorage().getPC(player);
        PCPosition pcPos = pc.getFirstAvailablePosition();
        if (pcPos == null) {
            player.sendSystemMessage(Component.literal("✦ Your PC is full — no room to move "
                    + old.getDisplayName(false).getString() + ".").withStyle(ChatFormatting.GOLD));
            return false;
        }
        Pokemon mon;
        try {
            mon = buildPokemon(params, player);
        } catch (RuntimeException ex) {
            clearPending(player);
            player.sendSystemMessage(Component.literal("✦ Could not prepare that Pokémon.").withStyle(ChatFormatting.RED));
            return true;
        }
        pc.set(pcPos, old);
        party.set(idx, mon);
        clearPending(player);
        player.sendSystemMessage(Component.literal("✦ " + mon.getSpecies().getName()
                + " joined your party; " + old.getSpecies().getName() + " went to your PC.").withStyle(ChatFormatting.GOLD));
        emitGiven(player, mon, "party", null, new PartyPosition(idx));
        return true;
    }

    private void showTradePrompt(ServerPlayer p, JsonObject params, Pokemon offered) {
        String actorId = params.has("actorId") && !params.get("actorId").isJsonNull()
                ? params.get("actorId").getAsString()
                : null;
        StoryNpcEntity npc = actorId != null ? npcs.find(actorId) : null;
        String npcName = npc != null ? npc.displayName() : "A trainer";
        PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(p);
        List<Payloads.ChoiceEntry> choices = new ArrayList<>();
        for (int i = 0; i < party.size(); i++) {
            Pokemon m = party.get(i);
            if (m == null || !isEligibleTradeMon(m, params)) continue;
            choices.add(new Payloads.ChoiceEntry("trade_" + i, choiceLabel("Give away ", m)));
        }
        String text = npcName + " offers " + offered.getSpecies().getName() + " Lv." + offered.getLevel()
                + " for one of your Pokémon. Choose which one to trade.";
        Payloads.OpenDialoguePayload payload = new Payloads.OpenDialoguePayload(
                TRADE_ACTOR_ID, npcName, "Pokémon Trade",
                "professor", "#f59e0b", text, "neutral", false, "", choices);
        PendingChoices.register(p, payload, (player, choiceId) -> handleTradeChoice(player, choiceId));
    }

    private boolean handleTradeChoice(ServerPlayer player, String choiceId) {
        JsonObject root = loadPending(player);
        if (root == null || !"trade_pokemon".equals(root.get("kind").getAsString())) return true;
        JsonObject params = root.getAsJsonObject("params");
        if (choiceId == null || !choiceId.startsWith("trade_")) return false;
        int idx;
        try {
            idx = Integer.parseInt(choiceId.substring("trade_".length()));
        } catch (NumberFormatException ex) {
            return false;
        }
        PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(player);
        if (idx < 0 || idx >= party.size() || !isEligibleTradeMon(party.get(idx), params)) return false;
        Pokemon old = party.get(idx);
        Pokemon offered;
        try {
            offered = buildPokemon(params, player);
        } catch (RuntimeException ex) {
            clearPending(player);
            player.sendSystemMessage(Component.literal("✦ Could not prepare that trade.").withStyle(ChatFormatting.RED));
            return true;
        }

        String actorId = params.has("actorId") && !params.get("actorId").isJsonNull()
                ? params.get("actorId").getAsString()
                : null;
        StoryNpcEntity npc = actorId != null ? npcs.find(actorId) : null;
        String npcName = npc != null ? npc.displayName() : "Trainer";
        UUID npcUuid = npc != null
                ? npc.getUUID()
                : UUID.nameUUIDFromBytes(("providence_trade:" + player.getUUID()).getBytes(StandardCharsets.UTF_8));

        try {
            PlayerTradeParticipant playerPart = new PlayerTradeParticipant(player);
            NpcTradeParticipant npcPart = new NpcTradeParticipant(npcUuid, npcName, offered);
            ActiveTrade active = new ActiveTrade(playerPart, npcPart);
            TradeManager.INSTANCE.performTrade(active, playerPart, old, npcPart, offered);
        } catch (RuntimeException ex) {
            Providence.LOG.warn("NPC trade failed: {}", ex.toString());
            player.sendSystemMessage(Component.literal("✦ The trade could not be completed.").withStyle(ChatFormatting.RED));
            return false;
        }

        PlayerPartyStore after = Cobblemon.INSTANCE.getStorage().getParty(player);
        boolean received = false;
        for (int i = 0; i < after.size(); i++) {
            Pokemon m = after.get(i);
            if (m != null && m.getUuid().equals(offered.getUuid())) {
                received = true;
                break;
            }
        }
        if (!received) {
            player.sendSystemMessage(Component.literal("✦ The trade could not be completed.").withStyle(ChatFormatting.RED));
            return false;
        }

        clearPending(player);
        player.sendSystemMessage(Component.literal("✦ Traded " + old.getSpecies().getName()
                + " for " + offered.getSpecies().getName() + ".").withStyle(ChatFormatting.GOLD));
        emitTraded(player, old, offered, actorId);
        return true;
    }

    private static String choiceLabel(String prefix, Pokemon mon) {
        String label = prefix + mon.getDisplayName(false).getString() + " Lv." + mon.getLevel();
        return label.length() > 120 ? label.substring(0, 117) + "..." : label;
    }

    private CommandResult faintPartyMember(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(p);
        JsonArray matched = faintMatching(party, params);
        JsonObject res = new JsonObject();
        res.add("faintedSlots", matched);
        res.addProperty("count", matched.size());
        if (matched.size() > 0) {
            sendPartySnapshot(p);
            return CommandResult.success(res);
        }
        return CommandResult.failure("No matching party Pokémon");
    }

    /**
     * Sets current health to 0 for party slots matching the selector object
     * ({@code slot}, {@code species}, {@code storyTag}; omitted fields are wildcards).
     */
    private JsonArray faintMatching(PlayerPartyStore party, JsonObject selector) {
        JsonArray matched = new JsonArray();
        if (selector == null) return matched;
        boolean hasSlot = selector.has("slot") && !selector.get("slot").isJsonNull();
        int wantedSlot = hasSlot ? Math.clamp(selector.get("slot").getAsInt(), 0, party.size() - 1) : -1;
        String wantedSpecies = selector.has("species") && !selector.get("species").isJsonNull()
                ? selector.get("species").getAsString()
                : null;
        String wantedTag = selector.has("storyTag") && !selector.get("storyTag").isJsonNull()
                ? selector.get("storyTag").getAsString()
                : null;
        for (int i = 0; i < party.size(); i++) {
            if (hasSlot && i != wantedSlot) continue;
            Pokemon m = party.get(i);
            if (m == null) continue;
            if (wantedSpecies != null && !m.getSpecies().getName().equalsIgnoreCase(wantedSpecies)) continue;
            if (wantedTag != null && !wantedTag.equals(m.getPersistentData().getString(STORY_TAG_KEY))) continue;
            m.setCurrentHealth(0);
            matched.add(i);
        }
        return matched;
    }

    private boolean isEligibleTradeMon(Pokemon mon, JsonObject params) {
        if (mon == null) return false;
        if (params.has("wantSpecies") && !params.get("wantSpecies").isJsonNull()) {
            if (!mon.getSpecies().getName().equalsIgnoreCase(params.get("wantSpecies").getAsString())) return false;
        }
        if (params.has("wantStoryTag") && !params.get("wantStoryTag").isJsonNull()) {
            String wantTag = params.get("wantStoryTag").getAsString();
            if (!wantTag.equals(mon.getPersistentData().getString(STORY_TAG_KEY))) return false;
        }
        if (params.has("wantShiny") && params.get("wantShiny").getAsBoolean() != mon.getShiny()) return false;
        if (params.has("wantLevel") && !params.get("wantLevel").isJsonNull()) {
            if (mon.getLevel() != params.get("wantLevel").getAsInt()) return false;
        }
        if (params.has("wantMinLevel") && !params.get("wantMinLevel").isJsonNull()) {
            if (mon.getLevel() < params.get("wantMinLevel").getAsInt()) return false;
        }
        if (params.has("wantMaxLevel") && !params.get("wantMaxLevel").isJsonNull()) {
            if (mon.getLevel() > params.get("wantMaxLevel").getAsInt()) return false;
        }
        return true;
    }

    private boolean hasEligibleTradeMon(ServerPlayer p, JsonObject params) {
        PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(p);
        for (int i = 0; i < party.size(); i++) {
            if (isEligibleTradeMon(party.get(i), params)) return true;
        }
        return false;
    }

    private JsonObject giveResult(Pokemon mon, String destination, PCPosition pcPos, PartyPosition slot) {
        JsonObject res = new JsonObject();
        res.addProperty("uuid", mon.getUuid().toString());
        res.addProperty("species", mon.getSpecies().getName());
        res.addProperty("level", mon.getLevel());
        res.addProperty("destination", destination);
        if (slot != null) res.addProperty("slot", slot.getSlot());
        if (pcPos != null) {
            res.addProperty("box", pcPos.getBox());
            res.addProperty("boxSlot", pcPos.getSlot());
        }
        return res;
    }

    private void notifyGiven(ServerPlayer p, Pokemon mon, String destination) {
        String name = mon.getDisplayName(false).getString();
        String where = "pc".equals(destination) ? "was sent to your PC" : "joined your party";
        Feedback.notify(p, name + " Lv. " + mon.getLevel() + " " + where + ".");
    }

    private void emitGiven(ServerPlayer p, Pokemon mon, String destination, PCPosition pcPos, PartyPosition slot) {
        JsonObject payload = new JsonObject();
        payload.addProperty("species", mon.getSpecies().getName());
        payload.addProperty("level", mon.getLevel());
        payload.addProperty("uuid", mon.getUuid().toString());
        payload.addProperty("destination", destination);
        String tag = mon.getPersistentData().getString(STORY_TAG_KEY);
        if (!tag.isEmpty()) payload.addProperty("storyTag", tag);
        if (slot != null) payload.addProperty("slot", slot.getSlot());
        if (pcPos != null) {
            payload.addProperty("box", pcPos.getBox());
            payload.addProperty("boxSlot", pcPos.getSlot());
        }
        client.sendEvent("cobblemon:pokemon_given", p.getUUID().toString(), p.getGameProfile().getName(),
                zones.zoneAt(p), null, List.of(), payload);
        sendPartySnapshot(p);
    }

    private void emitTraded(ServerPlayer p, Pokemon given, Pokemon received, String actorId) {
        JsonObject payload = new JsonObject();
        payload.addProperty("species", received.getSpecies().getName());
        payload.addProperty("level", received.getLevel());
        payload.addProperty("uuid", received.getUuid().toString());
        payload.addProperty("givenSpecies", given.getSpecies().getName());
        payload.addProperty("givenUuid", given.getUuid().toString());
        payload.addProperty("receivedSpecies", received.getSpecies().getName());
        payload.addProperty("receivedUuid", received.getUuid().toString());
        String tag = received.getPersistentData().getString(STORY_TAG_KEY);
        if (!tag.isEmpty()) payload.addProperty("storyTag", tag);
        if (actorId != null && !actorId.isEmpty()) payload.addProperty("actorId", actorId);
        client.sendEvent("cobblemon:pokemon_traded", p.getUUID().toString(), p.getGameProfile().getName(),
                zones.zoneAt(p), actorId, List.of(), payload);
        sendPartySnapshot(p);
    }

    private void sendPartySnapshot(ServerPlayer p) {
        client.sendEvent("cobblemon:party_snapshot", p.getUUID().toString(), p.getGameProfile().getName(),
                zones.zoneAt(p), null, List.of(), buildPartySnapshot(p));
    }

    private void savePending(ServerPlayer p, String kind, JsonObject params) {
        JsonObject root = new JsonObject();
        root.addProperty("kind", kind);
        root.add("params", params.deepCopy());
        data.state.pendingActions.put(p.getUUID().toString(), root.toString());
        data.setDirty();
    }

    private JsonObject loadPending(ServerPlayer p) {
        String raw = data.state.pendingActions.get(p.getUUID().toString());
        if (raw == null || raw.isBlank()) return null;
        try {
            return JsonParser.parseString(raw).getAsJsonObject();
        } catch (RuntimeException ex) {
            return null;
        }
    }

    private boolean hasPendingChoice(ServerPlayer p) {
        return PendingChoices.hasPending(p.getUUID()) || data.state.pendingActions.containsKey(p.getUUID().toString());
    }

    private void clearPending(ServerPlayer p) {
        if (data.state.pendingActions.remove(p.getUUID().toString()) != null) data.setDirty();
        PendingChoices.clear(p.getUUID());
    }

    @Override
    public void onPlayerJoin(ServerPlayer player) {
        if (PendingChoices.hasPending(player.getUUID())) return;
        JsonObject root = loadPending(player);
        if (root == null) return;
        String kind = root.has("kind") ? root.get("kind").getAsString() : "";
        JsonObject params = root.has("params") && root.get("params").isJsonObject()
                ? root.getAsJsonObject("params")
                : new JsonObject();
        try {
            if ("give_pokemon".equals(kind)) {
                Pokemon preview = buildPokemon(params, player);
                PlayerPartyStore party = Cobblemon.INSTANCE.getStorage().getParty(player);
                PartyPosition slot = party.getFirstAvailablePosition();
                if (slot != null) {
                    party.set(slot, preview);
                    clearPending(player);
                    notifyGiven(player, preview, "party");
                    emitGiven(player, preview, "party", null, slot);
                    return;
                }
                if (Cobblemon.INSTANCE.getStorage().getPC(player).getFirstAvailablePosition() == null) {
                    clearPending(player);
                    player.sendSystemMessage(Component.literal(
                            "✦ Your party and PC are full; " + preview.getSpecies().getName() + " could not be delivered.")
                            .withStyle(ChatFormatting.RED));
                    return;
                }
                showSwapPrompt(player, params, preview);
            } else if ("trade_pokemon".equals(kind)) {
                if (!hasEligibleTradeMon(player, params)) {
                    clearPending(player);
                    player.sendSystemMessage(Component.literal(
                            "✦ That trade is no longer possible — no eligible Pokémon in your party.")
                            .withStyle(ChatFormatting.GOLD));
                    return;
                }
                showTradePrompt(player, params, buildPokemon(params, player));
            } else {
                clearPending(player);
            }
        } catch (RuntimeException ex) {
            clearPending(player);
            Providence.LOG.warn("Could not resume pending Cobblemon action for {}: {}", player.getUUID(), ex.toString());
        }
    }

    /** Temporary trade participant standing in for the story NPC; the traded-away Pokémon is discarded. */
    private static final class NpcTradeParticipant implements TradeParticipant {
        private final UUID uuid;
        private final Component name;
        private final PartyStore party;

        NpcTradeParticipant(UUID uuid, String name, Pokemon offered) {
            this.uuid = uuid;
            this.name = Component.literal(name);
            this.party = new PartyStore(uuid);
            this.party.add(offered);
        }

        @Override public UUID getUuid() { return uuid; }
        @Override public Component getName() { return name; }
        @Override public PartyStore getParty() { return party; }
        @Override public void updateOffer(ActiveTrade trade, TradeParticipant participant, Pokemon pokemon) {}
        @Override public void changeTradeAcceptance(ActiveTrade trade, UUID pokemonId, boolean accepted) {}
        @Override public void startTradeProcess(ActiveTrade trade, boolean accepted) {}
        @Override public void cancelTrade(ActiveTrade trade) {}
        @Override public void completeTrade(ActiveTrade trade, UUID pokemonId1, UUID pokemonId2) {}
    }

    @Override
    public void close() {
        if (this.influenceBuilder != null) {
            try {
                PlayerSpawnerFactory.INSTANCE.getInfluenceBuilders().remove(this.influenceBuilder);
            } catch (RuntimeException ignored) {}
            this.influenceBuilder = null;
        }
        for (ObservableSubscription<?> sub : subscriptions) {
            try {
                unsubscribeUnchecked(sub);
            } catch (Throwable ignored) {}
        }
        subscriptions.clear();
    }

    @SuppressWarnings({"rawtypes", "unchecked"})
    private static void unsubscribeUnchecked(ObservableSubscription sub) {
        sub.unsubscribe();
    }
}
