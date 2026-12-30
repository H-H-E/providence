package dev.providence.story.econ;

import dev.providence.story.WorldStateData;
import net.minecraft.server.level.ServerPlayer;

/** Default WorldStateData-persisted economy requiring zero external mods. */
public final class BuiltinEconomy implements EconomyProvider {
    private final WorldStateData data;
    private final String currencyName;
    private final String currencySymbol;
    private final long startingBalance;

    public BuiltinEconomy(WorldStateData data, String currencyName, String currencySymbol, long startingBalance) {
        this.data = data;
        this.currencyName = currencyName;
        this.currencySymbol = currencySymbol;
        this.startingBalance = Math.max(0L, startingBalance);
    }

    @Override public String providerId() { return "builtin"; }
    @Override public String currencyName() { return currencyName; }
    @Override public String currencySymbol() { return currencySymbol; }

    private long ensureAccount(ServerPlayer player) {
        String key = player.getUUID().toString();
        Long bal = data.state.balances.get(key);
        if (bal == null) {
            data.state.balances.put(key, startingBalance);
            data.setDirty();
            return startingBalance;
        }
        return bal;
    }

    @Override
    public long getBalance(ServerPlayer player) {
        return ensureAccount(player);
    }

    @Override
    public boolean deposit(ServerPlayer player, long amount) {
        if (amount <= 0L) return false;
        long current = ensureAccount(player);
        long next = current > Long.MAX_VALUE - amount ? Long.MAX_VALUE : current + amount;
        data.state.balances.put(player.getUUID().toString(), next);
        data.setDirty();
        return true;
    }

    @Override
    public boolean withdraw(ServerPlayer player, long amount) {
        if (amount <= 0L) return false;
        long current = ensureAccount(player);
        if (current < amount) return false;
        data.state.balances.put(player.getUUID().toString(), current - amount);
        data.setDirty();
        return true;
    }

    @Override
    public boolean setBalance(ServerPlayer player, long amount) {
        if (amount < 0L) return false;
        data.state.balances.put(player.getUUID().toString(), amount);
        data.setDirty();
        return true;
    }
}
