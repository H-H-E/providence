package dev.providence.story.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import dev.providence.story.network.Payloads;
import dev.providence.story.npc.NpcManager;
import dev.providence.story.npc.StoryNpcEntity;
import net.minecraft.ChatFormatting;
import net.minecraft.core.component.DataComponents;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.HoverEvent;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.component.ItemLore;
import net.neoforged.neoforge.network.PacketDistributor;

import java.util.*;

/** Executes core:* GSE commands on the server thread and delegates extension namespaces (e.g. cobblemon:*). */
public final class CapabilityDispatcher {
    private static final List<CapabilityHandler.Descriptor> CORE_DESCRIPTORS = List.of(
            new CapabilityHandler.Descriptor("core:npc_spawn", "Spawn or rebind a protected StoryNpcEntity inside a semantic zone.",
                    Map.of("actorId", "string", "name", "string", "role", "string", "zoneId", "string", "movementMode", "string", "shopId", "string?", "shopMode", "string?"),
                    List.of("core", "npc")),
            new CapabilityHandler.Descriptor("core:npc_assign_zone", "Assign an existing story NPC to a zone and movement mode.",
                    Map.of("actorId", "string", "zoneId", "string", "movementMode", "string"),
                    List.of("core", "npc")),
            new CapabilityHandler.Descriptor("core:npc_despawn", "Despawn a temporary story NPC.",
                    Map.of("actorId", "string"),
                    List.of("core", "npc")),
            new CapabilityHandler.Descriptor("core:npc_engage", "Have an NPC start a conversation with a player (handled by the GSE dialogue flow, never dispatched to the adapter).",
                    Map.of("actorId", "string", "playerId", "string"),
                    List.of("core", "npc")),
            new CapabilityHandler.Descriptor("core:dialogue_open", "Open the NPC dialogue UI for a player.",
                    Map.of("playerId", "string", "actorId", "string", "text", "string", "choices", "array"),
                    List.of("core", "ui")),
            new CapabilityHandler.Descriptor("core:dialogue_update", "Update open NPC dialogue text and choices.",
                    Map.of("playerId", "string", "actorId", "string", "text", "string", "choices", "array"),
                    List.of("core", "ui")),
            new CapabilityHandler.Descriptor("core:dialogue_close", "Close an open NPC dialogue session.",
                    Map.of("playerId", "string", "actorId", "string"),
                    List.of("core", "ui")),
            new CapabilityHandler.Descriptor("core:prompt_choice", "Open a deterministic authored prompt with fixed choices for a player.",
                    Map.of("playerId", "string", "actorId", "string?", "prompt", "string", "choices", "array", "allowClose", "boolean?"),
                    List.of("core", "ui")),
            new CapabilityHandler.Descriptor("core:overhear_notify", "Notify nearby players that they overheard an NPC exchange.",
                    Map.of("playerIds", "string[]", "actorId", "string", "npcName", "string", "excerpt", "string"),
                    List.of("core", "social")),
            new CapabilityHandler.Descriptor("core:journal_sync", "Sync story journal data to a player's client UI.",
                    Map.of("playerId", "string", "storyTitle", "string", "objectives", "array", "done", "array"),
                    List.of("core", "ui")),
            new CapabilityHandler.Descriptor("core:objective_notify", "Send a concise objective update to a player.",
                    Map.of("playerId", "string", "title", "string", "description", "string"),
                    List.of("core", "ui")),
            new CapabilityHandler.Descriptor("core:waypoint_set", "Send resolved zone coordinates as a waypoint notice.",
                    Map.of("playerId", "string", "zoneId", "string", "label", "string"),
                    List.of("core", "world")),
            new CapabilityHandler.Descriptor("core:waypoint_clear", "Clear any custom story waypoint for a player.",
                    Map.of("playerId", "string"),
                    List.of("core", "world")),
            new CapabilityHandler.Descriptor("core:world_announce", "Broadcast a plain-text story announcement to online players.",
                    Map.of("text", "string", "tone", "string?"),
                    List.of("core", "world")),
            new CapabilityHandler.Descriptor("core:item_grant", "Grant a bounded item stack to a player.",
                    Map.of("playerId", "string", "itemId", "string", "count", "number", "displayName", "string?", "lore", "string[]?"),
                    List.of("core", "reward")),
            new CapabilityHandler.Descriptor("core:item_remove", "Remove a bounded item quantity from a player's inventory.",
                    Map.of("playerId", "string", "itemId", "string", "count", "number"),
                    List.of("core", "reward"))
    );

    private static final List<String> CORE_EVENTS = List.of(
            "player.join", "player.leave", "player.enter_zone",
            "player.item_shown", "council.status", "council.join", "council.share", "council.vote",
            "core:advancement", "core:item_crafted",
            "core:item_smelted", "core:block_placed", "core:block_broken", "core:entity_killed",
            "core:item_picked_up", "core:item_consumed", "core:dimension_entered", "core:player_slept",
            "core:proximity",
            "npc.interact", "dialogue.choice", "dialogue.free_text", "dialogue.close"
    );

    private static final class PlayerHudState {
        String storyTitle = "";
        int act = 1;
        JsonArray objectives = new JsonArray();
        JsonObject customWaypoint = null;
    }

    private final MinecraftServer server;
    private final java.util.function.Predicate<String> enrolled;
    private final ZoneManager zones;
    private final NpcManager npcs;
    private final List<CapabilityHandler> extensions = new ArrayList<>();
    private final Map<UUID, String> lastJournalJson = new HashMap<>();
    private final Map<UUID, PlayerHudState> hudStates = new HashMap<>();
    private final Map<UUID, String> lastHudJson = new HashMap<>();

    public CapabilityDispatcher(MinecraftServer server, ZoneManager zones, NpcManager npcs, java.util.function.Predicate<String> enrolled) {
        this.enrolled = enrolled;
        this.server = server;
        this.zones = zones;
        this.npcs = npcs;
    }

    public void addExtension(CapabilityHandler handler) {
        extensions.add(handler);
    }

    public List<CapabilityHandler.Descriptor> allDescriptors() {
        List<CapabilityHandler.Descriptor> out = new ArrayList<>(CORE_DESCRIPTORS);
        for (var ext : extensions) out.addAll(ext.descriptors());
        return out;
    }

    public List<String> allEventTypes() {
        List<String> out = new ArrayList<>(CORE_EVENTS);
        for (var ext : extensions) out.addAll(ext.eventTypes());
        return out;
    }

    public String lastJournalFor(UUID playerId) {
        return lastJournalJson.getOrDefault(playerId, "");
    }

    public String lastHudFor(UUID playerId) {
        return lastHudJson.getOrDefault(playerId, "");
    }

    public boolean clearWaypoint(ServerPlayer player) {
        PlayerHudState st = hudStates.computeIfAbsent(player.getUUID(), k -> new PlayerHudState());
        boolean hadCustom = st.customWaypoint != null;
        st.customWaypoint = null;
        pushHud(player, st);
        return hadCustom;
    }

    public CapabilityHandler.CommandResult dispatch(String capabilityId, JsonObject params) {
        if (params.has("playerId") && (!params.get("playerId").isJsonPrimitive()
                || !enrolled.test(params.get("playerId").getAsString()))) {
            return CapabilityHandler.CommandResult.failure("Player is not enrolled");
        }
        for (var ext : extensions) {
            if (ext.supports(capabilityId)) {
                return ext.execute(capabilityId, params);
            }
        }
        try {
            return switch (capabilityId) {
                case "core:npc_spawn" -> {
                    StoryNpcEntity npc = npcs.spawnOrUpdate(params);
                    JsonObject out = new JsonObject();
                    out.addProperty("entityUuid", npc.getUUID().toString());
                    yield CapabilityHandler.CommandResult.success(out);
                }
                case "core:npc_assign_zone" -> {
                    boolean ok = npcs.assignZone(
                            params.get("actorId").getAsString(),
                            params.get("zoneId").getAsString(),
                            params.has("movementMode") ? params.get("movementMode").getAsString() : null
                    );
                    yield ok ? CapabilityHandler.CommandResult.success(new JsonObject())
                            : CapabilityHandler.CommandResult.failure("Unknown actor or zone");
                }
                case "core:npc_despawn" -> {
                    boolean ok = npcs.despawn(params.get("actorId").getAsString());
                    yield ok ? CapabilityHandler.CommandResult.success(new JsonObject())
                            : CapabilityHandler.CommandResult.failure("Actor not found");
                }
                case "core:dialogue_open", "core:dialogue_update" -> openDialogue(params);
                case "core:dialogue_close" -> closeDialogue(params);
                case "core:prompt_choice" -> openPromptChoice(params);
                case "core:overhear_notify" -> overhearNotify(params);
                case "core:journal_sync" -> journalSync(params);
                case "core:objective_notify" -> objectiveNotify(params);
                case "core:waypoint_set" -> waypointSet(params);
                case "core:waypoint_clear" -> waypointClear(params);
                case "core:world_announce" -> {
                    String text = params.get("text").getAsString();
                    for (ServerPlayer p : server.getPlayerList().getPlayers()) {
                        if (!enrolled.test(p.getUUID().toString())) continue;
                        p.sendSystemMessage(Component.literal("✦ ").withStyle(ChatFormatting.GOLD)
                                .append(Component.literal(text).withStyle(ChatFormatting.WHITE)));
                    }
                    yield CapabilityHandler.CommandResult.success(new JsonObject());
                }
                case "core:item_grant" -> itemGrant(params);
                case "core:item_remove" -> itemRemove(params);
                default -> CapabilityHandler.CommandResult.failure("Unsupported capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CapabilityHandler.CommandResult.failure(ex.getMessage());
        }
    }

    private ServerPlayer findPlayer(String uuidStr) {
        if (!enrolled.test(uuidStr)) return null;
        try {
            return server.getPlayerList().getPlayer(UUID.fromString(uuidStr));
        } catch (IllegalArgumentException ex) {
            return null;
        }
    }

    public static boolean canSend(ServerPlayer p, CustomPacketPayload.Type<?> type) {
        return p.connection != null && p.connection.hasChannel(type);
    }

    private CapabilityHandler.CommandResult openDialogue(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        if (p == null) return CapabilityHandler.CommandResult.failure("Player offline");
        String actorId = params.get("actorId").getAsString();
        StoryNpcEntity npc = npcs.find(actorId);
        if (npc != null) npc.addTalker(p.getUUID().toString());
        List<Payloads.ChoiceEntry> choices = new ArrayList<>();
        if (params.has("choices") && params.get("choices").isJsonArray()) {
            for (JsonElement el : params.getAsJsonArray("choices")) {
                JsonObject c = el.getAsJsonObject();
                choices.add(new Payloads.ChoiceEntry(c.get("id").getAsString(), c.get("label").getAsString()));
            }
        }
        String npcName = params.has("npcName") ? params.get("npcName").getAsString() : (npc != null ? npc.displayName() : actorId);
        String text = params.get("text").getAsString();
        String shopId = params.has("shopId") ? params.get("shopId").getAsString() : (npc != null ? npc.shopId() : "");
        Payloads.OpenDialoguePayload payload = new Payloads.OpenDialoguePayload(
                actorId,
                npcName,
                params.has("npcRole") ? params.get("npcRole").getAsString() : (npc != null ? npc.roleTitle() : ""),
                params.has("skinPreset") ? params.get("skinPreset").getAsString() : (npc != null ? npc.skinPreset() : "warden"),
                params.has("badgeColor") ? params.get("badgeColor").getAsString() : (npc != null ? npc.badgeColor() : "#60a5fa"),
                text,
                params.has("tone") ? params.get("tone").getAsString() : "neutral",
                !params.has("allowFreeText") || params.get("allowFreeText").getAsBoolean(),
                shopId,
                choices
        );
        if (canSend(p, Payloads.OpenDialoguePayload.TYPE)) {
            PacketDistributor.sendToPlayer(p, payload);
        } else {
            MutableComponent msg = Component.literal("✦ " + npcName + ": ").withStyle(ChatFormatting.GOLD)
                    .append(Component.literal(text).withStyle(ChatFormatting.WHITE));
            for (Payloads.ChoiceEntry c : choices) {
                String cmd = "/pvs choose " + actorId + " " + c.id();
                msg.append(Component.literal(" [" + c.label() + "]").withStyle(s -> s
                        .withColor(ChatFormatting.AQUA)
                        .withClickEvent(new ClickEvent(ClickEvent.Action.RUN_COMMAND, cmd))
                        .withHoverEvent(new HoverEvent(HoverEvent.Action.SHOW_TEXT, Component.literal(cmd)))));
            }
            p.sendSystemMessage(msg);
        }
        return CapabilityHandler.CommandResult.success(new JsonObject());
    }

    private CapabilityHandler.CommandResult closeDialogue(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        String actorId = params.get("actorId").getAsString();
        StoryNpcEntity npc = npcs.find(actorId);
        if (npc != null) npc.removeTalker(params.get("playerId").getAsString());
        if (p != null && canSend(p, Payloads.CloseDialoguePayload.TYPE)) {
            PacketDistributor.sendToPlayer(p, new Payloads.CloseDialoguePayload(
                    actorId,
                    params.has("reason") ? params.get("reason").getAsString() : "closed"
            ));
        }
        return CapabilityHandler.CommandResult.success(new JsonObject());
    }

    private CapabilityHandler.CommandResult openPromptChoice(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        if (p == null) return CapabilityHandler.CommandResult.failure("Player offline");
        String prompt = params.has("prompt") && params.get("prompt").isJsonPrimitive()
                ? params.get("prompt").getAsString() : "";
        if (prompt.isBlank()) return CapabilityHandler.CommandResult.failure("Missing prompt text");
        String requestedActor = params.has("actorId") && params.get("actorId").isJsonPrimitive()
                ? params.get("actorId").getAsString().trim() : "prompt_choice";
        String actorId = requestedActor.matches("[a-z0-9_-]+") && requestedActor.length() <= 128
                ? requestedActor : "prompt_choice";
        List<Payloads.ChoiceEntry> choices = new ArrayList<>();
        if (params.has("choices") && params.get("choices").isJsonArray()) {
            for (JsonElement el : params.getAsJsonArray("choices")) {
                if (!el.isJsonObject() || choices.size() >= 8) continue;
                JsonObject c = el.getAsJsonObject();
                if (!c.has("id") || !c.has("label")) continue;
                String id = c.get("id").getAsString().trim();
                String label = c.get("label").getAsString().trim();
                if (!id.matches("[a-z0-9_-]+") || label.isEmpty()) continue;
                choices.add(new Payloads.ChoiceEntry(id, label.length() > 120 ? label.substring(0, 120) : label));
            }
        }
        if (choices.isEmpty()) return CapabilityHandler.CommandResult.failure("Prompt has no choices");
        String npcName = params.has("npcName") ? params.get("npcName").getAsString() : "Decision";
        String npcRole = params.has("npcRole") ? params.get("npcRole").getAsString() : "";
        boolean allowClose = params.has("allowClose") && params.get("allowClose").isJsonPrimitive()
                && params.get("allowClose").getAsBoolean();
        Payloads.OpenDialoguePayload payload = new Payloads.OpenDialoguePayload(
                actorId,
                npcName,
                npcRole,
                "warden",
                "#60a5fa",
                prompt,
                params.has("tone") ? params.get("tone").getAsString() : "neutral",
                false,
                "",
                choices
        );
        PromptChoices.register(p, payload, allowClose);
        JsonObject res = new JsonObject();
        res.addProperty("actorId", actorId);
        res.addProperty("choiceCount", choices.size());
        return CapabilityHandler.CommandResult.success(res);
    }

    private CapabilityHandler.CommandResult overhearNotify(JsonObject params) {
        String npcName = params.has("npcName") ? params.get("npcName").getAsString() : "NPC";
        String excerpt = params.get("excerpt").getAsString();
        if (params.has("playerIds") && params.get("playerIds").isJsonArray()) {
            for (JsonElement el : params.getAsJsonArray("playerIds")) {
                ServerPlayer p = findPlayer(el.getAsString());
                if (p != null) {
                    if (canSend(p, Payloads.OverhearPayload.TYPE)) {
                        PacketDistributor.sendToPlayer(p, new Payloads.OverhearPayload(npcName, excerpt));
                    }
                    p.sendSystemMessage(Component.literal("[Overheard] ").withStyle(ChatFormatting.GRAY, ChatFormatting.ITALIC)
                            .append(Component.literal(excerpt).withStyle(ChatFormatting.GRAY)));
                }
            }
        }
        return CapabilityHandler.CommandResult.success(new JsonObject());
    }

    private CapabilityHandler.CommandResult journalSync(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        if (p == null) return CapabilityHandler.CommandResult.failure("Player offline");
        String json = params.toString();
        lastJournalJson.put(p.getUUID(), json);
        if (canSend(p, Payloads.SyncJournalPayload.TYPE)) {
            PacketDistributor.sendToPlayer(p, new Payloads.SyncJournalPayload(json));
        }
        PlayerHudState st = hudStates.computeIfAbsent(p.getUUID(), k -> new PlayerHudState());
        if (params.has("storyTitle")) st.storyTitle = params.get("storyTitle").getAsString();
        if (params.has("act")) st.act = params.get("act").getAsInt();
        if (params.has("objectives") && params.get("objectives").isJsonArray()) {
            st.objectives = params.getAsJsonArray("objectives").deepCopy();
        } else {
            st.objectives = new JsonArray();
        }
        pushHud(p, st);
        return CapabilityHandler.CommandResult.success(new JsonObject());
    }

    private CapabilityHandler.CommandResult objectiveNotify(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        if (p == null) return CapabilityHandler.CommandResult.failure("Player offline");
        String title = params.get("title").getAsString();
        String desc = params.get("description").getAsString();
        p.sendSystemMessage(Component.literal("✦ Objective: " + title + " — ").withStyle(ChatFormatting.AQUA)
                .append(Component.literal(desc).withStyle(ChatFormatting.WHITE)));
        PlayerHudState st = hudStates.computeIfAbsent(p.getUUID(), k -> new PlayerHudState());
        if (st.objectives.isEmpty()) {
            JsonObject obj = new JsonObject();
            obj.addProperty("id", "notify");
            obj.addProperty("title", title);
            obj.addProperty("description", desc);
            if (params.has("zoneId")) obj.addProperty("zoneId", params.get("zoneId").getAsString());
            if (params.has("actorId")) obj.addProperty("actorId", params.get("actorId").getAsString());
            st.objectives.add(obj);
        }
        pushHud(p, st);
        return CapabilityHandler.CommandResult.success(new JsonObject());
    }

    private CapabilityHandler.CommandResult waypointSet(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        if (p == null) return CapabilityHandler.CommandResult.failure("Player offline");
        String zoneId = params.has("zoneId") ? params.get("zoneId").getAsString() : "";
        String actorId = params.has("actorId") ? params.get("actorId").getAsString() : "";
        String label = params.has("label") ? params.get("label").getAsString() : (zoneId.isEmpty() ? actorId : zoneId);

        StoryNpcEntity npc = actorId.isEmpty() ? null : npcs.find(actorId);
        var z = zoneId.isEmpty() ? null : zones.getZone(zoneId);
        if (npc == null && z == null) {
            return CapabilityHandler.CommandResult.failure("Unknown zone: " + zoneId);
        }

        int x, y, coordZ;
        String dim;
        if (npc != null && npc.isAlive()) {
            x = npc.getBlockX();
            y = npc.getBlockY();
            coordZ = npc.getBlockZ();
            dim = npc.level().dimension().location().toString();
            if (zoneId.isEmpty()) zoneId = npc.zoneId();
        } else {
            x = z.x;
            y = z.y;
            coordZ = z.z;
            dim = z.dimension;
        }

        JsonObject wp = new JsonObject();
        wp.addProperty("zoneId", zoneId);
        wp.addProperty("actorId", actorId);
        wp.addProperty("label", label);
        wp.addProperty("dimension", dim);
        wp.addProperty("x", x);
        wp.addProperty("y", y);
        wp.addProperty("z", coordZ);
        wp.addProperty("hasCoords", true);

        PlayerHudState st = hudStates.computeIfAbsent(p.getUUID(), k -> new PlayerHudState());
        st.customWaypoint = wp;
        pushHud(p, st);

        p.sendSystemMessage(Component.literal("✦ Waypoint [" + label + "]: " + x + ", " + y + ", " + coordZ).withStyle(ChatFormatting.YELLOW));
        return CapabilityHandler.CommandResult.success(new JsonObject());
    }

    private CapabilityHandler.CommandResult waypointClear(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        if (p == null) return CapabilityHandler.CommandResult.failure("Player offline");
        clearWaypoint(p);
        return CapabilityHandler.CommandResult.success(new JsonObject());
    }

    private JsonObject resolveObjective(JsonObject raw, boolean primary) {
        JsonObject out = new JsonObject();
        String id = raw.has("id") ? raw.get("id").getAsString() : "";
        String title = raw.has("title") ? raw.get("title").getAsString() : id;
        String description = raw.has("description") ? raw.get("description").getAsString() : "";
        String zoneId = raw.has("zoneId") && !raw.get("zoneId").isJsonNull() ? raw.get("zoneId").getAsString() : "";
        String actorId = raw.has("actorId") && !raw.get("actorId").isJsonNull() ? raw.get("actorId").getAsString() : "";

        boolean hasCoords = false;
        int x = 0, y = 0, coordZ = 0;
        String dimension = "minecraft:overworld";
        String zoneName = "";

        StoryNpcEntity npc = actorId.isEmpty() ? null : npcs.find(actorId);
        if (npc != null && npc.isAlive()) {
            hasCoords = true;
            x = npc.getBlockX();
            y = npc.getBlockY();
            coordZ = npc.getBlockZ();
            dimension = npc.level().dimension().location().toString();
            if (zoneId.isEmpty() && npc.zoneId() != null) zoneId = npc.zoneId();
        }
        if (!zoneId.isEmpty()) {
            var z = zones.getZone(zoneId);
            if (z != null) {
                zoneName = z.name != null && !z.name.isBlank() ? z.name : z.id;
                if (!hasCoords) {
                    hasCoords = true;
                    x = z.x;
                    y = z.y;
                    coordZ = z.z;
                    dimension = z.dimension;
                }
            }
        }

        out.addProperty("id", id);
        out.addProperty("title", title);
        out.addProperty("description", description);
        out.addProperty("zoneId", zoneId);
        out.addProperty("zoneName", zoneName);
        out.addProperty("actorId", actorId);
        out.addProperty("dimension", dimension);
        out.addProperty("hasCoords", hasCoords);
        out.addProperty("x", x);
        out.addProperty("y", y);
        out.addProperty("z", coordZ);
        out.addProperty("primary", primary);
        return out;
    }

    private void pushHud(ServerPlayer p, PlayerHudState st) {
        JsonObject hud = new JsonObject();
        hud.addProperty("storyTitle", st.storyTitle);
        hud.addProperty("act", st.act);
        JsonArray resolved = new JsonArray();
        for (int i = 0; i < st.objectives.size(); i++) {
            JsonElement el = st.objectives.get(i);
            if (!el.isJsonObject()) continue;
            resolved.add(resolveObjective(el.getAsJsonObject(), i == 0));
        }
        hud.add("objectives", resolved);
        if (st.customWaypoint != null) {
            hud.add("customWaypoint", st.customWaypoint.deepCopy());
        }
        String hudJson = hud.toString();
        lastHudJson.put(p.getUUID(), hudJson);
        if (canSend(p, Payloads.SyncObjectivesPayload.TYPE)) {
            PacketDistributor.sendToPlayer(p, new Payloads.SyncObjectivesPayload(hudJson));
        }
    }

    private CapabilityHandler.CommandResult itemGrant(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        if (p == null) return CapabilityHandler.CommandResult.failure("Player offline");
        String itemId = params.get("itemId").getAsString();
        int count = params.has("count") ? Math.clamp(params.get("count").getAsInt(), 1, 64) : 1;
        ResourceLocation rl = ResourceLocation.tryParse(itemId);
        if (rl == null || !BuiltInRegistries.ITEM.containsKey(rl)) {
            return CapabilityHandler.CommandResult.failure("Unknown item: " + itemId);
        }
        // Apply optional custom name/lore from the authored pack action.
        ItemStack stack = new ItemStack(BuiltInRegistries.ITEM.get(rl), count);
        if (params.has("displayName") && !params.get("displayName").isJsonNull()) {
            String name = params.get("displayName").getAsString().trim();
            if (!name.isEmpty()) stack.set(DataComponents.CUSTOM_NAME, Component.literal(name));
        }
        if (params.has("lore") && params.get("lore").isJsonArray()) {
            List<Component> lines = new ArrayList<>();
            for (JsonElement el : params.getAsJsonArray("lore")) {
                if (el.isJsonPrimitive() && lines.size() < 12) lines.add(Component.literal(el.getAsString()));
            }
            if (!lines.isEmpty()) stack.set(DataComponents.LORE, new ItemLore(lines));
        }
        boolean fit = InventoryOps.add(p, stack);
        String label = stack.getHoverName().getString();
        String message = "Received " + count + "× " + label + ".";
        if (!fit) message += " (Inventory full — some dropped at your feet.)";
        Feedback.notify(p, message);
        JsonObject res = new JsonObject();
        res.addProperty("itemId", itemId);
        res.addProperty("count", count);
        if (params.has("displayName") && !params.get("displayName").isJsonNull()) {
            res.addProperty("displayName", params.get("displayName").getAsString());
        }
        return CapabilityHandler.CommandResult.success(res);
    }

    private CapabilityHandler.CommandResult itemRemove(JsonObject params) {
        ServerPlayer p = findPlayer(params.get("playerId").getAsString());
        if (p == null) return CapabilityHandler.CommandResult.failure("Player offline");
        String itemId = params.has("itemId") && params.get("itemId").isJsonPrimitive()
                ? params.get("itemId").getAsString().trim() : "";
        if (itemId.isEmpty()) return CapabilityHandler.CommandResult.failure("Missing itemId");
        ResourceLocation rl = ResourceLocation.tryParse(itemId);
        if (rl == null || !BuiltInRegistries.ITEM.containsKey(rl)) {
            return CapabilityHandler.CommandResult.failure("Unknown item: " + itemId);
        }
        int count = params.has("count") && params.get("count").isJsonPrimitive()
                ? Math.max(1, Math.min(64, params.get("count").getAsInt())) : 1;
        Item item = BuiltInRegistries.ITEM.get(rl);
        if (!InventoryOps.has(p, item, count)) {
            return CapabilityHandler.CommandResult.failure(
                    "Player does not have " + count + "x " + itemId);
        }
        if (!InventoryOps.remove(p, item, count)) {
            return CapabilityHandler.CommandResult.failure("Could not remove " + count + "x " + itemId);
        }
        Feedback.notify(p, "Handed over " + count + "× " + new ItemStack(item).getHoverName().getString() + ".");
        JsonObject res = new JsonObject();
        res.addProperty("itemId", itemId);
        res.addProperty("count", count);
        res.addProperty("removed", true);
        return CapabilityHandler.CommandResult.success(res);
    }

}
