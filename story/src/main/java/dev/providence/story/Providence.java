package dev.providence.story;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mojang.logging.LogUtils;
import dev.providence.story.bridge.CapabilityDispatcher;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.MapSettingsManager;
import dev.providence.story.bridge.PendingChoices;
import dev.providence.story.bridge.PlayerJoinAware;
import dev.providence.story.bridge.PromptChoices;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.ae2.Ae2Hook;
import dev.providence.story.compat.ars.ArsHook;
import dev.providence.story.compat.cobblemon.CobblemonHook;
import dev.providence.story.compat.fe.FeHook;
import dev.providence.story.compat.irons.IronsHook;
import dev.providence.story.compat.kubejs.KubeJsHook;
import dev.providence.story.compat.mek.MekHook;
import dev.providence.story.compat.waystones.WaystonesHook;
import dev.providence.story.econ.EconomyService;
import dev.providence.story.network.Payloads;
import dev.providence.story.npc.NpcManager;
import dev.providence.story.npc.StoryNpcEntity;
import dev.providence.story.shop.ShopManager;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.EntityType;
import net.minecraft.world.entity.MobCategory;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.ModList;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.RegisterCommandsEvent;
import net.neoforged.neoforge.event.entity.EntityAttributeCreationEvent;
import net.neoforged.neoforge.event.entity.living.LivingDeathEvent;
import net.neoforged.neoforge.event.entity.living.LivingEntityUseItemEvent;
import net.neoforged.neoforge.event.entity.player.AdvancementEvent;
import net.neoforged.neoforge.event.entity.player.CanPlayerSleepEvent;
import net.neoforged.neoforge.event.entity.player.ItemEntityPickupEvent;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.level.BlockEvent;
import net.neoforged.neoforge.event.server.ServerStartedEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import net.neoforged.neoforge.event.tick.ServerTickEvent;
import net.neoforged.neoforge.network.PacketDistributor;
import net.neoforged.neoforge.network.event.RegisterPayloadHandlersEvent;
import net.neoforged.neoforge.network.registration.PayloadRegistrar;
import net.neoforged.neoforge.registries.DeferredHolder;
import net.neoforged.neoforge.registries.DeferredRegister;
import org.slf4j.Logger;

import java.util.*;

/**
 * Providence GSE NeoForge 1.21.1 adapter.
 * Connects asynchronously to the standalone GSE sidecar over WebSocket, owns StoryNpcEntity,
 * semantic zone resolution, custom dialogue/journal payloads, and optional Cobblemon hooks.
 */
@Mod("providence_story")
public final class Providence {
    public static final String MOD_ID = "providence_story";
    public static final Logger LOG = LogUtils.getLogger();

    public static final DeferredRegister<EntityType<?>> ENTITIES =
            DeferredRegister.create(Registries.ENTITY_TYPE, MOD_ID);

    public static final DeferredHolder<EntityType<?>, EntityType<StoryNpcEntity>> STORY_NPC =
            ENTITIES.register("story_npc", () -> EntityType.Builder.of(StoryNpcEntity::new, MobCategory.MISC)
                    .sized(0.6F, 1.8F)
                    .clientTrackingRange(10)
                    .build("providence_story:story_npc"));

    private static volatile Runtime active;

    private static final int PROXIMITY_INTERVAL_TICKS = 200; // ~10s
    private static final double PROXIMITY_RADIUS = 16.0;
    private static final int PROXIMITY_WINDOW_SEC = 10;
    private static final int MAX_NEARBY_PLAYERS = 16;

    public static final class Runtime implements AutoCloseable {
        public final MinecraftServer server;
        public final Config config;
        public final WorldStateData data;
        public final ZoneManager zones;
        public final NpcManager npcs;
        public final MapSettingsManager mapSettings;
        public final EconomyService economy;
        public final ShopManager shops;
        public final CapabilityDispatcher dispatcher;
        public final GseClient client;
        public final InboundDialogueGuard inboundDialogue = new InboundDialogueGuard();
        public final boolean cobblemonLoaded;
        private final List<AutoCloseable> closeables = new ArrayList<>();
        private final List<PlayerJoinAware> joinAware = new ArrayList<>();

        Runtime(MinecraftServer server, Config config) {
            this.server = server;
            this.config = config;
            this.data = WorldStateData.get(server);
            this.zones = new ZoneManager(server, data);
            this.npcs = new NpcManager(server, data, zones);
            this.cobblemonLoaded = ModList.get().isLoaded("cobblemon");
            this.client = new GseClient(config.gseUrl(), config.authToken(), config.reconnectSeconds(), this::buildHello);
            this.dispatcher = new CapabilityDispatcher(server, zones, npcs, client::participates);
            this.mapSettings = new MapSettingsManager(server, zones, npcs);
            this.economy = new EconomyService(server, data, config, client, zones);
            this.shops = new ShopManager(server, data, economy, client, zones, config.serverShopId());

            dispatcher.addExtension(mapSettings);
            dispatcher.addExtension(economy);
            dispatcher.addExtension(shops);

            addOptionalBridge(CobblemonHook.tryInit(server, client, zones, npcs, mapSettings));
            addOptionalBridge(WaystonesHook.tryInit(server, client, zones));
            addOptionalBridge(IronsHook.tryInit(server, client, zones));
            addOptionalBridge(FeHook.tryInit(server, client, zones));
            addOptionalBridge(MekHook.tryInit(server, client, zones));
            addOptionalBridge(ArsHook.tryInit(server, client, zones));
            addOptionalBridge(Ae2Hook.tryInit(server, client, zones));
            addOptionalBridge(KubeJsHook.tryInit(server, client, zones));
            mapSettings.loadFromDisk();
        }

        private void addOptionalBridge(Optional<CapabilityHandler> bridge) {
            bridge.ifPresent(handler -> {
                dispatcher.addExtension(handler);
                if (handler instanceof AutoCloseable ac) closeables.add(ac);
                if (handler instanceof PlayerJoinAware pja) joinAware.add(pja);
            });
        }

        /** Lets optional bridges resume persisted per-player prompts after login/relog. */
        void resumePlayer(ServerPlayer player) {
            for (PlayerJoinAware pja : joinAware) {
                try {
                    pja.onPlayerJoin(player);
                } catch (RuntimeException ex) {
                    LOG.warn("Failed to resume player-bound bridge state for {}: {}", player.getUUID(), ex.toString());
                }
            }
        }

        private JsonObject buildHello() {
            JsonArray players = new JsonArray();
            for (ServerPlayer p : server.getPlayerList().getPlayers()) {
                if (!client.participates(p.getUUID().toString())) continue;
                JsonObject po = new JsonObject();
                po.addProperty("playerId", p.getUUID().toString());
                po.addProperty("name", p.getGameProfile().getName());
                String z = zones.zoneAt(p);
                if (z != null) po.addProperty("zoneId", z);
                players.add(po);
            }
            JsonObject hello = GseClient.buildHello(
                    data.state.worldId,
                    dispatcher.allDescriptors(),
                    dispatcher.allEventTypes(),
                    zones.snapshotJson(),
                    players
            );
            JsonArray mods = new JsonArray();
            ModList.get().getMods().forEach(mod -> mods.add(mod.getModId()));
            hello.add("modIds", mods);
            return hello;
        }

        void tick(int tickCount) {
            // Drain inbound GSE commands deterministically on the server thread
            for (int i = 0; i < 32; i++) {
                GseClient.InboundCommand cmd = client.pollCommand();
                if (cmd == null) break;
                CapabilityHandler.CommandResult res = dispatcher.dispatch(cmd.capability(), cmd.params());
                client.sendAck(cmd.commandId(), res.ok(), res.result(), res.error());
            }
            if (tickCount % 20 == 0) {
                if (config.enabled()) client.ensureConnected();
                for (var entry : zones.pollZoneTransitions().entrySet()) {
                    ServerPlayer p = entry.getKey();
                    JsonObject payload = new JsonObject();
                    payload.addProperty("zoneId", entry.getValue());
                    client.sendEvent("player.enter_zone", p.getUUID().toString(), p.getGameProfile().getName(),
                            entry.getValue(), null, List.of(), payload);
                }
            }
            if (tickCount % PROXIMITY_INTERVAL_TICKS == 0) {
                emitProximity();
            }
        }

        /**
         * Emits core:proximity with every unique pair of enrolled, non-spectator players in the same
         * dimension within PROXIMITY_RADIUS blocks. Pairs are normalized so uuidA < uuidB.
         * No event is sent when there are no pairs.
         */
        private void emitProximity() {
            if (!client.isConnected()) return;
            List<ServerPlayer> players = server.getPlayerList().getPlayers();
            double maxDistSq = PROXIMITY_RADIUS * PROXIMITY_RADIUS;
            JsonArray pairs = new JsonArray();
            for (int i = 0; i < players.size(); i++) {
                ServerPlayer a = players.get(i);
                if (a.isSpectator() || !client.participates(a.getUUID().toString())) continue;
                for (int j = i + 1; j < players.size(); j++) {
                    ServerPlayer b = players.get(j);
                    if (b.isSpectator() || !client.participates(b.getUUID().toString())) continue;
                    if (a.level() != b.level()) continue;
                    if (a.distanceToSqr(b) > maxDistSq) continue;
                    String ua = a.getUUID().toString();
                    String ub = b.getUUID().toString();
                    if (ua.compareTo(ub) > 0) {
                        String tmp = ua;
                        ua = ub;
                        ub = tmp;
                    }
                    JsonArray pair = new JsonArray();
                    pair.add(ua);
                    pair.add(ub);
                    pairs.add(pair);
                }
            }
            if (pairs.isEmpty()) return;
            JsonObject payload = new JsonObject();
            payload.add("pairs", pairs);
            payload.addProperty("windowSec", PROXIMITY_WINDOW_SEC);
            client.sendServerEvent("core:proximity", payload);
        }

        @Override
        public void close() {
            client.close();
            for (AutoCloseable ac : closeables) {
                try { ac.close(); } catch (Exception ignored) {}
            }
        }
    }

    public Providence(IEventBus modBus) {
        ENTITIES.register(modBus);
        modBus.addListener(this::registerAttributes);
        modBus.addListener(this::registerPayloads);
        NeoForge.EVENT_BUS.register(this);
    }

    public static Runtime runtime() {
        return active;
    }

    /** Test/runtime helper allowing GameTest to attach a loopback GSE URL cleanly. */
    public static Runtime reconnectForUrl(MinecraftServer server, String wsUrl) {
        if (active != null) active.close();
        Config loaded = Config.load();
        active = new Runtime(server, new Config(
                true, wsUrl, "", 10.0, 5,
                loaded.economyProvider(), loaded.currencyName(), loaded.currencySymbol(),
                loaded.startingBalance(), loaded.serverShopId()));
        active.client.connectNow();
        return active;
    }

    private void registerAttributes(EntityAttributeCreationEvent e) {
        e.put(STORY_NPC.get(), StoryNpcEntity.createAttributes().build());
    }

    private void registerPayloads(RegisterPayloadHandlersEvent e) {
        PayloadRegistrar reg = e.registrar("1").optional();
        reg.playToClient(Payloads.OpenDialoguePayload.TYPE, Payloads.OpenDialoguePayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> ClientBridge.onOpenDialogue(payload)));
        reg.playToClient(Payloads.CloseDialoguePayload.TYPE, Payloads.CloseDialoguePayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> ClientBridge.onCloseDialogue(payload)));
        reg.playToClient(Payloads.SyncJournalPayload.TYPE, Payloads.SyncJournalPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> ClientBridge.onSyncJournal(payload)));
        reg.playToClient(Payloads.SyncObjectivesPayload.TYPE, Payloads.SyncObjectivesPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> ClientBridge.onSyncObjectives(payload)));
        reg.playToClient(Payloads.OverhearPayload.TYPE, Payloads.OverhearPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> ClientBridge.onOverhear(payload)));
        reg.playToClient(Payloads.FeedbackPayload.TYPE, Payloads.FeedbackPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> ClientBridge.onFeedback(payload)));
        reg.playToClient(Payloads.OpenShopPayload.TYPE, Payloads.OpenShopPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> ClientBridge.onOpenShop(payload)));
        reg.playToServer(Payloads.DialogueReplyPayload.TYPE, Payloads.DialogueReplyPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> {
                    if (ctx.player() instanceof ServerPlayer sp) handleDialogueReply(sp, payload);
                }));
        reg.playToServer(Payloads.RequestJournalPayload.TYPE, Payloads.RequestJournalPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> {
                    if (ctx.player() instanceof ServerPlayer sp && active != null) {
                        String json = active.dispatcher.lastJournalFor(sp.getUUID());
                        if (!json.isEmpty() && CapabilityDispatcher.canSend(sp, Payloads.SyncJournalPayload.TYPE)) {
                            PacketDistributor.sendToPlayer(sp, new Payloads.SyncJournalPayload(json));
                        }
                    }
                }));
        reg.playToServer(Payloads.RequestShopPayload.TYPE, Payloads.RequestShopPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> {
                    if (ctx.player() instanceof ServerPlayer sp && active != null) {
                        StoryNpcEntity npc = payload.actorId().isBlank() ? null : active.npcs.find(payload.actorId());
                        active.shops.openShop(sp, payload.shopId(), payload.actorId(), npc != null ? npc.displayName() : null);
                    }
                }));
        reg.playToServer(Payloads.ShopTransactionPayload.TYPE, Payloads.ShopTransactionPayload.CODEC,
                (payload, ctx) -> ctx.enqueueWork(() -> {
                    if (ctx.player() instanceof ServerPlayer sp && active != null) {
                        active.shops.executeTransaction(sp, payload.shopId(), payload.offerId(), payload.action(), payload.quantity());
                    }
                }));
    }

    @SubscribeEvent public void onServerStarted(ServerStartedEvent e) {
        Config cfg = Config.load();
        active = new Runtime(e.getServer(), cfg);
        if (cfg.enabled()) active.client.connectNow();
        LOG.info("Providence GSE started • url={} • cobblemon={}", cfg.gseUrl(), active.cobblemonLoaded);
    }

    @SubscribeEvent public void onServerStopping(ServerStoppingEvent e) {
        if (active != null) {
            active.close();
            active = null;
        }
    }

    @SubscribeEvent public void onRegisterCommands(RegisterCommandsEvent e) {
        Commands.register(e.getDispatcher(), () -> active);
    }

    @SubscribeEvent public void onServerTick(ServerTickEvent.Post e) {
        if (active != null) active.tick(e.getServer().getTickCount());
    }

    @SubscribeEvent public void onPlayerJoin(PlayerEvent.PlayerLoggedInEvent e) {
        if (active != null && e.getEntity() instanceof ServerPlayer p) {
            // Auto-enroll every player on login so the sidecar receives their events without a command.
            active.client.enroll(p.getUUID().toString());
            active.client.sendEvent("player.join", p.getUUID().toString(), p.getGameProfile().getName(),
                    active.zones.zoneAt(p), null, List.of(), new JsonObject());
            active.resumePlayer(p);
        }
    }

    @SubscribeEvent public void onPlayerLeave(PlayerEvent.PlayerLoggedOutEvent e) {
        if (active != null && e.getEntity() instanceof ServerPlayer p) {
            active.zones.forgetPlayer(p.getUUID());
            active.client.sendEvent("player.leave", p.getUUID().toString(), p.getGameProfile().getName(),
                    null, null, List.of(), new JsonObject());
            active.client.withdraw(p.getUUID().toString());
        }
    }

    @SubscribeEvent public void onAdvancementEarned(AdvancementEvent.AdvancementEarnEvent e) {
        if (active == null || !(e.getEntity() instanceof ServerPlayer p)) return;
        var holder = e.getAdvancement();
        String id = holder.id().toString();
        String title = "";
        try {
            var display = holder.value().display();
            if (display.isPresent()) title = display.get().getTitle().getString();
        } catch (RuntimeException ignored) {
            // Hidden or background advancement: id alone is enough.
        }
        JsonObject payload = new JsonObject();
        payload.addProperty("advancementId", id);
        if (!title.isBlank()) payload.addProperty("title", title);
        active.client.sendEvent("core:advancement", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onItemCrafted(PlayerEvent.ItemCraftedEvent e) {
        if (active == null || !(e.getEntity() instanceof ServerPlayer p)) return;
        ItemStack crafted = e.getCrafting();
        if (crafted.isEmpty()) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("itemId", BuiltInRegistries.ITEM.getKey(crafted.getItem()).toString());
        payload.addProperty("count", crafted.getCount());
        active.client.sendEvent("core:item_crafted", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onItemSmelted(PlayerEvent.ItemSmeltedEvent e) {
        if (active == null || !(e.getEntity() instanceof ServerPlayer p)) return;
        ItemStack smelted = e.getSmelting();
        if (smelted.isEmpty()) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("itemId", BuiltInRegistries.ITEM.getKey(smelted.getItem()).toString());
        payload.addProperty("count", smelted.getCount());
        active.client.sendEvent("core:item_smelted", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onBlockPlaced(BlockEvent.EntityPlaceEvent e) {
        if (active == null || !(e.getEntity() instanceof ServerPlayer p)) return;
        BlockState placed = e.getPlacedBlock();
        if (placed == null || placed.isAir()) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("blockId", BuiltInRegistries.BLOCK.getKey(placed.getBlock()).toString());
        payload.addProperty("dimension", p.level().dimension().location().toString());
        active.client.sendEvent("core:block_placed", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onBlockBroken(BlockEvent.BreakEvent e) {
        if (active == null || !(e.getPlayer() instanceof ServerPlayer p)) return;
        BlockState broken = e.getState();
        if (broken.isAir()) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("blockId", BuiltInRegistries.BLOCK.getKey(broken.getBlock()).toString());
        payload.addProperty("dimension", p.level().dimension().location().toString());
        active.client.sendEvent("core:block_broken", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onEntityKilled(LivingDeathEvent e) {
        if (active == null || !(e.getSource().getEntity() instanceof ServerPlayer p)) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("entityId", BuiltInRegistries.ENTITY_TYPE.getKey(e.getEntity().getType()).toString());
        ItemStack weapon = e.getSource().getWeaponItem();
        if (weapon != null && !weapon.isEmpty()) {
            payload.addProperty("weaponItemId", BuiltInRegistries.ITEM.getKey(weapon.getItem()).toString());
        }
        active.client.sendEvent("core:entity_killed", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onItemPickedUp(ItemEntityPickupEvent.Post e) {
        if (active == null || !(e.getPlayer() instanceof ServerPlayer p)) return;
        ItemStack picked = e.getOriginalStack();
        if (picked.isEmpty()) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("itemId", BuiltInRegistries.ITEM.getKey(picked.getItem()).toString());
        payload.addProperty("count", picked.getCount());
        active.client.sendEvent("core:item_picked_up", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onItemConsumed(LivingEntityUseItemEvent.Finish e) {
        if (active == null || !(e.getEntity() instanceof ServerPlayer p)) return;
        ItemStack item = e.getItem();
        if (item.isEmpty()) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("itemId", BuiltInRegistries.ITEM.getKey(item.getItem()).toString());
        payload.addProperty("count", item.getCount());
        active.client.sendEvent("core:item_consumed", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onDimensionEntered(PlayerEvent.PlayerChangedDimensionEvent e) {
        if (active == null || !(e.getEntity() instanceof ServerPlayer p)) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("from", e.getFrom().location().toString());
        payload.addProperty("to", e.getTo().location().toString());
        active.client.sendEvent("core:dimension_entered", p.getUUID().toString(), p.getGameProfile().getName(),
                active.zones.zoneAt(p), null, List.of(), payload);
    }

    @SubscribeEvent public void onPlayerSlept(CanPlayerSleepEvent e) {
        if (active == null || e.getProblem() != null) return;
        ServerPlayer p = e.getEntity();
        String zoneId = active.zones.zoneAt(p);
        JsonObject payload = new JsonObject();
        if (zoneId != null) payload.addProperty("zoneId", zoneId);
        active.client.sendEvent("core:player_slept", p.getUUID().toString(), p.getGameProfile().getName(),
                zoneId, null, List.of(), payload);
    }

    public static void handleNpcShopOpen(ServerPlayer player, StoryNpcEntity npc) {
        Runtime rt = active;
        if (rt == null) return;
        rt.shops.openShop(player, npc.shopId(), npc.actorId(), npc.displayName());
    }

    public static void handleNpcInteract(ServerPlayer player, StoryNpcEntity npc) {
        Runtime rt = active;
        if (rt == null || npc == null) return;
        if (player.isSpectator()) return;
        if (!rt.client.participates(player.getUUID().toString())) {
            player.sendSystemMessage(Component.literal("Story is not active for you yet. Use /pvs join to enable it."));
            return;
        }
        if (!rt.client.isConnected()) {
            player.sendSystemMessage(Component.literal("✦ " + npc.displayName() + ": (GSE sidecar offline — try again soon.)"));
            return;
        }
        if (!npc.isAlive() || npc.level() != player.level()
                || npc.distanceToSqr(player) > InboundDialogueGuard.MAX_INTERACTION_DISTANCE_SQR) return;
        if (!rt.inboundDialogue.allow(player.getUUID())) {
            player.sendSystemMessage(Component.literal("Slow down — too many interactions. Try again in a moment."));
            return;
        }
        JsonObject payload = new JsonObject();
        payload.addProperty("text", "interact");
        rt.client.sendEvent("npc.interact", player.getUUID().toString(), player.getGameProfile().getName(),
                npc.zoneId(), npc.actorId(), nearbyPlayerIds(player, npc.actorId(), rt), payload);
        if (CapabilityDispatcher.canSend(player, Payloads.OpenDialoguePayload.TYPE)) {
            PacketDistributor.sendToPlayer(player, new Payloads.OpenDialoguePayload(
                    npc.actorId(),
                    npc.displayName(),
                    npc.roleTitle(),
                    npc.skinPreset(),
                    npc.badgeColor(),
                    "...",
                    "thinking",
                    false,
                    npc.shopId(),
                    List.of()
            ));
        }
    }

    private static void handleDialogueReply(ServerPlayer player, Payloads.DialogueReplyPayload reply) {
        Runtime rt = active;
        if (rt == null || reply == null) return;
        String actorId = reply.actorId();
        String kind = reply.kind();
        if (!InboundDialogueGuard.validActorId(actorId)) return;
        if (!"close".equals(kind) && !"choice".equals(kind) && !"free_text".equals(kind)) return;

        // Bridge-owned deterministic prompts (party swap / NPC trade) never reach the GSE or an LLM.
        if (PendingChoices.isPendingActor(player.getUUID(), actorId)) {
            if ("choice".equals(kind)) {
                if (!InboundDialogueGuard.validChoiceId(reply.choiceId())) return;
                PendingChoices.handleChoice(player, actorId, reply.choiceId());
            } else if ("close".equals(kind)) {
                PendingChoices.handleClose(player, actorId);
            }
            return;
        }
        // Engine-authored decision prompts (R7) are forwarded directly to the GSE.
        if (PromptChoices.isPendingActor(player.getUUID(), actorId)) {
            if ("choice".equals(kind)) {
                handlePromptChoice(player, actorId, reply.choiceId());
            } else if ("close".equals(kind)) {
                PromptChoices.handleClose(player, actorId);
            }
            return;
        }

        StoryNpcEntity source = rt.npcs.find(actorId);
        if ("close".equals(kind)) {
            if (source != null) source.removeTalker(player.getUUID().toString());
            if (player.isSpectator() || !rt.client.participates(player.getUUID().toString())) return;
            if (!rt.client.isConnected()) return;
            if (!rt.inboundDialogue.allow(player.getUUID())) return;
            rt.client.sendEvent("dialogue.close", player.getUUID().toString(), player.getGameProfile().getName(),
                    rt.zones.zoneAt(player), actorId, nearbyPlayerIds(player, actorId, rt), new JsonObject());
            return;
        }

        if (player.isSpectator() || !rt.client.participates(player.getUUID().toString())) return;
        if (source == null || !source.isAlive() || source.level() != player.level()
                || source.distanceToSqr(player) > InboundDialogueGuard.MAX_INTERACTION_DISTANCE_SQR) return;

        JsonObject payload = new JsonObject();
        String eventType;
        if ("choice".equals(kind)) {
            if (!InboundDialogueGuard.validChoiceId(reply.choiceId())) return;
            if (!InboundDialogueGuard.validFreeText(reply.text())) return;
            payload.addProperty("choiceId", reply.choiceId());
            payload.addProperty("label", reply.text());
            eventType = "dialogue.choice";
        } else {
            if (!InboundDialogueGuard.validFreeText(reply.text())) return;
            payload.addProperty("text", reply.text());
            eventType = "dialogue.free_text";
        }
        if (!rt.client.isConnected()) return;
        if (!rt.inboundDialogue.allow(player.getUUID())) return;
        rt.client.sendEvent(eventType, player.getUUID().toString(), player.getGameProfile().getName(),
                rt.zones.zoneAt(player), actorId, nearbyPlayerIds(player, actorId, rt), payload);
    }

    /** Forward a deterministic engine prompt choice to the GSE without NPC proximity checks. */
    static boolean handlePromptChoice(ServerPlayer player, String actorId, String choiceId) {
        Runtime rt = active;
        if (rt == null || player == null || actorId == null || choiceId == null) return false;
        if (!rt.client.isConnected()) return false;
        if (player.isSpectator() || !rt.client.participates(player.getUUID().toString())) return false;
        if (!InboundDialogueGuard.validChoiceId(choiceId)) return false;
        if (!PromptChoices.isPendingActor(player.getUUID(), actorId)) return false;
        if (!PromptChoices.resolve(player, actorId)) return false;
        JsonObject payload = new JsonObject();
        payload.addProperty("choiceId", choiceId);
        rt.client.sendEvent("dialogue.choice", player.getUUID().toString(), player.getGameProfile().getName(),
                rt.zones.zoneAt(player), actorId, List.of(), payload);
        return true;
    }

    static List<String> nearbyPlayerIds(ServerPlayer speaker, String actorId, Runtime rt) {
        StoryNpcEntity npc = rt.npcs.find(actorId);
        double radius = npc != null ? npc.overhearRadius() : rt.config.defaultOverhearRadius();
        double maxSq = radius * radius;
        List<String> out = new ArrayList<>();
        for (ServerPlayer other : speaker.server.getPlayerList().getPlayers()) {
            if (out.size() >= MAX_NEARBY_PLAYERS) break;
            if (other == speaker || other.level() != speaker.level() || other.isSpectator()) continue;
            String id = other.getUUID().toString();
            if (!rt.client.participates(id)) continue;
            if (other.distanceToSqr(speaker) <= maxSq) out.add(id);
        }
        return out;
    }

    /** Tiny hook registry set only on Dist.CLIENT so common code never touches Screen/Minecraft classes. */
    public static final class ClientBridge {
        public interface Handler {
            void openDialogue(Payloads.OpenDialoguePayload payload);
            void closeDialogue(Payloads.CloseDialoguePayload payload);
            void syncJournal(Payloads.SyncJournalPayload payload);
            void syncObjectives(Payloads.SyncObjectivesPayload payload);
            void overhear(Payloads.OverhearPayload payload);
            void openShop(Payloads.OpenShopPayload payload);
            void feedback(Payloads.FeedbackPayload payload);
        }

        private static volatile Handler handler;

        public static void install(Handler h) { handler = h; }

        static void onOpenDialogue(Payloads.OpenDialoguePayload p) { if (handler != null) handler.openDialogue(p); }
        static void onCloseDialogue(Payloads.CloseDialoguePayload p) { if (handler != null) handler.closeDialogue(p); }
        static void onSyncJournal(Payloads.SyncJournalPayload p) { if (handler != null) handler.syncJournal(p); }
        static void onSyncObjectives(Payloads.SyncObjectivesPayload p) { if (handler != null) handler.syncObjectives(p); }
        static void onOverhear(Payloads.OverhearPayload p) { if (handler != null) handler.overhear(p); }
        static void onOpenShop(Payloads.OpenShopPayload p) { if (handler != null) handler.openShop(p); }
        static void onFeedback(Payloads.FeedbackPayload p) { if (handler != null) handler.feedback(p); }
    }
}
