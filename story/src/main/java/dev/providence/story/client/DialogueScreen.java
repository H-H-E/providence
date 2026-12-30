package dev.providence.story.client;

import dev.providence.story.network.Payloads;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;
import net.minecraft.util.FormattedCharSequence;
import net.neoforged.neoforge.network.PacketDistributor;
import org.lwjgl.glfw.GLFW;

import java.util.ArrayList;
import java.util.List;

/**
 * Bottom JRPG / Cobblemon-style NPC dialogue screen with live 3D bust portrait,
 * brass nameplate pill, floating right-side choice stack, and recessed reply bar.
 */
public final class DialogueScreen extends Screen {
    private static final int PANEL_MAX_W = 520;
    private static final int PANEL_H = 126;

    private Payloads.OpenDialoguePayload state;
    private EditBox inputBox;
    private final List<RpgUi.RpgButton> choiceButtons = new ArrayList<>();
    private RpgUi.RpgButton sendButton;
    private boolean waitingReply;
    private boolean closedByServer;
    private int scrollOffset;
    private List<FormattedCharSequence> cachedLines = List.of();
    private int panelLeft, panelTop, panelW, choiceX;
    private record Notice(String text, long expiresAt) {}
    private final List<Notice> notices = new ArrayList<>();

    /** Shows a short server action confirmation (grant, payment, handover) inside the dialogue panel. */
    public void pushNotice(String text) {
        if (text == null || text.isBlank()) return;
        long now = System.currentTimeMillis();
        notices.removeIf(n -> n.expiresAt() <= now);
        notices.add(new Notice(text, now + 6000L));
        while (notices.size() > 3) notices.remove(0);
    }

    public DialogueScreen(Payloads.OpenDialoguePayload initial) {
        super(Component.literal(initial.npcName()));
        this.state = initial;
        this.waitingReply = "thinking".equals(initial.tone());
    }

    public String actorId() {
        return state.actorId();
    }

    public void applyUpdate(Payloads.OpenDialoguePayload next) {
        this.state = next;
        this.waitingReply = "thinking".equals(next.tone());
        this.scrollOffset = 0;
        if (this.minecraft != null) {
            this.rebuildWidgets();
        }
    }

    public void closeFromServer() {
        this.closedByServer = true;
        if (this.minecraft != null) this.minecraft.setScreen(null);
    }

    private void rebuildCachedLines() {
        String body = (waitingReply && "...".equals(state.text())) ? "Listening..." : state.text();
        int maxW = Math.max(60, panelW - 116);
        this.cachedLines = this.font.split(Component.literal(body), maxW);
    }

    @Override
    protected void init() {
        choiceButtons.clear();
        panelW = Math.min(PANEL_MAX_W, this.width - 24);
        panelLeft = (this.width - panelW) / 2;
        panelTop = this.height - PANEL_H - 12;
        rebuildCachedLines();

        addRenderableWidget(new RpgUi.RpgButton(
                panelLeft + panelW - 24, panelTop + 7, 16, 15,
                Component.literal("✕"), RpgUi.ButtonStyle.GHOST, b -> onClose()
        ));
        if (state.shopId() != null && !state.shopId().isBlank()) {
            addRenderableWidget(new RpgUi.RpgButton(
                    panelLeft + panelW - 74, panelTop + 7, 46, 15,
                    Component.literal("Shop"), RpgUi.ButtonStyle.ACCENT,
                    b -> PacketDistributor.sendToServer(new Payloads.RequestShopPayload(state.shopId(), state.actorId()))
            ));
        }

        // Floating JRPG choice stack cleanly above the right side of the dialogue box
        int maxLabelW = 0;
        for (Payloads.ChoiceEntry choice : state.choices()) {
            maxLabelW = Math.max(maxLabelW, this.font.width(choice.label()));
        }
        int choiceW = Math.min(220, Math.max(118, maxLabelW + 24));
        choiceX = panelLeft + panelW - choiceW;
        int choiceCount = state.choices().size();
        for (int i = 0; i < choiceCount; i++) {
            Payloads.ChoiceEntry choice = state.choices().get(i);
            int rowFromBottom = choiceCount - 1 - i;
            int cy = panelTop - 35 - rowFromBottom * 22;
            if (cy < 12) continue;
            RpgUi.RpgButton btn = new RpgUi.RpgButton(
                    choiceX, cy, choiceW, 20,
                    Component.literal(choice.label()),
                    RpgUi.ButtonStyle.CHOICE,
                    b -> sendChoice(choice)
            );
            btn.active = !waitingReply;
            choiceButtons.add(addRenderableWidget(btn));
        }

        // Compact recessed free-text reply bar inside bottom-right of dialogue box
        if (state.allowFreeText()) {
            int barY = panelTop + PANEL_H - 25;
            int inputX = panelLeft + 99;
            int inputW = panelW - 168;
            inputBox = new EditBox(this.font, inputX, barY + 5, inputW, 11, Component.literal("Reply"));
            inputBox.setBordered(false);
            inputBox.setTextColor(RpgUi.INK_PRIMARY);
            inputBox.setTextColorUneditable(RpgUi.INK_DISABLED);
            inputBox.setMaxLength(240);
            addRenderableWidget(inputBox);
            setInitialFocus(inputBox);

            sendButton = addRenderableWidget(new RpgUi.RpgButton(
                    panelLeft + panelW - 62, barY, 50, 17,
                    Component.literal("Send"), RpgUi.ButtonStyle.ACCENT, b -> sendFreeText()
            ));
            sendButton.active = !waitingReply;
        } else {
            inputBox = null;
            sendButton = null;
        }
    }

    private void sendChoice(Payloads.ChoiceEntry choice) {
        if (waitingReply) return;
        waitingReply = true;
        for (RpgUi.RpgButton b : choiceButtons) b.active = false;
        if (sendButton != null) sendButton.active = false;
        PacketDistributor.sendToServer(new Payloads.DialogueReplyPayload(state.actorId(), "choice", choice.id(), choice.label()));
    }

    private void sendFreeText() {
        if (waitingReply || inputBox == null) return;
        String text = inputBox.getValue().trim();
        if (text.isEmpty()) return;
        waitingReply = true;
        inputBox.setValue("");
        for (RpgUi.RpgButton b : choiceButtons) b.active = false;
        if (sendButton != null) sendButton.active = false;
        PacketDistributor.sendToServer(new Payloads.DialogueReplyPayload(state.actorId(), "free_text", "", text));
    }

    @Override
    public boolean keyPressed(int keyCode, int scanCode, int modifiers) {
        if ((keyCode == GLFW.GLFW_KEY_ENTER || keyCode == GLFW.GLFW_KEY_KP_ENTER) && inputBox != null && inputBox.isFocused()) {
            sendFreeText();
            return true;
        }
        return super.keyPressed(keyCode, scanCode, modifiers);
    }

    @Override
    public boolean mouseScrolled(double mouseX, double mouseY, double scrollX, double scrollY) {
        int maxLines = maxVisibleLines();
        int maxScroll = Math.max(0, cachedLines.size() - maxLines);
        if (scrollY > 0) scrollOffset = Math.max(0, scrollOffset - 1);
        else if (scrollY < 0) scrollOffset = Math.min(maxScroll, scrollOffset + 1);
        return true;
    }

    private int maxVisibleLines() {
        int textTop = panelTop + 28;
        int textBottom = panelTop + PANEL_H - (state.allowFreeText() ? 30 : 12);
        return Math.max(1, (textBottom - textTop) / 11);
    }

    @Override
    public void renderBackground(GuiGraphics g, int mouseX, int mouseY, float partialTick) {
        // Subtle lower-half vignette only so the world & NPC remain clearly visible above
        g.fillGradient(0, this.height / 2, this.width, this.height, 0x00000000, 0x99080605);

        int accent = RpgUi.parseColor(state.badgeColor(), RpgUi.BRASS);
        RpgUi.drawBeveledPanel(g, panelLeft, panelTop, panelW, PANEL_H, RpgUi.BG_DEEP, accent);

        // Overlapping brass-trimmed speaker nameplate pill (never collides with floating choices)
        int nameW = this.font.width(state.npcName());
        int roleExtra = state.npcRole().isBlank() ? 0 : this.font.width(" · " + state.npcRole());
        int plateX = panelLeft + 10;
        int maxPlateW = panelW - 120;
        if (!state.choices().isEmpty()) {
            maxPlateW = Math.min(maxPlateW, Math.max(120, choiceX - plateX - 8));
        }
        int plateW = Math.min(maxPlateW, nameW + roleExtra + 18);
        int plateY = panelTop - 11;
        RpgUi.drawBeveledPanel(g, plateX, plateY, plateW, 18, RpgUi.BG_PANEL, RpgUi.BRASS);
        String headerLine = state.npcRole().isBlank() ? state.npcName() : state.npcName() + " · " + state.npcRole();
        String clippedHeader = this.font.plainSubstrByWidth(headerLine, plateW - 12);
        g.drawString(this.font, clippedHeader, plateX + 6, plateY + 5, RpgUi.INK_PRIMARY, true);

        String badgeText = waitingReply ? "thinking..." : state.tone();
        int rightReserved = (state.shopId() != null && !state.shopId().isBlank()) ? 80 : 30;
        int pillW = this.font.width(badgeText) + 8;
        int pillX = panelLeft + panelW - rightReserved - pillW;
        int pillColor = waitingReply ? RpgUi.BRASS_BRIGHT : accent;
        RpgUi.drawPill(g, this.font, pillX, panelTop + 9, badgeText, RpgUi.BG_INSET, pillColor, pillColor);

        // Left live 3D NPC portrait well
        RpgUi.drawNpcPortrait(
                g,
                panelLeft + 10,
                panelTop + 26,
                76,
                88,
                mouseX,
                mouseY,
                state.actorId(),
                state.skinPreset(),
                accent,
                44,
                0.62F
        );

        // Cached wrapped dialogue text + scrollbar
        int textX = panelLeft + 96;
        int textTop = panelTop + 28;
        int maxLines = maxVisibleLines();
        scrollOffset = Math.min(scrollOffset, Math.max(0, cachedLines.size() - maxLines));
        for (int i = 0; i < maxLines && (i + scrollOffset) < cachedLines.size(); i++) {
            g.drawString(this.font, cachedLines.get(i + scrollOffset), textX, textTop + i * 11,
                    waitingReply ? RpgUi.INK_MUTED : RpgUi.INK_BODY, false);
        }
        RpgUi.drawScrollbar(g, panelLeft + panelW - 10, textTop, maxLines * 11 - 2, scrollOffset, maxLines, cachedLines.size());

        // Recessed reply input well + subtle placeholder when empty
        if (state.allowFreeText()) {
            int barY = panelTop + PANEL_H - 25;
            RpgUi.drawInsetWell(g, panelLeft + 94, barY, panelW - 160, 17, RpgUi.BG_INSET);
            if (inputBox != null && inputBox.getValue().isEmpty()) {
                g.drawString(this.font, "Type a reply...", panelLeft + 99, barY + 5, RpgUi.INK_DISABLED, false);
            }
        }
    }

    private void renderNotices(GuiGraphics g) {
        long now = System.currentTimeMillis();
        notices.removeIf(n -> n.expiresAt() <= now);
        if (notices.isEmpty()) return;
        int maxW = Math.max(120, panelW - 20);
        if (!state.choices().isEmpty()) {
            maxW = Math.max(120, Math.min(maxW, choiceX - panelLeft - 20));
        }
        int y = panelTop - 30;
        for (int i = notices.size() - 1; i >= 0; i--) {
            if (y < 4) break;
            String clipped = this.font.plainSubstrByWidth("✦ " + notices.get(i).text(), maxW);
            int w = this.font.width(clipped);
            g.fill(panelLeft + 6, y - 1, panelLeft + 6 + w + 8, y + 10, 0xB012100E);
            g.drawString(this.font, clipped, panelLeft + 10, y, RpgUi.BRASS_BRIGHT, true);
            y -= 12;
        }
    }

    @Override
    public void render(GuiGraphics g, int mouseX, int mouseY, float partialTick) {
        super.render(g, mouseX, mouseY, partialTick);
        renderNotices(g);
    }

    @Override
    public void onClose() {
        if (!closedByServer) {
            PacketDistributor.sendToServer(new Payloads.DialogueReplyPayload(state.actorId(), "close", "", ""));
        }
        super.onClose();
    }

    @Override
    public boolean isPauseScreen() {
        return false;
    }
}
