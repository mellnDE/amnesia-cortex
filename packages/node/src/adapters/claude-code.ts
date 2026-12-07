import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ApprovalDecision,
  ApprovalRequest,
  Attachment,
  CliStatus,
  EffortLevel,
  SessionConfig,
  SessionInfo,
  ToolCategory,
  UserQuestion,
} from '@cortex/protocol';
import {
  formatPromptWithAttachments,
  type CreateAdapterSessionOpts,
  type HarnessAdapter,
  type ManagedSession,
} from './base.js';
import { findExecutable } from './pty.js';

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

function categorizeClaudeTool(name: string): ToolCategory {
  const n = name.toLowerCase();
  if (n === 'bash' || n.includes('shell') || n.includes('command')) return 'shell';
  if (n.includes('read') || n.includes('write') || n.includes('edit') || n.includes('multiedit') || n.includes('notebook')) return 'file';
  if (n.includes('grep') || n.includes('glob') || n.includes('search')) return 'search';
  if (n.includes('web') || n.includes('fetch')) return 'web';
  if (n.startsWith('mcp__')) return 'mcp';
  if (n.includes('agent') || n === 'task') return 'subagent';
  return 'other';
}

function summarizeToolTitle(name: string, input: unknown): { title: string; command?: string; filePath?: string } {
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const command = typeof obj.command === 'string' ? obj.command : undefined;
  const filePath =
    typeof obj.file_path === 'string'
      ? obj.file_path
      : typeof obj.path === 'string'
        ? obj.path
        : typeof obj.notebook_path === 'string'
          ? obj.notebook_path
          : undefined;
  if (command) return { title: `${name}: ${command.slice(0, 100)}`, command };
  if (filePath) return { title: `${name}: ${filePath}`, filePath };
  if (typeof obj.pattern === 'string') return { title: `${name}: ${obj.pattern}` };
  if (typeof obj.query === 'string') return { title: `${name}: ${obj.query}` };
  return { title: name };
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly kind = 'claude' as const;

  private binPath(): string | null {
    const override = process.env.CORTEX_CLAUDE_BIN;
    if (override && fs.existsSync(override)) return override;
    return findExecutable('claude');
  }

  private env(): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...process.env };
    if (process.env.CORTEX_CLAUDE_HOME) {
      out.HOME = process.env.CORTEX_CLAUDE_HOME;
      out.CLAUDE_CONFIG_DIR = process.env.CORTEX_CLAUDE_HOME;
    }
    return out;
  }

  async detect(): Promise<CliStatus> {
    const bin = this.binPath();
    if (!bin) {
      return { harness: 'claude', installed: false };
    }
    const env = this.env();
    const ver = await runQuick(bin, ['--version'], env, 10_000);
    const version = /(\d+\.\d+\.\d+[\w.-]*)/.exec(ver.stdout + ver.stderr)?.[1] ?? null;
    let loggedIn = false;
    let accountLabel = '';
    try {
      const auth = await runQuick(bin, ['auth', 'status', '--json'], env, 10_000);
      const raw = /\{[\s\S]*\}/.exec(auth.stdout + auth.stderr)?.[0];
      if (raw) {
        const j = JSON.parse(raw) as Record<string, unknown>;
        loggedIn = j.loggedIn === true;
        const email = String(j.email ?? j.emailAddress ?? '');
        const plan = String(j.subscriptionType ?? j.plan ?? '');
        accountLabel = [email, plan].filter(Boolean).join(' · ');
      }
    } catch {
      // ignore
    }

    const efforts: EffortLevel[] = ['low', 'medium', 'high', 'max'];
    return {
      harness: 'claude',
      installed: true,
      binPath: bin,
      version,
      loggedIn,
      accountLabel: accountLabel || undefined,
      models: [
        { id: 'opus', name: 'Claude Opus', efforts },
        { id: 'sonnet', name: 'Claude Sonnet', efforts },
        { id: 'haiku', name: 'Claude Haiku', efforts: ['low', 'medium', 'high'] },
      ],
    };
  }

  async createSession(opts: CreateAdapterSessionOpts): Promise<ManagedSession> {
    const bin = this.binPath();
    if (!bin) {
      throw new Error('Claude Code CLI (`claude`) ist auf diesem Rechner nicht installiert.');
    }

    const helpRes = await runQuick(bin, ['--help'], this.env(), 8_000);
    const help = helpRes.stdout + helpRes.stderr;
    const supportsThinkingDisplay = /--thinking-display\b/.test(help);
    const supportsEffort = /--effort\b/.test(help);
    const supportsFork = /--fork-session\b/.test(help);

    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--replay-user-messages',
      '--permission-prompt-tool',
      'stdio',
    ];
    if (opts.externalSessionId) {
      args.push('--resume', opts.externalSessionId);
      if (opts.forkFromExternalSessionId && supportsFork) args.push('--fork-session');
    }
    if (opts.config?.model) args.push('--model', opts.config.model);
    if (opts.config?.permissionMode) args.push('--permission-mode', opts.config.permissionMode);
    if (opts.config?.effort && supportsEffort) args.push('--effort', opts.config.effort);
    if (supportsThinkingDisplay) args.push('--thinking-display', 'summarized');

    const proc: ChildProcessWithoutNullStreams = spawn(bin, args, {
      cwd: opts.cwd,
      env: this.env(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const createdAt = new Date().toISOString();
    let info: SessionInfo = {
      id: opts.sessionId,
      nodeId: opts.nodeId,
      harness: 'claude',
      origin: 'managed',
      status: 'idle',
      title: opts.title?.trim() || `Claude · ${path.basename(opts.cwd)}`,
      cwd: opts.cwd,
      config: opts.config,
      externalSessionId: opts.externalSessionId ?? null,
      createdAt,
      updatedAt: createdAt,
    };

    const pendingControls = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
    const pendingApprovals = new Map<string, { requestId: string; toolName: string; input: unknown }>();
    const pendingQuestions = new Map<string, { requestId: string; input: Record<string, unknown> }>();
    const activeStreamBlocks = new Map<number, { kind: 'text' | 'thinking' | 'tool'; id: string; name?: string; jsonBuf?: string }>();
    const emittedToolIds = new Set<string>();

    const writeLine = (obj: unknown) => {
      if (proc.stdin.writable) {
        proc.stdin.write(`${JSON.stringify(obj)}\n`);
      }
    };

    const emitStatus = (status: SessionInfo['status'], reason?: string) => {
      const ts = new Date().toISOString();
      info = { ...info, status, updatedAt: ts };
      opts.callbacks.onSessionUpdate(info);
      opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'status_change', status, reason });
    };

    const sendControlRequest = (request: Record<string, unknown>, timeoutMs = 10_000) => {
      const requestId = `ctrl_${crypto.randomBytes(6).toString('hex')}`;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingControls.delete(requestId);
          reject(new Error(`Claude control_request timeout (${String(request.subtype ?? '')})`));
        }, timeoutMs);
        timer.unref();
        pendingControls.set(requestId, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        writeLine({ type: 'control_request', request_id: requestId, request });
      });
    };

    let lineBuf = '';
    let stderrTail = '';
    let currentMessageId = `msg_${crypto.randomBytes(6).toString('hex')}`;

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      const ts = new Date().toISOString();
      const type = msg.type;

      if (type === 'control_response') {
        const resp = (msg.response ?? {}) as Record<string, unknown>;
        const rid = String(resp.request_id ?? '');
        const p = pendingControls.get(rid);
        if (!p) return;
        pendingControls.delete(rid);
        if (resp.subtype === 'error') {
          p.reject(new Error(String(resp.error ?? 'Claude control error')));
        } else {
          p.resolve((resp.response ?? {}) as Record<string, unknown>);
        }
        return;
      }

      if (type === 'control_request') {
        const requestId = String(msg.request_id ?? '');
        const req = (msg.request ?? {}) as Record<string, unknown>;
        const subtype = String(req.subtype ?? '');

        if (subtype === 'can_use_tool') {
          const toolName = String(req.tool_name ?? 'Tool');
          const toolInput = (req.input ?? {}) as Record<string, unknown>;

          if (toolName === 'AskUserQuestion' && Array.isArray(toolInput.questions)) {
            const questionId = `q_${crypto.randomBytes(6).toString('hex')}`;
            const q: UserQuestion = {
              id: questionId,
              sessionId: info.id,
              nodeId: info.nodeId,
              harness: 'claude',
              questions: toolInput.questions.map((item: unknown, idx: number) => {
                const it = (item ?? {}) as Record<string, unknown>;
                return {
                  id: String(it.header ?? `q_${idx}`),
                  header: typeof it.header === 'string' ? it.header : undefined,
                  question: String(it.question ?? ''),
                  multiSelect: Boolean(it.multiSelect),
                  options: Array.isArray(it.options)
                    ? it.options.map((o: unknown) => {
                        const opt = (o ?? {}) as Record<string, unknown>;
                        return {
                          label: String(opt.label ?? ''),
                          description: typeof opt.description === 'string' ? opt.description : undefined,
                        };
                      })
                    : undefined,
                };
              }),
              status: 'pending',
              createdAt: ts,
            };
            pendingQuestions.set(questionId, { requestId, input: toolInput });
            info = { ...info, status: 'waiting_input', updatedAt: ts };
            opts.callbacks.onSessionUpdate(info);
            opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'user_question', question: q });
            return;
          }

          const approvalId = `appr_${crypto.randomBytes(6).toString('hex')}`;
          const summary = summarizeToolTitle(toolName, toolInput);
          const approval: ApprovalRequest = {
            id: approvalId,
            sessionId: info.id,
            nodeId: info.nodeId,
            harness: 'claude',
            kind: summary.command ? 'command' : summary.filePath ? 'file_change' : toolName.startsWith('mcp__') ? 'mcp' : 'tool',
            title: summary.title,
            toolName,
            command: summary.command,
            filePath: summary.filePath,
            description: typeof req.decision_reason === 'string' ? req.decision_reason : undefined,
            riskLevel: toolName === 'Bash' ? 'high' : summary.filePath ? 'medium' : 'low',
            options: [
              { id: 'allow_once', label: 'Einmal erlauben', kind: 'allow_once' },
              { id: 'allow_session', label: 'Für Session erlauben', kind: 'allow_session' },
              { id: 'reject_once', label: 'Ablehnen', kind: 'reject_once' },
            ],
            status: 'pending',
            createdAt: ts,
          };
          pendingApprovals.set(approvalId, { requestId, toolName, input: toolInput });
          info = { ...info, status: 'waiting_approval', updatedAt: ts };
          opts.callbacks.onSessionUpdate(info);
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'approval_request', approval });
          return;
        }

        // Unknown control request: acknowledge gracefully
        writeLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: {} } });
        return;
      }

      if (type === 'system') {
        const sub = String(msg.subtype ?? '');
        if (sub === 'init') {
          const extId = typeof msg.session_id === 'string' ? msg.session_id : info.externalSessionId;
          const tools = Array.isArray(msg.tools) ? msg.tools.map(String) : undefined;
          const slashCommands = Array.isArray(msg.slash_commands)
            ? msg.slash_commands.map((c: unknown) =>
                typeof c === 'string' ? { name: c.startsWith('/') ? c : `/${c}` } : { name: String((c as { name?: string })?.name ?? ''), description: (c as { description?: string })?.description },
              )
            : undefined;
          const mcpServers = Array.isArray(msg.mcp_servers)
            ? msg.mcp_servers.map((m: unknown) => {
                const mm = (m ?? {}) as Record<string, unknown>;
                return { name: String(mm.name ?? ''), status: String(mm.status ?? 'connected'), source: String(mm.source ?? '') };
              })
            : undefined;
          const skills = Array.isArray(msg.skills) ? msg.skills.map(String) : undefined;
          const meta = { ...(info.meta ?? {}), tools, slashCommands, mcpServers, skills };
          info = {
            ...info,
            externalSessionId: extId ?? null,
            config: { ...info.config, ...(typeof msg.model === 'string' ? { model: msg.model } : {}) },
            meta,
            updatedAt: ts,
          };
          opts.callbacks.onSessionUpdate(info);
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'meta_update', meta });
        }
        return;
      }

      if (type === 'stream_event') {
        const ev = (msg.event ?? {}) as Record<string, unknown>;
        const evType = String(ev.type ?? '');
        const idx = typeof ev.index === 'number' ? ev.index : 0;
        if (evType === 'message_start') {
          currentMessageId = `msg_${crypto.randomBytes(6).toString('hex')}`;
        } else if (evType === 'content_block_start') {
          const cb = (ev.content_block ?? {}) as Record<string, unknown>;
          if (cb.type === 'text') {
            activeStreamBlocks.set(idx, { kind: 'text', id: currentMessageId });
          } else if (cb.type === 'thinking') {
            activeStreamBlocks.set(idx, { kind: 'thinking', id: `thk_${crypto.randomBytes(6).toString('hex')}` });
          } else if (cb.type === 'tool_use') {
            const callId = String(cb.id ?? `call_${crypto.randomBytes(5).toString('hex')}`);
            const name = String(cb.name ?? 'Tool');
            activeStreamBlocks.set(idx, { kind: 'tool', id: callId, name, jsonBuf: '' });
            emittedToolIds.add(callId);
            opts.callbacks.onEvent({
              sessionId: info.id,
              ts,
              type: 'tool_call',
              callId,
              name,
              category: categorizeClaudeTool(name),
              title: name,
              state: 'running',
            });
          }
        } else if (evType === 'content_block_delta') {
          const delta = (ev.delta ?? {}) as Record<string, unknown>;
          const block = activeStreamBlocks.get(idx);
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'text_delta', messageId: block?.id ?? currentMessageId, text: delta.text });
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'thinking_delta', thinkingId: block?.id, text: delta.thinking });
          } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string' && block?.kind === 'tool') {
            block.jsonBuf = (block.jsonBuf ?? '') + delta.partial_json;
          }
        } else if (evType === 'content_block_stop') {
          const block = activeStreamBlocks.get(idx);
          if (block?.kind === 'tool' && block.jsonBuf) {
            try {
              const parsed = JSON.parse(block.jsonBuf);
              const s = summarizeToolTitle(block.name ?? 'Tool', parsed);
              opts.callbacks.onEvent({
                sessionId: info.id,
                ts,
                type: 'tool_update',
                callId: block.id,
                title: s.title,
                state: 'running',
              });
            } catch {
              // ignore incomplete json
            }
          }
          activeStreamBlocks.delete(idx);
        }
        return;
      }

      if (type === 'assistant') {
        const message = (msg.message ?? {}) as Record<string, unknown>;
        const content = Array.isArray(message.content) ? message.content : [];
        let fullText = '';
        for (const item of content) {
          const block = (item ?? {}) as Record<string, unknown>;
          if (block.type === 'text' && typeof block.text === 'string') {
            fullText += block.text;
          } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'thinking', id: `thk_${crypto.randomBytes(5).toString('hex')}`, text: block.thinking });
          } else if (block.type === 'tool_use') {
            const callId = String(block.id ?? `call_${crypto.randomBytes(5).toString('hex')}`);
            const name = String(block.name ?? 'Tool');
            const summary = summarizeToolTitle(name, block.input);
            if (!emittedToolIds.has(callId)) {
              emittedToolIds.add(callId);
              opts.callbacks.onEvent({
                sessionId: info.id,
                ts,
                type: 'tool_call',
                callId,
                name,
                category: categorizeClaudeTool(name),
                title: summary.title,
                input: block.input,
                command: summary.command,
                filePath: summary.filePath,
                state: 'running',
              });
            } else {
              opts.callbacks.onEvent({
                sessionId: info.id,
                ts,
                type: 'tool_update',
                callId,
                title: summary.title,
              });
            }
          }
        }
        if (fullText) {
          opts.callbacks.onEvent({
            sessionId: info.id,
            ts,
            type: 'assistant_message',
            id: typeof message.id === 'string' ? message.id : currentMessageId,
            text: fullText,
            final: true,
          });
        }
        return;
      }

      if (type === 'user') {
        const message = (msg.message ?? {}) as Record<string, unknown>;
        const content = Array.isArray(message.content) ? message.content : [];
        for (const item of content) {
          const block = (item ?? {}) as Record<string, unknown>;
          if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            const outText =
              typeof block.content === 'string'
                ? block.content
                : Array.isArray(block.content)
                  ? block.content.map((c: unknown) => String((c as { text?: string })?.text ?? '')).join('\n')
                  : '';
            const isError = block.is_error === true;
            opts.callbacks.onEvent({
              sessionId: info.id,
              ts,
              type: 'tool_result',
              callId: block.tool_use_id,
              state: isError ? 'error' : 'done',
              output: outText,
              isError,
            });
          }
        }
        return;
      }

      if (type === 'result') {
        const u = (msg.usage ?? {}) as Record<string, unknown>;
        const modelUsage = (msg.modelUsage ?? {}) as Record<string, Record<string, unknown>>;
        const firstWin = Object.values(modelUsage).find((x) => typeof x?.contextWindow === 'number')?.contextWindow as number | undefined;
        const usage = {
          tokensIn: typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
          tokensOut: typeof u.output_tokens === 'number' ? u.output_tokens : undefined,
          cacheReadTokens: typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : undefined,
          costUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : undefined,
          contextWindow: firstWin,
        };
        info = { ...info, usage, updatedAt: ts };
        opts.callbacks.onSessionUpdate(info);
        opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'usage_update', usage });
        if (msg.is_error === true) {
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'error', message: String(msg.result ?? 'Claude Code Fehler') });
          emitStatus('error');
        } else {
          emitStatus('idle', 'Turn abgeschlossen');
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
      for (const p of pendingControls.values()) p.reject(new Error('Claude-Prozess beendet'));
      pendingControls.clear();
      if (code !== 0 && code !== null && info.status !== 'completed' && info.status !== 'paused') {
        opts.callbacks.onEvent({
          sessionId: info.id,
          ts: new Date().toISOString(),
          type: 'error',
          message: stderrTail.trim() || `Claude Code beendet (Exit ${code})`,
        });
        emitStatus('error');
      } else if (info.status === 'running') {
        emitStatus('completed');
      }
    });

    // Initialize control stream
    await sendControlRequest({ subtype: 'initialize', hooks: null }, 10_000).catch(() => undefined);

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
        emitStatus('running');
        writeLine({
          type: 'user',
          message: { role: 'user', content: fullText },
        });
      },
      async interrupt() {
        await sendControlRequest({ subtype: 'interrupt' }, 4_000).catch(() => {
          if (proc.exitCode === null) proc.kill('SIGINT');
        });
        emitStatus('idle', 'Abgebrochen');
      },
      async setConfig(config: SessionConfig) {
        if (config.model) {
          await sendControlRequest({ subtype: 'set_model', model: config.model }, 5_000).catch(() => undefined);
        }
        if (config.permissionMode) {
          await sendControlRequest({ subtype: 'set_permission_mode', mode: config.permissionMode }, 5_000).catch(() => undefined);
        }
        info = { ...info, config: { ...info.config, ...config }, updatedAt: new Date().toISOString() };
        opts.callbacks.onSessionUpdate(info);
      },
      async slash(command: string) {
        const cmd = command.startsWith('/') ? command : `/${command}`;
        await session.prompt(cmd);
      },
      async approve(approvalId: string, decision: ApprovalDecision) {
        const p = pendingApprovals.get(approvalId);
        if (!p) throw new Error('Freigabe-Anfrage existiert nicht mehr');
        pendingApprovals.delete(approvalId);
        const allow = decision.optionId !== 'reject_once' && decision.optionId !== 'reject_always';
        writeLine({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: p.requestId,
            response: allow
              ? { behavior: 'allow', updatedInput: p.input }
              : { behavior: 'deny', message: decision.feedback || 'Vom Nutzer über Cortex abgelehnt' },
          },
        });
        emitStatus('running');
      },
      async answerQuestion(questionId: string, answers: Record<string, string | string[]>) {
        const q = pendingQuestions.get(questionId);
        if (!q) throw new Error('Rückfrage existiert nicht mehr');
        pendingQuestions.delete(questionId);
        writeLine({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: q.requestId,
            response: {
              behavior: 'allow',
              updatedInput: { ...q.input, answers },
            },
          },
        });
        emitStatus('running');
      },
      async fork(newSessionId: string, title?: string) {
        if (!info.externalSessionId) {
          throw new Error('Session hat noch keine Claude-Session-ID zum Forken');
        }
        return await thisAdapter.createSession({
          sessionId: newSessionId,
          nodeId: info.nodeId,
          cwd: info.cwd,
          title: title || `${info.title} (Fork)`,
          config: info.config,
          externalSessionId: info.externalSessionId,
          forkFromExternalSessionId: info.externalSessionId,
          callbacks: opts.callbacks,
        });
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
    const thisAdapter = this;

    opts.callbacks.onSessionUpdate(info);
    if (opts.prompt) {
      await session.prompt(opts.prompt, opts.attachments);
    }
    return session;
  }
}

export { os };
