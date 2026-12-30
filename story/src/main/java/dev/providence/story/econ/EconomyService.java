package dev.providence.story.econ;

import com.google.gson.JsonObject;
import dev.providence.story.Config;
import dev.providence.story.Providence;
import dev.providence.story.WorldStateData;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.Feedback;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.cobbledollars.CobbleDollarsHook;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

/** Selects Built-in or CobbleDollars economy provider and exposes econ:* capabilities to GSE. */
public final class EconomyService implements CapabilityHandler {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor("econ:get_balance", "Query a player's current balance.",
                    Map.of("playerId", "string"), List.of("econ", "query")),
            new Descriptor("econ:grant_currency", "Deposit a bounded amount of currency into a player's balance.",
                    Map.of("playerId", "string", "amount", "number", "reason", "string?"), List.of("econ", "reward")),
            new Descriptor("econ:charge_currency", "Withdraw a positive amount of currency from a player's balance.",
                    Map.of("playerId", "string", "amount", "number", "reason", "string?"), List.of("econ", "economy"))
    );
    private static final List<String> EVENTS = List.of("econ:balance_changed");

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;
    private final EconomyProvider provider;

    public EconomyService(MinecraftServer server, WorldStateData data, Config config, GseClient client, ZoneManager zones) {
        this.server = server;
        this.client = client;
        this.zones = zones;

        String mode = config.economyProvider();
        EconomyProvider chosen = null;
        if ("auto".equals(mode) || "cobbledollars".equals(mode)) {
            Optional<EconomyProvider> cd = CobbleDollarsHook.tryInit(config.currencyName(), config.currencySymbol());
            if (cd.isPresent()) chosen = cd.get();
            else if ("cobbledollars".equals(mode)) {
                Providence.LOG.warn("economyProvider=cobbledollars requested, but CobbleDollars is unavailable; falling back to builtin.");
            }
        }
        this.provider = chosen != null
                ? chosen
                : new BuiltinEconomy(data, config.currencyName(), config.currencySymbol(), config.startingBalance());
        Providence.LOG.info("Providence economy active: provider={} currency={} ({})",
                provider.providerId(), provider.currencyName(), provider.currencySymbol());
    }

    public EconomyProvider provider() { return provider; }
    public String providerId() { return provider.providerId(); }
    public String currencySymbol() { return provider.currencySymbol(); }
    public String currencyName() { return provider.currencyName(); }

    public long getBalance(ServerPlayer player) { return provider.getBalance(player); }

    public boolean deposit(ServerPlayer player, long amount, String reason) {
        boolean ok = provider.deposit(player, amount);
        if (ok) emitBalanceChanged(player, amount, reason);
        return ok;
    }

    public boolean withdraw(ServerPlayer player, long amount, String reason) {
        boolean ok = provider.withdraw(player, amount);
        if (ok) emitBalanceChanged(player, -amount, reason);
        return ok;
    }

    public boolean setBalance(ServerPlayer player, long amount, String reason) {
        long before = provider.getBalance(player);
        boolean ok = provider.setBalance(player, amount);
        if (ok) emitBalanceChanged(player, amount - before, reason);
        return ok;
    }

    public boolean transfer(ServerPlayer from, ServerPlayer to, long amount) {
        if (from == to || amount <= 0L) return false;
        if (!provider.withdraw(from, amount)) return false;
        if (!provider.deposit(to, amount)) {
            provider.deposit(from, amount);
            return false;
        }
        emitBalanceChanged(from, -amount, "pay:" + to.getGameProfile().getName());
        emitBalanceChanged(to, amount, "paid_by:" + from.getGameProfile().getName());
        return true;
    }

    public void emitBalanceChanged(ServerPlayer player, long delta, String reason) {
        JsonObject payload = new JsonObject();
        payload.addProperty("balance", provider.getBalance(player));
        payload.addProperty("delta", delta);
        payload.addProperty("provider", provider.providerId());
        if (reason != null && !reason.isBlank()) payload.addProperty("reason", reason);
        client.sendEvent("econ:balance_changed", player.getUUID().toString(), player.getGameProfile().getName(),
                zones.zoneAt(player), null, List.of(), payload);
    }

    @Override public List<Descriptor> descriptors() { return DESCRIPTORS; }
    @Override public List<String> eventTypes() { return EVENTS; }
    @Override public boolean supports(String capabilityId) { return capabilityId.startsWith("econ:"); }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        if (!params.has("playerId")) return CommandResult.failure("Missing playerId");
        ServerPlayer player;
        try {
            player = server.getPlayerList().getPlayer(UUID.fromString(params.get("playerId").getAsString()));
        } catch (IllegalArgumentException ex) {
            return CommandResult.failure("Invalid playerId");
        }
        if (player == null) return CommandResult.failure("Player offline");

        String reason = params.has("reason") ? params.get("reason").getAsString() : "gse";
        return switch (capabilityId) {
            case "econ:get_balance" -> {
                JsonObject res = new JsonObject();
                res.addProperty("balance", getBalance(player));
                res.addProperty("provider", provider.providerId());
                res.addProperty("symbol", provider.currencySymbol());
                yield CommandResult.success(res);
            }
            case "econ:grant_currency" -> {
                long amt = params.has("amount") ? params.get("amount").getAsLong() : 0L;
                if (amt <= 0L) yield CommandResult.failure("Amount must be positive");
                boolean ok = deposit(player, amt, reason);
                if (!ok) yield CommandResult.failure("Deposit failed");
                long balance = getBalance(player);
                Feedback.notify(player, "Received " + provider.currencySymbol() + amt
                        + ". Balance: " + provider.currencySymbol() + balance + ".");
                JsonObject res = new JsonObject();
                res.addProperty("balance", balance);
                res.addProperty("provider", provider.providerId());
                yield CommandResult.success(res);
            }
            case "econ:charge_currency" -> {
                long amt = params.has("amount") ? params.get("amount").getAsLong() : 0L;
                if (amt <= 0L) yield CommandResult.failure("Amount must be positive");
                boolean ok = withdraw(player, amt, reason);
                if (!ok) yield CommandResult.failure("Insufficient funds");
                long balance = getBalance(player);
                Feedback.notify(player, "Paid " + provider.currencySymbol() + amt
                        + ". Balance: " + provider.currencySymbol() + balance + ".");
                JsonObject res = new JsonObject();
                res.addProperty("balance", balance);
                res.addProperty("provider", provider.providerId());
                yield CommandResult.success(res);
            }
            default -> CommandResult.failure("Unknown econ capability: " + capabilityId);
        };
    }
}
