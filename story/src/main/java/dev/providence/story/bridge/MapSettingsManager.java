package dev.providence.story.bridge;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.providence.story.Providence;
import dev.providence.story.WorldStateData;
import dev.providence.story.npc.NpcManager;
import dev.providence.story.npc.StoryNpcEntity;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.level.storage.LevelResource;
import net.neoforged.fml.loading.FMLPaths;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.function.Consumer;

/**
 * Loads, applies, and exports map settings (zone geometry, NPC spawn/patrol rules,
 * and optional Cobblemon spawn rules) from serverconfig/providence-map.json or GSE live commands.
 */
public final class MapSettingsManager implements CapabilityHandler {
    private static final Gson PRETTY = new GsonBuilder().setPrettyPrinting().create();
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor("core:map_apply_settings",
                    "Apply compiled zone geometry, NPC spawn rules, and optional Cobblemon spawn rules.",
                    Map.of("zones", "array", "npcSpawning", "object", "cobblemonSpawning", "object?"),
                    List.of("core", "map"))
    );

    private final MinecraftServer server;
    private final ZoneManager zones;
    private final NpcManager npcs;
    private final List<Consumer<JsonObject>> cobbleRulesListeners = new ArrayList<>();
    private JsonObject lastAppliedMap = new JsonObject();
    private JsonObject lastCobbleRules;
    private int appliedNpcRulesCount;

    public MapSettingsManager(MinecraftServer server, ZoneManager zones, NpcManager npcs) {
        this.server = server;
        this.zones = zones;
        this.npcs = npcs;
    }

    public void addCobbleRulesListener(Consumer<JsonObject> listener) {
        cobbleRulesListeners.add(listener);
        if (lastCobbleRules != null) listener.accept(lastCobbleRules);
    }

    public JsonObject lastAppliedMap() { return lastAppliedMap; }
    public int appliedNpcRulesCount() { return appliedNpcRulesCount; }

    public Path defaultWorldConfigPath() {
        return server.getWorldPath(LevelResource.ROOT).resolve("serverconfig").resolve("providence-map.json");
    }

    public boolean loadFromDisk() {
        Path worldFile = defaultWorldConfigPath();
        Path globalFile = FMLPaths.CONFIGDIR.get().resolve("providence-map.json");
        Path target = Files.isRegularFile(worldFile) ? worldFile : (Files.isRegularFile(globalFile) ? globalFile : null);
        if (target == null) return false;
        try {
            JsonObject obj = JsonParser.parseString(Files.readString(target)).getAsJsonObject();
            apply(obj);
            Providence.LOG.info("Loaded map settings from {}", target);
            return true;
        } catch (IOException | RuntimeException ex) {
            Providence.LOG.warn("Failed to read map settings from {}: {}", target, ex.getMessage());
            return false;
        }
    }

    public JsonObject apply(JsonObject config) {
        this.lastAppliedMap = config.deepCopy();
        int zoneCount = 0;
        if (config.has("zones") && config.get("zones").isJsonArray()) {
            zoneCount = zones.applyZoneDefinitions(config.getAsJsonArray("zones"));
        }

        appliedNpcRulesCount = 0;
        if (config.has("npcSpawning") && config.get("npcSpawning").isJsonObject()) {
            JsonObject npcCfg = config.getAsJsonObject("npcSpawning");
            if (npcCfg.has("zoneRules") && npcCfg.get("zoneRules").isJsonArray()) {
                for (JsonElement el : npcCfg.getAsJsonArray("zoneRules")) {
                    if (!el.isJsonObject()) continue;
                    JsonObject rule = el.getAsJsonObject();
                    appliedNpcRulesCount++;
                    String zoneId = rule.has("zoneId") ? rule.get("zoneId").getAsString() : null;
                    if (zoneId == null) continue;
                    WorldStateData.ZoneAnchor anchor = zones.getZone(zoneId);
                    if (anchor != null && rule.has("patrolWaypoints") && rule.get("patrolWaypoints").isJsonArray()) {
                        List<int[]> pts = parseWaypoints(rule.getAsJsonArray("patrolWaypoints"));
                        anchor.patrolWaypoints = pts;
                        for (StoryNpcEntity npc : npcs.allLive()) {
                            if (zoneId.equals(npc.zoneId())) npc.setPatrolWaypoints(pts);
                        }
                    }
                }
            }
        }

        if (config.has("cobblemonSpawning") && config.get("cobblemonSpawning").isJsonObject()) {
            lastCobbleRules = config.getAsJsonObject("cobblemonSpawning").deepCopy();
            for (Consumer<JsonObject> listener : cobbleRulesListeners) {
                listener.accept(lastCobbleRules);
            }
        }

        JsonObject res = new JsonObject();
        res.addProperty("zonesApplied", zoneCount);
        res.addProperty("npcRulesApplied", appliedNpcRulesCount);
        res.addProperty("cobbleRulesForwarded", lastCobbleRules != null);
        return res;
    }

    public static List<int[]> parseWaypoints(JsonArray arr) {
        List<int[]> pts = new ArrayList<>();
        for (JsonElement el : arr) {
            if (!el.isJsonObject()) continue;
            JsonObject o = el.getAsJsonObject();
            if (o.has("x") && o.has("y") && o.has("z")) {
                pts.add(new int[]{o.get("x").getAsInt(), o.get("y").getAsInt(), o.get("z").getAsInt()});
            }
        }
        return pts;
    }

    public Path exportToFile(Path outputPath) throws IOException {
        JsonObject root = new JsonObject();
        root.addProperty("schema", 1);
        root.addProperty("storyId", "exported");
        root.add("zones", zones.snapshotJson());
        if (lastAppliedMap.has("npcSpawning")) root.add("npcSpawning", lastAppliedMap.get("npcSpawning"));
        if (lastCobbleRules != null) root.add("cobblemonSpawning", lastCobbleRules);
        Files.createDirectories(outputPath.getParent());
        Files.writeString(outputPath, PRETTY.toJson(root));
        return outputPath;
    }

    public String statusSummary() {
        return "zones=" + zones.listZones().size()
                + " npcRules=" + appliedNpcRulesCount
                + " cobbleRules=" + (lastCobbleRules != null);
    }

    @Override public List<Descriptor> descriptors() { return DESCRIPTORS; }
    @Override public List<String> eventTypes() { return List.of(); }
    @Override public boolean supports(String capabilityId) { return "core:map_apply_settings".equals(capabilityId); }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return CommandResult.success(apply(params));
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }
}
