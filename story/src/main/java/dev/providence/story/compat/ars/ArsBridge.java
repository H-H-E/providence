package dev.providence.story.compat.ars;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.hollingsworth.arsnouveau.api.event.SpellCastEvent;
import com.hollingsworth.arsnouveau.api.registry.GlyphRegistry;
import com.hollingsworth.arsnouveau.api.spell.AbstractSpellPart;
import com.hollingsworth.arsnouveau.api.util.ManaUtil;
import com.hollingsworth.arsnouveau.common.capability.ANPlayerDataCap;
import com.hollingsworth.arsnouveau.setup.registry.CapabilityRegistry;
import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.Feedback;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.CompatUtil;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.LivingEntity;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.neoforge.common.NeoForge;

import java.util.List;
import java.util.Map;
import java.util.TreeSet;

/**
 * Optional Ars Nouveau bridge. Never loaded unless ModList reports "ars_nouveau".
 * Reads mana and known glyphs, unlocks glyphs, and taps spell casts.
 */
public final class ArsBridge implements CapabilityHandler, AutoCloseable {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor(
                    "ars:mana",
                    "Read a player's Ars Nouveau mana, max mana, regen, and mana ratio.",
                    Map.of("playerId", "string"),
                    List.of("ars", "query")
            ),
            new Descriptor(
                    "ars:glyphs",
                    "List the Ars Nouveau glyphs a player knows.",
                    Map.of("playerId", "string"),
                    List.of("ars", "query")
            ),
            new Descriptor(
                    "ars:unlock_glyph",
                    "Unlock/teach an Ars Nouveau glyph for a player.",
                    Map.of("playerId", "string", "glyphId", "string"),
                    List.of("ars", "reward"),
                    "- ars:unlock_glyph({playerId, glyphId}) — emit NOW if the NPC teaches or rewards the player with an Ars Nouveau glyph",
                    List.of()
            )
    );

    private static final List<String> EVENT_TYPES = List.of(
            "ars:spell_cast",
            "ars:glyph_unlocked"
    );

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;

    public static CapabilityHandler create(MinecraftServer server, GseClient client, ZoneManager zones) {
        return new ArsBridge(server, client, zones);
    }

    private ArsBridge(MinecraftServer server, GseClient client, ZoneManager zones) {
        this.server = server;
        this.client = client;
        this.zones = zones;
        NeoForge.EVENT_BUS.register(this);
        Providence.LOG.info("Ars Nouveau bridge initialized ({} capabilities).", DESCRIPTORS.size());
    }

    @Override
    public List<Descriptor> descriptors() {
        return DESCRIPTORS;
    }

    @Override
    public List<String> eventTypes() {
        return EVENT_TYPES;
    }

    @Override
    public boolean supports(String capabilityId) {
        return capabilityId.startsWith("ars:");
    }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return switch (capabilityId) {
                case "ars:mana" -> readMana(params);
                case "ars:glyphs" -> readGlyphs(params);
                case "ars:unlock_glyph" -> unlockGlyph(params);
                default -> CommandResult.failure("Unknown ars capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }

    private CommandResult readMana(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");

        double mana = ManaUtil.getCurrentMana(player);
        int maxMana = ManaUtil.getMaxMana(player);
        double regen = ManaUtil.getManaRegen(player);

        JsonObject out = new JsonObject();
        out.addProperty("mana", mana);
        out.addProperty("maxMana", maxMana);
        out.addProperty("manaPercent", maxMana > 0 ? Math.clamp(mana / maxMana, 0.0, 1.0) : 0.0);
        out.addProperty("manaRegen", regen);
        return CommandResult.success(out);
    }

    private CommandResult readGlyphs(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");

        TreeSet<String> ids = new TreeSet<>();
        ANPlayerDataCap data = CapabilityRegistry.getPlayerDataCap(player);
        if (data != null) {
            for (AbstractSpellPart part : data.getKnownGlyphs()) {
                if (part == null) continue;
                ResourceLocation id = part.getRegistryName();
                if (id != null) ids.add(id.toString());
            }
        }
        JsonArray glyphs = new JsonArray();
        for (String id : ids) glyphs.add(id);

        JsonObject out = new JsonObject();
        out.add("glyphs", glyphs);
        out.addProperty("count", glyphs.size());
        out.addProperty("availableCount", GlyphRegistry.getSpellpartMap().size());
        return CommandResult.success(out);
    }

    private CommandResult unlockGlyph(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");
        if (!params.has("glyphId") || !params.get("glyphId").isJsonPrimitive()) {
            return CommandResult.failure("glyphId is required");
        }
        String glyphId = params.get("glyphId").getAsString();
        ResourceLocation rl = ResourceLocation.tryParse(glyphId);
        AbstractSpellPart part = rl != null ? GlyphRegistry.getSpellPart(rl) : null;
        if (part == null) return CommandResult.failure("Unknown Ars glyph: " + glyphId);

        ANPlayerDataCap data = CapabilityRegistry.getPlayerDataCap(player);
        if (data == null) return CommandResult.failure("Player Ars data unavailable");
        boolean alreadyKnown = data.knowsGlyph(part);
        boolean unlocked = alreadyKnown || data.unlockGlyph(part);
        if (unlocked && !alreadyKnown) {
            data.syncToClient(player);
            Feedback.notify(player, "Unlocked glyph: " + part.getLocaleName() + ".");
        }

        JsonObject out = new JsonObject();
        out.addProperty("glyphId", part.getRegistryName() != null ? part.getRegistryName().toString() : glyphId);
        out.addProperty("alreadyKnown", alreadyKnown);
        out.addProperty("unlocked", unlocked);
        if (unlocked && !alreadyKnown) {
            JsonObject payload = new JsonObject();
            payload.addProperty("glyphId", out.get("glyphId").getAsString());
            CompatUtil.event(client, zones, "ars:glyph_unlocked", player, payload);
        }
        return CommandResult.success(out);
    }

    @SubscribeEvent
    public void onSpellCast(SpellCastEvent event) {
        if (event.context == null) return;
        LivingEntity caster = event.context.getUnwrappedCaster();
        if (!(caster instanceof ServerPlayer player)) return;

        JsonObject payload = new JsonObject();
        if (event.spell != null) {
            String name = event.spell.name();
            if (name != null && !name.isBlank()) payload.addProperty("spellName", name);
            JsonArray glyphs = new JsonArray();
            for (ResourceLocation glyph : event.spell.serializeRecipe()) {
                if (glyph != null) glyphs.add(glyph.toString());
            }
            payload.add("glyphs", glyphs);
            payload.addProperty("cost", event.spell.getCost());
        }
        CompatUtil.event(client, zones, "ars:spell_cast", player, payload);
    }

    @Override
    public void close() {
        NeoForge.EVENT_BUS.unregister(this);
    }
}
