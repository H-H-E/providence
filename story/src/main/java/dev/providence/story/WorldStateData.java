package dev.providence.story;

import com.google.gson.Gson;
import net.minecraft.core.HolderLookup;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.level.saveddata.SavedData;

import java.nio.charset.StandardCharsets;
import java.util.*;

/**
 * Persists Minecraft-side bindings in the overworld:
 * stable worldId, resolved semantic zones (sphere or box), actorId <-> entityUUID anchors,
 * Narrative truth and memory live in the external GSE sidecar SQLite database.
 */
public final class WorldStateData extends SavedData {
    private static final Gson JSON = new Gson();
    private static final String NAME = "providence_gse";

    public static final class ZoneAnchor {
        public String id;
        public String name;
        public String dimension;
        public String shapeKind = "sphere"; // "sphere" | "box"
        public int x, y, z;
        public int radius = 18;
        public int minX, minY, minZ, maxX, maxY, maxZ;
        public List<int[]> patrolWaypoints = new ArrayList<>();
        public boolean manual;

        public boolean contains(int px, int py, int pz) {
            if ("box".equals(shapeKind)) {
                return px >= minX && px <= maxX && py >= minY && py <= maxY && pz >= minZ && pz <= maxZ;
            }
            double dx = px - x;
            double dz = pz - z;
            return (dx * dx + dz * dz) <= (double) radius * radius;
        }
    }

    public static final class NpcBinding {
        public String actorId;
        public String entityUuid;
        public String zoneId;
        public String dimension;
        public int x, y, z;
        public String movementMode = "anchored";
        public String shopId = "";
        public String shopMode = "dialogue_and_shop";
    }

    public static final class Snapshot {
        public int schema = 2;
        public String worldId = UUID.randomUUID().toString();
        public Map<String, ZoneAnchor> zones = new LinkedHashMap<>();
        public Map<String, NpcBinding> npcs = new LinkedHashMap<>();
        public Map<String, Long> balances = new LinkedHashMap<>();
        public Map<String, Integer> shopPurchases = new LinkedHashMap<>();
        public Map<String, Double> shopMultipliers = new LinkedHashMap<>();
        /** Per-player shop price overrides: player UUID -> shop id -> multiplier. */
        public Map<String, Map<String, Double>> playerShopMultipliers = new LinkedHashMap<>();
        /** Persisted pending interactive grants/trades keyed by player UUID (JSON payload). */
        public Map<String, String> pendingActions = new LinkedHashMap<>();
    }

    public final Snapshot state;

    public WorldStateData() {
        this.state = new Snapshot();
    }

    public WorldStateData(CompoundTag tag, HolderLookup.Provider registries) {
        String raw = new String(tag.getByteArray("gse_bindings"), StandardCharsets.UTF_8);
        Snapshot loaded = raw.isBlank() ? null : JSON.fromJson(raw, Snapshot.class);
        if (loaded == null || loaded.schema != 2) {
            this.state = new Snapshot();
        } else {
            if (loaded.zones == null) loaded.zones = new LinkedHashMap<>();
            if (loaded.npcs == null) loaded.npcs = new LinkedHashMap<>();
            if (loaded.balances == null) loaded.balances = new LinkedHashMap<>();
            if (loaded.shopPurchases == null) loaded.shopPurchases = new LinkedHashMap<>();
            if (loaded.shopMultipliers == null) loaded.shopMultipliers = new LinkedHashMap<>();
            if (loaded.playerShopMultipliers == null) loaded.playerShopMultipliers = new LinkedHashMap<>();
            if (loaded.pendingActions == null) loaded.pendingActions = new LinkedHashMap<>();
            if (loaded.worldId == null || loaded.worldId.isBlank()) loaded.worldId = UUID.randomUUID().toString();
            for (ZoneAnchor z : loaded.zones.values()) {
                if (z.shapeKind == null || z.shapeKind.isBlank()) z.shapeKind = "sphere";
                if (z.patrolWaypoints == null) z.patrolWaypoints = new ArrayList<>();
            }
            this.state = loaded;
        }
    }

    public static WorldStateData get(MinecraftServer server) {
        return server.overworld().getDataStorage().computeIfAbsent(
                new SavedData.Factory<>(WorldStateData::new, WorldStateData::new), NAME);
    }

    @Override
    public CompoundTag save(CompoundTag tag, HolderLookup.Provider registries) {
        tag.putByteArray("gse_bindings", JSON.toJson(state).getBytes(StandardCharsets.UTF_8));
        return tag;
    }
}
