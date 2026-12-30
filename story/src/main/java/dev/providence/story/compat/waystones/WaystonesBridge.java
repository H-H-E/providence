package dev.providence.story.compat.waystones;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.CompatUtil;
import net.blay09.mods.waystones.api.Waystone;
import net.blay09.mods.waystones.api.WaystoneTeleportContext;
import net.blay09.mods.waystones.api.WaystonesAPI;
import net.blay09.mods.waystones.api.event.WaystoneActivatedEvent;
import net.blay09.mods.waystones.api.event.WaystoneTeleportEvent;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.neoforge.common.NeoForge;

import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Optional Waystones bridge. Never loaded unless ModList reports "waystones".
 * Reads activated waystones through the public Waystones API and taps activation/warp events.
 */
public final class WaystonesBridge implements CapabilityHandler, AutoCloseable {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor(
                    "waystones:discover",
                    "List a player's activated Waystones with names, dimensions, coordinates, and type.",
                    Map.of("playerId", "string"),
                    List.of("waystones", "query")
            ),
            new Descriptor(
                    "waystones:warp_status",
                    "Read a player's Waystones readiness: activated count, nearest waystone, and standing waystone.",
                    Map.of("playerId", "string"),
                    List.of("waystones", "query")
            )
    );

    private static final List<String> EVENT_TYPES = List.of(
            "waystones:activated",
            "waystones:warped"
    );

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;

    public static CapabilityHandler create(MinecraftServer server, GseClient client, ZoneManager zones) {
        return new WaystonesBridge(server, client, zones);
    }

    private WaystonesBridge(MinecraftServer server, GseClient client, ZoneManager zones) {
        this.server = server;
        this.client = client;
        this.zones = zones;
        NeoForge.EVENT_BUS.register(this);
        Providence.LOG.info("Waystones bridge initialized ({} capabilities).", DESCRIPTORS.size());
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
        return capabilityId.startsWith("waystones:");
    }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return switch (capabilityId) {
                case "waystones:discover" -> discover(params);
                case "waystones:warp_status" -> warpStatus(params);
                default -> CommandResult.failure("Unknown waystones capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }

    private CommandResult discover(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");
        JsonArray waystones = new JsonArray();
        Collection<Waystone> activated = WaystonesAPI.getActivatedWaystones(player);
        if (activated != null) {
            for (Waystone waystone : activated) {
                if (waystone != null) waystones.add(describe(waystone));
            }
        }
        JsonObject out = new JsonObject();
        out.add("waystones", waystones);
        out.addProperty("count", waystones.size());
        return CommandResult.success(out);
    }

    private CommandResult warpStatus(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");

        JsonObject out = new JsonObject();
        Collection<Waystone> activated = WaystonesAPI.getActivatedWaystones(player);
        int activatedCount = activated == null ? 0 : activated.size();
        out.addProperty("activatedCount", activatedCount);
        out.addProperty("hasActivatedWaystones", activatedCount > 0);

        WaystonesAPI.getWaystoneAt(player.serverLevel(), player.blockPosition())
                .ifPresent(waystone -> out.add("standingOn", describe(waystone)));

        Optional<Waystone> nearest = WaystonesAPI.getNearestWaystone(player);
        if (nearest.isPresent()) {
            Waystone waystone = nearest.get();
            JsonObject info = describe(waystone);
            if (waystone.getDimension().equals(player.level().dimension())) {
                BlockPos pos = waystone.getPos();
                double distance = Math.sqrt(player.distanceToSqr(pos.getX() + 0.5, pos.getY() + 0.5, pos.getZ() + 0.5));
                info.addProperty("distance", Math.round(distance * 10.0) / 10.0);
            }
            out.add("nearest", info);
        }
        return CommandResult.success(out);
    }

    private static JsonObject describe(Waystone waystone) {
        JsonObject out = new JsonObject();
        out.addProperty("id", waystone.getWaystoneUid().toString());
        out.addProperty("name", waystone.getName().getString());
        out.addProperty("dimension", waystone.getDimension().location().toString());
        BlockPos pos = waystone.getPos();
        out.addProperty("x", pos.getX());
        out.addProperty("y", pos.getY());
        out.addProperty("z", pos.getZ());
        out.addProperty("waystoneType", waystone.getWaystoneType().toString());
        out.addProperty("origin", waystone.getOrigin().getSerializedName());
        out.addProperty("visibility", waystone.getVisibility().name());
        out.addProperty("transient", waystone.isTransient());
        return out;
    }

    @SubscribeEvent
    public void onWaystoneActivated(WaystoneActivatedEvent event) {
        if (!(event.getPlayer() instanceof ServerPlayer player)) return;
        Waystone waystone = event.getWaystone();
        if (waystone == null) return;
        CompatUtil.event(client, zones, "waystones:activated", player, describe(waystone));
    }

    @SubscribeEvent
    public void onWaystoneTeleported(WaystoneTeleportEvent.Complete event) {
        if (event.getTeleportError().isPresent()) return;
        WaystoneTeleportContext context = event.getContext();
        Waystone target = context != null ? context.getTargetWaystone() : null;
        for (Entity entity : event.getTeleportedEntities()) {
            if (!(entity instanceof ServerPlayer player)) continue;
            JsonObject payload = new JsonObject();
            if (target != null) {
                payload.addProperty("waystoneId", target.getWaystoneUid().toString());
                payload.addProperty("waystoneName", target.getName().getString());
                payload.addProperty("waystoneType", target.getWaystoneType().toString());
            }
            if (context != null) {
                context.getFromWaystone().ifPresent(from -> {
                    payload.addProperty("fromWaystoneId", from.getWaystoneUid().toString());
                    payload.addProperty("fromWaystoneName", from.getName().getString());
                });
            }
            payload.addProperty("toDimension", player.level().dimension().location().toString());
            BlockPos pos = player.blockPosition();
            payload.addProperty("x", pos.getX());
            payload.addProperty("y", pos.getY());
            payload.addProperty("z", pos.getZ());
            CompatUtil.event(client, zones, "waystones:warped", player, payload);
        }
    }

    @Override
    public void close() {
        NeoForge.EVENT_BUS.unregister(this);
    }
}
