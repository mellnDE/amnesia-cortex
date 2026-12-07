import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHubServer, type HubServer } from '@cortex/hub';
import { CloudWorkerDaemon } from '../src/index.js';

const mockClaude = path.resolve(__dirname, '../../node/test/fixtures/mock-claude.mjs');

describe('@cortex/cloud-worker', () => {
  const hubs: HubServer[] = [];
  const workers: CloudWorkerDaemon[] = [];
  const tmpDirs: string[] = [];

  const mkTmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-cw-test-'));
    tmpDirs.push(d);
    return d;
  };

  beforeAll(() => {
    fs.chmodSync(mockClaude, 0o755);
  });

  afterEach(async () => {
    delete process.env.CORTEX_CLAUDE_BIN;
    for (const w of workers.splice(0)) await w.stop();
    for (const h of hubs.splice(0)) await h.close();
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('clones a Git repo onto a feature branch, runs an agent, commits, and pushes back', async () => {
    process.env.CORTEX_CLAUDE_BIN = mockClaude;

    // Set up a real bare origin repo + initial commit
    const bareDir = mkTmp();
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir });

    const seedDir = mkTmp();
    execFileSync('git', ['clone', bareDir, seedDir]);
    execFileSync('git', ['config', 'user.email', 'seed@example.com'], { cwd: seedDir });
    execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedDir });
    fs.writeFileSync(path.join(seedDir, 'README.md'), '# Demo Repo\n');
    execFileSync('git', ['add', '-A'], { cwd: seedDir });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: seedDir });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir });

    // Start Hub + CloudWorker
    const hub = createHubServer({ dataDir: ':memory:', port: 0, host: '127.0.0.1' });
    hubs.push(hub);
    const { httpUrl, wsUrl } = await hub.start();
    const uiToken = hub.bootstrapToken!;

    const pair = await (
      await fetch(`${httpUrl}/api/v1/pair/create`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${uiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeName: 'Cloud Runner' }),
      })
    ).json();

    const cloudDataDir = mkTmp();
    const claimed = await (
      await fetch(`${httpUrl}/api/v1/pair/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: pair.code,
          name: 'Cloud Runner',
          kind: 'cloud',
          os: 'linux',
          hostname: 'cloud-1',
          allowedRoots: [path.join(cloudDataDir, 'worktrees')],
        }),
      })
    ).json();

    const worker = new CloudWorkerDaemon({
      dataDir: cloudDataDir,
      nodeId: claimed.nodeId,
      nodeToken: claimed.nodeToken,
      wsUrl,
      name: 'Cloud Runner',
    });
    workers.push(worker);
    await worker.start();

    // Register cloud repo in Hub
    const repoResp = await (
      await fetch(`${httpUrl}/api/v1/cloud/repos`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${uiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'demo-repo', url: bareDir, defaultBranch: 'main' }),
      })
    ).json();
    expect(repoResp.repo.id).toMatch(/^repo_/);

    // Spawn cloud workspace + Claude session
    const spawnRes = await (
      await fetch(`${httpUrl}/api/v1/cloud/workspaces`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${uiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoId: repoResp.repo.id,
          branch: 'cortex/demo-feature',
          harness: 'claude',
          prompt: 'Please update README',
        }),
      })
    ).json();

    expect(spawnRes.workspace.branch).toBe('cortex/demo-feature');
    expect(spawnRes.session.origin).toBe('cloud-git');
    expect(spawnRes.session.gitBranch).toBe('cortex/demo-feature');

    // Simulate file edit in cloud workspace, commit and push back to bare repo via Hub Git API
    const workPath = spawnRes.workspace.path as string;
    fs.writeFileSync(path.join(workPath, 'README.md'), '# Demo Repo\n\nUpdated by Cortex\n');

    const commitRes = await (
      await fetch(`${httpUrl}/api/v1/nodes/${claimed.nodeId}/git/commit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${uiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: workPath, message: 'feat: update readme via cortex', stageAll: true }),
      })
    ).json();
    expect(commitRes.commit).toMatch(/^[0-9a-f]+$/);

    const pushRes = await fetch(`${httpUrl}/api/v1/nodes/${claimed.nodeId}/git/push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: workPath, remote: 'origin', branch: 'cortex/demo-feature', setUpstream: true }),
    });
    expect(pushRes.status).toBe(200);

    // Verify branch exists on bare origin repo
    const refs = execFileSync('git', ['branch', '--list'], { cwd: bareDir, encoding: 'utf8' });
    expect(refs).toContain('cortex/demo-feature');
  });
});
