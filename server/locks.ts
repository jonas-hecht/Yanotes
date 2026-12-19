import type { LockInfo } from '../shared/types.ts';

interface Lease extends LockInfo {
  expiresAt: number;
}

export type AcquireResult = { ok: true; lock: LockInfo; changed: boolean } | { ok: false; lock: LockInfo };

/**
 * In-memory edit locks with a lease: a lock ends when its holder releases it or has not renewed it for
 * `ttlMs` (the browser was closed, the phone went to sleep, the network is gone, …).
 * Locks are deliberately not persisted: after a server restart, editing clients simply re-acquire them.
 */
export class LockManager {
  private leases = new Map<string, Lease>();
  readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /** The current, unexpired lock of a note. */
  get(id: string): LockInfo | null {
    const l = this.leases.get(id);
    if (!l || l.expiresAt <= this.now()) return null;
    return info(l);
  }

  /** Acquires or renews a lock. Another client's lock is only taken with `force`. */
  acquire(id: string, clientId: string, device: string, force = false): AcquireResult {
    const now = this.now();
    const cur = this.leases.get(id);
    const active = cur && cur.expiresAt > now ? cur : null;
    if (active && active.clientId !== clientId && !force) return { ok: false, lock: info(active) };
    if (active && active.clientId === clientId) {
      active.expiresAt = now + this.ttlMs;
      active.device = device;
      return { ok: true, lock: info(active), changed: false };
    }
    const lease: Lease = { clientId, device, since: now, expiresAt: now + this.ttlMs };
    this.leases.set(id, lease);
    return { ok: true, lock: info(lease), changed: true };
  }

  /** Releases a lock; with a clientId only if that client holds it. */
  release(id: string, clientId?: string): boolean {
    const cur = this.leases.get(id);
    if (!cur || (clientId !== undefined && cur.clientId !== clientId)) return false;
    this.leases.delete(id);
    return cur.expiresAt > this.now();
  }

  /** Removes expired locks and returns the ids of their notes. */
  expire(): string[] {
    const now = this.now();
    const ids: string[] = [];
    for (const [id, l] of this.leases) {
      if (l.expiresAt <= now) {
        this.leases.delete(id);
        ids.push(id);
      }
    }
    return ids;
  }
}

function info(l: Lease): LockInfo {
  return { clientId: l.clientId, device: l.device, since: l.since };
}
