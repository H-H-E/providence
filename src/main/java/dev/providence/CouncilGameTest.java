package dev.providence;

import com.mojang.authlib.GameProfile;
import dev.providence.core.Campaign;
import dev.providence.core.Director;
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
        var profile = new GameProfile(UUID.randomUUID(),name);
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

    @GameTest(template="council",timeoutTicks=160)
    public static void tradeAndVote(GameTestHelper h) {
        ServerLevel level = h.getLevel();
        Ledger ledger = Ledger.get(level.getServer());
        Campaign w = ledger.world;
        boolean create = ModList.get().isLoaded("create");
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
            Casting c = w.cast(ids,create).orElseThrow();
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
            int earned = w.profile(ids.getFirst()).credits;
            run(first,"pv claim");
            run(first,"pv claim");
            h.assertTrue(earned>=2 && first.getInventory().countItem(Items.EMERALD)==earned,"claim duplicated or lost");
            Providence.LOG.info("Council passed • 4 connected delegates • Create={} • {} • {}",create,story,story.commons);
            h.succeed();
        } finally {
            for (ServerPlayer p : party) {
                w.leave(p.getUUID());
                level.getServer().getPlayerList().remove(p);
            }
        }
    }
}
