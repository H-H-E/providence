package dev.providence.story.compat.kubejs;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.latvian.mods.kubejs.stages.StageEvents;
import dev.latvian.mods.kubejs.stages.Stages;
import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.CompatUtil;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.tick.ServerTickEvent;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Optional KubeJS stage bridge. Never loaded unless ModList reports "kubejs".
 * Sets/removes player stages through the public KubeJS Stages API and polls for
 * script-driven stage changes to emit kjs:stage_added / kjs:stage_removed events.
 */
public final class KubeJsBridge implements CapabilityHandler, AutoCloseable {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor(
                    "kjs:set_stage",
                    "Add or remove a KubeJS player stage.",
                    Map.of("playerId", "string", "stage", "string", "enabled", "boolean?"),
                    List.of("kubejs", "player"),
                    "- kjs:set_stage({playerId, stage}) — emit NOW if the story grants or removes a progression stage",
                    List.of()
            )
    );

    private static final List<String> EVENT_TYPES = List.of(
            "kjs:stage_added",
            "kjs:stage_removed"
    );

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;
    private final Map<UUID, Set<String>> stageSnapshots = new ConcurrentHashMap<>();

    public static CapabilityHandler create(MinecraftServer server, GseClient client, ZoneManager zones) {
        return new KubeJsBridge(server, client, zones);
    }

    private KubeJsBridge(MinecraftServer server, GseClient client, ZoneManager zones) {
        this.server = server;
        this.client = client;
        this.zones = zones;
        NeoForge.EVENT_BUS.register(this);
        Providence.LOG.info("KubeJS bridge initialized ({} capabilities).", DESCRIPTORS.size());
    }

    @Override
    public List<Descriptor> descriptors() {
        return DESCRIPTORS;
    }

    @Override
    public List<String> eventTypes() {
        return EVENT_TYPES;
    }

    @Override
    public boolean supports(String capabilityId) {
        return capabilityId.startsWith("kjs:");
    }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return switch (capabilityId) {
                case "kjs:set_stage" -> setStage(params);
                default -> CommandResult.failure("Unknown kjs capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }

    private CommandResult setStage(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");
        if (!params.has("stage") || !params.get("stage").isJsonPrimitive()) {
            return CommandResult.failure("stage is required");
        }
        String stage = params.get("stage").getAsString().trim();
        if (stage.isEmpty()) return CommandResult.failure("stage is required");
        boolean enabled = !params.has("enabled") || params.get("enabled").getAsBoolean();

        Stages stages = StageEvents.get(player);
        if (stages == null) return CommandResult.failure("KubeJS stages unavailable");
        boolean changed = enabled ? stages.add(stage) : stages.remove(stage);
        Set<String> current = snapshot(stages);
        stageSnapshots.put(player.getUUID(), current);

        if (changed) {
            emitStageEvent(player, enabled ? "kjs:stage_added" : "kjs:stage_removed", stage, current);
        }

        JsonArray all = new JsonArray();
        for (String s : new TreeSet<>(current)) all.add(s);
        JsonObject out = new JsonObject();
        out.addProperty("stage", stage);
        out.addProperty("enabled", enabled);
        out.addProperty("changed", changed);
        out.add("stages", all);
        return CommandResult.success(out);
    }

    @SubscribeEvent
    public void onServerTick(ServerTickEvent.Post event) {
        MinecraftServer currentServer = event.getServer();
        if (currentServer.getTickCount() % 20 != 0) return;
        Set<UUID> online = new HashSet<>();
        for (ServerPlayer player : currentServer.getPlayerList().getPlayers()) {
            online.add(player.getUUID());
            Set<String> current;
            try {
                Stages stages = StageEvents.get(player);
                if (stages == null) continue;
                current = snapshot(stages);
            } catch (RuntimeException ex) {
                continue;
            }
            Set<String> previous = stageSnapshots.put(player.getUUID(), current);
            if (previous == null) continue;
            for (String stage : current) {
                if (!previous.contains(stage)) emitStageEvent(player, "kjs:stage_added", stage, current);
            }
            for (String stage : previous) {
                if (!current.contains(stage)) emitStageEvent(player, "kjs:stage_removed", stage, current);
            }
        }
        stageSnapshots.keySet().retainAll(online);
    }

    private static Set<String> snapshot(Stages stages) {
        Set<String> out = new HashSet<>();
        for (String stage : stages.getAll()) {
            if (stage != null) out.add(stage);
        }
        return out;
    }

    private void emitStageEvent(ServerPlayer player, String eventType, String stage, Set<String> current) {
        JsonObject payload = new JsonObject();
        payload.addProperty("stage", stage);
        JsonArray all = new JsonArray();
        for (String s : new TreeSet<>(current)) all.add(s);
        payload.add("stages", all);
        CompatUtil.event(client, zones, eventType, player, payload);
    }

    @Override
    public void close() {
        NeoForge.EVENT_BUS.unregister(this);
    }
}
