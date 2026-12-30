package dev.providence.story.compat.ars;

import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import net.minecraft.server.MinecraftServer;
import net.neoforged.fml.ModList;

import java.util.Optional;

/** Classloading isolation guard for the optional Ars Nouveau bridge. */
public final class ArsHook {
    private ArsHook() {}

    public static Optional<CapabilityHandler> tryInit(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones
    ) {
        if (!ModList.get().isLoaded("ars_nouveau")) {
            Providence.LOG.debug("Ars Nouveau not loaded; skipping optional Ars bridge.");
            return Optional.empty();
        }
        try {
            Class<?> bridgeClass = Class.forName("dev.providence.story.compat.ars.ArsBridge");
            Object instance = bridgeClass
                    .getMethod("create", MinecraftServer.class, GseClient.class, ZoneManager.class)
                    .invoke(null, server, client, zones);
            return Optional.of((CapabilityHandler) instance);
        } catch (Throwable ex) {
            Providence.LOG.error("Failed to initialize optional Ars Nouveau bridge: {}", ex.toString());
            return Optional.empty();
        }
    }
}
