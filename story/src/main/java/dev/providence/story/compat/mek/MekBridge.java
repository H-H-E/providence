package dev.providence.story.compat.mek;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.CompatUtil;
import mekanism.api.chemical.ChemicalStack;
import mekanism.api.chemical.IChemicalHandler;
import mekanism.api.energy.IStrictEnergyHandler;
import mekanism.common.capabilities.Capabilities;
import mekanism.common.tile.interfaces.ITileActive;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.block.entity.BlockEntity;

import java.util.List;
import java.util.Map;

/**
 * Optional Mekanism bridge. Never loaded unless ModList reports "mekanism".
 * Reads machine active state, strict energy storage, and chemical tanks via Mekanism's capabilities.
 */
public final class MekBridge implements CapabilityHandler {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor(
                    "mek:machine_status",
                    "Read a Mekanism machine's active state, stored energy (J), and chemical tanks.",
                    Map.of("x", "number", "y", "number", "z", "number", "dimension", "string?", "side", "string?"),
                    List.of("mekanism", "query")
            )
    );

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;

    public static CapabilityHandler create(MinecraftServer server, GseClient client, ZoneManager zones) {
        return new MekBridge(server, client, zones);
    }

    private MekBridge(MinecraftServer server, GseClient client, ZoneManager zones) {
        this.server = server;
        this.client = client;
        this.zones = zones;
        Providence.LOG.info("Mekanism bridge initialized ({} capabilities).", DESCRIPTORS.size());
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
        return capabilityId.startsWith("mek:");
    }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return switch (capabilityId) {
                case "mek:machine_status" -> machineStatus(params);
                default -> CommandResult.failure("Unknown mek capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }

    private CommandResult machineStatus(JsonObject params) {
        ServerLevel level = CompatUtil.level(server, params);
        if (level == null) return CommandResult.failure("Unknown dimension");
        BlockPos pos = CompatUtil.pos(params);
        if (pos == null) return CommandResult.failure("x, y, z are required");
        Direction side = CompatUtil.direction(params);

        var state = level.getBlockState(pos);
        JsonObject out = new JsonObject();
        out.addProperty("blockId", BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString());
        out.addProperty("dimension", level.dimension().location().toString());
        out.addProperty("x", pos.getX());
        out.addProperty("y", pos.getY());
        out.addProperty("z", pos.getZ());

        BlockEntity blockEntity = level.getBlockEntity(pos);
        boolean hasActiveState = blockEntity instanceof ITileActive;
        out.addProperty("hasActiveState", hasActiveState);
        if (blockEntity instanceof ITileActive tile) {
            out.addProperty("active", tile.getActive());
        }

        IStrictEnergyHandler energy = Capabilities.STRICT_ENERGY.getCapabilityIfLoaded(level, pos, side);
        if (energy == null) {
            out.addProperty("hasEnergy", false);
        } else {
            long stored = 0L;
            long capacity = 0L;
            int containers = energy.getEnergyContainerCount();
            for (int i = 0; i < containers; i++) {
                stored += energy.getEnergy(i);
                capacity += energy.getMaxEnergy(i);
            }
            JsonObject energyJson = new JsonObject();
            energyJson.addProperty("containers", containers);
            energyJson.addProperty("stored", stored);
            energyJson.addProperty("capacity", capacity);
            energyJson.addProperty("percent", capacity > 0 ? Math.clamp((double) stored / capacity, 0.0, 1.0) : 0.0);
            energyJson.addProperty("unit", "J");
            out.addProperty("hasEnergy", true);
            out.add("energy", energyJson);
        }

        IChemicalHandler chemicals = Capabilities.CHEMICAL.getCapabilityIfLoaded(level, pos, side);
        if (chemicals == null) {
            out.addProperty("hasChemicals", false);
        } else {
            JsonArray tanks = new JsonArray();
            int tankCount = chemicals.getChemicalTanks();
            for (int i = 0; i < tankCount; i++) {
                ChemicalStack stack = chemicals.getChemicalInTank(i);
                if (stack == null || stack.isEmpty()) continue;
                JsonObject tank = new JsonObject();
                tank.addProperty("tank", i);
                tank.addProperty("chemical", chemicalId(stack));
                tank.addProperty("amount", stack.getAmount());
                tank.addProperty("capacity", chemicals.getChemicalTankCapacity(i));
                tanks.add(tank);
            }
            out.addProperty("hasChemicals", true);
            out.addProperty("chemicalTankCount", tankCount);
            out.add("chemicals", tanks);
        }
        return CommandResult.success(out);
    }

    private static String chemicalId(ChemicalStack stack) {
        return stack.getChemicalHolder().unwrapKey()
                .map(key -> key.location().toString())
                .orElse("unknown");
    }
}
