import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createHubServer, type HubServer } from '../src/index.js';

describe('@cortex/hub', () => {
  const hubs: HubServer[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      await h.close();
    }
  });

  it('isolates Amnesia users even with shared bootstrap token & supports single-use pairing', async () => {
    const hub = createHubServer({ dataDir: ':memory:', port: 0, host: '127.0.0.1' });
    hubs.push(hub);
    const { httpUrl } = await hub.start();
    const uiToken = hub.bootstrapToken!;

    // User A creates a pairing code
    const pairRes = await fetch(`${httpUrl}/api/v1/pair/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${uiToken}`,
        'X-Cortex-Amnesia-User': 'amnesia_user_A',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nodeName: 'Workstation A' }),
    });
    expect(pairRes.status).toBe(200);
    const { code } = (await pairRes.json()) as { code: string };
    expect(code).toMatch(/^CTX-/);

    // Claiming once succeeds; claiming twice fails
    const claim1 = await fetch(`${httpUrl}/api/v1/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, hostname: 'host-a', os: 'linux', allowedRoots: ['/srv/a'] }),
    });
    expect(claim1.status).toBe(200);
    const claimed = (await claim1.json()) as { nodeId: string; nodeToken: string };
    expect(claimed.nodeId).toMatch(/^node_/);

    const claim2 = await fetch(`${httpUrl}/api/v1/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(claim2.status).toBe(400);

    // User A sees the paired node; User B sees zero nodes!
    const syncA = await (
      await fetch(`${httpUrl}/api/v1/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${uiToken}`,
          'X-Cortex-Amnesia-User': 'amnesia_user_A',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ cursor: 0, waitMs: 0 }),
      })
    ).json();
    const syncB = await (
      await fetch(`${httpUrl}/api/v1/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${uiToken}`,
          'X-Cortex-Amnesia-User': 'amnesia_user_B',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ cursor: 0, waitMs: 0 }),
      })
    ).json();

    expect(syncA.nodes).toHaveLength(1);
    expect(syncA.nodes[0].name).toBe('Workstation A');
    expect(syncB.nodes).toHaveLength(0);
  });

  it('wakes Long-Poll on urgent event and routes WSS RPCs cleanly', async () => {
    const hub = createHubServer({ dataDir: ':memory:', port: 0, host: '127.0.0.1' });
    hubs.push(hub);
    const { httpUrl, wsUrl } = await hub.start();
    const uiToken = hub.bootstrapToken!;

    const pair = await (
      await fetch(`${httpUrl}/api/v1/pair/create`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${uiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeName: 'Node 1' }),
      })
    ).json();
    const claimed = await (
      await fetch(`${httpUrl}/api/v1/pair/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pair.code, hostname: 'box1', os: 'linux', allowedRoots: ['/tmp'] }),
      })
    ).json();

    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${claimed.nodeToken}` } });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    ws.send(
      JSON.stringify({
        type: 'node.hello',
        nodeId: claimed.nodeId,
        name: 'Node 1',
        kind: 'onprem',
        os: 'linux',
        hostname: 'box1',
        capabilities: { clis: [], ptyAvailable: true, tmuxAvailable: false, gitAvailable: true, ghAvailable: false },
        allowedRoots: ['/tmp'],
      }),
    );

    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type === 'rpc.request' && m.method === 'session.create') {
        const now = new Date().toISOString();
        ws.send(
          JSON.stringify({
            type: 'rpc.response',
            requestId: m.requestId,
            ok: true,
            result: {
              session: {
                id: 'sess_1',
                nodeId: claimed.nodeId,
                harness: 'claude',
                origin: 'managed',
                status: 'running',
                title: 'Test Session',
                cwd: '/tmp',
                createdAt: now,
                updatedAt: now,
              },
            },
          }),
        );
      }
    });

    // Wait briefly for hello processing
    await new Promise((r) => setTimeout(r, 50));

    // Create session via REST -> WSS RPC -> Node
    const createRes = await fetch(`${httpUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId: claimed.nodeId, harness: 'claude', cwd: '/tmp', prompt: 'hi' }),
    });
    expect(createRes.status).toBe(200);

    // Start a long-poll, then emit an approval_request from node
    const pollPromise = fetch(`${httpUrl}/api/v1/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cursor: 0, waitMs: 5000 }),
    }).then((r) => r.json());

    setTimeout(() => {
      const ts = new Date().toISOString();
      ws.send(
        JSON.stringify({
          type: 'session.event',
          event: {
            sessionId: 'sess_1',
            ts,
            type: 'approval_request',
            approval: {
              id: 'appr_1',
              sessionId: 'sess_1',
              nodeId: claimed.nodeId,
              harness: 'claude',
              kind: 'command',
              title: 'Run tests',
              command: 'npm test',
              options: [
                { id: 'allow', label: 'Allow', kind: 'allow_once' },
                { id: 'deny', label: 'Deny', kind: 'reject_once' },
              ],
              status: 'pending',
              createdAt: ts,
            },
          },
        }),
      );
    }, 60);

    const synced = await pollPromise;
    expect(synced.events.some((e: { type: string }) => e.type === 'approval_request')).toBe(true);
    expect(synced.pendingApprovals).toHaveLength(1);
    expect(synced.notifications.length).toBeGreaterThan(0);

    ws.close();
  });
});
