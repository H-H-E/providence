package dev.providence.story.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.providence.story.client.compat.xaero.XaeroWaypointBridge;
import net.minecraft.Util;
import net.minecraft.client.DeltaTracker;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.util.Mth;

import java.util.ArrayList;
import java.util.List;

/**
 * Minimal one-line objective hint rendered top-right: primary objective title plus tracking
 * (compass arrow and distance, "Arrived!", or the target dimension). Everything else lives
 * in the Journal (J). Hidden while a screen or the debug overlay is open; O toggles it.
 */
public final class ObjectiveHudOverlay {
    private static final String[] ARROWS = {"↑", "↗", "→", "↘", "↓", "↙", "←", "↖"};
    private static final long FADE_DURATION_MS = 320L;
    private static final int CARD_W = 186;
    private static final int PAD_X = 8;

    private record ObjectiveEntry(
            String title,
            String dimension,
            boolean hasCoords,
            int x,
            int y,
            int z,
            boolean primary
    ) {}

    private static volatile boolean visible = true;
    private static List<ObjectiveEntry> objectives = List.of();
    private static ObjectiveEntry customWaypoint = null;
    private static JsonArray rawObjectives = new JsonArray();
    private static JsonObject rawCustomWaypoint = null;
    private static String lastSyncedDimension = "";
    private static long updateTimestampMs = 0L;

    private ObjectiveHudOverlay() {}

    public static void update(String hudJson) {
        if (hudJson == null || hudJson.isBlank()) {
            clear();
            return;
        }
        try {
            JsonObject root = JsonParser.parseString(hudJson).getAsJsonObject();

            List<ObjectiveEntry> parsed = new ArrayList<>();
            rawObjectives = new JsonArray();
            if (root.has("objectives") && root.get("objectives").isJsonArray()) {
                rawObjectives = root.getAsJsonArray("objectives").deepCopy();
                for (JsonElement el : rawObjectives) {
                    if (!el.isJsonObject()) continue;
                    JsonObject o = el.getAsJsonObject();
                    parsed.add(new ObjectiveEntry(
                            optStr(o, "title", "Objective"),
                            optStr(o, "dimension", "minecraft:overworld"),
                            o.has("hasCoords") && o.get("hasCoords").getAsBoolean(),
                            o.has("x") ? o.get("x").getAsInt() : 0,
                            o.has("y") ? o.get("y").getAsInt() : 0,
                            o.has("z") ? o.get("z").getAsInt() : 0,
                            o.has("primary") && o.get("primary").getAsBoolean()
                    ));
                }
            }
            objectives = parsed;
            updateTimestampMs = Util.getMillis();

            if (root.has("customWaypoint") && root.get("customWaypoint").isJsonObject()) {
                JsonObject wp = root.getAsJsonObject("customWaypoint");
                rawCustomWaypoint = wp.deepCopy();
                customWaypoint = new ObjectiveEntry(
                        optStr(wp, "label", "Waypoint"),
                        optStr(wp, "dimension", "minecraft:overworld"),
                        wp.has("hasCoords") && wp.get("hasCoords").getAsBoolean(),
                        wp.has("x") ? wp.get("x").getAsInt() : 0,
                        wp.has("y") ? wp.get("y").getAsInt() : 0,
                        wp.has("z") ? wp.get("z").getAsInt() : 0,
                        false
                );
            } else {
                rawCustomWaypoint = null;
                customWaypoint = null;
            }

            Minecraft mc = Minecraft.getInstance();
            if (mc.player != null) {
                lastSyncedDimension = mc.player.level().dimension().location().toString();
                XaeroWaypointBridge.sync(lastSyncedDimension, rawObjectives, rawCustomWaypoint);
            }
        } catch (RuntimeException ignored) {
            // Ignore malformed JSON snapshots safely on client
        }
    }

    public static void clear() {
        objectives = List.of();
        customWaypoint = null;
        rawObjectives = new JsonArray();
        rawCustomWaypoint = null;
        lastSyncedDimension = "";
        XaeroWaypointBridge.clear();
    }

    public static void toggleVisible() {
        visible = !visible;
        if (visible) updateTimestampMs = Util.getMillis();
    }

    public static void render(GuiGraphics gg, DeltaTracker delta) {
        Minecraft mc = Minecraft.getInstance();
        if (!visible || mc.player == null || mc.options.hideGui || mc.getDebugOverlay().showDebugScreen() || mc.screen != null) {
            return;
        }
        if (objectives.isEmpty() && customWaypoint == null) return;

        // Subtle 320ms ease-out cubic entrance fade & 6px horizontal slide
        long elapsed = Math.max(0L, Util.getMillis() - updateTimestampMs);
        float t = Math.min(1.0F, (float) elapsed / FADE_DURATION_MS);
        float eased = 1.0F - (float) Math.pow(1.0 - t, 3.0);
        int slideX = Math.round((1.0F - eased) * 6.0F);
        float alpha = 0.15F + 0.85F * eased;

        Font font = mc.font;
        int textW = CARD_W - PAD_X * 2 - 4;
        int screenW = mc.getWindow().getGuiScaledWidth();
        int x = screenW - CARD_W - 10 + slideX;
        int y = XaeroWaypointBridge.isAvailable() ? 52 : 10;

        ObjectiveEntry primary = !objectives.isEmpty() ? objectives.getFirst() : customWaypoint;
        if (primary == null) return;
        String tracking = primary.hasCoords() ? formatTracking(mc, primary) : "";
        int trackingW = tracking.isEmpty() ? 0 : font.width(tracking);
        int titleBudget = tracking.isEmpty() ? textW : Math.max(24, textW - trackingW - 6);
        String title = font.plainSubstrByWidth(primary.title(), titleBudget);

        int h = 18;
        RpgUi.drawBeveledPanel(gg, x, y, CARD_W, h, RpgUi.BG_HUD, RpgUi.BRASS, alpha);
        gg.fill(x + 1, y + 4, x + 4, y + h - 4, RpgUi.withAlpha(RpgUi.BRASS, alpha));

        int inkPrimary = RpgUi.withAlpha(RpgUi.INK_PRIMARY, alpha);
        int info = RpgUi.withAlpha(RpgUi.INFO, alpha);
        if ((inkPrimary >>> 24) <= 12) return;

        int tx = x + PAD_X + 2;
        int ty = y + 5;
        gg.drawString(font, title, tx, ty, inkPrimary, true);
        if (!tracking.isEmpty()) {
            gg.drawString(font, tracking, x + CARD_W - PAD_X - trackingW, ty, info, false);
        }
    }

    private static String formatTracking(Minecraft mc, ObjectiveEntry target) {
        String playerDim = mc.player.level().dimension().location().toString();
        if (!playerDim.equals(target.dimension())) {
            int colon = target.dimension().indexOf(':');
            String shortDim = colon >= 0 ? target.dimension().substring(colon + 1) : target.dimension();
            return "Dim: " + shortDim.replace('_', ' ');
        }
        double dx = target.x() + 0.5 - mc.player.getX();
        double dz = target.z() + 0.5 - mc.player.getZ();
        double dist = Math.sqrt(dx * dx + dz * dz);
        if (dist < 4.0) return "✦ Arrived!";
        float targetYaw = (float) Math.toDegrees(Math.atan2(-dx, dz));
        float rel = Mth.wrapDegrees(targetYaw - mc.player.getYRot());
        int idx = ((int) Math.round(rel / 45.0) + 8) % 8;
        return ARROWS[idx] + " " + Math.round(dist) + "m";
    }

    private static String optStr(JsonObject obj, String key, String fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsString() : fallback;
    }
}
