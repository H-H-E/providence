package dev.providence.story.client;

import com.mojang.blaze3d.vertex.PoseStack;
import dev.providence.story.npc.StoryNpcEntity;
import net.minecraft.client.model.HumanoidModel;
import net.minecraft.client.model.geom.ModelLayers;
import net.minecraft.client.renderer.MultiBufferSource;
import net.minecraft.client.renderer.entity.EntityRendererProvider;
import net.minecraft.client.renderer.entity.HumanoidMobRenderer;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;

import java.util.Set;

/** Client-only renderer for StoryNpcEntity using bundled 64x64 humanoid skin presets. */
public final class StoryNpcRenderer extends HumanoidMobRenderer<StoryNpcEntity, HumanoidModel<StoryNpcEntity>> {
    private static final Set<String> PRESETS = Set.of("professor", "rival", "warden", "leader");

    public StoryNpcRenderer(EntityRendererProvider.Context ctx) {
        super(ctx, new HumanoidModel<>(ctx.bakeLayer(ModelLayers.PLAYER)), 0.5F);
    }

    public static ResourceLocation textureForPreset(String preset) {
        if (preset == null || !PRESETS.contains(preset)) preset = "warden";
        return ResourceLocation.fromNamespaceAndPath("providence_story", "textures/entity/npc/" + preset + ".png");
    }

    @Override
    public ResourceLocation getTextureLocation(StoryNpcEntity npc) {
        return textureForPreset(npc.skinPreset());
    }

    @Override
    protected void renderNameTag(
            StoryNpcEntity npc,
            Component displayName,
            PoseStack poseStack,
            MultiBufferSource buffer,
            int packedLight,
            float partialTick
    ) {
        super.renderNameTag(npc, displayName, poseStack, buffer, packedLight, partialTick);
        String role = npc.roleTitle();
        if (role != null && !role.isBlank()) {
            poseStack.pushPose();
            poseStack.translate(0.0, -0.26, 0.0);
            super.renderNameTag(npc, Component.literal(role).withStyle(s -> s.withColor(0x94A3B8)),
                    poseStack, buffer, packedLight, partialTick);
            poseStack.popPose();
        }
    }
}
