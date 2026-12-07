import { MODULE_LIMITS, sanitizeNotifyText, type NotificationCandidate, type SyncResponse } from '@cortex/protocol';

export type BackendInvoker = (method: string, payload?: unknown) => Promise<unknown>;

export interface TransportPrefs {
  notifyApprovals: boolean;
  notifyCompleted: boolean;
}

/**
 * Rate-limit-aware scheduler staying safely below Amnesia's 60 `backend.call` / min ceiling:
 * - Polls are capped to <= 38/min via sliding window, reserving >= 22 calls/min for user interactions.
 * - Idle long-polls hold up to 9.5 s on the Hub (~6 calls/min).
 * - Deduplicates Amnesia notifications and enforces `sanitizeNotifyText` + 20/day budget.
 */
export class CortexTransport {
  private token = '';
  private cursor = 0;
  private activeSessionId: string | undefined;
  private running = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimestamps: number[] = [];
  private backoffMs = 0;
  private seenNotifKeys = new Set<string>();
  private notifyCountToday = 0;
  private notifyDateKey = new Date().toISOString().slice(0, 10);
  private prefs: TransportPrefs = { notifyApprovals: true, notifyCompleted: true };

  constructor(
    private readonly invokeBackend: BackendInvoker,
    private readonly sendNotify?: (title: string, body?: string) => Promise<unknown>,
    private readonly onSync?: (res: SyncResponse) => void,
    private readonly onError?: (err: Error) => void,
  ) {}

  setToken(token: string) {
    this.token = token.trim();
  }

  getToken(): string {
    return this.token;
  }

  setPrefs(prefs: Partial<TransportPrefs>) {
    this.prefs = { ...this.prefs, ...prefs };
  }

  setActiveSession(sessionId: string | undefined) {
    this.activeSessionId = sessionId;
  }

  async call<T = unknown>(method: string, data: unknown = {}): Promise<T> {
    if (!this.token && method !== 'health' && method !== 'config.info') {
      throw new Error('Kein Cortex-Token konfiguriert');
    }
    return (await this.invokeBackend(method, {
      token: this.token,
      data,
    })) as T;
  }

  async pollOnce(waitMs = 0): Promise<SyncResponse> {
    const res = await this.call<SyncResponse>('sync', {
      cursor: this.cursor,
      waitMs,
      activeSessionId: this.activeSessionId,
      limit: 150,
    });
    if (typeof res.cursor === 'number' && res.cursor > this.cursor) {
      this.cursor = res.cursor;
    }
    this.handleNotifications(res.notifications ?? []);
    this.onSync?.(res);
    return res;
  }

  private handleNotifications(list: NotificationCandidate[]) {
    if (!this.sendNotify || list.length === 0) return;
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.notifyDateKey) {
      this.notifyDateKey = today;
      this.notifyCountToday = 0;
    }
    for (const n of list) {
      if (this.seenNotifKeys.has(n.key)) continue;
      this.seenNotifKeys.add(n.key);
      if (this.seenNotifKeys.size > 500) {
        const first = this.seenNotifKeys.values().next().value;
        if (first) this.seenNotifKeys.delete(first);
      }
      if ((n.kind === 'approval' || n.kind === 'question') && !this.prefs.notifyApprovals) continue;
      if ((n.kind === 'completed' || n.kind === 'error') && !this.prefs.notifyCompleted) continue;
      if (this.notifyCountToday >= MODULE_LIMITS.notifyPerDay - 1) continue;

      const title = sanitizeNotifyText(n.title, MODULE_LIMITS.notifyTitle);
      const body = sanitizeNotifyText(n.body, MODULE_LIMITS.notifyBody);
      if (!title) continue;
      this.notifyCountToday++;
      void this.sendNotify(title, body || undefined).catch(() => undefined);
    }
  }

  startLoop() {
    if (this.running) return;
    this.running = true;
    void this.loopTick(true);
  }

  stopLoop() {
    this.running = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  triggerImmediateSync() {
    if (!this.running) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    void this.loopTick(true);
  }

  private nextPollDelayMs(hasMore: boolean): number {
    if (this.backoffMs > 0) return this.backoffMs;
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (hidden) return 15_000;

    const now = Date.now();
    this.pollTimestamps = this.pollTimestamps.filter((t) => now - t < 60_000);
    // Keep poll calls <= 38 per minute so >= 22 calls/min stay reserved for interactive actions
    if (this.pollTimestamps.length >= 38) {
      const oldest = this.pollTimestamps[0];
      return Math.max(1_600, 60_000 - (now - oldest) + 150);
    }
    if (hasMore) return 150;
    return 1_200;
  }

  private async loopTick(immediate = false) {
    if (!this.running) return;
    if (!this.token) {
      this.pollTimer = setTimeout(() => void this.loopTick(), 3_000);
      return;
    }
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const waitMs = immediate || hidden ? 0 : 9_000;
    this.pollTimestamps.push(Date.now());
    let hasMore = false;
    try {
      const res = await this.pollOnce(waitMs);
      this.backoffMs = 0;
      hasMore = !!res.hasMore;
    } catch (err) {
      const e = err as { status?: number; code?: string };
      if (e.status === 429 || e.code === 'rate_limited') {
        this.backoffMs = Math.min(20_000, (this.backoffMs || 2_000) * 2);
      } else {
        this.backoffMs = Math.min(12_000, (this.backoffMs || 1_500) * 1.5);
      }
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
    if (!this.running) return;
    this.pollTimer = setTimeout(() => void this.loopTick(), this.nextPollDelayMs(hasMore));
  }
}
