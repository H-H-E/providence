package dev.providence;

import static dev.providence.Providence.*;
import static dev.providence.core.Campaign.*;
import static net.minecraft.commands.Commands.*;

import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import dev.providence.core.Campaign;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.arguments.EntityArgument;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.*;
import java.util.*;
import java.util.function.Supplier;

final class Commands {
    private static final String HELP = """
            PROVIDENCE  •  /pv join or leave
            One town, two rival patrons. Compare your private letters. Finish the task or hand cargo to a nearby delegate. Then vote.
            /pv journal • /pv profile • /pv history • /pv claim
            /pv deliver <player> • /pv vote guild|commons
            Joining allows anonymous gameplay summaries to go to Vercel AI Gateway. No names or chat.""";

    static void register(CommandDispatcher<CommandSourceStack> dispatcher, Supplier<Session> current) {
        var root = literal("pv").executes(c -> reply(c.getSource(),HELP));
        for (String cmd : List.of("help","join","leave","journal","claim","history","profile")) {
            root.then(literal(cmd).executes(c -> action(c.getSource(),current.get(),cmd,null)));
        }
        var vote = literal("vote");
        for (String side : List.of("guild","commons")) {
            vote.then(literal(side).executes(c -> action(c.getSource(),current.get(),side,null)));
        }
        root.then(vote);
        root.then(literal("deliver").then(argument("player",EntityArgument.player()).executes(c ->
                action(c.getSource(),current.get(),"deliver",EntityArgument.getPlayer(c,"player")))));
        var admin = literal("admin").requires(s -> s.hasPermission(2));
        for (String cmd : List.of("status","start","pause","resume","cancel")) {
            admin.then(literal(cmd).executes(c -> control(c.getSource(),current.get(),cmd)));
        }
        root.then(admin);
        dispatcher.register(literal("providence").redirect(dispatcher.register(root)));
    }

    private static int reply(CommandSourceStack source, String text) {
        source.sendSystemMessage(net.minecraft.network.chat.Component.literal(text));
        return 1;
    }

    private static int control(CommandSourceStack src,Session s,String cmd) {
        if (s == null) return 0;
        Campaign w = s.world;
        s.ledger.setDirty();
        return reply(src,switch(cmd) {
            case "start" -> s.begin();
            case "pause" -> {
                w.paused = true;
                s.abort();
                s.announce("Providence paused.");
                yield "Paused.";
            }
            case "resume" -> {
                w.paused = false;
                s.announce("Providence resumed.");
                yield "Resumed.";
            }
            case "cancel" -> {
                s.abort();
                w.cancel();
                s.announce("The council has withdrawn its charter.");
                yield "Cancelled.";
            }
            default -> "Providence • Create " + s.create + " • enrolled online " + s.players().size()
                    + " • paused " + w.paused + " • key configured " + s.dm.connected()
                    + " • calls " + w.calls + "/" + s.settings.dailyCalls() + " • pending " + (s.pending != null)
                    + " • last " + w.lastMode + " • pressure " + w.pressure + " • Guild lead " + w.guildLead
                    + "\n" + w.publicView();
        });
    }

    private static int action(CommandSourceStack src, Session s, String cmd, ServerPlayer other) throws CommandSyntaxException {
        if (s == null) return 0;
        ServerPlayer p = src.getPlayerOrException();
        UUID id = p.getUUID();
        Campaign w = s.world;
        s.ledger.setDirty();
        switch (cmd) {
            case "help" -> tell(p,HELP);
            case "join" -> {
                w.join(id);
                tell(p,"Enrolled. You can leave at any time with /pv leave.");
                s.journal(p);
            }
            case "leave" -> {
                Chapter before = w.active;
                w.leave(id);
                if (s.cast != null && s.cast.ids().contains(id)) s.abort();
                if (before != null && w.active == null) s.announce("Too few delegates remain. Charter withdrawn.");
                tell(p,"You left Providence. Activity tracking stopped. Earned credits are still claimable.");
            }
            case "journal" -> s.journal(p);
            case "claim" -> tell(p,claim(w,p));
            case "history" -> {
                tell(p,"Guild lead " + w.guildLead + " • pressure " + w.pressure + "/3");
                w.history.stream().skip(Math.max(0,w.history.size()-6)).forEach(e -> tell(p,e.summary()));
            }
            case "profile" -> {
                Profile profile = w.people.get(id);
                if (profile == null) return reply(src,"Use /pv join first.");
                tell(p,profile.specialty() + " • " + profile.scores + "\nCharters " + profile.spotlights
                        + " • successes " + profile.wins + " • credits " + profile.credits + "\n" + profile.receipt);
            }
            case "deliver" -> {
                if (deliver(w,p,other)) {
                    tell(p,"Shipment delivered to " + other.getGameProfile().getName() + ".");
                    tell(other,"Shipment received from " + p.getGameProfile().getName() + ".");
                    ballot(p);
                } else {
                    tell(p,"Hold the requested cargo in your main hand. Stand within six blocks of a different delegate with a free slot. Only unfinished tasks qualify.");
                    return 0;
                }
            }
            case "guild","commons" -> {
                if (!w.vote(id,Side.valueOf(cmd.toUpperCase(Locale.ROOT)))) {
                    tell(p,"Finish your open task first. /pv journal");
                    return 0;
                }
                tell(p,"Sealed vote recorded for " + cmd + ". You can change it before the council closes.");
            }
            default -> throw new IllegalArgumentException(cmd);
        }
        return 1;
    }

    static boolean deliver(Campaign w, ServerPlayer from, ServerPlayer to) {
        if (from == to || from.level() != to.level() || from.distanceToSqr(to) > 36 ||
                !from.isAlive() || !to.isAlive() || from.isSpectator() || to.isSpectator() ||
                from.isCreative() || to.isCreative()) return false;
        int slot = to.getInventory().getFreeSlot();
        ItemStack stack = from.getMainHandItem();
        if (slot < 0 || stack.isEmpty() || !w.deliver(from.getUUID(),to.getUUID(),
                BuiltInRegistries.ITEM.getKey(stack.getItem()).toString(),stack.getCount())) return false;
        to.getInventory().setItem(slot,stack.split(w.active.story.amount));
        from.getInventory().setChanged();
        to.getInventory().setChanged();
        return true;
    }

    static String claim(Campaign w, ServerPlayer p) {
        Profile profile = w.people.get(p.getUUID());
        if (profile == null || profile.credits <= 0) return "No emeralds waiting.";
        int slot = p.getInventory().getFreeSlot();
        if (slot < 0) return "Free an inventory slot. Your credits are safe.";
        int amount = Math.min(64,profile.credits);
        p.getInventory().setItem(slot,new ItemStack(Items.EMERALD,amount));
        p.getInventory().setChanged();
        profile.credits -= amount;
        return "Collected " + amount + " emeralds.";
    }
}
