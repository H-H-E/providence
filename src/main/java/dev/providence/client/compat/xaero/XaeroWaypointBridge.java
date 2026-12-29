package dev.providence.client.compat.xaero;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.logging.LogUtils;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.fml.ModList;
import org.slf4j.Logger;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Hashtable;
import java.util.Map;

/**
 * Strictly Dist.CLIENT reflection-only bridge for Xaero's Minimap (and World Map, which mirrors
 * Minimap waypoints automatically via SupportXaeroMinimap). Zero compile-time jar dependency.
 * All writes are strictly scoped to the custom namespace {@code providence:objectives} so user
 * waypoints are never read or modified.
 */
public final class XaeroWaypointBridge {
    private static final Logger LOG = LogUtils.getLogger();
    private static final ResourceLocation NAMESPACE_RL =
            ResourceLocation.fromNamespaceAndPath("providence", "objectives");
    private static final String LEGACY_KEY = "providence:objectives";

    private static volatile boolean warnedReflectionFailure = false;

    private XaeroWaypointBridge() {}

    public static boolean isAvailable() {
        ModList mods = ModList.get();
        return mods.isLoaded("xaerominimap") || mods.isLoaded("xaerominimapfair");
    }

    public static void sync(String currentDimension, JsonArray objectives, JsonObject customWaypoint) {
        if (!isAvailable()) return;
        try {
            Map<Integer, Object> map = resolveCustomMap();
            if (map == null) return;
            map.clear();
            int nextId = 1;
            if (customWaypoint != null && hasCoords(customWaypoint) && dimMatches(customWaypoint, currentDimension)) {
                String label = optStr(customWaypoint, "label", "Waypoint");
                Object wp = createWaypoint(
                        customWaypoint.get("x").getAsInt(),
                        customWaypoint.get("y").getAsInt(),
                        customWaypoint.get("z").getAsInt(),
                        "✦ " + label,
                        "*",
                        false
                );
                if (wp != null) map.put(nextId++, wp);
            }
            if (objectives != null) {
                for (JsonElement el : objectives) {
                    if (!el.isJsonObject()) continue;
                    JsonObject obj = el.getAsJsonObject();
                    if (!hasCoords(obj) || !dimMatches(obj, currentDimension)) continue;
                    boolean primary = obj.has("primary") && obj.get("primary").getAsBoolean();
                    String title = optStr(obj, "title", "Objective");
                    Object wp = createWaypoint(
                            obj.get("x").getAsInt(),
                            obj.get("y").getAsInt(),
                            obj.get("z").getAsInt(),
                            "✦ " + title,
                            primary ? "!" : "*",
                            primary
                    );
                    if (wp != null) map.put(nextId++, wp);
                }
            }
        } catch (Throwable t) {
            warnOnce("Failed to sync Providence waypoints to Xaero's Minimap", t);
        }
    }

    public static void clear() {
        if (!isAvailable()) return;
        try {
            Map<Integer, Object> map = resolveCustomMap();
            if (map != null) map.clear();
        } catch (Throwable t) {
            warnOnce("Failed to clear Providence waypoints in Xaero's Minimap", t);
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<Integer, Object> resolveCustomMap() {
        // Modern Xaero path (26.x+): BuiltInHudModules.MINIMAP.getCurrentSession().getWorldManager().getCustomWaypoints(ResourceLocation)
        try {
            Class<?> modulesCls = Class.forName("xaero.hud.minimap.BuiltInHudModules");
            Object minimap = modulesCls.getField("MINIMAP").get(null);
            if (minimap != null) {
                Method getSession = minimap.getClass().getMethod("getCurrentSession");
                Object session = getSession.invoke(minimap);
                if (session != null) {
                    Object worldManager = session.getClass().getMethod("getWorldManager").invoke(session);
                    if (worldManager != null) {
                        Object result = worldManager.getClass()
                                .getMethod("getCustomWaypoints", ResourceLocation.class)
                                .invoke(worldManager, NAMESPACE_RL);
                        if (result instanceof Map<?, ?> map) {
                            return (Map<Integer, Object>) map;
                        }
                    }
                }
                return null;
            }
        } catch (ClassNotFoundException | NoSuchFieldException | NoSuchMethodException ignored) {
            // Fall through to legacy path
        } catch (Throwable t) {
            warnOnce("Modern Xaero custom waypoint lookup failed", t);
            return null;
        }

        // Legacy Xaero fallback: WaypointsManager.customWaypoints Hashtable<String, Hashtable<Integer, Waypoint>>
        try {
            Class<?> wmCls = Class.forName("xaero.common.minimap.waypoints.WaypointsManager");
            Field field = wmCls.getField("customWaypoints");
            Object raw = field.get(null);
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
