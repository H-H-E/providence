package dev.providence.story.client;

import dev.providence.story.Providence;
import dev.providence.story.npc.StoryNpcEntity;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.AbstractButton;
import net.minecraft.client.gui.narration.NarrationElementOutput;
import net.minecraft.client.gui.screens.inventory.InventoryScreen;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.entity.Entity;

import java.util.HashMap;
import java.util.Map;
import java.util.function.Consumer;

/**
 * Shared Tactile Pixel-RPG / Cobblemon Native design system primitives (strictly Dist.CLIENT).
 * Palette matches DESIGN.md.
 */
public final class RpgUi {
    // Warm obsidian & charcoal-oak surfaces
    public static final int BG_DEEP = 0xF0171411;
    public static final int BG_PANEL = 0xEE211D19;
    public static final int BG_SURFACE = 0xE62C2621;
    public static final int BG_SURFACE_HOVER = 0xEE372F28;
    public static final int BG_INSET = 0xF212100E;
    public static final int BG_HUD = 0xCC191613;

    // 2px pixel bevels & borders
    public static final int BORDER_OUTER = 0xFF0B0907;
    public static final int BEVEL_LIGHT = 0xFF473E35;
    public static final int BEVEL_SHADOW = 0xFF13100D;
    public static final int BORDER_SUBTLE = 0xFF3A322A;

    // Brass / Amber accents
    public static final int BRASS = 0xFFE0A43B;
    public static final int BRASS_BRIGHT = 0xFFF5C96B;
    public static final int BRASS_DARK = 0xFF8C601D;
    public static final int BRASS_TINT = 0x33E0A43B;

    // Warm parchment typography
    public static final int INK_PRIMARY = 0xFFF5EFE2;
    public static final int INK_BODY = 0xFFD9D0C1;
    public static final int INK_MUTED = 0xFF9C9284;
    public static final int INK_DISABLED = 0xFF635B51;
    public static final int INK_ON_BRASS = 0xFF1A140B;

    // Semantic accents
    public static final int SUCCESS = 0xFF4ADE80;
    public static final int SUCCESS_BG = 0x264ADE80;
    public static final int DANGER = 0xFFF87171;
    public static final int DANGER_BG = 0x26F87171;
    public static final int INFO = 0xFF56C2E8;
    public static final int INFO_BG = 0x2656C2E8;

    private static ClientLevel cachedLevel;
    private static final Map<String, StoryNpcEntity> PREVIEW_NPCS = new HashMap<>();

    private RpgUi() {}

    public static int withAlpha(int argb, float factor) {
        int a = Math.clamp(Math.round(((argb >>> 24) & 0xFF) * factor), 0, 255);
        return (a << 24) | (argb & 0x00FFFFFF);
    }

    public static int parseColor(String hex, int fallback) {
        if (hex == null || !hex.matches("^#[0-9a-fA-F]{6}$")) return fallback;
        try {
            return 0xFF000000 | Integer.parseInt(hex.substring(1), 16);
        } catch (NumberFormatException ex) {
            return fallback;
        }
    }

    public static void drawBeveledPanel(GuiGraphics g, int x, int y, int w, int h, int fill, int accentTopColor) {
        drawBeveledPanel(g, x, y, w, h, fill, accentTopColor, 1.0F);
    }

    public static void drawBeveledPanel(GuiGraphics g, int x, int y, int w, int h, int fill, int accentTopColor, float alpha) {
        int outer = withAlpha(BORDER_OUTER, alpha);
        int bg = withAlpha(fill, alpha);
        int light = withAlpha(BEVEL_LIGHT, alpha);
        int shadow = withAlpha(BEVEL_SHADOW, alpha);
        int stud = withAlpha(BRASS, alpha);

        // Outer 1px frame + main fill
        g.fill(x, y, x + w, y + h, outer);
        g.fill(x + 1, y + 1, x + w - 1, y + h - 1, bg);

        // Inner pixel bevel (top/left highlight, bottom/right shadow)
        g.fill(x + 1, y + 1, x + w - 1, y + 2, light);
        g.fill(x + 1, y + 1, x + 2, y + h - 1, light);
        g.fill(x + 1, y + h - 2, x + w - 1, y + h - 1, shadow);
        g.fill(x + w - 2, y + 1, x + w - 1, y + h - 1, shadow);

        // Optional top accent bar
        if ((accentTopColor >>> 24) > 0) {
            g.fill(x + 2, y + 1, x + w - 2, y + 3, withAlpha(accentTopColor, alpha));
        }

        // Tactile 2x2 brass corner studs
        if (w >= 14 && h >= 14) {
            g.fill(x + 2, y + 2, x + 4, y + 4, stud);
            g.fill(x + w - 4, y + 2, x + w - 2, y + 4, stud);
            g.fill(x + 2, y + h - 4, x + 4, y + h - 2, stud);
            g.fill(x + w - 4, y + h - 4, x + w - 2, y + h - 2, stud);
        }
    }

    public static void drawInsetWell(GuiGraphics g, int x, int y, int w, int h, int fill) {
        g.fill(x, y, x + w, y + h, BORDER_OUTER);
        g.fill(x + 1, y + 1, x + w - 1, y + h - 1, fill);
        g.fill(x + 1, y + 1, x + w - 1, y + 2, 0xFF0A0806);
        g.fill(x + 1, y + 1, x + 2, y + h - 1, 0xFF0A0806);
        g.fill(x + 1, y + h - 2, x + w - 1, y + h - 1, 0xFF332C25);
        g.fill(x + w - 2, y + 1, x + w - 1, y + h - 1, 0xFF332C25);
    }

    public static int drawPill(GuiGraphics g, Font font, int x, int y, String text, int bg, int border, int fg) {
        int tw = font.width(text);
        int pw = tw + 8;
        int ph = 11;
        g.fill(x + 1, y + 1, x + pw - 1, y + ph - 1, BG_INSET);
        g.fill(x + 1, y + 1, x + pw - 1, y + ph - 1, bg);
        g.fill(x, y, x + pw, y + 1, border);
        g.fill(x, y + ph - 1, x + pw, y + ph, border);
        g.fill(x, y + 1, x + 1, y + ph - 1, border);
        g.fill(x + pw - 1, y + 1, x + pw, y + ph - 1, border);
        if ((fg >>> 24) > 12) {
            g.drawString(font, text, x + 4, y + 2, fg, false);
        }
        return pw;
    }

    public static void drawScrollbar(GuiGraphics g, int x, int y, int h, int scrollOffset, int visible, int total) {
        if (total <= visible || h < 8) return;
        g.fill(x, y, x + 3, y + h, BORDER_SUBTLE);
        int thumbH = Math.max(10, Math.round((float) visible / total * h));
        int maxScroll = Math.max(1, total - visible);
        int thumbY = y + Math.round((float) Math.min(scrollOffset, maxScroll) / maxScroll * (h - thumbH));
        g.fill(x, thumbY, x + 3, thumbY + thumbH, BRASS);
        g.fill(x, thumbY, x + 3, thumbY + 1, BRASS_BRIGHT);
    }

    public static void drawNpcPortrait(
            GuiGraphics g,
            int x,
            int y,
            int w,
            int h,
            int mouseX,
            int mouseY,
            String actorId,
            String skinPreset,
            int accentColor,
            int scale,
            float yOffset
    ) {
        drawInsetWell(g, x, y, w, h, BG_INSET);
        int gradTop = (accentColor & 0x00FFFFFF) | 0x24000000;
        g.fillGradient(x + 2, y + 2, x + w - 2, y + h - 2, gradTop, 0xCC120F0C);
        g.fill(x + 2, y + 1, x + w - 2, y + 2, accentColor);
        g.fill(x + 2, y + h - 2, x + w - 2, y + h - 1, BRASS_DARK);

        Minecraft mc = Minecraft.getInstance();
        StoryNpcEntity entity = resolvePortraitEntity(mc, actorId, skinPreset);
        if (entity != null) {
            boolean prevName = entity.isCustomNameVisible();
            g.enableScissor(x + 2, y + 2, x + w - 2, y + h - 2);
            try {
                entity.setCustomNameVisible(false);
                InventoryScreen.renderEntityInInventoryFollowsMouse(
                        g,
                        x + 2,
                        y + 2,
                        x + w - 2,
                        y + h - 2,
                        scale,
                        yOffset,
                        mouseX,
                        mouseY,
                        entity
                );
                return;
            } catch (Throwable ignored) {
                // Fall back to 2D skin face render below
            } finally {
                entity.setCustomNameVisible(prevName);
                g.disableScissor();
            }
        }

        ResourceLocation tex = StoryNpcRenderer.textureForPreset(skinPreset);
        int size = Math.max(16, Math.min(w - 10, h - 10));
        int px = x + (w - size) / 2;
        int py = y + (h - size) / 2;
        g.blit(tex, px, py, size, size, 8.0F, 8.0F, 8, 8, 64, 64);
        g.blit(tex, px, py, size, size, 40.0F, 8.0F, 8, 8, 64, 64);
    }

    private static StoryNpcEntity resolvePortraitEntity(Minecraft mc, String actorId, String skinPreset) {
        ClientLevel level = mc.level;
        if (level == null) return null;
        if (cachedLevel != level) {
            PREVIEW_NPCS.clear();
            cachedLevel = level;
        }
        if (actorId != null && !actorId.isBlank()) {
            for (Entity e : level.entitiesForRendering()) {
                if (e instanceof StoryNpcEntity npc && actorId.equals(npc.actorId())) {
                    return npc;
                }
            }
        }
        String preset = (skinPreset == null || skinPreset.isBlank()) ? "warden" : skinPreset;
        return PREVIEW_NPCS.computeIfAbsent(preset, k -> {
            StoryNpcEntity dummy = Providence.STORY_NPC.get().create(level);
            if (dummy != null) {
                dummy.configure("", "", "", "", BlockPos.ZERO, 8, "anchored", k, "#E0A43B", 10.0, true);
                dummy.yBodyRot = 0.0F;
                dummy.yBodyRotO = 0.0F;
                dummy.yHeadRot = 0.0F;
                dummy.yHeadRotO = 0.0F;
                dummy.setYRot(0.0F);
                dummy.setXRot(0.0F);
            }
            return dummy;
        });
    }

    public enum ButtonStyle {
        NORMAL,
        ACCENT,
        TAB,
        CHOICE,
        GHOST
    }

    /** Custom tactile pixel-beveled button replacing unmodified gray vanilla Minecraft button chrome. */
    public static final class RpgButton extends AbstractButton {
        private final ButtonStyle style;
        private final Consumer<RpgButton> onClick;
        private boolean selected;
        private int textLeftOffset = -1;

        public RpgButton(int x, int y, int width, int height, Component message, ButtonStyle style, Consumer<RpgButton> onClick) {
            super(x, y, width, height, message);
            this.style = style;
            this.onClick = onClick;
        }

        public RpgButton selected(boolean selected) {
            this.selected = selected;
            return this;
        }

        public RpgButton textLeftOffset(int px) {
            this.textLeftOffset = px;
            return this;
        }

        @Override
        public void onPress() {
            if (this.active && this.onClick != null) {
                this.onClick.accept(this);
            }
        }

        @Override
        protected void renderWidget(GuiGraphics g, int mouseX, int mouseY, float partialTick) {
            Font font = Minecraft.getInstance().font;
            int x = this.getX();
            int y = this.getY();
            int w = this.getWidth();
            int h = this.getHeight();
            boolean hovered = this.active && this.isHoveredOrFocused();

            int outer = BORDER_OUTER;
            int fill;
            int topBevel;
            int bottomBevel;
            int textColor;

            switch (style) {
                case ACCENT -> {
                    if (!this.active) {
                        fill = 0xCC2A231A;
                        topBevel = 0xFF3A3126;
                        bottomBevel = 0xFF14100B;
                        textColor = INK_DISABLED;
                    } else if (hovered) {
                        fill = BRASS_BRIGHT;
                        topBevel = 0xFFFFE7AD;
                        bottomBevel = BRASS_DARK;
                        textColor = INK_ON_BRASS;
                    } else {
                        fill = BRASS;
                        topBevel = BRASS_BRIGHT;
                        bottomBevel = BRASS_DARK;
                        textColor = INK_ON_BRASS;
                    }
                }
                case TAB -> {
                    if (selected) {
                        fill = BG_SURFACE_HOVER;
                        topBevel = BRASS;
                        bottomBevel = BRASS_DARK;
                        textColor = BRASS_BRIGHT;
                    } else if (hovered) {
                        fill = BG_SURFACE;
                        topBevel = BEVEL_LIGHT;
                        bottomBevel = BEVEL_SHADOW;
                        textColor = INK_PRIMARY;
                    } else {
                        fill = 0xCC191613;
                        topBevel = BORDER_SUBTLE;
                        bottomBevel = BEVEL_SHADOW;
                        textColor = this.active ? INK_MUTED : INK_DISABLED;
                    }
                }
                case CHOICE -> {
                    if (!this.active) {
                        fill = 0xBB191613;
                        topBevel = BORDER_SUBTLE;
                        bottomBevel = BEVEL_SHADOW;
                        textColor = INK_DISABLED;
                    } else if (hovered) {
                        fill = 0xF0352B1E;
                        topBevel = BRASS_BRIGHT;
                        bottomBevel = BRASS_DARK;
                        textColor = BRASS_BRIGHT;
                    } else {
                        fill = 0xEE211D19;
                        topBevel = BRASS;
                        bottomBevel = BEVEL_SHADOW;
                        textColor = INK_PRIMARY;
                    }
                }
                case GHOST -> {
                    outer = hovered ? BORDER_SUBTLE : 0x00000000;
                    fill = hovered ? 0x663A322A : 0x00000000;
                    topBevel = 0x00000000;
                    bottomBevel = 0x00000000;
                    textColor = !this.active ? INK_DISABLED : (hovered ? INK_PRIMARY : INK_MUTED);
                }
                default -> {
                    if (!this.active) {
                        fill = 0xCC1A1714;
                        topBevel = 0xFF28221C;
                        bottomBevel = BEVEL_SHADOW;
                        textColor = INK_DISABLED;
                    } else if (selected || hovered) {
                        fill = BG_SURFACE_HOVER;
                        topBevel = selected ? BRASS : 0xFF63574A;
                        bottomBevel = selected ? BRASS_DARK : BEVEL_SHADOW;
                        textColor = selected ? BRASS_BRIGHT : INK_PRIMARY;
                    } else {
                        fill = BG_SURFACE;
                        topBevel = BEVEL_LIGHT;
                        bottomBevel = BEVEL_SHADOW;
                        textColor = INK_BODY;
                    }
                }
            }

            if ((outer >>> 24) > 0) g.fill(x, y, x + w, y + h, outer);
            if ((fill >>> 24) > 0) g.fill(x + 1, y + 1, x + w - 1, y + h - 1, fill);
            if ((topBevel >>> 24) > 0) {
                g.fill(x + 1, y + 1, x + w - 1, y + 2, topBevel);
                g.fill(x + 1, y + 1, x + 2, y + h - 1, style == ButtonStyle.CHOICE ? topBevel : withAlpha(topBevel, 0.7F));
            }
            if ((bottomBevel >>> 24) > 0) {
                g.fill(x + 1, y + h - 2, x + w - 1, y + h - 1, bottomBevel);
                g.fill(x + w - 2, y + 1, x + w - 1, y + h - 1, bottomBevel);
            }
            if (style == ButtonStyle.TAB && selected) {
                g.fill(x + 1, y + h - 2, x + w - 1, y + h, BRASS);
            }
            if (style == ButtonStyle.CHOICE && this.active) {
                g.fill(x + 1, y + 1, x + 3, y + h - 1, hovered ? BRASS_BRIGHT : BRASS);
            }

            String label = this.getMessage().getString();
            if (style == ButtonStyle.CHOICE) {
                String prefix = hovered ? "▸ " : "  ";
                int maxW = Math.max(12, w - 10);
                String clipped = font.plainSubstrByWidth(prefix + label, maxW);
                g.drawString(font, clipped, x + 6, y + (h - 8) / 2, textColor, false);
            } else if (textLeftOffset >= 0) {
                String clipped = font.plainSubstrByWidth(label, Math.max(8, w - textLeftOffset - 4));
                g.drawString(font, clipped, x + textLeftOffset, y + (h - 8) / 2, textColor, style != ButtonStyle.ACCENT);
            } else {
                String clipped = font.plainSubstrByWidth(label, Math.max(8, w - 6));
                int tw = font.width(clipped);
                g.drawString(font, clipped, x + (w - tw) / 2, y + (h - 8) / 2, textColor, style != ButtonStyle.ACCENT);
            }
        }

        @Override
        protected void updateWidgetNarration(NarrationElementOutput out) {
            defaultButtonNarrationText(out);
        }
    }
}
