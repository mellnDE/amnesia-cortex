import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { SessionCallbacks } from './base.js';

const PTY_BRIDGE_PY = `
import base64, errno, fcntl, json, os, pty, select, signal, struct, sys, termios

stdin_fd = 0
cfg_bytes = bytearray()
while True:
    ch = os.read(stdin_fd, 1)
    if not ch or ch == b"\\n":
        break
    cfg_bytes.extend(ch)
cfg = json.loads(cfg_bytes.decode("utf-8"))
cwd = cfg["cwd"]
cols = int(cfg.get("cols", 120))
rows = int(cfg.get("rows", 32))
cmd = cfg.get("cmd") or [os.environ.get("SHELL", "/bin/sh")]
env = os.environ.copy()
env.setdefault("TERM", "xterm-256color")
env.setdefault("COLORTERM", "truecolor")

pid, master = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.execvpe(cmd[0], cmd, env)

def set_size(fd, c, r):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except Exception:
        pass

set_size(master, cols, rows)
fl = fcntl.fcntl(master, fcntl.F_GETFL)
fcntl.fcntl(master, fcntl.F_SETFL, fl | os.O_NONBLOCK)
fl_in = fcntl.fcntl(stdin_fd, fcntl.F_GETFL)
fcntl.fcntl(stdin_fd, fcntl.F_SETFL, fl_in | os.O_NONBLOCK)

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

in_buf = b""
alive = True
while alive:
    rlist = [master]
    if stdin_fd is not None:
        rlist.append(stdin_fd)
    try:
        ready, _, _ = select.select(rlist, [], [], 0.25)
    except InterruptedError:
        continue

    if master in ready:
        try:
            data = os.read(master, 16384)
            if not data:
                alive = False
            else:
                emit({"type": "data", "data": base64.b64encode(data).decode("ascii")})
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                alive = False

    if stdin_fd in ready:
        try:
            chunk = os.read(stdin_fd, 65536)
            if not chunk:
                stdin_fd = None
                try:
                    os.killpg(os.getpgid(pid), signal.SIGHUP)
                except Exception:
                    pass
                alive = False
            else:
                in_buf += chunk
                while b"\\n" in in_buf:
                    line, in_buf = in_buf.split(b"\\n", 1)
                    if not line.strip():
                        continue
                    msg = json.loads(line.decode("utf-8"))
                    t = msg.get("type")
                    if t == "input":
                        raw = base64.b64decode(msg["data"])
                        os.write(master, raw)
                    elif t == "resize":
                        set_size(master, int(msg["cols"]), int(msg["rows"]))
                    elif t == "signal":
                        sig = msg.get("signal")
                        if sig == "EOF":
                            os.write(master, b"\\x04")
                        elif sig == "SIGINT":
                            os.write(master, b"\\x03")
                        elif sig == "SIGTSTP":
                            os.write(master, b"\\x1a")
                        elif sig == "SIGTERM":
                            os.kill(pid, signal.SIGTERM)
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                stdin_fd = None

    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            # Drain remaining master output
            while True:
                try:
                    rest = os.read(master, 16384)
                    if not rest:
                        break
                    emit({"type": "data", "data": base64.b64encode(rest).decode("ascii")})
                except OSError:
                    break
            code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
            emit({"type": "exit", "code": code})
            alive = False
            break
    except ChildProcessError:
        alive = False
        break

try:
    os.close(master)
except Exception:
    pass
`;

export function findExecutable(name: string): string | null {
  const pathEnv = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  for (const dir of pathEnv.split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    const candidate = `${dir}/${name}`;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

export interface PtyHandle {
  sessionId: string;
  cwd: string;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  signal(sig: 'SIGINT' | 'SIGTERM' | 'EOF' | 'SIGTSTP'): void;
  close(): void;
  getScrollback(): string;
}

export class PtyManager {
  private readonly handles = new Map<string, PtyHandle>();
  private readonly pythonBin: string | null;

  constructor() {
    this.pythonBin = findExecutable('python3') ?? findExecutable('python');
  }

  get available(): boolean {
    return !!this.pythonBin;
  }

  get(sessionId: string): PtyHandle | undefined {
    return this.handles.get(sessionId);
  }

  open(
    opts: {
      sessionId: string;
      cwd: string;
      cols?: number;
      rows?: number;
      command?: string;
      args?: string[];
      extraEnv?: Record<string, string>;
    },
    callbacks: SessionCallbacks,
  ): PtyHandle {
    const prev = this.handles.get(opts.sessionId);
    if (prev) prev.close();

    const cols = opts.cols ?? 120;
    const rows = opts.rows ?? 32;
    const defaultShell = process.env.SHELL || '/bin/bash';
    const cmd = opts.command ? [opts.command, ...(opts.args ?? [])] : [fs.existsSync(defaultShell) ? defaultShell : '/bin/sh', '-i'];

    let scrollback = '';
    const appendScrollback = (chunk: string) => {
      scrollback += chunk;
      if (scrollback.length > 128 * 1024) {
        scrollback = scrollback.slice(-96 * 1024);
      }
    };

    let proc: ChildProcessWithoutNullStreams;
    let useBridge = false;

    if (this.pythonBin) {
      useBridge = true;
      proc = spawn(this.pythonBin, ['-u', '-c', PTY_BRIDGE_PY], {
        cwd: opts.cwd,
        env: { ...process.env, HOME: os.homedir(), ...opts.extraEnv },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      proc.stdin.write(
        `${JSON.stringify({
          cwd: opts.cwd,
          cols,
          rows,
          cmd,
        })}\n`,
      );
      let lineBuf = '';
      proc.stdout.on('data', (d: Buffer) => {
        lineBuf += d.toString('utf8');
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';
        for (const l of lines) {
          if (!l.trim()) continue;
          try {
            const msg = JSON.parse(l) as { type: string; data?: string; code?: number };
            if (msg.type === 'data' && msg.data) {
              const text = Buffer.from(msg.data, 'base64').toString('utf8');
              appendScrollback(text);
              callbacks.onEvent({
                sessionId: opts.sessionId,
                ts: new Date().toISOString(),
                type: 'terminal_data',
                stream: 'stdout',
                data: text,
              });
            } else if (msg.type === 'exit') {
              callbacks.onEvent({
                sessionId: opts.sessionId,
                ts: new Date().toISOString(),
                type: 'terminal_exit',
                code: typeof msg.code === 'number' ? msg.code : 0,
              });
            }
          } catch {
            // ignore non-json
          }
        }
      });
      proc.stderr.on('data', (d: Buffer) => {
        const text = d.toString('utf8');
        appendScrollback(text);
        callbacks.onEvent({
          sessionId: opts.sessionId,
          ts: new Date().toISOString(),
          type: 'terminal_data',
          stream: 'stderr',
          data: text,
        });
      });
    } else {
      proc = spawn(cmd[0], cmd.slice(1), {
        cwd: opts.cwd,
        env: { ...process.env, TERM: 'xterm-256color', ...opts.extraEnv },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      proc.stdout.on('data', (d: Buffer) => {
        const text = d.toString('utf8');
        appendScrollback(text);
        callbacks.onEvent({
          sessionId: opts.sessionId,
          ts: new Date().toISOString(),
          type: 'terminal_data',
          stream: 'stdout',
          data: text,
        });
      });
      proc.stderr.on('data', (d: Buffer) => {
        const text = d.toString('utf8');
        appendScrollback(text);
        callbacks.onEvent({
          sessionId: opts.sessionId,
          ts: new Date().toISOString(),
          type: 'terminal_data',
          stream: 'stderr',
          data: text,
        });
      });
      proc.on('close', (code) => {
        callbacks.onEvent({
          sessionId: opts.sessionId,
          ts: new Date().toISOString(),
          type: 'terminal_exit',
          code,
        });
      });
    }

    proc.stdin.on('error', () => undefined);
    proc.on('close', () => {
      if (this.handles.get(opts.sessionId) === handle) {
        this.handles.delete(opts.sessionId);
      }
    });

    const handle: PtyHandle = {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      write(data: string) {
        if (!proc.stdin.writable) return;
        if (useBridge) {
          proc.stdin.write(`${JSON.stringify({ type: 'input', data: Buffer.from(data, 'utf8').toString('base64') })}\n`);
        } else {
          proc.stdin.write(data);
        }
      },
      resize(c: number, r: number) {
        if (!proc.stdin.writable || !useBridge) return;
        proc.stdin.write(`${JSON.stringify({ type: 'resize', cols: c, rows: r })}\n`);
      },
      signal(sig) {
        if (useBridge && proc.stdin.writable) {
          proc.stdin.write(`${JSON.stringify({ type: 'signal', signal: sig })}\n`);
        } else if (sig === 'SIGINT') {
          proc.kill('SIGINT');
        } else if (sig === 'SIGTERM') {
          proc.kill('SIGTERM');
        } else if (sig === 'EOF') {
          proc.stdin.end();
        }
      },
      close() {
        try {
          if (proc.exitCode === null) proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      },
      getScrollback() {
        return scrollback;
      },
    };

    this.handles.set(opts.sessionId, handle);
    return handle;
  }

  closeAll() {
    for (const h of this.handles.values()) h.close();
    this.handles.clear();
  }
}
