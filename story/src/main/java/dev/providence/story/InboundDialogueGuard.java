package dev.providence.story;

import java.util.ArrayDeque;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;

/**
 * Server-side bounds and per-player rate limiting for player-originated dialogue input.
 *
 * <p>Mirrors the GSE contract ({@code INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute = 20}) so the
 * adapter never forwards bursts of {@code npc.interact}, {@code dialogue.choice}, or
 * {@code dialogue.free_text} events faster than the sidecar accepts. Validation happens before
 * building or sending any event, so rejected input never reaches the GSE or any model prompt.</p>
 */
public final class InboundDialogueGuard {
    /** Matches GSE INBOUND_DIALOGUE_LIMITS.perPlayerPerMinute. */
    public static final int MAX_EVENTS_PER_MINUTE = 20;
    /** Absolute cap, consistent with the pack schema maximum maxFreeTextLength (1000). */
    public static final int MAX_FREE_TEXT_LENGTH = 1000;
    public static final int MAX_ACTOR_ID_LENGTH = 128;
    public static final int MAX_CHOICE_ID_LENGTH = 128;
    /** 8-block proximity (squared), matching handleDialogueReply. */
    public static final double MAX_INTERACTION_DISTANCE_SQR = 64.0;

    private static final int MAX_TRACKED_PLAYERS = 1024;

    private final Map<UUID, ArrayDeque<Long>> recentByPlayer = new ConcurrentHashMap<>();
    private final int maxEvents;
    private final long windowNanos;
    private final LongSupplier nanoClock;

    public InboundDialogueGuard() {
        this(MAX_EVENTS_PER_MINUTE, TimeUnit.MINUTES.toNanos(1), System::nanoTime);
    }

    /** Deterministic constructor for tests. */
    InboundDialogueGuard(int maxEvents, long windowNanos, LongSupplier nanoClock) {
        this.maxEvents = Math.max(1, maxEvents);
        this.windowNanos = Math.max(1L, windowNanos);
        this.nanoClock = nanoClock;
    }

    /** Returns true if the player may send one more inbound dialogue event right now. */
    public synchronized boolean allow(UUID playerId) {
        if (playerId == null) return false;
        long now = nanoClock.getAsLong();
        long cutoff = now - windowNanos;
        if (recentByPlayer.size() > MAX_TRACKED_PLAYERS) pruneExpired(cutoff);
        ArrayDeque<Long> timestamps = recentByPlayer.computeIfAbsent(playerId, id -> new ArrayDeque<>());
        while (!timestamps.isEmpty() && timestamps.peekFirst() <= cutoff) timestamps.removeFirst();
        if (timestamps.size() >= maxEvents) return false;
        timestamps.addLast(now);
        return true;
    }

    private void pruneExpired(long cutoff) {
        recentByPlayer.entrySet().removeIf(entry -> {
            ArrayDeque<Long> timestamps = entry.getValue();
            while (!timestamps.isEmpty() && timestamps.peekFirst() <= cutoff) timestamps.removeFirst();
            return timestamps.isEmpty();
        });
    }

    public static boolean validActorId(String actorId) {
        return validIdentifier(actorId, MAX_ACTOR_ID_LENGTH);
    }

    public static boolean validChoiceId(String choiceId) {
        return validIdentifier(choiceId, MAX_CHOICE_ID_LENGTH);
    }

    public static boolean validFreeText(String text) {
        return text != null && !text.isBlank() && text.length() <= MAX_FREE_TEXT_LENGTH;
    }

    private static boolean validIdentifier(String value, int maxLength) {
        if (value == null || value.isEmpty() || value.length() > maxLength || value.isBlank()) return false;
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (Character.isISOControl(ch) || Character.isWhitespace(ch)) return false;
        }
        return true;
    }
}
