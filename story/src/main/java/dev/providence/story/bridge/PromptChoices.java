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
 * Server-side deterministic engine prompts (authored node decisions / R7). Reuses
 * the dialogue UI with fixed choices; picks are forwarded to the GSE as a
 * dialogue.choice event on a synthetic {@code prompt_*} actor id. Closing a
 * required prompt re-opens it instead of dismissing it.
 */
public final class PromptChoices {
    private static final class Entry {
        final String actorId;
        final Payloads.OpenDialoguePayload payload;
        final boolean allowClose;

        Entry(String actorId, Payloads.OpenDialoguePayload payload, boolean allowClose) {
            this.actorId = actorId;
            this.payload = payload;
            this.allowClose = allowClose;
        }
    }

    private static final Map<UUID, Entry> PENDING = new ConcurrentHashMap<>();

    private PromptChoices() {}

    public static boolean isPendingActor(UUID playerId, String actorId) {
        if (playerId == null || actorId == null) return false;
        Entry entry = PENDING.get(playerId);
        return entry != null && entry.actorId.equals(actorId);
    }

    public static void register(ServerPlayer player, Payloads.OpenDialoguePayload payload, boolean allowClose) {
        Entry entry = new Entry(payload.actorId(), payload, allowClose);
        PENDING.put(player.getUUID(), entry);
        sendPrompt(player, payload);
    }

    /** Clears the pending prompt and closes the client UI; false when none matched. */
    public static boolean resolve(ServerPlayer player, String actorId) {
        if (player == null || actorId == null) return false;
        Entry entry = PENDING.get(player.getUUID());
        if (entry == null || !entry.actorId.equals(actorId)) return false;
        PENDING.remove(player.getUUID());
        sendClose(player, actorId);
        return true;
    }

    public static boolean handleClose(ServerPlayer player, String actorId) {
        Entry entry = player == null || actorId == null ? null : PENDING.get(player.getUUID());
        if (entry == null || !entry.actorId.equals(actorId)) return false;
        if (entry.allowClose) {
            PENDING.remove(player.getUUID());
            sendClose(player, actorId);
            return true;
        }
        // Required decision: keep the prompt in front of the player.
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

    public static JsonObject describe(UUID playerId) {
        JsonObject out = new JsonObject();
        Entry entry = PENDING.get(playerId);
        out.addProperty("pending", entry != null);
        if (entry != null) out.addProperty("actorId", entry.actorId);
        return out;
    }
}
