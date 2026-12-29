package dev.providence;

import com.google.gson.*;
import com.mojang.authlib.GameProfile;
import dev.providence.npc.StoryNpcEntity;
import io.netty.channel.embedded.EmbeddedChannel;
import net.minecraft.core.BlockPos;
import net.minecraft.gametest.framework.*;
import net.minecraft.network.Connection;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraft.server.level.ClientInformation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.CommonListenerCookie;
import net.minecraft.world.level.GameType;
import net.neoforged.fml.ModList;
import net.neoforged.neoforge.gametest.GameTestHolder;
import net.neoforged.neoforge.gametest.PrefixGameTestTemplate;
import net.neoforged.neoforge.network.registration.NetworkRegistry;

import java.io.*;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Headless NeoForge GameTest verifying the GSE v1 WebSocket handshake, zone persistence,
 * StoryNpcEntity spawning, dialogue + overhearing flow, and optional Cobblemon 1.8.4
 * capabilities. Excluded from the published jar.
 */
@GameTestHolder("providence")
@PrefixGameTestTemplate(false)
public final class GseGameTest {
    private static final List<String> REQUIRED_CORE_CAPS = List.of(
            "core:npc_spawn", "core:dialogue_open", "core:overhear_notify", "core:journal_sync",
            "core:waypoint_set", "core:waypoint_clear",
            "core:map_apply_settings", "econ:get_balance", "econ:grant_currency", "econ:charge_currency",
            "shop:sync_catalog", "shop:open_shop", "shop:set_discount"
    );
    private static final List<String> REQUIRED_COBBLE_CAPS = List.of(
            "cobblemon:spawn_pokemon",
            "cobblemon:apply_spawn_rules",
            "cobblemon:start_trainer_battle",
            "cobblemon:inspect_party",
            "cobblemon:heal_party",
            "cobblemon:give_pokemon",
            "cobblemon:give_item"
    );

    private GseGameTest() {}

    private static ServerPlayer connect(ServerLevel level, String name, BlockPos pos) {
        GameProfile profile = new GameProfile(UUID.randomUUID(), name);
        ServerPlayer player = new ServerPlayer(level.getServer(), level, profile, ClientInformation.createDefault());
        Connection connection = new Connection(PacketFlow.SERVERBOUND);
        new EmbeddedChannel(connection);
        NetworkRegistry.configureMockConnection(connection);
        level.getServer().getPlayerList().placeNewPlayer(connection, player, CommonListenerCookie.createInitial(profile, false));
        player.setGameMode(GameType.SURVIVAL);
        player.moveTo(pos.getX() + 0.5, pos.getY(), pos.getZ() + 0.5);
        return player;
    }

    @GameTest(template = "council", timeoutTicks = 240)
    public static void gseAdapterEndToEnd(GameTestHelper h) {
        boolean requireCobble = Boolean.getBoolean("providence.requireCobblemon");
        boolean cobbleLoaded = ModList.get().isLoaded("cobblemon");
        if (requireCobble) h.assertTrue(cobbleLoaded, "Cobblemon mod must be loaded for cobblemon profile");

        ServerLevel level = h.getLevel();
        BlockPos origin = h.absolutePos(new BlockPos(2, 2, 2));
        ServerPlayer ash = connect(level, "Ash", origin);
        ServerPlayer maya = connect(level, "Maya", origin.offset(2, 0, 0));

        // 1) Define a manual zone through the real command handler
        ash.server.getCommands().performPrefixedCommand(
                ash.createCommandSourceStack().withPermission(2),
                "pv admin zone define test_hub 16"
        );
        h.assertTrue(WorldStateData.get(level.getServer()).state.zones.containsKey("test_hub"),
                "Admin zone command did not persist test_hub");

        // 2) Start in-JVM loopback RFC 6455 WebSocket server
        LoopbackGseServer ws;
        try {
            ws = new LoopbackGseServer();
        } catch (IOException ex) {
            throw new AssertionError("Failed to start loopback WebSocket server: " + ex.getMessage(), ex);
        }

        Providence.reconnectForUrl(level.getServer(), "ws://127.0.0.1:" + ws.port + "/ws");

        AtomicInteger stage = new AtomicInteger(0);
        AtomicBoolean cleanedUp = new AtomicBoolean(false);
        Runnable cleanup = () -> {
            if (cleanedUp.compareAndSet(false, true)) {
                ws.close();
                level.getServer().getPlayerList().remove(ash);
                level.getServer().getPlayerList().remove(maya);
            }
        };

        Runnable waitBriefly = () -> {
            try { Thread.sleep(20); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        };

        AtomicInteger ticks = new AtomicInteger(0);
        h.onEachTick(() -> {
            int tick = ticks.incrementAndGet();
            if (stage.get() != 99 && tick > 210) {
                cleanup.run();
                h.fail("Timed out at stage=" + stage.get()
                        + " connected=" + Providence.runtime().client.isConnected()
                        + " hello=" + ws.helloReceived.get()
                        + " acks=" + ws.acks.keySet());
                return;
            }
            try {
                switch (stage.get()) {
                    case 0 -> {
                        if (!ws.helloReceived.get()) { waitBriefly.run(); return; }
                        // Verify capabilities advertised in hello
                        for (String cap : REQUIRED_CORE_CAPS) {
                            h.assertTrue(ws.advertisedCaps.contains(cap), "Missing core capability: " + cap);
                        }
                        if (requireCobble) {
                            for (String cap : REQUIRED_COBBLE_CAPS) {
                                h.assertTrue(ws.advertisedCaps.contains(cap), "Missing cobblemon capability: " + cap);
                            }
                        }
                        // 2b) Apply map settings (sphere + box zone), sync shop catalog, and test economy + shop buy/sell
                        JsonObject mapParams = new JsonObject();
                        JsonArray zonesArr = new JsonArray();
                        JsonObject safeBox = new JsonObject();
                        safeBox.addProperty("id", "safe_box");
                        safeBox.addProperty("name", "Safe Box");
                        safeBox.addProperty("dimension", level.dimension().location().toString());
                        BlockPos safeCenter = origin.offset(30, 0, 0);
                        JsonObject boxShape = new JsonObject();
                        boxShape.addProperty("kind", "box");
                        boxShape.addProperty("minX", safeCenter.getX() - 4);
                        boxShape.addProperty("minY", safeCenter.getY() - 2);
                        boxShape.addProperty("minZ", safeCenter.getZ() - 4);
                        boxShape.addProperty("maxX", safeCenter.getX() + 4);
                        boxShape.addProperty("maxY", safeCenter.getY() + 4);
                        boxShape.addProperty("maxZ", safeCenter.getZ() + 4);
                        safeBox.add("shape", boxShape);
                        zonesArr.add(safeBox);
                        mapParams.add("zones", zonesArr);
                        JsonObject cobbleRules = new JsonObject();
                        cobbleRules.addProperty("enabled", true);
                        cobbleRules.addProperty("globalLevelCap", 30);
                        JsonArray ruleArr = new JsonArray();
                        JsonObject safeRule = new JsonObject();
                        safeRule.addProperty("zoneId", "safe_box");
                        safeRule.addProperty("allowWildSpawns", false);
                        ruleArr.add(safeRule);
                        cobbleRules.add("zoneRules", ruleArr);
                        mapParams.add("cobblemonSpawning", cobbleRules);
                        ws.sendCommand("cmd_map", "core:map_apply_settings", mapParams);

                        // Verify shop catalog sync
                        JsonObject catalog = new JsonObject();
                        JsonArray shopsArr = new JsonArray();
                        JsonObject serverShop = new JsonObject();
                        serverShop.addProperty("id", "server_shop");
                        serverShop.addProperty("title", "Test Mart");
                        serverShop.addProperty("kind", "server");
                        serverShop.addProperty("allowSell", true);
                        JsonArray itemsArr = new JsonArray();
                        JsonObject bread = new JsonObject();
                        bread.addProperty("id", "bread_pack");
                        bread.addProperty("itemId", "minecraft:bread");
                        bread.addProperty("displayName", "Bread");
                        bread.addProperty("category", "supplies");
                        bread.addProperty("count", 2);
                        bread.addProperty("buyPrice", 100);
                        bread.addProperty("sellPrice", 40);
                        bread.addProperty("maxStockPerPlayer", 2);
                        itemsArr.add(bread);
                        serverShop.add("items", itemsArr);
                        shopsArr.add(serverShop);
                        catalog.add("shops", shopsArr);
                        ws.sendCommand("cmd_shop_sync", "shop:sync_catalog", catalog);

                        JsonObject grant = new JsonObject();
                        grant.addProperty("playerId", ash.getUUID().toString());
                        grant.addProperty("amount", 300);
                        grant.addProperty("reason", "gametest");
                        ws.sendCommand("cmd_econ_grant", "econ:grant_currency", grant);

                        ws.sendWelcome();
                        JsonObject spawnParams = new JsonObject();
                        spawnParams.addProperty("actorId", "prof_rowan_maple");
                        spawnParams.addProperty("name", "Prof. Rowan Maple");
                        spawnParams.addProperty("role", "Valley Researcher");
                        spawnParams.addProperty("zoneId", "test_hub");
                        spawnParams.addProperty("movementMode", "anchored");
                        spawnParams.addProperty("skinPreset", "professor");
                        spawnParams.addProperty("badgeColor", "#34d399");
                        spawnParams.addProperty("overhearRadius", 12.0);
                        spawnParams.addProperty("protected", true);
                        spawnParams.addProperty("shopId", "server_shop");
                        spawnParams.addProperty("shopMode", "dialogue_and_shop");
                        ws.sendCommand("cmd_spawn", "core:npc_spawn", spawnParams);
                        stage.set(1);
                    }
                    case 1 -> {
                        JsonObject ack = ws.acks.get("cmd_spawn");
                        JsonObject mapAck = ws.acks.get("cmd_map");
                        JsonObject shopAck = ws.acks.get("cmd_shop_sync");
                        JsonObject grantAck = ws.acks.get("cmd_econ_grant");
                        if (ack == null || mapAck == null || shopAck == null || grantAck == null) { waitBriefly.run(); return; }
                        h.assertTrue(ack.get("ok").getAsBoolean(), "core:npc_spawn failed: " + ack);
                        h.assertTrue(mapAck.get("ok").getAsBoolean(), "core:map_apply_settings failed: " + mapAck);
                        h.assertTrue(shopAck.get("ok").getAsBoolean(), "shop:sync_catalog failed: " + shopAck);
                        h.assertTrue(grantAck.get("ok").getAsBoolean(), "econ:grant_currency failed: " + grantAck);
                        h.assertTrue(WorldStateData.get(level.getServer()).state.zones.containsKey("safe_box"), "safe_box zone missing");
                        h.assertTrue("safe_box".equals(Providence.runtime().zones.zoneAt(level, origin.offset(30, 0, 0))), "box zone containment check failed");
                        h.assertTrue("test_hub".equals(Providence.runtime().zones.zoneAt(level, origin)), "sphere zone containment check failed");

                        // Verify economy provider selection
                        String expectedEcon = requireCobble ? "cobbledollars" : "builtin";
                        h.assertTrue(expectedEcon.equals(Providence.runtime().economy.providerId()),
                                "Expected economy=" + expectedEcon + " got " + Providence.runtime().economy.providerId());

                        // Verify Shop Buy, Stock Cap, and Sell
                        long balBeforeBuy = Providence.runtime().economy.getBalance(ash);
                        var buyOk = Providence.runtime().shops.executeTransaction(ash, "server_shop", "bread_pack", "buy", 1);
                        h.assertTrue(buyOk.ok(), "Shop buy failed: " + buyOk.message());
                        h.assertTrue(Providence.runtime().economy.getBalance(ash) == balBeforeBuy - 100, "Balance did not decrease by 100 after buy");

                        var buyOverStock = Providence.runtime().shops.executeTransaction(ash, "server_shop", "bread_pack", "buy", 2);
                        h.assertTrue(!buyOverStock.ok(), "Expected stock cap rejection");

                        var sellOk = Providence.runtime().shops.executeTransaction(ash, "server_shop", "bread_pack", "sell", 1);
                        h.assertTrue(sellOk.ok(), "Shop sell failed: " + sellOk.message());
                        h.assertTrue(Providence.runtime().economy.getBalance(ash) == balBeforeBuy - 60, "Balance did not increase by 40 after sell");

                        // Verify /pv admin map export writes providence-map.json
                        ash.server.getCommands().performPrefixedCommand(
                                ash.createCommandSourceStack().withPermission(2),
                                "pv admin map export"
                        );
                        java.nio.file.Path exportedMap = Providence.runtime().mapSettings.defaultWorldConfigPath();
                        h.assertTrue(java.nio.file.Files.isRegularFile(exportedMap),
                                "Expected exported providence-map.json on disk");
                        try {
                            java.nio.file.Files.deleteIfExists(exportedMap);
                        } catch (IOException ignored) {}

                        StoryNpcEntity npc = Providence.runtime().npcs.find("prof_rowan_maple");
                        h.assertTrue(npc != null, "StoryNpcEntity not live after core:npc_spawn");
                        h.assertTrue("test_hub".equals(npc.zoneId()), "NPC zoneId mismatch");
                        h.assertTrue("anchored".equals(npc.movementMode()), "NPC movementMode mismatch");
                        h.assertTrue("server_shop".equals(npc.shopId()), "NPC shopId mismatch");

                        // Trigger real NPC interaction with Maya nearby
                        Providence.handleNpcInteract(ash, npc);
                        stage.set(2);
                    }
                    case 2 -> {
                        JsonObject interact = ws.lastInteract.get();
                        if (interact == null) { waitBriefly.run(); return; }
                        h.assertTrue("prof_rowan_maple".equals(interact.get("actorId").getAsString()), "Wrong interact actorId");
                        JsonArray nearby = interact.getAsJsonArray("nearbyPlayerIds");
                        boolean sawMaya = false;
                        for (JsonElement el : nearby) {
                            if (maya.getUUID().toString().equals(el.getAsString())) sawMaya = true;
                        }
                        h.assertTrue(sawMaya, "Expected Maya in nearbyPlayerIds for overhearing");

                        JsonObject dlg = new JsonObject();
                        dlg.addProperty("playerId", ash.getUUID().toString());
                        dlg.addProperty("actorId", "prof_rowan_maple");
                        dlg.addProperty("npcName", "Prof. Rowan Maple");
                        dlg.addProperty("text", "Welcome to Amber Vale!");
                        dlg.add("choices", new JsonArray());
                        ws.sendCommand("cmd_dlg", "core:dialogue_open", dlg);

                        JsonObject ov = new JsonObject();
                        JsonArray listeners = new JsonArray();
                        listeners.add(maya.getUUID().toString());
                        ov.add("playerIds", listeners);
                        ov.addProperty("actorId", "prof_rowan_maple");
                        ov.addProperty("npcName", "Prof. Rowan Maple");
                        ov.addProperty("excerpt", "Welcome to Amber Vale!");
                        ws.sendCommand("cmd_ov", "core:overhear_notify", ov);

                        JsonObject journal = new JsonObject();
                        journal.addProperty("playerId", ash.getUUID().toString());
                        journal.addProperty("storyTitle", "GameTest Story");
                        journal.addProperty("act", 1);
                        JsonArray objs = new JsonArray();
                        JsonObject obj = new JsonObject();
                        obj.addProperty("id", "meet_prof");
                        obj.addProperty("title", "Visit Prof. Rowan Maple");
                        obj.addProperty("description", "Speak with Prof. Rowan Maple.");
                        obj.addProperty("zoneId", "test_hub");
                        obj.addProperty("actorId", "prof_rowan_maple");
                        objs.add(obj);
                        journal.add("objectives", objs);
                        ws.sendCommand("cmd_journal", "core:journal_sync", journal);

                        JsonObject wpSet = new JsonObject();
                        wpSet.addProperty("playerId", ash.getUUID().toString());
                        wpSet.addProperty("zoneId", "safe_box");
                        wpSet.addProperty("label", "Custom Safe Box");
                        ws.sendCommand("cmd_wp_set", "core:waypoint_set", wpSet);
                        stage.set(3);
                    }
                    case 3 -> {
                        if (!ws.acks.containsKey("cmd_dlg") || !ws.acks.containsKey("cmd_ov")
                                || !ws.acks.containsKey("cmd_journal") || !ws.acks.containsKey("cmd_wp_set")) {
                            waitBriefly.run();
                            return;
                        }
                        h.assertTrue(ws.acks.get("cmd_dlg").get("ok").getAsBoolean(), "core:dialogue_open failed");
                        h.assertTrue(ws.acks.get("cmd_ov").get("ok").getAsBoolean(), "core:overhear_notify failed");
                        h.assertTrue(ws.acks.get("cmd_journal").get("ok").getAsBoolean(), "core:journal_sync failed");
                        h.assertTrue(ws.acks.get("cmd_wp_set").get("ok").getAsBoolean(), "core:waypoint_set failed");

                        String hudStr = Providence.runtime().dispatcher.lastHudFor(ash.getUUID());
                        h.assertTrue(!hudStr.isEmpty(), "Expected resolved HUD JSON after journal_sync");
                        JsonObject hud = JsonParser.parseString(hudStr).getAsJsonObject();
                        JsonArray resolvedObjs = hud.getAsJsonArray("objectives");
                        h.assertTrue(resolvedObjs.size() == 1, "Expected 1 resolved objective in HUD");
                        JsonObject primary = resolvedObjs.get(0).getAsJsonObject();
                        h.assertTrue("Visit Prof. Rowan Maple".equals(primary.get("title").getAsString()), "Unexpected primary objective title");
                        h.assertTrue(primary.get("hasCoords").getAsBoolean(), "Expected resolved coordinates on objective");
                        StoryNpcEntity prof = Providence.runtime().npcs.find("prof_rowan_maple");
                        h.assertTrue(prof != null, "Expected prof_rowan_maple live");
                        h.assertTrue(primary.get("x").getAsInt() == prof.getBlockX()
                                && primary.get("y").getAsInt() == prof.getBlockY()
                                && primary.get("z").getAsInt() == prof.getBlockZ(),
                                "Objective coords should match live NPC position");
                        h.assertTrue(hud.has("customWaypoint"), "Expected customWaypoint after core:waypoint_set");
                        JsonObject customWp = hud.getAsJsonObject("customWaypoint");
                        h.assertTrue("Custom Safe Box".equals(customWp.get("label").getAsString()), "Unexpected customWaypoint label");
                        h.assertTrue(customWp.get("hasCoords").getAsBoolean(), "Expected hasCoords on customWaypoint");

                        JsonObject wpClear = new JsonObject();
                        wpClear.addProperty("playerId", ash.getUUID().toString());
                        ws.sendCommand("cmd_wp_clear", "core:waypoint_clear", wpClear);
                        stage.set(31);
                    }
                    case 31 -> {
                        if (!ws.acks.containsKey("cmd_wp_clear")) { waitBriefly.run(); return; }
                        h.assertTrue(ws.acks.get("cmd_wp_clear").get("ok").getAsBoolean(), "core:waypoint_clear failed");
                        JsonObject hudAfterClear = JsonParser.parseString(
                                Providence.runtime().dispatcher.lastHudFor(ash.getUUID())).getAsJsonObject();
                        h.assertTrue(!hudAfterClear.has("customWaypoint"), "Expected customWaypoint cleared after core:waypoint_clear");
                        if (!requireCobble) {
                            cleanup.run();
                            Providence.LOG.info("GSE GameTest passed (cobblemon=false, economy={})", Providence.runtime().economy.providerId());
                            h.succeed();
                            stage.set(99);
                            return;
                        }
                        JsonObject give = new JsonObject();
                        give.addProperty("playerId", ash.getUUID().toString());
                        give.addProperty("species", "sprigatito");
                        give.addProperty("level", 10);
                        ws.sendCommand("cmd_give", "cobblemon:give_pokemon", give);
                        stage.set(4);
                    }
                    case 4 -> {
                        JsonObject ack = ws.acks.get("cmd_give");
                        if (ack == null) { waitBriefly.run(); return; }
                        h.assertTrue(ack.get("ok").getAsBoolean(), "cobblemon:give_pokemon failed: " + ack);
                        JsonObject pObj = new JsonObject();
                        pObj.addProperty("playerId", ash.getUUID().toString());
                        ws.sendCommand("cmd_inspect", "cobblemon:inspect_party", pObj);
                        ws.sendCommand("cmd_heal", "cobblemon:heal_party", pObj);
                        JsonObject spawn = new JsonObject();
                        spawn.addProperty("zoneId", "test_hub");
                        spawn.addProperty("species", "magnemite");
                        spawn.addProperty("level", 12);
                        spawn.addProperty("storyTag", "quarry_anomaly");
                        ws.sendCommand("cmd_mon_spawn", "cobblemon:spawn_pokemon", spawn);
                        stage.set(5);
                    }
                    case 5 -> {
                        if (!ws.acks.containsKey("cmd_inspect") || !ws.acks.containsKey("cmd_heal") || !ws.acks.containsKey("cmd_mon_spawn")) { waitBriefly.run(); return; }
                        JsonObject inspect = ws.acks.get("cmd_inspect");
                        h.assertTrue(inspect.get("ok").getAsBoolean(), "cobblemon:inspect_party failed: " + inspect);
                        h.assertTrue(inspect.getAsJsonObject("result").getAsJsonArray("party").size() >= 1,
                                "Expected >=1 party Pokemon after cobblemon:give_pokemon");
                        h.assertTrue(ws.acks.get("cmd_heal").get("ok").getAsBoolean(), "cobblemon:heal_party failed");
                        JsonObject monSpawn = ws.acks.get("cmd_mon_spawn");
                        h.assertTrue(monSpawn.get("ok").getAsBoolean(), "cobblemon:spawn_pokemon failed: " + monSpawn);
                        h.assertTrue(monSpawn.getAsJsonObject("result").has("entityUuid"), "Missing spawned entityUuid");

                        JsonObject battle = new JsonObject();
                        battle.addProperty("playerId", ash.getUUID().toString());
                        battle.addProperty("actorId", "prof_rowan_maple");
                        battle.addProperty("scalingMode", "fixed");
                        battle.addProperty("baseLevel", 8);
                        JsonArray roster = new JsonArray();
                        JsonObject slot = new JsonObject();
                        slot.addProperty("species", "rookidee");
                        slot.addProperty("level", 8);
                        roster.add(slot);
                        battle.add("roster", roster);
                        JsonObject spawnRules = new JsonObject();
                        spawnRules.addProperty("enabled", true);
                        spawnRules.addProperty("globalLevelCap", 35);
                        JsonArray rules = new JsonArray();
                        JsonObject safeRule = new JsonObject();
                        safeRule.addProperty("zoneId", "safe_box");
                        safeRule.addProperty("allowWildSpawns", false);
                        rules.add(safeRule);
                        spawnRules.add("zoneRules", rules);
                        ws.sendCommand("cmd_rules", "cobblemon:apply_spawn_rules", spawnRules);
                        ws.sendCommand("cmd_battle", "cobblemon:start_trainer_battle", battle);
                        stage.set(6);
                    }
                    case 6 -> {
                        JsonObject ack = ws.acks.get("cmd_battle");
                        JsonObject rulesAck = ws.acks.get("cmd_rules");
                        if (ack == null || rulesAck == null) { waitBriefly.run(); return; }
                        h.assertTrue(rulesAck.get("ok").getAsBoolean(), "cobblemon:apply_spawn_rules failed: " + rulesAck);
                        h.assertTrue(ack.get("ok").getAsBoolean(), "cobblemon:start_trainer_battle failed: " + ack);
                        h.assertTrue(ack.getAsJsonObject("result").has("battleId")
                                && !ack.getAsJsonObject("result").get("battleId").isJsonNull(),
                                "Expected battleId from cobblemon:start_trainer_battle");
                        cleanup.run();
                        Providence.LOG.info("GSE GameTest passed (cobblemon=true, economy={})", Providence.runtime().economy.providerId());
                        h.succeed();
                        stage.set(99);
                    }
                    default -> {}
                }
            } catch (RuntimeException | AssertionError err) {
                cleanup.run();
                throw err;
            }
        });
    }

    /** Minimal RFC 6455 loopback WebSocket server for headless GameTest verification. */
    private static final class LoopbackGseServer implements Closeable {
        final ServerSocket server;
        final int port;
        final AtomicBoolean helloReceived = new AtomicBoolean(false);
        final Set<String> advertisedCaps = ConcurrentHashMap.newKeySet();
        final Map<String, JsonObject> acks = new ConcurrentHashMap<>();
        final AtomicReference<JsonObject> lastInteract = new AtomicReference<>();
        private volatile OutputStream out;
        private volatile boolean closed;

        LoopbackGseServer() throws IOException {
            this.server = new ServerSocket(0, 5, InetAddress.getByAddress(new byte[]{127, 0, 0, 1}));
            this.port = server.getLocalPort();
            Thread t = new Thread(this::acceptLoop, "gse-gametest-ws");
            t.setDaemon(true);
            t.start();
        }

        private void acceptLoop() {
            try (Socket sock = server.accept()) {
                Providence.LOG.info("LoopbackGseServer accepted client on port {}", port);
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                OutputStream os = sock.getOutputStream();
                this.out = os;
                String key = readUpgradeKey(in);
                if (key == null) return;
                String accept = Base64.getEncoder().encodeToString(
                        MessageDigest.getInstance("SHA-1")
                                .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII))
                );
                String resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                os.write(resp.getBytes(StandardCharsets.US_ASCII));
                os.flush();

                while (!closed) {
                    String text = readTextFrame(in);
                    if (text == null) break;
                    if (text.isEmpty()) continue;
                    onMessage(JsonParser.parseString(text).getAsJsonObject());
                }
            } catch (Exception ex) {
                if (!closed) Providence.LOG.warn("LoopbackGseServer error: {}", ex.toString());
            }
        }

        private void onMessage(JsonObject obj) {
            String type = obj.has("type") ? obj.get("type").getAsString() : "";
            if ("hello".equals(type)) {
                if (obj.has("capabilities") && obj.get("capabilities").isJsonArray()) {
                    for (JsonElement el : obj.getAsJsonArray("capabilities")) {
                        advertisedCaps.add(el.getAsJsonObject().get("id").getAsString());
                    }
                }
                Providence.LOG.info("LoopbackGseServer received hello ({} caps)", advertisedCaps.size());
                helloReceived.set(true);
            } else if ("command_ack".equals(type)) {
                acks.put(obj.get("commandId").getAsString(), obj);
            } else if ("event".equals(type) && "npc.interact".equals(obj.get("eventType").getAsString())) {
                lastInteract.set(obj);
            }
        }

        void sendWelcome() {
            JsonObject w = new JsonObject();
            w.addProperty("type", "welcome");
            w.addProperty("protocolVersion", "1");
            w.addProperty("storyId", "gametest");
            w.addProperty("storyTitle", "GameTest Story");
            w.addProperty("act", 1);
            w.add("activeNodeIds", new JsonArray());
            w.add("activeCapabilities", new JsonArray());
            sendText(w.toString());
        }

        void sendCommand(String commandId, String capability, JsonObject params) {
            JsonObject c = new JsonObject();
            c.addProperty("type", "command");
            c.addProperty("commandId", commandId);
            c.addProperty("capability", capability);
            c.add("params", params);
            sendText(c.toString());
        }

        synchronized void sendText(String text) {
            OutputStream os = this.out;
            if (os == null || closed) return;
            try {
                byte[] data = text.getBytes(StandardCharsets.UTF_8);
                os.write(0x81);
                if (data.length < 126) {
                    os.write(data.length);
                } else if (data.length < 65536) {
                    os.write(126);
                    os.write((data.length >> 8) & 0xFF);
                    os.write(data.length & 0xFF);
                } else {
                    os.write(127);
                    for (int i = 7; i >= 0; i--) os.write((data.length >> (8 * i)) & 0xFF);
                }
                os.write(data);
                os.flush();
            } catch (IOException ignored) {}
        }

        private static String readUpgradeKey(InputStream in) throws IOException {
            String key = null;
            // Read byte-by-byte to avoid over-reading WebSocket frames after \r\n\r\n
            StringBuilder headers = new StringBuilder();
            int curr;
            while ((curr = in.read()) != -1) {
                headers.append((char) curr);
                if (headers.length() >= 4 && headers.substring(headers.length() - 4).equals("\r\n\r\n")) break;
            }
            for (String h : headers.toString().split("\r\n")) {
                if (h.toLowerCase(Locale.ROOT).startsWith("sec-websocket-key:")) {
                    key = h.substring(h.indexOf(':') + 1).trim();
                }
            }
            return key;
        }

        private static String readTextFrame(InputStream in) throws IOException {
            ByteArrayOutputStream assembled = new ByteArrayOutputStream();
            while (true) {
                int b1 = in.read();
                if (b1 == -1) return null;
                boolean fin = (b1 & 0x80) != 0;
                int opcode = b1 & 0x0F;
                if (opcode == 0x8) return null;
                int b2 = in.read();
                if (b2 == -1) return null;
                boolean masked = (b2 & 0x80) != 0;
                long len = b2 & 0x7F;
                if (len == 126) {
                    len = ((in.read() & 0xFF) << 8) | (in.read() & 0xFF);
                } else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | (in.read() & 0xFF);
                }
                byte[] mask = new byte[4];
                if (masked) in.readNBytes(mask, 0, 4);
                byte[] payload = in.readNBytes((int) len);
                if (masked) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
                }
                if (opcode == 0x9 || opcode == 0xA) {
                    if (assembled.size() == 0) return "";
                    continue;
                }
                assembled.write(payload);
                if (fin) break;
            }
            return assembled.toString(StandardCharsets.UTF_8);
        }

        @Override
        public void close() {
            closed = true;
            try { server.close(); } catch (IOException ignored) {}
        }
    }
}
