import { describe, expect, it } from 'vitest';
import {
  MODULE_LIMITS,
  NOTIFY_NO_LINKS_RE,
  moduleManifestProblems,
  moduleManifestSchema,
  parseNetPermission,
  sanitizeNotifyText,
  trimSyncResponseToBudget,
  type SyncResponse,
  type TimelineEvent,
} from '../src/index.js';

describe('@cortex/protocol', () => {
  it('validates Amnesia net permissions strictly', () => {
    expect(parseNetPermission('net:cortex.example.com')).toBe('cortex.example.com');
    expect(parseNetPermission('net:Cortex.Example.DE:8443')).toBe('cortex.example.de:8443');
    expect(parseNetPermission('net:localhost')).toBeNull();
    expect(parseNetPermission('net:127.0.0.1')).toBeNull();
    expect(parseNetPermission('net:192.168.1.10')).toBeNull();
    expect(parseNetPermission('net:cortex.local')).toBeNull();
    expect(parseNetPermission('net:cortex.internal')).toBeNull();
    expect(parseNetPermission('net:*.example.com')).toBeNull();
    expect(parseNetPermission('net:example.com/path')).toBeNull();
  });

  it('validates a Cortex manifest without problems', () => {
    const manifest = moduleManifestSchema.parse({
      id: 'cortex',
      version: '1.0.0',
      apiVersion: 1,
      name: 'Cortex',
      i18n: { en: { name: 'Cortex' } },
      icon: 'brain',
      nav: { order: 25 },
      routes: ['', 'session/:id', 'new', 'approvals', 'nodes', 'cloud', 'settings'],
      slots: ['nav', 'startWidget', 'commands'],
      permissions: ['vaults:read', 'notes:recent', 'notes:read', 'notes:write', 'notify', 'net:cortex.example.com'],
      frontend: 'index.html',
      backend: 'backend/index.mjs',
      widgets: [
        {
          id: 'active-agents',
          title: 'Cortex Agents',
          i18n: { en: { title: 'Cortex Agents' } },
          entry: 'widget.html',
          defaultHeight: 240,
          minHeight: 150,
          maxHeight: 480,
        },
      ],
      commands: [
        {
          id: 'open',
          title: 'Öffnen',
          i18n: { en: { title: 'Open' } },
          action: { type: 'route', path: '' },
          scope: 'global',
        },
      ],
    });
    expect(moduleManifestProblems(manifest)).toEqual([]);
  });

  it('sanitizes notify text so Amnesia noLinks never rejects it', () => {
    const samples = [
      'Check https://evil.com/path and www.foo.org immediately',
      'Server cortex.example.de failed on app.io',
      'A'.repeat(500),
    ];
    for (const s of samples) {
      const cleaned = sanitizeNotifyText(s, MODULE_LIMITS.notifyBody);
      expect(cleaned.length).toBeLessThanOrEqual(MODULE_LIMITS.notifyBody);
      expect(NOTIFY_NO_LINKS_RE.test(cleaned)).toBe(false);
    }
  });

  it('trims sync responses to fit inside the Frame budget', () => {
    const events: TimelineEvent[] = Array.from({ length: 40 }, (_, i) => ({
      seq: i + 1,
      sessionId: 's1',
      ts: '2026-12-07T00:00:00.000Z',
      type: 'text_delta',
      text: 'x'.repeat(10_000),
    }));
    const sync: SyncResponse = {
      cursor: 40,
      hasMore: false,
      serverTime: '2026-12-07T00:00:00.000Z',
      nodes: [],
      sessions: [],
      pendingApprovals: [],
      pendingQuestions: [],
      events,
      notifications: [],
    };
    const trimmed = trimSyncResponseToBudget(sync, 60 * 1024);
    expect(Buffer.byteLength(JSON.stringify(trimmed), 'utf8')).toBeLessThanOrEqual(60 * 1024);
    expect(trimmed.hasMore).toBe(true);
    expect(trimmed.events.length).toBeLessThan(events.length);
    expect(trimmed.cursor).toBe(trimmed.events.at(-1)!.seq);
  });
});
