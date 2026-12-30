package dev.providence.story.npc;

import com.google.gson.JsonObject;
import dev.providence.story.Providence;
import dev.providence.story.WorldStateData;
import dev.providence.story.bridge.ZoneManager;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.entity.Entity;

import java.util.*;

/** Guarantees at most one live StoryNpcEntity per actorId, bound deterministically to its zone. */
public final class NpcManager {
    private final MinecraftServer server;
    private final WorldStateData data;
    private final ZoneManager zones;
    private final Map<String, UUID> liveIds = new HashMap<>();

    public NpcManager(MinecraftServer server, WorldStateData data, ZoneManager zones) {
        this.server = server;
        this.data = data;
        this.zones = zones;
        for (var entry : data.state.npcs.entrySet()) {
            try {
                liveIds.put(entry.getKey(), UUID.fromString(entry.getValue().entityUuid));
            } catch (IllegalArgumentException ignored) {}
        }
    }

    public StoryNpcEntity find(String actorId) {
        UUID id = liveIds.get(actorId);
        if (id != null) {
            for (ServerLevel level : server.getAllLevels()) {
                Entity e = level.getEntity(id);
                if (e instanceof StoryNpcEntity npc && npc.isAlive()) return npc;
            }
        }
        // Fallback scan if chunk reloaded under a restored UUID
        for (ServerLevel level : server.getAllLevels()) {
            for (Entity e : level.getAllEntities()) {
                if (e instanceof StoryNpcEntity npc && actorId.equals(npc.actorId()) && npc.isAlive()) {
                    liveIds.put(actorId, npc.getUUID());
                    return npc;
                }
            }
        }
        return null;
    }

    public StoryNpcEntity spawnOrUpdate(JsonObject params) {
        String actorId = params.get("actorId").getAsString();
        String name = params.has("name") ? params.get("name").getAsString() : actorId;
        String role = params.has("role") ? params.get("role").getAsString() : "NPC";
        String zoneId = params.has("zoneId") ? params.get("zoneId").getAsString() : "spawn";
        String zoneName = params.has("zoneName") ? params.get("zoneName").getAsString() : zoneId;
        JsonObject hint = params.has("stagingHint") && params.get("stagingHint").isJsonObject()
                ? params.getAsJsonObject("stagingHint")
                : null;
        String movementMode = params.has("movementMode") ? params.get("movementMode").getAsString() : "anchored";
        String skinPreset = params.has("skinPreset") ? params.get("skinPreset").getAsString() : "warden";
        String badgeColor = params.has("badgeColor") ? params.get("badgeColor").getAsString() : "#60a5fa";
        double overhearRadius = params.has("overhearRadius") ? params.get("overhearRadius").getAsDouble() : 10.0;
        boolean isProtected = !params.has("protected") || params.get("protected").getAsBoolean();
        String shopId = params.has("shopId") ? params.get("shopId").getAsString() : "";
        String shopMode = params.has("shopMode") ? params.get("shopMode").getAsString() : "dialogue_and_shop";

        WorldStateData.ZoneAnchor zone = zones.resolveOrCreate(zoneId, zoneName, hint);
        ServerLevel level = zones.levelFor(zone);
        BlockPos home = new BlockPos(zone.x, zone.y, zone.z);

        StoryNpcEntity npc = find(actorId);
        if (npc == null) {
            npc = Providence.STORY_NPC.get().create(level);
            if (npc == null) throw new IllegalStateException("Failed to create StoryNpcEntity");
            // Small deterministic jitter inside zone so NPCs sharing a hub don't stack
            int jitter = Math.abs(actorId.hashCode()) % 5;
            npc.moveTo(home.getX() + 0.5 + (jitter - 2), home.getY(), home.getZ() + 0.5, 0.0F, 0.0F);
            npc.configure(actorId, name, role, zoneId, home, zone.radius, movementMode, skinPreset, badgeColor, overhearRadius, isProtected);
            npc.setShop(shopId, shopMode);
            level.addFreshEntity(npc);
        } else {
            npc.configure(actorId, name, role, zoneId, home, zone.radius, movementMode, skinPreset, badgeColor, overhearRadius, isProtected);
            npc.setShop(shopId, shopMode);
        }

        if (params.has("patrolWaypoints") && params.get("patrolWaypoints").isJsonArray()) {
            var pts = dev.providence.story.bridge.MapSettingsManager.parseWaypoints(params.getAsJsonArray("patrolWaypoints"));
            zone.patrolWaypoints = pts;
            npc.setPatrolWaypoints(pts);
        } else if (!zone.patrolWaypoints.isEmpty()) {
            npc.setPatrolWaypoints(zone.patrolWaypoints);
        }

        liveIds.put(actorId, npc.getUUID());
        WorldStateData.NpcBinding binding = new WorldStateData.NpcBinding();
        binding.actorId = actorId;
        binding.entityUuid = npc.getUUID().toString();
        binding.zoneId = zoneId;
        binding.dimension = zone.dimension;
        binding.x = home.getX();
        binding.y = home.getY();
        binding.z = home.getZ();
        binding.movementMode = movementMode;
        binding.shopId = shopId;
        binding.shopMode = shopMode;
        data.state.npcs.put(actorId, binding);
        data.setDirty();
        return npc;
    }

    public boolean assignZone(String actorId, String zoneId, String movementMode) {
        StoryNpcEntity npc = find(actorId);
        WorldStateData.ZoneAnchor zone = zones.getZone(zoneId);
        if (npc == null || zone == null) return false;
        BlockPos home = new BlockPos(zone.x, zone.y, zone.z);
        npc.assignZone(zoneId, home, zone.radius, movementMode);
        WorldStateData.NpcBinding b = data.state.npcs.get(actorId);
        if (b != null) {
            b.zoneId = zoneId;
            b.x = home.getX();
            b.y = home.getY();
            b.z = home.getZ();
            if (movementMode != null) b.movementMode = movementMode;
            data.setDirty();
        }
        return true;
    }

    public boolean despawn(String actorId) {
        StoryNpcEntity npc = find(actorId);
        if (npc == null) return false;
        npc.discard();
        liveIds.remove(actorId);
        data.state.npcs.remove(actorId);
        data.setDirty();
        return true;
    }

    public Collection<StoryNpcEntity> allLive() {
        List<StoryNpcEntity> out = new ArrayList<>();
        for (String actorId : liveIds.keySet()) {
            StoryNpcEntity npc = find(actorId);
            if (npc != null) out.add(npc);
        }
        return out;
    }
}
