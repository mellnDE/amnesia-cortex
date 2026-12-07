export interface Waiter {
  resolve: () => void;
  coalesceTimer: NodeJS.Timeout | null;
}

/**
 * Per-user Long-Poll notification bus with delta coalescing.
 * Urgent events wake waiting polls immediately; streaming chunks coalesce briefly (250 ms)
 * so Amnesia's 60 calls/min budget is used efficiently.
 */
export class EventBus {
  private waiters = new Map<string, Set<Waiter>>();
  private versions = new Map<string, number>();

  versionOf(userId: string): number {
    return this.versions.get(userId) ?? 0;
  }

  publish(userId: string, urgent: boolean = false, coalesceMs: number = 250) {
    this.versions.set(userId, (this.versions.get(userId) ?? 0) + 1);
    const set = this.waiters.get(userId);
    if (!set || set.size === 0) return;
    for (const w of [...set]) {
      if (urgent || coalesceMs <= 0) {
        if (w.coalesceTimer) clearTimeout(w.coalesceTimer);
        w.coalesceTimer = null;
        set.delete(w);
        w.resolve();
      } else if (!w.coalesceTimer) {
        w.coalesceTimer = setTimeout(() => {
          w.coalesceTimer = null;
          set.delete(w);
          w.resolve();
        }, coalesceMs);
        w.coalesceTimer.unref();
      }
    }
    if (set.size === 0) this.waiters.delete(userId);
  }

  waitForChange(userId: string, knownVersion: number, waitMs: number, signal?: AbortSignal): Promise<void> {
    const clamped = Math.max(0, Math.min(9500, waitMs));
    if (clamped === 0 || this.versionOf(userId) !== knownVersion || signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        signal?.removeEventListener('abort', done);
        if (waiter.coalesceTimer) {
          clearTimeout(waiter.coalesceTimer);
          waiter.coalesceTimer = null;
        }
        const set = this.waiters.get(userId);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this.waiters.delete(userId);
        }
        resolve();
      };
      const waiter: Waiter = { resolve: done, coalesceTimer: null };
      let set = this.waiters.get(userId);
      if (!set) {
        set = new Set();
        this.waiters.set(userId, set);
      }
      set.add(waiter);
      const hardTimer = setTimeout(done, clamped);
      hardTimer.unref();
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  closeAll() {
    for (const set of this.waiters.values()) {
      for (const w of set) {
        if (w.coalesceTimer) clearTimeout(w.coalesceTimer);
        w.resolve();
      }
    }
    this.waiters.clear();
  }
}
