import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NodeKind } from '@cortex/protocol';

export interface NodeConfigFile {
  nodeId: string;
  nodeToken: string;
  hubUrl: string;
  name: string;
  kind: NodeKind;
  allowedRoots: string[];
  tags?: string[];
}

export function defaultConfigDir(): string {
  return process.env.CORTEX_CONFIG_DIR || path.join(os.homedir(), '.cortex');
}

export function defaultNodeConfigPath(): string {
  return path.join(defaultConfigDir(), 'node.json');
}

export function loadNodeConfig(file: string = defaultNodeConfigPath()): NodeConfigFile | null {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw) as NodeConfigFile;
}

export function saveNodeConfig(cfg: NodeConfigFile, file: string = defaultNodeConfigPath()): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
}

export function httpToWsUrl(hubUrl: string): string {
  const u = new URL(hubUrl.trim().replace(/\/+$/, ''));
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/ws/node`;
  return u.toString();
}
