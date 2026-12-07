import type {
  ApprovalDecision,
  Attachment,
  CliStatus,
  HarnessKind,
  SessionConfig,
  SessionInfo,
  TimelineEvent,
} from '@cortex/protocol';

export interface SessionCallbacks {
  onEvent: (event: TimelineEvent) => void;
  onSessionUpdate: (session: SessionInfo) => void;
}

export interface CreateAdapterSessionOpts {
  sessionId: string;
  nodeId: string;
  cwd: string;
  title?: string;
  prompt?: string;
  attachments?: Attachment[];
  config?: SessionConfig;
  externalSessionId?: string;
  forkFromExternalSessionId?: string;
  cols?: number;
  rows?: number;
  callbacks: SessionCallbacks;
}

export interface ManagedSession {
  readonly info: SessionInfo;
  prompt(text: string, attachments?: Attachment[], mode?: 'prompt' | 'steer' | 'queue'): Promise<void>;
  interrupt(): Promise<void>;
  setConfig(config: SessionConfig): Promise<void>;
  slash?(command: string): Promise<void>;
  approve(approvalId: string, decision: ApprovalDecision): Promise<void>;
  answerQuestion(questionId: string, answers: Record<string, string | string[]>): Promise<void>;
  fork?(newSessionId: string, title?: string): Promise<ManagedSession>;
  close(): Promise<void>;
}

/**
 * Pluggable HarnessAdapter contract (Claude Code, Codex, Antigravity, PTY Shell, and extensible for mellnDE/jinxed).
 */
export interface HarnessAdapter {
  readonly kind: HarnessKind;
  detect(): Promise<CliStatus>;
  createSession(opts: CreateAdapterSessionOpts): Promise<ManagedSession>;
}

export class HarnessRegistry {
  private readonly adapters = new Map<HarnessKind, HarnessAdapter>();

  register(adapter: HarnessAdapter) {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: HarnessKind): HarnessAdapter | undefined {
    return this.adapters.get(kind);
  }

  list(): HarnessAdapter[] {
    return [...this.adapters.values()];
  }

  async detectAll(): Promise<CliStatus[]> {
    return await Promise.all(this.list().map((a) => a.detect()));
  }
}

export function formatPromptWithAttachments(text: string, attachments?: Attachment[]): string {
  if (!attachments || attachments.length === 0) return text;
  const blocks: string[] = [];
  for (const a of attachments) {
    if (a.kind === 'file' && a.path) {
      blocks.push(`@file ${a.path}${a.content ? `\n\`\`\`\n${a.content}\n\`\`\`` : ''}`);
    } else if (a.kind === 'note') {
      blocks.push(`[Amnesia Note: ${a.name}${a.vaultId ? ` (${a.vaultId}/${a.path ?? ''})` : ''}]\n${a.content ?? ''}`);
    } else if (a.kind === 'diff' && a.content) {
      blocks.push(`[Attached Diff: ${a.name}]\n\`\`\`diff\n${a.content}\n\`\`\``);
    }
  }
  if (!blocks.length) return text;
  return `${blocks.join('\n\n')}\n\n${text}`;
}
