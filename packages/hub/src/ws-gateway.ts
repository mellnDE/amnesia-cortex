import crypto from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { wsNodeToHubSchema, type WsHubToNode } from '@cortex/protocol';
import type { HubDatabase } from './db.js';
import type { EventBus } from './event-bus.js';

export class NodeRpcError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ConnectedNode {
  nodeId: string;
  userId: string;
  ws: WebSocket;
  pending: Map<string, PendingRpc>;
  alive: boolean;
}

const URGENT_EVENT_TYPES = new Set([
  'approval_request',
  'approval_resolved',
  'user_question',
  'user_question_answered',
  'status_change',
  'error',
  'assistant_message',
  'user_message',
]);

export class WsGateway {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(
    private readonly db: HubDatabase,
    private readonly bus: EventBus,
  ) {
    this.heartbeatTimer = setInterval(() => {
      for (const [nodeId, conn] of this.nodes) {
        if (!conn.alive) {
          conn.ws.terminate();
          this.handleDisconnect(nodeId, conn);
          continue;
        }
        conn.alive = false;
        if (conn.ws.readyState === conn.ws.OPEN) {
          conn.ws.ping();
        }
      }
    }, 20_000);
    this.heartbeatTimer.unref();
  }

  isOnline(nodeId: string): boolean {
    const conn = this.nodes.get(nodeId);
    return !!conn && conn.ws.readyState === conn.ws.OPEN;
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws/node') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = this.db.verifyToken(bearer, 'node');
    if (!token || !token.nodeId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const nodeId = token.nodeId!;
      const prev = this.nodes.get(nodeId);
      if (prev) {
        prev.ws.close(4001, 'Replaced by newer connection');
        this.rejectPending(prev, new NodeRpcError(503, 'node_reconnected', 'Node-Verbindung ersetzt'));
      }
      const conn: ConnectedNode = {
        nodeId,
        userId: token.userId,
        ws,
        pending: new Map(),
        alive: true,
      };
      this.nodes.set(nodeId, conn);
      this.db.touchNode(nodeId, true);
      this.bus.publish(token.userId, true);

      const ack: WsHubToNode = { type: 'hub.ack', nodeId, serverTime: new Date().toISOString() };
      ws.send(JSON.stringify(ack));

      ws.on('pong', () => {
        conn.alive = true;
      });
      ws.on('message', (data) => {
        conn.alive = true;
        this.handleMessage(conn, data.toString('utf8'));
      });
      ws.on('close', () => this.handleDisconnect(nodeId, conn));
      ws.on('error', () => this.handleDisconnect(nodeId, conn));
    });
  }

  private handleDisconnect(nodeId: string, conn: ConnectedNode) {
    if (this.nodes.get(nodeId) !== conn) return;
    this.nodes.delete(nodeId);
    this.db.touchNode(nodeId, false);
    const node = this.db.getNode(conn.userId, nodeId);
    if (node) {
      this.db.addNotification(conn.userId, `offline:${nodeId}:${Date.now()}`, 'node_offline', `Node offline: ${node.name}`, 'Verbindung zum Rechner unterbrochen');
    }
    this.rejectPending(conn, new NodeRpcError(503, 'node_offline', 'Rechner ist nicht verbunden'));
    this.bus.publish(conn.userId, true);
  }

  private rejectPending(conn: ConnectedNode, err: Error) {
    for (const p of conn.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    conn.pending.clear();
  }

  private handleMessage(conn: ConnectedNode, raw: string) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = wsNodeToHubSchema.safeParse(json);
    if (!parsed.success) return;
    const msg = parsed.data;

    switch (msg.type) {
      case 'node.hello': {
        this.db.upsertNodeHello(conn.userId, conn.nodeId, {
          name: msg.name,
          kind: msg.kind,
          os: msg.os,
          hostname: msg.hostname,
          capabilities: msg.capabilities,
          allowedRoots: msg.allowedRoots,
          tags: msg.tags,
        });
        this.bus.publish(conn.userId, true);
        break;
      }
      case 'node.heartbeat': {
        this.db.touchNode(conn.nodeId, true, msg.capabilities);
        break;
      }
      case 'node.sessions_snapshot': {
        const normalized = msg.sessions.map((s) => ({ ...s, nodeId: conn.nodeId }));
        this.db.replaceDiscoveredSessions(conn.userId, conn.nodeId, normalized);
        this.bus.publish(conn.userId, false, 100);
        break;
      }
      case 'session.upsert': {
        this.db.upsertSession(conn.userId, { ...msg.session, nodeId: conn.nodeId });
        this.bus.publish(conn.userId, true);
        break;
      }
      case 'session.event': {
        this.db.appendEvent(conn.userId, msg.event);
        this.bus.publish(conn.userId, URGENT_EVENT_TYPES.has(msg.event.type));
        break;
      }
      case 'rpc.response': {
        const p = conn.pending.get(msg.requestId);
        if (!p) return;
        conn.pending.delete(msg.requestId);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new NodeRpcError(msg.error?.status ?? 502, msg.error?.code ?? 'node_error', msg.error?.message ?? 'Fehler am Node'));
        break;
      }
    }
  }

  callNode<T = unknown>(nodeId: string, method: string, params: unknown, timeoutMs: number = 11_000): Promise<T> {
    const conn = this.nodes.get(nodeId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      return Promise.reject(new NodeRpcError(503, 'node_offline', 'Der ausgewählte Rechner ist derzeit offline'));
    }
    const requestId = crypto.randomUUID();
    const payload: WsHubToNode = { type: 'rpc.request', requestId, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(requestId);
        reject(new NodeRpcError(504, 'node_timeout', `Zeitüberschreitung beim Node-Aufruf (${method})`));
      }, timeoutMs);
      timer.unref();
      conn.pending.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      conn.ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer);
          conn.pending.delete(requestId);
          reject(new NodeRpcError(503, 'node_send_failed', err.message));
        }
      });
    });
  }

  close() {
    clearInterval(this.heartbeatTimer);
    for (const conn of this.nodes.values()) {
      this.rejectPending(conn, new NodeRpcError(503, 'hub_closing', 'Hub wird beendet'));
      conn.ws.close(1001, 'Hub shutting down');
    }
    this.nodes.clear();
    this.wss.close();
  }
}
