package dev.providence.story.bridge;

import com.google.gson.*;
import dev.providence.story.Providence;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

/**
 * Asynchronous Java 21 WebSocket client for the Providence GSE sidecar.
 * All network I/O runs off the server thread. Inbound commands are queued
 * into a lock-free ConcurrentLinkedQueue and drained on ServerTickEvent.Post.
 */
public final class GseClient implements AutoCloseable {
    public record InboundCommand(String commandId, String capability, JsonObject params) {}

    private static final Gson JSON = new Gson();
    private final HttpClient http;
    private final String url;
    private final String authToken;
    private final Supplier<JsonObject> helloSupplier;
    private final ConcurrentLinkedQueue<InboundCommand> inboundQueue = new ConcurrentLinkedQueue<>();
    private final ConcurrentLinkedQueue<String> outboundQueue = new ConcurrentLinkedQueue<>();
    private final AtomicBoolean sending = new AtomicBoolean(false);
    private final AtomicBoolean connecting = new AtomicBoolean(false);
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private volatile WebSocket socket;
    private volatile boolean connected;
    private volatile String activeStory = "disconnected";
    private volatile List<String> activeCapabilities = List.of();
    private final StringBuilder partial = new StringBuilder();
    private volatile long nextConnectAttemptAtMs = 0L;
    private final long reconnectIntervalMs;

    public GseClient(String url, String authToken, int reconnectSeconds, Supplier<JsonObject> helloSupplier) {
        this.url = url;
        this.authToken = authToken == null ? "" : authToken.trim();
        this.reconnectIntervalMs = Math.max(2000L, reconnectSeconds * 1000L);
        this.helloSupplier = helloSupplier;
        var clientBuilder = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .version(HttpClient.Version.HTTP_1_1);
        if (url != null && (url.contains("://127.0.0.1") || url.contains("://localhost"))) {
            clientBuilder.proxy(HttpClient.Builder.NO_PROXY);
        }
        this.http = clientBuilder.build();
    }

    public boolean isConnected() {
        return connected && socket != null;
    }

    public String activeStory() {
        return activeStory;
    }

    public List<String> activeCapabilities() {
        return activeCapabilities;
    }

    public void ensureConnected() {
        if (closed.get() || isConnected() || connecting.get()) return;
        long now = System.currentTimeMillis();
        if (now < nextConnectAttemptAtMs) return;
        connectNow();
    }

    public void connectNow() {
        if (closed.get() || !connecting.compareAndSet(false, true)) return;
        nextConnectAttemptAtMs = System.currentTimeMillis() + reconnectIntervalMs;
        final JsonObject hello;
        try {
            hello = helloSupplier.get();
        } catch (Throwable ex) {
            connecting.set(false);
            Providence.LOG.warn("Failed to build GSE hello payload: {}", ex.toString());
            return;
        }
        try {
            var builder = http.newWebSocketBuilder().connectTimeout(Duration.ofSeconds(5));
            if (!authToken.isEmpty()) {
                builder.header("Authorization", "Bearer " + authToken);
            }
            builder.buildAsync(URI.create(url), new Listener()).whenComplete((ws, err) -> {
                connecting.set(false);
                try {
                    if (err != null) {
                        connected = false;
                        socket = null;
                        Providence.LOG.warn("GSE sidecar not reachable at {} ({})", url, err.toString());
                        return;
                    }
                    outboundQueue.clear();
                    sending.set(false);
                    socket = ws;
                    connected = true;
                    sendRaw(hello);
                    Providence.LOG.info("Connected to Providence GSE at {}", url);
                } catch (Throwable ex) {
                    Providence.LOG.warn("GSE post-connect handler failed: {}", ex.toString());
                }
            });
        } catch (RuntimeException ex) {
            connecting.set(false);
            connected = false;
            Providence.LOG.warn("Invalid GSE URL '{}': {}", url, ex.getMessage());
        }
    }

    public InboundCommand pollCommand() {
        return inboundQueue.poll();
    }

    private final java.util.Set<String> listeners = java.util.concurrent.ConcurrentHashMap.newKeySet();

    // Players are auto-enrolled on login; withdraw only happens on logout (Story has no /pvs leave opt-out).
    public boolean participates(String id) { return listeners.contains(id); }
    public void enroll(String id) { listeners.add(id); }
    public void withdraw(String id) { listeners.remove(id); }

    public void sendEvent(
            String eventType,
            String playerId,
            String playerName,
            String zoneId,
            String actorId,
            List<String> nearbyPlayerIds,
            JsonObject payload
    ) {
        if (!isConnected() || (playerId != null && !participates(playerId))) return;
        JsonObject msg = new JsonObject();
        msg.addProperty("type", "event");
        msg.addProperty("eventId", "ev_" + UUID.randomUUID().toString().substring(0, 12));
        msg.addProperty("eventType", eventType);
        msg.addProperty("timestamp", System.currentTimeMillis());
        if (playerId != null) msg.addProperty("playerId", playerId);
        if (playerName != null) msg.addProperty("playerName", playerName);
        if (zoneId != null) msg.addProperty("zoneId", zoneId);
        if (actorId != null) msg.addProperty("actorId", actorId);
        JsonArray nearby = new JsonArray();
        if (nearbyPlayerIds != null) {
            for (String id : nearbyPlayerIds) nearby.add(id);
        }
        msg.add("nearbyPlayerIds", nearby);
        msg.add("payload", payload == null ? new JsonObject() : payload);
        sendRaw(msg);
    }

    /**
     * Sends a server-scoped event with no playerId/playerName (e.g. core:proximity).
     * Matches the protocol EventMessage schema where player fields are optional.
     */
    public void sendServerEvent(String eventType, JsonObject payload) {
        if (!isConnected()) return;
        JsonObject msg = new JsonObject();
        msg.addProperty("type", "event");
        msg.addProperty("eventId", "ev_" + UUID.randomUUID().toString().substring(0, 12));
        msg.addProperty("eventType", eventType);
        msg.addProperty("timestamp", System.currentTimeMillis());
        msg.add("nearbyPlayerIds", new JsonArray());
        msg.add("payload", payload == null ? new JsonObject() : payload);
        sendRaw(msg);
    }

    public void sendAck(String commandId, boolean ok, JsonObject result, String error) {
        if (!isConnected()) return;
        JsonObject ack = new JsonObject();
        ack.addProperty("type", "command_ack");
        ack.addProperty("commandId", commandId);
        ack.addProperty("ok", ok);
        if (result != null) ack.add("result", result);
        if (error != null) ack.addProperty("error", error);
        sendRaw(ack);
    }

    public void sendRaw(JsonObject obj) {
        if (this.socket == null) return;
        outboundQueue.add(JSON.toJson(obj));
        drainOutbound();
    }

    private void drainOutbound() {
        WebSocket ws = this.socket;
        if (ws == null || !sending.compareAndSet(false, true)) return;
        String next = outboundQueue.poll();
        if (next == null) {
            sending.set(false);
            if (!outboundQueue.isEmpty() && this.socket != null) drainOutbound();
            return;
        }
        try {
            ws.sendText(next, true).whenComplete((ignored, err) -> {
                if (err != null) {
                    Providence.LOG.warn("GSE sendText failed: {}", err.toString());
                }
                sending.set(false);
                if (!outboundQueue.isEmpty() && this.socket != null) drainOutbound();
            });
        } catch (RuntimeException ex) {
            Providence.LOG.warn("GSE sendText threw: {}", ex.toString());
            sending.set(false);
        }
    }

    private void handleText(String text) {
        try {
            JsonObject obj = JsonParser.parseString(text).getAsJsonObject();
            String type = obj.has("type") ? obj.get("type").getAsString() : "";
            switch (type) {
                case "welcome" -> {
                    activeStory = obj.has("storyTitle") ? obj.get("storyTitle").getAsString() : "connected";
                    if (obj.has("activeCapabilities") && obj.get("activeCapabilities").isJsonArray()) {
                        var list = new java.util.ArrayList<String>();
                        for (JsonElement e : obj.getAsJsonArray("activeCapabilities")) list.add(e.getAsString());
                        activeCapabilities = List.copyOf(list);
                    }
                    Providence.LOG.info("GSE welcome: story='{}' activeCaps={}", activeStory, activeCapabilities.size());
                }
                case "command" -> {
                    String id = obj.get("commandId").getAsString();
                    String cap = obj.get("capability").getAsString();
                    JsonObject params = obj.has("params") && obj.get("params").isJsonObject()
                            ? obj.getAsJsonObject("params")
                            : new JsonObject();
                    inboundQueue.add(new InboundCommand(id, cap, params));
                }
                case "ping" -> {
                    JsonObject pong = new JsonObject();
                    pong.addProperty("type", "pong");
                    pong.addProperty("timestamp", System.currentTimeMillis());
                    sendRaw(pong);
                }
                default -> {}
            }
        } catch (RuntimeException ex) {
            Providence.LOG.warn("Malformed inbound GSE message ignored: {}", ex.getMessage());
        }
    }

    @Override
    public void close() {
        closed.set(true);
        connected = false;
        WebSocket ws = this.socket;
        this.socket = null;
        if (ws != null) {
            try {
                ws.sendClose(WebSocket.NORMAL_CLOSURE, "server stopping");
            } catch (RuntimeException ignored) {}
        }
    }

    public static JsonObject buildHello(
            String worldId,
            List<CapabilityHandler.Descriptor> descriptors,
            List<String> eventTypes,
            JsonArray zones,
            JsonArray onlinePlayers
    ) {
        JsonObject hello = new JsonObject();
        hello.addProperty("type", "hello");
        hello.addProperty("protocolVersion", "1");
        hello.addProperty("worldId", worldId);
        hello.addProperty("adapter", "neoforge-1.21.1");
        JsonArray caps = new JsonArray();
        for (var d : descriptors) {
            JsonObject c = new JsonObject();
            c.addProperty("id", d.id());
            c.addProperty("description", d.description());
            JsonObject p = new JsonObject();
            for (Map.Entry<String, String> e : d.parameters().entrySet()) {
                p.addProperty(e.getKey(), e.getValue());
            }
            c.add("parameters", p);
            JsonArray tags = new JsonArray();
            for (String t : d.tags()) tags.add(t);
            c.add("tags", tags);
            if (d.whenToUse() != null && !d.whenToUse().isBlank()) {
                c.addProperty("whenToUse", d.whenToUse());
            }
            if (d.requires() != null && !d.requires().isEmpty()) {
                JsonArray req = new JsonArray();
                for (String r : d.requires()) req.add(r);
                c.add("requires", req);
            }
            caps.add(c);
        }
        hello.add("capabilities", caps);
        JsonArray evs = new JsonArray();
        for (String e : eventTypes) evs.add(e);
        hello.add("eventTypes", evs);
        hello.add("zones", zones);
        hello.add("onlinePlayers", onlinePlayers);
        return hello;
    }

    private final class Listener implements WebSocket.Listener {
        @Override
        public void onOpen(WebSocket webSocket) {
            webSocket.request(1);
        }

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
            partial.append(data);
            if (last) {
                String full = partial.toString();
                partial.setLength(0);
                handleText(full);
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onPing(WebSocket webSocket, ByteBuffer message) {
            webSocket.sendPong(message);
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            connected = false;
            socket = null;
            return null;
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            Providence.LOG.warn("GSE WebSocket error: {}", error == null ? "unknown" : error.toString());
            connected = false;
            socket = null;
        }
    }
}
