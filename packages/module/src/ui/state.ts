import type {
  ApprovalRequest,
  CloudRepo,
  NodeInfo,
  SessionInfo,
  SyncResponse,
  TimelineEvent,
  UserQuestion,
} from '@cortex/protocol';
import type { Lang } from './i18n.js';

export type ActiveRoute =
  | { page: 'home' }
  | { page: 'session'; sessionId: string }
  | { page: 'new' }
  | { page: 'approvals' }
  | { page: 'nodes' }
  | { page: 'cloud' }
  | { page: 'settings' };

export function parseRoute(rawPath: string): ActiveRoute {
  const clean = (rawPath || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return { page: 'home' };
  if (clean === 'new') return { page: 'new' };
  if (clean === 'approvals') return { page: 'approvals' };
  if (clean === 'nodes') return { page: 'nodes' };
  if (clean === 'cloud') return { page: 'cloud' };
  if (clean === 'settings') return { page: 'settings' };
  const m = /^session\/([^/]+)$/.exec(clean);
  if (m) return { page: 'session', sessionId: decodeURIComponent(m[1]) };
  return { page: 'home' };
}

export class CortexStore {
  lang: Lang = 'de';
  route: ActiveRoute = { page: 'home' };
  sidebarRail = false;
  inspectorOpen = true;
  inspectorTab: 'terminal' | 'git' | 'files' | 'agent' = 'terminal';
  terminalFullscreen = false;
  wideMode = false;
  compactMode = false;
  searchQuery = '';
  defaultVaultId = '';
  hubUrl = '';
  connected = false;
  lastError: string | null = null;
  lastPairResult: { code: string; cmd: string; expiresAt: string } | null = null;

  nodes: NodeInfo[] = [];
  sessions: SessionInfo[] = [];
  pendingApprovals: ApprovalRequest[] = [];
  pendingQuestions: UserQuestion[] = [];
  cloudRepos: CloudRepo[] = [];

  private eventsBySession = new Map<string, TimelineEvent[]>();
  private seenSeqs = new Set<number>();
  private historyLoaded = new Set<string>();
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }

  getEvents(sessionId: string): TimelineEvent[] {
    return this.eventsBySession.get(sessionId) ?? [];
  }

  hasLoadedHistory(sessionId: string): boolean {
    return this.historyLoaded.has(sessionId);
  }

  prependHistory(sessionId: string, events: TimelineEvent[]) {
    this.historyLoaded.add(sessionId);
    const cur = this.eventsBySession.get(sessionId) ?? [];
    const merged = [...events, ...cur];
    const deduped: TimelineEvent[] = [];
    const seen = new Set<number>();
    for (const ev of merged) {
      if (typeof ev.seq === 'number') {
        if (seen.has(ev.seq)) continue;
        seen.add(ev.seq);
        this.seenSeqs.add(ev.seq);
      }
      deduped.push(ev);
    }
    this.eventsBySession.set(sessionId, deduped);
    this.emit();
  }

  applySync(res: SyncResponse) {
    this.connected = true;
    this.lastError = null;
    this.nodes = res.nodes;
    this.sessions = res.sessions;
    this.pendingApprovals = res.pendingApprovals;
    this.pendingQuestions = res.pendingQuestions;

    for (const ev of res.events) {
      if (typeof ev.seq === 'number') {
        if (this.seenSeqs.has(ev.seq)) continue;
        this.seenSeqs.add(ev.seq);
      }
      const list = this.eventsBySession.get(ev.sessionId) ?? [];
      list.push(ev);
      if (list.length > 1500) list.splice(0, list.length - 1200);
      this.eventsBySession.set(ev.sessionId, list);
    }
    this.emit();
  }

  getActiveSession(): SessionInfo | null {
    if (this.route.page !== 'session') return null;
    const sid = this.route.sessionId;
    return this.sessions.find((s) => s.id === sid) ?? null;
  }
}
