package dev.providence.story.client;

import com.mojang.blaze3d.platform.InputConstants;
import dev.providence.story.Providence;
import dev.providence.story.network.Payloads;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.fml.event.lifecycle.FMLClientSetupEvent;
import net.neoforged.neoforge.client.event.ClientPlayerNetworkEvent;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.client.event.EntityRenderersEvent;
import net.neoforged.neoforge.client.event.RegisterGuiLayersEvent;
import net.neoforged.neoforge.client.event.RegisterKeyMappingsEvent;
import net.neoforged.neoforge.client.gui.VanillaGuiLayers;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.network.PacketDistributor;
import org.lwjgl.glfw.GLFW;

/**
 * Strictly Dist.CLIENT entrypoint registering StoryNpcRenderer, J journal keybind,
 * and client payload handlers. Never loaded on dedicated servers.
 */
@EventBusSubscriber(modid = Providence.MOD_ID, value = Dist.CLIENT)
public final class ProvidenceClient {
    private static final KeyMapping JOURNAL_KEY = new KeyMapping(
            "key.providence.journal",
            InputConstants.Type.KEYSYM,
            GLFW.GLFW_KEY_J,
            "key.categories.providence"
    );

    private static final KeyMapping SHOP_KEY = new KeyMapping(
            "key.providence.shop",
            InputConstants.Type.KEYSYM,
            GLFW.GLFW_KEY_B,
            "key.categories.providence"
    );

    private static final KeyMapping HUD_KEY = new KeyMapping(
            "key.providence.hud",
            InputConstants.Type.KEYSYM,
            GLFW.GLFW_KEY_O,
            "key.categories.providence"
    );

    private static String cachedJournalJson = "";

    private ProvidenceClient() {}

    @SubscribeEvent
    public static void registerRenderers(EntityRenderersEvent.RegisterRenderers e) {
        e.registerEntityRenderer(Providence.STORY_NPC.get(), StoryNpcRenderer::new);
    }

    @SubscribeEvent
    public static void registerKeys(RegisterKeyMappingsEvent e) {
        e.register(JOURNAL_KEY);
        e.register(SHOP_KEY);
        e.register(HUD_KEY);
    }

    @SubscribeEvent
    public static void registerGuiLayers(RegisterGuiLayersEvent e) {
        e.registerAbove(
                VanillaGuiLayers.SCOREBOARD_SIDEBAR,
                ResourceLocation.fromNamespaceAndPath(Providence.MOD_ID, "objective_hud"),
                ObjectiveHudOverlay::render
        );
    }

    @SubscribeEvent
    public static void clientSetup(FMLClientSetupEvent e) {
        Providence.ClientBridge.install(new Providence.ClientBridge.Handler() {
            @Override
            public void openDialogue(Payloads.OpenDialoguePayload payload) {
                Minecraft mc = Minecraft.getInstance();
                if (mc.screen instanceof DialogueScreen ds && ds.actorId().equals(payload.actorId())) {
                    ds.applyUpdate(payload);
                } else {
                    mc.setScreen(new DialogueScreen(payload));
                }
            }

            @Override
            public void closeDialogue(Payloads.CloseDialoguePayload payload) {
                Minecraft mc = Minecraft.getInstance();
                if (mc.screen instanceof DialogueScreen ds && ds.actorId().equals(payload.actorId())) {
                    ds.closeFromServer();
                }
            }

            @Override
            public void syncJournal(Payloads.SyncJournalPayload payload) {
                cachedJournalJson = payload.jsonSnapshot();
                Minecraft mc = Minecraft.getInstance();
                if (mc.screen instanceof JournalScreen js) {
                    js.applySnapshot(cachedJournalJson);
                }
            }

            @Override
            public void syncObjectives(Payloads.SyncObjectivesPayload payload) {
                ObjectiveHudOverlay.update(payload.hudJson());
            }

            @Override
            public void overhear(Payloads.OverhearPayload payload) {
                Minecraft mc = Minecraft.getInstance();
                if (mc.player != null) {
                    mc.player.displayClientMessage(Component.literal("[Overheard] " + payload.npcName()), true);
                }
            }

            @Override
            public void openShop(Payloads.OpenShopPayload payload) {
                Minecraft mc = Minecraft.getInstance();
                if (mc.screen instanceof ShopScreen ss) {
                    ss.applyUpdate(payload.shopJson());
                } else {
                    mc.setScreen(new ShopScreen(payload.shopJson()));
                }
            }

            @Override
            public void feedback(Payloads.FeedbackPayload payload) {
                Minecraft mc = Minecraft.getInstance();
                if (mc.screen instanceof DialogueScreen ds) {
                    ds.pushNotice(payload.text());
                } else if (mc.screen != null && mc.player != null) {
                    // Chat is hidden behind other screens; mirror the line on the action bar.
                    mc.player.displayClientMessage(Component.literal("✦ " + payload.text()), true);
                }
            }

        });
        NeoForge.EVENT_BUS.addListener(ProvidenceClient::onClientTick);
        NeoForge.EVENT_BUS.addListener(ProvidenceClient::onLoggingOut);
    }

    private static void onLoggingOut(ClientPlayerNetworkEvent.LoggingOut e) {
        cachedJournalJson = "";
        ObjectiveHudOverlay.clear();
    }

    private static void onClientTick(ClientTickEvent.Post e) {
        Minecraft mc = Minecraft.getInstance();
        if (mc.player == null) return;
        if (mc.screen != null) return;
        while (JOURNAL_KEY.consumeClick()) {
            PacketDistributor.sendToServer(new Payloads.RequestJournalPayload(true));
            mc.setScreen(new JournalScreen(cachedJournalJson));
        }
        while (SHOP_KEY.consumeClick()) {
            PacketDistributor.sendToServer(new Payloads.RequestShopPayload("", ""));
        }
        while (HUD_KEY.consumeClick()) {
            ObjectiveHudOverlay.toggleVisible();
        }
    }
}
