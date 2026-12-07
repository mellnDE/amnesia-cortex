import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GitDiffFile, GitFileStatus, GitStatus } from '@cortex/protocol';
import type { WorkspaceGuard } from './security.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[], timeoutMs = 20_000): Promise<{ stdout: string; stderr: string }> {
  return await execFileAsync('git', args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
}

export class GitService {
  constructor(private readonly guard: WorkspaceGuard) {}

  async status(rawCwd: string): Promise<GitStatus> {
    const cwd = this.guard.assertCwd(rawCwd);
    try {
      const { stdout: topOut } = await runGit(cwd, ['rev-parse', '--show-toplevel']);
      const root = topOut.trim();
      const { stdout } = await runGit(cwd, ['status', '--porcelain=v2', '-b']);
      let branch: string | null = null;
      let upstream: string | null = null;
      let ahead = 0;
      let behind = 0;
      const files: GitFileStatus[] = [];

      for (const line of stdout.split('\n')) {
        if (!line) continue;
        if (line.startsWith('# branch.head ')) {
          const b = line.slice('# branch.head '.length).trim();
          branch = b === '(detached)' ? null : b;
        } else if (line.startsWith('# branch.upstream ')) {
          upstream = line.slice('# branch.upstream '.length).trim();
        } else if (line.startsWith('# branch.ab ')) {
          const m = /\+(\d+)\s+-(\d+)/.exec(line);
          if (m) {
            ahead = Number(m[1]);
            behind = Number(m[2]);
          }
        } else if (line.startsWith('1 ')) {
          const parts = line.split(' ');
          const xy = parts[1] ?? '..';
          const filePath = parts.slice(8).join(' ');
          files.push({ path: filePath, indexStatus: xy[0] ?? '.', worktreeStatus: xy[1] ?? '.' });
        } else if (line.startsWith('2 ')) {
          const [left, origPath] = line.split('\t');
          const parts = left.split(' ');
          const xy = parts[1] ?? '..';
          const filePath = parts.slice(9).join(' ');
          files.push({ path: filePath, origPath, indexStatus: xy[0] ?? '.', worktreeStatus: xy[1] ?? '.' });
        } else if (line.startsWith('? ')) {
          files.push({ path: line.slice(2), indexStatus: '?', worktreeStatus: '?' });
        } else if (line.startsWith('u ')) {
          const parts = line.split(' ');
          files.push({ path: parts.slice(10).join(' '), indexStatus: 'U', worktreeStatus: 'U' });
        }
      }

      return { isRepo: true, root, branch, upstream, ahead, behind, files, clean: files.length === 0 };
    } catch {
      return { isRepo: false, branch: null, ahead: 0, behind: 0, files: [], clean: true };
    }
  }

  async diff(rawCwd: string, opts: { path?: string; staged?: boolean } = {}): Promise<GitDiffFile[]> {
    const cwd = this.guard.assertCwd(rawCwd);
    const args = ['diff', '--no-color'];
    if (opts.staged) args.push('--cached');
    if (opts.path) {
      const checked = this.guard.assertPathInside(cwd, opts.path);
      args.push('--', checked.rel);
    }
    const { stdout } = await runGit(cwd, args);
    const MAX_PATCH = 180 * 1024;
    const truncated = stdout.length > MAX_PATCH;
    const patch = truncated ? `${stdout.slice(0, MAX_PATCH)}\n… [Diff gekürzt]` : stdout;
    return [
      {
        path: opts.path ?? '(all)',
        staged: !!opts.staged,
        patch,
        truncated,
      },
    ];
  }

  async stage(rawCwd: string, paths: string[]): Promise<{ ok: true }> {
    const cwd = this.guard.assertCwd(rawCwd);
    const clean = paths.map((p) => (p === '.' ? '.' : this.guard.assertPathInside(cwd, p).rel));
    await runGit(cwd, ['add', '--', ...clean]);
    return { ok: true };
  }

  async unstage(rawCwd: string, paths: string[]): Promise<{ ok: true }> {
    const cwd = this.guard.assertCwd(rawCwd);
    const clean = paths.map((p) => (p === '.' ? '.' : this.guard.assertPathInside(cwd, p).rel));
    await runGit(cwd, ['restore', '--staged', '--', ...clean]);
    return { ok: true };
  }

  async revert(rawCwd: string, paths: string[]): Promise<{ ok: true }> {
    const cwd = this.guard.assertCwd(rawCwd);
    const clean = paths.map((p) => this.guard.assertPathInside(cwd, p).rel);
    await runGit(cwd, ['checkout', '--', ...clean]);
    return { ok: true };
  }

  async commit(rawCwd: string, message: string, stageAll = false): Promise<{ commit: string }> {
    const cwd = this.guard.assertCwd(rawCwd);
    if (stageAll) {
      await runGit(cwd, ['add', '-A']);
    }
    await runGit(cwd, ['commit', '-m', message]);
    const { stdout } = await runGit(cwd, ['rev-parse', '--short', 'HEAD']);
    return { commit: stdout.trim() };
  }

  async push(rawCwd: string, opts: { remote?: string; branch?: string; setUpstream?: boolean } = {}): Promise<{ output: string }> {
    const cwd = this.guard.assertCwd(rawCwd);
    const args = ['push'];
    if (opts.setUpstream) args.push('-u');
    args.push(opts.remote || 'origin');
    if (opts.branch) args.push(opts.branch);
    const { stdout, stderr } = await runGit(cwd, args, 60_000);
    return { output: [stdout, stderr].filter(Boolean).join('\n').trim() };
  }

  async branches(rawCwd: string): Promise<{ current: string | null; branches: string[] }> {
    const cwd = this.guard.assertCwd(rawCwd);
    const { stdout } = await runGit(cwd, ['branch', '--format=%(HEAD)|%(refname:short)']);
    let current: string | null = null;
    const branches: string[] = [];
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      const [head, name] = line.split('|');
      if (name) {
        branches.push(name);
        if (head === '*') current = name;
      }
    }
    return { current, branches };
  }

  async checkout(rawCwd: string, branch: string, create = false): Promise<{ branch: string }> {
    const cwd = this.guard.assertCwd(rawCwd);
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-')) {
      throw new Error('Ungültiger Branch-Name');
    }
    await runGit(cwd, create ? ['checkout', '-b', branch] : ['checkout', branch]);
    return { branch };
  }

  async createPr(rawCwd: string, opts: { title: string; body?: string; base?: string; draft?: boolean }): Promise<{ url: string }> {
    const cwd = this.guard.assertCwd(rawCwd);
    const args = ['pr', 'create', '--title', opts.title, '--body', opts.body ?? 'Created via Cortex'];
    if (opts.base) args.push('--base', opts.base);
    if (opts.draft) args.push('--draft');
    const { stdout } = await execFileAsync('gh', args, { cwd, timeout: 45_000 });
    return { url: stdout.trim().split('\n').pop() ?? stdout.trim() };
  }
}
