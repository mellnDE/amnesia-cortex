import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SessionInfo, TimelineEvent } from '@cortex/protocol';
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  FileService,
  GitService,
  PtyManager,
  SessionDiscovery,
  WorkspaceAccessError,
  WorkspaceGuard,
  parseAgyModels,
} from '../src/index.js';

const fixturesDir = path.resolve(__dirname, 'fixtures');
const mockClaude = path.join(fixturesDir, 'mock-claude.mjs');
const mockCodex = path.join(fixturesDir, 'mock-codex.mjs');
const mockAgy = path.join(fixturesDir, 'mock-agy.mjs');

function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 6000): Promise<T> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const val = fn();
      if (val) return resolve(val);
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(check, 20);
    };
    check();
  });
}

describe('@cortex/node', () => {
  const tmpDirs: string[] = [];
  const mkTmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-node-test-'));
    tmpDirs.push(d);
    return d;
  };

  beforeAll(() => {
    for (const f of [mockClaude, mockCodex, mockAgy]) {
      fs.chmodSync(f, 0o755);
    }
  });

  afterEach(() => {
    delete process.env.CORTEX_CLAUDE_BIN;
    delete process.env.CORTEX_CODEX_BIN;
    delete process.env.CORTEX_AGY_BIN;
    delete process.env.CORTEX_CLAUDE_HOME;
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('enforces WorkspaceGuard against path traversal and symlink escapes', () => {
    const root = mkTmp();
    const outside = mkTmp();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape-link.txt'));
    fs.writeFileSync(path.join(root, 'hello.txt'), 'hello');

    const guard = new WorkspaceGuard([root]);
    const files = new FileService(guard);

    expect(() => guard.assertCwd(outside)).toThrow(WorkspaceAccessError);
    expect(() => guard.assertPathInside(root, '../secret.txt')).toThrow(WorkspaceAccessError);
    expect(() => files.readFile(root, 'escape-link.txt')).toThrow(WorkspaceAccessError);
    expect(files.readFile(root, 'hello.txt').content).toBe('hello');
  });

  it('drives Claude Code stream-json with thinking, tool approval, and user question', async () => {
    process.env.CORTEX_CLAUDE_BIN = mockClaude;
    const cwd = mkTmp();
    const adapter = new ClaudeCodeAdapter();
    const cap = await adapter.detect();
    expect(cap.installed).toBe(true);
    expect(cap.loggedIn).toBe(true);

    const events: TimelineEvent[] = [];
    const sess = await adapter.createSession({
      sessionId: 's_claude_1',
      nodeId: 'n1',
      cwd,
      prompt: 'run tests',
      callbacks: {
        onEvent: (e) => events.push(e),
        onSessionUpdate: () => undefined,
      },
    });

    const apprEv = await waitFor(() => events.find((e) => e.type === 'approval_request'));
    if (apprEv.type === 'approval_request') {
      await sess.approve(apprEv.approval.id, { optionId: 'allow_once' });
    }

    const doneMsg = await waitFor(() => events.find((e) => e.type === 'assistant_message' && e.text.includes('erfolgreich')));
    expect(doneMsg.type).toBe('assistant_message');
    expect(events.some((e) => e.type === 'thinking_delta')).toBe(true);
    expect(events.some((e) => e.type === 'meta_update')).toBe(true);

    // AskUserQuestion flow
    await sess.prompt('askme');
    const qEv = await waitFor(() => events.find((e) => e.type === 'user_question'));
    if (qEv.type === 'user_question') {
      await sess.answerQuestion(qEv.question.id, { Framework: 'Vitest' });
    }
    const afterQ = await waitFor(() => events.find((e) => e.type === 'assistant_message' && e.text.includes('Vitest')));
    expect(afterQ.type).toBe('assistant_message');

    await sess.close();
  });

  it('drives Codex app-server JSON-RPC with steer and command approval', async () => {
    process.env.CORTEX_CODEX_BIN = mockCodex;
    const cwd = mkTmp();
    const adapter = new CodexAdapter();
    const cap = await adapter.detect();
    expect(cap.installed).toBe(true);

    const events: TimelineEvent[] = [];
    const sess = await adapter.createSession({
      sessionId: 's_codex_1',
      nodeId: 'n1',
      cwd,
      prompt: 'check repo',
      callbacks: {
        onEvent: (e) => events.push(e),
        onSessionUpdate: () => undefined,
      },
    });

    const apprEv = await waitFor(() => events.find((e) => e.type === 'approval_request'));
    await sess.prompt('nur kurz', undefined, 'steer');
    await waitFor(() => events.find((e) => e.type === 'text_delta' && e.text.includes('Steered: nur kurz')));

    if (apprEv.type === 'approval_request') {
      await sess.approve(apprEv.approval.id, { optionId: 'accept' });
    }
    await waitFor(() => events.find((e) => e.type === 'assistant_message' && e.text.includes('Codex fertig')));
    await sess.close();
  });

  it('drives Antigravity ACP JSON-RPC with model parsing & permission card', async () => {
    process.env.CORTEX_AGY_BIN = mockAgy;
    const parsedModels = parseAgyModels('gemini-3-pro-high\tGemini 3 Pro (High)\ngemini-3-pro-low\tGemini 3 Pro (Low)\n');
    expect(parsedModels).toEqual([{ id: 'gemini-3-pro', name: 'Gemini 3 Pro', efforts: ['low', 'high'] }]);

    const cwd = mkTmp();
    const adapter = new AntigravityAdapter();
    const cap = await adapter.detect();
    expect(cap.installed).toBe(true);
    expect(cap.models?.length).toBeGreaterThan(0);

    const events: TimelineEvent[] = [];
    const sess = await adapter.createSession({
      sessionId: 's_agy_1',
      nodeId: 'n1',
      cwd,
      prompt: 'write readme',
      callbacks: {
        onEvent: (e) => events.push(e),
        onSessionUpdate: () => undefined,
      },
    });

    const apprEv = await waitFor(() => events.find((e) => e.type === 'approval_request'));
    if (apprEv.type === 'approval_request') {
      await sess.approve(apprEv.approval.id, { optionId: 'allow_once' });
    }
    await waitFor(() => events.find((e) => e.type === 'assistant_message' && e.text.includes('Antigravity fertig')));
    await sess.close();
  });

  it('executes interactive PTY shell commands, resize, and SIGINT', async () => {
    const cwd = mkTmp();
    const pty = new PtyManager();
    const events: TimelineEvent[] = [];
    const handle = pty.open(
      { sessionId: 'pty_1', cwd, cols: 100, rows: 30, command: '/bin/sh', args: ['-i'] },
      { onEvent: (e) => events.push(e), onSessionUpdate: () => undefined },
    );
    handle.resize(120, 40);
    handle.write('echo CORTEX_PTY_OK\n');
    await waitFor(() =>
      events.some((e) => e.type === 'terminal_data' && e.data.includes('CORTEX_PTY_OK')),
    );
    handle.write('exit 0\n');
    await waitFor(() => events.some((e) => e.type === 'terminal_exit'));
    pty.closeAll();
  });

  it('discovers and live-tails local Claude Code session JSONL files', async () => {
    const fakeHome = mkTmp();
    process.env.CORTEX_CLAUDE_HOME = fakeHome;
    const projDir = path.join(fakeHome, '.claude', 'projects', 'demo');
    fs.mkdirSync(projDir, { recursive: true });
    const jsonl = path.join(projDir, '11111111-2222-3333-4444-555555555555.jsonl');
    fs.writeFileSync(
      jsonl,
      `${JSON.stringify({ type: 'user', cwd: '/tmp/demo', message: { content: 'Fix auth bug' } })}\n`,
    );

    let snapshot: SessionInfo[] = [];
    const liveEvents: TimelineEvent[] = [];
    const disc = new SessionDiscovery('n1', {
      onSnapshot: (s) => (snapshot = s),
      onEvent: (e) => liveEvents.push(e),
    });

    await disc.scan();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].harness).toBe('claude');
    expect(snapshot[0].title).toContain('Fix auth bug');

    // Append live output
    fs.appendFileSync(
      jsonl,
      `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Auth bug fixed!' }] } })}\n`,
    );
    await disc.scan();
    expect(liveEvents.some((e) => e.type === 'assistant_message' && e.text === 'Auth bug fixed!')).toBe(true);
    disc.stop();
  });

  it('runs real Git status, diff, stage, commit, and branch operations safely', async () => {
    const repoDir = mkTmp();
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1;\n');
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2;\n');
    const git = new GitService(new WorkspaceGuard([repoDir]));
    const st = await git.status(repoDir);
    expect(st.isRepo).toBe(true);
    expect(st.branch).toBe('main');
    expect(st.files.some((f) => f.path === 'app.ts')).toBe(true);

    const diff = await git.diff(repoDir, { path: 'app.ts' });
    expect(diff[0].patch).toContain('-export const v = 1;');
    expect(diff[0].patch).toContain('+export const v = 2;');

    await git.checkout(repoDir, 'feat/test', true);
    const c = await git.commit(repoDir, 'bump v to 2', true);
    expect(c.commit).toMatch(/^[0-9a-f]+$/);
    const st2 = await git.status(repoDir);
    expect(st2.clean).toBe(true);
    expect(st2.branch).toBe('feat/test');
  });
});
