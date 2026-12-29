export interface NpcLockEntry {
  npcId: string;
  playerId: string;
  acquiredAt: number;
  lastActivityAt: number;
}

/**
 * Per-NPC single-interaction lock so every NPC remembers conversations linearly
 * across different players, paired with a bounded concurrent Responder pool so
 * multiple distinct NPCs answer simultaneously across multiplayer players.
 */
export class NpcLockManager {
  private readonly locks = new Map<string, NpcLockEntry>();

  constructor(private readonly idleTimeoutMs = 90_000) {}

  prune(now = Date.now()): void {
    for (const [npcId, entry] of this.locks.entries()) {
      if (now - entry.lastActivityAt > this.idleTimeoutMs) {
        this.locks.delete(npcId);
      }
    }
  }

  acquire(npcId: string, playerId: string, now = Date.now()): { acquired: boolean; holder?: string } {
    this.prune(now);
    const existing = this.locks.get(npcId);
    if (!existing) {
      this.locks.set(npcId, { npcId, playerId, acquiredAt: now, lastActivityAt: now });
      return { acquired: true };
    }
    if (existing.playerId === playerId) {
      existing.lastActivityAt = now;
      return { acquired: true };
    }
    return { acquired: false, holder: existing.playerId };
  }

  release(npcId: string, playerId?: string): void {
    const existing = this.locks.get(npcId);
    if (!existing) return;
    if (!playerId || existing.playerId === playerId) {
      this.locks.delete(npcId);
    }
  }

  releasePlayer(playerId: string): string[] {
    const released: string[] = [];
    for (const [npcId, entry] of this.locks.entries()) {
      if (entry.playerId === playerId) {
        this.locks.delete(npcId);
        released.push(npcId);
      }
    }
    return released;
  }

  holderOf(npcId: string, now = Date.now()): string | null {
    this.prune(now);
    return this.locks.get(npcId)?.playerId ?? null;
  }
}

export class ResponderPool {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(readonly maxConcurrent = 16) {}

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}
