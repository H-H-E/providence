package dev.providence.story.network;

import net.minecraft.network.RegistryFriendlyByteBuf;
import net.minecraft.network.codec.StreamCodec;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.resources.ResourceLocation;

import java.util.ArrayList;
import java.util.List;

/** NeoForge 1.21.1 client-server custom packet payloads (strictly free of client class references). */
public final class Payloads {
    private Payloads() {}

    public record ChoiceEntry(String id, String label) {
        public static final StreamCodec<RegistryFriendlyByteBuf, ChoiceEntry> CODEC = StreamCodec.of(
                (buf, c) -> {
                    buf.writeUtf(c.id(), 64);
                    buf.writeUtf(c.label(), 128);
                },
                buf -> new ChoiceEntry(buf.readUtf(64), buf.readUtf(128))
        );
    }

    public record OpenDialoguePayload(
            String actorId,
            String npcName,
            String npcRole,
            String skinPreset,
            String badgeColor,
            String text,
            String tone,
            boolean allowFreeText,
            String shopId,
            List<ChoiceEntry> choices
    ) implements CustomPacketPayload {
        public static final Type<OpenDialoguePayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "open_dialogue"));

        public static final StreamCodec<RegistryFriendlyByteBuf, OpenDialoguePayload> CODEC = StreamCodec.of(
                (buf, p) -> {
                    buf.writeUtf(p.actorId(), 64);
                    buf.writeUtf(p.npcName(), 80);
                    buf.writeUtf(p.npcRole(), 80);
                    buf.writeUtf(p.skinPreset(), 32);
                    buf.writeUtf(p.badgeColor(), 16);
                    buf.writeUtf(p.text(), 1024);
                    buf.writeUtf(p.tone(), 40);
                    buf.writeBoolean(p.allowFreeText());
                    buf.writeUtf(p.shopId() == null ? "" : p.shopId(), 64);
                    buf.writeVarInt(p.choices().size());
                    for (ChoiceEntry c : p.choices()) ChoiceEntry.CODEC.encode(buf, c);
                },
                buf -> {
                    String actorId = buf.readUtf(64);
                    String npcName = buf.readUtf(80);
                    String npcRole = buf.readUtf(80);
                    String skinPreset = buf.readUtf(32);
                    String badgeColor = buf.readUtf(16);
                    String text = buf.readUtf(1024);
                    String tone = buf.readUtf(40);
                    boolean allowFreeText = buf.readBoolean();
                    String shopId = buf.readUtf(64);
                    int n = Math.min(8, buf.readVarInt());
                    List<ChoiceEntry> choices = new ArrayList<>(n);
                    for (int i = 0; i < n; i++) choices.add(ChoiceEntry.CODEC.decode(buf));
                    return new OpenDialoguePayload(actorId, npcName, npcRole, skinPreset, badgeColor, text, tone, allowFreeText, shopId, choices);
                }
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record CloseDialoguePayload(String actorId, String reason) implements CustomPacketPayload {
        public static final Type<CloseDialoguePayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "close_dialogue"));

        public static final StreamCodec<RegistryFriendlyByteBuf, CloseDialoguePayload> CODEC = StreamCodec.of(
                (buf, p) -> {
                    buf.writeUtf(p.actorId(), 64);
                    buf.writeUtf(p.reason(), 64);
                },
                buf -> new CloseDialoguePayload(buf.readUtf(64), buf.readUtf(64))
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record SyncJournalPayload(String jsonSnapshot) implements CustomPacketPayload {
        public static final Type<SyncJournalPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "sync_journal"));

        public static final StreamCodec<RegistryFriendlyByteBuf, SyncJournalPayload> CODEC = StreamCodec.of(
                (buf, p) -> buf.writeUtf(p.jsonSnapshot(), 32767),
                buf -> new SyncJournalPayload(buf.readUtf(32767))
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record SyncObjectivesPayload(String hudJson) implements CustomPacketPayload {
        public static final Type<SyncObjectivesPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "sync_objectives"));

        public static final StreamCodec<RegistryFriendlyByteBuf, SyncObjectivesPayload> CODEC = StreamCodec.of(
                (buf, p) -> buf.writeUtf(p.hudJson(), 32767),
                buf -> new SyncObjectivesPayload(buf.readUtf(32767))
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record FeedbackPayload(String text) implements CustomPacketPayload {
        public static final Type<FeedbackPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "feedback"));

        public static final StreamCodec<RegistryFriendlyByteBuf, FeedbackPayload> CODEC = StreamCodec.of(
                (buf, p) -> buf.writeUtf(p.text(), 256),
                buf -> new FeedbackPayload(buf.readUtf(256))
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record OverhearPayload(String npcName, String excerpt) implements CustomPacketPayload {
        public static final Type<OverhearPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "overhear"));

        public static final StreamCodec<RegistryFriendlyByteBuf, OverhearPayload> CODEC = StreamCodec.of(
                (buf, p) -> {
                    buf.writeUtf(p.npcName(), 80);
                    buf.writeUtf(p.excerpt(), 512);
                },
                buf -> new OverhearPayload(buf.readUtf(80), buf.readUtf(512))
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record DialogueReplyPayload(String actorId, String kind, String choiceId, String text) implements CustomPacketPayload {
        public static final Type<DialogueReplyPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "dialogue_reply"));

        public static final StreamCodec<RegistryFriendlyByteBuf, DialogueReplyPayload> CODEC = StreamCodec.of(
                (buf, p) -> {
                    buf.writeUtf(p.actorId(), 64);
                    buf.writeUtf(p.kind(), 24);
                    buf.writeUtf(p.choiceId(), 64);
                    buf.writeUtf(p.text(), 512);
                },
                buf -> new DialogueReplyPayload(buf.readUtf(64), buf.readUtf(24), buf.readUtf(64), buf.readUtf(512))
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record RequestJournalPayload(boolean openUi) implements CustomPacketPayload {
        public static final Type<RequestJournalPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "request_journal"));

        public static final StreamCodec<RegistryFriendlyByteBuf, RequestJournalPayload> CODEC = StreamCodec.of(
                (buf, p) -> buf.writeBoolean(p.openUi()),
                buf -> new RequestJournalPayload(buf.readBoolean())
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record OpenShopPayload(String shopJson) implements CustomPacketPayload {
        public static final Type<OpenShopPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "open_shop"));

        public static final StreamCodec<RegistryFriendlyByteBuf, OpenShopPayload> CODEC = StreamCodec.of(
                (buf, p) -> buf.writeUtf(p.shopJson(), 32767),
                buf -> new OpenShopPayload(buf.readUtf(32767))
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record RequestShopPayload(String shopId, String actorId) implements CustomPacketPayload {
        public static final Type<RequestShopPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "request_shop"));

        public static final StreamCodec<RegistryFriendlyByteBuf, RequestShopPayload> CODEC = StreamCodec.of(
                (buf, p) -> {
                    buf.writeUtf(p.shopId() == null ? "" : p.shopId(), 64);
                    buf.writeUtf(p.actorId() == null ? "" : p.actorId(), 64);
                },
                buf -> new RequestShopPayload(buf.readUtf(64), buf.readUtf(64))
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

    public record ShopTransactionPayload(String shopId, String offerId, String action, int quantity) implements CustomPacketPayload {
        public static final Type<ShopTransactionPayload> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("providence_story", "shop_transaction"));

        public static final StreamCodec<RegistryFriendlyByteBuf, ShopTransactionPayload> CODEC = StreamCodec.of(
                (buf, p) -> {
                    buf.writeUtf(p.shopId(), 64);
                    buf.writeUtf(p.offerId(), 64);
                    buf.writeUtf(p.action(), 16);
                    buf.writeVarInt(p.quantity());
                },
                buf -> new ShopTransactionPayload(buf.readUtf(64), buf.readUtf(64), buf.readUtf(16), buf.readVarInt())
        );

        @Override public Type<? extends CustomPacketPayload> type() { return TYPE; }
    }

}
