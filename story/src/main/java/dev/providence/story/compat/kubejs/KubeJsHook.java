package dev.providence.story.compat.kubejs;

import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import net.minecraft.server.MinecraftServer;
import net.neoforged.fml.ModList;

import java.util.Optional;

/** Classloading isolation guard for the optional KubeJS stage bridge. */
public final class KubeJsHook {
    private KubeJsHook() {}

    public static Optional<CapabilityHandler> tryInit(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones
    ) {
        if (!ModList.get().isLoaded("kubejs")) {
            Providence.LOG.debug("KubeJS not loaded; skipping optional KubeJS bridge.");
            return Optional.empty();
        }
        try {
            Class<?> bridgeClass = Class.forName("dev.providence.story.compat.kubejs.KubeJsBridge");
            Object instance = bridgeClass
                    .getMethod("create", MinecraftServer.class, GseClient.class, ZoneManager.class)
                    .invoke(null, server, client, zones);
            return Optional.of((CapabilityHandler) instance);
        } catch (Throwable ex) {
            Providence.LOG.error("Failed to initialize optional KubeJS bridge: {}", ex.toString());
            return Optional.empty();
        }
    }
}
