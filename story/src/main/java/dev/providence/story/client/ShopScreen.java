package dev.providence.story.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.providence.story.network.Payloads;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.neoforged.neoforge.network.PacketDistributor;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Tactile Pixel-RPG 3-column card-grid Shop GUI supporting NPC shopkeepers and the B-keybind
 * server shop. Features custom RpgButton controls, Buy/Sell tabs, x1/x5/x16 pills,
 * category icon tabs, recessed item slots with decorations, and hover tooltips.
 */
public final class ShopScreen extends Screen {
    private static final int[] QUANTITIES = {1, 5, 16};
    private static final int GRID_COLS = 3;
    private static final int CARD_H = 52;
    private static final int CARD_GAP = 5;

    private static final class OfferView {
        String id, itemId, displayName, description, category;
        int count, remainingStock;
        long buyPrice, sellPrice;
        boolean unlocked;
        ItemStack stack;
    }

    private String shopId = "server_shop";
    private String titleText = "Shop";
    private String subtitleText = "";
    private String currencySymbol = "₽";
    private String providerId = "builtin";
    private long balance;
    private boolean allowSell = true;
    private String statusMessage = "";
    private boolean statusOk = true;
    private final List<String> categories = new ArrayList<>();
    private final List<OfferView> allOffers = new ArrayList<>();
    private List<OfferView> cachedFiltered = List.of();
    private OfferView hoveredOffer;

    private String selectedCategory = "all";
    private String mode = "buy";
    private int quantity = 1;
    private int scrollRow;
    private int panelLeft, panelTop, panelW, panelH;
    private int cardW, gridX, gridY, gridH;

    public ShopScreen(String shopJson) {
        super(Component.literal("Shop"));
        parse(shopJson);
    }

    public void applyUpdate(String shopJson) {
        parse(shopJson);
        if (this.minecraft != null) this.rebuildWidgets();
    }

    private void parse(String raw) {
        allOffers.clear();
        categories.clear();
        categories.add("all");
        if (raw == null || raw.isBlank()) {
            refreshFiltered();
            return;
        }
        try {
            JsonObject o = JsonParser.parseString(raw).getAsJsonObject();
            shopId = o.has("shopId") ? o.get("shopId").getAsString() : shopId;
            titleText = o.has("title") ? o.get("title").getAsString() : "Shop";
            subtitleText = o.has("subtitle") ? o.get("subtitle").getAsString() : "";
            currencySymbol = o.has("currencySymbol") ? o.get("currencySymbol").getAsString() : "₽";
            providerId = o.has("providerId") ? o.get("providerId").getAsString() : "builtin";
            balance = o.has("balance") ? o.get("balance").getAsLong() : 0L;
            allowSell = !o.has("allowSell") || o.get("allowSell").getAsBoolean();
            statusMessage = o.has("statusMessage") ? o.get("statusMessage").getAsString() : "";
            statusOk = !o.has("statusOk") || o.get("statusOk").getAsBoolean();
            if (!allowSell) mode = "buy";

            if (o.has("categories") && o.get("categories").isJsonArray()) {
                for (JsonElement ce : o.getAsJsonArray("categories")) {
                    String cat = ce.getAsString();
                    if (!categories.contains(cat)) categories.add(cat);
                }
            }
            if (!categories.contains(selectedCategory)) selectedCategory = "all";

            if (o.has("items") && o.get("items").isJsonArray()) {
                JsonArray arr = o.getAsJsonArray("items");
                for (JsonElement el : arr) {
                    if (!el.isJsonObject()) continue;
                    JsonObject io = el.getAsJsonObject();
                    OfferView v = new OfferView();
                    v.id = io.get("id").getAsString();
                    v.itemId = io.get("itemId").getAsString();
                    v.displayName = io.has("displayName") ? io.get("displayName").getAsString() : v.itemId;
                    v.description = io.has("description") ? io.get("description").getAsString() : "";
                    v.category = io.has("category") ? io.get("category").getAsString() : "general";
                    v.count = io.has("count") ? io.get("count").getAsInt() : 1;
                    v.buyPrice = io.has("buyPrice") ? io.get("buyPrice").getAsLong() : 0L;
                    v.sellPrice = io.has("sellPrice") ? io.get("sellPrice").getAsLong() : 0L;
                    v.unlocked = !io.has("unlocked") || io.get("unlocked").getAsBoolean();
                    v.remainingStock = io.has("remainingStock") ? io.get("remainingStock").getAsInt() : -1;
                    ResourceLocation rl = ResourceLocation.tryParse(v.itemId);
                    if (rl != null && BuiltInRegistries.ITEM.containsKey(rl)) {
                        v.stack = new ItemStack(BuiltInRegistries.ITEM.get(rl), Math.min(64, v.count));
                    } else {
                        v.stack = new ItemStack(Items.PAPER);
                    }
                    allOffers.add(v);
                }
            }
        } catch (RuntimeException ignored) {
            statusMessage = "Unable to load shop data.";
            statusOk = false;
        }
        refreshFiltered();
    }

    private void refreshFiltered() {
        List<OfferView> out = new ArrayList<>();
        for (OfferView v : allOffers) {
            if (!"all".equals(selectedCategory) && !selectedCategory.equals(v.category)) continue;
            if ("sell".equals(mode) && v.sellPrice <= 0L) continue;
            out.add(v);
        }
        this.cachedFiltered = out;
    }

    private int visibleRows() {
        return Math.max(1, (gridH + CARD_GAP) / (CARD_H + CARD_GAP));
    }

    private int totalRows() {
        return (cachedFiltered.size() + GRID_COLS - 1) / GRID_COLS;
    }

    @Override
    protected void init() {
        panelW = Math.min(536, this.width - 20);
        panelH = Math.min(320, this.height - 20);
        panelLeft = (this.width - panelW) / 2;
        panelTop = (this.height - panelH) / 2;
        gridX = panelLeft + 12;
        gridY = panelTop + 80;
        gridH = panelH - 102;
        cardW = (panelW - 32 - CARD_GAP * (GRID_COLS - 1)) / GRID_COLS;

        // Close button top-right
        addRenderableWidget(new RpgUi.RpgButton(
                panelLeft + panelW - 56, panelTop + 9, 44, 16,
                Component.literal("Close"), RpgUi.ButtonStyle.GHOST, b -> onClose()
        ));

        // Buy / Sell tab toggles
        int ctrlY = panelTop + 34;
        addRenderableWidget(new RpgUi.RpgButton(
                panelLeft + 12, ctrlY, 48, 18, Component.literal("Buy"), RpgUi.ButtonStyle.TAB,
                b -> { mode = "buy"; scrollRow = 0; rebuildWidgets(); }
        ).selected("buy".equals(mode)));
        if (allowSell) {
            addRenderableWidget(new RpgUi.RpgButton(
                    panelLeft + 64, ctrlY, 48, 18, Component.literal("Sell"), RpgUi.ButtonStyle.TAB,
                    b -> { mode = "sell"; scrollRow = 0; rebuildWidgets(); }
            ).selected("sell".equals(mode)));
        }

        // Quantity pills (x1 / x5 / x16)
        int qx = panelLeft + panelW - 12 - QUANTITIES.length * 36;
        for (int q : QUANTITIES) {
            addRenderableWidget(new RpgUi.RpgButton(
                    qx, ctrlY, 34, 18, Component.literal("x" + q), RpgUi.ButtonStyle.NORMAL,
                    b -> { quantity = q; rebuildWidgets(); }
            ).selected(quantity == q));
            qx += 36;
        }

        // Category icon tabs (left-aligned labels leaving crisp room for 16x16 item icons)
        int catY = panelTop + 56;
        int cx = panelLeft + 12;
        for (String cat : categories) {
            int cw = Math.max(48, this.font.width(capitalize(cat)) + 28);
            if (cx + cw > panelLeft + panelW - 12) break;
            addRenderableWidget(new RpgUi.RpgButton(
                    cx, catY, cw, 18, Component.literal(capitalize(cat)), RpgUi.ButtonStyle.TAB,
                    b -> { selectedCategory = cat; scrollRow = 0; rebuildWidgets(); }
            ).selected(selectedCategory.equals(cat)).textLeftOffset(21));
            cx += cw + 4;
        }

        // Grid action buttons
        refreshFiltered();
        int visRows = visibleRows();
        scrollRow = Math.min(scrollRow, Math.max(0, totalRows() - visRows));
        for (int r = 0; r < visRows; r++) {
            for (int c = 0; c < GRID_COLS; c++) {
                int idx = (scrollRow + r) * GRID_COLS + c;
                if (idx >= cachedFiltered.size()) break;
                OfferView v = cachedFiltered.get(idx);
                int cardX = gridX + c * (cardW + CARD_GAP);
                int cardY = gridY + r * (CARD_H + CARD_GAP);
                long total = ("sell".equals(mode) ? v.sellPrice : v.buyPrice) * quantity;
                boolean outOfStock = "buy".equals(mode) && v.remainingStock >= 0 && v.remainingStock < quantity;
                boolean cantAfford = "buy".equals(mode) && balance < total;
                String label = !v.unlocked ? "Locked" : outOfStock ? "Empty" : ("sell".equals(mode) ? "Sell" : "Buy");
                RpgUi.ButtonStyle style = (!v.unlocked || outOfStock || cantAfford) ? RpgUi.ButtonStyle.NORMAL : RpgUi.ButtonStyle.ACCENT;
                RpgUi.RpgButton actionBtn = new RpgUi.RpgButton(
                        cardX + cardW - 50, cardY + CARD_H - 20, 44, 15,
                        Component.literal(label), style,
                        b -> PacketDistributor.sendToServer(new Payloads.ShopTransactionPayload(shopId, v.id, mode, quantity))
                );
                actionBtn.active = v.unlocked && !outOfStock && !cantAfford;
                addRenderableWidget(actionBtn);
            }
        }
    }

    @Override
    public boolean mouseScrolled(double mouseX, double mouseY, double scrollX, double scrollY) {
        int maxScroll = Math.max(0, totalRows() - visibleRows());
        int prev = scrollRow;
        if (scrollY > 0) scrollRow = Math.max(0, scrollRow - 1);
        else if (scrollY < 0) scrollRow = Math.min(maxScroll, scrollRow + 1);
        if (scrollRow != prev) rebuildWidgets();
        return true;
    }

    @Override
    public void renderBackground(GuiGraphics g, int mouseX, int mouseY, float partialTick) {
        this.renderTransparentBackground(g);
        RpgUi.drawBeveledPanel(g, panelLeft, panelTop, panelW, panelH, RpgUi.BG_DEEP, RpgUi.BRASS);

        // Header
        g.drawString(this.font, titleText, panelLeft + 12, panelTop + 9, RpgUi.INK_PRIMARY, true);
        if (!subtitleText.isBlank()) {
            g.drawString(this.font, subtitleText, panelLeft + 12, panelTop + 20, RpgUi.INK_MUTED, false);
        }

        // Brass-framed balance pill left of Close button + safe truncated title
        String balText = currencySymbol + " " + balance + "  [" + providerId + "]";
        int bw = this.font.width(balText) + 8;
        RpgUi.drawPill(g, this.font, panelLeft + panelW - 62 - bw, panelTop + 11, balText,
                RpgUi.BRASS_TINT, RpgUi.BRASS, RpgUi.BRASS_BRIGHT);

        g.fill(panelLeft + 10, panelTop + 76, panelLeft + panelW - 10, panelTop + 77, RpgUi.BORDER_SUBTLE);

        // Draw category tab icons (matching left-aligned button positions in init)
        int catY = panelTop + 56;
        int cx = panelLeft + 12;
        for (String cat : categories) {
            int cw = Math.max(48, this.font.width(capitalize(cat)) + 28);
            if (cx + cw > panelLeft + panelW - 12) break;
            g.renderItem(iconForCategory(cat), cx + 3, catY + 1);
            cx += cw + 4;
        }

        // 3-column offer card grid
        int visRows = visibleRows();
        if (cachedFiltered.isEmpty()) {
            RpgUi.drawBeveledPanel(g, gridX, gridY, panelW - 24, 40, RpgUi.BG_SURFACE, RpgUi.BORDER_SUBTLE);
            g.drawString(this.font, "No offers in this category.", gridX + 12, gridY + 16, RpgUi.INK_MUTED, false);
        }

        for (int r = 0; r < visRows; r++) {
            for (int c = 0; c < GRID_COLS; c++) {
                int idx = (scrollRow + r) * GRID_COLS + c;
                if (idx >= cachedFiltered.size()) break;
                OfferView v = cachedFiltered.get(idx);
                int cardX = gridX + c * (cardW + CARD_GAP);
                int cardY = gridY + r * (CARD_H + CARD_GAP);
                boolean over = mouseX >= cardX && mouseX <= cardX + cardW && mouseY >= cardY && mouseY <= cardY + CARD_H;
                if (over) hoveredOffer = v;

                int fill = !v.unlocked ? 0xCC191613 : (over ? RpgUi.BG_SURFACE_HOVER : RpgUi.BG_SURFACE);
                int topAccent = !v.unlocked ? RpgUi.BORDER_SUBTLE : (over ? RpgUi.BRASS_BRIGHT : RpgUi.BORDER_SUBTLE);
                RpgUi.drawBeveledPanel(g, cardX, cardY, cardW, CARD_H, fill, topAccent);

                // Recessed 24x24 item slot
                RpgUi.drawInsetWell(g, cardX + 6, cardY + 5, 24, 24, RpgUi.BG_INSET);
                g.renderItem(v.stack, cardX + 10, cardY + 9);
                g.renderItemDecorations(this.font, v.stack, cardX + 10, cardY + 9);

                // Name + category/stock metadata
                String name = v.count > 1 ? v.displayName + " x" + v.count : v.displayName;
                int nameMaxW = cardW - 38;
                g.drawString(this.font, this.font.plainSubstrByWidth(name, nameMaxW), cardX + 34, cardY + 6,
                        v.unlocked ? RpgUi.INK_PRIMARY : RpgUi.INK_DISABLED, false);
                String meta = v.remainingStock >= 0 ? "Stock: " + v.remainingStock : capitalize(v.category);
                g.drawString(this.font, this.font.plainSubstrByWidth(meta, nameMaxW), cardX + 34, cardY + 17, RpgUi.INK_MUTED, false);

                // Price tag bottom-left
                long total = ("sell".equals(mode) ? v.sellPrice : v.buyPrice) * quantity;
                int priceCol = "sell".equals(mode) ? RpgUi.SUCCESS : (balance >= total ? RpgUi.BRASS_BRIGHT : RpgUi.DANGER);
                g.drawString(this.font, currencySymbol + total, cardX + 7, cardY + CARD_H - 16, priceCol, true);
            }
        }

        RpgUi.drawScrollbar(g, panelLeft + panelW - 10, gridY, gridH, scrollRow, visRows, totalRows());

        // Footer status bar
        int footY = panelTop + panelH - 18;
        if (!statusMessage.isBlank()) {
            int col = statusOk ? RpgUi.SUCCESS : RpgUi.DANGER;
            int bg = statusOk ? RpgUi.SUCCESS_BG : RpgUi.DANGER_BG;
            RpgUi.drawPill(g, this.font, panelLeft + 12, footY - 2, statusMessage, bg, col, col);
        } else if (totalRows() > visRows) {
            g.drawString(this.font, "Scroll rows (" + (scrollRow + 1) + "-" + Math.min(totalRows(), scrollRow + visRows) + "/" + totalRows() + ")",
                    panelLeft + 12, footY, RpgUi.INK_MUTED, false);
        }
    }

    @Override
    public void render(GuiGraphics g, int mouseX, int mouseY, float partialTick) {
        hoveredOffer = null;
        super.render(g, mouseX, mouseY, partialTick);

        if (hoveredOffer != null) {
            List<Component> tip = new ArrayList<>();
            tip.add(Component.literal(hoveredOffer.displayName));
            if (!hoveredOffer.description.isBlank()) tip.add(Component.literal(hoveredOffer.description));
            if (!hoveredOffer.unlocked) tip.add(Component.literal("Locked — progress the story to unlock."));
            g.renderComponentTooltip(this.font, tip, mouseX, mouseY);
        }
    }

    private static ItemStack iconForCategory(String cat) {
        String lower = cat == null ? "" : cat.toLowerCase(Locale.ROOT);
        if (lower.equals("all")) return new ItemStack(Items.CHEST);
        if (lower.contains("ball")) {
            ResourceLocation rl = ResourceLocation.fromNamespaceAndPath("cobblemon", "poke_ball");
            if (BuiltInRegistries.ITEM.containsKey(rl)) return new ItemStack(BuiltInRegistries.ITEM.get(rl));
            return new ItemStack(Items.ENDER_PEARL);
        }
        if (lower.contains("heal") || lower.contains("med") || lower.contains("potion")) {
            return new ItemStack(Items.GLISTERING_MELON_SLICE);
        }
        if (lower.contains("suppl") || lower.contains("food")) return new ItemStack(Items.BREAD);
        if (lower.contains("equip") || lower.contains("gear") || lower.contains("tool")) return new ItemStack(Items.IRON_PICKAXE);
        return new ItemStack(Items.EMERALD);
    }

    @Override
    public boolean isPauseScreen() {
        return false;
    }

    private static String capitalize(String s) {
        if (s == null || s.isEmpty()) return "";
        return Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }
}
