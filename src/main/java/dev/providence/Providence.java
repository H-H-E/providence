package dev.providence;

import static dev.providence.core.Campaign.*;
import com.mojang.logging.LogUtils;
import dev.providence.core.Campaign;
import dev.providence.core.Director;
import dev.providence.core.Trails;
import net.minecraft.ChatFormatting;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.*;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.effect.*;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.level.block.CropBlock;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.ModList;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.common.util.FakePlayer;
import net.neoforged.neoforge.event.RegisterCommandsEvent;
import net.neoforged.neoforge.event.entity.living.LivingDeathEvent;
import net.neoforged.neoforge.event.entity.player.*;
import net.neoforged.neoforge.event.level.BlockEvent;
import net.neoforged.neoforge.event.server.*;
import net.neoforged.neoforge.event.tick.ServerTickEvent;
import org.slf4j.Logger;

import java.time.*;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.stream.Collectors;

@Mod("providence")
public final class Providence {
    static final Logger LOG = LogUtils.getLogger();
    private Session live;

    public Providence() { NeoForge.EVENT_BUS.register(this); }

    @SubscribeEvent public void start(ServerStartedEvent e) { live = new Session(e.getServer()); }
    @SubscribeEvent public void stop(ServerStoppingEvent e) {
        if (live != null) {
            live.abort();
            live.dm.close();
            live = null;
        }
    }
    @SubscribeEvent public void commands(RegisterCommandsEvent e) {
        Commands.register(e.getDispatcher(),() -> live);
    }
    @SubscribeEvent public void tick(ServerTickEvent.Post e) {
        if (live != null && e.getServer().getTickCount() % 20 == 0) live.step();
    }
    @SubscribeEvent public void logout(PlayerEvent.PlayerLoggedOutEvent e) {
        if (live != null) live.withdraw(e.getEntity().getUUID());
    }
    @SubscribeEvent public void login(PlayerEvent.PlayerLoggedInEvent e) {
        if (live != null && e.getEntity() instanceof ServerPlayer p) {
            if (live.world.enrolled(p.getUUID())) live.journal(p);
            else tell(p,"Providence • Optional shared stories. /pv join shares anonymous activity counts with the AI director. /pv help");
        }
    }
    @SubscribeEvent public void place(BlockEvent.EntityPlaceEvent e) {
        if (e.getEntity() instanceof ServerPlayer p)
            signal(p, placement(BuiltInRegistries.BLOCK.getKey(e.getPlacedBlock().getBlock()).getNamespace()));
    }
    static Skill placement(String namespace) { return namespace.equals("create") ? Skill.ENGINEER : Skill.BUILDER; }
    @SubscribeEvent public void craft(PlayerEvent.ItemCraftedEvent e) {
        if (e.getEntity() instanceof ServerPlayer p &&
                BuiltInRegistries.ITEM.getKey(e.getCrafting().getItem()).getNamespace().equals("create"))
            signal(p,Skill.ENGINEER);
    }
    @SubscribeEvent public void mine(BlockEvent.BreakEvent e) {
        if (!(e.getPlayer() instanceof ServerPlayer p)) return;
        var state = e.getState();
        if (state.getBlock() instanceof CropBlock crop && crop.isMaxAge(state)) signal(p,Skill.FARMER);
        else if (state.getTags().anyMatch(t -> t.location().toString().equals("c:ores")) ||
                BuiltInRegistries.BLOCK.getKey(state.getBlock()).getPath().endsWith("_ore")) signal(p,Skill.MINER);
    }
    @SubscribeEvent public void trade(TradeWithVillagerEvent e) {
        if (e.getEntity() instanceof ServerPlayer p) signal(p,Skill.MERCHANT);
    }
    @SubscribeEvent public void kill(LivingDeathEvent e) {
        if (e.getEntity() instanceof Enemy && e.getSource().getEntity() instanceof ServerPlayer p) signal(p,Skill.GUARD);
    }
    private void signal(ServerPlayer p, Skill skill) {
        if (live == null || p instanceof FakePlayer || !live.world.enrolled(p.getUUID())) return;
        if (live.world.observe(p.getUUID(),skill)) ballot(p);
        live.ledger.setDirty();
    }

    static void tell(ServerPlayer p, String text) {
        p.sendSystemMessage(Component.literal("✦ ").withStyle(ChatFormatting.GOLD)
                .append(Component.literal(text).withStyle(ChatFormatting.WHITE)));
    }
    static MutableComponent link(String label,String cmd,ChatFormatting color) {
        return Component.literal(" [" + label + "] ").withStyle(s -> s.withColor(color)
                .withClickEvent(new ClickEvent(ClickEvent.Action.RUN_COMMAND,cmd))
                .withHoverEvent(new HoverEvent(HoverEvent.Action.SHOW_TEXT,Component.literal(cmd))));
    }
    static void ballot(ServerPlayer p) {
        p.sendSystemMessage(Component.literal("Cast your sealed ballot")
                .append(link("Guild","/pv vote guild",ChatFormatting.GOLD))
                .append(link("Commons","/pv vote commons",ChatFormatting.AQUA)));
    }

    static final class Session {
        final MinecraftServer server;
        final Ledger ledger;
        final Campaign world;
        final Director dm = new Director();
        final Settings settings = Settings.load();
        final boolean create = ModList.get().isLoaded("create");
        final Trails.Kit kit = new Trails.Kit(ModList.get().isLoaded("cobblemon"),create);
        record Invite(UUID guest,long until) {}
        final Map<UUID,Invite> invitations = new HashMap<>();
        void withdraw(UUID id) {
            invitations.remove(id);
            invitations.values().removeIf(i -> i.guest.equals(id));
        }
        CompletableFuture<Plan> pending;
        Casting cast;
        long retryAt;

        Session(MinecraftServer server) {
            this.server = server;
            ledger = Ledger.get(server);
            world = ledger.world;
            LOG.info("Providence loaded • Create={} • director={} configured={}",create,dm.source(),dm.connected());
        }
        List<UUID> players() {
            return server.getPlayerList().getPlayers().stream().filter(p -> !p.isSpectator() && !(p instanceof FakePlayer))
                    .map(ServerPlayer::getUUID).filter(world::enrolled).toList();
        }
        ServerPlayer player(UUID id) { return server.getPlayerList().getPlayer(id); }
        void announce(String msg) { for (UUID id : players()) tell(player(id),msg); }
        void journal(ServerPlayer p) {
            UUID id = p.getUUID();
            tell(p,world.publicView());
            if (world.part(id) != null) {
                String names = world.active.parts.keySet().stream().map(this::player).filter(Objects::nonNull)
                        .map(v -> v.getGameProfile().getName()).collect(Collectors.joining(", "));
                tell(p,"Delegates online • " + names + "\n" + world.privateView(id));
                if (world.part(id).ready()) ballot(p);
            }
            Profile profile = world.people.get(id);
            if (profile != null && profile.credits > 0) tell(p,profile.receipt + " • /pv claim (" + profile.credits + " available)");
        }
        void abort() {
            if (pending != null) pending.cancel(true);
            pending = null;
            cast = null;
        }
        String begin() {
            if (pending != null) return "A dispatch is already being written.";
            if (world.clock < retryAt) return "Director cooling down for " + (retryAt-world.clock) + "s.";
            var choice = world.cast(players(),create);
            if (choice.isEmpty()) return "Requires two enrolled players, no open charter and an unpaused campaign.";
            cast = choice.get();
            long today = LocalDate.now(ZoneOffset.UTC).toEpochDay();
            if (today > world.budgetDay) { world.budgetDay = today; world.calls = 0; }
            ledger.setDirty();
            if (dm.connected() && world.calls < settings.dailyCalls()) {
                world.calls++;
                retryAt = world.clock + 60;
                try {
                    pending = dm.plan(cast.frame());
                    return dm.source()+" is drafting the charter.";
                } catch (RuntimeException ignored) { LOG.warn("Providence could not start a director request."); }
            }
            return fallback();
        }
        String fallback() {
            if (settings.fallback()) {
                publish(Director.local(cast.frame()),"built-in");
                return "Built-in charter issued.";
            }
            world.nextAt = world.clock + 300;
            world.lastMode = "Director unavailable";
            cast = null;
            return "Director unavailable. Fallback disabled.";
        }
        void publish(Plan plan, String mode) {
            world.start(cast,plan,mode,settings.duration());
            cast = null;
            ledger.setDirty();
            for (UUID id : players()) journal(player(id));
            LOG.info("Providence charter #{} • {} • {}",world.serial,plan.story(),mode);
        }
        void finishRequest(List<UUID> ids) {
            var job = pending;
            pending = null;
            if (!ids.containsAll(cast.ids())) { cast = null; world.nextAt = world.clock + 60; return; }
            Plan plan;
            try { plan = job.join(); }
            catch (RuntimeException ignored) {
                LOG.warn("Providence director plan unavailable or rejected. No generated text logged.");
                fallback();
                return;
            }
            publish(plan,dm.source());
        }
        void step() {
            if (world.paused) return;
            invitations.values().removeIf(i -> i.until <= world.clock);
            var ids = players();
            if (ids.isEmpty()) return;
            for (UUID id : ids) {
                ServerPlayer p = player(id);
                if (world.travel(id,p.level().dimension().location().toString(),p.getBlockX(),p.getBlockZ())) ballot(p);
            }
            Chapter old = world.active;
            Ending end = world.tick(settings.cooldown());
            ledger.setDirty();
            if (end != null) {
                announce(end.summary() + " • /pv claim to collect earned emeralds.");
                if (world.market != null) {
                    grant(old,end);
                    announce(world.marketView());
                    for (UUID id : ids) {
                        var book = world.trails.notes.get(id);
                        if (book!=null && book.met && !book.finished) tell(player(id),world.trails.view(id,kit,world));
                    }
                }
            } else if (old != null && (old.remaining == old.duration/2 || old.remaining == 60)) {
                announce("The council is waiting. " + old.remaining + " seconds left. /pv journal");
            }
            if (pending != null) {
                if (pending.isDone()) finishRequest(ids);
            } else if (world.active == null && world.clock >= world.nextAt && ids.size() >= 2 && world.clock >= retryAt) begin();
        }
        void grant(Chapter c, Ending result) {
            var effect = result.outcome().equals(c.story.guild) ? MobEffects.DIG_SPEED :
                    result.outcome().equals(c.story.commons) ? MobEffects.MOVEMENT_SPEED : MobEffects.NIGHT_VISION;
            for (UUID id : players()) {
                ServerPlayer p = player(id);
                p.addEffect(new MobEffectInstance(effect,20*180,0));
            }
        }
    }
}
