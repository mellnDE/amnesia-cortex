import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import {
  nodeRpcMethodSchemas,
  type NodeCapabilities,
  type NodeKind,
  type SessionInfo,
  type TimelineEvent,
  type WsHubToNode,
  type WsNodeToHub,
} from '@cortex/protocol';
import { AntigravityAdapter } from './adapters/antigravity.js';
import { HarnessRegistry, type ManagedSession, type SessionCallbacks } from './adapters/base.js';
import { ClaudeCodeAdapter } from './adapters/claude-code.js';
import { CodexAdapter } from './adapters/codex.js';
import { findExecutable, PtyManager } from './adapters/pty.js';
import { ShellAdapter } from './adapters/shell.js';
import { SessionDiscovery } from './discovery/session-discovery.js';
import { FileService } from './files.js';
import { GitService } from './git.js';
import { WorkspaceGuard } from './security.js';
import { defaultWrapSocketPath } from './wrap.js';

const execFileAsync = promisify(execFile);

export interface DaemonOptions {
  nodeId: string;
  nodeToken: string;
  wsUrl: string;
  name: string;
  kind?: NodeKind;
  allowedRoots: string[];
  tags?: string[];
  wrapSocketPath?: string;
  enableDiscovery?: boolean;
  discoveryIntervalMs?: number;
  extraRpcHandlers?: Record<string, (params: unknown, ctx: DaemonContext) => Promise<unknown>>;
}

export interface DaemonContext {
  nodeId: string;
  registry: HarnessRegistry;
  pty: PtyManager;
  guard: WorkspaceGuard;
  git: GitService;
  files: FileService;
  sessions: Map<string, ManagedSession>;
  callbacksForSession: () => SessionCallbacks;
  sendToHub: (msg: WsNodeToHub) => void;
}

export class CortexNodeDaemon {
  readonly guard: WorkspaceGuard;
  readonly pty: PtyManager;
  readonly registry: HarnessRegistry;
  readonly git: GitService;
  readonly files: FileService;
  readonly sessions = new Map<string, ManagedSession>();
  private readonly discoveredById = new Map<string, SessionInfo>();
  private readonly wrapSockets = new Map<string, net.Socket>();
  private readonly discovery: SessionDiscovery | null;
  private wrapServer: net.Server | null = null;
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private reconnectAttempts = 0;
  private lastCapabilities: NodeCapabilities | null = null;
  private connectedResolve: (() => void) | null = null;

  constructor(private readonly opts: DaemonOptions) {
    this.guard = new WorkspaceGuard(opts.allowedRoots);
    this.pty = new PtyManager();
    this.registry = new HarnessRegistry();
    this.registry.register(new ClaudeCodeAdapter());
    this.registry.register(new CodexAdapter());
    this.registry.register(new AntigravityAdapter());
    this.registry.register(new ShellAdapter(this.pty));
    this.git = new GitService(this.guard);
    this.files = new FileService(this.guard);

    this.discovery =
      opts.enableDiscovery === false
        ? null
        : new SessionDiscovery(
            opts.nodeId,
            {
              onSnapshot: (list) => {
                this.discoveredById.clear();
                for (const s of list) this.discoveredById.set(s.id, s);
                this.sendToHub({ type: 'node.sessions_snapshot', sessions: list });
              },
              onEvent: (ev) => {
                this.sendToHub({ type: 'session.event', event: ev });
              },
            },
            opts.discoveryIntervalMs ?? 3_000,
          );
  }

  private callbacks(): SessionCallbacks {
    return {
      onEvent: (event: TimelineEvent) => {
        this.sendToHub({ type: 'session.event', event });
      },
      onSessionUpdate: (session: SessionInfo) => {
        this.sendToHub({ type: 'session.upsert', session });
      },
    };
  }

  private sendToHub(msg: WsNodeToHub) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  async detectCapabilities(): Promise<NodeCapabilities> {
    const clis = await this.registry.detectAll();
    const caps: NodeCapabilities = {
      clis,
      ptyAvailable: this.pty.available,
      tmuxAvailable: !!findExecutable('tmux'),
      gitAvailable: !!findExecutable('git'),
      ghAvailable: !!findExecutable('gh'),
      dockerAvailable: !!findExecutable('docker'),
    };
    this.lastCapabilities = caps;
    return caps;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.detectCapabilities();
    this.startWrapSocket();
    await this.connectWs();
    this.discovery?.start();
  }

  private startWrapSocket() {
    const sockPath = this.opts.wrapSocketPath ?? defaultWrapSocketPath();
    if (!sockPath) return;
    try {
      fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
      if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
    } catch {
      return;
    }
    this.wrapServer = net.createServer((c) => {
      let buf = '';
      let registeredId: string | null = null;
      c.on('error', () => undefined);
      c.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        const parts = buf.split('\n');
        buf = parts.pop() ?? '';
        for (const line of parts) {
          if (!line.trim()) continue;
          try {
            const m = JSON.parse(line) as {
              type: string;
              sessionId?: string;
              harness?: SessionInfo['harness'];
              title?: string;
              cwd?: string;
              data?: string;
              stream?: 'stdout' | 'stderr';
              code?: number;
            };
            if (m.type === 'wrap.register' && m.sessionId) {
              registeredId = m.sessionId;
              this.wrapSockets.set(m.sessionId, c);
              const nowIso = new Date().toISOString();
              this.sendToHub({
                type: 'session.upsert',
                session: {
                  id: m.sessionId,
                  nodeId: this.opts.nodeId,
                  harness: m.harness ?? 'shell',
                  origin: 'wrapped',
                  status: 'running',
                  title: m.title ?? 'Wrapped CLI',
                  cwd: m.cwd ?? process.cwd(),
                  hasTerminal: true,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              });
            } else if (m.type === 'wrap.data' && m.sessionId && typeof m.data === 'string') {
              this.sendToHub({
                type: 'session.event',
                event: {
                  sessionId: m.sessionId,
                  ts: new Date().toISOString(),
                  type: 'terminal_data',
                  stream: m.stream ?? 'stdout',
                  data: m.data,
                },
              });
            } else if (m.type === 'wrap.exit' && m.sessionId) {
              this.wrapSockets.delete(m.sessionId);
              const ts = new Date().toISOString();
              this.sendToHub({
                type: 'session.event',
                event: { sessionId: m.sessionId, ts, type: 'terminal_exit', code: m.code ?? 0 },
              });
              this.sendToHub({
                type: 'session.event',
                event: { sessionId: m.sessionId, ts, type: 'status_change', status: 'completed' },
              });
            }
          } catch {
            // ignore
          }
        }
      });
      c.on('close', () => {
        if (registeredId) this.wrapSockets.delete(registeredId);
      });
    });
    this.wrapServer.on('error', () => undefined);
    this.wrapServer.listen(sockPath, () => {
      try {
        fs.chmodSync(sockPath, 0o600);
      } catch {
        // ignore
      }
    });
  }

  private connectWs(): Promise<void> {
    return new Promise((resolve) => {
      this.connectedResolve = resolve;
      const open = () => {
        if (this.stopped) return;
        const ws = new WebSocket(this.opts.wsUrl, {
          headers: { Authorization: `Bearer ${this.opts.nodeToken}` },
        });
        this.ws = ws;

        ws.on('open', async () => {
          this.reconnectAttempts = 0;
          const caps = this.lastCapabilities ?? (await this.detectCapabilities());
          this.sendToHub({
            type: 'node.hello',
            nodeId: this.opts.nodeId,
            name: this.opts.name,
            kind: this.opts.kind ?? 'onprem',
            os: `${os.platform()}/${os.arch()}`,
            hostname: os.hostname(),
            capabilities: caps,
            allowedRoots: this.guard.roots,
            tags: this.opts.tags,
          });
          // Re-push all active managed sessions
          for (const s of this.sessions.values()) {
            this.sendToHub({ type: 'session.upsert', session: s.info });
          }
          if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = setInterval(() => {
            this.sendToHub({ type: 'node.heartbeat' });
          }, 25_000);
          this.heartbeatTimer.unref();

          const r = this.connectedResolve;
          this.connectedResolve = null;
          r?.();
        });

        ws.on('message', (data) => {
          void this.handleHubMessage(data.toString('utf8'));
        });

        ws.on('close', () => {
          if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
          }
          if (!this.stopped) {
            const exp = Math.min(30_000, 1000 * 2 ** Math.min(this.reconnectAttempts++, 5));
            const jitter = Math.floor(Math.random() * 500);
            this.reconnectTimer = setTimeout(open, exp + jitter);
            this.reconnectTimer.unref();
          }
        });

        ws.on('error', () => {
          // close handler performs backoff reconnect
        });
      };
      open();
    });
  }

  private async handleHubMessage(raw: string) {
    let msg: WsHubToNode;
    try {
      msg = JSON.parse(raw) as WsHubToNode;
    } catch {
      return;
    }
    if (msg.type === 'hub.ack') {
      void this.discovery?.scan();
      return;
    }
    if (msg.type !== 'rpc.request') return;

    try {
      const result = await this.dispatchRpc(msg.method, msg.params);
      this.sendToHub({ type: 'rpc.response', requestId: msg.requestId, ok: true, result });
    } catch (err) {
      const e = err as { code?: string; status?: number; message?: string };
      this.sendToHub({
        type: 'rpc.response',
        requestId: msg.requestId,
        ok: false,
        error: {
          code: e.code ?? 'rpc_failed',
          status: e.status ?? 400,
          message: e.message ?? String(err),
        },
      });
    }
  }

  private async dispatchRpc(method: string, rawParams: unknown): Promise<unknown> {
    if (this.opts.extraRpcHandlers && Object.hasOwn(this.opts.extraRpcHandlers, method)) {
      const ctx: DaemonContext = {
        nodeId: this.opts.nodeId,
        registry: this.registry,
        pty: this.pty,
        guard: this.guard,
        git: this.git,
        files: this.files,
        sessions: this.sessions,
        callbacksForSession: () => this.callbacks(),
        sendToHub: (m) => this.sendToHub(m),
      };
      return await this.opts.extraRpcHandlers[method](rawParams, ctx);
    }

    const schema = (nodeRpcMethodSchemas as Record<string, { parse: (x: unknown) => any }>)[method];
    const params = schema ? schema.parse(rawParams ?? {}) : (rawParams as Record<string, any>);

    switch (method) {
      case 'session.create': {
        const cwd = this.guard.assertCwd(params.cwd);
        const adapter = this.registry.get(params.harness);
        if (!adapter) throw new Error(`Unbekanntes Harness: ${params.harness}`);
        const sessionId = `sess_${crypto.randomBytes(6).toString('hex')}`;
        const managed = await adapter.createSession({
          sessionId,
          nodeId: this.opts.nodeId,
          cwd,
          title: params.title,
          prompt: params.prompt,
          attachments: params.attachments,
          config: params.config,
          externalSessionId: params.externalSessionId,
          cols: params.cols,
          rows: params.rows,
          callbacks: this.callbacks(),
        });
        this.sessions.set(sessionId, managed);
        const git = await this.git.status(cwd).catch(() => null);
        const info = git?.branch ? { ...managed.info, gitBranch: git.branch } : managed.info;
        this.sendToHub({ type: 'session.upsert', session: info });
        return { session: info };
      }

      case 'session.resume': {
        const existing = params.sessionId ? this.sessions.get(params.sessionId) : undefined;
        if (existing) {
          return { session: existing.info };
        }
        const discovered = params.sessionId ? this.discoveredById.get(params.sessionId) : undefined;
        const cwd = this.guard.assertCwd(params.cwd || discovered?.cwd || this.guard.roots[0]);
        const harness = params.harness || discovered?.harness || 'claude';
        const adapter = this.registry.get(harness);
        if (!adapter) throw new Error(`Kein Adapter für ${harness}`);
        const sessionId = `sess_${crypto.randomBytes(6).toString('hex')}`;
        const managed = await adapter.createSession({
          sessionId,
          nodeId: this.opts.nodeId,
          cwd,
          title: discovered?.title ? `${discovered.title}` : undefined,
          config: params.config ?? discovered?.config,
          externalSessionId: params.externalSessionId ?? discovered?.externalSessionId ?? undefined,
          callbacks: this.callbacks(),
        });
        this.sessions.set(sessionId, managed);
        return { session: managed.info };
      }

      case 'session.fork': {
        const s = this.sessions.get(params.sessionId);
        if (!s || !s.fork) throw new Error('Session unterstützt kein Forking oder ist nicht aktiv');
        const newId = `sess_${crypto.randomBytes(6).toString('hex')}`;
        const forked = await s.fork(newId, params.title);
        this.sessions.set(newId, forked);
        return { session: forked.info };
      }

      case 'session.prompt': {
        const s = this.sessions.get(params.sessionId);
        if (s) {
          await s.prompt(params.text, params.attachments, params.mode);
          return { ok: true };
        }
        const disc = this.discoveredById.get(params.sessionId);
        if (disc?.origin === 'tmux' && disc.externalSessionId) {
          await execFileAsync('tmux', ['send-keys', '-t', disc.externalSessionId, params.text, 'Enter'], { timeout: 5000 });
          return { ok: true };
        }
        throw new Error('Session läuft nicht aktiv auf diesem Rechner (ggf. zuerst „Übernehmen / Resume“ klicken)');
      }

      case 'session.interrupt': {
        const s = this.sessions.get(params.sessionId);
        if (!s) throw new Error('Session nicht aktiv');
        await s.interrupt();
        return { ok: true };
      }

      case 'session.set_config': {
        const s = this.sessions.get(params.sessionId);
        if (!s) throw new Error('Session nicht aktiv');
        await s.setConfig(params.config);
        return { ok: true };
      }

      case 'session.slash': {
        const s = this.sessions.get(params.sessionId);
        if (!s) throw new Error('Session nicht aktiv');
        if (s.slash) await s.slash(params.command);
        else await s.prompt(params.command);
        return { ok: true };
      }

      case 'session.approve': {
        const s = this.sessions.get(params.sessionId);
        if (!s) throw new Error('Session nicht aktiv');
        await s.approve(params.approvalId, params.decision);
        return { ok: true };
      }

      case 'session.answer_question': {
        const s = this.sessions.get(params.sessionId);
        if (!s) throw new Error('Session nicht aktiv');
        await s.answerQuestion(params.questionId, params.answers);
        return { ok: true };
      }

      case 'session.close': {
        const s = this.sessions.get(params.sessionId);
        if (s) {
          await s.close();
          this.sessions.delete(params.sessionId);
        }
        this.pty.get(params.sessionId)?.close();
        return { ok: true };
      }

      case 'terminal.open': {
        const disc = this.discoveredById.get(params.sessionId);
        if (disc?.origin === 'tmux' && disc.externalSessionId) {
          const { stdout } = await execFileAsync('tmux', ['capture-pane', '-p', '-t', disc.externalSessionId, '-S', '-200'], { timeout: 5000 });
          return { ok: true, scrollback: stdout, origin: 'tmux' };
        }
        const existingPty = this.pty.get(params.sessionId);
        if (existingPty) {
          return { ok: true, scrollback: existingPty.getScrollback() };
        }
        const managed = this.sessions.get(params.sessionId);
        const cwd = this.guard.assertCwd(params.cwd || managed?.info.cwd || this.guard.roots[0]);
        this.pty.open(
          {
            sessionId: params.sessionId,
            cwd,
            cols: params.cols,
            rows: params.rows,
            command: params.command,
            args: params.args,
          },
          this.callbacks(),
        );
        return { ok: true, scrollback: '' };
      }

      case 'terminal.input': {
        const wrap = this.wrapSockets.get(params.sessionId);
        if (wrap && !wrap.destroyed) {
          wrap.write(`${JSON.stringify({ type: 'input', data: params.data })}\n`);
          return { ok: true };
        }
        const disc = this.discoveredById.get(params.sessionId);
        if (disc?.origin === 'tmux' && disc.externalSessionId) {
          await execFileAsync('tmux', ['send-keys', '-t', disc.externalSessionId, '-l', params.data], { timeout: 5000 });
          return { ok: true };
        }
        const p = this.pty.get(params.sessionId);
        if (!p) throw new Error('Kein aktives Terminal für diese Session');
        p.write(params.data);
        return { ok: true };
      }

      case 'terminal.resize': {
        this.pty.get(params.sessionId)?.resize(params.cols, params.rows);
        return { ok: true };
      }

      case 'terminal.signal': {
        const wrap = this.wrapSockets.get(params.sessionId);
        if (wrap && !wrap.destroyed) {
          wrap.write(`${JSON.stringify({ type: 'signal', signal: params.signal })}\n`);
          return { ok: true };
        }
        this.pty.get(params.sessionId)?.signal(params.signal);
        return { ok: true };
      }

      case 'terminal.close': {
        this.pty.get(params.sessionId)?.close();
        return { ok: true };
      }

      case 'workspace.roots':
        return this.files.roots();
      case 'workspace.files':
        return this.files.listFiles(params.cwd, params.subpath, params.depth);
      case 'workspace.read':
        return this.files.readFile(params.cwd, params.path);
      case 'git.status':
        return await this.git.status(params.cwd);
      case 'git.diff':
        return await this.git.diff(params.cwd, { path: params.path, staged: params.staged });
      case 'git.stage':
        return await this.git.stage(params.cwd, params.paths);
      case 'git.unstage':
        return await this.git.unstage(params.cwd, params.paths);
      case 'git.revert':
        return await this.git.revert(params.cwd, params.paths);
      case 'git.commit':
        return await this.git.commit(params.cwd, params.message, params.stageAll);
      case 'git.push':
        return await this.git.push(params.cwd, params);
      case 'git.branches':
        return await this.git.branches(params.cwd);
      case 'git.checkout':
        return await this.git.checkout(params.cwd, params.branch, params.create);
      case 'git.pr':
        return await this.git.createPr(params.cwd, params);

      default:
        throw new Error(`Unbekannte RPC-Methode: ${method}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.discovery?.stop();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const s of this.sessions.values()) {
      await s.close().catch(() => undefined);
    }
    this.sessions.clear();
    this.pty.closeAll();
    if (this.wrapServer) {
      await new Promise<void>((resolve) => this.wrapServer!.close(() => resolve()));
      this.wrapServer = null;
    }
    if (this.ws) {
      this.ws.close(1000, 'Node stopping');
      this.ws = null;
    }
  }
}
