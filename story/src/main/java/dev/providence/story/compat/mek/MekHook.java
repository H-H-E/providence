package dev.providence.story.compat.mek;

import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import net.minecraft.server.MinecraftServer;
import net.neoforged.fml.ModList;

import java.util.Optional;

/** Classloading isolation guard for the optional Mekanism bridge. */
public final class MekHook {
    private MekHook() {}

    public static Optional<CapabilityHandler> tryInit(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones
    ) {
        if (!ModList.get().isLoaded("mekanism")) {
            Providence.LOG.debug("Mekanism not loaded; skipping optional Mekanism bridge.");
            return Optional.empty();
        }
        try {
            Class<?> bridgeClass = Class.forName("dev.providence.story.compat.mek.MekBridge");
            Object instance = bridgeClass
                    .getMethod("create", MinecraftServer.class, GseClient.class, ZoneManager.class)
                    .invoke(null, server, client, zones);
            return Optional.of((CapabilityHandler) instance);
        } catch (Throwable ex) {
            Providence.LOG.error("Failed to initialize optional Mekanism bridge: {}", ex.toString());
            return Optional.empty();
        }
    }
}
