package dev.providence.story.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import dev.providence.story.WorldStateData;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.levelgen.Heightmap;

import java.util.*;

/**
 * Deterministic semantic zone resolver (sphere & box shapes) and player zone-transition tracker.
 * Resolves staging hints to safe surface positions and persists them in WorldStateData with zero LLM calls.
 */
public final class ZoneManager {
    private final MinecraftServer server;
    private final WorldStateData data;
    private final Map<UUID, String> lastPlayerZone = new HashMap<>();

    public ZoneManager(MinecraftServer server, WorldStateData data) {
        this.server = server;
        this.data = data;
    }

    public WorldStateData.ZoneAnchor defineManualZone(String id, String name, ServerLevel level, BlockPos center, int radius) {
        WorldStateData.ZoneAnchor z = new WorldStateData.ZoneAnchor();
        z.id = id;
        z.name = name == null || name.isBlank() ? id : name;
        z.dimension = level.dimension().location().toString();
        z.shapeKind = "sphere";
        z.x = center.getX();
        z.y = center.getY();
        z.z = center.getZ();
        z.radius = Math.clamp(radius, 4, 512);
        z.manual = true;
        data.state.zones.put(id, z);
        data.setDirty();
        return z;
    }

    public WorldStateData.ZoneAnchor defineBoxZone(String id, String name, ServerLevel level, int x1, int y1, int z1, int x2, int y2, int z2) {
        WorldStateData.ZoneAnchor z = new WorldStateData.ZoneAnchor();
        z.id = id;
        z.name = name == null || name.isBlank() ? id : name;
        z.dimension = level.dimension().location().toString();
        z.shapeKind = "box";
        z.minX = Math.min(x1, x2);
        z.minY = Math.min(y1, y2);
        z.minZ = Math.min(z1, z2);
        z.maxX = Math.max(x1, x2);
        z.maxY = Math.max(y1, y2);
        z.maxZ = Math.max(z1, z2);
        z.x = (z.minX + z.maxX) / 2;
        z.y = (z.minY + z.maxY) / 2;
        z.z = (z.minZ + z.maxZ) / 2;
        z.radius = Math.max(4, Math.max(z.maxX - z.minX, z.maxZ - z.minZ) / 2);
        z.manual = true;
        data.state.zones.put(id, z);
        data.setDirty();
        return z;
    }

    public int applyZoneDefinitions(JsonArray zonesJson) {
        int count = 0;
        for (JsonElement el : zonesJson) {
            if (!el.isJsonObject()) continue;
            JsonObject zo = el.getAsJsonObject();
            String id = zo.get("id").getAsString();
            String name = zo.has("name") ? zo.get("name").getAsString() : id;
            String dim = zo.has("dimension") ? zo.get("dimension").getAsString() : "minecraft:overworld";
            JsonObject hint = zo.has("stagingHint") && zo.get("stagingHint").isJsonObject()
                    ? zo.getAsJsonObject("stagingHint") : null;
            if (zo.has("shape") && zo.get("shape").isJsonObject()) {
                JsonObject s = zo.getAsJsonObject("shape");
                String kind = s.has("kind") ? s.get("kind").getAsString() : "sphere";
                WorldStateData.ZoneAnchor anchor = data.state.zones.computeIfAbsent(id, k -> new WorldStateData.ZoneAnchor());
                anchor.id = id;
                anchor.name = name;
                anchor.dimension = dim;
                anchor.shapeKind = kind;
                if ("box".equals(kind)) {
                    anchor.minX = s.get("minX").getAsInt();
                    anchor.minY = s.get("minY").getAsInt();
                    anchor.minZ = s.get("minZ").getAsInt();
                    anchor.maxX = s.get("maxX").getAsInt();
                    anchor.maxY = s.get("maxY").getAsInt();
                    anchor.maxZ = s.get("maxZ").getAsInt();
                    anchor.x = (anchor.minX + anchor.maxX) / 2;
                    anchor.y = (anchor.minY + anchor.maxY) / 2;
                    anchor.z = (anchor.minZ + anchor.maxZ) / 2;
                    anchor.radius = Math.max(4, Math.max(anchor.maxX - anchor.minX, anchor.maxZ - anchor.minZ) / 2);
                } else {
                    anchor.x = s.get("x").getAsInt();
                    anchor.y = s.get("y").getAsInt();
                    anchor.z = s.get("z").getAsInt();
                    anchor.radius = Math.clamp(s.get("radius").getAsInt(), 1, 512);
                }
                anchor.manual = true;
                data.setDirty();
            } else {
                WorldStateData.ZoneAnchor anchor = resolveOrCreate(id, name, hint);
                anchor.name = name;
                anchor.dimension = dim;
                data.setDirty();
            }
            count++;
        }
        return count;
    }

    public boolean removeZone(String id) {
        boolean removed = data.state.zones.remove(id) != null;
        if (removed) data.setDirty();
        return removed;
    }

    public Collection<WorldStateData.ZoneAnchor> listZones() {
        return Collections.unmodifiableCollection(data.state.zones.values());
    }

    public WorldStateData.ZoneAnchor getZone(String id) {
        return data.state.zones.get(id);
    }

    public JsonArray snapshotJson() {
        JsonArray arr = new JsonArray();
        for (WorldStateData.ZoneAnchor z : data.state.zones.values()) {
            JsonObject o = new JsonObject();
            o.addProperty("id", z.id);
            o.addProperty("name", z.name);
            o.addProperty("dimension", z.dimension);
            o.addProperty("resolved", true);
            o.addProperty("x", z.x);
            o.addProperty("y", z.y);
            o.addProperty("z", z.z);
            JsonObject shape = new JsonObject();
            if ("box".equals(z.shapeKind)) {
                shape.addProperty("kind", "box");
                shape.addProperty("minX", z.minX);
                shape.addProperty("minY", z.minY);
                shape.addProperty("minZ", z.minZ);
                shape.addProperty("maxX", z.maxX);
                shape.addProperty("maxY", z.maxY);
                shape.addProperty("maxZ", z.maxZ);
            } else {
                shape.addProperty("kind", "sphere");
                shape.addProperty("x", z.x);
                shape.addProperty("y", z.y);
                shape.addProperty("z", z.z);
                shape.addProperty("radius", z.radius);
            }
            o.add("shape", shape);
            arr.add(o);
        }
        return arr;
    }

    public WorldStateData.ZoneAnchor resolveOrCreate(String zoneId, String zoneName, JsonObject stagingHint) {
        WorldStateData.ZoneAnchor existing = data.state.zones.get(zoneId);
        if (existing != null) return existing;

        ServerLevel level = server.overworld();
        int radius = stagingHint != null && stagingHint.has("radius") ? Math.clamp(stagingHint.get("radius").getAsInt(), 4, 128) : 18;
        BlockPos origin = level.getSharedSpawnPos();
        if (!server.getPlayerList().getPlayers().isEmpty()) {
            ServerPlayer p = server.getPlayerList().getPlayers().getFirst();
            level = p.serverLevel();
            origin = p.blockPosition();
        }
        int h = Math.abs(zoneId.hashCode());
        int offsetDist = 8 + (h % 12);
        double angle = (h % 360) * Math.PI / 180.0;
        int tx = origin.getX() + (int) Math.round(Math.cos(angle) * offsetDist);
        int tz = origin.getZ() + (int) Math.round(Math.sin(angle) * offsetDist);
        int ty = safeY(level, tx, tz, origin.getY());

        WorldStateData.ZoneAnchor created = new WorldStateData.ZoneAnchor();
        created.id = zoneId;
        created.name = zoneName == null || zoneName.isBlank() ? zoneId : zoneName;
        created.dimension = level.dimension().location().toString();
        created.shapeKind = "sphere";
        created.x = tx;
        created.y = ty;
        created.z = tz;
        created.radius = radius;
        created.manual = false;
        data.state.zones.put(zoneId, created);
        data.setDirty();
        return created;
    }

    @SuppressWarnings("deprecation")
    private static int safeY(ServerLevel level, int x, int z, int fallbackY) {
        if (!level.hasChunkAt(new BlockPos(x, fallbackY, z))) return fallbackY;
        int top = level.getHeight(Heightmap.Types.MOTION_BLOCKING_NO_LEAVES, x, z);
        return top > level.getMinBuildHeight() ? top : fallbackY;
    }

    public String zoneAt(ServerLevel level, BlockPos pos) {
        String dim = level.dimension().location().toString();
        WorldStateData.ZoneAnchor best = null;
        double bestDistSq = Double.MAX_VALUE;
        for (WorldStateData.ZoneAnchor z : data.state.zones.values()) {
            if (!dim.equals(z.dimension)) continue;
            if (!z.contains(pos.getX(), pos.getY(), pos.getZ())) continue;
            double dx = pos.getX() - z.x;
            double dz = pos.getZ() - z.z;
            double distSq = dx * dx + dz * dz;
            if (distSq < bestDistSq) {
                bestDistSq = distSq;
                best = z;
            }
        }
        return best == null ? null : best.id;
    }

    public String zoneAt(ServerPlayer player) {
        return zoneAt(player.serverLevel(), player.blockPosition());
    }

    public Map<ServerPlayer, String> pollZoneTransitions() {
        Map<ServerPlayer, String> entered = new LinkedHashMap<>();
        for (ServerPlayer player : server.getPlayerList().getPlayers()) {
            String current = zoneAt(player);
            String previous = lastPlayerZone.get(player.getUUID());
            if (!Objects.equals(current, previous)) {
                lastPlayerZone.put(player.getUUID(), current);
                if (current != null) entered.put(player, current);
            }
        }
        return entered;
    }

    public void forgetPlayer(UUID id) {
        lastPlayerZone.remove(id);
    }

    public ServerLevel levelFor(WorldStateData.ZoneAnchor zone) {
        for (ServerLevel lvl : server.getAllLevels()) {
            if (lvl.dimension().location().toString().equals(zone.dimension)) return lvl;
        }
        return server.overworld();
    }
}
