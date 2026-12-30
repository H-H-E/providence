package dev.providence.story.compat;

import com.google.gson.JsonObject;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;

import java.util.List;
import java.util.Locale;
import java.util.UUID;

/** Small shared helpers for optional mod bridges (no optional-mod types may be referenced here). */
public final class CompatUtil {
    private CompatUtil() {}

    public static ServerPlayer player(MinecraftServer server, JsonObject params) {
        if (!params.has("playerId") || !params.get("playerId").isJsonPrimitive()) return null;
        try {
            return server.getPlayerList().getPlayer(UUID.fromString(params.get("playerId").getAsString()));
        } catch (IllegalArgumentException ex) {
            return null;
        }
    }

    public static ServerLevel level(MinecraftServer server, String dimension) {
        if (dimension != null && !dimension.isBlank()) {
            for (ServerLevel level : server.getAllLevels()) {
                if (level.dimension().location().toString().equals(dimension)) return level;
            }
            return null;
        }
        return server.overworld();
    }

    public static ServerLevel level(MinecraftServer server, JsonObject params) {
        return level(server, params.has("dimension") && params.get("dimension").isJsonPrimitive()
                ? params.get("dimension").getAsString() : null);
    }

    public static BlockPos pos(JsonObject params) {
        if (!params.has("x") || !params.has("y") || !params.has("z")) return null;
        try {
            return new BlockPos(
                    params.get("x").getAsInt(),
                    params.get("y").getAsInt(),
                    params.get("z").getAsInt()
            );
        } catch (RuntimeException ex) {
            return null;
        }
    }

    public static Direction direction(String side) {
        if (side == null || side.isBlank()) return null;
        return switch (side.toLowerCase(Locale.ROOT)) {
            case "down" -> Direction.DOWN;
            case "up" -> Direction.UP;
            case "north" -> Direction.NORTH;
            case "south" -> Direction.SOUTH;
            case "west" -> Direction.WEST;
            case "east" -> Direction.EAST;
            default -> null;
        };
    }

    public static Direction direction(JsonObject params) {
        if (params.has("side") && params.get("side").isJsonPrimitive()) {
            return direction(params.get("side").getAsString());
        }
        return null;
    }

    public static void event(
            GseClient client,
            ZoneManager zones,
            String eventType,
            ServerPlayer player,
            JsonObject payload
    ) {
        client.sendEvent(
                eventType,
                player.getUUID().toString(),
                player.getGameProfile().getName(),
                zones.zoneAt(player),
                null,
                List.of(),
                payload
        );
    }
}
