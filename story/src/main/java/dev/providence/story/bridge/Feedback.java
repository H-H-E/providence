package dev.providence.story.bridge;

import dev.providence.story.network.Payloads;
import net.minecraft.ChatFormatting;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.neoforge.network.PacketDistributor;

/**
 * Player-visible confirmations for server-side story actions (grants, handovers,
 * charges). One consistent chat line so a player can tell an NPC action actually
 * happened without opening the inventory or balance screen. Modded clients also get
 * a payload so the line can be drawn inside an open NPC dialogue window, where the
 * vanilla chat HUD is hidden.
 */
public final class Feedback {
    private Feedback() {}

    /** Sends a gold "✦ ..." confirmation line to the player, if they are online. */
    public static void notify(ServerPlayer player, String text) {
        if (player == null || text == null || text.isBlank()) return;
        player.sendSystemMessage(Component.literal("✦ " + text).withStyle(ChatFormatting.GOLD));
        if (CapabilityDispatcher.canSend(player, Payloads.FeedbackPayload.TYPE)) {
            String safe = text.length() > 240 ? text.substring(0, 240) : text;
            PacketDistributor.sendToPlayer(player, new Payloads.FeedbackPayload(safe));
        }
    }
}
