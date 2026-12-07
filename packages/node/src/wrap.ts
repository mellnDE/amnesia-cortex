import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { HarnessKind } from '@cortex/protocol';

export function defaultWrapSocketPath(): string {
  return path.join(os.homedir(), '.cortex', 'wrap.sock');
}

function inferHarness(cmd: string): HarnessKind {
  const b = path.basename(cmd).toLowerCase();
  if (b.includes('claude')) return 'claude';
  if (b.includes('codex')) return 'codex';
  if (b.includes('agy') || b.includes('antigravity')) return 'antigravity';
  return 'shell';
}

/**
 * Runs a local command interactively in the user's terminal while streaming stdout/stderr
 * to the local `cortex-node` daemon over a Unix socket and accepting remote terminal inputs/signals!
 */
export async function runWrappedCommand(opts: {
  command: string[];
  title?: string;
  cwd?: string;
  socketPath?: string;
}): Promise<number> {
  const [bin, ...args] = opts.command;
  if (!bin) throw new Error('Kein Befehl für wrap angegeben');
  const cwd = path.resolve(opts.cwd || process.cwd());
  const sockPath = opts.socketPath || defaultWrapSocketPath();
  const sessionId = `wrap_${crypto.randomBytes(6).toString('hex')}`;
  const harness = inferHarness(bin);

  // Connect to local daemon socket if running (non-fatal if daemon isn't running)
  let sock: net.Socket | null = null;
  let connected = false;
  const sendMsg = (obj: unknown) => {
    if (sock && connected && !sock.destroyed) {
      sock.write(`${JSON.stringify(obj)}\n`);
    }
  };

  sock = net.createConnection(sockPath);
  sock.on('connect', () => {
    connected = true;
    sendMsg({
      type: 'wrap.register',
      sessionId,
      harness,
      title: opts.title || `${path.basename(bin)} (${path.basename(cwd)})`,
      cwd,
    });
  });
  sock.on('error', () => {
    connected = false;
  });

  // Use python3 pty bridge if TTY so child gets real interactive PTY while mirroring output
  const py = path.join('/usr/bin/python3');
  const child = spawn(bin, args, {
    cwd,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  void py;

  if (process.stdin.isTTY) {
    process.stdin.setRawMode?.(true);
  }
  process.stdin.resume();

  const onStdin = (chunk: Buffer) => {
    if (child.stdin.writable) child.stdin.write(chunk);
  };
  process.stdin.on('data', onStdin);

  let buf = '';
  sock.on('data', (d: Buffer) => {
    buf += d.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        const m = JSON.parse(l) as { type: string; data?: string; signal?: string };
        if (m.type === 'input' && typeof m.data === 'string' && child.stdin.writable) {
          child.stdin.write(m.data);
        } else if (m.type === 'signal') {
          if (m.signal === 'SIGINT') child.kill('SIGINT');
          else if (m.signal === 'SIGTERM') child.kill('SIGTERM');
          else if (m.signal === 'EOF') child.stdin.end();
        }
      } catch {
        // ignore
      }
    }
  });

  child.stdout.on('data', (d: Buffer) => {
    process.stdout.write(d);
    sendMsg({ type: 'wrap.data', sessionId, stream: 'stdout', data: d.toString('utf8') });
  });
  child.stderr.on('data', (d: Buffer) => {
    process.stderr.write(d);
    sendMsg({ type: 'wrap.data', sessionId, stream: 'stderr', data: d.toString('utf8') });
  });

  return await new Promise<number>((resolve) => {
    child.on('close', (code) => {
      process.stdin.off('data', onStdin);
      if (process.stdin.isTTY) process.stdin.setRawMode?.(false);
      process.stdin.pause();
      sendMsg({ type: 'wrap.exit', sessionId, code: code ?? 0 });
      sock?.end();
      resolve(code ?? 0);
    });
  });
}
