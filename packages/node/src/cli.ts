#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHubServer } from '@cortex/hub';
import { defaultConfigDir, defaultNodeConfigPath, httpToWsUrl, loadNodeConfig, saveNodeConfig } from './config.js';
import { CortexNodeDaemon } from './daemon.js';
import { runWrappedCommand } from './wrap.js';

function printHelp() {
  process.stdout.write(`Cortex On-Prem Node CLI

Befehle:
  cortex-node pair --hub <url> --code <CODE> [--name <name>] [--allow <dir>]...
  cortex-node start [--config <file>] [--direct --port <port> --allow <dir>...]
  cortex-node wrap [--name <title>] -- <command> [args...]
  cortex-node status
  cortex-node service install [--allow <dir>...]
  cortex-node service uninstall
`);
}

function collectFlag(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1]) {
      out.push(args[i + 1]);
      i++;
    }
  }
  return out;
}

function singleFlag(args: string[], flag: string): string | undefined {
  return collectFlag(args, flag)[0];
}

async function cmdPair(args: string[]) {
  const hubUrl = singleFlag(args, '--hub')?.replace(/\/+$/, '');
  const code = singleFlag(args, '--code');
  const name = singleFlag(args, '--name') || os.hostname();
  const allows = collectFlag(args, '--allow');
  const allowedRoots = allows.length > 0 ? allows.map((p) => path.resolve(p)) : [process.cwd()];
  if (!hubUrl || !code) {
    throw new Error('Aufruf: cortex-node pair --hub https://cortex.example.com --code CTX-... [--allow ~/projects]');
  }

  const res = await fetch(`${hubUrl}/api/v1/pair/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      name,
      kind: 'onprem',
      os: `${os.platform()}/${os.arch()}`,
      hostname: os.hostname(),
      allowedRoots,
    }),
  });
  const data = (await res.json()) as { nodeId?: string; nodeToken?: string; name?: string; error?: string };
  if (!res.ok || !data.nodeId || !data.nodeToken) {
    throw new Error(data.error || `Pairing fehlgeschlagen (HTTP ${res.status})`);
  }

  saveNodeConfig({
    nodeId: data.nodeId,
    nodeToken: data.nodeToken,
    hubUrl,
    name: data.name || name,
    kind: 'onprem',
    allowedRoots,
  });
  process.stdout.write(`Rechner „${data.name || name}“ (${data.nodeId}) erfolgreich gekoppelt.\n`);
  process.stdout.write(`Freigegebene Ordner: ${allowedRoots.join(', ')}\n`);
  process.stdout.write(`Starte jetzt mit: cortex-node start\n`);
}

async function cmdStart(args: string[]) {
  const direct = args.includes('--direct');
  if (direct) {
    const port = Number(singleFlag(args, '--port') ?? 8787);
    const host = singleFlag(args, '--host') ?? '127.0.0.1';
    const allows = collectFlag(args, '--allow');
    const allowedRoots = allows.length > 0 ? allows.map((p) => path.resolve(p)) : [process.cwd()];
    const name = singleFlag(args, '--name') || os.hostname();
    const dataDir = path.join(defaultConfigDir(), 'direct-hub');
    const hub = createHubServer({ dataDir, host, port });
    const info = await hub.start();
    const prov = hub.db.provisionDirectNode('u_root', {
      name,
      kind: 'onprem',
      os: `${os.platform()}/${os.arch()}`,
      hostname: os.hostname(),
      allowedRoots,
    });
    const daemon = new CortexNodeDaemon({
      nodeId: prov.nodeId,
      nodeToken: prov.nodeToken,
      wsUrl: info.wsUrl,
      name,
      kind: 'onprem',
      allowedRoots,
    });
    await daemon.start();
    process.stdout.write(`Cortex Direct-Modus aktiv: ${info.httpUrl}\n`);
    process.stdout.write(`Freigegebene Ordner: ${allowedRoots.join(', ')}\n`);
    if (hub.bootstrapToken) {
      process.stdout.write(`AMNESIA MODULE TOKEN: ${hub.bootstrapToken}\n`);
    }
    const shutdown = async () => {
      await daemon.stop();
      await hub.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  const cfgPath = singleFlag(args, '--config') || defaultNodeConfigPath();
  const cfg = loadNodeConfig(cfgPath);
  if (!cfg) {
    throw new Error(`Keine Node-Konfiguration gefunden (${cfgPath}). Zuerst „cortex-node pair“ ausführen oder „--direct“ nutzen.`);
  }
  const extraAllows = collectFlag(args, '--allow');
  const allowedRoots = extraAllows.length > 0 ? extraAllows.map((p) => path.resolve(p)) : cfg.allowedRoots;
  const daemon = new CortexNodeDaemon({
    nodeId: cfg.nodeId,
    nodeToken: cfg.nodeToken,
    wsUrl: httpToWsUrl(cfg.hubUrl),
    name: cfg.name,
    kind: cfg.kind,
    allowedRoots,
    tags: cfg.tags,
  });
  await daemon.start();
  const caps = await daemon.detectCapabilities();
  const foundClis = caps.clis.filter((c) => c.installed).map((c) => `${c.harness}${c.version ? ` v${c.version}` : ''}`);
  process.stdout.write(`cortex-node „${cfg.name}“ verbunden mit ${cfg.hubUrl}\n`);
  process.stdout.write(`Erkannte Harnesses: ${foundClis.join(', ') || 'nur Shell'}\n`);
  process.stdout.write(`Freigegebene Ordner: ${daemon.guard.roots.join(', ')}\n`);

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function cmdWrap(args: string[]) {
  const dashIdx = args.indexOf('--');
  const flags = dashIdx >= 0 ? args.slice(0, dashIdx) : [];
  const cmd = dashIdx >= 0 ? args.slice(dashIdx + 1) : args;
  const title = singleFlag(flags, '--name') || singleFlag(flags, '--title');
  const code = await runWrappedCommand({ command: cmd, title });
  process.exit(code);
}

async function cmdStatus() {
  const cfg = loadNodeConfig();
  if (!cfg) {
    process.stdout.write('Nicht gekoppelt (~/.cortex/node.json fehlt).\n');
  } else {
    process.stdout.write(`Gekoppelt als: ${cfg.name} (${cfg.nodeId})\nHub: ${cfg.hubUrl}\nOrdner: ${cfg.allowedRoots.join(', ')}\n`);
  }
  const probe = new CortexNodeDaemon({
    nodeId: cfg?.nodeId ?? 'probe',
    nodeToken: 'probe',
    wsUrl: 'ws://127.0.0.1:0',
    name: 'probe',
    allowedRoots: cfg?.allowedRoots ?? [process.cwd()],
    enableDiscovery: false,
  });
  const caps = await probe.detectCapabilities();
  for (const c of caps.clis) {
    process.stdout.write(
      `  - ${c.harness}: ${c.installed ? `installiert (${c.version ?? 'unbekannt'})${c.loggedIn ? ', angemeldet' : ''}` : 'nicht gefunden'}\n`,
    );
  }
}

function cmdService(sub: string | undefined) {
  if (process.platform === 'linux') {
    const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
    const unitFile = path.join(unitDir, 'cortex-node.service');
    if (sub === 'uninstall') {
      if (fs.existsSync(unitFile)) fs.unlinkSync(unitFile);
      process.stdout.write(`Entfernt: ${unitFile}\nZum Beenden: systemctl --user disable --now cortex-node\n`);
      return;
    }
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(
      unitFile,
      `[Unit]
Description=Cortex Node Daemon for Amnesia
After=network-online.target

[Service]
ExecStart=${process.execPath} ${path.resolve(process.argv[1])} start
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`,
    );
    process.stdout.write(`Systemd-User-Unit geschrieben: ${unitFile}\nAktivieren mit: systemctl --user enable --now cortex-node\n`);
    return;
  }
  if (process.platform === 'darwin') {
    const dir = path.join(os.homedir(), 'Library', 'LaunchAgents');
    const plist = path.join(dir, 'de.mellnde.cortex-node.plist');
    if (sub === 'uninstall') {
      if (fs.existsSync(plist)) fs.unlinkSync(plist);
      process.stdout.write(`Entfernt: ${plist}\n`);
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>de.mellnde.cortex-node</string>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${path.resolve(process.argv[1])}</string><string>start</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`,
    );
    process.stdout.write(`LaunchAgent geschrieben: ${plist}\nAktivieren mit: launchctl load ${plist}\n`);
    return;
  }
  process.stdout.write('Service-Installation wird aktuell unter Linux (systemd --user) und macOS (launchd) generiert.\n');
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === '--help' || sub === '-h') {
    printHelp();
    return;
  }
  if (sub === 'pair') await cmdPair(rest);
  else if (sub === 'start') await cmdStart(rest);
  else if (sub === 'wrap') await cmdWrap(rest);
  else if (sub === 'status') await cmdStatus();
  else if (sub === 'service') cmdService(rest[0]);
  else {
    printHelp();
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
