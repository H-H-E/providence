package dev.providence.story.shop;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.providence.story.Providence;
import dev.providence.story.WorldStateData;
import dev.providence.story.bridge.CapabilityDispatcher;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.econ.EconomyService;
import dev.providence.story.network.Payloads;
import net.minecraft.ChatFormatting;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.storage.LevelResource;
import net.neoforged.fml.loading.FMLPaths;
import net.neoforged.neoforge.network.PacketDistributor;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;

/**
 * Server-authoritative GUI shop catalog supporting both NPC shopkeepers and the keybind server shop.
 * Validates funds, stock caps, unlock flags, and inventory mutations strictly on the server thread.
 */
public final class ShopManager implements CapabilityHandler {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor("shop:sync_catalog", "Sync compiled shop catalog and per-player unlock flags.",
                    Map.of("playerId", "string?", "currency", "object", "shops", "array"), List.of("shop", "ui")),
            new Descriptor("shop:open_shop", "Open the GUI shop screen for a player.",
                    Map.of("playerId", "string", "shopId", "string", "actorId", "string?", "shopkeeperName", "string?"), List.of("shop", "ui"),
                    "- shop:open_shop({playerId}) — emit NOW if the player wants to buy, sell, browse, or stock up",
                    List.of("npc:shop")),
            new Descriptor("shop:set_discount", "Apply a bounded temporary price multiplier to a shop (optionally per player).",
                    Map.of("shopId", "string", "multiplier", "number", "playerId", "string?"), List.of("shop", "economy"))
    );
    private static final List<String> EVENTS = List.of("shop:transaction");

    public static final class OfferDef {
        public String id;
        public String itemId;
        public String displayName;
        public String description = "";
        public String category = "general";
        public int count = 1;
        public long buyPrice;
        public long sellPrice;
        public int maxStockPerPlayer = -1;
        public boolean unlocked = true;
    }

    public static final class ShopDef {
        public String id;
        public String title;
        public String subtitle = "";
        public String kind = "npc";
        public boolean allowSell = true;
        public double defaultSellRatio = 0.5;
        public String npcActorId = "";
        public List<String> categories = new ArrayList<>();
        public Map<String, OfferDef> offers = new LinkedHashMap<>();
    }

    private final MinecraftServer server;
    private final WorldStateData data;
    private final EconomyService econ;
    private final GseClient client;
    private final ZoneManager zones;
    private final String defaultServerShopId;
    private final Map<String, ShopDef> globalShops = new LinkedHashMap<>();
    private final Map<UUID, Map<String, ShopDef>> playerShops = new HashMap<>();

    public ShopManager(
            MinecraftServer server,
            WorldStateData data,
            EconomyService econ,
            GseClient client,
            ZoneManager zones,
            String defaultServerShopId
    ) {
        this.server = server;
        this.data = data;
        this.econ = econ;
        this.client = client;
        this.zones = zones;
        this.defaultServerShopId = (defaultServerShopId == null || defaultServerShopId.isBlank()) ? "server_shop" : defaultServerShopId;
        if (!loadFromDisk()) {
            seedFallbackShop();
        }
    }

    public String defaultServerShopId() {
        return defaultServerShopId;
    }

    public boolean loadFromDisk() {
        Path worldFile = server.getWorldPath(LevelResource.ROOT).resolve("serverconfig").resolve("providence-shops.json");
        Path globalFile = FMLPaths.CONFIGDIR.get().resolve("providence-shops.json");
        Path target = Files.isRegularFile(worldFile) ? worldFile : (Files.isRegularFile(globalFile) ? globalFile : null);
        if (target == null) return false;
        try {
            JsonObject obj = JsonParser.parseString(Files.readString(target)).getAsJsonObject();
            ingestCatalog(null, obj);
            Providence.LOG.info("Loaded {} shop(s) from {}", globalShops.size(), target);
            return true;
        } catch (IOException | RuntimeException ex) {
            Providence.LOG.warn("Failed to read shop catalog from {}: {}", target, ex.getMessage());
            return false;
        }
    }

    private void seedFallbackShop() {
        ShopDef s = new ShopDef();
        s.id = defaultServerShopId;
        s.title = "Providence Supply";
        s.subtitle = "Standard provisions";
        s.kind = "server";
        s.categories.addAll(List.of("supplies", "tools"));
        s.offers.put("bread", offer("bread", "minecraft:bread", "Bread", "supplies", 4, 40, 15));
        s.offers.put("torch", offer("torch", "minecraft:torch", "Torches", "supplies", 16, 60, 20));
        s.offers.put("apple", offer("apple", "minecraft:apple", "Apples", "supplies", 4, 50, 20));
        s.offers.put("iron_pick", offer("iron_pick", "minecraft:iron_pickaxe", "Iron Pickaxe", "tools", 1, 250, 100));
        globalShops.put(s.id, s);
    }

    private static OfferDef offer(String id, String itemId, String name, String cat, int count, long buy, long sell) {
        OfferDef o = new OfferDef();
        o.id = id;
        o.itemId = itemId;
        o.displayName = name;
        o.category = cat;
        o.count = count;
        o.buyPrice = buy;
        o.sellPrice = sell;
        o.unlocked = true;
        return o;
    }

    private void ingestCatalog(UUID playerId, JsonObject root) {
        if (!root.has("shops") || !root.get("shops").isJsonArray()) return;
        Map<String, ShopDef> target = playerId == null
                ? globalShops
                : playerShops.computeIfAbsent(playerId, ignored -> new LinkedHashMap<>());
        target.clear();
        for (JsonElement el : root.getAsJsonArray("shops")) {
            if (!el.isJsonObject()) continue;
            JsonObject so = el.getAsJsonObject();
            ShopDef s = new ShopDef();
            s.id = so.get("id").getAsString();
            s.title = so.has("title") ? so.get("title").getAsString() : s.id;
            s.subtitle = so.has("subtitle") ? so.get("subtitle").getAsString() : "";
            s.kind = so.has("kind") ? so.get("kind").getAsString() : "npc";
            s.allowSell = !so.has("allowSell") || so.get("allowSell").getAsBoolean();
            s.defaultSellRatio = so.has("defaultSellRatio") ? so.get("defaultSellRatio").getAsDouble() : 0.5;
            s.npcActorId = so.has("npcActorId") ? so.get("npcActorId").getAsString() : "";
            if (so.has("categories") && so.get("categories").isJsonArray()) {
                for (JsonElement c : so.getAsJsonArray("categories")) s.categories.add(c.getAsString());
            }
            if (so.has("items") && so.get("items").isJsonArray()) {
                for (JsonElement ie : so.getAsJsonArray("items")) {
                    if (!ie.isJsonObject()) continue;
                    JsonObject io = ie.getAsJsonObject();
                    OfferDef o = new OfferDef();
                    o.id = io.get("id").getAsString();
                    o.itemId = io.get("itemId").getAsString();
                    o.displayName = io.has("displayName") ? io.get("displayName").getAsString() : o.itemId;
                    o.description = io.has("description") ? io.get("description").getAsString() : "";
                    o.category = io.has("category") ? io.get("category").getAsString() : "general";
                    o.count = io.has("count") ? Math.clamp(io.get("count").getAsInt(), 1, 64) : 1;
                    o.buyPrice = io.has("buyPrice") ? Math.max(0L, io.get("buyPrice").getAsLong()) : 0L;
                    o.sellPrice = io.has("sellPrice") ? Math.max(0L, io.get("sellPrice").getAsLong())
                            : (long) Math.floor(o.buyPrice * s.defaultSellRatio);
                    o.maxStockPerPlayer = io.has("maxStockPerPlayer") ? io.get("maxStockPerPlayer").getAsInt() : -1;
                    o.unlocked = !io.has("unlocked") || io.get("unlocked").getAsBoolean();
                    s.offers.put(o.id, o);
                }
            }
            target.put(s.id, s);
        }
        if (playerId == null && globalShops.isEmpty()) seedFallbackShop();
    }

    public ShopDef resolveShop(UUID playerId, String shopId) {
        String id = (shopId == null || shopId.isBlank()) ? defaultServerShopId : shopId;
        Map<String, ShopDef> personal = playerShops.get(playerId);
        if (personal != null && personal.containsKey(id)) return personal.get(id);
        return globalShops.get(id);
    }

    public double multiplierFor(String shopId) {
        return data.state.shopMultipliers.getOrDefault(shopId, 1.0);
    }

    /** Per-player override wins over the shop-wide multiplier; falls back to the global value. */
    public double multiplierFor(ServerPlayer player, String shopId) {
        if (player != null) {
            Map<String, Double> overrides = data.state.playerShopMultipliers.get(player.getUUID().toString());
            if (overrides != null) {
                Double value = overrides.get(shopId);
                if (value != null) return value;
            }
        }
        return multiplierFor(shopId);
    }

    private String stockKey(UUID playerId, String shopId, String offerId) {
        return playerId + "/" + shopId + "/" + offerId;
    }

    public int purchasedCount(UUID playerId, String shopId, String offerId) {
        return data.state.shopPurchases.getOrDefault(stockKey(playerId, shopId, offerId), 0);
    }

    public JsonObject buildShopView(ServerPlayer player, ShopDef shop, String actorId, String shopkeeperName, String statusMsg, boolean statusOk) {
        double mult = multiplierFor(player, shop.id);
        JsonObject root = new JsonObject();
        root.addProperty("shopId", shop.id);
        root.addProperty("title", shop.title);
        root.addProperty("subtitle", shopkeeperName != null && !shopkeeperName.isBlank() ? shopkeeperName : shop.subtitle);
        root.addProperty("actorId", actorId == null ? shop.npcActorId : actorId);
        root.addProperty("allowSell", shop.allowSell);
        root.addProperty("balance", econ.getBalance(player));
        root.addProperty("currencyName", econ.currencyName());
        root.addProperty("currencySymbol", econ.currencySymbol());
        root.addProperty("providerId", econ.providerId());
        root.addProperty("multiplier", mult);
        if (statusMsg != null && !statusMsg.isBlank()) {
            root.addProperty("statusMessage", statusMsg);
            root.addProperty("statusOk", statusOk);
        }

        JsonArray cats = new JsonArray();
        for (String c : shop.categories) cats.add(c);
        root.add("categories", cats);

        JsonArray items = new JsonArray();
        for (OfferDef o : shop.offers.values()) {
            JsonObject io = new JsonObject();
            io.addProperty("id", o.id);
            io.addProperty("itemId", o.itemId);
            io.addProperty("displayName", o.displayName);
            io.addProperty("description", o.description);
            io.addProperty("category", o.category);
            io.addProperty("count", o.count);
            io.addProperty("buyPrice", Math.max(0L, Math.round(o.buyPrice * mult)));
            io.addProperty("sellPrice", Math.max(0L, o.sellPrice));
            io.addProperty("unlocked", o.unlocked);
            int bought = purchasedCount(player.getUUID(), shop.id, o.id);
            io.addProperty("remainingStock", o.maxStockPerPlayer >= 0 ? Math.max(0, o.maxStockPerPlayer - bought) : -1);
            items.add(io);
        }
        root.add("items", items);
        return root;
    }

    public boolean openShop(ServerPlayer player, String shopId, String actorId, String shopkeeperName) {
        return openShopWithStatus(player, shopId, actorId, shopkeeperName, null, true);
    }

    public boolean openShopWithStatus(ServerPlayer player, String shopId, String actorId, String shopkeeperName, String statusMsg, boolean statusOk) {
        ShopDef shop = resolveShop(player.getUUID(), shopId);
        if (shop == null) {
            player.sendSystemMessage(Component.literal("✦ Shop not found: " + shopId).withStyle(ChatFormatting.RED));
            return false;
        }
        JsonObject view = buildShopView(player, shop, actorId, shopkeeperName, statusMsg, statusOk);
        if (CapabilityDispatcher.canSend(player, Payloads.OpenShopPayload.TYPE)) {
            PacketDistributor.sendToPlayer(player, new Payloads.OpenShopPayload(view.toString()));
        } else {
            player.sendSystemMessage(Component.literal("✦ " + shop.title + " • Balance: "
                    + econ.currencySymbol() + econ.getBalance(player) + " (" + econ.providerId() + ")").withStyle(ChatFormatting.GOLD));
        }
        return true;
    }

    public record TxResult(boolean ok, String message, long totalPrice) {}

    public TxResult executeTransaction(ServerPlayer player, String shopId, String offerId, String action, int quantity) {
        ShopDef shop = resolveShop(player.getUUID(), shopId);
        if (shop == null) return new TxResult(false, "Shop unavailable.", 0L);
        OfferDef offer = shop.offers.get(offerId);
        if (offer == null) return new TxResult(false, "Offer not found.", 0L);
        if (!offer.unlocked) return new TxResult(false, "Offer is locked behind story progression.", 0L);

        int qty = Math.clamp(quantity, 1, 64);
        ResourceLocation rl = ResourceLocation.tryParse(offer.itemId);
        if (rl == null || !BuiltInRegistries.ITEM.containsKey(rl)) {
            return new TxResult(false, "Item not installed: " + offer.itemId, 0L);
        }
        Item item = BuiltInRegistries.ITEM.get(rl);
        int totalItems = offer.count * qty;
        double mult = multiplierFor(player, shop.id);

        if ("sell".equalsIgnoreCase(action)) {
            if (!shop.allowSell || offer.sellPrice <= 0L) {
                return new TxResult(false, "This shop does not buy that item.", 0L);
            }
            if (countInventory(player, item) < totalItems) {
                return new TxResult(false, "Need " + totalItems + "x " + offer.displayName + " to sell.", 0L);
            }
            long totalEarned = offer.sellPrice * qty;
            removeInventory(player, item, totalItems);
            econ.deposit(player, totalEarned, "shop_sell:" + shop.id);
            emitTx(player, shop, offer, "sell", qty, totalEarned);
            String msg = "Sold " + totalItems + "x " + offer.displayName + " for " + econ.currencySymbol() + totalEarned;
            openShopWithStatus(player, shop.id, shop.npcActorId, null, msg, true);
            return new TxResult(true, msg, totalEarned);
        }

        // Default: BUY
        if (offer.maxStockPerPlayer >= 0) {
            int bought = purchasedCount(player.getUUID(), shop.id, offer.id);
            if (bought + qty > offer.maxStockPerPlayer) {
                String msg = "Out of stock (" + Math.max(0, offer.maxStockPerPlayer - bought) + " left).";
                openShopWithStatus(player, shop.id, shop.npcActorId, null, msg, false);
                return new TxResult(false, msg, 0L);
            }
        }
        long unitPrice = Math.max(0L, Math.round(offer.buyPrice * mult));
        long totalCost = unitPrice * qty;
        if (!econ.withdraw(player, totalCost, "shop_buy:" + shop.id)) {
            String msg = "Not enough " + econ.currencyName() + " (need " + econ.currencySymbol() + totalCost + ").";
            openShopWithStatus(player, shop.id, shop.npcActorId, null, msg, false);
            return new TxResult(false, msg, totalCost);
        }

        int remaining = totalItems;
        int maxStack = Math.max(1, item.getDefaultMaxStackSize());
        while (remaining > 0) {
            int batch = Math.min(remaining, maxStack);
            ItemStack stack = new ItemStack(item, batch);
            if (!player.getInventory().add(stack)) {
                player.drop(stack, false);
            }
            remaining -= batch;
        }
        player.getInventory().setChanged();

        if (offer.maxStockPerPlayer >= 0) {
            String key = stockKey(player.getUUID(), shop.id, offer.id);
            data.state.shopPurchases.put(key, purchasedCount(player.getUUID(), shop.id, offer.id) + qty);
            data.setDirty();
        }
        emitTx(player, shop, offer, "buy", qty, totalCost);
        String msg = "Bought " + totalItems + "x " + offer.displayName + " for " + econ.currencySymbol() + totalCost;
        openShopWithStatus(player, shop.id, shop.npcActorId, null, msg, true);
        return new TxResult(true, msg, totalCost);
    }

    private void emitTx(ServerPlayer player, ShopDef shop, OfferDef offer, String action, int qty, long totalPrice) {
        JsonObject payload = new JsonObject();
        payload.addProperty("shopId", shop.id);
        payload.addProperty("offerId", offer.id);
        payload.addProperty("itemId", offer.itemId);
        payload.addProperty("action", action);
        payload.addProperty("quantity", qty);
        payload.addProperty("totalPrice", totalPrice);
        payload.addProperty("provider", econ.providerId());
        if (shop.npcActorId != null && !shop.npcActorId.isBlank()) payload.addProperty("actorId", shop.npcActorId);
        client.sendEvent("shop:transaction", player.getUUID().toString(), player.getGameProfile().getName(),
                zones.zoneAt(player), shop.npcActorId.isBlank() ? null : shop.npcActorId, List.of(), payload);
    }

    private static int countInventory(ServerPlayer player, Item item) {
        int total = 0;
        for (int i = 0; i < player.getInventory().getContainerSize(); i++) {
            ItemStack s = player.getInventory().getItem(i);
            if (!s.isEmpty() && s.is(item)) total += s.getCount();
        }
        return total;
    }

    private static void removeInventory(ServerPlayer player, Item item, int amount) {
        int left = amount;
        for (int i = 0; i < player.getInventory().getContainerSize() && left > 0; i++) {
            ItemStack s = player.getInventory().getItem(i);
            if (!s.isEmpty() && s.is(item)) {
                int take = Math.min(left, s.getCount());
                s.shrink(take);
                left -= take;
            }
        }
        player.getInventory().setChanged();
    }

    @Override public List<Descriptor> descriptors() { return DESCRIPTORS; }
    @Override public List<String> eventTypes() { return EVENTS; }
    @Override public boolean supports(String capabilityId) { return capabilityId.startsWith("shop:"); }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        return switch (capabilityId) {
            case "shop:sync_catalog" -> {
                UUID pid = null;
                if (params.has("playerId")) {
                    try { pid = UUID.fromString(params.get("playerId").getAsString()); } catch (IllegalArgumentException ignored) {}
                }
                ingestCatalog(pid, params);
                JsonObject res = new JsonObject();
                res.addProperty("syncedShops", pid == null ? globalShops.size() : playerShops.getOrDefault(pid, Map.of()).size());
                yield CommandResult.success(res);
            }
            case "shop:open_shop" -> {
                if (!params.has("playerId")) yield CommandResult.failure("Missing playerId");
                ServerPlayer p;
                try { p = server.getPlayerList().getPlayer(UUID.fromString(params.get("playerId").getAsString())); }
                catch (IllegalArgumentException ex) { yield CommandResult.failure("Invalid playerId"); }
                if (p == null) yield CommandResult.failure("Player offline");
                String shopId = params.has("shopId") ? params.get("shopId").getAsString() : defaultServerShopId;
                String actorId = params.has("actorId") ? params.get("actorId").getAsString() : "";
                String name = params.has("shopkeeperName") ? params.get("shopkeeperName").getAsString() : null;
                yield openShop(p, shopId, actorId, name)
                        ? CommandResult.success(new JsonObject())
                        : CommandResult.failure("Unknown shopId: " + shopId);
            }
            case "shop:set_discount" -> {
                String shopId = params.has("shopId") ? params.get("shopId").getAsString() : defaultServerShopId;
                double mult = params.has("multiplier") ? Math.clamp(params.get("multiplier").getAsDouble(), 0.75, 1.5) : 1.0;
                JsonObject res = new JsonObject();
                res.addProperty("shopId", shopId);
                res.addProperty("multiplier", mult);
                if (params.has("playerId") && !params.get("playerId").isJsonNull()
                        && !params.get("playerId").getAsString().isBlank()) {
                    UUID pid;
                    try {
                        pid = UUID.fromString(params.get("playerId").getAsString());
                    } catch (IllegalArgumentException ex) {
                        yield CommandResult.failure("Invalid playerId");
                    }
                    Map<String, Double> overrides = data.state.playerShopMultipliers
                            .computeIfAbsent(pid.toString(), ignored -> new LinkedHashMap<>());
                    if (Math.abs(mult - 1.0) < 1e-9) {
                        overrides.remove(shopId);
                        if (overrides.isEmpty()) data.state.playerShopMultipliers.remove(pid.toString());
                    } else {
                        overrides.put(shopId, mult);
                    }
                    res.addProperty("playerId", pid.toString());
                } else {
                    data.state.shopMultipliers.put(shopId, mult);
                }
                data.setDirty();
                yield CommandResult.success(res);
            }
            default -> CommandResult.failure("Unknown shop capability: " + capabilityId);
        };
    }
}
