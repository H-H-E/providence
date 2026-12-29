package dev.providence.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.providence.client.compat.xaero.XaeroWaypointBridge;
import net.minecraft.Util;
import net.minecraft.client.DeltaTracker;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.network.chat.Component;
import net.minecraft.util.FormattedCharSequence;
import net.minecraft.util.Mth;

import java.util.ArrayList;
import java.util.List;

/**
 * Compact Tactile Pixel-RPG "What's Next" Objective HUD overlay rendered top-right
 * (auto-shifted below Xaero's Minimap when installed) with subtle 320ms fade/slide entrance.
 */
public final class ObjectiveHudOverlay {
    private static final String[] ARROWS = {"↑", "↗", "→", "↘", "↓", "↙", "←", "↖"};
    private static final long FADE_DURATION_MS = 320L;

    private record ObjectiveEntry(
            String title,
            String description,
            String dimension,
            boolean hasCoords,
            int x,
            int y,
            int z,
            boolean primary
    ) {}

    private static volatile boolean visible = true;
    private static int act = 1;
    private static List<ObjectiveEntry> objectives = List.of();
    private static ObjectiveEntry customWaypoint = null;
    private static JsonArray rawObjectives = new JsonArray();
    private static JsonObject rawCustomWaypoint = null;
    private static String lastSyncedDimension = "";
    private static List<FormattedCharSequence> cachedDescLines = null;
    private static String cachedDescText = "";
    private static int cachedDescWidth = -1;
    private static long updateTimestampMs = 0L;

    private ObjectiveHudOverlay() {}

    public static void update(String hudJson) {
        if (hudJson == null || hudJson.isBlank()) {
            clear();
            return;
        }
        try {
            JsonObject root = JsonParser.parseString(hudJson).getAsJsonObject();
            act = root.has("act") ? root.get("act").getAsInt() : 1;

            List<ObjectiveEntry> parsed = new ArrayList<>();
            rawObjectives = new JsonArray();
            if (root.has("objectives") && root.get("objectives").isJsonArray()) {
                rawObjectives = root.getAsJsonArray("objectives").deepCopy();
                for (JsonElement el : rawObjectives) {
                    if (!el.isJsonObject()) continue;
                    JsonObject o = el.getAsJsonObject();
                    parsed.add(new ObjectiveEntry(
                            optStr(o, "title", "Objective"),
                            optStr(o, "description", ""),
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
            cachedDescLines = null;
            updateTimestampMs = Util.getMillis();

            if (root.has("customWaypoint") && root.get("customWaypoint").isJsonObject()) {
                JsonObject wp = root.getAsJsonObject("customWaypoint");
                rawCustomWaypoint = wp.deepCopy();
                customWaypoint = new ObjectiveEntry(
                        optStr(wp, "label", "Waypoint"),
                        "",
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

    public static void refreshDimensionIfNeeded() {
        Minecraft mc = Minecraft.getInstance();
        if (mc.player == null) return;
        String dim = mc.player.level().dimension().location().toString();
        if (!dim.equals(lastSyncedDimension)) {
            lastSyncedDimension = dim;
            if (!objectives.isEmpty() || customWaypoint != null) {
                XaeroWaypointBridge.sync(dim, rawObjectives, rawCustomWaypoint);
            }
        }
    }

    public static void clear() {
        act = 1;
        objectives = List.of();
        customWaypoint = null;
        rawObjectives = new JsonArray();
        rawCustomWaypoint = null;
        lastSyncedDimension = "";
        cachedDescLines = null;
        XaeroWaypointBridge.clear();
    }

    public static void toggleVisible() {
        visible = !visible;
        if (visible) updateTimestampMs = Util.getMillis();
        Minecraft mc = Minecraft.getInstance();
        if (mc.player != null) {
            mc.player.displayClientMessage(
                    Component.literal("Objective HUD: " + (visible ? "shown" : "hidden")),
                    true
            );
        }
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
        boolean xaero = XaeroWaypointBridge.isAvailable();
        int cardW = 186;
        int padX = 8;
        int textW = cardW - padX * 2 - 4;
        int screenW = mc.getWindow().getGuiScaledWidth();
        int x = screenW - cardW - 10 + slideX;
        int y = xaero ? 52 : 10;

        ObjectiveEntry primary = !objectives.isEmpty() ? objectives.getFirst() : customWaypoint;
        List<FormattedCharSequence> descLines;
        if (primary.description().isEmpty()) {
            descLines = List.of();
        } else if (cachedDescLines != null && cachedDescText.equals(primary.description()) && cachedDescWidth == textW) {
            descLines = cachedDescLines;
        } else {
            cachedDescText = primary.description();
            cachedDescWidth = textW;
            cachedDescLines = font.split(Component.literal(cachedDescText), textW);
            descLines = cachedDescLines;
        }
        int descShown = Math.min(2, descLines.size());

        String trackingLine = primary.hasCoords() ? formatTracking(mc, primary) : "";
        List<ObjectiveEntry> secondaries = objectives.size() > 1
                ? objectives.subList(1, Math.min(3, objectives.size()))
                : List.of();
        boolean showCustomExtra = !objectives.isEmpty() && customWaypoint != null
                && !customWaypoint.title().equals(primary.title());

        int h = 19; // header
        h += 11; // primary title
        h += descShown * 10;
        if (!trackingLine.isEmpty()) h += 15;
        if (!secondaries.isEmpty()) h += 3 + secondaries.size() * 10;
        if (showCustomExtra) h += 11;
        h += 13; // footer

        RpgUi.drawBeveledPanel(gg, x, y, cardW, h, RpgUi.BG_HUD, RpgUi.BRASS, alpha);
        gg.fill(x + 1, y + 4, x + 4, y + h - 4, RpgUi.withAlpha(RpgUi.BRASS, alpha));

        int inkPrimary = RpgUi.withAlpha(RpgUi.INK_PRIMARY, alpha);
        int inkBody = RpgUi.withAlpha(RpgUi.INK_BODY, alpha);
        int inkMuted = RpgUi.withAlpha(RpgUi.INK_MUTED, alpha);
        int brass = RpgUi.withAlpha(RpgUi.BRASS_BRIGHT, alpha);
        int info = RpgUi.withAlpha(RpgUi.INFO, alpha);
        boolean drawText = (inkPrimary >>> 24) > 12;

        int tx = x + padX + 2;
        int ty = y + 5;

        if (drawText) {
            gg.drawString(font, "WHAT'S NEXT", tx, ty, brass, false);
            String rightHeader = "Act " + act;
            int rightW = font.width(rightHeader);
            if (xaero) {
                String pill = "[Xaero]";
                int pw = font.width(pill) + 6;
                int px = x + cardW - padX - rightW - pw - 4;
                gg.fill(px, ty - 1, px + pw, ty + 9, RpgUi.withAlpha(RpgUi.INFO, alpha * 0.65F));
                gg.fill(px + 1, ty, px + pw - 1, ty + 8, RpgUi.withAlpha(RpgUi.BG_INSET, alpha));
                gg.drawString(font, pill, px + 3, ty, info, false);
            }
            gg.drawString(font, rightHeader, x + cardW - padX - rightW, ty, inkMuted, false);
        }
        ty += 12;

        if (drawText) {
            String title = font.plainSubstrByWidth(primary.title(), textW);
            gg.drawString(font, title, tx, ty, inkPrimary, true);
        }
        ty += 11;

        if (drawText) {
            for (int i = 0; i < descShown; i++) {
                gg.drawString(font, descLines.get(i), tx, ty, inkBody, false);
                ty += 10;
            }
        } else {
            ty += descShown * 10;
        }

        if (!trackingLine.isEmpty()) {
            if (drawText) {
                int tw = Math.min(textW, font.width(trackingLine) + 8);
                gg.fill(tx, ty + 1, tx + tw, ty + 12, RpgUi.withAlpha(RpgUi.BORDER_SUBTLE, alpha));
                gg.fill(tx + 1, ty + 2, tx + tw - 1, ty + 11, RpgUi.withAlpha(RpgUi.BG_INSET, alpha));
                gg.drawString(font, font.plainSubstrByWidth(trackingLine, tw - 6), tx + 4, ty + 3, info, false);
            }
            ty += 15;
        }

        if (!secondaries.isEmpty()) {
            ty += 3;
            for (ObjectiveEntry sec : secondaries) {
                if (drawText) {
                    String line = font.plainSubstrByWidth("• " + sec.title(), textW);
                    gg.drawString(font, line, tx, ty, inkBody, false);
                }
                ty += 10;
            }
        }

        if (showCustomExtra) {
            if (drawText) {
                String line = font.plainSubstrByWidth("★ " + customWaypoint.title(), textW);
                gg.drawString(font, line, tx, ty, info, false);
            }
            ty += 11;
        }

        if (drawText) {
            gg.drawString(font, "[J] Journal  [O] Hide", tx, ty + 2, inkMuted, false);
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
        return ARROWS[idx] + " " + Math.round(dist) + "m  (" + target.x() + ", " + target.z() + ")";
    }

    private static String optStr(JsonObject obj, String key, String fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsString() : fallback;
    }
}
