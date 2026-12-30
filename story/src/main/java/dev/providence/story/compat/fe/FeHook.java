package dev.providence.story.compat.fe;

import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import net.minecraft.server.MinecraftServer;

import java.util.Optional;

/** Guard for the core NeoForge ForgeEnergy (FE) bridge. Available whenever NeoForge is loaded. */
public final class FeHook {
    private FeHook() {}

    public static Optional<CapabilityHandler> tryInit(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones
    ) {
        try {
            Class<?> bridgeClass = Class.forName("dev.providence.story.compat.fe.FeBridge");
            Object instance = bridgeClass
                    .getMethod("create", MinecraftServer.class, GseClient.class, ZoneManager.class)
                    .invoke(null, server, client, zones);
            return Optional.of((CapabilityHandler) instance);
        } catch (Throwable ex) {
            Providence.LOG.error("Failed to initialize optional ForgeEnergy bridge: {}", ex.toString());
            return Optional.empty();
        }
    }
}
