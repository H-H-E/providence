package dev.providence.story.compat.cobbledollars;

import dev.providence.story.Providence;
import dev.providence.story.econ.EconomyProvider;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.player.Player;

import java.lang.reflect.Method;
import java.math.BigInteger;

/**
 * Reflective adapter targeting CobbleDollars 2.0.0+Beta-6.1 (fr.harmex.cobbledollars).
 * Exact signatures verified via javap on CobbleDollars-neoforge-2.0.0+Beta-6.1+1.21.1.jar.
 */
public final class CobbleDollarsEconomy implements EconomyProvider {
    private static final String EXT_CLASS = "fr.harmex.cobbledollars.common.utils.extensions.PlayerExtensionKt";
    private static final BigInteger MAX_LONG = BigInteger.valueOf(Long.MAX_VALUE);

    private final Method getBalanceMethod;
    private final Method setBalanceMethod;
    private final Method earnMethod;
    private final Method updateAccountMethod;
    private final String currencyName;
    private final String currencySymbol;

    public static EconomyProvider create(String currencyName, String currencySymbol) throws Exception {
        return new CobbleDollarsEconomy(currencyName, currencySymbol);
    }

    private CobbleDollarsEconomy(String currencyName, String currencySymbol) throws Exception {
        Class<?> ext = Class.forName(EXT_CLASS);
        this.getBalanceMethod = ext.getMethod("getCobbleDollars", Player.class);
        this.setBalanceMethod = ext.getMethod("setCobbleDollars", Player.class, BigInteger.class);
        this.earnMethod = ext.getMethod("earnCobbleDollars", Player.class, BigInteger.class, boolean.class);
        this.updateAccountMethod = ext.getMethod("updateCobbleDollarsAccount", ServerPlayer.class);
        this.currencyName = (currencyName == null || currencyName.isBlank()) ? "CobbleDollars" : currencyName;
        this.currencySymbol = (currencySymbol == null || currencySymbol.isBlank()) ? "₽" : currencySymbol;
        Providence.LOG.info("CobbleDollars economy bridge initialized.");
    }

    @Override public String providerId() { return "cobbledollars"; }
    @Override public String currencyName() { return currencyName; }
    @Override public String currencySymbol() { return currencySymbol; }

    private BigInteger getBig(ServerPlayer player) {
        try {
            Object val = getBalanceMethod.invoke(null, player);
            if (val instanceof BigInteger bi) return bi.max(BigInteger.ZERO);
        } catch (ReflectiveOperationException ex) {
            Providence.LOG.warn("CobbleDollars getCobbleDollars failed: {}", ex.toString());
        }
        return BigInteger.ZERO;
    }

    private void sync(ServerPlayer player) {
        try {
            updateAccountMethod.invoke(null, player);
        } catch (ReflectiveOperationException ex) {
            Providence.LOG.debug("CobbleDollars updateCobbleDollarsAccount failed: {}", ex.toString());
        }
    }

    @Override
    public long getBalance(ServerPlayer player) {
        BigInteger bi = getBig(player);
        return bi.compareTo(MAX_LONG) > 0 ? Long.MAX_VALUE : bi.longValue();
    }

    @Override
    public boolean deposit(ServerPlayer player, long amount) {
        if (amount <= 0L) return false;
        try {
            earnMethod.invoke(null, player, BigInteger.valueOf(amount), false);
            sync(player);
            return true;
        } catch (ReflectiveOperationException ex) {
            Providence.LOG.warn("CobbleDollars deposit failed: {}", ex.toString());
            return false;
        }
    }

    @Override
    public boolean withdraw(ServerPlayer player, long amount) {
        if (amount <= 0L) return false;
        BigInteger current = getBig(player);
        BigInteger delta = BigInteger.valueOf(amount);
        if (current.compareTo(delta) < 0) return false;
        try {
            setBalanceMethod.invoke(null, player, current.subtract(delta));
            sync(player);
            return true;
        } catch (ReflectiveOperationException ex) {
            Providence.LOG.warn("CobbleDollars withdraw failed: {}", ex.toString());
            return false;
        }
    }

    @Override
    public boolean setBalance(ServerPlayer player, long amount) {
        if (amount < 0L) return false;
        try {
            setBalanceMethod.invoke(null, player, BigInteger.valueOf(amount));
            sync(player);
            return true;
        } catch (ReflectiveOperationException ex) {
            Providence.LOG.warn("CobbleDollars setBalance failed: {}", ex.toString());
            return false;
        }
    }
}
