#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { defaultConfigDir, httpToWsUrl, loadNodeConfig, saveNodeConfig } from '@cortex/node';
import { CloudWorkerDaemon } from './worker.js';

function singleFlag(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function defaultCloudConfigPath(): string {
  return path.join(defaultConfigDir(), 'cloud-worker.json');
}

async function cmdPair(args: string[]) {
  const hubUrl = singleFlag(args, '--hub')?.replace(/\/+$/, '');
  const code = singleFlag(args, '--code');
  const name = singleFlag(args, '--name') || `Cloud Runner (${os.hostname()})`;
  const dataDir = path.resolve(singleFlag(args, '--data') || './cloud-workspaces');
  if (!hubUrl || !code) {
    throw new Error('Aufruf: cortex-cloud-worker pair --hub https://cortex.example.com --code CTX-... [--data ./cloud-workspaces]');
  }
  const res = await fetch(`${hubUrl}/api/v1/pair/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      name,
      kind: 'cloud',
      os: `${os.platform()}/${os.arch()}`,
      hostname: os.hostname(),
      allowedRoots: [path.join(dataDir, 'worktrees')],
    }),
  });
  const data = (await res.json()) as { nodeId?: string; nodeToken?: string; name?: string; error?: string };
  if (!res.ok || !data.nodeId || !data.nodeToken) {
    throw new Error(data.error || `Pairing fehlgeschlagen (HTTP ${res.status})`);
  }
  saveNodeConfig(
    {
      nodeId: data.nodeId,
      nodeToken: data.nodeToken,
      hubUrl,
      name: data.name || name,
      kind: 'cloud',
      allowedRoots: [path.join(dataDir, 'worktrees')],
    },
    defaultCloudConfigPath(),
  );
  process.stdout.write(`Cloud-Worker „${data.name || name}“ (${data.nodeId}) gekoppelt.\n`);
}

async function cmdStart(args: string[]) {
  const dataDir = path.resolve(singleFlag(args, '--data') || process.env.CLOUD_DATA_DIR || './cloud-workspaces');
  const cfgPath = singleFlag(args, '--config') || defaultCloudConfigPath();
  const cfg = loadNodeConfig(cfgPath);

  const hubUrl = singleFlag(args, '--hub') || process.env.CORTEX_HUB_URL || cfg?.hubUrl;
  const nodeId = singleFlag(args, '--node-id') || process.env.CORTEX_NODE_ID || cfg?.nodeId;
  const nodeToken = singleFlag(args, '--token') || process.env.CORTEX_NODE_TOKEN || cfg?.nodeToken;
  const name = singleFlag(args, '--name') || process.env.CORTEX_NODE_NAME || cfg?.name || 'Cloud Git Runner';

  if (!hubUrl || !nodeId || !nodeToken) {
    throw new Error('Keine Cloud-Worker Konfiguration gefunden. Entweder „pair“ ausführen oder CORTEX_HUB_URL/CORTEX_NODE_ID/CORTEX_NODE_TOKEN setzen.');
  }

  const worker = new CloudWorkerDaemon({
    dataDir,
    nodeId,
    nodeToken,
    wsUrl: httpToWsUrl(hubUrl),
    name,
  });
  await worker.start();
  process.stdout.write(`cortex-cloud-worker „${name}“ verbunden mit ${hubUrl}\n`);
  const stop = async () => {
    await worker.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (sub === 'pair') await cmdPair(rest);
  else if (sub === 'start') await cmdStart(rest);
  else {
    process.stdout.write('Aufruf:\n  cortex-cloud-worker pair --hub <url> --code <CODE>\n  cortex-cloud-worker start [--data <dir>]\n');
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
