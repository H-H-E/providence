package dev.providence.story.npc;

import dev.providence.story.Providence;
import net.minecraft.core.BlockPos;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.network.chat.Component;
import net.minecraft.network.syncher.EntityDataAccessor;
import net.minecraft.network.syncher.EntityDataSerializers;
import net.minecraft.network.syncher.SynchedEntityData;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.damagesource.DamageSource;
import net.minecraft.world.entity.EntityType;
import net.minecraft.world.entity.Mob;
import net.minecraft.world.entity.PathfinderMob;
import net.minecraft.world.entity.ai.attributes.AttributeSupplier;
import net.minecraft.world.entity.ai.attributes.Attributes;
import net.minecraft.world.entity.ai.goal.FloatGoal;
import net.minecraft.world.entity.ai.goal.Goal;
import net.minecraft.world.entity.ai.goal.LookAtPlayerGoal;
import net.minecraft.world.entity.ai.goal.RandomLookAroundGoal;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.level.Level;

import java.util.ArrayList;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.List;
import java.util.Random;
import java.util.Set;

/**
 * Custom NeoForge humanoid Story NPC decoupled from Cobblemon NPC internals so
 * Providence has zero hard dependencies on external content mods.
 * Movement modes (anchored / patrol / wandering) execute deterministically on-server.
 */
public class StoryNpcEntity extends PathfinderMob {
    private static final EntityDataAccessor<String> DATA_ACTOR_ID = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);
    private static final EntityDataAccessor<String> DATA_DISPLAY_NAME = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);
    private static final EntityDataAccessor<String> DATA_ROLE_TITLE = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);
    private static final EntityDataAccessor<String> DATA_SKIN_PRESET = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);
    private static final EntityDataAccessor<String> DATA_BADGE_COLOR = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);
    private static final EntityDataAccessor<String> DATA_MOVEMENT_MODE = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);
    private static final EntityDataAccessor<String> DATA_TALKING_TO = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);
    private static final EntityDataAccessor<String> DATA_SHOP_ID = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);
    private static final EntityDataAccessor<String> DATA_SHOP_MODE = SynchedEntityData.defineId(StoryNpcEntity.class, EntityDataSerializers.STRING);

    private BlockPos homePos = BlockPos.ZERO;
    private int homeRadius = 12;
    private double overhearRadius = 10.0;
    private boolean protectedNpc = true;
    private String zoneId = "";
    private List<int[]> patrolWaypoints = new ArrayList<>();
    /** Players with an open dialogue instance for this NPC (several for parallel-conversation NPCs). */
    private final Set<String> talkingPlayers = new HashSet<>();

    public StoryNpcEntity(EntityType<? extends PathfinderMob> type, Level level) {
        super(type, level);
        this.setPersistenceRequired();
        this.setInvulnerable(true);
        this.setCustomNameVisible(true);
    }

    public static AttributeSupplier.Builder createAttributes() {
        return Mob.createMobAttributes()
                .add(Attributes.MAX_HEALTH, 40.0)
                .add(Attributes.MOVEMENT_SPEED, 0.25)
                .add(Attributes.FOLLOW_RANGE, 24.0);
    }

    @Override
    protected void defineSynchedData(SynchedEntityData.Builder builder) {
        super.defineSynchedData(builder);
        builder.define(DATA_ACTOR_ID, "");
        builder.define(DATA_DISPLAY_NAME, "Story NPC");
        builder.define(DATA_ROLE_TITLE, "Traveller");
        builder.define(DATA_SKIN_PRESET, "warden");
        builder.define(DATA_BADGE_COLOR, "#60a5fa");
        builder.define(DATA_MOVEMENT_MODE, "anchored");
        builder.define(DATA_TALKING_TO, "");
        builder.define(DATA_SHOP_ID, "");
        builder.define(DATA_SHOP_MODE, "dialogue_and_shop");
    }

    @Override
    protected void registerGoals() {
        this.goalSelector.addGoal(0, new FloatGoal(this));
        this.goalSelector.addGoal(2, new ZoneBehaviorGoal(this));
        this.goalSelector.addGoal(3, new LookAtPlayerGoal(this, Player.class, 8.0F));
        this.goalSelector.addGoal(4, new RandomLookAroundGoal(this));
    }

    public String actorId() { return entityData.get(DATA_ACTOR_ID); }
    public String displayName() { return entityData.get(DATA_DISPLAY_NAME); }
    public String roleTitle() { return entityData.get(DATA_ROLE_TITLE); }
    public String skinPreset() { return entityData.get(DATA_SKIN_PRESET); }
    public String badgeColor() { return entityData.get(DATA_BADGE_COLOR); }
    public String movementMode() { return entityData.get(DATA_MOVEMENT_MODE); }
    public String talkingTo() { return entityData.get(DATA_TALKING_TO); }
    public boolean hasTalkers() { return !talkingPlayers.isEmpty(); }
    public String shopId() { return entityData.get(DATA_SHOP_ID); }
    public String shopMode() { return entityData.get(DATA_SHOP_MODE); }
    public String zoneId() { return zoneId; }
    public double overhearRadius() { return overhearRadius; }
    public BlockPos homePos() { return homePos; }
    public int homeRadius() { return homeRadius; }

    public void setShop(String shopId, String shopMode) {
        entityData.set(DATA_SHOP_ID, shopId == null ? "" : shopId);
        entityData.set(DATA_SHOP_MODE, (shopMode == null || shopMode.isBlank()) ? "dialogue_and_shop" : shopMode);
    }

    public void setPatrolWaypoints(List<int[]> waypoints) {
        this.patrolWaypoints = waypoints == null ? new ArrayList<>() : new ArrayList<>(waypoints);
    }

    public void configure(
            String actorId,
            String name,
            String role,
            String zoneId,
            BlockPos homePos,
            int radius,
            String movementMode,
            String skinPreset,
            String badgeColor,
            double overhearRadius,
            boolean isProtected
    ) {
        entityData.set(DATA_ACTOR_ID, actorId);
        entityData.set(DATA_DISPLAY_NAME, name);
        entityData.set(DATA_ROLE_TITLE, role);
        entityData.set(DATA_SKIN_PRESET, skinPreset == null || skinPreset.isBlank() ? "warden" : skinPreset);
        entityData.set(DATA_BADGE_COLOR, badgeColor == null || badgeColor.isBlank() ? "#60a5fa" : badgeColor);
        entityData.set(DATA_MOVEMENT_MODE, movementMode == null || movementMode.isBlank() ? "anchored" : movementMode);
        this.zoneId = zoneId == null ? "" : zoneId;
        this.homePos = homePos;
        this.homeRadius = Math.clamp(radius, 3, 64);
        this.overhearRadius = Math.clamp(overhearRadius, 2.0, 48.0);
        this.protectedNpc = isProtected;
        this.setInvulnerable(isProtected);
        this.setCustomName(Component.literal(name));
    }

    public void assignZone(String zoneId, BlockPos homePos, int radius, String movementMode) {
        this.zoneId = zoneId;
        this.homePos = homePos;
        this.homeRadius = Math.clamp(radius, 3, 64);
        if (movementMode != null && !movementMode.isBlank()) {
            entityData.set(DATA_MOVEMENT_MODE, movementMode);
        }
    }

    public void addTalker(String playerUuid) {
        if (playerUuid == null || playerUuid.isBlank()) return;
        talkingPlayers.add(playerUuid);
        entityData.set(DATA_TALKING_TO, playerUuid);
    }

    public void removeTalker(String playerUuid) {
        if (playerUuid != null) talkingPlayers.remove(playerUuid);
        if (talkingPlayers.isEmpty()) {
            entityData.set(DATA_TALKING_TO, "");
        } else {
            entityData.set(DATA_TALKING_TO, talkingPlayers.iterator().next());
        }
    }

    public void clearTalkers() {
        talkingPlayers.clear();
        entityData.set(DATA_TALKING_TO, "");
    }

    @Override
    protected InteractionResult mobInteract(Player player, InteractionHand hand) {
        if (hand != InteractionHand.MAIN_HAND) return InteractionResult.PASS;
        if (!level().isClientSide && player instanceof ServerPlayer sp) {
            if (!shopId().isEmpty() && "direct".equals(shopMode())) {
                Providence.handleNpcShopOpen(sp, this);
            } else {
                Providence.handleNpcInteract(sp, this);
            }
        }
        return InteractionResult.sidedSuccess(level().isClientSide);
    }

    @Override
    public boolean hurt(DamageSource source, float amount) {
        if (protectedNpc) return false;
        return super.hurt(source, amount);
    }

    @Override
    public boolean removeWhenFarAway(double distanceToClosestPlayer) {
        return false;
    }

    @Override
    public boolean isPushable() {
        return !"anchored".equals(movementMode());
    }

    @Override
    public void addAdditionalSaveData(CompoundTag tag) {
        super.addAdditionalSaveData(tag);
        tag.putString("ActorId", actorId());
        tag.putString("DisplayName", displayName());
        tag.putString("RoleTitle", roleTitle());
        tag.putString("SkinPreset", skinPreset());
        tag.putString("BadgeColor", badgeColor());
        tag.putString("MovementMode", movementMode());
        tag.putString("ZoneId", zoneId);
        tag.putInt("HomeX", homePos.getX());
        tag.putInt("HomeY", homePos.getY());
        tag.putInt("HomeZ", homePos.getZ());
        tag.putInt("HomeRadius", homeRadius);
        tag.putDouble("OverhearRadius", overhearRadius);
        tag.putBoolean("ProtectedNpc", protectedNpc);
        tag.putString("ShopId", shopId());
        tag.putString("ShopMode", shopMode());
    }

    @Override
    public void readAdditionalSaveData(CompoundTag tag) {
        super.readAdditionalSaveData(tag);
        configure(
                tag.getString("ActorId"),
                tag.getString("DisplayName"),
                tag.getString("RoleTitle"),
                tag.getString("ZoneId"),
                new BlockPos(tag.getInt("HomeX"), tag.getInt("HomeY"), tag.getInt("HomeZ")),
                tag.contains("HomeRadius") ? tag.getInt("HomeRadius") : 12,
                tag.getString("MovementMode"),
                tag.getString("SkinPreset"),
                tag.getString("BadgeColor"),
                tag.contains("OverhearRadius") ? tag.getDouble("OverhearRadius") : 10.0,
                !tag.contains("ProtectedNpc") || tag.getBoolean("ProtectedNpc")
        );
        setShop(tag.getString("ShopId"), tag.getString("ShopMode"));
    }

    /** Deterministic zone AI: anchored stays on mark, patrol walks cardinal waypoints, wandering roams zone. */
    private static final class ZoneBehaviorGoal extends Goal {
        private final StoryNpcEntity npc;
        private final Random rng = new Random();
        private int cooldown;
        private int patrolStep;

        ZoneBehaviorGoal(StoryNpcEntity npc) {
            this.npc = npc;
            this.setFlags(EnumSet.of(Flag.MOVE));
        }

        @Override
        public boolean canUse() {
            if (npc.hasTalkers() || npc.homePos.equals(BlockPos.ZERO)) return false;
            if (cooldown > 0) {
                cooldown--;
                return false;
            }
            String mode = npc.movementMode();
            if ("anchored".equals(mode)) {
                return npc.blockPosition().distSqr(npc.homePos) > 4.0;
            }
            return true;
        }

        @Override
        public void start() {
            String mode = npc.movementMode();
            if ("anchored".equals(mode)) {
                npc.getNavigation().moveTo(npc.homePos.getX() + 0.5, npc.homePos.getY(), npc.homePos.getZ() + 0.5, 0.85);
                cooldown = 60;
                return;
            }
            int r = Math.max(3, Math.min(8, npc.homeRadius / 2));
            int tx, ty = npc.homePos.getY(), tz;
            if ("patrol".equals(mode)) {
                if (!npc.patrolWaypoints.isEmpty()) {
                    int[] wp = npc.patrolWaypoints.get(patrolStep++ % npc.patrolWaypoints.size());
                    tx = wp[0];
                    ty = wp[1];
                    tz = wp[2];
                } else {
                    int[][] corners = {{r, 0}, {0, r}, {-r, 0}, {0, -r}};
                    int[] c = corners[patrolStep++ % 4];
                    tx = npc.homePos.getX() + c[0];
                    tz = npc.homePos.getZ() + c[1];
                }
                cooldown = 100;
            } else {
                tx = npc.homePos.getX() + rng.nextInt(r * 2 + 1) - r;
                tz = npc.homePos.getZ() + rng.nextInt(r * 2 + 1) - r;
                cooldown = 80 + rng.nextInt(80);
            }
            npc.getNavigation().moveTo(tx + 0.5, ty, tz + 0.5, 0.72);
        }
    }
}
