package dev.providence.story.bridge;

import net.minecraft.server.level.ServerPlayer;

/** Optional adapter hook for resuming persisted per-player state after login. */
public interface PlayerJoinAware {
    void onPlayerJoin(ServerPlayer player);
}
