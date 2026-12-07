import path from 'node:path';
import type { CliStatus, SessionInfo } from '@cortex/protocol';
import type { CreateAdapterSessionOpts, HarnessAdapter, ManagedSession } from './base.js';
import type { PtyManager } from './pty.js';

export class ShellAdapter implements HarnessAdapter {
  readonly kind = 'shell' as const;

  constructor(private readonly pty: PtyManager) {}

  async detect(): Promise<CliStatus> {
    return {
      harness: 'shell',
      installed: true,
      binPath: process.env.SHELL || '/bin/bash',
      loggedIn: true,
    };
  }

  async createSession(opts: CreateAdapterSessionOpts): Promise<ManagedSession> {
    const createdAt = new Date().toISOString();
    let info: SessionInfo = {
      id: opts.sessionId,
      nodeId: opts.nodeId,
      harness: 'shell',
      origin: 'managed',
      status: 'running',
      title: opts.title?.trim() || `Shell · ${path.basename(opts.cwd)}`,
      cwd: opts.cwd,
      hasTerminal: true,
      createdAt,
      updatedAt: createdAt,
    };

    const handle = this.pty.open(
      {
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        cols: opts.cols ?? 120,
        rows: opts.rows ?? 32,
      },
      opts.callbacks,
    );

    opts.callbacks.onSessionUpdate(info);
    if (opts.prompt) {
      handle.write(`${opts.prompt}\n`);
    }

    return {
      get info() {
        return info;
      },
      async prompt(text: string) {
        handle.write(`${text}\n`);
      },
      async interrupt() {
        handle.signal('SIGINT');
      },
      async setConfig() {
        // no-op for shell
      },
      async approve() {
        // no-op for shell
      },
      async answerQuestion() {
        // no-op for shell
      },
      async close() {
        handle.close();
        info = { ...info, status: 'completed', updatedAt: new Date().toISOString() };
        opts.callbacks.onSessionUpdate(info);
      },
    };
  }
}
