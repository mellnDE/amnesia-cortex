import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EFFORT_LEVELS,
  type ApprovalDecision,
  type ApprovalOption,
  type ApprovalRequest,
  type Attachment,
  type CliStatus,
  type EffortLevel,
  type SessionConfig,
  type SessionInfo,
  type ToolCategory,
} from '@cortex/protocol';
import {
  formatPromptWithAttachments,
  type CreateAdapterSessionOpts,
  type HarnessAdapter,
  type ManagedSession,
} from './base.js';
import { findExecutable } from './pty.js';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const AGY_LEVEL = /-(low|medium|high|xhigh|max)$/i;
const AGY_LEVEL_NAME = /\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i;

function runQuick(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    p.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    p.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export function parseAgyModels(text: string): { id: string; name: string; efforts?: EffortLevel[] }[] {
  const rows: [string, string][] = [];
  for (const raw of text.replace(ANSI, '').split('\n')) {
    const m = /^\s*([a-z0-9][a-z0-9._-]{1,79})(?:\t+|\s{2,})(\S.*?)\s*$/i.exec(raw);
    if (!m || /^(slug|model|id)$/i.test(m[1])) continue;
    if (!rows.some(([id]) => id === m[1])) rows.push([m[1], m[2]]);
  }
  const variants = new Map<string, number>();
  const levels = new Map<string, EffortLevel[]>();
  for (const [id] of rows) {
    const m = AGY_LEVEL.exec(id);
    if (!m) continue;
    const base = id.replace(AGY_LEVEL, '');
    variants.set(base, (variants.get(base) ?? 0) + 1);
    const level = m[1].toLowerCase() as EffortLevel;
    if (!(levels.get(base) ?? []).includes(level)) levels.set(base, [...(levels.get(base) ?? []), level]);
  }
  const list: { id: string; name: string; efforts?: EffortLevel[] }[] = [];
  for (const [id, name] of rows) {
    const base = id.replace(AGY_LEVEL, '');
    const grouped = base !== id && (variants.get(base) ?? 0) > 1;
    const modelId = grouped ? base : id;
    if (list.some((x) => x.id === modelId)) continue;
    const efforts = grouped ? EFFORT_LEVELS.filter((e) => levels.get(base)!.includes(e)) : undefined;
    list.push({ id: modelId, name: grouped ? name.replace(AGY_LEVEL_NAME, '') : name, efforts });
  }
  return list;
}

function categorizeAgyTool(name: string): ToolCategory {
  const n = name.toLowerCase();
  if (n.includes('command') || n.includes('shell') || n.includes('bash')) return 'shell';
  if (n.includes('file') || n.includes('write') || n.includes('replace') || n.includes('read')) return 'file';
  if (n.includes('search') || n.includes('find') || n.includes('grep')) return 'search';
  if (n.includes('browser') || n.includes('url') || n.includes('web')) return 'web';
  if (n.includes('subagent')) return 'subagent';
  return 'other';
}

export class AntigravityAdapter implements HarnessAdapter {
  readonly kind = 'antigravity' as const;

  private binPath(): string | null {
    const override = process.env.CORTEX_AGY_BIN;
    if (override && fs.existsSync(override)) return override;
    return findExecutable('agy');
  }

  private env(): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1', BROWSER: 'true' };
    if (process.env.CORTEX_AGY_HOME) {
      out.HOME = process.env.CORTEX_AGY_HOME;
    }
    return out;
  }

  async detect(): Promise<CliStatus> {
    const bin = this.binPath();
    if (!bin) return { harness: 'antigravity', installed: false };
    const env = this.env();
    const ver = await runQuick(bin, ['--version'], env, 10_000);
    const version = /(\d+\.\d+\.\d+[\w.-]*)/.exec(ver.stdout + ver.stderr)?.[1] ?? null;

    let loggedIn = false;
    let models: { id: string; name: string; efforts?: EffortLevel[] }[] = [];
    const mRes = await runQuick(bin, ['models'], env, 15_000);
    if (mRes.code === 0) {
      models = parseAgyModels(mRes.stdout);
      loggedIn = models.length > 0 || !/sign in|log in/i.test(mRes.stdout + mRes.stderr);
    }

    return {
      harness: 'antigravity',
      installed: true,
      binPath: bin,
      version,
      loggedIn,
      models,
    };
  }

  async createSession(opts: CreateAdapterSessionOpts): Promise<ManagedSession> {
    const bin = this.binPath();
    if (!bin) throw new Error('Antigravity CLI (`agy`) ist auf diesem Rechner nicht installiert.');

    const proc: ChildProcessWithoutNullStreams = spawn(bin, ['acp', '--disable-telemetry'], {
      cwd: opts.cwd,
      env: this.env(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const createdAt = new Date().toISOString();
    let info: SessionInfo = {
      id: opts.sessionId,
      nodeId: opts.nodeId,
      harness: 'antigravity',
      origin: 'managed',
      status: 'idle',
      title: opts.title?.trim() || `Antigravity · ${path.basename(opts.cwd)}`,
      cwd: opts.cwd,
      config: opts.config,
      externalSessionId: opts.externalSessionId ?? null,
      createdAt,
      updatedAt: createdAt,
    };

    let nextId = 1;
    let acpSessionId = opts.externalSessionId ?? '';
    const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const pendingPermissions = new Map<string, { rpcId: string | number; options: { optionId: string; kind: string }[] }>();

    const write = (obj: unknown) => {
      if (proc.stdin.writable) proc.stdin.write(`${JSON.stringify(obj)}\n`);
    };

    const callRpc = <T = unknown>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`Antigravity ACP timeout (${method})`));
        }, timeoutMs);
        timer.unref();
        pendingRpc.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v as T);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        write({ jsonrpc: '2.0', id, method, params });
      });
    };

    const emitStatus = (status: SessionInfo['status'], reason?: string) => {
      const ts = new Date().toISOString();
      info = { ...info, status, updatedAt: ts };
      opts.callbacks.onSessionUpdate(info);
      opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'status_change', status, reason });
    };

    let lineBuf = '';
    let stderrTail = '';
    let streamedText = '';

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      const ts = new Date().toISOString();

      if (msg.id !== undefined && !msg.method) {
        const p = pendingRpc.get(Number(msg.id));
        if (!p) return;
        pendingRpc.delete(Number(msg.id));
        if (msg.error && typeof msg.error === 'object') {
          p.reject(new Error(String((msg.error as { message?: string }).message ?? 'Antigravity ACP error')));
        } else {
          p.resolve(msg.result);
        }
        return;
      }

      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        const p = (msg.params ?? {}) as Record<string, unknown>;
        const toolCall = (p.toolCall ?? {}) as Record<string, unknown>;
        const rawOptions = Array.isArray(p.options) ? (p.options as { optionId?: string; kind?: string; name?: string }[]) : [];
        const approvalId = `appr_${crypto.randomBytes(6).toString('hex')}`;
        const toolName = String(toolCall.name ?? 'Tool');
        const options: ApprovalOption[] = rawOptions
          .filter((o) => o.optionId)
          .map((o) => ({
            id: String(o.optionId),
            label:
              o.name ??
              (o.kind === 'allow_always'
                ? 'Für Session erlauben'
                : o.kind === 'allow_once'
                  ? 'Einmal erlauben'
                  : o.kind?.startsWith('reject')
                    ? 'Ablehnen'
                    : String(o.kind ?? o.optionId)),
            kind:
              o.kind === 'allow_once'
                ? 'allow_once'
                : o.kind === 'allow_always'
                  ? 'allow_session'
                  : o.kind === 'reject_always'
                    ? 'reject_always'
                    : o.kind?.startsWith('reject')
                      ? 'reject_once'
                      : 'custom',
          }));
        if (options.length === 0) {
          options.push(
            { id: 'allow_once', label: 'Einmal erlauben', kind: 'allow_once' },
            { id: 'reject_once', label: 'Ablehnen', kind: 'reject_once' },
          );
        }
        const approval: ApprovalRequest = {
          id: approvalId,
          sessionId: info.id,
          nodeId: info.nodeId,
          harness: 'antigravity',
          kind: categorizeAgyTool(toolName) === 'shell' ? 'command' : categorizeAgyTool(toolName) === 'file' ? 'file_change' : 'tool',
          title: String(toolCall.title ?? `${toolName}`),
          toolName,
          command: typeof toolCall.command === 'string' ? toolCall.command : undefined,
          filePath: typeof toolCall.filePath === 'string' ? toolCall.filePath : undefined,
          options,
          status: 'pending',
          createdAt: ts,
        };
        pendingPermissions.set(approvalId, {
          rpcId: msg.id as string | number,
          options: rawOptions.map((o) => ({ optionId: String(o.optionId ?? ''), kind: String(o.kind ?? '') })),
        });
        emitStatus('waiting_approval');
        opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'approval_request', approval });
        return;
      }

      if (msg.method && msg.id !== undefined) {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Nicht unterstützt' } });
        return;
      }

      if (msg.method === 'session/update') {
        const u = ((msg.params as Record<string, unknown> | undefined)?.update ?? {}) as Record<string, unknown>;
        const kind = String(u.sessionUpdate ?? '');
        const content = (u.content ?? {}) as Record<string, unknown>;
        const text = content.type === 'text' ? String(content.text ?? '') : '';
        if (kind === 'agent_message_chunk' && text) {
          streamedText += text;
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'text_delta', text });
        } else if (kind === 'agent_thought_chunk' && text) {
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'thinking_delta', text });
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          const callId = String(u.toolCallId ?? `call_${crypto.randomBytes(5).toString('hex')}`);
          const name = String(u.name ?? 'tool');
          const title = String(u.title ?? name);
          if (kind === 'tool_call') {
            opts.callbacks.onEvent({
              sessionId: info.id,
              ts,
              type: 'tool_call',
              callId,
              name,
              category: categorizeAgyTool(name),
              title,
              state: u.status === 'failed' ? 'error' : u.status === 'completed' ? 'done' : 'running',
            });
          } else if (u.status === 'completed' || u.status === 'failed') {
            opts.callbacks.onEvent({
              sessionId: info.id,
              ts,
              type: 'tool_result',
              callId,
              state: u.status === 'failed' ? 'error' : 'done',
              output: typeof u.output === 'string' ? u.output : undefined,
              isError: u.status === 'failed',
            });
          } else {
            opts.callbacks.onEvent({
              sessionId: info.id,
              ts,
              type: 'tool_update',
              callId,
              title,
              outputDelta: typeof u.outputDelta === 'string' ? u.outputDelta : undefined,
            });
          }
        } else if (kind === 'usage_update') {
          const usage = {
            contextUsed: typeof u.used === 'number' ? u.used : undefined,
            contextWindow: typeof u.size === 'number' ? u.size : undefined,
          };
          info = { ...info, usage: { ...info.usage, ...usage }, updatedAt: ts };
          opts.callbacks.onSessionUpdate(info);
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'usage_update', usage: info.usage! });
        }
      }
    };

    proc.stdout.on('data', (d: Buffer) => {
      lineBuf += d.toString('utf8');
      const parts = lineBuf.split('\n');
      lineBuf = parts.pop() ?? '';
      for (const l of parts) handleLine(l);
    });
    proc.stderr.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString('utf8')).slice(-8000);
    });
    proc.stdin.on('error', () => undefined);
    proc.on('close', (code) => {
      if (lineBuf.trim()) handleLine(lineBuf);
      for (const p of pendingRpc.values()) p.reject(new Error('Antigravity ACP beendet'));
      pendingRpc.clear();
      if (code !== 0 && code !== null && info.status !== 'completed') {
        opts.callbacks.onEvent({
          sessionId: info.id,
          ts: new Date().toISOString(),
          type: 'error',
          message: stderrTail.trim() || `Antigravity ACP beendet (Exit ${code})`,
        });
        emitStatus('error');
      }
    });

    await callRpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    });

    let sessRes: Record<string, unknown>;
    if (opts.externalSessionId) {
      sessRes = await callRpc<Record<string, unknown>>('session/load', { sessionId: opts.externalSessionId, cwd: opts.cwd });
      acpSessionId = String(sessRes?.sessionId ?? opts.externalSessionId);
    } else {
      sessRes = await callRpc<Record<string, unknown>>('session/new', { cwd: opts.cwd });
      acpSessionId = String(sessRes?.sessionId ?? `agy_${crypto.randomBytes(6).toString('hex')}`);
    }

    if (opts.config?.model) {
      await callRpc('session/set_model', { sessionId: acpSessionId, modelId: opts.config.model }).catch(() => undefined);
    }
    if (opts.config?.effort) {
      await callRpc('session/set_config_option', {
        sessionId: acpSessionId,
        configId: 'thought_level',
        value: opts.config.effort,
      }).catch(() => undefined);
    }

    info = { ...info, externalSessionId: acpSessionId, updatedAt: new Date().toISOString() };
    opts.callbacks.onSessionUpdate(info);

    const session: ManagedSession = {
      get info() {
        return info;
      },
      async prompt(text: string, attachments?: Attachment[]) {
        const ts = new Date().toISOString();
        const fullText = formatPromptWithAttachments(text, attachments);
        opts.callbacks.onEvent({
          sessionId: info.id,
          ts,
          type: 'user_message',
          id: `usr_${crypto.randomBytes(6).toString('hex')}`,
          text,
          attachments,
        });
        streamedText = '';
        emitStatus('running');
        void callRpc<Record<string, unknown>>(
          'session/prompt',
          {
            sessionId: acpSessionId,
            prompt: [{ type: 'text', text: fullText }],
          },
          24 * 3600_000,
        )
          .then((res) => {
            const doneTs = new Date().toISOString();
            if (streamedText) {
              opts.callbacks.onEvent({
                sessionId: info.id,
                ts: doneTs,
                type: 'assistant_message',
                id: `msg_${crypto.randomBytes(6).toString('hex')}`,
                text: streamedText,
                final: true,
              });
            }
            const u = (res?.usage ?? {}) as Record<string, unknown>;
            if (u.inputTokens || u.outputTokens) {
              const usage = {
                ...info.usage,
                tokensIn: typeof u.inputTokens === 'number' ? u.inputTokens : info.usage?.tokensIn,
                tokensOut: typeof u.outputTokens === 'number' ? u.outputTokens : info.usage?.tokensOut,
              };
              info = { ...info, usage, updatedAt: doneTs };
              opts.callbacks.onSessionUpdate(info);
              opts.callbacks.onEvent({ sessionId: info.id, ts: doneTs, type: 'usage_update', usage });
            }
            emitStatus('idle', 'Turn abgeschlossen');
          })
          .catch((err) => {
            opts.callbacks.onEvent({
              sessionId: info.id,
              ts: new Date().toISOString(),
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
            emitStatus('error');
          });
      },
      async interrupt() {
        write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
        emitStatus('idle', 'Abgebrochen');
      },
      async setConfig(config: SessionConfig) {
        if (config.model) {
          await callRpc('session/set_model', { sessionId: acpSessionId, modelId: config.model }).catch(() => undefined);
        }
        if (config.effort) {
          await callRpc('session/set_config_option', {
            sessionId: acpSessionId,
            configId: 'thought_level',
            value: config.effort,
          }).catch(() => undefined);
        }
        info = { ...info, config: { ...info.config, ...config }, updatedAt: new Date().toISOString() };
        opts.callbacks.onSessionUpdate(info);
      },
      async approve(approvalId: string, decision: ApprovalDecision) {
        const p = pendingPermissions.get(approvalId);
        if (!p) throw new Error('Antigravity Freigabe existiert nicht mehr');
        pendingPermissions.delete(approvalId);
        write({
          jsonrpc: '2.0',
          id: p.rpcId,
          result: { outcome: { outcome: 'selected', optionId: decision.optionId } },
        });
        emitStatus('running');
      },
      async answerQuestion() {
        throw new Error('Antigravity ACP verwendet Freigaben oder Chat-Antworten');
      },
      async close() {
        try {
          proc.stdin.end();
          if (proc.exitCode === null) proc.kill('SIGTERM');
          setTimeout(() => {
            if (proc.exitCode === null) proc.kill('SIGKILL');
          }, 1500).unref();
        } catch {
          // ignore
        }
      },
    };

    if (opts.prompt) {
      // Run asynchronously so RPC session.create returns immediately while streaming proceeds
      void session.prompt(opts.prompt, opts.attachments).catch((err) => {
        opts.callbacks.onEvent({
          sessionId: info.id,
          ts: new Date().toISOString(),
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
        emitStatus('error');
      });
    }
    return session;
  }
}
