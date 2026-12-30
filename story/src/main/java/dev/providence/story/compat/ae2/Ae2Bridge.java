package dev.providence.story.compat.ae2;

import appeng.api.networking.GridHelper;
import appeng.api.networking.IGrid;
import appeng.api.networking.IGridNode;
import appeng.api.networking.energy.IEnergyService;
import appeng.api.networking.storage.IStorageService;
import appeng.api.stacks.AEItemKey;
import appeng.api.stacks.KeyCounter;
import appeng.api.storage.MEStorage;
import com.google.gson.JsonObject;
import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.CompatUtil;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.entity.BlockEntity;

import java.util.List;
import java.util.Map;

/**
 * Optional AE2 bridge. Never loaded unless ModList reports "ae2".
 * Reads an exposed AE2 grid node's network status and ME storage contents.
 */
public final class Ae2Bridge implements CapabilityHandler {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor(
                    "ae2:grid_status",
                    "Read an AE2 grid's online/powered state, channels, node count, and stored power at a block position.",
                    Map.of("x", "number", "y", "number", "z", "number", "dimension", "string?", "side", "string?"),
                    List.of("ae2", "query")
            ),
            new Descriptor(
                    "ae2:grid_contains",
                    "Check how many of an item are stored in the ME network reachable from a block position.",
                    Map.of("x", "number", "y", "number", "z", "number", "itemId", "string", "dimension", "string?", "side", "string?"),
                    List.of("ae2", "query")
            )
    );

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;

    public static CapabilityHandler create(MinecraftServer server, GseClient client, ZoneManager zones) {
        return new Ae2Bridge(server, client, zones);
    }

    private Ae2Bridge(MinecraftServer server, GseClient client, ZoneManager zones) {
        this.server = server;
        this.client = client;
        this.zones = zones;
        Providence.LOG.info("AE2 bridge initialized ({} capabilities).", DESCRIPTORS.size());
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
        return capabilityId.startsWith("ae2:");
    }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return switch (capabilityId) {
                case "ae2:grid_status" -> gridStatus(params);
                case "ae2:grid_contains" -> gridContains(params);
                default -> CommandResult.failure("Unknown ae2 capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }

    private CommandResult gridStatus(JsonObject params) {
        ServerLevel level = CompatUtil.level(server, params);
        if (level == null) return CommandResult.failure("Unknown dimension");
        BlockPos pos = CompatUtil.pos(params);
        if (pos == null) return CommandResult.failure("x, y, z are required");
        Direction side = CompatUtil.direction(params);

        IGridNode node = findNode(level, pos, side);
        if (node == null) return CommandResult.failure("No exposed AE2 grid node at " + pos.toShortString());
        if (!node.hasGridBooted()) return CommandResult.failure("AE2 grid has not booted");
        IGrid grid = node.getGrid();
        if (grid == null) return CommandResult.failure("AE2 grid unavailable");

        JsonObject out = new JsonObject();
        out.addProperty("dimension", level.dimension().location().toString());
        out.addProperty("x", pos.getX());
        out.addProperty("y", pos.getY());
        out.addProperty("z", pos.getZ());
        out.addProperty("online", node.isOnline());
        out.addProperty("active", node.isActive());
        out.addProperty("powered", node.isPowered());
        out.addProperty("channelsUsed", node.getUsedChannels());
        out.addProperty("channelsMax", node.getMaxChannels());
        out.addProperty("gridNodes", grid.size());

        IEnergyService energy = grid.getEnergyService();
        if (energy != null) {
            out.addProperty("energyStored", energy.getStoredPower());
            out.addProperty("maxEnergyStored", energy.getMaxStoredPower());
            out.addProperty("networkPowered", energy.isNetworkPowered());
        }
        return CommandResult.success(out);
    }

    private CommandResult gridContains(JsonObject params) {
        ServerLevel level = CompatUtil.level(server, params);
        if (level == null) return CommandResult.failure("Unknown dimension");
        BlockPos pos = CompatUtil.pos(params);
        if (pos == null) return CommandResult.failure("x, y, z are required");
        if (!params.has("itemId") || !params.get("itemId").isJsonPrimitive()) {
            return CommandResult.failure("itemId is required");
        }
        String itemId = params.get("itemId").getAsString();
        ResourceLocation itemRl = ResourceLocation.tryParse(itemId);
        if (itemRl == null || !BuiltInRegistries.ITEM.containsKey(itemRl)) {
            return CommandResult.failure("Unknown item: " + itemId);
        }
        Direction side = CompatUtil.direction(params);

        IGridNode node = findNode(level, pos, side);
        if (node == null) return CommandResult.failure("No exposed AE2 grid node at " + pos.toShortString());
        if (!node.hasGridBooted()) return CommandResult.failure("AE2 grid has not booted");
        IGrid grid = node.getGrid();
        if (grid == null) return CommandResult.failure("AE2 grid unavailable");
        IStorageService storageService = grid.getStorageService();
        if (storageService == null) return CommandResult.failure("AE2 storage service unavailable");
        MEStorage storage = storageService.getInventory();
        if (storage == null) return CommandResult.failure("AE2 ME inventory unavailable");

        AEItemKey key = AEItemKey.of(new ItemStack(BuiltInRegistries.ITEM.get(itemRl)));
        long amount = 0L;
        if (key != null) {
            KeyCounter counter = new KeyCounter();
            storage.getAvailableStacks(counter);
            amount = counter.get(key);
        }

        JsonObject out = new JsonObject();
        out.addProperty("itemId", itemRl.toString());
        out.addProperty("count", amount);
        out.addProperty("present", amount > 0);
        out.addProperty("nodeOnline", node.isOnline());
        return CommandResult.success(out);
    }

    private static IGridNode findNode(ServerLevel level, BlockPos pos, Direction side) {
        if (side != null) {
            return GridHelper.getExposedNode(level, pos, side);
        }
        BlockEntity blockEntity = level.getBlockEntity(pos);
        if (blockEntity == null) return null;
        for (Direction candidate : Direction.values()) {
            IGridNode node = GridHelper.getExposedNode(level, pos, candidate);
            if (node != null) return node;
        }
        return null;
    }
}
