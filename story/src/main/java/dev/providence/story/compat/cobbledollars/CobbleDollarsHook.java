package dev.providence.story.compat.cobbledollars;

import dev.providence.story.Providence;
import dev.providence.story.econ.EconomyProvider;
import net.neoforged.fml.ModList;

import java.util.Optional;

/**
 * Classloading isolation guard for optional CobbleDollars integration.
 * Uses reflection only so Providence requires zero compile-time or runtime dependency on CobbleDollars.
 */
public final class CobbleDollarsHook {
    private CobbleDollarsHook() {}

    public static Optional<EconomyProvider> tryInit(String currencyName, String currencySymbol) {
        if (!ModList.get().isLoaded("cobbledollars")) {
            return Optional.empty();
        }
        try {
            Class<?> cls = Class.forName("dev.providence.story.compat.cobbledollars.CobbleDollarsEconomy");
            Object provider = cls.getMethod("create", String.class, String.class)
                    .invoke(null, currencyName, currencySymbol);
            return Optional.of((EconomyProvider) provider);
        } catch (Throwable ex) {
            Providence.LOG.warn("CobbleDollars detected but bridge failed ({}); falling back to built-in economy.", ex.toString());
            return Optional.empty();
        }
    }
}
