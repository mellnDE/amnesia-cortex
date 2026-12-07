import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SessionInfo, TimelineEvent } from '@cortex/protocol';

const execFileAsync = promisify(execFile);

function walkFiles(dir: string, ext: string, maxDepth = 4, depth = 0): string[] {
  if (depth > maxDepth || !fs.existsSync(dir)) return [];
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...walkFiles(abs, ext, maxDepth, depth + 1));
    } else if (e.isFile() && e.name.endsWith(ext)) {
      out.push(abs);
    }
  }
  return out;
}

function stableDiscoveryId(prefix: string, rawKey: string): string {
  return `disc_${prefix}_${crypto.createHash('sha256').update(rawKey).digest('hex').slice(0, 14)}`;
}

function readTailLines(file: string, maxLines = 40): string[] {
  try {
    const st = fs.statSync(file);
    const readSize = Math.min(st.size, 64 * 1024);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, st.size - readSize);
      const lines = buf.toString('utf8').split('\n').filter((l) => l.trim().length > 0);
      return lines.slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

export interface DiscoveryCallbacks {
  onSnapshot: (sessions: SessionInfo[]) => void;
  onEvent: (event: TimelineEvent) => void;
}

/**
 * Discovers existing & live-running local sessions across Claude Code (~/.claude/projects),
 * Codex (~/.codex/sessions), Antigravity (~/.gemini/antigravity-cli), and tmux panes.
 * Tails updated transcript lines so already-running local sessions stream into Cortex in real time.
 */
export class SessionDiscovery {
  private timer: NodeJS.Timeout | null = null;
  private fileOffsets = new Map<string, number>();
  private lastSnapshotHash = '';

  constructor(
    private readonly nodeId: string,
    private readonly callbacks: DiscoveryCallbacks,
    private readonly intervalMs: number = 3_000,
  ) {}

  start() {
    if (this.timer) return;
    void this.scan();
    this.timer = setInterval(() => void this.scan(), this.intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async scan(): Promise<SessionInfo[]> {
    const found: SessionInfo[] = [
      ...this.scanClaude(),
      ...this.scanCodex(),
      ...this.scanAntigravity(),
      ...(await this.scanTmux()),
    ];

    found.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : 1));
    const bounded = found.slice(0, 60);
    const hash = JSON.stringify(bounded.map((s) => `${s.id}:${s.status}:${s.updatedAt}:${s.previewText ?? ''}`));
    if (hash !== this.lastSnapshotHash) {
      this.lastSnapshotHash = hash;
      this.callbacks.onSnapshot(bounded);
    }
    return bounded;
  }

  private claudeHome(): string {
    return process.env.CORTEX_CLAUDE_HOME || os.homedir();
  }

  private codexHome(): string {
    return process.env.CORTEX_CODEX_HOME || os.homedir();
  }

  private agyHome(): string {
    return process.env.CORTEX_AGY_HOME || os.homedir();
  }

  private tailNewLines(file: string, sessionId: string, parser: (line: string) => TimelineEvent | null) {
    try {
      const st = fs.statSync(file);
      const prev = this.fileOffsets.get(file);
      if (prev === undefined) {
        // Initialize offset at current end so historical bulk isn't flooded as live deltas
        this.fileOffsets.set(file, st.size);
        return;
      }
      if (st.size <= prev) {
        if (st.size < prev) this.fileOffsets.set(file, st.size);
        return;
      }
      const deltaSize = Math.min(st.size - prev, 128 * 1024);
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(deltaSize);
        fs.readSync(fd, buf, 0, deltaSize, prev);
        this.fileOffsets.set(file, prev + deltaSize);
        for (const raw of buf.toString('utf8').split('\n')) {
          if (!raw.trim()) continue;
          const ev = parser(raw);
          if (ev) this.callbacks.onEvent({ ...ev, sessionId });
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // ignore vanished file
    }
  }

  private scanClaude(): SessionInfo[] {
    const projectsDir = path.join(this.claudeHome(), '.claude', 'projects');
    const files = walkFiles(projectsDir, '.jsonl', 3);
    const out: SessionInfo[] = [];

    for (const file of files) {
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const baseId = path.basename(file, '.jsonl');
      const sessionId = stableDiscoveryId('claude', file);
      const tail = readTailLines(file, 30);
      let cwd = path.dirname(file);
      let title = `Claude · ${baseId.slice(0, 8)}`;
      let preview = '';
      let model: string | undefined;

      for (const line of tail) {
        try {
          const j = JSON.parse(line) as Record<string, unknown>;
          if (typeof j.cwd === 'string' && j.cwd) cwd = j.cwd;
          const msg = (j.message ?? {}) as Record<string, unknown>;
          if (typeof msg.model === 'string') model = msg.model;
          const content = msg.content;
          if (typeof content === 'string' && content.trim()) {
            preview = content.trim().slice(0, 140);
            if (j.type === 'user') title = `Claude · ${content.trim().slice(0, 48)}`;
          } else if (Array.isArray(content)) {
            const textItem = content.find((c: unknown) => (c as { type?: string })?.type === 'text') as { text?: string } | undefined;
            if (textItem?.text?.trim()) {
              preview = textItem.text.trim().slice(0, 140);
              if (j.type === 'user') title = `Claude · ${textItem.text.trim().slice(0, 48)}`;
            }
          }
        } catch {
          // ignore malformed line
        }
      }

      const recentlyModified = Date.now() - st.mtimeMs < 20_000;
      const updatedAt = st.mtime.toISOString();
      out.push({
        id: sessionId,
        nodeId: this.nodeId,
        harness: 'claude',
        origin: 'discovered',
        status: recentlyModified ? 'running' : 'detached',
        title,
        cwd,
        config: model ? { model } : undefined,
        externalSessionId: baseId,
        transcriptPath: file,
        previewText: preview || undefined,
        createdAt: st.birthtime.toISOString(),
        updatedAt,
      });

      this.tailNewLines(file, sessionId, (line) => {
        try {
          const j = JSON.parse(line) as Record<string, unknown>;
          const ts = typeof j.timestamp === 'string' ? j.timestamp : new Date().toISOString();
          const msg = (j.message ?? {}) as Record<string, unknown>;
          const text =
            typeof msg.content === 'string'
              ? msg.content
              : Array.isArray(msg.content)
                ? msg.content.map((c: unknown) => String((c as { text?: string })?.text ?? '')).join('')
                : '';
          if (!text.trim()) return null;
          if (j.type === 'user') {
            return { sessionId, ts, type: 'user_message', id: `usr_${crypto.randomBytes(4).toString('hex')}`, text };
          }
          if (j.type === 'assistant') {
            return { sessionId, ts, type: 'assistant_message', id: `ast_${crypto.randomBytes(4).toString('hex')}`, text, final: true };
          }
        } catch {
          return null;
        }
        return null;
      });
    }
    return out;
  }

  private scanCodex(): SessionInfo[] {
    const sessDir = path.join(this.codexHome(), '.codex', 'sessions');
    const files = walkFiles(sessDir, '.jsonl', 4);
    const out: SessionInfo[] = [];

    for (const file of files) {
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const sessionId = stableDiscoveryId('codex', file);
      const tail = readTailLines(file, 30);
      let threadId = path.basename(file, '.jsonl');
      let cwd = this.codexHome();
      let title = `Codex · ${threadId.slice(0, 10)}`;
      let preview = '';

      for (const line of tail) {
        try {
          const j = JSON.parse(line) as Record<string, unknown>;
          const p = (j.payload ?? j) as Record<string, unknown>;
          if (typeof p.id === 'string' && j.type === 'session_meta') threadId = p.id;
          if (typeof p.cwd === 'string') cwd = p.cwd;
          if (typeof p.message === 'string' && p.message.trim()) {
            preview = p.message.trim().slice(0, 140);
            if (p.role === 'user') title = `Codex · ${p.message.trim().slice(0, 48)}`;
          } else if (typeof p.text === 'string' && p.text.trim()) {
            preview = p.text.trim().slice(0, 140);
          }
        } catch {
          // ignore
        }
      }

      const recentlyModified = Date.now() - st.mtimeMs < 20_000;
      out.push({
        id: sessionId,
        nodeId: this.nodeId,
        harness: 'codex',
        origin: 'discovered',
        status: recentlyModified ? 'running' : 'detached',
        title,
        cwd,
        externalSessionId: threadId,
        transcriptPath: file,
        previewText: preview || undefined,
        createdAt: st.birthtime.toISOString(),
        updatedAt: st.mtime.toISOString(),
      });

      this.tailNewLines(file, sessionId, (line) => {
        try {
          const j = JSON.parse(line) as Record<string, unknown>;
          const p = (j.payload ?? j) as Record<string, unknown>;
          const text = typeof p.message === 'string' ? p.message : typeof p.text === 'string' ? p.text : '';
          if (!text.trim()) return null;
          const ts = typeof j.timestamp === 'string' ? j.timestamp : new Date().toISOString();
          if (p.role === 'user') {
            return { sessionId, ts, type: 'user_message', id: `usr_${crypto.randomBytes(4).toString('hex')}`, text };
          }
          return { sessionId, ts, type: 'assistant_message', id: `ast_${crypto.randomBytes(4).toString('hex')}`, text, final: true };
        } catch {
          return null;
        }
      });
    }
    return out;
  }

  private scanAntigravity(): SessionInfo[] {
    const base = path.join(this.agyHome(), '.gemini', 'antigravity-cli');
    const convDir = path.join(base, 'conversations');
    const brainDir = path.join(base, 'brain');
    const out: SessionInfo[] = [];

    const candidates = new Set<string>();
    for (const d of [convDir, brainDir]) {
      if (!fs.existsSync(d)) continue;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const id = e.name.replace(/\.(json|jsonl|pb)$/i, '');
        if (id) candidates.add(id);
      }
    }

    for (const extId of candidates) {
      const convPath = path.join(convDir, `${extId}.jsonl`);
      const brainPath = path.join(brainDir, extId);
      const statTarget = fs.existsSync(convPath) ? convPath : fs.existsSync(brainPath) ? brainPath : path.join(convDir, `${extId}.json`);
      if (!fs.existsSync(statTarget)) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(statTarget);
      } catch {
        continue;
      }
      const sessionId = stableDiscoveryId('agy', extId);
      let cwd = this.agyHome();
      let title = `Antigravity · ${extId.slice(0, 10)}`;
      let preview = '';

      if (fs.existsSync(convPath)) {
        for (const line of readTailLines(convPath, 20)) {
          try {
            const j = JSON.parse(line) as Record<string, unknown>;
            if (typeof j.cwd === 'string') cwd = j.cwd;
            if (typeof j.text === 'string' && j.text.trim()) {
              preview = j.text.trim().slice(0, 140);
              if (j.role === 'user') title = `Antigravity · ${j.text.trim().slice(0, 48)}`;
            }
          } catch {
            // ignore
          }
        }
      }

      const recentlyModified = Date.now() - st.mtimeMs < 20_000;
      out.push({
        id: sessionId,
        nodeId: this.nodeId,
        harness: 'antigravity',
        origin: 'discovered',
        status: recentlyModified ? 'running' : 'detached',
        title,
        cwd,
        externalSessionId: extId,
        transcriptPath: statTarget,
        previewText: preview || undefined,
        createdAt: st.birthtime.toISOString(),
        updatedAt: st.mtime.toISOString(),
      });
    }
    return out;
  }

  private async scanTmux(): Promise<SessionInfo[]> {
    try {
      const { stdout } = await execFileAsync(
        'tmux',
        ['list-panes', '-a', '-F', '#{session_name}|#{window_index}.#{pane_index}|#{pane_current_path}|#{pane_current_command}|#{pane_id}'],
        { timeout: 3000 },
      );
      const out: SessionInfo[] = [];
      for (const raw of stdout.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const [sessName, panePos, cwd, cmd, paneId] = line.split('|');
        if (!paneId) continue;
        const lower = (cmd ?? '').toLowerCase();
        const harness = lower.includes('claude')
          ? 'claude'
          : lower.includes('codex')
            ? 'codex'
            : lower.includes('agy') || lower.includes('antigravity')
              ? 'antigravity'
              : 'shell';
        const nowIso = new Date().toISOString();
        out.push({
          id: stableDiscoveryId('tmux', paneId),
          nodeId: this.nodeId,
          harness,
          origin: 'tmux',
          status: 'running',
          title: `tmux ${sessName}:${panePos} (${cmd})`,
          cwd: cwd || os.homedir(),
          externalSessionId: paneId,
          hasTerminal: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
      return out;
    } catch {
      return [];
    }
  }
}
