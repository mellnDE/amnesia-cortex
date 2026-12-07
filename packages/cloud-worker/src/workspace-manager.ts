import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CloudWorkspace, HarnessKind, SessionConfig, SessionInfo } from '@cortex/protocol';
import type { DaemonContext } from '@cortex/node';

const execFileAsync = promisify(execFile);

function withGitAskPass<T>(token: string | undefined, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  if (!token) {
    return fn({ ...process.env, GIT_TERMINAL_PROMPT: '0' });
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-git-auth-'));
  const script = path.join(tmp, 'askpass.sh');
  fs.writeFileSync(
    script,
    `#!/bin/sh
case "$1" in
  *Username*) printf 'x-access-token\\n' ;;
  *) printf '%s\\n' "$CORTEX_GIT_TOKEN" ;;
esac
`,
    { mode: 0o700 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: script,
    CORTEX_GIT_TOKEN: token,
  };
  return fn(env).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

export class CloudWorkspaceManager {
  readonly rootDir: string;
  readonly worktreesDir: string;
  readonly mirrorsDir: string;
  private readonly workspaces = new Map<string, CloudWorkspace>();

  constructor(dataDir: string) {
    this.rootDir = path.resolve(dataDir);
    this.worktreesDir = path.join(this.rootDir, 'worktrees');
    this.mirrorsDir = path.join(this.rootDir, 'mirrors');
    fs.mkdirSync(this.worktreesDir, { recursive: true });
    fs.mkdirSync(this.mirrorsDir, { recursive: true });
  }

  listWorkspaces(): CloudWorkspace[] {
    return [...this.workspaces.values()];
  }

  async createWorkspace(
    params: {
      workspaceId: string;
      repoId: string;
      repoName: string;
      repoUrl: string;
      token?: string;
      baseBranch: string;
      branch: string;
      harness: HarnessKind;
      prompt?: string;
      title?: string;
      config?: SessionConfig;
    },
    ctx: DaemonContext,
  ): Promise<{ workspace: CloudWorkspace; session: SessionInfo }> {
    const safeId = params.workspaceId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('Ungültige Workspace-ID');
    const workDir = path.join(this.worktreesDir, safeId);
    if (fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }

    await withGitAskPass(params.token, async (env) => {
      await execFileAsync(
        'git',
        ['clone', '--branch', params.baseBranch, '--single-branch', params.repoUrl, workDir],
        { env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
      );
    });

    // Ensure local branch is clean & detached onto the new feature branch
    await execFileAsync('git', ['checkout', '-b', params.branch], { cwd: workDir, timeout: 15_000 });

    // Ensure git author defaults inside isolated cloud workspace if not configured globally
    for (const [k, v] of [
      ['user.name', process.env.CORTEX_GIT_AUTHOR_NAME || 'Cortex Cloud Agent'],
      ['user.email', process.env.CORTEX_GIT_AUTHOR_EMAIL || 'cortex@localhost'],
    ]) {
      const existing = await execFileAsync('git', ['config', '--get', k], { cwd: workDir }).catch(() => ({ stdout: '' }));
      if (!existing.stdout.trim()) {
        await execFileAsync('git', ['config', k, v], { cwd: workDir });
      }
    }

    const createdAt = new Date().toISOString();
    const workspace: CloudWorkspace = {
      id: safeId,
      repoId: params.repoId,
      repoName: params.repoName,
      branch: params.branch,
      baseBranch: params.baseBranch,
      path: workDir,
      containerId: null,
      createdAt,
    };
    this.workspaces.set(safeId, workspace);

    const adapter = ctx.registry.get(params.harness);
    if (!adapter) throw new Error(`Unbekanntes Harness: ${params.harness}`);
    const sessionId = `sess_${crypto.randomBytes(6).toString('hex')}`;
    const managed = await adapter.createSession({
      sessionId,
      nodeId: ctx.nodeId,
      cwd: workDir,
      title: params.title?.trim() || `${params.repoName} (${params.branch})`,
      prompt: params.prompt,
      config: params.config,
      callbacks: ctx.callbacksForSession(),
    });
    ctx.sessions.set(sessionId, managed);

    const sessionInfo: SessionInfo = {
      ...managed.info,
      origin: 'cloud-git',
      gitBranch: params.branch,
      cloudRepoId: params.repoId,
    };
    ctx.sendToHub({ type: 'session.upsert', session: sessionInfo });

    return { workspace, session: sessionInfo };
  }

  async deleteWorkspace(workspaceId: string, ctx: DaemonContext): Promise<{ ok: true }> {
    const ws = this.workspaces.get(workspaceId);
    const workDir = path.join(this.worktreesDir, workspaceId.replace(/[^a-zA-Z0-9_-]/g, ''));
    for (const [sid, s] of ctx.sessions.entries()) {
      if (s.info.cwd === workDir) {
        await s.close().catch(() => undefined);
        ctx.sessions.delete(sid);
      }
    }
    if (fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
    if (ws) this.workspaces.delete(workspaceId);
    return { ok: true };
  }
}
