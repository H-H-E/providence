package dev.providence;

import static dev.providence.Providence.*;
import static dev.providence.core.Campaign.*;
import static net.minecraft.commands.Commands.*;

import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import dev.providence.core.Campaign;
import dev.providence.core.Trails;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.block.CampfireBlock;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.arguments.EntityArgument;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.*;
import net.minecraft.world.entity.npc.AbstractVillager;
import java.util.*;
import java.util.function.Supplier;

final class Commands {
    private static final String HELP = """
            PROVIDENCE  •  /pv join or leave
            One town, two rival patrons. Compare your private letters. Finish the task or hand cargo to a nearby delegate. Then vote.
            /pv journal • /pv profile • /pv history • /pv claim • /pv market • /pv sell
            /pv deliver <player> • /pv vote guild|commons
            /pv trail orchard|rail • /pv inspect • /pv link <player> • /pv unlink
            Joining allows anonymous gameplay summaries to reach the configured director (local or Vercel AI Gateway). No names or chat.""";

    static void register(CommandDispatcher<CommandSourceStack> dispatcher, Supplier<Session> current) {
        var root = literal("pv").executes(c -> reply(c.getSource(),HELP));
        for (String cmd : List.of("help","join","leave","journal","claim","history","profile","market","sell","inspect","unlink")) {
            root.then(literal(cmd).executes(c -> action(c.getSource(),current.get(),cmd,null)));
        }
        var trail=literal("trail").executes(c -> action(c.getSource(),current.get(),"trail",null));
        for (String route: List.of("rail","orchard")) {
            trail.then(literal(route).executes(c -> action(c.getSource(),current.get(),route,null)));
        }
        root.then(trail);
        root.then(literal("link").then(argument("player",EntityArgument.player()).executes(c ->
                action(c.getSource(),current.get(),"link",EntityArgument.getPlayer(c,"player")))));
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
                s.invitations.clear();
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
                    + " • paused " + w.paused + " • " + s.dm.source() + " configured " + s.dm.connected()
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
                tell(p,w.trails.view(id,s.kit,w));
                s.journal(p);
            }
            case "leave" -> {
                Chapter before = w.active;
                w.leave(id);
                s.withdraw(id);
                if (s.cast != null && s.cast.ids().contains(id)) s.abort();
                if (before != null && w.active == null) s.announce("Too few delegates remain. Charter withdrawn.");
                tell(p,"You left Providence. Activity tracking stopped. Earned credits are still claimable.");
            }
            case "trail" -> tell(p,w.trails.view(id,s.kit,w));
            case "unlink" -> { s.withdraw(id); tell(p,"Meeting invitations cleared."); }
            case "orchard","rail","inspect","link" -> {
                if (!w.enrolled(id) || w.paused || p.isSpectator()) return reply(src,"Join an active campaign to investigate.");
                if (cmd.equals("link")) return meet(s,p,other);
                if (cmd.equals("inspect")) {
                    if (w.trails.inspect(id,held(p),s.kit)) tell(p,"Evidence recorded. You keep the sample.");
                } else {
                    s.withdraw(id);
                    w.trails.choose(id,Trails.Path.valueOf(cmd.toUpperCase(Locale.ROOT)));
                }
                tell(p,w.trails.view(id,s.kit,w));
            }
            case "journal" -> s.journal(p);
            case "claim" -> tell(p,claim(w,p));
            case "market" -> tell(p,w.marketView());
            case "sell" -> {
                if (!sell(w,p)) {
                    tell(p,"Requires enrollment, survival mode, an active order, the exact goods in hand and a nearby villager. One sale per order. /pv market");
                    return 0;
                }
                tell(p,w.profile(id).receipt + ". Collect with /pv claim.");
            }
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

    private static String held(ServerPlayer p) {
        return BuiltInRegistries.ITEM.getKey(p.getMainHandItem().getItem()).toString();
    }

    private static boolean atFire(ServerPlayer p,ServerPlayer other) {
        for (var pos : BlockPos.betweenClosed(p.blockPosition().offset(-4,-3,-4),p.blockPosition().offset(4,3,4))) {
            if (!pos.closerToCenterThan(other.position(),5) || !pos.closerToCenterThan(p.position(),5)) continue;
            if (!p.level().hasChunkAt(pos)) continue;
            var state=p.level().getBlockState(pos);
            if (state.getBlock() instanceof CampfireBlock && state.getValue(CampfireBlock.LIT)) return true;
        }
        return false;
    }

    private static int meet(Session s,ServerPlayer p,ServerPlayer other) {
        UUID a=p.getUUID(), b=other.getUUID();
        Campaign w=s.world;
        if (!p.isAlive() || !other.isAlive() || !w.enrolled(b) || other.isSpectator() ||
                p.level()!=other.level() || p.distanceToSqr(other)>36 || !w.trails.compatible(a,b)) {
            tell(p,"Meet a different investigator within six blocks. Both need evidence from opposite trails.");
            return 0;
        }
        var invite=s.invitations.get(b);
        if (invite==null || !invite.guest().equals(a) || invite.until()<=w.clock) {
            var prev=s.invitations.get(a);
            if (prev!=null && prev.until()>w.clock) {
                tell(p,"One invitation is already pending. /pv unlink to cancel.");
                return 0;
            }
            s.invitations.put(a,new Session.Invite(b,w.clock+60));
            String name=p.getGameProfile().getName();
            tell(other,name+" wants to compare field notes. Use /pv link "+name+" within 60 seconds to agree.");
            tell(p,"Invitation sent. Stay close for up to a minute.");
            return 1;
        }
        s.withdraw(a);
        s.withdraw(b);
        String result=w.trails.link(a,b,held(p),held(other),atFire(p,other),s.kit,w);
        if (result==null) {
            String hint="No new evidence matched. Check /pv trail, the last council decision, both main hands and the lit campfire.";
            tell(p,hint);
            tell(other,hint);
            return 0;
        }
        tell(p,result);
        tell(other,result);
        s.ledger.setDirty();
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

    static boolean sell(Campaign w, ServerPlayer p) {
        if (p.isCreative() || p.isSpectator() || !p.isAlive() || w.market == null) return false;
        ItemStack stack = p.getMainHandItem();
        if (stack.isEmpty() || !stack.getComponentsPatch().isEmpty()) return false;
        if (p.level().getEntitiesOfClass(AbstractVillager.class,p.getBoundingBox().inflate(5),
                v -> v.isAlive() && !v.isBaby() && v.distanceToSqr(p)<=25).isEmpty()) return false;
        if (!w.sell(p.getUUID(),BuiltInRegistries.ITEM.getKey(stack.getItem()).toString(),stack.getCount())) return false;
        stack.shrink(w.market.goods().amount);
        p.getInventory().setChanged();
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
