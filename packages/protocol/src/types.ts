import { z } from 'zod';

export const HARNESS_KINDS = ['claude', 'codex', 'antigravity', 'shell', 'custom'] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];
export const harnessKindSchema = z.enum(HARNESS_KINDS);

export const NODE_KINDS = ['onprem', 'cloud', 'bridge'] as const;
export type NodeKind = (typeof NODE_KINDS)[number];
export const nodeKindSchema = z.enum(NODE_KINDS);

export const SESSION_ORIGINS = ['managed', 'discovered', 'wrapped', 'tmux', 'cloud-git'] as const;
export type SessionOrigin = (typeof SESSION_ORIGINS)[number];
export const sessionOriginSchema = z.enum(SESSION_ORIGINS);

export const SESSION_STATUSES = [
  'idle',
  'running',
  'waiting_approval',
  'waiting_input',
  'paused',
  'completed',
  'error',
  'detached',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];
export const sessionStatusSchema = z.enum(SESSION_STATUSES);

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const effortLevelSchema = z.enum(EFFORT_LEVELS);

export const cliStatusSchema = z.object({
  harness: harnessKindSchema,
  installed: z.boolean(),
  binPath: z.string().optional(),
  version: z.string().nullable().optional(),
  loggedIn: z.boolean().optional(),
  accountLabel: z.string().optional(),
  models: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        efforts: z.array(effortLevelSchema).optional(),
      }),
    )
    .optional(),
  error: z.string().optional(),
});
export type CliStatus = z.infer<typeof cliStatusSchema>;

export const nodeCapabilitiesSchema = z.object({
  clis: z.array(cliStatusSchema),
  ptyAvailable: z.boolean(),
  tmuxAvailable: z.boolean(),
  gitAvailable: z.boolean(),
  ghAvailable: z.boolean(),
  dockerAvailable: z.boolean().optional(),
});
export type NodeCapabilities = z.infer<typeof nodeCapabilitiesSchema>;

export const nodeInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: nodeKindSchema,
  os: z.string(),
  hostname: z.string(),
  online: z.boolean(),
  lastSeenAt: z.string(),
  capabilities: nodeCapabilitiesSchema,
  allowedRoots: z.array(z.string()),
  tags: z.array(z.string()).optional(),
});
export type NodeInfo = z.infer<typeof nodeInfoSchema>;

export const sessionUsageSchema = z.object({
  tokensIn: z.number().optional(),
  tokensOut: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  contextUsed: z.number().optional(),
  contextWindow: z.number().optional(),
  costUsd: z.number().optional(),
});
export type SessionUsage = z.infer<typeof sessionUsageSchema>;

export const sessionConfigSchema = z.object({
  model: z.string().optional(),
  effort: effortLevelSchema.optional(),
  permissionMode: z.string().optional(),
  sandboxMode: z.string().optional(),
  approvalPolicy: z.string().optional(),
});
export type SessionConfig = z.infer<typeof sessionConfigSchema>;

export const sessionMetaSchema = z.object({
  models: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        efforts: z.array(effortLevelSchema).optional(),
      }),
    )
    .optional(),
  slashCommands: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        source: z.string().optional(),
      }),
    )
    .optional(),
  mcpServers: z
    .array(
      z.object({
        name: z.string(),
        status: z.string().optional(),
        source: z.string().optional(),
      }),
    )
    .optional(),
  skills: z.array(z.string()).optional(),
  subagents: z.array(z.string()).optional(),
  tools: z.array(z.string()).optional(),
});
export type SessionMeta = z.infer<typeof sessionMetaSchema>;

export const sessionInfoSchema = z.object({
  id: z.string(),
  nodeId: z.string(),
  nodeName: z.string().optional(),
  nodeKind: nodeKindSchema.optional(),
  harness: harnessKindSchema,
  origin: sessionOriginSchema,
  status: sessionStatusSchema,
  title: z.string(),
  cwd: z.string(),
  gitBranch: z.string().nullable().optional(),
  config: sessionConfigSchema.optional(),
  meta: sessionMetaSchema.optional(),
  externalSessionId: z.string().nullable().optional(),
  transcriptPath: z.string().nullable().optional(),
  pinned: z.boolean().optional(),
  unreadApprovals: z.number().int().nonnegative().optional(),
  hasTerminal: z.boolean().optional(),
  usage: sessionUsageSchema.optional(),
  previewText: z.string().optional(),
  cloudRepoId: z.string().nullable().optional(),
  prUrl: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SessionInfo = z.infer<typeof sessionInfoSchema>;

export const approvalOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(['allow_once', 'allow_session', 'reject_once', 'reject_always', 'custom']),
});
export type ApprovalOption = z.infer<typeof approvalOptionSchema>;

export const approvalRequestSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  nodeId: z.string(),
  harness: harnessKindSchema,
  kind: z.enum(['command', 'file_change', 'tool', 'permissions', 'mcp']),
  title: z.string(),
  toolName: z.string().optional(),
  command: z.string().optional(),
  filePath: z.string().optional(),
  diff: z.string().optional(),
  description: z.string().optional(),
  riskLevel: z.enum(['low', 'medium', 'high']).optional(),
  options: z.array(approvalOptionSchema),
  status: z.enum(['pending', 'approved', 'rejected', 'expired']),
  chosenOptionId: z.string().optional(),
  feedback: z.string().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
});
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

export const approvalDecisionSchema = z.object({
  optionId: z.string().min(1).max(80),
  feedback: z.string().max(4000).optional(),
  allowForSession: z.boolean().optional(),
});
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export const userQuestionOptionSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
});
export type UserQuestionOption = z.infer<typeof userQuestionOptionSchema>;

export const userQuestionItemSchema = z.object({
  id: z.string().optional(),
  header: z.string().optional(),
  question: z.string(),
  multiSelect: z.boolean().optional(),
  options: z.array(userQuestionOptionSchema).optional(),
});
export type UserQuestionItem = z.infer<typeof userQuestionItemSchema>;

export const userQuestionSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  nodeId: z.string(),
  harness: harnessKindSchema,
  questions: z.array(userQuestionItemSchema),
  status: z.enum(['pending', 'answered', 'cancelled']),
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  createdAt: z.string(),
  answeredAt: z.string().optional(),
});
export type UserQuestion = z.infer<typeof userQuestionSchema>;

export const toolCategorySchema = z.enum(['shell', 'file', 'search', 'web', 'mcp', 'subagent', 'other']);
export type ToolCategory = z.infer<typeof toolCategorySchema>;

export const toolStateSchema = z.enum(['pending', 'running', 'done', 'error', 'denied']);
export type ToolState = z.infer<typeof toolStateSchema>;

export const attachmentSchema = z.object({
  kind: z.enum(['file', 'note', 'image', 'diff']),
  name: z.string(),
  path: z.string().optional(),
  vaultId: z.string().optional(),
  mime: z.string().optional(),
  content: z.string().optional(),
});
export type Attachment = z.infer<typeof attachmentSchema>;

const baseEvent = z.object({
  seq: z.number().int().nonnegative().optional(),
  eventId: z.string().optional(),
  sessionId: z.string(),
  ts: z.string(),
});

export const timelineEventSchema = z.discriminatedUnion('type', [
  baseEvent.extend({
    type: z.literal('user_message'),
    id: z.string(),
    text: z.string(),
    attachments: z.array(attachmentSchema).optional(),
  }),
  baseEvent.extend({
    type: z.literal('assistant_message'),
    id: z.string(),
    text: z.string(),
    final: z.boolean().optional(),
  }),
  baseEvent.extend({
    type: z.literal('text_delta'),
    messageId: z.string().optional(),
    text: z.string(),
  }),
  baseEvent.extend({
    type: z.literal('thinking'),
    id: z.string(),
    text: z.string(),
    durationMs: z.number().optional(),
  }),
  baseEvent.extend({
    type: z.literal('thinking_delta'),
    thinkingId: z.string().optional(),
    text: z.string(),
  }),
  baseEvent.extend({
    type: z.literal('tool_call'),
    callId: z.string(),
    name: z.string(),
    category: toolCategorySchema,
    title: z.string(),
    input: z.unknown().optional(),
    command: z.string().optional(),
    filePath: z.string().optional(),
    state: toolStateSchema,
  }),
  baseEvent.extend({
    type: z.literal('tool_update'),
    callId: z.string(),
    title: z.string().optional(),
    state: toolStateSchema.optional(),
    outputDelta: z.string().optional(),
    diff: z.string().optional(),
  }),
  baseEvent.extend({
    type: z.literal('tool_result'),
    callId: z.string(),
    state: toolStateSchema,
    output: z.string().optional(),
    diff: z.string().optional(),
    exitCode: z.number().nullable().optional(),
    isError: z.boolean().optional(),
  }),
  baseEvent.extend({
    type: z.literal('approval_request'),
    approval: approvalRequestSchema,
  }),
  baseEvent.extend({
    type: z.literal('approval_resolved'),
    approvalId: z.string(),
    status: z.enum(['approved', 'rejected', 'expired']),
    chosenOptionId: z.string().optional(),
    feedback: z.string().optional(),
  }),
  baseEvent.extend({
    type: z.literal('user_question'),
    question: userQuestionSchema,
  }),
  baseEvent.extend({
    type: z.literal('user_question_answered'),
    questionId: z.string(),
    answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  }),
  baseEvent.extend({
    type: z.literal('subagent_event'),
    subagentId: z.string(),
    name: z.string(),
    status: z.enum(['started', 'running', 'completed', 'failed']),
    summary: z.string().optional(),
  }),
  baseEvent.extend({
    type: z.literal('plan_update'),
    items: z.array(
      z.object({
        id: z.string().optional(),
        title: z.string(),
        status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']),
      }),
    ),
  }),
  baseEvent.extend({
    type: z.literal('artifact'),
    id: z.string(),
    kind: z.enum(['image', 'markdown', 'patch', 'file']),
    name: z.string(),
    mime: z.string().optional(),
    dataBase64: z.string().optional(),
    text: z.string().optional(),
  }),
  baseEvent.extend({
    type: z.literal('terminal_data'),
    stream: z.enum(['stdout', 'stderr']).optional(),
    data: z.string(),
  }),
  baseEvent.extend({
    type: z.literal('terminal_exit'),
    code: z.number().nullable(),
    signal: z.string().nullable().optional(),
  }),
  baseEvent.extend({
    type: z.literal('status_change'),
    status: sessionStatusSchema,
    reason: z.string().optional(),
  }),
  baseEvent.extend({
    type: z.literal('usage_update'),
    usage: sessionUsageSchema,
  }),
  baseEvent.extend({
    type: z.literal('meta_update'),
    meta: sessionMetaSchema,
  }),
  baseEvent.extend({
    type: z.literal('error'),
    code: z.string().optional(),
    message: z.string(),
  }),
]);
export type TimelineEvent = z.infer<typeof timelineEventSchema>;

export const gitFileStatusSchema = z.object({
  path: z.string(),
  indexStatus: z.string(),
  worktreeStatus: z.string(),
  origPath: z.string().optional(),
});
export type GitFileStatus = z.infer<typeof gitFileStatusSchema>;

export const gitStatusSchema = z.object({
  isRepo: z.boolean(),
  root: z.string().optional(),
  branch: z.string().nullable(),
  upstream: z.string().nullable().optional(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  files: z.array(gitFileStatusSchema),
  clean: z.boolean(),
});
export type GitStatus = z.infer<typeof gitStatusSchema>;

export const gitDiffFileSchema = z.object({
  path: z.string(),
  staged: z.boolean(),
  patch: z.string(),
  truncated: z.boolean().optional(),
});
export type GitDiffFile = z.infer<typeof gitDiffFileSchema>;

export const fileTreeEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'dir']),
  size: z.number().optional(),
});
export type FileTreeEntry = z.infer<typeof fileTreeEntrySchema>;

export const cloudRepoSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  defaultBranch: z.string(),
  hasToken: z.boolean(),
  createdAt: z.string(),
});
export type CloudRepo = z.infer<typeof cloudRepoSchema>;

export const cloudWorkspaceSchema = z.object({
  id: z.string(),
  repoId: z.string(),
  repoName: z.string(),
  branch: z.string(),
  baseBranch: z.string(),
  path: z.string(),
  containerId: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type CloudWorkspace = z.infer<typeof cloudWorkspaceSchema>;
