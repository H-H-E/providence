package dev.providence.story.client.compat.xaero;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.logging.LogUtils;
import net.neoforged.fml.ModList;
import org.slf4j.Logger;

import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Hashtable;
import java.util.List;
import java.util.Map;

/**
 * Strictly Dist.CLIENT reflection-only bridge for Xaero's Minimap and Xaero's World Map.
 *
 * Waypoints are written into the current world's shared {@code WaypointSet}, which both the
 * minimap and the full-screen world map read (the world map converts the minimap's waypoint
 * set via {@code SupportXaeroMinimap}). Our entries are identified by the {@code "✦ "} name
 * prefix and reconciled on every sync, so user-waypoints are never read or modified.
 *
 * Xaero's World Map alone ships no {@code xaero.common} waypoint classes, so the bridge is
 * inert unless the minimap mod is installed.
 */
public final class XaeroWaypointBridge {
    private static final Logger LOG = LogUtils.getLogger();
    private static final String PREFIX = "✦ ";
    private static final String LEGACY_KEY = "providence:objectives";

    private static volatile boolean warnedReflectionFailure = false;

    private XaeroWaypointBridge() {}

    public static boolean isAvailable() {
        ModList mods = ModList.get();
        return mods.isLoaded("xaerominimap") || mods.isLoaded("xaerominimapfair");
    }

    private static boolean worldMapLoaded() {
        return ModList.get().isLoaded("xaeroworldmap");
    }

    public static void sync(String currentDimension, JsonArray objectives, JsonObject customWaypoint) {
        if (!isAvailable()) return;
        try {
            List<Object> wanted = new ArrayList<>();
            if (customWaypoint != null && hasCoords(customWaypoint) && dimMatches(customWaypoint, currentDimension)) {
                String label = optStr(customWaypoint, "label", "Waypoint");
                Object wp = createWaypoint(
                        intField(customWaypoint, "x"), intField(customWaypoint, "y"), intField(customWaypoint, "z"),
                        PREFIX + label, "*", false);
                if (wp != null) wanted.add(wp);
            }
            if (objectives != null) {
                for (JsonElement el : objectives) {
                    if (!el.isJsonObject()) continue;
                    JsonObject obj = el.getAsJsonObject();
                    if (!hasCoords(obj) || !dimMatches(obj, currentDimension)) continue;
                    boolean primary = obj.has("primary") && obj.get("primary").getAsBoolean();
                    String title = optStr(obj, "title", "Objective");
                    Object wp = createWaypoint(
                            intField(obj, "x"), intField(obj, "y"), intField(obj, "z"),
                            PREFIX + title, primary ? "!" : "*", primary);
                    if (wp != null) wanted.add(wp);
                }
            }

            Object set = currentWaypointSet();
            if (set != null) {
                reconcile(set, wanted);
                refreshWorldMap();
                return;
            }
            // Older Xaero versions: keep the minimap-only custom namespace fallback.
            Map<Integer, Object> legacy = legacyCustomMap();
            if (legacy != null) {
                legacy.clear();
                int nextId = 1;
                for (Object wp : wanted) legacy.put(nextId++, wp);
            }
        } catch (Throwable t) {
            warnOnce("Failed to sync Providence waypoints to Xaero", t);
        }
    }

    public static void clear() {
        if (!isAvailable()) return;
        try {
            Object set = currentWaypointSet();
            if (set != null) {
                reconcile(set, List.of());
                refreshWorldMap();
                return;
            }
            Map<Integer, Object> legacy = legacyCustomMap();
            if (legacy != null) legacy.clear();
        } catch (Throwable t) {
            warnOnce("Failed to clear Providence waypoints in Xaero", t);
        }
    }

    /** Removes only our prefixed entries from the shared set and adds the current ones. */
    private static void reconcile(Object set, List<Object> wanted) throws Exception {
        Class<?> wpCls = Class.forName("xaero.common.minimap.waypoints.Waypoint");
        Method getWaypoints = set.getClass().getMethod("getWaypoints");
        Object raw = getWaypoints.invoke(set);
        List<Object> stale = new ArrayList<>();
        if (raw instanceof Iterable<?> iterable) {
            for (Object wp : iterable) {
                if (wp != null && waypointName(wp).startsWith(PREFIX)) stale.add(wp);
            }
        }
        Method remove = set.getClass().getMethod("remove", wpCls);
        for (Object wp : stale) remove.invoke(set, wp);
        Method add = set.getClass().getMethod("add", wpCls);
        for (Object wp : wanted) add.invoke(set, wp);
    }

    private static String waypointName(Object wp) {
        try {
            Object name = wp.getClass().getMethod("getName").invoke(wp);
            return name instanceof String s ? s : "";
        } catch (Throwable ignored) {
            return "";
        }
    }

    /**
     * Current world's shared waypoint set:
     * BuiltInHudModules.MINIMAP.getCurrentSession().getWorldManager().getCurrentWorld().getCurrentWaypointSet()
     */
    private static Object currentWaypointSet() {
        try {
            Class<?> modulesCls = Class.forName("xaero.hud.minimap.BuiltInHudModules");
            Object minimap = modulesCls.getField("MINIMAP").get(null);
            if (minimap == null) return null;
            Object session = minimap.getClass().getMethod("getCurrentSession").invoke(minimap);
            if (session == null) return null;
            Object worldManager = session.getClass().getMethod("getWorldManager").invoke(session);
            if (worldManager == null) return null;
            Object world = worldManager.getClass().getMethod("getCurrentWorld").invoke(worldManager);
            if (world == null) return null;
            return world.getClass().getMethod("getCurrentWaypointSet").invoke(world);
        } catch (Throwable t) {
            return null;
        }
    }

    /** Asks the world map to re-convert its waypoint list after we changed the set. */
    private static void refreshWorldMap() {
        if (!worldMapLoaded()) return;
        try {
            Class<?> supportMods = Class.forName("xaero.map.mods.SupportMods");
            Object support = supportMods.getField("xaeroMinimap").get(null);
            if (support == null) return;
            support.getClass().getMethod("requestWaypointsRefresh").invoke(support);
        } catch (Throwable ignored) {
            // The world map re-reads the set on its next relevant render anyway.
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<Integer, Object> legacyCustomMap() {
        try {
            Class<?> wmCls = Class.forName("xaero.common.minimap.waypoints.WaypointsManager");
            Object raw = wmCls.getField("customWaypoints").get(null);
            if (raw instanceof Map<?, ?> outerRaw) {
                Map<String, Map<Integer, Object>> outer = (Map<String, Map<Integer, Object>>) outerRaw;
                return outer.computeIfAbsent(LEGACY_KEY, k -> new Hashtable<>());
            }
        } catch (Throwable t) {
            warnOnce("Legacy Xaero WaypointsManager lookup failed", t);
        }
        return null;
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static Object createWaypoint(int x, int y, int z, String name, String initials, boolean primary) throws Exception {
        Class<?> wpCls = Class.forName("xaero.common.minimap.waypoints.Waypoint");
        // Modern constructor: (int, int, int, String, String, WaypointColor, WaypointPurpose, boolean)
        try {
            Class<?> colorCls = Class.forName("xaero.hud.minimap.waypoint.WaypointColor");
            Class<?> purposeCls = Class.forName("xaero.hud.minimap.waypoint.WaypointPurpose");
            Object color = Enum.valueOf((Class<Enum>) colorCls, primary ? "GOLD" : "AQUA");
            Object purpose = Enum.valueOf((Class<Enum>) purposeCls, "NORMAL");
            Constructor<?> ctor = wpCls.getConstructor(
                    int.class, int.class, int.class, String.class, String.class,
                    colorCls, purposeCls, boolean.class
            );
            return ctor.newInstance(x, y, z, name, initials, color, purpose, Boolean.TRUE);
        } catch (ClassNotFoundException | NoSuchMethodException ignored) {
            // Try older Xaero color enum package / int constructors
        }

        try {
            Constructor<?> ctor = wpCls.getConstructor(
                    int.class, int.class, int.class, String.class, String.class,
                    int.class, int.class, boolean.class
            );
            int legacyColor = primary ? 6 : 11; // GOLD=6, AQUA=11
            return ctor.newInstance(x, y, z, name, initials, legacyColor, 0, Boolean.TRUE);
        } catch (NoSuchMethodException ignored) {
            Constructor<?> ctor = wpCls.getConstructor(
                    int.class, int.class, int.class, String.class, String.class, int.class
            );
            int legacyColor = primary ? 6 : 11;
            return ctor.newInstance(x, y, z, name, initials, legacyColor);
        }
    }

    private static int intField(JsonObject obj, String key) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsInt() : 0;
    }

    private static boolean hasCoords(JsonObject obj) {
        return obj.has("hasCoords") && obj.get("hasCoords").getAsBoolean()
                && obj.has("x") && obj.has("y") && obj.has("z");
    }

    private static boolean dimMatches(JsonObject obj, String currentDimension) {
        if (currentDimension == null || currentDimension.isEmpty()) return true;
        String dim = optStr(obj, "dimension", "minecraft:overworld");
        return currentDimension.equals(dim);
    }

    private static String optStr(JsonObject obj, String key, String fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsString() : fallback;
    }

    private static void warnOnce(String message, Throwable t) {
        if (!warnedReflectionFailure) {
            warnedReflectionFailure = true;
            LOG.warn("{}: {}", message, t.toString());
        }
    }
}
