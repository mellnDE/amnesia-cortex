import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { NOTIFY_NO_LINKS_RE } from '@cortex/protocol';
import { generateModuleKeypair } from '../scripts/keygen.js';
import { packCortexModule, PackError, verifyModuleZipSignature } from '../scripts/pack.js';
import { CortexTransport } from '../src/ui/transport.js';

describe('@cortex/module', () => {
  it('packs an Amnesia v2.37 compliant ZIP with zero CSP warnings and valid ed25519 signature', async () => {
    const kp = generateModuleKeypair();
    const res = await packCortexModule({
      hub: 'cortex.example.com',
      sign: { privateKeyPem: kp.privateKeyPem, keyId: kp.keyId },
      trusted: true,
    });

    expect(res.warnings).toEqual([]);
    expect(res.netPermission).toBe('net:cortex.example.com');
    expect(res.manifest.permissions).toContain('net:cortex.example.com');
    expect(res.files).toEqual([
      'module.json',
      'backend/index.mjs',
      'index.html',
      'main.js',
      'style.css',
      'widget.css',
      'widget.html',
      'widget.js',
      'module.sig',
    ]);
    expect(res.files.some((f) => f.endsWith('.map'))).toBe(false);

    const verified = verifyModuleZipSignature(res.zip, kp.publicKeyPem);
    expect(verified).toEqual({ ok: true, keyId: kp.keyId });

    // Tampering a single byte must invalidate the signature
    const unzipped = unzipSync(res.zip);
    const tamperedMain = new Uint8Array(unzipped['main.js']);
    tamperedMain[0] ^= 0xff;
    unzipped['main.js'] = tamperedMain;
    const tamperedZip = zipSync(unzipped);
    expect(verifyModuleZipSignature(tamperedZip, kp.publicKeyPem).ok).toBe(false);
  });

  it('rejects private/local hub domains in packCortexModule matching Amnesia ModuleProxy', async () => {
    await expect(packCortexModule({ hub: 'localhost:8787' })).rejects.toThrow(PackError);
    await expect(packCortexModule({ hub: '192.168.1.50' })).rejects.toThrow(PackError);
    await expect(packCortexModule({ hub: 'hub.local' })).rejects.toThrow(PackError);
  });

  it('runs bundled backend strictly through ctx.fetch (never globalThis.fetch)', async () => {
    const res = await packCortexModule({ hub: 'cortex.example.com' });
    const files = unzipSync(res.zip);
    const backendJs = Buffer.from(files['backend/index.mjs']).toString('utf8');
    const modUrl = `data:text/javascript;base64,${Buffer.from(backendJs, 'utf8').toString('base64')}`;
    const mod = (await import(modUrl)) as {
      handle: (method: string, payload: unknown, ctx: { userId: string; moduleId: string; fetch: typeof fetch }) => Promise<unknown>;
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('globalThis.fetch must never be called');
    };
    try {
      const seenRequests: { url: string; headers: Record<string, string>; body?: string }[] = [];
      const mockCtxFetch: typeof fetch = async (input, init) => {
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object') {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k] = v;
        }
        seenRequests.push({
          url: String(input),
          headers,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        return new Response(JSON.stringify({ ok: true, cursor: 5, hasMore: false, serverTime: 'now', nodes: [], sessions: [], pendingApprovals: [], pendingQuestions: [], events: [], notifications: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      await mod.handle('sync', { token: 'ctx_ui_test', data: { cursor: 1, waitMs: 25_000 } }, {
        userId: 'opaque_123',
        moduleId: 'cortex',
        fetch: mockCtxFetch,
      });

      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0].url).toBe('https://cortex.example.com/api/v1/sync');
      expect(seenRequests[0].headers['X-Cortex-Amnesia-User']).toBe('opaque_123');
      expect(seenRequests[0].headers.Authorization).toBe('Bearer ctx_ui_test');
      // Clamped <= 9500 ms so it always beats Amnesia's 15s runner timeout
      expect(JSON.parse(seenRequests[0].body!).waitMs).toBe(9500);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('deduplicates notifications and strips links for Amnesia vault.notify', async () => {
    const sent: { title: string; body?: string }[] = [];
    const t = new CortexTransport(
      async () => ({
        cursor: 10,
        hasMore: false,
        serverTime: 'now',
        nodes: [],
        sessions: [],
        pendingApprovals: [],
        pendingQuestions: [],
        events: [],
        notifications: [
          {
            key: 'k1',
            kind: 'approval',
            title: 'Freigabe für https://example.com nötig',
            body: 'Prüfe server.de und www.test.org',
          },
          {
            key: 'k1',
            kind: 'approval',
            title: 'Duplikat',
            body: 'Darf nicht zweimal gesendet werden',
          },
        ],
      }),
      async (title, body) => {
        sent.push({ title, body });
      },
    );
    t.setToken('ctx_ui_abc');
    await t.pollOnce(0);

    expect(sent).toHaveLength(1);
    expect(NOTIFY_NO_LINKS_RE.test(sent[0].title)).toBe(false);
    expect(NOTIFY_NO_LINKS_RE.test(sent[0].body ?? '')).toBe(false);
  });
});
