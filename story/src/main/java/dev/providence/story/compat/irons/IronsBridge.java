package dev.providence.story.compat.irons;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.providence.story.Providence;
import dev.providence.story.bridge.CapabilityHandler;
import dev.providence.story.bridge.Feedback;
import dev.providence.story.bridge.GseClient;
import dev.providence.story.bridge.ZoneManager;
import dev.providence.story.compat.CompatUtil;
import io.redspace.ironsspellbooks.api.events.SpellOnCastEvent;
import io.redspace.ironsspellbooks.api.magic.MagicData;
import io.redspace.ironsspellbooks.api.registry.AttributeRegistry;
import io.redspace.ironsspellbooks.api.registry.SpellRegistry;
import io.redspace.ironsspellbooks.api.spells.AbstractSpell;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.ai.attributes.AttributeInstance;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.neoforge.common.NeoForge;

import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/**
 * Optional Iron's Spells 'n Spellbooks bridge. Never loaded unless ModList reports
 * "irons_spellbooks". Reads mana and learned spells, grants spells, and taps spell casts.
 */
public final class IronsBridge implements CapabilityHandler, AutoCloseable {
    private static final List<Descriptor> DESCRIPTORS = List.of(
            new Descriptor(
                    "irons:mana",
                    "Read a player's Iron's Spells mana, max mana, mana ratio, and current casting spell.",
                    Map.of("playerId", "string"),
                    List.of("irons", "query")
            ),
            new Descriptor(
                    "irons:spells",
                    "List a player's learned Iron's Spells spells and schools.",
                    Map.of("playerId", "string"),
                    List.of("irons", "query")
            ),
            new Descriptor(
                    "irons:teach_spell",
                    "Teach (or unlock) an Iron's Spells spell for a player.",
                    Map.of("playerId", "string", "spellId", "string"),
                    List.of("irons", "reward"),
                    "- irons:teach_spell({playerId, spellId}) — emit NOW if the NPC teaches or rewards the player with a spell",
                    List.of()
            )
    );

    private static final List<String> EVENT_TYPES = List.of(
            "irons:spell_cast",
            "irons:spell_learned"
    );

    private final MinecraftServer server;
    private final GseClient client;
    private final ZoneManager zones;

    public static CapabilityHandler create(MinecraftServer server, GseClient client, ZoneManager zones) {
        return new IronsBridge(server, client, zones);
    }

    private IronsBridge(MinecraftServer server, GseClient client, ZoneManager zones) {
        this.server = server;
        this.client = client;
        this.zones = zones;
        NeoForge.EVENT_BUS.register(this);
        Providence.LOG.info("Iron's Spells bridge initialized ({} capabilities).", DESCRIPTORS.size());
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
        return capabilityId.startsWith("irons:");
    }

    @Override
    public CommandResult execute(String capabilityId, JsonObject params) {
        try {
            return switch (capabilityId) {
                case "irons:mana" -> readMana(params);
                case "irons:spells" -> readSpells(params);
                case "irons:teach_spell" -> teachSpell(params);
                default -> CommandResult.failure("Unknown irons capability: " + capabilityId);
            };
        } catch (RuntimeException ex) {
            return CommandResult.failure(ex.getMessage());
        }
    }

    private CommandResult readMana(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");

        MagicData magicData = MagicData.getPlayerMagicData(player);
        float mana = magicData != null ? magicData.getMana() : 0f;
        AttributeInstance maxAttr = player.getAttribute(AttributeRegistry.MAX_MANA);
        float maxMana = maxAttr != null ? (float) maxAttr.getValue() : 0f;

        JsonObject out = new JsonObject();
        out.addProperty("mana", mana);
        out.addProperty("maxMana", maxMana);
        out.addProperty("manaPercent", maxMana > 0f ? Math.clamp(mana / maxMana, 0f, 1f) : 0f);
        out.addProperty("casting", magicData != null && magicData.isCasting());
        if (magicData != null && magicData.isCasting()) {
            String castingSpell = magicData.getCastingSpellId();
            if (castingSpell != null && !castingSpell.isBlank()) out.addProperty("castingSpell", castingSpell);
            out.addProperty("castingLevel", magicData.getCastingSpellLevel());
        }
        return CommandResult.success(out);
    }

    private CommandResult readSpells(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");

        JsonArray spells = new JsonArray();
        Set<String> schools = new TreeSet<>();
        if (SpellRegistry.REGISTRY != null) {
            for (AbstractSpell spell : SpellRegistry.REGISTRY) {
                if (spell == null || !spell.isLearned(player)) continue;
                spells.add(spell.getSpellId());
                var school = spell.getSchoolType();
                if (school != null && school.getId() != null) schools.add(school.getId().toString());
            }
        }
        JsonArray schoolArray = new JsonArray();
        for (String school : schools) schoolArray.add(school);

        JsonObject out = new JsonObject();
        out.add("spells", spells);
        out.addProperty("count", spells.size());
        out.add("schools", schoolArray);
        out.addProperty("schoolCount", schoolArray.size());
        return CommandResult.success(out);
    }

    private CommandResult teachSpell(JsonObject params) {
        ServerPlayer player = CompatUtil.player(server, params);
        if (player == null) return CommandResult.failure("Player offline");
        if (!params.has("spellId") || !params.get("spellId").isJsonPrimitive()) {
            return CommandResult.failure("spellId is required");
        }
        String spellId = params.get("spellId").getAsString();
        AbstractSpell spell = resolveSpell(spellId);
        if (spell == null) return CommandResult.failure("Unknown Iron's Spells spell: " + spellId);

        MagicData magicData = MagicData.getPlayerMagicData(player);
        if (magicData == null) return CommandResult.failure("Player magic data unavailable");
        boolean alreadyKnown = spell.isLearned(player);
        if (!alreadyKnown) {
            magicData.getSyncedData().learnSpell(spell, true);
            Feedback.notify(player, "Learned spell: " + spell.getSpellName() + ".");
        }

        JsonObject out = new JsonObject();
        out.addProperty("spellId", spell.getSpellId());
        out.addProperty("alreadyKnown", alreadyKnown);
        out.addProperty("learned", true);
        if (!alreadyKnown) {
            JsonObject payload = new JsonObject();
            payload.addProperty("spellId", spell.getSpellId());
            if (spell.getSchoolType() != null && spell.getSchoolType().getId() != null) {
                payload.addProperty("school", spell.getSchoolType().getId().toString());
            }
            CompatUtil.event(client, zones, "irons:spell_learned", player, payload);
        }
        return CommandResult.success(out);
    }

    private static AbstractSpell resolveSpell(String spellId) {
        if (SpellRegistry.REGISTRY == null) return null;
        ResourceLocation id = ResourceLocation.tryParse(spellId);
        if (id != null) {
            AbstractSpell direct = SpellRegistry.REGISTRY.get(id);
            if (direct != null) return direct;
        }
        for (AbstractSpell candidate : SpellRegistry.REGISTRY) {
            if (candidate == null) continue;
            if (candidate.getSpellId().equals(spellId)
                    || candidate.getSpellResource().toString().equals(spellId)
                    || candidate.getSpellResource().getPath().equals(spellId)) {
                return candidate;
            }
        }
        return null;
    }

    @SubscribeEvent
    public void onSpellCast(SpellOnCastEvent event) {
        if (!(event.getEntity() instanceof ServerPlayer player)) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("spellId", event.getSpellId());
        payload.addProperty("spellLevel", event.getSpellLevel());
        payload.addProperty("manaCost", event.getManaCost());
        if (event.getCastSource() != null) {
            payload.addProperty("castSource", event.getCastSource().name().toLowerCase(Locale.ROOT));
        }
        if (event.getSchoolType() != null && event.getSchoolType().getId() != null) {
            payload.addProperty("school", event.getSchoolType().getId().toString());
        }
        CompatUtil.event(client, zones, "irons:spell_cast", player, payload);
    }

    @Override
    public void close() {
        NeoForge.EVENT_BUS.unregister(this);
    }
}
