package dev.providence.story.bridge;

import com.google.gson.JsonObject;
import dev.providence.story.network.Payloads;
import net.minecraft.ChatFormatting;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.HoverEvent;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.neoforge.network.PacketDistributor;

import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Server-authoritative deterministic prompts that reuse the dialogue UI without going
 * through an NPC conversation or the GSE/LLM turn pipeline. Used by Cobblemon storage
 * choices (party swap on a full party, NPC trades) so a player's pick is exact and
 * survives relog through the owning bridge's persisted pending action.
 */
public final class PendingChoices {
    public interface Handler {
        /**
         * Handles one authored choice id.
         *
         * @return true when the pending choice is resolved and should be cleared;
         *         false when the prompt should stay open (e.g. an invalid/stale slot).
         */
        boolean onChoice(ServerPlayer player, String choiceId);
    }

    private static final class Entry {
        final String actorId;
        final Payloads.OpenDialoguePayload payload;
        final Handler handler;

        Entry(String actorId, Payloads.OpenDialoguePayload payload, Handler handler) {
            this.actorId = actorId;
            this.payload = payload;
            this.handler = handler;
        }
    }

    private static final Map<UUID, Entry> PENDING = new ConcurrentHashMap<>();

    private PendingChoices() {}

    public static boolean hasPending(UUID playerId) {
        return playerId != null && PENDING.containsKey(playerId);
    }

    public static boolean isPendingActor(UUID playerId, String actorId) {
        if (playerId == null || actorId == null) return false;
        Entry entry = PENDING.get(playerId);
        return entry != null && entry.actorId.equals(actorId);
    }

    public static void register(ServerPlayer player, Payloads.OpenDialoguePayload payload, Handler handler) {
        Entry entry = new Entry(payload.actorId(), payload, handler);
        PENDING.put(player.getUUID(), entry);
        sendPrompt(player, payload);
    }

    public static void clear(UUID playerId) {
        if (playerId != null) PENDING.remove(playerId);
    }

    /** Re-sends the open prompt for a pending actor. */
    public static void reopen(ServerPlayer player, String actorId) {
        Entry entry = player == null ? null : PENDING.get(player.getUUID());
        if (entry != null && entry.actorId.equals(actorId)) {
            sendPrompt(player, entry.payload);
        }
    }

    public static boolean handleChoice(ServerPlayer player, String actorId, String choiceId) {
        Entry entry = PENDING.get(player.getUUID());
        if (entry == null || !entry.actorId.equals(actorId)) return false;
        boolean resolved = entry.handler.onChoice(player, choiceId);
        if (resolved) {
            PENDING.remove(player.getUUID());
            sendClose(player, entry.actorId);
        } else {
            // Keep the prompt in front of the player when a stale/invalid choice is chosen.
            Entry current = PENDING.get(player.getUUID());
            if (current != null) sendPrompt(player, current.payload);
        }
        return true;
    }

    public static boolean handleClose(ServerPlayer player, String actorId) {
        Entry entry = PENDING.get(player.getUUID());
        if (entry == null || !entry.actorId.equals(actorId)) return false;
        // The player cannot dismiss a required choice; reopen it on the next tick.
        player.server.execute(() -> {
            Entry current = PENDING.get(player.getUUID());
            if (current != null && current.actorId.equals(actorId)) sendPrompt(player, current.payload);
        });
        return true;
    }

    private static void sendClose(ServerPlayer player, String actorId) {
        if (CapabilityDispatcher.canSend(player, Payloads.CloseDialoguePayload.TYPE)) {
            PacketDistributor.sendToPlayer(player, new Payloads.CloseDialoguePayload(actorId, "resolved"));
        }
    }

    private static void sendPrompt(ServerPlayer player, Payloads.OpenDialoguePayload payload) {
        if (CapabilityDispatcher.canSend(player, Payloads.OpenDialoguePayload.TYPE)) {
            PacketDistributor.sendToPlayer(player, payload);
            return;
        }
        MutableComponent msg = Component.literal("✦ " + payload.npcName() + ": ").withStyle(ChatFormatting.GOLD)
                .append(Component.literal(payload.text()).withStyle(ChatFormatting.WHITE));
        for (Payloads.ChoiceEntry choice : payload.choices()) {
            String cmd = "/pvs choose " + payload.actorId() + " " + choice.id();
            msg.append(Component.literal(" [" + choice.label() + "]").withStyle(s -> s
                    .withColor(ChatFormatting.AQUA)
                    .withClickEvent(new ClickEvent(ClickEvent.Action.RUN_COMMAND, cmd))
                    .withHoverEvent(new HoverEvent(HoverEvent.Action.SHOW_TEXT, Component.literal(cmd)))));
        }
        player.sendSystemMessage(msg);
    }

    /** JSON summary helper for logs/tests. */
    public static JsonObject describe(UUID playerId) {
        JsonObject out = new JsonObject();
        Entry entry = PENDING.get(playerId);
        out.addProperty("pending", entry != null);
        if (entry != null) out.addProperty("actorId", entry.actorId);
        return out;
    }
}
