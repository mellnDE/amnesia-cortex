import { MODULE_LIMITS, NOTIFY_NO_LINKS_RE } from './amnesia-compat.js';
import type { SyncResponse } from './rpc.js';
import type { TimelineEvent } from './types.js';

export const DEFAULT_SYNC_BUDGET_BYTES = 240 * 1024;

function jsonBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v), 'utf8');
}

function truncateStringUtf8(input: string, maxChars: number): string {
  if (input.length <= maxChars) return input;
  return `${input.slice(0, Math.max(0, maxChars - 1))}…`;
}

function slimEvent(ev: TimelineEvent): TimelineEvent {
  if (ev.type === 'artifact' && ev.dataBase64 && ev.dataBase64.length > 24 * 1024) {
    return { ...ev, dataBase64: undefined, text: '[Artefakt-Vorschau gekürzt — in Session öffnen]' };
  }
  if (ev.type === 'tool_result' && ev.output && ev.output.length > 16 * 1024) {
    return { ...ev, output: `${ev.output.slice(0, 16 * 1024)}\n… [Ausgabe gekürzt]` };
  }
  if (ev.type === 'tool_result' && ev.diff && ev.diff.length > 24 * 1024) {
    return { ...ev, diff: `${ev.diff.slice(0, 24 * 1024)}\n… [Diff gekürzt]` };
  }
  if (ev.type === 'terminal_data' && ev.data.length > 24 * 1024) {
    return { ...ev, data: ev.data.slice(-24 * 1024) };
  }
  return ev;
}

/**
 * Ensures a `/api/v1/sync` response strictly fits below Amnesia's 320 KB Frame MessageChannel limit
 * and 1 MB module runner limit. Keeps urgent events (`approval_request`, `user_question`, `status_change`, `error`)
 * prioritized and sets `hasMore: true` if older/excess events are deferred to the next poll.
 */
export function trimSyncResponseToBudget(
  input: SyncResponse,
  maxBytes: number = DEFAULT_SYNC_BUDGET_BYTES,
): SyncResponse {
  const res: SyncResponse = {
    ...input,
    events: input.events.map(slimEvent),
  };
  if (jsonBytes(res) <= maxBytes) return res;

  // Drop trailing non-urgent events from the tail until within budget, advancing cursor to last included seq.
  let hasMore = res.hasMore;
  const events = [...res.events];
  while (events.length > 1 && jsonBytes({ ...res, events, hasMore: true }) > maxBytes) {
    events.pop();
    hasMore = true;
  }

  let nextCursor = res.cursor;
  if (hasMore && events.length > 0) {
    const lastSeq = events[events.length - 1]?.seq;
    if (typeof lastSeq === 'number') nextCursor = lastSeq;
  } else if (hasMore && events.length === 0) {
    nextCursor = res.cursor;
  }

  let out: SyncResponse = { ...res, events, hasMore, cursor: nextCursor };
  if (jsonBytes(out) <= maxBytes) return out;

  // If even a single giant event exceeds budget, truncate its large text fields.
  if (events.length === 1) {
    const single = { ...events[0] } as Record<string, unknown>;
    for (const key of ['text', 'output', 'diff', 'data', 'dataBase64']) {
      if (typeof single[key] === 'string' && (single[key] as string).length > 8192) {
        single[key] = truncateStringUtf8(single[key] as string, 8192);
      }
    }
    out = { ...out, events: [single as TimelineEvent] };
    if (jsonBytes(out) <= maxBytes) return out;
  }

  // Last resort: drop previewText from session summaries and notifications.
  out = {
    ...out,
    sessions: out.sessions.map((s) => ({ ...s, previewText: undefined })),
    notifications: out.notifications.slice(0, 3),
  };
  if (jsonBytes(out) <= maxBytes) return out;

  // Ultimate fallback: empty events, keep nodes/pendingApprovals/pendingQuestions.
  return {
    ...out,
    events: [],
    hasMore: input.events.length > 0 || hasMore,
  };
}

/**
 * Sanitizes text for Amnesia `vault.notify(title, body)` so it never triggers `noLinks` validation
 * (`NOTIFY_NO_LINKS_RE`) and never exceeds title/body bounds.
 */
export function sanitizeNotifyText(raw: string, maxLen: number = MODULE_LIMITS.notifyBody): string {
  let s = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/https?:\/\/\S+/gi, '[link]')
    .replace(/\bwww\.\S+/gi, '[link]')
    // Replace dots inside domain-like tokens matching Amnesia's noLinks regex (com/net/org/de/io/app/xyz/ru/cn).
    .replace(/\b([a-z0-9-]+)\.(com|net|org|de|io|app|xyz|ru|cn)\b/gi, '$1·$2')
    .replace(/\s+/g, ' ')
    .trim();

  // Safety check in case any edge pattern still matches.
  while (NOTIFY_NO_LINKS_RE.test(s)) {
    s = s.replace(NOTIFY_NO_LINKS_RE, '[link]');
  }
  return truncateStringUtf8(s, maxLen);
}
