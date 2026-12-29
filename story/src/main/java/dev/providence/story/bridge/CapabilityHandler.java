package dev.providence.story.bridge;

import com.google.gson.JsonObject;

import java.util.List;
import java.util.Map;

/** Decoupled extension hook so optional integrations (like Cobblemon) register zero-dependency capabilities. */
public interface CapabilityHandler {
    record Descriptor(String id, String description, Map<String, String> parameters, List<String> tags) {}

    record CommandResult(boolean ok, JsonObject result, String error) {
        public static CommandResult success(JsonObject data) { return new CommandResult(true, data, null); }
        public static CommandResult failure(String error) { return new CommandResult(false, null, error); }
    }

    List<Descriptor> descriptors();

    List<String> eventTypes();

    boolean supports(String capabilityId);

    CommandResult execute(String capabilityId, JsonObject params);
}
