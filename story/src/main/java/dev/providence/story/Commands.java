package dev.providence.story;

import static net.minecraft.commands.Commands.*;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.arguments.IntegerArgumentType;
import com.mojang.brigadier.arguments.LongArgumentType;
import com.mojang.brigadier.arguments.StringArgumentType;
import dev.providence.story.bridge.CapabilityDispatcher;
import dev.providence.story.bridge.PendingChoices;
import dev.providence.story.bridge.PromptChoices;
import dev.providence.story.network.Payloads;
import dev.providence.story.npc.StoryNpcEntity;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.arguments.EntityArgument;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.neoforge.network.PacketDistributor;

import java.io.IOException;
import java.nio.file.Path;
import java.util.List;
import java.util.function.Supplier;

final class Commands {
    private Commands() {}

    static void register(CommandDispatcher<CommandSourceStack> dispatcher, Supplier<Providence.Runtime> current) {
        var root = literal("pvs").executes(c -> reply(c.getSource(), statusText(current.get())));
        root.then(literal("status").executes(c -> reply(c.getSource(), statusText(current.get()))));
        root.then(literal("journal").executes(c -> {
            ServerPlayer p = c.getSource().getPlayerOrException();
            var rt = current.get();
            if (rt == null) return reply(c.getSource(), "Providence GSE not initialized.");
            String json = rt.dispatcher.lastJournalFor(p.getUUID());
            if (!json.isEmpty() && CapabilityDispatcher.canSend(p, Payloads.SyncJournalPayload.TYPE)) {
                PacketDistributor.sendToPlayer(p, new Payloads.SyncJournalPayload(json));
            }
            return reply(c.getSource(), json.isEmpty() ? "No journal snapshot received yet. Is the GSE sidecar running?" : "Journal synced (press J to open).");
        }));

        root.then(literal("join").executes(c -> {
            var p = c.getSource().getPlayerOrException();
            var rt = current.get();
            if (rt == null || !rt.client.isConnected()) return reply(c.getSource(), "Story server offline.");
            String id = p.getUUID().toString();
            if (rt.client.participates(id)) {
                return reply(c.getSource(), "Story is already enabled. Open your journal with J.");
            }
            rt.client.enroll(id);
            rt.client.sendEvent("player.join", id, p.getGameProfile().getName(),
                    rt.zones.zoneAt(p), null, List.of(), new JsonObject());
            return reply(c.getSource(), "Story enabled. Open your journal with J.");
        }));

        // Economy commands
        root.then(literal("balance").executes(c -> {
            ServerPlayer p = c.getSource().getPlayerOrException();
            var rt = current.get();
            if (rt == null) return 0;
            return reply(c.getSource(), "Balance: " + rt.economy.currencySymbol() + rt.economy.getBalance(p)
                    + " " + rt.economy.currencyName() + " [" + rt.economy.providerId() + "]");
        }));
        root.then(literal("pay")
                .then(argument("player", EntityArgument.player())
                        .then(argument("amount", LongArgumentType.longArg(1L)).executes(c -> {
                            ServerPlayer from = c.getSource().getPlayerOrException();
                            ServerPlayer to = EntityArgument.getPlayer(c, "player");
                            long amt = LongArgumentType.getLong(c, "amount");
                            var rt = current.get();
                            if (rt == null) return 0;
                            boolean ok = rt.economy.transfer(from, to, amt);
                            if (!ok) return reply(c.getSource(), "Payment failed (check funds or target).");
                            to.sendSystemMessage(Component.literal("✦ Received " + rt.economy.currencySymbol() + amt
                                    + " from " + from.getGameProfile().getName() + "."));
                            return reply(c.getSource(), "Paid " + rt.economy.currencySymbol() + amt + " to " + to.getGameProfile().getName() + ".");
                        }))));

        // Shop commands
        root.then(literal("shop")
                .executes(c -> {
                    ServerPlayer p = c.getSource().getPlayerOrException();
                    var rt = current.get();
                    if (rt == null) return 0;
                    return rt.shops.openShop(p, rt.shops.defaultServerShopId(), "", null) ? 1 : 0;
                })
                .then(argument("shopId", StringArgumentType.word()).executes(c -> {
                    ServerPlayer p = c.getSource().getPlayerOrException();
                    var rt = current.get();
                    if (rt == null) return 0;
                    return rt.shops.openShop(p, StringArgumentType.getString(c, "shopId"), "", null) ? 1 : 0;
                })));
        var council = literal("council").executes(c ->
                councilEvent(c.getSource(), current.get(), "status", "", null));
        for (String verb : List.of("join", "vote")) {
            council.then(literal(verb).then(argument("choice", StringArgumentType.word()).executes(c ->
                    councilEvent(c.getSource(), current.get(), verb, StringArgumentType.getString(c, "choice"), null))));
        }
        council.then(literal("share").then(argument("player", EntityArgument.player()).executes(c ->
                councilEvent(c.getSource(), current.get(), "share", "", EntityArgument.getPlayer(c, "player")))));
        council.then(literal("show").executes(c -> councilEvent(c.getSource(), current.get(), "show", "", null)));
        root.then(council);

        // Waypoint commands
        root.then(literal("waypoint")
                .executes(c -> {
                    ServerPlayer p = c.getSource().getPlayerOrException();
                    var rt = current.get();
                    if (rt == null) return 0;
                    String hudJson = rt.dispatcher.lastHudFor(p.getUUID());
                    if (hudJson.isEmpty()) return reply(c.getSource(), "No active waypoint yet.");
                    JsonObject hud = JsonParser.parseString(hudJson).getAsJsonObject();
                    String playerDim = p.level().dimension().location().toString();
                    StringBuilder sb = new StringBuilder();
                    if (hud.has("customWaypoint") && hud.get("customWaypoint").isJsonObject()) {
                        JsonObject wp = hud.getAsJsonObject("customWaypoint");
                        appendWaypointLine(sb, "Custom", wp.get("label").getAsString(), wp, playerDim, p);
                    }
                    if (hud.has("objectives") && hud.get("objectives").isJsonArray()) {
                        JsonArray objs = hud.getAsJsonArray("objectives");
                        if (!objs.isEmpty() && objs.get(0).isJsonObject()) {
                            JsonObject obj = objs.get(0).getAsJsonObject();
                            appendWaypointLine(sb, "Objective", obj.get("title").getAsString(), obj, playerDim, p);
                        }
                    }
                    return reply(c.getSource(), sb.isEmpty() ? "No active waypoint." : sb.toString().stripTrailing());
                })
                .then(literal("clear").executes(c -> {
                    ServerPlayer p = c.getSource().getPlayerOrException();
                    var rt = current.get();
                    if (rt == null) return 0;
                    rt.dispatcher.clearWaypoint(p);
                    return reply(c.getSource(), "Cleared custom waypoint.");
                })));

        root.then(literal("talk")
                .then(argument("actorId", StringArgumentType.word())
                        .then(argument("message", StringArgumentType.greedyString()).executes(c -> {
                            ServerPlayer p = c.getSource().getPlayerOrException();
                            var rt = current.get();
                            if (rt == null) return 0;
                            String actorId = StringArgumentType.getString(c, "actorId");
                            DialogueTarget target = validateDialogueTarget(p, rt, actorId);
                            if (target.error() != null) return reply(c.getSource(), target.error());
                            String message = StringArgumentType.getString(c, "message");
                            if (!InboundDialogueGuard.validFreeText(message)) {
                                return reply(c.getSource(), "Message must be 1-" + InboundDialogueGuard.MAX_FREE_TEXT_LENGTH + " characters.");
                            }
                            if (!rt.inboundDialogue.allow(p.getUUID())) {
                                return reply(c.getSource(), "Slow down — too many dialogue actions. Try again in a moment.");
                            }
                            JsonObject payload = new JsonObject();
                            payload.addProperty("text", message);
                            rt.client.sendEvent("dialogue.free_text", p.getUUID().toString(), p.getGameProfile().getName(),
                                    rt.zones.zoneAt(p), actorId, Providence.nearbyPlayerIds(p, actorId, rt), payload);
                            return 1;
                        }))));
        root.then(literal("choose")
                .then(argument("actorId", StringArgumentType.word())
                        .then(argument("choiceId", StringArgumentType.word()).executes(c -> {
                            ServerPlayer p = c.getSource().getPlayerOrException();
                            var rt = current.get();
                            if (rt == null) return 0;
                            String actorId = StringArgumentType.getString(c, "actorId");
                            String choiceId = StringArgumentType.getString(c, "choiceId");
                            if (!InboundDialogueGuard.validChoiceId(choiceId)) {
                                return reply(c.getSource(), "Invalid dialogue choice.");
                            }
                            if (PendingChoices.isPendingActor(p.getUUID(), actorId)) {
                                PendingChoices.handleChoice(p, actorId, choiceId);
                                return reply(c.getSource(), "Choice recorded.");
                            }
                            if (PromptChoices.isPendingActor(p.getUUID(), actorId)) {
                                boolean forwarded = Providence.handlePromptChoice(p, actorId, choiceId);
                                return reply(c.getSource(), forwarded ? "Choice recorded." : "That prompt is no longer available.");
                            }
                            DialogueTarget target = validateDialogueTarget(p, rt, actorId);
                            if (target.error() != null) return reply(c.getSource(), target.error());
                            if (!rt.inboundDialogue.allow(p.getUUID())) {
                                return reply(c.getSource(), "Slow down — too many dialogue actions. Try again in a moment.");
                            }
                            JsonObject payload = new JsonObject();
                            payload.addProperty("choiceId", choiceId);
                            rt.client.sendEvent("dialogue.choice", p.getUUID().toString(), p.getGameProfile().getName(),
                                    rt.zones.zoneAt(p), actorId, Providence.nearbyPlayerIds(p, actorId, rt), payload);
                            return 1;
                        }))));

        var admin = literal("admin").requires(s -> s.hasPermission(2));
        admin.then(literal("status").executes(c -> reply(c.getSource(), statusText(current.get()))));
        admin.then(literal("reconnect").executes(c -> {
            var rt = current.get();
            if (rt == null) return 0;
            rt.client.connectNow();
            return reply(c.getSource(), "Reconnecting to Providence GSE sidecar...");
        }));

        // Admin economy commands
        var econ = literal("econ");
        econ.then(literal("give").then(argument("player", EntityArgument.player()).then(argument("amount", LongArgumentType.longArg(1L)).executes(c -> {
            var rt = current.get();
            if (rt == null) return 0;
            ServerPlayer p = EntityArgument.getPlayer(c, "player");
            long amt = LongArgumentType.getLong(c, "amount");
            rt.economy.deposit(p, amt, "admin_give");
            return reply(c.getSource(), "Gave " + rt.economy.currencySymbol() + amt + " to " + p.getGameProfile().getName()
                    + " (balance=" + rt.economy.getBalance(p) + ").");
        }))));
        econ.then(literal("take").then(argument("player", EntityArgument.player()).then(argument("amount", LongArgumentType.longArg(1L)).executes(c -> {
            var rt = current.get();
            if (rt == null) return 0;
            ServerPlayer p = EntityArgument.getPlayer(c, "player");
            long amt = LongArgumentType.getLong(c, "amount");
            boolean ok = rt.economy.withdraw(p, amt, "admin_take");
            return reply(c.getSource(), ok
                    ? "Took " + rt.economy.currencySymbol() + amt + " from " + p.getGameProfile().getName() + " (balance=" + rt.economy.getBalance(p) + ")."
                    : "Insufficient funds.");
        }))));
        econ.then(literal("set").then(argument("player", EntityArgument.player()).then(argument("amount", LongArgumentType.longArg(0L)).executes(c -> {
            var rt = current.get();
            if (rt == null) return 0;
            ServerPlayer p = EntityArgument.getPlayer(c, "player");
            long amt = LongArgumentType.getLong(c, "amount");
            rt.economy.setBalance(p, amt, "admin_set");
            return reply(c.getSource(), "Set " + p.getGameProfile().getName() + " balance to " + rt.economy.currencySymbol() + amt + ".");
        }))));
        admin.then(econ);

        // Admin zone commands (sphere + box)
        var zone = literal("zone");
        zone.then(literal("define")
                .then(argument("id", StringArgumentType.word())
                        .then(argument("radius", IntegerArgumentType.integer(4, 512)).executes(c -> {
                            ServerPlayer p = c.getSource().getPlayerOrException();
                            var rt = current.get();
                            if (rt == null) return 0;
                            String id = StringArgumentType.getString(c, "id");
                            int radius = IntegerArgumentType.getInteger(c, "radius");
                            var z = rt.zones.defineManualZone(id, id, p.serverLevel(), p.blockPosition(), radius);
                            return reply(c.getSource(), "Defined sphere zone '" + z.id + "' at " + z.x + ", " + z.y + ", " + z.z + " (r=" + z.radius + ").");
                        }))));
        zone.then(literal("box")
                .then(argument("id", StringArgumentType.word())
                        .then(argument("x1", IntegerArgumentType.integer())
                                .then(argument("y1", IntegerArgumentType.integer())
                                        .then(argument("z1", IntegerArgumentType.integer())
                                                .then(argument("x2", IntegerArgumentType.integer())
                                                        .then(argument("y2", IntegerArgumentType.integer())
                                                                .then(argument("z2", IntegerArgumentType.integer()).executes(c -> {
                                                                    ServerPlayer p = c.getSource().getPlayerOrException();
                                                                    var rt = current.get();
                                                                    if (rt == null) return 0;
                                                                    String id = StringArgumentType.getString(c, "id");
                                                                    var z = rt.zones.defineBoxZone(id, id, p.serverLevel(),
                                                                            IntegerArgumentType.getInteger(c, "x1"),
                                                                            IntegerArgumentType.getInteger(c, "y1"),
                                                                            IntegerArgumentType.getInteger(c, "z1"),
                                                                            IntegerArgumentType.getInteger(c, "x2"),
                                                                            IntegerArgumentType.getInteger(c, "y2"),
                                                                            IntegerArgumentType.getInteger(c, "z2"));
                                                                    return reply(c.getSource(), "Defined box zone '" + z.id + "' ["
                                                                            + z.minX + "," + z.minY + "," + z.minZ + " -> "
                                                                            + z.maxX + "," + z.maxY + "," + z.maxZ + "].");
                                                                })))))))));
        zone.then(literal("list").executes(c -> {
            var rt = current.get();
            if (rt == null) return 0;
            var list = rt.zones.listZones();
            if (list.isEmpty()) return reply(c.getSource(), "No resolved zones yet.");
            StringBuilder sb = new StringBuilder("Zones (" + list.size() + "):\n");
            for (var z : list) {
                if ("box".equals(z.shapeKind)) {
                    sb.append(" - ").append(z.id).append(" [box ").append(z.minX).append(",").append(z.minY).append(",").append(z.minZ)
                            .append(" -> ").append(z.maxX).append(",").append(z.maxY).append(",").append(z.maxZ).append("]\n");
                } else {
                    sb.append(" - ").append(z.id).append(" @ ").append(z.x).append(",").append(z.y).append(",").append(z.z)
                            .append(" (r=").append(z.radius).append(z.manual ? ", manual" : ", auto").append(")\n");
                }
            }
            return reply(c.getSource(), sb.toString().stripTrailing());
        }));
        zone.then(literal("remove").then(argument("id", StringArgumentType.word()).executes(c -> {
            var rt = current.get();
            if (rt == null) return 0;
            String id = StringArgumentType.getString(c, "id");
            return reply(c.getSource(), rt.zones.removeZone(id) ? "Removed zone '" + id + "'." : "Zone not found.");
        })));
        admin.then(zone);
        root.then(admin);

        dispatcher.register(root);
    }

    private record DialogueTarget(StoryNpcEntity npc, String error) {}

    // Shared validation for /pvs talk and /pvs choose; mirrors handleDialogueReply bounds.
    private static DialogueTarget validateDialogueTarget(ServerPlayer player, Providence.Runtime rt, String actorId) {
        if (!rt.client.isConnected()) return new DialogueTarget(null, "Story server offline.");
        if (player.isSpectator()) return new DialogueTarget(null, "Spectators cannot talk to characters.");
        if (!rt.client.participates(player.getUUID().toString())) {
            return new DialogueTarget(null, "Use /pvs join to re-enable story events.");
        }
        if (!InboundDialogueGuard.validActorId(actorId)) {
            return new DialogueTarget(null, "Invalid character id.");
        }
        StoryNpcEntity npc = rt.npcs.find(actorId);
        if (npc == null) return new DialogueTarget(null, "That character is not here.");
        if (!npc.isAlive() || npc.level() != player.level()
                || npc.distanceToSqr(player) > InboundDialogueGuard.MAX_INTERACTION_DISTANCE_SQR) {
            return new DialogueTarget(null, "Stand within eight blocks of that character.");
        }
        return new DialogueTarget(npc, null);
    }

    // Both halves of a handoff require an online, nearby target in the same dimension.
    private static int councilEvent(CommandSourceStack source, Providence.Runtime rt, String verb,
                                     String value, ServerPlayer target) throws com.mojang.brigadier.exceptions.CommandSyntaxException {
        ServerPlayer player = source.getPlayerOrException();
        if (rt == null || !rt.client.isConnected()) return reply(source, "Story server offline.");
        if (player.isSpectator()) return reply(source, "Spectators cannot join the council.");
        if (!rt.client.participates(player.getUUID().toString())) return reply(source, "Use /pvs join to re-enable story events.");
        var payload = new JsonObject();
        List<String> nearby = List.of();
        if (target != null) {
            if (!rt.client.participates(target.getUUID().toString()) || target == player || target.isSpectator() || player.level() != target.level() || player.distanceToSqr(target) > 36.0)
                return reply(source, "Stand within six blocks of the other witness.");
            String id = target.getUUID().toString();
            payload.addProperty("target", id);
            nearby = List.of(id);
        }
        if (verb.equals("join")) payload.addProperty("role", value);
        if (verb.equals("vote")) payload.addProperty("vote", value);
        if (verb.equals("show")) {
            var stack = player.getMainHandItem();
            if (stack.isEmpty()) return reply(source, "Hold a sample in your main hand.");
            var registry = net.minecraft.core.registries.BuiltInRegistries.ITEM;
            payload.addProperty("itemId", registry.getKey(stack.getItem()).toString());
            payload.addProperty("count", stack.getCount());
        }
        rt.client.sendEvent(verb.equals("show") ? "player.item_shown" : "council." + verb, player.getUUID().toString(), player.getGameProfile().getName(),
                rt.zones.zoneAt(player), null, nearby, payload);
        return 1;
    }

    private static String statusText(Providence.Runtime rt) {
        if (rt == null) return "Providence GSE inactive.";
        return "Providence GSE • connected=" + rt.client.isConnected()
                + " • story=" + rt.client.activeStory()
                + " • econ=" + rt.economy.providerId()
                + " • caps=" + rt.dispatcher.allDescriptors().size()
                + " • zones=" + rt.zones.listZones().size()
                + " • npcs=" + rt.npcs.allLive().size()
                + " • cobblemon=" + rt.cobblemonLoaded;
    }

    private static void appendWaypointLine(StringBuilder sb, String kind, String label, JsonObject target, String playerDim, ServerPlayer p) {
        if (!target.has("hasCoords") || !target.get("hasCoords").getAsBoolean()) {
            sb.append("✦ ").append(kind).append(" [").append(label).append("]: (unresolved coordinates)\n");
            return;
        }
        int x = target.get("x").getAsInt();
        int y = target.get("y").getAsInt();
        int z = target.get("z").getAsInt();
        String dim = target.has("dimension") ? target.get("dimension").getAsString() : "minecraft:overworld";
        sb.append("✦ ").append(kind).append(" [").append(label).append("]: ").append(x).append(", ").append(y).append(", ").append(z);
        if (playerDim.equals(dim)) {
            double dx = x + 0.5 - p.getX();
            double dz = z + 0.5 - p.getZ();
            long dist = Math.round(Math.sqrt(dx * dx + dz * dz));
            sb.append(" (").append(dist).append("m)");
        } else {
            sb.append(" [").append(dim).append("]");
        }
        sb.append("\n");
    }

    private static int reply(CommandSourceStack src, String text) {
        src.sendSystemMessage(Component.literal(text));
        return 1;
    }
}
