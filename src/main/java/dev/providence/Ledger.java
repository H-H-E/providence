package dev.providence;

import com.google.gson.Gson;
import dev.providence.core.Campaign;
import net.minecraft.core.HolderLookup;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.level.saveddata.SavedData;
import java.nio.charset.StandardCharsets;

/** Store in the overworld even when the last action happened in another dimension. */
final class Ledger extends SavedData {
    private static final Gson JSON = new Gson();
    final Campaign world;

    Ledger() { world = new Campaign(); }

    Ledger(CompoundTag tag, HolderLookup.Provider registries) {
        world = JSON.fromJson(new String(tag.getByteArray("campaign"), StandardCharsets.UTF_8), Campaign.class);
        if (world == null || world.schema != 1) throw new IllegalStateException("Unknown Providence ledger");
    }

    static Ledger get(MinecraftServer server) {
        return server.overworld().getDataStorage().computeIfAbsent(
                new SavedData.Factory<>(Ledger::new, Ledger::new), "providence");
    }

    @Override public CompoundTag save(CompoundTag tag, HolderLookup.Provider registries) {
        tag.putByteArray("campaign",JSON.toJson(world).getBytes(StandardCharsets.UTF_8));
        return tag;
    }
}
