package dev.providence.story.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;
import net.minecraft.util.FormattedCharSequence;

import java.util.ArrayList;
import java.util.List;

/**
 * Tactile Pixel-RPG 3-tab Story Journal modal: Journal (To do / Done), Cast & Bonds
 * (with live 3D NPC busts and 5-pip relationship meters), and Chronicle timeline.
 */
public final class JournalScreen extends Screen {
    private enum Tab { JOURNAL, CAST, CHRONICLE }

    private static final int SECTION_HEADER_H = 18;
    private static final int EMPTY_ROW_H = 18;
    private static final int CARD_GAP = 6;
    private static final int SCROLL_STEP_PX = 14;

    private record QuestEntry(String title, String description, String zoneId, List<FormattedCharSequence> wrappedDesc) {}
    private record DoneEntry(String kind, String title, String description, List<FormattedCharSequence> wrappedDesc) {}
    private record NpcBondEntry(String npcId, String name, String role, String zoneId, String mood,
                                int relationship, String skinPreset, int badgeColor) {}

    private String rawJson;
    private Tab activeTab = Tab.JOURNAL;
    private int scrollOffset;
    private String storyTitle = "Story Journal";
    private int act = 1;
    private final List<String> badges = new ArrayList<>();
    private final List<QuestEntry> quests = new ArrayList<>();
    private final List<DoneEntry> doneEntries = new ArrayList<>();
    private final List<NpcBondEntry> npcs = new ArrayList<>();
    private final List<List<FormattedCharSequence>> chronicleLines = new ArrayList<>();
    private int panelLeft, panelTop, panelW, panelH;

    public JournalScreen(String rawJson) {
        super(Component.literal("Story Journal"));
        this.rawJson = rawJson == null ? "" : rawJson;
        parseSnapshot();
    }

    public void applySnapshot(String nextJson) {
        this.rawJson = nextJson == null ? "" : nextJson;
        parseSnapshot();
    }

    private void parseSnapshot() {
        badges.clear();
        quests.clear();
        doneEntries.clear();
        npcs.clear();
        chronicleLines.clear();
        if (rawJson.isBlank()) {
            storyTitle = "Story Journal";
            act = 1;
            return;
        }
        try {
            JsonObject o = JsonParser.parseString(rawJson).getAsJsonObject();
            storyTitle = o.has("storyTitle") ? o.get("storyTitle").getAsString() : "Story Journal";
            act = o.has("act") ? o.get("act").getAsInt() : 1;

            if (o.has("milestones") && o.get("milestones").isJsonArray()) {
                for (JsonElement el : o.getAsJsonArray("milestones")) {
                    badges.add(el.getAsString().replace('_', ' '));
                }
            }
            if (o.has("objectives") && o.get("objectives").isJsonArray()) {
                int wrapW = Math.max(120, (panelW > 0 ? panelW : 480) - 46);
                for (JsonElement el : o.getAsJsonArray("objectives")) {
                    JsonObject obj = el.getAsJsonObject();
                    String title = optStr(obj, "title", "Objective");
                    String desc = optStr(obj, "description", "");
                    String zoneId = optStr(obj, "zoneId", "");
                    List<FormattedCharSequence> wrapped = (this.minecraft != null && !desc.isEmpty())
                            ? this.font.split(Component.literal(desc), wrapW)
                            : List.of();
                    quests.add(new QuestEntry(title, desc, zoneId, wrapped));
                }
            }
            if (o.has("done") && o.get("done").isJsonArray()) {
                int wrapW = Math.max(120, (panelW > 0 ? panelW : 480) - 56);
                for (JsonElement el : o.getAsJsonArray("done")) {
                    if (!el.isJsonObject()) continue;
                    JsonObject d = el.getAsJsonObject();
                    String kind = "beat".equals(optStr(d, "kind", "objective")) ? "beat" : "objective";
                    String title = optStr(d, "title", kind.equals("beat") ? "Outcome" : "Completed");
                    String desc = optStr(d, "description", "");
                    List<FormattedCharSequence> wrapped = (this.minecraft != null && !desc.isEmpty())
                            ? this.font.split(Component.literal(desc), wrapW)
                            : List.of();
                    doneEntries.add(new DoneEntry(kind, title, desc, wrapped));
                }
            }
            if (o.has("npcs") && o.get("npcs").isJsonArray()) {
                for (JsonElement el : o.getAsJsonArray("npcs")) {
                    JsonObject n = el.getAsJsonObject();
                    npcs.add(new NpcBondEntry(
                            optStr(n, "npcId", ""),
                            optStr(n, "name", "NPC"),
                            optStr(n, "role", ""),
                            optStr(n, "zoneId", ""),
                            optStr(n, "mood", "calm"),
                            n.has("relationship") ? n.get("relationship").getAsInt() : 0,
                            optStr(n, "skinPreset", "warden"),
                            RpgUi.parseColor(optStr(n, "badgeColor", "#E0A43B"), RpgUi.BRASS)
                    ));
                }
            }
            if (o.has("chronicle") && o.get("chronicle").isJsonArray()) {
                int wrapW = Math.max(120, (panelW > 0 ? panelW : 480) - 52);
                JsonArray arr = o.getAsJsonArray("chronicle");
                for (int i = arr.size() - 1; i >= 0; i--) {
                    String text = arr.get(i).getAsString();
                    List<FormattedCharSequence> wrapped = this.minecraft != null
                            ? this.font.split(Component.literal(text), wrapW)
                            : List.of();
                    chronicleLines.add(wrapped);
                }
            }
        } catch (RuntimeException ignored) {
            storyTitle = "Story Journal";
        }
    }

    @Override
    protected void init() {
        panelW = Math.min(520, this.width - 24);
        panelH = Math.min(310, this.height - 24);
        panelLeft = (this.width - panelW) / 2;
        panelTop = (this.height - panelH) / 2;
        parseSnapshot();

        // Close button top-right
        addRenderableWidget(new RpgUi.RpgButton(
                panelLeft + panelW - 58, panelTop + 8, 48, 16,
                Component.literal("Close"), RpgUi.ButtonStyle.GHOST, b -> onClose()
        ));

        // 3 Tabs
        int tabY = panelTop + 34;
        int tx = panelLeft + 12;
        tx += addTabButton(tx, tabY, 88, "To do / Done", Tab.JOURNAL) + 4;
        tx += addTabButton(tx, tabY, 96, "Cast & Bonds", Tab.CAST) + 4;
        addTabButton(tx, tabY, 76, "Chronicle", Tab.CHRONICLE);
    }

    private int addTabButton(int x, int y, int w, String label, Tab tab) {
        RpgUi.RpgButton btn = new RpgUi.RpgButton(x, y, w, 19, Component.literal(label), RpgUi.ButtonStyle.TAB, b -> {
            if (activeTab != tab) {
                activeTab = tab;
                scrollOffset = 0;
                rebuildWidgets();
            }
        }).selected(activeTab == tab);
        addRenderableWidget(btn);
        return w;
    }

    @Override
    public boolean mouseScrolled(double mouseX, double mouseY, double scrollX, double scrollY) {
        if (activeTab == Tab.JOURNAL) {
            int maxScroll = Math.max(0, journalContentHeight() - journalViewportHeight());
            if (scrollY > 0) scrollOffset = Math.max(0, scrollOffset - SCROLL_STEP_PX);
            else if (scrollY < 0) scrollOffset = Math.min(maxScroll, scrollOffset + SCROLL_STEP_PX);
            return true;
        }
        int maxScroll = switch (activeTab) {
            case CAST -> Math.max(0, ((npcs.size() + 1) / 2) - castVisibleRows());
            case CHRONICLE -> Math.max(0, chronicleLines.size() - 6);
            case JOURNAL -> 0;
        };
        if (scrollY > 0) scrollOffset = Math.max(0, scrollOffset - 1);
        else if (scrollY < 0) scrollOffset = Math.min(maxScroll, scrollOffset + 1);
        return true;
    }

    private int castVisibleRows() {
        return Math.max(1, (panelH - 72) / 56);
    }

    private int journalViewportHeight() {
        return Math.max(40, panelH - 72);
    }

    private static int questCardHeight(QuestEntry q) {
        return 26 + Math.min(3, q.wrappedDesc.size()) * 10;
    }

    private static int doneCardHeight(DoneEntry d) {
        return 22 + Math.min(3, d.wrappedDesc.size()) * 10;
    }

    private int journalContentHeight() {
        int h = SECTION_HEADER_H;
        if (quests.isEmpty()) {
            h += EMPTY_ROW_H;
        } else {
            for (QuestEntry q : quests) h += questCardHeight(q) + CARD_GAP;
        }
        h += 4;
        h += SECTION_HEADER_H;
        if (doneEntries.isEmpty()) {
            h += EMPTY_ROW_H;
        } else {
            for (DoneEntry d : doneEntries) h += doneCardHeight(d) + 5;
        }
        return h + 4;
    }

    @Override
    public void renderBackground(GuiGraphics g, int mouseX, int mouseY, float partialTick) {
        this.renderTransparentBackground(g);
        RpgUi.drawBeveledPanel(g, panelLeft, panelTop, panelW, panelH, RpgUi.BG_DEEP, RpgUi.BRASS);

        // Header: Story title + Act pill
        String title = this.font.plainSubstrByWidth(storyTitle, panelW - 150);
        g.drawString(this.font, title, panelLeft + 12, panelTop + 11, RpgUi.INK_PRIMARY, true);
        int titleW = this.font.width(title);
        int ax = panelLeft + 18 + titleW;
        ax += RpgUi.drawPill(g, this.font, ax, panelTop + 9, "Act " + act, RpgUi.BRASS_TINT, RpgUi.BRASS, RpgUi.BRASS_BRIGHT) + 4;

        // Earned badges ribbon (up to 3 shown inline)
        if (!badges.isEmpty() && ax < panelLeft + panelW - 110) {
            for (int i = 0; i < Math.min(3, badges.size()); i++) {
                String label = "★ " + badges.get(i);
                int bw = this.font.width(label) + 8;
                if (ax + bw > panelLeft + panelW - 64) break;
                ax += RpgUi.drawPill(g, this.font, ax, panelTop + 9, label, RpgUi.SUCCESS_BG, RpgUi.SUCCESS, RpgUi.SUCCESS) + 3;
            }
        }

        // Divider under tabs
        g.fill(panelLeft + 10, panelTop + 54, panelLeft + panelW - 10, panelTop + 55, RpgUi.BORDER_SUBTLE);

        int contentX = panelLeft + 12;
        int contentY = panelTop + 62;
        int contentW = panelW - 24;
        int contentH = panelH - 72;

        if (rawJson.isBlank()) {
            RpgUi.drawBeveledPanel(g, contentX, contentY, contentW, 44, RpgUi.BG_SURFACE, RpgUi.BORDER_SUBTLE);
            g.drawString(this.font, "No story snapshot received yet.", contentX + 12, contentY + 12, RpgUi.INK_PRIMARY, false);
            g.drawString(this.font, "Ensure the Providence GSE sidecar is running.", contentX + 12, contentY + 25, RpgUi.INK_MUTED, false);
            return;
        }

        switch (activeTab) {
            case JOURNAL -> renderJournal(g, contentX, contentY, contentW, contentH);
            case CAST -> renderCast(g, contentX, contentY, contentW, contentH, mouseX, mouseY);
            case CHRONICLE -> renderChronicle(g, contentX, contentY, contentW, contentH);
        }
    }

    private void renderJournal(GuiGraphics g, int x, int y, int w, int h) {
        int contentH = journalContentHeight();
        int maxScroll = Math.max(0, contentH - h);
        scrollOffset = Math.clamp(scrollOffset, 0, maxScroll);

        g.enableScissor(x, y, x + w - 8, y + h);
        int curY = y - scrollOffset;

        // TO DO section
        drawSectionHeader(g, "TO DO", x, curY, w, RpgUi.BRASS_BRIGHT);
        curY += SECTION_HEADER_H;
        if (quests.isEmpty()) {
            g.drawString(this.font, "Nothing to do right now.", x + 8, curY + 3, RpgUi.INK_MUTED, false);
            curY += EMPTY_ROW_H;
        } else {
            for (int i = 0; i < quests.size(); i++) {
                QuestEntry q = quests.get(i);
                int cardH = questCardHeight(q);
                if (curY + cardH >= y && curY <= y + h) {
                    drawQuestCard(g, q, i == 0, x, curY, w - 8);
                }
                curY += cardH + CARD_GAP;
            }
        }

        curY += 4;

        // DONE section
        drawSectionHeader(g, "DONE", x, curY, w, RpgUi.SUCCESS);
        curY += SECTION_HEADER_H;
        if (doneEntries.isEmpty()) {
            g.drawString(this.font, "Nothing completed yet.", x + 8, curY + 3, RpgUi.INK_MUTED, false);
        } else {
            for (DoneEntry d : doneEntries) {
                int cardH = doneCardHeight(d);
                if (curY + cardH >= y && curY <= y + h) {
                    drawDoneCard(g, d, x, curY, w - 8);
                }
                curY += cardH + 5;
            }
        }
        g.disableScissor();

        RpgUi.drawScrollbar(g, x + w - 4, y, h, scrollOffset, h, contentH);
    }

    private void drawSectionHeader(GuiGraphics g, String label, int x, int y, int w, int color) {
        g.drawString(this.font, label, x + 4, y + 4, color, true);
        int tw = this.font.width(label);
        int lineX = x + 12 + tw;
        if (lineX < x + w - 10) {
            g.fill(lineX, y + 8, x + w - 10, y + 9, RpgUi.BORDER_SUBTLE);
        }
    }

    private void drawQuestCard(GuiGraphics g, QuestEntry q, boolean primary, int x, int y, int w) {
        int descCount = Math.min(3, q.wrappedDesc.size());
        int cardH = questCardHeight(q);
        RpgUi.drawBeveledPanel(g, x, y, w, cardH, primary ? RpgUi.BG_SURFACE_HOVER : RpgUi.BG_SURFACE, primary ? RpgUi.BRASS : RpgUi.BORDER_SUBTLE);
        if (primary) {
            g.fill(x + 1, y + 2, x + 4, y + cardH - 2, RpgUi.BRASS);
        }
        String label = (primary ? "✦ " : "• ") + q.title;
        g.drawString(this.font, this.font.plainSubstrByWidth(label, w - 120), x + 10, y + 7, primary ? RpgUi.BRASS_BRIGHT : RpgUi.INK_PRIMARY, true);
        if (!q.zoneId.isEmpty()) {
            String zText = q.zoneId.replace('_', ' ');
            int zw = this.font.width(zText) + 8;
            RpgUi.drawPill(g, this.font, x + w - 16 - zw, y + 6, zText, RpgUi.BG_INSET, RpgUi.BORDER_SUBTLE, RpgUi.INFO);
        }
        int ly = y + 20;
        for (int d = 0; d < descCount; d++) {
            g.drawString(this.font, q.wrappedDesc.get(d), x + 10, ly + d * 10, RpgUi.INK_BODY, false);
        }
    }

    private void drawDoneCard(GuiGraphics g, DoneEntry d, int x, int y, int w) {
        boolean beat = "beat".equals(d.kind);
        int descCount = Math.min(3, d.wrappedDesc.size());
        int cardH = doneCardHeight(d);
        // Dimmer surface than active objectives so completed rows recede visually.
        RpgUi.drawBeveledPanel(g, x, y, w, cardH, RpgUi.BG_PANEL, 0x00000000);
        int checkColor = beat ? RpgUi.BRASS_BRIGHT : RpgUi.SUCCESS;
        g.drawString(this.font, "✔", x + 8, y + 6, checkColor, true);
        String title = this.font.plainSubstrByWidth(d.title, w - 34);
        g.drawString(this.font, title, x + 20, y + 6, beat ? RpgUi.BRASS : RpgUi.INK_BODY, true);
        int ly = y + 17;
        for (int i = 0; i < descCount; i++) {
            g.drawString(this.font, d.wrappedDesc.get(i), x + 20, ly + i * 10, RpgUi.INK_MUTED, false);
        }
    }

    private void renderCast(GuiGraphics g, int x, int y, int w, int h, int mouseX, int mouseY) {
        if (npcs.isEmpty()) {
            g.drawString(this.font, "No cast members met yet.", x + 8, y + 12, RpgUi.INK_MUTED, false);
            return;
        }
        int cols = 2;
        int gap = 6;
        int cardW = (w - 8 - gap) / cols;
        int cardH = 50;
        int visRows = castVisibleRows();
        int totalRows = (npcs.size() + 1) / 2;
        scrollOffset = Math.min(scrollOffset, Math.max(0, totalRows - visRows));

        for (int r = 0; r < visRows; r++) {
            for (int c = 0; c < cols; c++) {
                int idx = (scrollOffset + r) * cols + c;
                if (idx >= npcs.size()) break;
                NpcBondEntry npc = npcs.get(idx);
                int cx = x + c * (cardW + gap);
                int cy = y + r * (cardH + gap);
                RpgUi.drawBeveledPanel(g, cx, cy, cardW, cardH, RpgUi.BG_SURFACE, npc.badgeColor);
                RpgUi.drawNpcPortrait(g, cx + 6, cy + 6, 38, 38, mouseX, mouseY, npc.npcId, npc.skinPreset, npc.badgeColor, 24, 0.72F);

                int tx = cx + 50;
                int maxTextW = cardW - 56;
                g.drawString(this.font, this.font.plainSubstrByWidth(npc.name, maxTextW), tx, cy + 7, RpgUi.INK_PRIMARY, true);
                if (!npc.role.isEmpty()) {
                    g.drawString(this.font, this.font.plainSubstrByWidth(npc.role, maxTextW), tx, cy + 17, RpgUi.INK_MUTED, false);
                }

                // Mood pill + 5-pip bond meter
                int px = tx;
                px += RpgUi.drawPill(g, this.font, px, cy + 31, npc.mood, RpgUi.BG_INSET, RpgUi.BORDER_SUBTLE, RpgUi.INK_BODY) + 5;
                int pips = Math.clamp(Math.round((npc.relationship + 2) / 2.0F), 0, 5);
                for (int p = 0; p < 5; p++) {
                    if (px + 6 > cx + cardW - 5) break;
                    int pipColor = p < pips ? (npc.relationship >= 3 ? RpgUi.SUCCESS : RpgUi.BRASS) : RpgUi.BG_INSET;
                    g.fill(px, cy + 34, px + 5, cy + 39, RpgUi.BORDER_OUTER);
                    g.fill(px + 1, cy + 35, px + 4, cy + 38, pipColor);
                    px += 6;
                }
            }
        }
        RpgUi.drawScrollbar(g, x + w - 4, y, h, scrollOffset, visRows, totalRows);
    }

    private void renderChronicle(GuiGraphics g, int x, int y, int w, int h) {
        if (chronicleLines.isEmpty()) {
            g.drawString(this.font, "Your story chronicle is just beginning.", x + 8, y + 12, RpgUi.INK_MUTED, false);
            return;
        }
        int curY = y;
        scrollOffset = Math.min(scrollOffset, Math.max(0, chronicleLines.size() - 1));
        int drawn = 0;
        for (int i = scrollOffset; i < chronicleLines.size(); i++) {
            List<FormattedCharSequence> lines = chronicleLines.get(i);
            int rowH = Math.max(18, lines.size() * 10 + 8);
            if (curY + rowH > y + h && drawn > 0) break;
            int bg = (drawn % 2 == 0) ? RpgUi.BG_SURFACE : RpgUi.BG_PANEL;
            g.fill(x, curY, x + w - 8, curY + rowH, bg);
            g.fill(x, curY + rowH - 1, x + w - 8, curY + rowH, RpgUi.BORDER_SUBTLE);
            g.drawString(this.font, "◆", x + 6, curY + 5, i == 0 ? RpgUi.BRASS_BRIGHT : RpgUi.BRASS, false);
            for (int l = 0; l < lines.size(); l++) {
                g.drawString(this.font, lines.get(l), x + 18, curY + 5 + l * 10, RpgUi.INK_BODY, false);
            }
            curY += rowH + 2;
            drawn++;
        }
        RpgUi.drawScrollbar(g, x + w - 4, y, h, scrollOffset, Math.max(1, drawn), chronicleLines.size());
    }

    @Override
    public void render(GuiGraphics g, int mouseX, int mouseY, float partialTick) {
        super.render(g, mouseX, mouseY, partialTick);
    }

    @Override
    public boolean isPauseScreen() {
        return false;
    }

    private static String optStr(JsonObject obj, String key, String fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsString() : fallback;
    }
}
