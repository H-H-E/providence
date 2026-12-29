package dev.providence.compat.cobblemon;

import dev.providence.Providence;
import dev.providence.bridge.CapabilityHandler;
import dev.providence.bridge.GseClient;
import dev.providence.bridge.MapSettingsManager;
import dev.providence.bridge.ZoneManager;
import dev.providence.npc.NpcManager;
import net.minecraft.server.MinecraftServer;
import net.neoforged.fml.ModList;

import java.util.Optional;

/**
 * Classloading isolation guard: this class has zero references to Cobblemon or Kotlin
 * types, so Providence loads cleanly without Cobblemon installed.
 */
public final class CobblemonHook {
    private CobblemonHook() {}

    public static Optional<CapabilityHandler> tryInit(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones,
            NpcManager npcs,
            MapSettingsManager mapSettings
    ) {
        if (!ModList.get().isLoaded("cobblemon")) {
            Providence.LOG.info("Cobblemon not loaded; running Providence GSE with core capabilities only.");
            return Optional.empty();
        }
        try {
            Class<?> bridgeClass = Class.forName("dev.providence.compat.cobblemon.CobblemonBridge");
            Object instance = bridgeClass
                    .getMethod("create", MinecraftServer.class, GseClient.class, ZoneManager.class, NpcManager.class, MapSettingsManager.class)
                    .invoke(null, server, client, zones, npcs, mapSettings);
            return Optional.of((CapabilityHandler) instance);
        } catch (Throwable ex) {
            Providence.LOG.error("Failed to initialize optional Cobblemon bridge: {}", ex.getMessage());
            return Optional.empty();
        }
    }
}
