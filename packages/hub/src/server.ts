import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import {
  approvalDecisionSchema,
  cloudRepoCreateSchema,
  cloudWorkspaceSpawnSchema,
  createSessionInputSchema,
  gitCommitInputSchema,
  gitCreatePrInputSchema,
  gitPushInputSchema,
  promptInputSchema,
  setConfigInputSchema,
  syncRequestSchema,
  terminalInputSchema,
  terminalResizeSchema,
  terminalSignalSchema,
  trimSyncResponseToBudget,
  type SessionInfo,
  type SummaryResponse,
  type SyncResponse,
} from '@cortex/protocol';
import { HubDatabase } from './db.js';
import { EventBus } from './event-bus.js';
import { NodeRpcError, WsGateway } from './ws-gateway.js';

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number = 1024 * 1024): Promise<unknown> {
  const len = Number(req.headers['content-length'] ?? 0);
  if (len > maxBytes) throw new HttpError(413, 'too_large', 'Anfrage ist zu groß');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > maxBytes) throw new HttpError(413, 'too_large', 'Anfrage ist zu groß');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'bad_json', 'Ungültiges JSON');
  }
}

function parseBody<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new HttpError(400, 'validation_error', r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  return r.data;
}

const createPairSchema = z.object({
  nodeName: z.string().max(80).optional(),
  ttlMs: z.number().int().min(10_000).max(3_600_000).optional(),
});

const claimPairSchema = z.object({
  code: z.string().min(4).max(64),
  name: z.string().max(80).optional(),
  kind: z.enum(['onprem', 'cloud', 'bridge']).optional(),
  os: z.string().max(64).optional(),
  hostname: z.string().max(120).optional(),
  allowedRoots: z.array(z.string()).max(32).optional(),
});

const pinSchema = z.object({ pinned: z.boolean() });
const slashSchema = z.object({ command: z.string().min(1).max(2000) });
const answerQuestionSchema = z.object({
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
});
const terminalOpenSchema = z.object({
  cwd: z.string().optional(),
  cols: z.number().int().min(20).max(400).default(120),
  rows: z.number().int().min(5).max(200).default(32),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
});
const workspaceFilesSchema = z.object({
  cwd: z.string().min(1),
  subpath: z.string().optional(),
  depth: z.number().int().min(1).max(6).optional(),
});
const workspaceReadSchema = z.object({
  cwd: z.string().min(1),
  path: z.string().min(1),
});
const gitCwdSchema = z.object({ cwd: z.string().min(1) });
const gitDiffSchema = z.object({ cwd: z.string().min(1), path: z.string().optional(), staged: z.boolean().optional() });
const gitPathsSchema = z.object({ cwd: z.string().min(1), paths: z.array(z.string().min(1)).min(1) });
const gitCheckoutSchema = z.object({ cwd: z.string().min(1), branch: z.string().min(1), create: z.boolean().optional() });

export interface HubServerOptions {
  dataDir: string | ':memory:';
  host?: string;
  port?: number;
  bootstrapToken?: string;
  masterKey?: string;
}

export interface HubServer {
  db: HubDatabase;
  bus: EventBus;
  gateway: WsGateway;
  server: http.Server;
  bootstrapToken: string | null;
  start(): Promise<{ port: number; host: string; wsUrl: string; httpUrl: string }>;
  close(): Promise<void>;
  address(): AddressInfo | null;
}

export function createHubServer(opts: HubServerOptions): HubServer {
  const db = new HubDatabase(opts.dataDir, { bootstrapToken: opts.bootstrapToken, masterKey: opts.masterKey });
  const bus = new EventBus();
  const gateway = new WsGateway(db, bus);
  const host = opts.host ?? '0.0.0.0';
  const port = opts.port ?? 8787;

  const authenticateUi = (req: http.IncomingMessage): string => {
    const header = req.headers.authorization ?? '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const rec = db.verifyToken(bearer, 'ui');
    if (!rec) throw new HttpError(401, 'unauthorized', 'Ungültiges oder fehlendes Cortex-Token');
    const amnesiaUser = typeof req.headers['x-cortex-amnesia-user'] === 'string' ? req.headers['x-cortex-amnesia-user'] : undefined;
    return db.resolveUiUser(rec, amnesiaUser);
  };

  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const p = url.pathname;
      const m = req.method ?? 'GET';

      if (m === 'GET' && p === '/api/v1/health') {
        return sendJson(res, 200, { ok: true, service: 'cortex-hub', time: new Date().toISOString() });
      }

      if (m === 'POST' && p === '/api/v1/pair/claim') {
        const body = parseBody(claimPairSchema, await readJsonBody(req));
        const claimed = db.claimPairingCode(body.code, body);
        if (!claimed) throw new HttpError(400, 'invalid_code', 'Pairing-Code ist ungültig, abgelaufen oder bereits verwendet');
        bus.publish(claimed.userId, true);
        return sendJson(res, 200, { nodeId: claimed.nodeId, nodeToken: claimed.nodeToken, name: claimed.name });
      }

      const userId = authenticateUi(req);

      if (m === 'GET' && p === '/api/v1/summary') {
        const nodes = db.listNodes(userId);
        const sessions = db.listSessions(userId);
        const approvals = db.pendingApprovals(userId);
        const questions = db.pendingQuestions(userId);
        const onlineNodes = nodes.filter((n) => n.online).length;
        const runningSessions = sessions.filter((s) => s.status === 'running').length;
        const totalPending = approvals.length + questions.length;
        const msg =
          totalPending > 0
            ? `${onlineNodes} Rechner online · ${runningSessions} aktiv · ${totalPending} Freigabe(n) offen`
            : `${onlineNodes} Rechner online · ${runningSessions} aktiv`;
        const summary: SummaryResponse = {
          onlineNodes,
          totalNodes: nodes.length,
          runningSessions,
          totalSessions: sessions.length,
          pendingApprovals: approvals.length,
          pendingQuestions: questions.length,
          message: msg,
          navigate: totalPending > 0 ? 'approvals' : '',
        };
        return sendJson(res, 200, summary);
      }

      if (m === 'POST' && p === '/api/v1/sync') {
        const body = parseBody(syncRequestSchema, await readJsonBody(req));
        const vBefore = bus.versionOf(userId);
        let batch = db.eventsSince(userId, body.cursor, body.limit, body.activeSessionId);
        if (batch.events.length === 0 && body.waitMs > 0) {
          await bus.waitForChange(userId, vBefore, body.waitMs, controller.signal);
          if (controller.signal.aborted) return;
          batch = db.eventsSince(userId, body.cursor, body.limit, body.activeSessionId);
        }
        const rawSync: SyncResponse = {
          cursor: batch.nextCursor,
          hasMore: batch.hasMore,
          serverTime: new Date().toISOString(),
          nodes: db.listNodes(userId),
          sessions: db.listSessions(userId),
          pendingApprovals: db.pendingApprovals(userId),
          pendingQuestions: db.pendingQuestions(userId),
          events: batch.events,
          notifications: db.recentNotifications(userId, 10),
        };
        return sendJson(res, 200, trimSyncResponseToBudget(rawSync));
      }

      if (m === 'POST' && p === '/api/v1/pair/create') {
        const body = parseBody(createPairSchema, await readJsonBody(req));
        const created = db.createPairingCode(userId, body.nodeName, body.ttlMs);
        return sendJson(res, 200, created);
      }

      /* ---------------- Sessions ---------------- */

      if (m === 'POST' && p === '/api/v1/sessions') {
        const body = parseBody(createSessionInputSchema, await readJsonBody(req));
        const node = db.getNode(userId, body.nodeId);
        if (!node) throw new HttpError(404, 'node_not_found', 'Rechner nicht gefunden');
        const result = await gateway.callNode<{ session: SessionInfo }>(node.id, 'session.create', body, 12_000);
        if (result?.session) {
          db.upsertSession(userId, { ...result.session, nodeId: node.id });
          bus.publish(userId, true);
        }
        return sendJson(res, 200, result);
      }

      const sessionMatch = /^\/api\/v1\/sessions\/([^/]+)(?:\/([a-z0-9/_-]+))?$/.exec(p);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const sub = sessionMatch[2] ?? '';
        const session = db.getSession(userId, sessionId);
        if (!session) throw new HttpError(404, 'session_not_found', 'Session nicht gefunden');

        if (m === 'GET' && sub === 'history') {
          const beforeSeq = url.searchParams.get('beforeSeq') ? Number(url.searchParams.get('beforeSeq')) : undefined;
          const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined;
          return sendJson(res, 200, db.sessionHistory(userId, sessionId, { beforeSeq, limit }));
        }

        if (m === 'POST' && sub === 'resume') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = await gateway.callNode<{ session: SessionInfo }>(session.nodeId, 'session.resume', {
            sessionId: session.id,
            externalSessionId: session.externalSessionId ?? undefined,
            harness: session.harness,
            cwd: session.cwd,
            config: body?.config ?? session.config,
          });
          if (result?.session) {
            db.upsertSession(userId, { ...result.session, nodeId: session.nodeId });
            bus.publish(userId, true);
          }
          return sendJson(res, 200, result);
        }

        if (m === 'POST' && sub === 'fork') {
          const body = (await readJsonBody(req)) as { title?: string };
          const result = await gateway.callNode<{ session: SessionInfo }>(session.nodeId, 'session.fork', {
            sessionId: session.id,
            title: body?.title,
          });
          if (result?.session) {
            db.upsertSession(userId, { ...result.session, nodeId: session.nodeId });
            bus.publish(userId, true);
          }
          return sendJson(res, 200, result);
        }

        if (m === 'POST' && sub === 'prompt') {
          const body = parseBody(promptInputSchema, await readJsonBody(req));
          const result = await gateway.callNode(session.nodeId, 'session.prompt', { sessionId: session.id, ...body });
          return sendJson(res, 200, result ?? { ok: true });
        }

        if (m === 'POST' && sub === 'steer') {
          const body = parseBody(promptInputSchema, await readJsonBody(req));
          const result = await gateway.callNode(session.nodeId, 'session.prompt', {
            sessionId: session.id,
            text: body.text,
            attachments: body.attachments,
            mode: 'steer',
          });
          return sendJson(res, 200, result ?? { ok: true });
        }

        if (m === 'POST' && sub === 'interrupt') {
          const result = await gateway.callNode(session.nodeId, 'session.interrupt', { sessionId: session.id });
          return sendJson(res, 200, result ?? { ok: true });
        }

        if (m === 'POST' && sub === 'config') {
          const body = parseBody(setConfigInputSchema, await readJsonBody(req));
          const result = await gateway.callNode(session.nodeId, 'session.set_config', { sessionId: session.id, config: body });
          return sendJson(res, 200, result ?? { ok: true });
        }

        if (m === 'POST' && sub === 'slash') {
          const body = parseBody(slashSchema, await readJsonBody(req));
          const result = await gateway.callNode(session.nodeId, 'session.slash', { sessionId: session.id, command: body.command });
          return sendJson(res, 200, result ?? { ok: true });
        }

        if (m === 'POST' && sub === 'pin') {
          const body = parseBody(pinSchema, await readJsonBody(req));
          db.setSessionPinned(userId, session.id, body.pinned);
          bus.publish(userId, true);
          return sendJson(res, 200, { ok: true, pinned: body.pinned });
        }

        if (m === 'POST' && sub === 'close') {
          if (gateway.isOnline(session.nodeId)) {
            await gateway.callNode(session.nodeId, 'session.close', { sessionId: session.id }).catch(() => undefined);
          }
          db.deleteSession(userId, session.id);
          bus.publish(userId, true);
          return sendJson(res, 200, { ok: true });
        }

        if (m === 'POST' && sub === 'terminal/open') {
          const body = parseBody(terminalOpenSchema, await readJsonBody(req));
          const result = await gateway.callNode(session.nodeId, 'terminal.open', { sessionId: session.id, cwd: body.cwd ?? session.cwd, ...body });
          db.upsertSession(userId, { ...session, hasTerminal: true, updatedAt: new Date().toISOString() });
          bus.publish(userId, true);
          return sendJson(res, 200, result ?? { ok: true });
        }
        if (m === 'POST' && sub === 'terminal/input') {
          const body = parseBody(terminalInputSchema, await readJsonBody(req));
          const result = await gateway.callNode(session.nodeId, 'terminal.input', { sessionId: session.id, data: body.data });
          return sendJson(res, 200, result ?? { ok: true });
        }
        if (m === 'POST' && sub === 'terminal/resize') {
          const body = parseBody(terminalResizeSchema, await readJsonBody(req));
          const result = await gateway.callNode(session.nodeId, 'terminal.resize', { sessionId: session.id, ...body });
          return sendJson(res, 200, result ?? { ok: true });
        }
        if (m === 'POST' && sub === 'terminal/signal') {
          const body = parseBody(terminalSignalSchema, await readJsonBody(req));
          const result = await gateway.callNode(session.nodeId, 'terminal.signal', { sessionId: session.id, signal: body.signal });
          return sendJson(res, 200, result ?? { ok: true });
        }
        if (m === 'POST' && sub === 'terminal/close') {
          const result = await gateway.callNode(session.nodeId, 'terminal.close', { sessionId: session.id });
          return sendJson(res, 200, result ?? { ok: true });
        }
      }

      /* ---------------- Approvals & Questions ---------------- */

      const approvalMatch = /^\/api\/v1\/approvals\/([^/]+)\/decide$/.exec(p);
      if (m === 'POST' && approvalMatch) {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const approval = db.getApproval(userId, approvalId);
        if (!approval) throw new HttpError(404, 'approval_not_found', 'Freigabe-Anfrage nicht gefunden');
        const decision = parseBody(approvalDecisionSchema, await readJsonBody(req));
        await gateway.callNode(approval.nodeId, 'session.approve', {
          sessionId: approval.sessionId,
          approvalId,
          decision,
        });
        const updated = db.resolveApprovalLocal(userId, approvalId, decision);
        bus.publish(userId, true);
        return sendJson(res, 200, { ok: true, approval: updated });
      }

      const questionMatch = /^\/api\/v1\/questions\/([^/]+)\/answer$/.exec(p);
      if (m === 'POST' && questionMatch) {
        const questionId = decodeURIComponent(questionMatch[1]);
        const question = db.getQuestion(userId, questionId);
        if (!question) throw new HttpError(404, 'question_not_found', 'Rückfrage nicht gefunden');
        const body = parseBody(answerQuestionSchema, await readJsonBody(req));
        await gateway.callNode(question.nodeId, 'session.answer_question', {
          sessionId: question.sessionId,
          questionId,
          answers: body.answers,
        });
        const updated = db.answerQuestionLocal(userId, questionId, body.answers);
        bus.publish(userId, true);
        return sendJson(res, 200, { ok: true, question: updated });
      }

      /* ---------------- Node Workspace, Files & Git ---------------- */

      const nodeMatch = /^\/api\/v1\/nodes\/([^/]+)(?:\/([a-z0-9/_-]+))?$/.exec(p);
      if (nodeMatch) {
        const nodeId = decodeURIComponent(nodeMatch[1]);
        const sub = nodeMatch[2] ?? '';
        const node = db.getNode(userId, nodeId);
        if (!node) throw new HttpError(404, 'node_not_found', 'Rechner nicht gefunden');

        if (m === 'DELETE' && sub === '') {
          db.deleteNode(userId, nodeId);
          bus.publish(userId, true);
          return sendJson(res, 200, { ok: true });
        }

        if (m === 'POST' && sub === 'workspace/roots') {
          return sendJson(res, 200, await gateway.callNode(nodeId, 'workspace.roots', {}));
        }
        if (m === 'POST' && sub === 'workspace/files') {
          const body = parseBody(workspaceFilesSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'workspace.files', body));
        }
        if (m === 'POST' && sub === 'workspace/read') {
          const body = parseBody(workspaceReadSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'workspace.read', body));
        }
        if (m === 'POST' && sub === 'git/status') {
          const body = parseBody(gitCwdSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.status', body));
        }
        if (m === 'POST' && sub === 'git/diff') {
          const body = parseBody(gitDiffSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.diff', body));
        }
        if (m === 'POST' && sub === 'git/stage') {
          const body = parseBody(gitPathsSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.stage', body));
        }
        if (m === 'POST' && sub === 'git/unstage') {
          const body = parseBody(gitPathsSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.unstage', body));
        }
        if (m === 'POST' && sub === 'git/revert') {
          const body = parseBody(gitPathsSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.revert', body));
        }
        if (m === 'POST' && sub === 'git/commit') {
          const body = parseBody(gitCommitInputSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.commit', body));
        }
        if (m === 'POST' && sub === 'git/push') {
          const body = parseBody(gitPushInputSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.push', body));
        }
        if (m === 'POST' && sub === 'git/branches') {
          const body = parseBody(gitCwdSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.branches', body));
        }
        if (m === 'POST' && sub === 'git/checkout') {
          const body = parseBody(gitCheckoutSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.checkout', body));
        }
        if (m === 'POST' && sub === 'git/pr') {
          const body = parseBody(gitCreatePrInputSchema, await readJsonBody(req));
          return sendJson(res, 200, await gateway.callNode(nodeId, 'git.pr', body));
        }
      }

      /* ---------------- Cloud Git Repos & Workspaces ---------------- */

      if (m === 'GET' && p === '/api/v1/cloud/repos') {
        return sendJson(res, 200, { repos: db.listCloudRepos(userId) });
      }
      if (m === 'POST' && p === '/api/v1/cloud/repos') {
        const body = parseBody(cloudRepoCreateSchema, await readJsonBody(req));
        const repo = db.addCloudRepo(userId, body);
        return sendJson(res, 200, { repo });
      }
      const cloudRepoDel = /^\/api\/v1\/cloud\/repos\/([^/]+)$/.exec(p);
      if (m === 'DELETE' && cloudRepoDel) {
        const ok = db.deleteCloudRepo(userId, decodeURIComponent(cloudRepoDel[1]));
        if (!ok) throw new HttpError(404, 'repo_not_found', 'Repository nicht gefunden');
        return sendJson(res, 200, { ok: true });
      }
      if (m === 'POST' && p === '/api/v1/cloud/workspaces') {
        const body = parseBody(cloudWorkspaceSpawnSchema, await readJsonBody(req));
        const repo = db.getCloudRepoWithToken(userId, body.repoId);
        if (!repo) throw new HttpError(404, 'repo_not_found', 'Cloud-Repository nicht gefunden');
        const cloudNode = db.listNodes(userId).find((n) => n.kind === 'cloud' && n.online);
        if (!cloudNode) {
          throw new HttpError(503, 'no_cloud_worker', 'Kein Cloud-Git-Worker verbunden. Starte das Cloud-Worker-Profil oder verbinde eine Cloud-VM.');
        }
        const slug = repo.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'task';
        const branch = body.branch?.trim() || `cortex/${slug}-${Math.random().toString(36).slice(2, 7)}`;
        const workspaceId = `cw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const result = await gateway.callNode<{ session?: SessionInfo; workspace?: unknown }>(
          cloudNode.id,
          'cloud.create_workspace',
          {
            workspaceId,
            repoId: repo.id,
            repoName: repo.name,
            repoUrl: repo.url,
            token: repo.token,
            baseBranch: body.baseBranch?.trim() || repo.defaultBranch,
            branch,
            harness: body.harness,
            prompt: body.prompt,
            title: body.title,
            config: body.config,
            useContainer: body.useContainer,
          },
          12_000,
        );
        if (result?.session) {
          db.upsertSession(userId, { ...result.session, nodeId: cloudNode.id, cloudRepoId: repo.id });
          bus.publish(userId, true);
        }
        return sendJson(res, 200, result);
      }

      throw new HttpError(404, 'not_found', 'Endpunkt nicht gefunden');
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof HttpError || err instanceof NodeRpcError) {
        return sendJson(res, err.status, { error: err.message, code: err.code });
      }
      return sendJson(res, 500, { error: err instanceof Error ? err.message : 'Interner Serverfehler', code: 'internal_error' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    gateway.handleUpgrade(req, socket, head);
  });

  return {
    db,
    bus,
    gateway,
    server,
    bootstrapToken: db.bootstrapToken,
    address() {
      const addr = server.address();
      return typeof addr === 'object' ? addr : null;
    },
    start() {
      db.markAllNodesOffline();
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address() as AddressInfo;
          const displayHost = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address;
          resolve({
            port: addr.port,
            host: addr.address,
            httpUrl: `http://${displayHost}:${addr.port}`,
            wsUrl: `ws://${displayHost}:${addr.port}/ws/node`,
          });
        });
      });
    },
    async close() {
      bus.closeAll();
      gateway.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      db.close();
    },
  };
}
