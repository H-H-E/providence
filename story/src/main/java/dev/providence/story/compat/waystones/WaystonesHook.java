package dev.providence.story.compat.waystones;

import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import net.minecraft.server.MinecraftServer;
import net.neoforged.fml.ModList;

import java.util.Optional;

/** Classloading isolation guard for the optional Waystones bridge. */
public final class WaystonesHook {
    private WaystonesHook() {}

    public static Optional<CapabilityHandler> tryInit(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones
    ) {
        if (!ModList.get().isLoaded("waystones")) {
            Providence.LOG.debug("Waystones not loaded; skipping optional Waystones bridge.");
            return Optional.empty();
        }
        try {
            Class<?> bridgeClass = Class.forName("dev.providence.story.compat.waystones.WaystonesBridge");
            Object instance = bridgeClass
                    .getMethod("create", MinecraftServer.class, GseClient.class, ZoneManager.class)
                    .invoke(null, server, client, zones);
            return Optional.of((CapabilityHandler) instance);
        } catch (Throwable ex) {
            Providence.LOG.error("Failed to initialize optional Waystones bridge: {}", ex.toString());
            return Optional.empty();
        }
    }
}
