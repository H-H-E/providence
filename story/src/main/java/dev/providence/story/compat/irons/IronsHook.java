package dev.providence.story.compat.irons;

import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import net.minecraft.server.MinecraftServer;
import net.neoforged.fml.ModList;

import java.util.Optional;

/** Classloading isolation guard for the optional Iron's Spells 'n Spellbooks bridge. */
public final class IronsHook {
    private IronsHook() {}

    public static Optional<CapabilityHandler> tryInit(
            MinecraftServer server,
            GseClient client,
            ZoneManager zones
    ) {
        if (!ModList.get().isLoaded("irons_spellbooks")) {
            Providence.LOG.debug("Iron's Spells not loaded; skipping optional bridge.");
            return Optional.empty();
        }
        try {
            Class<?> bridgeClass = Class.forName("dev.providence.story.compat.irons.IronsBridge");
            Object instance = bridgeClass
                    .getMethod("create", MinecraftServer.class, GseClient.class, ZoneManager.class)
                    .invoke(null, server, client, zones);
            return Optional.of((CapabilityHandler) instance);
        } catch (Throwable ex) {
            Providence.LOG.error("Failed to initialize optional Iron's Spells bridge: {}", ex.toString());
            return Optional.empty();
        }
    }
}
