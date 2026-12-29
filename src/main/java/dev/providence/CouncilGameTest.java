package dev.providence;

import com.mojang.authlib.GameProfile;
import dev.providence.core.Campaign;
import dev.providence.core.Director;
import dev.providence.core.Trails;
import io.netty.channel.embedded.EmbeddedChannel;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.gametest.framework.*;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.network.Connection;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.*;
import net.minecraft.server.network.CommonListenerCookie;
import net.minecraft.world.SimpleContainer;
import net.minecraft.world.item.*;
import net.minecraft.world.level.GameType;
import net.neoforged.fml.ModList;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.gametest.*;
import java.util.*;

import static dev.providence.core.Campaign.*;

/** Development GameTest only. Excluded from the published jar. */
@GameTestHolder("providence")
@PrefixGameTestTemplate(false)
public class CouncilGameTest {
    private static ServerPlayer connect(ServerLevel level, String name, BlockPos pos) {
        return connect(level,new GameProfile(UUID.randomUUID(),name),pos);
    }

    private static ServerPlayer connect(ServerLevel level, GameProfile profile, BlockPos pos) {
        var player = new ServerPlayer(level.getServer(),level,profile,ClientInformation.createDefault());
        Connection connection = new Connection(PacketFlow.SERVERBOUND);
        new EmbeddedChannel(connection);
        net.neoforged.neoforge.network.registration.NetworkRegistry.configureMockConnection(connection);
        level.getServer().getPlayerList().placeNewPlayer(connection,player,CommonListenerCookie.createInitial(profile,false));
        player.setGameMode(GameType.SURVIVAL);
        player.moveTo(pos.getX()+0.5,pos.getY(),pos.getZ()+0.5);
        run(player,"pv join");
        return player;
    }

    private static void run(ServerPlayer p, String cmd) {
        p.server.getCommands().performPrefixedCommand(p.createCommandSourceStack(),cmd);
    }

    private static void hold(ServerPlayer p,String item) {
        Item i=BuiltInRegistries.ITEM.get(ResourceLocation.parse(item));
        if (i==Items.AIR) throw new AssertionError("missing registry item " + item);
        p.getInventory().setItem(0,new ItemStack(i));
    }

    @GameTest(template="council",timeoutTicks=160)
    public static void tradeAndVote(GameTestHelper h) {
        String tape = System.getProperty("providence.demoTape");
        if (tape != null) {
            replay(h,java.nio.file.Path.of(tape));
            return;
        }
        ServerLevel level = h.getLevel();
        Ledger ledger = Ledger.get(level.getServer());
        Campaign w = ledger.world;
        boolean create = ModList.get().isLoaded("create");
        boolean cobble = ModList.get().isLoaded("cobblemon");
        if (Boolean.getBoolean("providence.requireCobblemon")) h.assertTrue(cobble,"Cobblemon missing");
        if (cobble) h.assertTrue(BuiltInRegistries.ITEM.containsKey(ResourceLocation.parse("cobblemon:oran_berry")),"berry missing");
        if (Boolean.getBoolean("providence.requireCreate")) h.assertTrue(create,"Create missing");
        var party = new ArrayList<ServerPlayer>();
        try {
            for (String name : List.of("Machinist","Trader","Mason","Pathfinder"))
                party.add(connect(level,name,h.absolutePos(new BlockPos(1,2,1))));
            var ids = party.stream().map(ServerPlayer::getUUID).toList();
            h.assertTrue(ids.stream().allMatch(w::enrolled),"command enrollment failed");
            if (create) {
                var shaft = ResourceLocation.parse("create:shaft");
                h.assertTrue(BuiltInRegistries.ITEM.containsKey(shaft),"shaft missing");
                h.setBlock(new BlockPos(2,1,2),BuiltInRegistries.BLOCK.get(shaft));
                NeoForge.EVENT_BUS.post(new PlayerEvent.ItemCraftedEvent(party.getFirst(),
                        new ItemStack(BuiltInRegistries.ITEM.get(shaft)),new SimpleContainer(9)));
                h.assertTrue(w.profile(ids.getFirst()).specialty()==Skill.ENGINEER,"craft signal lost");
            } else w.observe(ids.getFirst(),Skill.MINER);
            w.observe(ids.get(1),Skill.MERCHANT);
            w.observe(ids.get(2),Skill.BUILDER);
            w.travel(ids.get(3),"overworld",0,0);
            w.travel(ids.get(3),"overworld",100,0);
            var kit = new Trails.Kit(cobble,create);
            ServerPlayer orchard = party.get(2), rail = party.get(3);
            run(orchard,"pv trail orchard");
            run(rail,"pv trail rail");
            hold(orchard,kit.sample(Trails.Path.ORCHARD));
            hold(rail,kit.sample(Trails.Path.RAIL));
            run(orchard,"pv inspect");
            run(rail,"pv inspect");
            int linked=w.trails.witnesses;
            run(orchard,"pv link Pathfinder");
            h.assertTrue(w.trails.witnesses==linked,"unilateral invitation");
            run(rail,"pv link Mason");
            h.assertTrue(w.trails.witnesses==linked+2,"investigators did not meet");
            Casting c = w.cast(ids,create).orElseThrow();
            if (create) {
                var fixture = new Campaign();
                fixture.people = w.people;
                c = fixture.cast(ids,true).orElseThrow();
            }
            w.start(c, Director.local(c.frame()),"GameTest",120);
            Story story = w.active.story;
            if (create) h.assertTrue(story==Story.KINETIC,"missing Create charter");
            var item = BuiltInRegistries.ITEM.get(ResourceLocation.parse(story.cargo));
            ServerPlayer first = party.getFirst();
            first.getInventory().setItem(0,new ItemStack(item,story.amount+1));
            run(first,"pv deliver Trader");
            h.assertTrue(first.getMainHandItem().getCount()==1 && party.get(1).getInventory().countItem(item)==story.amount,
                    "delivery did not conserve inventory");
            for (int i=0;i<party.size();i++) {
                var part = w.part(ids.get(i));
                for (int k=0;k<part.required;k++) w.observe(ids.get(i),part.brief.task());
                run(party.get(i),i==0 ? "pv vote guild" : "pv vote commons");
            }
            var data = ledger.save(new CompoundTag(),level.registryAccess());
            var copy = new Ledger(data,level.registryAccess()).world;
            h.assertTrue(copy.active.canClose() && copy.bond(ids.get(0),ids.get(1)).deliveries==1,"NBT round trip failed");
            h.assertTrue(w.tick(60).outcome().equals(story.commons),"ballot mismatch");
            int finished=w.trails.completions;
            h.assertTrue(w.decision==Trails.Ending.REFUGE,"wrong ending");
            hold(orchard,kit.tool(Trails.Path.ORCHARD,w.decision));
            hold(rail,kit.tool(Trails.Path.RAIL,w.decision));
            run(orchard,"pv link Pathfinder");
            run(rail,"pv link Mason");
            h.assertTrue(w.trails.completions==finished,"missing campfire guard");
            h.setBlock(new BlockPos(2,2,2),net.minecraft.world.level.block.Blocks.CAMPFIRE);
            run(orchard,"pv link Pathfinder");
            run(rail,"pv link Mason");
            h.assertTrue(w.trails.completions==finished+2,"finale failed");
            Providence.LOG.info("Trails passed • Cobblemon={} • {} + {} • {}",cobble,
                    kit.tool(Trails.Path.ORCHARD,w.decision),kit.tool(Trails.Path.RAIL,w.decision),w.decision);
            first.getInventory().setItem(0,new ItemStack(item,story.amount*2));
            h.spawn(net.minecraft.world.entity.EntityType.VILLAGER,new BlockPos(2,2,1));
            run(first,"pv sell");
            run(first,"pv sell");
            h.assertTrue(first.getMainHandItem().getCount()==story.amount,"sale duplicated or lost");
            int earned = w.profile(ids.getFirst()).credits;
            run(first,"pv claim");
            run(first,"pv claim");
            h.assertTrue(earned>=2 && first.getInventory().countItem(Items.EMERALD)==earned,"claim duplicated or lost");
            Providence.LOG.info("Council passed • 4 connected delegates • Create={} • {} • {}",create,story,story.commons);
            // Return on the same identity after the villages and both mods have saved the player.
            var profile=first.getGameProfile();
            level.getServer().getPlayerList().remove(first);
            party.removeFirst();
            ServerPlayer returning=connect(level,profile,h.absolutePos(new BlockPos(1,2,1)));
            party.add(returning);
            run(returning,"pv claim");
            h.assertTrue(returning.getInventory().countItem(Items.EMERALD)==earned,"inventory changed across reconnect");
            Providence.LOG.info("Reconnect passed • emeralds preserved • no second claim");
            h.succeed();
        } finally {
            for (ServerPlayer p : party) {
                w.leave(p.getUUID());
                level.getServer().getPlayerList().remove(p);
            }
        }
    }

    private static final String[] names={"Sami","Noura","Mariam","Tarek"};
    private static UUID uid(int i){return new UUID(1234567,i+1);}
    private static void supply(ServerPlayer p, Story s){
        p.getInventory().setItem(0,new ItemStack(BuiltInRegistries.ITEM.get(ResourceLocation.parse(s.cargo)),s.amount));
    }
    private record Round(Plan plan, Map<String,Side> votes, String outcome, List<Integer> credits, List<Integer> trust) {}

    private static void replay(GameTestHelper h, java.nio.file.Path tapePath) {
        Round[] tape;
        try {
            tape=new com.google.gson.Gson().fromJson(java.nio.file.Files.readString(tapePath),Round[].class);
        } catch(java.io.IOException e) {
            throw new java.io.UncheckedIOException(e);
        }
        h.assertTrue(tape.length==6,"Expected six councils");
        int[][] gifts={{1,3},{0,3},{3,2},{2,1},{1,2},{0,1}};
        Skill[] roles={Skill.ENGINEER,Skill.MERCHANT,Skill.BUILDER,Skill.SCOUT};
        var l=h.getLevel();
        var players=l.getServer().getPlayerList();
        var pos=h.absolutePos(new BlockPos(1,2,1));
        var ledger=Ledger.get(l.getServer());
        var w=ledger.world;
        var kit=new Trails.Kit(true,true);
        h.assertTrue(ModList.get().isLoaded("create")&&ModList.get().isLoaded("cobblemon"),"missing mods");
        h.assertTrue(w.serial==0,"Use a clean world");
        var p=new ServerPlayer[4];
        h.spawn(net.minecraft.world.entity.EntityType.VILLAGER,new BlockPos(2,2,1));
        h.setBlock(new BlockPos(2,2,2),net.minecraft.world.level.block.Blocks.CAMPFIRE);
        try {
            for(int i=0;i<4;i++){
                p[i]=connect(l,new GameProfile(uid(i),names[i]),pos);
                for(int j=0;j<12;j++) w.observe(uid(i),roles[i]);
            }
            for(int n=1;n<=6;n++){
                if(n==3){players.remove(p[1]);p[1]=null;}
                if(n==4)p[1]=connect(l,new GameProfile(uid(1),names[1]),pos);
                var online=Arrays.stream(p).filter(Objects::nonNull).map(ServerPlayer::getUUID).toList();
                var cast=w.cast(online,true).orElseThrow();
                Round recorded=tape[n-1];
                var plan=recorded.plan();
                int[] gift=gifts[n-1];
                w.start(cast,plan,"Replay",600);
                for(int i=0;i<4;i++)if(p[i]!=null){
                    var part=w.part(uid(i));
                    var vote=recorded.votes().get(names[i]);
                    if(i==gift[0]){
                        int j=gift[1];
                        supply(p[i],plan.story());
                        run(p[i],"pv deliver "+names[j]);
                        h.assertTrue(part.delivered&&p[i].getMainHandItem().isEmpty(),"failed transfer");
                    }else for(int k=0;k<part.required;k++) w.observe(uid(i),part.brief.task());
                    run(p[i],"pv vote "+vote.name().toLowerCase(Locale.ROOT));
                    h.assertTrue(part.vote==vote,"vote failed");
                }
                var end=w.tick(180);
                h.assertTrue(end.outcome().equals(recorded.outcome()),"wrong outcome");
                if(n==1)for(int i=0;i<4;i++){
                    var path=i%2==0?Trails.Path.RAIL:Trails.Path.ORCHARD;
                    run(p[i],"pv trail "+path.name().toLowerCase(Locale.ROOT));
                    hold(p[i],kit.sample(path));run(p[i],"pv inspect");
                    h.assertTrue(w.trails.notes.get(uid(i)).sample,"failed inspection");
                }
                if(n>=2&&n<=5){
                    int a=n<4?0:2,b=n<4?3:1;
                    if(n%2==1){
                        hold(p[a],kit.tool(Trails.Path.RAIL,w.decision));
                        hold(p[b],kit.tool(Trails.Path.ORCHARD,w.decision));
                    }
                    run(p[a],"pv link "+names[b]);run(p[b],"pv link "+names[a]);
                }
                if(n==2||n==5||n==6){supply(p[1],plan.story());run(p[1],"pv sell");}
                for(int i=0;i<180;i++)w.tick(180);
                var copy = new Ledger(ledger.save(new CompoundTag(),l.registryAccess()),l.registryAccess()).world;
                h.assertTrue(copy.trails.completions==(n<3?0:n<5?2:4),"trail mismatch");
                int pair=0;
                for(int i=0;i<4;i++){
                    h.assertTrue(copy.profile(uid(i)).credits==recorded.credits().get(i),"credit mismatch "+names[i]+" in "+n);
                    for(int j=i+1;j<4;j++)
                        h.assertTrue(copy.bond(uid(i),uid(j)).trust()==recorded.trust().get(pair++),"trust mismatch");
                }
                Providence.LOG.info("REPLAY {} • {} players • {}",end.summary(),online.size(),copy.trails.context());
            }
            h.succeed();
        }finally{for(var player:p)if(player!=null)players.remove(player);}
    }
}
