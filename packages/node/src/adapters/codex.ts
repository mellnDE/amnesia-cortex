import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

function runQuick(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 10_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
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

function codexToolCategory(kind: string): ToolCategory {
  const k = kind.toLowerCase();
  if (k.includes('command')) return 'shell';
  if (k.includes('file')) return 'file';
  if (k.includes('web') || k.includes('search')) return 'web';
  if (k.includes('mcp')) return 'mcp';
  return 'other';
}

export class CodexAdapter implements HarnessAdapter {
  readonly kind = 'codex' as const;

  private binPath(): string | null {
    const override = process.env.CORTEX_CODEX_BIN;
    if (override && fs.existsSync(override)) return override;
    return findExecutable('codex');
  }

  private env(): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...process.env };
    if (process.env.CORTEX_CODEX_HOME) {
      out.HOME = process.env.CORTEX_CODEX_HOME;
      out.CODEX_HOME = path.join(process.env.CORTEX_CODEX_HOME, '.codex');
    }
    return out;
  }

  async detect(): Promise<CliStatus> {
    const bin = this.binPath();
    if (!bin) return { harness: 'codex', installed: false };
    const env = this.env();
    const ver = await runQuick(bin, ['--version'], env, 8_000);
    const version = /(\d+\.\d+\.\d+[\w.-]*)/.exec(ver.stdout + ver.stderr)?.[1] ?? null;

    const codexDir = env.CODEX_HOME || path.join(env.HOME ?? '', '.codex');
    const authExists = fs.existsSync(path.join(codexDir, 'auth.json')) || !!env.OPENAI_API_KEY;
    const efforts: EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];

    return {
      harness: 'codex',
      installed: true,
      binPath: bin,
      version,
      loggedIn: authExists,
      models: [
        { id: 'gpt-5.4-codex', name: 'GPT-5.4 Codex', efforts },
        { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', efforts },
        { id: 'o4-mini', name: 'o4-mini', efforts: ['low', 'medium', 'high'] },
      ],
    };
  }

  async createSession(opts: CreateAdapterSessionOpts): Promise<ManagedSession> {
    const bin = this.binPath();
    if (!bin) throw new Error('OpenAI Codex CLI (`codex`) ist auf diesem Rechner nicht installiert.');

    const proc: ChildProcessWithoutNullStreams = spawn(bin, ['app-server'], {
      cwd: opts.cwd,
      env: this.env(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const createdAt = new Date().toISOString();
    let info: SessionInfo = {
      id: opts.sessionId,
      nodeId: opts.nodeId,
      harness: 'codex',
      origin: 'managed',
      status: 'idle',
      title: opts.title?.trim() || `Codex · ${path.basename(opts.cwd)}`,
      cwd: opts.cwd,
      config: opts.config,
      externalSessionId: opts.externalSessionId ?? null,
      createdAt,
      updatedAt: createdAt,
    };

    let nextId = 1;
    let threadId = opts.externalSessionId ?? '';
    let activeTurnId = '';
    const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const pendingApprovals = new Map<string, { rpcId: string | number; method: string }>();
    const pendingQuestions = new Map<string, { rpcId: string | number; questions: Record<string, unknown>[] }>();

    const write = (obj: unknown) => {
      if (proc.stdin.writable) proc.stdin.write(`${JSON.stringify(obj)}\n`);
    };

    const callRpc = <T = unknown>(method: string, params: unknown, timeoutMs = 15_000): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`Codex RPC timeout (${method})`));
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

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      const ts = new Date().toISOString();

      // Response to our RPC call
      if (msg.id !== undefined && !msg.method) {
        const idNum = Number(msg.id);
        const p = pendingRpc.get(idNum);
        if (!p) return;
        pendingRpc.delete(idNum);
        if (msg.error && typeof msg.error === 'object') {
          p.reject(new Error(String((msg.error as { message?: string }).message ?? 'Codex RPC error')));
        } else {
          p.resolve(msg.result);
        }
        return;
      }

      // Server -> Client Request (Approvals & User Input)
      if (typeof msg.method === 'string' && msg.id !== undefined) {
        const method = msg.method;
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const rpcId = msg.id as string | number;

        if (method === 'item/tool/requestUserInput') {
          const questionId = `q_${crypto.randomBytes(6).toString('hex')}`;
          const qs = Array.isArray(params.questions) ? (params.questions as Record<string, unknown>[]) : [];
          const q: UserQuestion = {
            id: questionId,
            sessionId: info.id,
            nodeId: info.nodeId,
            harness: 'codex',
            questions: qs.map((item, idx) => ({
              id: String(item.id ?? `q_${idx}`),
              header: typeof item.header === 'string' ? item.header : undefined,
              question: String(item.question ?? ''),
              multiSelect: Boolean(item.multiSelect),
              options: Array.isArray(item.options)
                ? item.options.map((o: unknown) => {
                    const opt = (o ?? {}) as Record<string, unknown>;
                    return {
                      label: String(opt.label ?? ''),
                      description: typeof opt.description === 'string' ? opt.description : undefined,
                    };
                  })
                : undefined,
            })),
            status: 'pending',
            createdAt: ts,
          };
          pendingQuestions.set(questionId, { rpcId, questions: qs });
          emitStatus('waiting_input');
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'user_question', question: q });
          return;
        }

        if (
          method === 'item/commandExecution/requestApproval' ||
          method === 'item/fileChange/requestApproval' ||
          method === 'item/permissions/requestApproval'
        ) {
          const approvalId = `appr_${crypto.randomBytes(6).toString('hex')}`;
          const isCmd = method === 'item/commandExecution/requestApproval';
          const isFile = method === 'item/fileChange/requestApproval';
          const command = typeof params.command === 'string' ? params.command : Array.isArray(params.parsedCmd) ? params.parsedCmd.join(' ') : undefined;
          const filePath = typeof params.filePath === 'string' ? params.filePath : undefined;
          const diff = typeof params.diff === 'string' ? params.diff : undefined;
          const approval: ApprovalRequest = {
            id: approvalId,
            sessionId: info.id,
            nodeId: info.nodeId,
            harness: 'codex',
            kind: isCmd ? 'command' : isFile ? 'file_change' : 'permissions',
            title: isCmd
              ? `Befehl ausführen: ${(command ?? 'shell').slice(0, 80)}`
              : isFile
                ? `Datei ändern: ${filePath ?? 'workspace'}`
                : 'Erweiterte Rechte anfordern',
            command,
            filePath,
            diff,
            description: typeof params.reason === 'string' ? params.reason : undefined,
            riskLevel: isCmd ? 'high' : 'medium',
            options: [
              { id: 'accept', label: 'Einmal erlauben', kind: 'allow_once' },
              { id: 'acceptForSession', label: 'Für Session erlauben', kind: 'allow_session' },
              { id: 'decline', label: 'Ablehnen', kind: 'reject_once' },
            ],
            status: 'pending',
            createdAt: ts,
          };
          pendingApprovals.set(approvalId, { rpcId, method });
          emitStatus('waiting_approval');
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'approval_request', approval });
          return;
        }

        write({ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Unsupported request: ${method}` } });
        return;
      }

      // Server -> Client Notifications
      if (typeof msg.method === 'string') {
        const method = msg.method;
        const p = (msg.params ?? {}) as Record<string, unknown>;

        if (method === 'turn/started') {
          const turn = (p.turn ?? {}) as Record<string, unknown>;
          if (typeof turn.id === 'string') activeTurnId = turn.id;
          emitStatus('running');
        } else if (method === 'turn/completed') {
          activeTurnId = '';
          const turn = (p.turn ?? {}) as Record<string, unknown>;
          if (turn.status === 'failed') {
            const err = (turn.error ?? {}) as Record<string, unknown>;
            opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'error', message: String(err.message ?? 'Codex Turn fehlgeschlagen') });
            emitStatus('error');
          } else {
            emitStatus('idle', 'Turn abgeschlossen');
          }
        } else if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
          opts.callbacks.onEvent({
            sessionId: info.id,
            ts,
            type: 'text_delta',
            messageId: typeof p.itemId === 'string' ? p.itemId : undefined,
            text: p.delta,
          });
        } else if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && typeof p.delta === 'string') {
          opts.callbacks.onEvent({
            sessionId: info.id,
            ts,
            type: 'thinking_delta',
            thinkingId: typeof p.itemId === 'string' ? p.itemId : undefined,
            text: p.delta,
          });
        } else if (method === 'item/started') {
          const item = (p.item ?? {}) as Record<string, unknown>;
          const itemType = String(item.type ?? '');
          const callId = String(item.id ?? `call_${crypto.randomBytes(5).toString('hex')}`);
          if (itemType === 'commandExecution' || itemType === 'fileChange' || itemType === 'mcpToolCall' || itemType === 'webSearch') {
            opts.callbacks.onEvent({
              sessionId: info.id,
              ts,
              type: 'tool_call',
              callId,
              name: itemType,
              category: codexToolCategory(itemType),
              title: typeof item.command === 'string' ? item.command : typeof item.tool === 'string' ? item.tool : itemType,
              command: typeof item.command === 'string' ? item.command : undefined,
              state: 'running',
            });
          }
        } else if (method === 'item/commandExecution/outputDelta' && typeof p.delta === 'string' && typeof p.itemId === 'string') {
          opts.callbacks.onEvent({
            sessionId: info.id,
            ts,
            type: 'tool_update',
            callId: p.itemId,
            outputDelta: p.delta,
          });
        } else if (method === 'item/fileChange/outputDelta' && typeof p.delta === 'string' && typeof p.itemId === 'string') {
          opts.callbacks.onEvent({
            sessionId: info.id,
            ts,
            type: 'tool_update',
            callId: p.itemId,
            diff: p.delta,
          });
        } else if (method === 'item/completed') {
          const item = (p.item ?? {}) as Record<string, unknown>;
          const itemType = String(item.type ?? '');
          const itemId = String(item.id ?? `item_${crypto.randomBytes(5).toString('hex')}`);
          if (itemType === 'agentMessage' && typeof item.text === 'string') {
            opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'assistant_message', id: itemId, text: item.text, final: true });
          } else if (itemType === 'commandExecution' || itemType === 'fileChange' || itemType === 'mcpToolCall') {
            const failed = item.status === 'failed' || item.status === 'declined';
            opts.callbacks.onEvent({
              sessionId: info.id,
              ts,
              type: 'tool_result',
              callId: itemId,
              state: item.status === 'declined' ? 'denied' : failed ? 'error' : 'done',
              output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined,
              diff: typeof item.diff === 'string' ? item.diff : undefined,
              exitCode: typeof item.exitCode === 'number' ? item.exitCode : undefined,
              isError: failed,
            });
          }
        } else if (method === 'thread/tokenUsage/updated') {
          const u = (p.tokenUsage ?? p) as Record<string, unknown>;
          const total = (u.total ?? u) as Record<string, unknown>;
          const usage = {
            tokensIn: typeof total.inputTokens === 'number' ? total.inputTokens : undefined,
            tokensOut: typeof total.outputTokens === 'number' ? total.outputTokens : undefined,
            cacheReadTokens: typeof total.cachedInputTokens === 'number' ? total.cachedInputTokens : undefined,
            contextUsed: typeof u.lastTokenCount === 'number' ? u.lastTokenCount : undefined,
            contextWindow: typeof u.modelContextWindow === 'number' ? u.modelContextWindow : undefined,
          };
          info = { ...info, usage, updatedAt: ts };
          opts.callbacks.onSessionUpdate(info);
          opts.callbacks.onEvent({ sessionId: info.id, ts, type: 'usage_update', usage });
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
      for (const p of pendingRpc.values()) p.reject(new Error('Codex App-Server beendet'));
      pendingRpc.clear();
      if (code !== 0 && code !== null && info.status !== 'completed') {
        opts.callbacks.onEvent({
          sessionId: info.id,
          ts: new Date().toISOString(),
          type: 'error',
          message: stderrTail.trim() || `Codex App-Server beendet (Exit ${code})`,
        });
        emitStatus('error');
      }
    });

    // Initialize + start or resume thread
    await callRpc('initialize', {
      clientInfo: { name: 'cortex', title: 'Cortex for Amnesia', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    write({ jsonrpc: '2.0', method: 'initialized', params: {} });

    if (opts.externalSessionId) {
      const res = await callRpc<{ thread?: { id?: string } }>('thread/resume', {
        threadId: opts.externalSessionId,
        cwd: opts.cwd,
        ...(opts.config?.model ? { model: opts.config.model } : {}),
        ...(opts.config?.approvalPolicy ? { approvalPolicy: opts.config.approvalPolicy } : {}),
        ...(opts.config?.sandboxMode ? { sandbox: opts.config.sandboxMode } : {}),
      });
      threadId = res?.thread?.id ?? opts.externalSessionId;
    } else {
      const res = await callRpc<{ thread?: { id?: string } }>('thread/start', {
        cwd: opts.cwd,
        ...(opts.config?.model ? { model: opts.config.model } : {}),
        ...(opts.config?.approvalPolicy ? { approvalPolicy: opts.config.approvalPolicy } : {}),
        ...(opts.config?.sandboxMode ? { sandbox: opts.config.sandboxMode } : {}),
      });
      threadId = res?.thread?.id ?? `thr_${crypto.randomBytes(6).toString('hex')}`;
    }

    info = { ...info, externalSessionId: threadId, updatedAt: new Date().toISOString() };
    opts.callbacks.onSessionUpdate(info);

    const session: ManagedSession = {
      get info() {
        return info;
      },
      async prompt(text: string, attachments?: Attachment[], mode: 'prompt' | 'steer' | 'queue' = 'prompt') {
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

        if (mode === 'steer' && activeTurnId) {
          await callRpc('turn/steer', {
            threadId,
            expectedTurnId: activeTurnId,
            input: [{ type: 'text', text: fullText }],
          });
          return;
        }
        emitStatus('running');
        const res = await callRpc<{ turn?: { id?: string } }>('turn/start', {
          threadId,
          input: [{ type: 'text', text: fullText }],
          ...(info.config?.model ? { model: info.config.model } : {}),
          ...(info.config?.effort ? { effort: info.config.effort } : {}),
          ...(info.config?.approvalPolicy ? { approvalPolicy: info.config.approvalPolicy } : {}),
        });
        if (res?.turn?.id) activeTurnId = res.turn.id;
      },
      async interrupt() {
        if (activeTurnId) {
          await callRpc('turn/interrupt', { threadId, turnId: activeTurnId }, 5_000).catch(() => undefined);
          activeTurnId = '';
        }
        emitStatus('idle', 'Abgebrochen');
      },
      async setConfig(config: SessionConfig) {
        info = { ...info, config: { ...info.config, ...config }, updatedAt: new Date().toISOString() };
        opts.callbacks.onSessionUpdate(info);
      },
      async approve(approvalId: string, decision: ApprovalDecision) {
        const p = pendingApprovals.get(approvalId);
        if (!p) throw new Error('Codex Freigabe-Anfrage existiert nicht mehr');
        pendingApprovals.delete(approvalId);
        const mapped =
          decision.optionId === 'acceptForSession'
            ? 'acceptForSession'
            : decision.optionId === 'decline' || decision.optionId === 'reject_once'
              ? 'decline'
              : 'accept';
        write({
          jsonrpc: '2.0',
          id: p.rpcId,
          result: { decision: mapped, ...(decision.feedback ? { feedback: decision.feedback } : {}) },
        });
        emitStatus('running');
      },
      async answerQuestion(questionId: string, answers: Record<string, string | string[]>) {
        const q = pendingQuestions.get(questionId);
        if (!q) throw new Error('Codex Rückfrage existiert nicht mehr');
        pendingQuestions.delete(questionId);
        const formatted: Record<string, { answers: string[] }> = {};
        for (const [k, v] of Object.entries(answers)) {
          formatted[k] = { answers: Array.isArray(v) ? v : [v] };
        }
        write({ jsonrpc: '2.0', id: q.rpcId, result: { answers: formatted } });
        emitStatus('running');
      },
      async fork(newSessionId: string, title?: string) {
        const res = await callRpc<{ thread?: { id?: string } }>('thread/fork', { threadId });
        const forkedThreadId = res?.thread?.id;
        if (!forkedThreadId) throw new Error('Codex thread/fork lieferte keine Thread-ID');
        return await thisAdapter.createSession({
          sessionId: newSessionId,
          nodeId: info.nodeId,
          cwd: info.cwd,
          title: title || `${info.title} (Fork)`,
          config: info.config,
          externalSessionId: forkedThreadId,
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

    if (opts.prompt) {
      await session.prompt(opts.prompt, opts.attachments);
    }
    return session;
  }
}
