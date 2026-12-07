import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHubServer, type HubServer } from '@cortex/hub';
import { CortexNodeDaemon } from '@cortex/node';
import { NOTIFY_NO_LINKS_RE, type SummaryResponse, type SyncResponse } from '@cortex/protocol';
import { generateModuleKeypair } from '../../packages/module/scripts/keygen.js';
import { packCortexModule, verifyModuleZipSignature } from '../../packages/module/scripts/pack.js';

const fixturesDir = path.resolve(__dirname, '../../packages/node/test/fixtures');
const mockClaude = path.join(fixturesDir, 'mock-claude.mjs');
const mockCodex = path.join(fixturesDir, 'mock-codex.mjs');
const mockAgy = path.join(fixturesDir, 'mock-agy.mjs');

async function waitFor<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  while (true) {
    const val = await fn();
    if (val) return val;
    if (Date.now() - start > timeoutMs) throw new Error('E2E waitFor timeout');
    await new Promise((r) => setTimeout(r, 40));
  }
}

describe('Cortex End-to-End Flow (Amnesia ModuleRunner + Hub + On-Prem Node)', () => {
  const hubs: HubServer[] = [];
  const nodes: CortexNodeDaemon[] = [];
  const tmpDirs: string[] = [];

  const mkTmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-e2e-'));
    tmpDirs.push(d);
    return d;
  };

  beforeAll(() => {
    for (const f of [mockClaude, mockCodex, mockAgy]) {
      fs.chmodSync(f, 0o755);
    }
  });

  afterEach(async () => {
    delete process.env.CORTEX_CLAUDE_BIN;
    delete process.env.CORTEX_CODEX_BIN;
    delete process.env.CORTEX_AGY_BIN;
    delete process.env.CORTEX_CLAUDE_HOME;
    for (const n of nodes.splice(0)) await n.stop();
    for (const h of hubs.splice(0)) await h.close();
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('runs complete flow through packed/signed Amnesia module backend -> Hub -> On-Prem Node (Claude, Codex, Agy, PTY, Git)', async () => {
    process.env.CORTEX_CLAUDE_BIN = mockClaude;
    process.env.CORTEX_CODEX_BIN = mockCodex;
    process.env.CORTEX_AGY_BIN = mockAgy;

    // Seed discovered local Claude Code session in temp home
    const fakeHome = mkTmp();
    process.env.CORTEX_CLAUDE_HOME = fakeHome;
    const claudeProj = path.join(fakeHome, '.claude', 'projects', 'local-proj');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, 'aaaa1111-2222-3333-4444-bbbbccccdddd.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: fakeHome, message: { content: 'Local existing session' } })}\n`,
    );

    // Real temp Git repo in allowedRoots
    const workspaceDir = mkTmp();
    execFileSync('git', ['init', '-b', 'main'], { cwd: workspaceDir });
    execFileSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: workspaceDir });
    execFileSync('git', ['config', 'user.name', 'E2E User'], { cwd: workspaceDir });
    fs.writeFileSync(path.join(workspaceDir, 'index.ts'), 'export const ok = true;\n');
    execFileSync('git', ['add', '-A'], { cwd: workspaceDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspaceDir });

    // 1. Pack & sign Amnesia module ZIP
    const kp = generateModuleKeypair();
    const packed = await packCortexModule({
      hub: 'cortex.example.com',
      sign: { privateKeyPem: kp.privateKeyPem, keyId: kp.keyId },
      trusted: true,
    });
    expect(packed.warnings).toEqual([]);
    expect(verifyModuleZipSignature(packed.zip, kp.publicKeyPem).ok).toBe(true);

    // Load actual bundled backend/index.mjs from the ZIP
    const zipEntries = unzipSync(packed.zip);
    const backendJs = Buffer.from(zipEntries['backend/index.mjs']).toString('utf8');
    const backendMod = (await import(`data:text/javascript;base64,${Buffer.from(backendJs, 'utf8').toString('base64')}`)) as {
      handle: (method: string, payload: unknown, ctx: { userId: string; moduleId: string; fetch: typeof fetch }) => Promise<unknown>;
    };

    // 2. Start real Hub
    const hub = createHubServer({ dataDir: ':memory:', port: 0, host: '127.0.0.1' });
    hubs.push(hub);
    const { httpUrl, wsUrl } = await hub.start();
    const uiToken = hub.bootstrapToken!;

    // Simulated Amnesia ModuleRunner + ModuleProxy (poisons globalThis.fetch, enforces 15s + 1MB cap)
    const origFetch = globalThis.fetch;
    const invokeModuleBackend = async <T = unknown>(method: string, data: unknown = {}): Promise<T> => {
      const ctxFetch: typeof fetch = async (input, init) => {
        const target = String(input);
        expect(target.startsWith('https://cortex.example.com/')).toBe(true);
        const rewritten = target.replace('https://cortex.example.com', httpUrl);
        return await origFetch(rewritten, init);
      };
      globalThis.fetch = async () => {
        throw new Error('SECURITY VIOLATION: backend called globalThis.fetch instead of ctx.fetch');
      };
      try {
        const result = await Promise.race([
          backendMod.handle(method, { token: uiToken, data }, { userId: 'amnesia_user_e2e', moduleId: 'cortex', fetch: ctxFetch }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Amnesia runner 15s timeout')), 15_000)),
        ]);
        expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(1024 * 1024);
        return result as T;
      } finally {
        globalThis.fetch = origFetch;
      }
    };

    // 3. Health + Pairing via module backend -> claim from On-Prem Node
    const health = await invokeModuleBackend<{ ok: boolean }>('health');
    expect(health.ok).toBe(true);

    const pair = await invokeModuleBackend<{ code: string }>('pair.create', { nodeName: 'MacBook Pro E2E' });
    const claimRes = await origFetch(`${httpUrl}/api/v1/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: pair.code,
        name: 'MacBook Pro E2E',
        kind: 'onprem',
        os: 'linux',
        hostname: 'mbp-e2e',
        allowedRoots: [workspaceDir, fakeHome],
      }),
    });
    const claimed = (await claimRes.json()) as { nodeId: string; nodeToken: string };

    const daemon = new CortexNodeDaemon({
      nodeId: claimed.nodeId,
      nodeToken: claimed.nodeToken,
      wsUrl,
      name: 'MacBook Pro E2E',
      allowedRoots: [workspaceDir, fakeHome],
      wrapSocketPath: path.join(mkTmp(), 'wrap.sock'),
      discoveryIntervalMs: 500,
    });
    nodes.push(daemon);
    await daemon.start();

    // 4. Sync sees node capabilities + discovered local Claude session
    let cursor = 0;
    const firstSync = await waitFor(async () => {
      const s = await invokeModuleBackend<SyncResponse>('sync', { cursor, waitMs: 500 });
      cursor = Math.max(cursor, s.cursor);
      const online = s.nodes.some((n) => n.id === claimed.nodeId && n.online);
      const hasDiscovered = s.sessions.some((x) => x.origin === 'discovered' && x.harness === 'claude');
      return online && hasDiscovered ? s : null;
    });
    const node = firstSync.nodes.find((n) => n.id === claimed.nodeId)!;
    expect(node.capabilities.clis.filter((c) => c.installed).map((c) => c.harness)).toEqual(
      expect.arrayContaining(['claude', 'codex', 'antigravity', 'shell']),
    );

    // 5. Claude Code session: prompt -> tool approval -> complete + notification check
    const claudeCreated = await invokeModuleBackend<{ session: { id: string } }>('session.create', {
      nodeId: claimed.nodeId,
      harness: 'claude',
      cwd: workspaceDir,
      prompt: 'Run tests',
    });
    const claudeId = claudeCreated.session.id;

    const claudeAppr = await waitFor(async () => {
      const s = await invokeModuleBackend<SyncResponse>('sync', { cursor, waitMs: 1000, activeSessionId: claudeId });
      cursor = Math.max(cursor, s.cursor);
      return s.pendingApprovals.find((a) => a.sessionId === claudeId);
    });
    for (const n of firstSync.notifications) {
      expect(NOTIFY_NO_LINKS_RE.test(n.title)).toBe(false);
    }

    await invokeModuleBackend('approval.decide', { approvalId: claudeAppr.id, decision: { optionId: 'allow_once' } });
    await waitFor(async () => {
      const s = await invokeModuleBackend<SyncResponse>('sync', { cursor, waitMs: 1000, activeSessionId: claudeId });
      cursor = Math.max(cursor, s.cursor);
      return s.events.some((e) => e.sessionId === claudeId && e.type === 'assistant_message' && e.text.includes('erfolgreich'));
    });

    // 6. Codex session: steer + approve
    const codexCreated = await invokeModuleBackend<{ session: { id: string } }>('session.create', {
      nodeId: claimed.nodeId,
      harness: 'codex',
      cwd: workspaceDir,
      prompt: 'Check status',
    });
    const codexId = codexCreated.session.id;
    const codexAppr = await waitFor(async () => {
      const s = await invokeModuleBackend<SyncResponse>('sync', { cursor, waitMs: 1000, activeSessionId: codexId });
      cursor = Math.max(cursor, s.cursor);
      return s.pendingApprovals.find((a) => a.sessionId === codexId);
    });
    await invokeModuleBackend('session.steer', { sessionId: codexId, text: 'focus on git' });
    await invokeModuleBackend('approval.decide', { approvalId: codexAppr.id, decision: { optionId: 'accept' } });
    await waitFor(async () => {
      const s = await invokeModuleBackend<SyncResponse>('sync', { cursor, waitMs: 1000, activeSessionId: codexId });
      cursor = Math.max(cursor, s.cursor);
      return s.events.some((e) => e.sessionId === codexId && e.type === 'assistant_message' && e.text.includes('Codex fertig'));
    });

    // 7. Antigravity session: ACP permission card
    const agyCreated = await invokeModuleBackend<{ session: { id: string } }>('session.create', {
      nodeId: claimed.nodeId,
      harness: 'antigravity',
      cwd: workspaceDir,
      prompt: 'Update readme',
    });
    const agyId = agyCreated.session.id;
    const agyAppr = await waitFor(async () => {
      const s = await invokeModuleBackend<SyncResponse>('sync', { cursor, waitMs: 1000, activeSessionId: agyId });
      cursor = Math.max(cursor, s.cursor);
      return s.pendingApprovals.find((a) => a.sessionId === agyId);
    });
    await invokeModuleBackend('approval.decide', { approvalId: agyAppr.id, decision: { optionId: 'allow_once' } });
    await waitFor(async () => {
      const s = await invokeModuleBackend<SyncResponse>('sync', { cursor, waitMs: 1000, activeSessionId: agyId });
      cursor = Math.max(cursor, s.cursor);
      return s.events.some((e) => e.sessionId === agyId && e.type === 'assistant_message' && e.text.includes('Antigravity fertig'));
    });

    // 8. Interactive PTY Remote Shell
    await invokeModuleBackend('terminal.open', { sessionId: claudeId, cwd: workspaceDir, cols: 100, rows: 30 });
    await invokeModuleBackend('terminal.input', { sessionId: claudeId, input: 'echo CORTEX_E2E_PTY_OK\n' });
    await waitFor(async () => {
      const s = await invokeModuleBackend<SyncResponse>('sync', { cursor, waitMs: 1000, activeSessionId: claudeId });
      cursor = Math.max(cursor, s.cursor);
      return s.events.some((e) => e.sessionId === claudeId && e.type === 'terminal_data' && e.data.includes('CORTEX_E2E_PTY_OK'));
    });

    // 9. Git status, diff, and commit
    fs.writeFileSync(path.join(workspaceDir, 'index.ts'), 'export const ok = "e2e";\n');
    const st = await invokeModuleBackend<{ isRepo: boolean; files: { path: string }[] }>('git.status', {
      nodeId: claimed.nodeId,
      cwd: workspaceDir,
    });
    expect(st.isRepo).toBe(true);
    expect(st.files.some((f) => f.path === 'index.ts')).toBe(true);

    const diff = await invokeModuleBackend<{ patch: string }[]>('git.diff', {
      nodeId: claimed.nodeId,
      cwd: workspaceDir,
      path: 'index.ts',
    });
    expect(diff[0].patch).toContain('+export const ok = "e2e";');

    await invokeModuleBackend('git.commit', {
      nodeId: claimed.nodeId,
      cwd: workspaceDir,
      message: 'test: update via cortex e2e',
      stageAll: true,
    });
    const stAfter = await invokeModuleBackend<{ clean: boolean }>('git.status', {
      nodeId: claimed.nodeId,
      cwd: workspaceDir,
    });
    expect(stAfter.clean).toBe(true);

    // 10. Command palette summary
    const summary = await invokeModuleBackend<SummaryResponse>('summary');
    expect(summary.onlineNodes).toBe(1);
    expect(summary.message).toContain('1 Rechner online');
  });
});
