package dev.providence.story.econ;

import net.minecraft.server.level.ServerPlayer;

/** Common economy contract backed either by BuiltinEconomy or optional CobbleDollars. */
public interface EconomyProvider {
    String providerId();

    String currencyName();

    String currencySymbol();

    long getBalance(ServerPlayer player);

    boolean deposit(ServerPlayer player, long amount);

    boolean withdraw(ServerPlayer player, long amount);

    boolean setBalance(ServerPlayer player, long amount);
}
