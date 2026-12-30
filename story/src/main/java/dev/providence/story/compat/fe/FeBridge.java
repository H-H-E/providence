package dev.providence.story.compat.fe;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.CompatUtil;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.ItemStack;
import net.neoforged.neoforge.capabilities.Capabilities;
import net.neoforged.neoforge.energy.IEnergyStorage;

import java.util.List;
import java.util.Map;

/**
 * Generic NeoForge ForgeEnergy (FE) bridge with no external mod dependency.
 * Reads energy storage exposed through Capabilities.EnergyStorage on blocks, entities, and items.
 */
public final class FeBridge implements CapabilityHandler {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor(
                    "fe:block_energy",
                    "Read ForgeEnergy storage on a block (stored/max FE, receive/extract, optional side).",
                    Map.of("x", "number", "y", "number", "z", "number", "dimension", "string?", "side", "string?"),
                    List.of("fe", "query")
            ),
            new Descriptor(
                    "fe:player_energy",
                    "Read ForgeEnergy storage on a player entity and their carried energy items.",
                    Map.of("playerId", "string"),
                    List.of("fe", "query")
            )
    );

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;

    public static CapabilityHandler create(MinecraftServer server, GseClient client, ZoneManager zones) {
        return new FeBridge(server, client, zones);
    }

    private FeBridge(MinecraftServer server, GseClient client, ZoneManager zones) {
        this.server = server;
        this.client = client;
        this.zones = zones;
        Providence.LOG.info("ForgeEnergy bridge initialized ({} capabilities).", DESCRIPTORS.size());
    }

    @Override
    public List<Descriptor> descriptors() {
        return DESCRIPTORS;
    }

    @Override
    public List<String> eventTypes() {
        return List.of();
    }

    @Override
    public boolean supports(String capabilityId) {
        return capabilityId.startsWith("fe:");
    }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return switch (capabilityId) {
                case "fe:block_energy" -> readBlockEnergy(params);
                case "fe:player_energy" -> readPlayerEnergy(params);
                default -> CommandResult.failure("Unknown fe capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }

    private CommandResult readBlockEnergy(JsonObject params) {
        ServerLevel level = CompatUtil.level(server, params);
        if (level == null) return CommandResult.failure("Unknown dimension");
        BlockPos pos = CompatUtil.pos(params);
        if (pos == null) return CommandResult.failure("x, y, z are required");
        Direction side = CompatUtil.direction(params);

        var state = level.getBlockState(pos);
        IEnergyStorage storage = Capabilities.EnergyStorage.BLOCK.getCapability(
                level, pos, state, level.getBlockEntity(pos), side
        );

        JsonObject out = new JsonObject();
        out.addProperty("blockId", BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString());
        out.addProperty("dimension", level.dimension().location().toString());
        out.addProperty("x", pos.getX());
        out.addProperty("y", pos.getY());
        out.addProperty("z", pos.getZ());
        if (side != null) out.addProperty("side", side.getName());

        if (storage == null) {
            out.addProperty("hasCapability", false);
            return CommandResult.success(out);
        }

        int stored = storage.getEnergyStored();
        int max = storage.getMaxEnergyStored();
        out.addProperty("hasCapability", true);
        out.addProperty("energyStored", stored);
        out.addProperty("maxEnergyStored", max);
        out.addProperty("energyPercent", max > 0 ? Math.clamp((float) stored / max, 0f, 1f) : 0f);
        out.addProperty("canReceive", storage.canReceive());
        out.addProperty("canExtract", storage.canExtract());
        return CommandResult.success(out);
    }

    private CommandResult readPlayerEnergy(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");

        JsonArray items = new JsonArray();
        long itemStored = 0L;
        long itemMax = 0L;
        for (int slot = 0; slot < player.getInventory().getContainerSize(); slot++) {
            ItemStack stack = player.getInventory().getItem(slot);
            if (stack.isEmpty()) continue;
            IEnergyStorage storage = Capabilities.EnergyStorage.ITEM.getCapability(stack, null);
            if (storage == null) continue;
            int stored = storage.getEnergyStored();
            int max = storage.getMaxEnergyStored();
            if (stored <= 0 && max <= 0) continue;
            JsonObject item = new JsonObject();
            item.addProperty("slot", slot);
            item.addProperty("itemId", BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
            item.addProperty("count", stack.getCount());
            item.addProperty("energyStored", stored);
            item.addProperty("maxEnergyStored", max);
            items.add(item);
            itemStored += stored;
            itemMax += max;
        }

        JsonObject out = new JsonObject();
        IEnergyStorage entityStorage = Capabilities.EnergyStorage.ENTITY.getCapability(player, null);
        if (entityStorage != null) {
            int stored = entityStorage.getEnergyStored();
            int max = entityStorage.getMaxEnergyStored();
            out.addProperty("hasEntityStorage", true);
            out.addProperty("entityEnergyStored", stored);
            out.addProperty("entityMaxEnergyStored", max);
            out.addProperty("entityEnergyPercent", max > 0 ? Math.clamp((float) stored / max, 0f, 1f) : 0f);
        } else {
            out.addProperty("hasEntityStorage", false);
        }
        out.add("items", items);
        out.addProperty("itemCount", items.size());
        out.addProperty("itemEnergyStored", itemStored);
        out.addProperty("itemMaxEnergyStored", itemMax);
        return CommandResult.success(out);
    }
}
