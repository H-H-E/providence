package dev.providence.compat.cobblemon;

import com.cobblemon.mod.common.Cobblemon;
import com.cobblemon.mod.common.api.battles.model.PokemonBattle;
import com.cobblemon.mod.common.api.battles.model.actor.AIBattleActor;
import com.cobblemon.mod.common.api.battles.model.actor.ActorType;
import com.cobblemon.mod.common.api.battles.model.actor.BattleActor;
import com.cobblemon.mod.common.api.battles.model.actor.EntityBackedBattleActor;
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
import com.cobblemon.mod.common.api.storage.party.PlayerPartyStore;
import com.cobblemon.mod.common.api.types.ElementalType;
import com.cobblemon.mod.common.battles.BattleFormat;
import com.cobblemon.mod.common.battles.BattleRegistry;
import com.cobblemon.mod.common.battles.BattleSide;
import com.cobblemon.mod.common.battles.BattleStartResult;
import com.cobblemon.mod.common.battles.actor.PlayerBattleActor;
import com.cobblemon.mod.common.battles.ai.StrongBattleAI;
import com.cobblemon.mod.common.battles.pokemon.BattlePokemon;
import com.cobblemon.mod.common.entity.pokemon.PokemonEntity;
import com.cobblemon.mod.common.pokemon.Pokemon;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import dev.providence.Providence;
import dev.providence.WorldStateData;
import dev.providence.bridge.CapabilityHandler;
import dev.providence.bridge.GseClient;
import dev.providence.bridge.MapSettingsManager;
import dev.providence.bridge.ZoneManager;
import dev.providence.npc.NpcManager;
import dev.providence.npc.StoryNpcEntity;
import kotlin.Unit;
import kotlin.jvm.functions.Function1;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.Vec3;

import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Optional native Cobblemon 1.8.4 bridge. Never loaded unless ModList reports "cobblemon".
 * Subscribes to CobblemonEvents and exposes cobblemon:* capabilities backed by StoryNpcEntity.
 */
public final class CobblemonBridge implements CapabilityHandler, AutoCloseable {
    private static final String STORY_TAG_KEY = "providence_story_tag";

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
                    Map.of("zoneId", "string", "species", "string", "level", "number", "storyTag", "string?", "shiny", "boolean?"),
                    List.of("cobblemon", "world")),
            new Descriptor("cobblemon:apply_spawn_rules", "Apply live per-zone Cobblemon wild spawn rules (safe zones, level bounds, species filters/weights).",
                    Map.of("enabled", "boolean", "globalLevelCap", "number?", "zoneRules", "array"),
                    List.of("cobblemon", "map")),
            new Descriptor("cobblemon:start_trainer_battle", "Start a dynamically scaled Cobblemon battle against a StoryNpcEntity.",
                    Map.of("playerId", "string", "actorId", "string", "scalingMode", "string?", "levelOffset", "number?", "baseLevel", "number?", "roster", "array"),
                    List.of("cobblemon", "battle")),
            new Descriptor("cobblemon:inspect_party", "Read a player's active Pokémon party and Pokédex milestones.",
                    Map.of("playerId", "string"),
                    List.of("cobblemon", "query")),
            new Descriptor("cobblemon:heal_party", "Fully heal a player's active Pokémon party.",
                    Map.of("playerId", "string"),
                    List.of("cobblemon", "utility")),
            new Descriptor("cobblemon:give_pokemon", "Grant a bounded story Pokémon directly to a player's party/PC.",
                    Map.of("playerId", "string", "species", "string", "level", "number", "shiny", "boolean?", "storyTag", "string?"),
                    List.of("cobblemon", "reward")),
            new Descriptor("cobblemon:give_item", "Grant a bounded Cobblemon item stack to a player.",
                    Map.of("playerId", "string", "itemId", "string", "count", "number"),
                    List.of("cobblemon", "reward"))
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
            "cobblemon:battle_fled"
    );

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;
    private final NpcManager npcs;
    private final List<ObservableSubscription<?>> subscriptions = new ArrayList<>();
    private final Map<UUID, String> battleActors = new ConcurrentHashMap<>();
    private final Map<String, ZoneSpawnRule> spawnRules = new ConcurrentHashMap<>();
    private final Random spawnRng = new Random();
    private volatile boolean spawnRulesEnabled = true;
    private volatile int globalLevelCap = 100;
    private Function1<ServerPlayer, SpawningInfluence> influenceBuilder;

    CobblemonBridge(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones,
            NpcManager npcs,
            MapSettingsManager mapSettings
    ) {
        this.server = server;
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
            for (ElementalType t : mon.getTypes()) types.add(t.getName());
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
                case "cobblemon:give_pokemon" -> givePokemon(params);
                case "cobblemon:give_item" -> giveItem(params);
                case "cobblemon:spawn_pokemon" -> spawnPokemon(params);
                case "cobblemon:apply_spawn_rules" -> CommandResult.success(applySpawnRules(params));
                case "cobblemon:start_trainer_battle" -> startTrainerBattle(params);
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
            for (ElementalType t : mon.getTypes()) types.add(t.getName());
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

    private CommandResult givePokemon(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        String species = params.get("species").getAsString();
        int level = params.has("level") ? Math.clamp(params.get("level").getAsInt(), 1, 100) : 5;
        PokemonProperties props = PokemonProperties.Companion.parse(species + " level=" + level);
        if (params.has("shiny") && params.get("shiny").getAsBoolean()) props.setShiny(true);
        Pokemon mon = props.create(p);
        if (params.has("storyTag")) mon.getPersistentData().putString(STORY_TAG_KEY, params.get("storyTag").getAsString());
        boolean added = Cobblemon.INSTANCE.getStorage().getParty(p).add(mon);
        JsonObject res = new JsonObject();
        res.addProperty("species", mon.getSpecies().getName());
        res.addProperty("level", mon.getLevel());
        res.addProperty("added", added);
        client.sendEvent("cobblemon:party_snapshot", p.getUUID().toString(), p.getGameProfile().getName(),
                zones.zoneAt(p), null, List.of(), buildPartySnapshot(p));
        return CommandResult.success(res);
    }

    private CommandResult giveItem(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        String itemId = params.get("itemId").getAsString();
        int count = params.has("count") ? Math.clamp(params.get("count").getAsInt(), 1, 64) : 1;
        ResourceLocation rl = ResourceLocation.tryParse(itemId);
        if (rl == null || !BuiltInRegistries.ITEM.containsKey(rl)) {
            return CommandResult.failure("Unknown item: " + itemId);
        }
        Item item = BuiltInRegistries.ITEM.get(rl);
        p.getInventory().add(new ItemStack(item, count));
        JsonObject res = new JsonObject();
        res.addProperty("itemId", itemId);
        res.addProperty("count", count);
        return CommandResult.success(res);
    }

    private CommandResult spawnPokemon(JsonObject params) {
        String species = params.get("species").getAsString();
        int level = params.has("level") ? Math.clamp(params.get("level").getAsInt(), 1, 100) : 10;
        String zoneId = params.has("zoneId") ? params.get("zoneId").getAsString() : "spawn";
        WorldStateData.ZoneAnchor zone = zones.resolveOrCreate(zoneId, zoneId, null);
        ServerLevel levelWorld = zones.levelFor(zone);

        PokemonProperties props = PokemonProperties.Companion.parse(species + " level=" + level);
        if (params.has("shiny") && params.get("shiny").getAsBoolean()) props.setShiny(true);
        PokemonEntity entity = props.createEntity(levelWorld);
        String storyTag = params.has("storyTag") ? params.get("storyTag").getAsString() : "story_spawn";
        entity.getPokemon().getPersistentData().putString(STORY_TAG_KEY, storyTag);
        entity.addTag("providence_story:" + storyTag);
        entity.moveTo(zone.x + 1.5, zone.y, zone.z + 1.5, 0.0F, 0.0F);
        levelWorld.addFreshEntity(entity);

        JsonObject res = new JsonObject();
        res.addProperty("entityUuid", entity.getUUID().toString());
        res.addProperty("species", entity.getPokemon().getSpecies().getName());
        res.addProperty("level", entity.getPokemon().getLevel());
        res.addProperty("storyTag", storyTag);
        return CommandResult.success(res);
    }

    private CommandResult startTrainerBattle(JsonObject params) {
        ServerPlayer p = findPlayer(params);
        if (p == null) return CommandResult.failure("Player offline");
        String actorId = params.get("actorId").getAsString();
        StoryNpcEntity npc = npcs.find(actorId);
        String trainerName = npc != null ? npc.displayName() : actorId;

        PlayerPartyStore playerParty = Cobblemon.INSTANCE.getStorage().getParty(p);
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

        List<BattlePokemon> npcTeam = new ArrayList<>();
        JsonArray roster = params.has("roster") && params.get("roster").isJsonArray()
                ? params.getAsJsonArray("roster")
                : new JsonArray();
        for (JsonElement el : roster) {
            JsonObject slot = el.getAsJsonObject();
            String species = slot.get("species").getAsString();
            int lv = slot.has("level") ? Math.clamp(slot.get("level").getAsInt(), 1, 100) : scaledLevel;
            PokemonProperties props = PokemonProperties.Companion.parse(species + " level=" + lv);
            if (slot.has("shiny") && slot.get("shiny").getAsBoolean()) props.setShiny(true);
            if (slot.has("moves") && slot.get("moves").isJsonArray()) {
                List<String> moves = new ArrayList<>();
                for (JsonElement mv : slot.getAsJsonArray("moves")) moves.add(mv.getAsString());
                if (!moves.isEmpty()) props.setMoves(moves);
            }
            Pokemon mon = props.create();
            npcTeam.add(BattlePokemon.Companion.safeCopyOf(mon));
        }
        if (npcTeam.isEmpty()) {
            return CommandResult.failure("Trainer roster is empty");
        }

        PlayerBattleActor playerActor = new PlayerBattleActor(p.getUUID(), playerTeam);
        UUID npcActorUuid = npc != null ? npc.getUUID() : UUID.randomUUID();
        StoryTrainerBattleActor npcActor = new StoryTrainerBattleActor(npcActorUuid, npcTeam, npc, trainerName);

        BattleStartResult result = BattleRegistry.startBattle(
                BattleFormat.Companion.getGEN_9_SINGLES(),
                new BattleSide(playerActor),
                new BattleSide(npcActor),
                false
        );

        AtomicReference<String> battleIdRef = new AtomicReference<>();
        AtomicReference<String> errorRef = new AtomicReference<>();
        result.ifSuccessful(battle -> {
            battleActors.put(battle.getBattleId(), actorId);
            battleIdRef.set(battle.getBattleId().toString());
            return Unit.INSTANCE;
        });
        result.ifErrored(err -> {
            errorRef.set("Cobblemon refused battle start (" + err.getGeneralErrors().size() + " errors)");
            return Unit.INSTANCE;
        });

        if (errorRef.get() != null) {
            return CommandResult.failure(errorRef.get());
        }
        JsonObject res = new JsonObject();
        res.addProperty("battleId", battleIdRef.get());
        res.addProperty("actorId", actorId);
        res.addProperty("scaledLevel", scaledLevel);
        return CommandResult.success(res);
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

    /** Custom AIBattleActor backed by StoryNpcEntity — no dependency on Cobblemon NPCEntity. */
    private static final class StoryTrainerBattleActor extends AIBattleActor implements EntityBackedBattleActor<StoryNpcEntity> {
        private final StoryNpcEntity npc;
        private final String displayName;
        private final Vec3 initialPos;

        StoryTrainerBattleActor(UUID uuid, List<BattlePokemon> pokemonList, StoryNpcEntity npc, String displayName) {
            super(uuid, pokemonList, new StrongBattleAI(3));
            this.npc = npc;
            this.displayName = displayName;
            this.initialPos = npc != null ? npc.position() : Vec3.ZERO;
        }

        @Override public ActorType getType() { return ActorType.NPC; }
        @Override public MutableComponent getName() { return Component.literal(displayName); }
        @Override public MutableComponent nameOwned(String name) { return Component.literal(displayName + "'s " + name); }
        @Override public StoryNpcEntity getEntity() { return npc; }
        @Override public Vec3 getInitialPos() { return initialPos; }
    }
}
