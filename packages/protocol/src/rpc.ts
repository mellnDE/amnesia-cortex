import { z } from 'zod';
import {
  approvalDecisionSchema,
  attachmentSchema,
  effortLevelSchema,
  harnessKindSchema,
  nodeCapabilitiesSchema,
  nodeInfoSchema,
  nodeKindSchema,
  sessionConfigSchema,
  sessionInfoSchema,
  timelineEventSchema,
  approvalRequestSchema,
  userQuestionSchema,
} from './types.js';

export const createSessionInputSchema = z.object({
  nodeId: z.string().min(1),
  harness: harnessKindSchema,
  cwd: z.string().min(1),
  title: z.string().max(160).optional(),
  prompt: z.string().max(200_000).optional(),
  attachments: z.array(attachmentSchema).max(20).optional(),
  config: sessionConfigSchema.optional(),
  externalSessionId: z.string().optional(),
  forkFromSessionId: z.string().optional(),
  cols: z.number().int().min(20).max(400).optional(),
  rows: z.number().int().min(5).max(200).optional(),
  cloudRepoId: z.string().optional(),
});
export type CreateSessionInput = z.infer<typeof createSessionInputSchema>;

export const promptInputSchema = z.object({
  text: z.string().min(1).max(200_000),
  attachments: z.array(attachmentSchema).max(20).optional(),
  mode: z.enum(['prompt', 'steer', 'queue']).optional(),
});
export type PromptInput = z.infer<typeof promptInputSchema>;

export const setConfigInputSchema = z.object({
  model: z.string().max(120).optional(),
  effort: effortLevelSchema.optional(),
  permissionMode: z.string().max(60).optional(),
  sandboxMode: z.string().max(60).optional(),
  approvalPolicy: z.string().max(60).optional(),
});
export type SetConfigInput = z.infer<typeof setConfigInputSchema>;

export const terminalInputSchema = z.object({
  data: z.string().max(32_768),
});

export const terminalResizeSchema = z.object({
  cols: z.number().int().min(20).max(400),
  rows: z.number().int().min(5).max(200),
});

export const terminalSignalSchema = z.object({
  signal: z.enum(['SIGINT', 'SIGTERM', 'EOF', 'SIGTSTP']),
});

export const gitCommitInputSchema = z.object({
  cwd: z.string().min(1),
  message: z.string().min(1).max(4000),
  stageAll: z.boolean().optional(),
});

export const gitPushInputSchema = z.object({
  cwd: z.string().min(1),
  remote: z.string().max(120).optional(),
  branch: z.string().max(200).optional(),
  setUpstream: z.boolean().optional(),
});

export const gitCreatePrInputSchema = z.object({
  cwd: z.string().min(1),
  title: z.string().min(1).max(256),
  body: z.string().max(32_000).optional(),
  base: z.string().max(200).optional(),
  draft: z.boolean().optional(),
});

export const cloudRepoCreateSchema = z.object({
  name: z.string().min(1).max(120),
  url: z.string().min(1).max(1000),
  defaultBranch: z.string().min(1).max(120).default('main'),
  token: z.string().max(2000).optional(),
});
export type CloudRepoCreate = z.infer<typeof cloudRepoCreateSchema>;

export const cloudWorkspaceSpawnSchema = z.object({
  repoId: z.string().min(1),
  branch: z.string().max(200).optional(),
  baseBranch: z.string().max(200).optional(),
  harness: harnessKindSchema,
  prompt: z.string().max(200_000).optional(),
  title: z.string().max(160).optional(),
  config: sessionConfigSchema.optional(),
  useContainer: z.boolean().optional(),
});
export type CloudWorkspaceSpawn = z.infer<typeof cloudWorkspaceSpawnSchema>;

export const syncRequestSchema = z.object({
  cursor: z.number().int().nonnegative().default(0),
  waitMs: z.number().int().min(0).max(9500).default(0),
  activeSessionId: z.string().optional(),
  limit: z.number().int().min(1).max(500).default(150),
});
export type SyncRequest = z.infer<typeof syncRequestSchema>;

export const notificationCandidateSchema = z.object({
  key: z.string(),
  kind: z.enum(['approval', 'question', 'completed', 'error', 'node_offline']),
  title: z.string(),
  body: z.string(),
  sessionId: z.string().optional(),
});
export type NotificationCandidate = z.infer<typeof notificationCandidateSchema>;

export const syncResponseSchema = z.object({
  cursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  serverTime: z.string(),
  nodes: z.array(nodeInfoSchema),
  sessions: z.array(sessionInfoSchema),
  pendingApprovals: z.array(approvalRequestSchema),
  pendingQuestions: z.array(userQuestionSchema),
  events: z.array(timelineEventSchema),
  notifications: z.array(notificationCandidateSchema),
});
export type SyncResponse = z.infer<typeof syncResponseSchema>;

export const summaryResponseSchema = z.object({
  onlineNodes: z.number().int().nonnegative(),
  totalNodes: z.number().int().nonnegative(),
  runningSessions: z.number().int().nonnegative(),
  totalSessions: z.number().int().nonnegative(),
  pendingApprovals: z.number().int().nonnegative(),
  pendingQuestions: z.number().int().nonnegative(),
  message: z.string(),
  navigate: z.string(),
});
export type SummaryResponse = z.infer<typeof summaryResponseSchema>;

/* ---------------- Hub <-> Node WebSocket RPC Messages ---------------- */

export const wsNodeHelloSchema = z.object({
  type: z.literal('node.hello'),
  nodeId: z.string(),
  name: z.string(),
  kind: nodeKindSchema,
  os: z.string(),
  hostname: z.string(),
  capabilities: nodeCapabilitiesSchema,
  allowedRoots: z.array(z.string()),
  tags: z.array(z.string()).optional(),
});

export const wsNodeHeartbeatSchema = z.object({
  type: z.literal('node.heartbeat'),
  capabilities: nodeCapabilitiesSchema.optional(),
});

export const wsNodeSessionsSnapshotSchema = z.object({
  type: z.literal('node.sessions_snapshot'),
  sessions: z.array(sessionInfoSchema),
});

export const wsSessionUpsertSchema = z.object({
  type: z.literal('session.upsert'),
  session: sessionInfoSchema,
});

export const wsSessionEventSchema = z.object({
  type: z.literal('session.event'),
  event: timelineEventSchema,
});

export const wsRpcResponseSchema = z.object({
  type: z.literal('rpc.response'),
  requestId: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      status: z.number().optional(),
    })
    .optional(),
});

export const wsNodeToHubSchema = z.discriminatedUnion('type', [
  wsNodeHelloSchema,
  wsNodeHeartbeatSchema,
  wsNodeSessionsSnapshotSchema,
  wsSessionUpsertSchema,
  wsSessionEventSchema,
  wsRpcResponseSchema,
]);
export type WsNodeToHub = z.infer<typeof wsNodeToHubSchema>;

export const wsRpcRequestSchema = z.object({
  type: z.literal('rpc.request'),
  requestId: z.string(),
  method: z.string(),
  params: z.unknown().optional(),
});
export type WsRpcRequest = z.infer<typeof wsRpcRequestSchema>;

export const wsHubToNodeSchema = z.discriminatedUnion('type', [
  wsRpcRequestSchema,
  z.object({
    type: z.literal('hub.ack'),
    nodeId: z.string(),
    serverTime: z.string(),
  }),
]);
export type WsHubToNode = z.infer<typeof wsHubToNodeSchema>;

export const nodeRpcMethodSchemas = {
  'session.create': createSessionInputSchema,
  'session.resume': z.object({
    sessionId: z.string().optional(),
    externalSessionId: z.string().optional(),
    harness: harnessKindSchema,
    cwd: z.string(),
    config: sessionConfigSchema.optional(),
  }),
  'session.fork': z.object({
    sessionId: z.string(),
    title: z.string().optional(),
  }),
  'session.prompt': z.object({
    sessionId: z.string(),
    text: z.string(),
    attachments: z.array(attachmentSchema).optional(),
    mode: z.enum(['prompt', 'steer', 'queue']).optional(),
  }),
  'session.interrupt': z.object({ sessionId: z.string() }),
  'session.close': z.object({ sessionId: z.string() }),
  'session.set_config': z.object({
    sessionId: z.string(),
    config: setConfigInputSchema,
  }),
  'session.slash': z.object({
    sessionId: z.string(),
    command: z.string(),
  }),
  'session.approve': z.object({
    sessionId: z.string(),
    approvalId: z.string(),
    decision: approvalDecisionSchema,
  }),
  'session.answer_question': z.object({
    sessionId: z.string(),
    questionId: z.string(),
    answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  }),
  'terminal.open': z.object({
    sessionId: z.string(),
    cwd: z.string().optional(),
    cols: z.number().int().min(20).max(400).default(120),
    rows: z.number().int().min(5).max(200).default(32),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
  }),
  'terminal.input': z.object({
    sessionId: z.string(),
    data: z.string(),
  }),
  'terminal.resize': z.object({
    sessionId: z.string(),
    cols: z.number().int().min(20).max(400),
    rows: z.number().int().min(5).max(200),
  }),
  'terminal.signal': z.object({
    sessionId: z.string(),
    signal: z.enum(['SIGINT', 'SIGTERM', 'EOF', 'SIGTSTP']),
  }),
  'terminal.close': z.object({ sessionId: z.string() }),
  'workspace.roots': z.object({}),
  'workspace.files': z.object({
    cwd: z.string(),
    subpath: z.string().optional(),
    depth: z.number().int().min(1).max(6).optional(),
  }),
  'workspace.read': z.object({
    cwd: z.string(),
    path: z.string(),
  }),
  'git.status': z.object({ cwd: z.string() }),
  'git.diff': z.object({
    cwd: z.string(),
    path: z.string().optional(),
    staged: z.boolean().optional(),
  }),
  'git.stage': z.object({ cwd: z.string(), paths: z.array(z.string()).min(1) }),
  'git.unstage': z.object({ cwd: z.string(), paths: z.array(z.string()).min(1) }),
  'git.revert': z.object({ cwd: z.string(), paths: z.array(z.string()).min(1) }),
  'git.commit': gitCommitInputSchema,
  'git.push': gitPushInputSchema,
  'git.branches': z.object({ cwd: z.string() }),
  'git.checkout': z.object({
    cwd: z.string(),
    branch: z.string().min(1),
    create: z.boolean().optional(),
  }),
  'git.pr': gitCreatePrInputSchema,
  'cloud.create_workspace': z.object({
    workspaceId: z.string(),
    repoId: z.string(),
    repoName: z.string(),
    repoUrl: z.string(),
    token: z.string().optional(),
    baseBranch: z.string(),
    branch: z.string(),
    harness: harnessKindSchema,
    prompt: z.string().optional(),
    title: z.string().optional(),
    config: sessionConfigSchema.optional(),
    useContainer: z.boolean().optional(),
  }),
  'cloud.delete_workspace': z.object({
    workspaceId: z.string(),
  }),
} as const;
