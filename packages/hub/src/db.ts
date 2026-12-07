import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type ApprovalDecision,
  type ApprovalRequest,
  type CloudRepo,
  type NodeCapabilities,
  type NodeInfo,
  type NodeKind,
  type NotificationCandidate,
  type SessionInfo,
  type TimelineEvent,
  type UserQuestion,
} from '@cortex/protocol';

function plain<T extends Record<string, unknown>>(row: unknown): T | undefined {
  if (!row || typeof row !== 'object') return undefined;
  return Object.assign({}, row) as T;
}

function plainAll<T extends Record<string, unknown>>(rows: unknown[]): T[] {
  return rows.map((r) => Object.assign({}, r) as T);
}

export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

function safeEqualHex(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function loadOrCreateMasterKey(dataDir: string | ':memory:', overrideHex?: string): Buffer {
  if (overrideHex) {
    const buf = /^[0-9a-f]{64}$/i.test(overrideHex.trim())
      ? Buffer.from(overrideHex.trim(), 'hex')
      : crypto.createHash('sha256').update(overrideHex, 'utf8').digest();
    return buf;
  }
  if (dataDir === ':memory:') {
    return crypto.randomBytes(32);
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(dataDir, 'master.key');
  if (fs.existsSync(keyFile)) {
    const raw = fs.readFileSync(keyFile, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

export interface TokenRecord {
  id: string;
  userId: string;
  scope: 'ui' | 'node';
  nodeId: string | null;
  sharedBootstrap: boolean;
}

export class HubDatabase {
  readonly db: DatabaseSync;
  private readonly masterKey: Buffer;
  readonly bootstrapToken: string | null;

  constructor(
    readonly dataDir: string | ':memory:',
    opts: { bootstrapToken?: string; masterKey?: string } = {},
  ) {
    const dbPath = dataDir === ':memory:' ? ':memory:' : path.join(dataDir, 'cortex-hub.db');
    if (dataDir !== ':memory:') fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.masterKey = loadOrCreateMasterKey(dataDir, opts.masterKey ?? process.env.HUB_MASTER_KEY);
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
    this.bootstrapToken = this.ensureBootstrapToken(opts.bootstrapToken ?? process.env.HUB_BOOTSTRAP_TOKEN);
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        amnesia_opaque_id TEXT UNIQUE,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('ui', 'node')),
        token_hash TEXT UNIQUE NOT NULL,
        node_id TEXT,
        shared_bootstrap INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        node_name TEXT,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        os TEXT NOT NULL,
        hostname TEXT NOT NULL,
        online INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        allowed_roots_json TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_nodes_user ON nodes(user_id);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        origin TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        git_branch TEXT,
        config_json TEXT,
        meta_json TEXT,
        external_session_id TEXT,
        transcript_path TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        has_terminal INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT,
        preview_text TEXT,
        cloud_repo_id TEXT,
        pr_url TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user_updated ON sessions(user_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        event_id TEXT,
        type TEXT NOT NULL,
        ts TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_user_seq ON session_events(user_id, seq);
      CREATE INDEX IF NOT EXISTS idx_events_session_seq ON session_events(session_id, seq);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_user_status ON approvals(user_id, status);

      CREATE TABLE IF NOT EXISTS questions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        answered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_questions_user_status ON questions(user_id, status);

      CREATE TABLE IF NOT EXISTS cloud_repos (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        default_branch TEXT NOT NULL,
        token_enc TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS notifications (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        session_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_user_seq ON notifications(user_id, seq);
    `);
  }

  private ensureBootstrapToken(configured?: string): string | null {
    const existing = this.db.prepare("SELECT id FROM api_tokens WHERE scope = 'ui' AND revoked_at IS NULL LIMIT 1").get();
    const ts = new Date().toISOString();
    this.db
      .prepare('INSERT OR IGNORE INTO users (id, amnesia_opaque_id, label, created_at) VALUES (?, NULL, ?, ?)')
      .run('u_root', 'Bootstrap Root', ts);

    if (configured && configured.trim().length >= 16) {
      const token = configured.trim();
      const hash = hashSecret(token);
      const found = this.db.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').get(hash);
      if (!found) {
        this.db
          .prepare(
            'INSERT INTO api_tokens (id, user_id, scope, token_hash, node_id, shared_bootstrap, label, created_at) VALUES (?, ?, ?, ?, NULL, 1, ?, ?)',
          )
          .run(`tok_${crypto.randomBytes(8).toString('hex')}`, 'u_root', 'ui', hash, 'Configured Bootstrap Token', ts);
      }
      return token;
    }

    if (existing) {
      return null;
    }

    const generated = `ctx_ui_${crypto.randomBytes(24).toString('base64url')}`;
    this.db
      .prepare(
        'INSERT INTO api_tokens (id, user_id, scope, token_hash, node_id, shared_bootstrap, label, created_at) VALUES (?, ?, ?, ?, NULL, 1, ?, ?)',
      )
      .run(`tok_${crypto.randomBytes(8).toString('hex')}`, 'u_root', 'ui', hashSecret(generated), 'Initial Bootstrap Token', ts);
    return generated;
  }

  encryptSecret(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}.${tag.toString('hex')}.${enc.toString('hex')}`;
  }

  decryptSecret(ciphertext: string): string {
    const [ivHex, tagHex, encHex] = ciphertext.split('.');
    if (!ivHex || !tagHex || !encHex) throw new Error('Invalid encrypted secret');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.masterKey, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
  }

  createUserToken(userId: string, label: string, opts: { sharedBootstrap?: boolean } = {}): string {
    const ts = new Date().toISOString();
    this.db
      .prepare('INSERT OR IGNORE INTO users (id, amnesia_opaque_id, label, created_at) VALUES (?, NULL, ?, ?)')
      .run(userId, label, ts);
    const token = `ctx_ui_${crypto.randomBytes(24).toString('base64url')}`;
    this.db
      .prepare(
        'INSERT INTO api_tokens (id, user_id, scope, token_hash, node_id, shared_bootstrap, label, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)',
      )
      .run(`tok_${crypto.randomBytes(8).toString('hex')}`, userId, 'ui', hashSecret(token), opts.sharedBootstrap ? 1 : 0, label, ts);
    return token;
  }

  verifyToken(rawToken: string, scope: 'ui' | 'node'): TokenRecord | null {
    if (!rawToken || rawToken.length < 12) return null;
    const candidateHash = hashSecret(rawToken.trim());
    const row = plain<{
      id: string;
      user_id: string;
      scope: 'ui' | 'node';
      token_hash: string;
      node_id: string | null;
      shared_bootstrap: number;
    }>(
      this.db
        .prepare('SELECT id, user_id, scope, token_hash, node_id, shared_bootstrap FROM api_tokens WHERE token_hash = ? AND scope = ? AND revoked_at IS NULL')
        .get(candidateHash, scope),
    );
    if (!row || !safeEqualHex(row.token_hash, candidateHash)) return null;
    return {
      id: row.id,
      userId: row.user_id,
      scope: row.scope,
      nodeId: row.node_id,
      sharedBootstrap: row.shared_bootstrap === 1,
    };
  }

  /**
   * Resolves a UI request token + optional Amnesia opaque user ID to a strictly isolated Cortex user ID.
   * When using the shared bootstrap token, each Amnesia user (`X-Cortex-Amnesia-User`) gets their own isolated tenant.
   */
  resolveUiUser(token: TokenRecord, amnesiaOpaqueId?: string | null): string {
    const cleanOpaque = amnesiaOpaqueId?.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
    if (!token.sharedBootstrap || !cleanOpaque) return token.userId;
    const scopedId = `amnesia_${crypto.createHash('sha256').update(`${token.userId}:${cleanOpaque}`).digest('hex').slice(0, 20)}`;
    const ts = new Date().toISOString();
    this.db
      .prepare('INSERT OR IGNORE INTO users (id, amnesia_opaque_id, label, created_at) VALUES (?, ?, ?, ?)')
      .run(scopedId, cleanOpaque, `Amnesia User ${cleanOpaque.slice(0, 8)}`, ts);
    return scopedId;
  }

  createPairingCode(userId: string, nodeName?: string, ttlMs: number = 10 * 60_000): { code: string; expiresAt: string } {
    const code = `CTX-${crypto.randomBytes(4).toString('hex').toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const ts = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db
      .prepare('INSERT INTO pairing_codes (code_hash, user_id, node_name, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)')
      .run(hashSecret(code), userId, nodeName ?? null, expiresAt, ts);
    return { code, expiresAt };
  }

  claimPairingCode(
    code: string,
    meta: { name?: string; kind?: NodeKind; os?: string; hostname?: string; allowedRoots?: string[] },
  ): { nodeId: string; nodeToken: string; userId: string; name: string } | null {
    const codeHash = hashSecret(code.trim().toUpperCase());
    const nowIso = new Date().toISOString();
    const row = plain<{ code_hash: string; user_id: string; node_name: string | null; expires_at: string; used_at: string | null }>(
      this.db.prepare('SELECT * FROM pairing_codes WHERE code_hash = ?').get(codeHash),
    );
    if (!row || row.used_at !== null || row.expires_at < nowIso) return null;

    const upd = this.db
      .prepare('UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')
      .run(nowIso, codeHash);
    if (upd.changes !== 1) return null;

    const nodeId = `node_${crypto.randomBytes(8).toString('hex')}`;
    const nodeToken = `ctx_node_${crypto.randomBytes(24).toString('base64url')}`;
    const finalName = (meta.name?.trim() || row.node_name || meta.hostname || 'Private Workstation').slice(0, 80);
    const defaultCaps: NodeCapabilities = {
      clis: [],
      ptyAvailable: true,
      tmuxAvailable: false,
      gitAvailable: false,
      ghAvailable: false,
    };

    this.db
      .prepare(
        `INSERT INTO nodes (id, user_id, name, kind, os, hostname, online, last_seen_at, capabilities_json, allowed_roots_json, tags_json)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, '[]')`,
      )
      .run(
        nodeId,
        row.user_id,
        finalName,
        meta.kind ?? 'onprem',
        meta.os ?? 'unknown',
        meta.hostname ?? 'unknown',
        nowIso,
        JSON.stringify(defaultCaps),
        JSON.stringify(meta.allowedRoots ?? []),
      );

    this.db
      .prepare(
        'INSERT INTO api_tokens (id, user_id, scope, token_hash, node_id, shared_bootstrap, label, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      )
      .run(`tok_${crypto.randomBytes(8).toString('hex')}`, row.user_id, 'node', hashSecret(nodeToken), nodeId, `Node ${finalName}`, nowIso);

    return { nodeId, nodeToken, userId: row.user_id, name: finalName };
  }

  /** Helper for embedded `--direct` mode or tests to provision a node credential programmatically. */
  provisionDirectNode(
    userId: string,
    meta: { nodeId?: string; name: string; kind: NodeKind; os: string; hostname: string; allowedRoots: string[] },
  ): { nodeId: string; nodeToken: string } {
    const ts = new Date().toISOString();
    this.db
      .prepare('INSERT OR IGNORE INTO users (id, amnesia_opaque_id, label, created_at) VALUES (?, NULL, ?, ?)')
      .run(userId, 'Direct User', ts);
    const nodeId = meta.nodeId ?? `node_${crypto.randomBytes(8).toString('hex')}`;
    const nodeToken = `ctx_node_${crypto.randomBytes(24).toString('base64url')}`;
    const defaultCaps: NodeCapabilities = {
      clis: [],
      ptyAvailable: true,
      tmuxAvailable: false,
      gitAvailable: false,
      ghAvailable: false,
    };
    this.db
      .prepare(
        `INSERT OR REPLACE INTO nodes (id, user_id, name, kind, os, hostname, online, last_seen_at, capabilities_json, allowed_roots_json, tags_json)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, '[]')`,
      )
      .run(
        nodeId,
        userId,
        meta.name,
        meta.kind,
        meta.os,
        meta.hostname,
        ts,
        JSON.stringify(defaultCaps),
        JSON.stringify(meta.allowedRoots),
      );
    this.db
      .prepare(
        'INSERT INTO api_tokens (id, user_id, scope, token_hash, node_id, shared_bootstrap, label, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      )
      .run(`tok_${crypto.randomBytes(8).toString('hex')}`, userId, 'node', hashSecret(nodeToken), nodeId, `Node ${meta.name}`, ts);
    return { nodeId, nodeToken };
  }

  upsertNodeHello(
    userId: string,
    nodeId: string,
    hello: {
      name: string;
      kind: NodeKind;
      os: string;
      hostname: string;
      capabilities: NodeCapabilities;
      allowedRoots: string[];
      tags?: string[];
    },
  ) {
    const ts = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO nodes (id, user_id, name, kind, os, hostname, online, last_seen_at, capabilities_json, allowed_roots_json, tags_json)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           os = excluded.os,
           hostname = excluded.hostname,
           online = 1,
           last_seen_at = excluded.last_seen_at,
           capabilities_json = excluded.capabilities_json,
           allowed_roots_json = excluded.allowed_roots_json,
           tags_json = excluded.tags_json`,
      )
      .run(
        nodeId,
        userId,
        hello.name,
        hello.kind,
        hello.os,
        hello.hostname,
        ts,
        JSON.stringify(hello.capabilities),
        JSON.stringify(hello.allowedRoots),
        JSON.stringify(hello.tags ?? []),
      );
  }

  touchNode(nodeId: string, online: boolean, capabilities?: NodeCapabilities) {
    const ts = new Date().toISOString();
    if (capabilities) {
      this.db
        .prepare('UPDATE nodes SET online = ?, last_seen_at = ?, capabilities_json = ? WHERE id = ?')
        .run(online ? 1 : 0, ts, JSON.stringify(capabilities), nodeId);
    } else {
      this.db.prepare('UPDATE nodes SET online = ?, last_seen_at = ? WHERE id = ?').run(online ? 1 : 0, ts, nodeId);
    }
  }

  markAllNodesOffline() {
    this.db.prepare('UPDATE nodes SET online = 0').run();
  }

  listNodes(userId: string): NodeInfo[] {
    const rows = plainAll<{
      id: string;
      name: string;
      kind: NodeKind;
      os: string;
      hostname: string;
      online: number;
      last_seen_at: string;
      capabilities_json: string;
      allowed_roots_json: string;
      tags_json: string;
    }>(this.db.prepare('SELECT * FROM nodes WHERE user_id = ? ORDER BY online DESC, name ASC').all(userId));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      os: r.os,
      hostname: r.hostname,
      online: r.online === 1,
      lastSeenAt: r.last_seen_at,
      capabilities: JSON.parse(r.capabilities_json) as NodeCapabilities,
      allowedRoots: JSON.parse(r.allowed_roots_json) as string[],
      tags: JSON.parse(r.tags_json) as string[],
    }));
  }

  getNode(userId: string, nodeId: string): NodeInfo | null {
    return this.listNodes(userId).find((n) => n.id === nodeId) ?? null;
  }

  deleteNode(userId: string, nodeId: string): boolean {
    this.db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND node_id = ? AND scope = 'node'").run(new Date().toISOString(), userId, nodeId);
    const res = this.db.prepare('DELETE FROM nodes WHERE id = ? AND user_id = ?').run(nodeId, userId);
    return res.changes > 0;
  }

  upsertSession(userId: string, s: SessionInfo) {
    this.db
      .prepare(
        `INSERT INTO sessions (
           id, user_id, node_id, harness, origin, status, title, cwd, git_branch,
           config_json, meta_json, external_session_id, transcript_path, pinned,
           has_terminal, usage_json, preview_text, cloud_repo_id, pr_url, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           title = excluded.title,
           cwd = excluded.cwd,
           git_branch = COALESCE(excluded.git_branch, sessions.git_branch),
           config_json = COALESCE(excluded.config_json, sessions.config_json),
           meta_json = COALESCE(excluded.meta_json, sessions.meta_json),
           external_session_id = COALESCE(excluded.external_session_id, sessions.external_session_id),
           transcript_path = COALESCE(excluded.transcript_path, sessions.transcript_path),
           pinned = COALESCE(sessions.pinned, excluded.pinned),
           has_terminal = excluded.has_terminal,
           usage_json = COALESCE(excluded.usage_json, sessions.usage_json),
           preview_text = COALESCE(excluded.preview_text, sessions.preview_text),
           cloud_repo_id = COALESCE(excluded.cloud_repo_id, sessions.cloud_repo_id),
           pr_url = COALESCE(excluded.pr_url, sessions.pr_url),
           updated_at = excluded.updated_at`,
      )
      .run(
        s.id,
        userId,
        s.nodeId,
        s.harness,
        s.origin,
        s.status,
        s.title,
        s.cwd,
        s.gitBranch ?? null,
        s.config ? JSON.stringify(s.config) : null,
        s.meta ? JSON.stringify(s.meta) : null,
        s.externalSessionId ?? null,
        s.transcriptPath ?? null,
        s.pinned ? 1 : 0,
        s.hasTerminal ? 1 : 0,
        s.usage ? JSON.stringify(s.usage) : null,
        s.previewText ?? null,
        s.cloudRepoId ?? null,
        s.prUrl ?? null,
        s.createdAt,
        s.updatedAt,
      );
  }

  replaceDiscoveredSessions(userId: string, nodeId: string, sessions: SessionInfo[]) {
    const keepIds = new Set(sessions.map((s) => s.id));
    const existing = plainAll<{ id: string }>(
      this.db
        .prepare("SELECT id FROM sessions WHERE user_id = ? AND node_id = ? AND origin IN ('discovered', 'tmux')")
        .all(userId, nodeId),
    );
    for (const e of existing) {
      if (!keepIds.has(e.id)) {
        this.db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(e.id, userId);
      }
    }
    for (const s of sessions) {
      this.upsertSession(userId, s);
    }
  }

  setSessionPinned(userId: string, sessionId: string, pinned: boolean): boolean {
    const res = this.db
      .prepare('UPDATE sessions SET pinned = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .run(pinned ? 1 : 0, new Date().toISOString(), sessionId, userId);
    return res.changes > 0;
  }

  deleteSession(userId: string, sessionId: string): boolean {
    this.db.prepare('DELETE FROM session_events WHERE session_id = ? AND user_id = ?').run(sessionId, userId);
    this.db.prepare('DELETE FROM approvals WHERE session_id = ? AND user_id = ?').run(sessionId, userId);
    this.db.prepare('DELETE FROM questions WHERE session_id = ? AND user_id = ?').run(sessionId, userId);
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(sessionId, userId);
    return res.changes > 0;
  }

  listSessions(userId: string): SessionInfo[] {
    const rows = plainAll<{
      id: string;
      node_id: string;
      node_name: string | null;
      node_kind: NodeKind | null;
      harness: SessionInfo['harness'];
      origin: SessionInfo['origin'];
      status: SessionInfo['status'];
      title: string;
      cwd: string;
      git_branch: string | null;
      config_json: string | null;
      meta_json: string | null;
      external_session_id: string | null;
      transcript_path: string | null;
      pinned: number;
      has_terminal: number;
      usage_json: string | null;
      preview_text: string | null;
      cloud_repo_id: string | null;
      pr_url: string | null;
      created_at: string;
      updated_at: string;
      pending_approvals: number;
    }>(
      this.db
        .prepare(
          `SELECT s.*, n.name AS node_name, n.kind AS node_kind,
                  (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.id AND a.status = 'pending') AS pending_approvals
           FROM sessions s
           LEFT JOIN nodes n ON n.id = s.node_id
           WHERE s.user_id = ?
           ORDER BY s.pinned DESC, s.updated_at DESC`,
        )
        .all(userId),
    );
    return rows.map((r) => ({
      id: r.id,
      nodeId: r.node_id,
      nodeName: r.node_name ?? undefined,
      nodeKind: r.node_kind ?? undefined,
      harness: r.harness,
      origin: r.origin,
      status: r.status,
      title: r.title,
      cwd: r.cwd,
      gitBranch: r.git_branch,
      config: r.config_json ? JSON.parse(r.config_json) : undefined,
      meta: r.meta_json ? JSON.parse(r.meta_json) : undefined,
      externalSessionId: r.external_session_id,
      transcriptPath: r.transcript_path,
      pinned: r.pinned === 1,
      unreadApprovals: r.pending_approvals,
      hasTerminal: r.has_terminal === 1,
      usage: r.usage_json ? JSON.parse(r.usage_json) : undefined,
      previewText: r.preview_text ?? undefined,
      cloudRepoId: r.cloud_repo_id,
      prUrl: r.pr_url,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getSession(userId: string, sessionId: string): SessionInfo | null {
    return this.listSessions(userId).find((s) => s.id === sessionId) ?? null;
  }

  appendEvent(userId: string, ev: TimelineEvent): TimelineEvent {
    const info = this.db
      .prepare('INSERT INTO session_events (user_id, session_id, event_id, type, ts, payload_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, ev.sessionId, ev.eventId ?? null, ev.type, ev.ts, JSON.stringify(ev));
    const seq = Number(info.lastInsertRowid);
    const stored: TimelineEvent = { ...ev, seq };
    this.db.prepare('UPDATE session_events SET payload_json = ? WHERE seq = ?').run(JSON.stringify(stored), seq);

    // Side-effect projections into sessions / approvals / questions / notifications
    if (ev.type === 'status_change') {
      this.db.prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(ev.status, ev.ts, ev.sessionId, userId);
      if (ev.status === 'completed') {
        const s = this.getSession(userId, ev.sessionId);
        this.addNotification(userId, `completed:${ev.sessionId}:${seq}`, 'completed', `Fertig: ${s?.title ?? ev.sessionId}`, ev.reason ?? 'Agent-Durchlauf abgeschlossen', ev.sessionId);
      }
    } else if (ev.type === 'usage_update') {
      this.db.prepare('UPDATE sessions SET usage_json = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(ev.usage), ev.ts, ev.sessionId, userId);
    } else if (ev.type === 'meta_update') {
      this.db.prepare('UPDATE sessions SET meta_json = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(ev.meta), ev.ts, ev.sessionId, userId);
    } else if (ev.type === 'assistant_message' || ev.type === 'user_message') {
      this.db.prepare('UPDATE sessions SET preview_text = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(ev.text.slice(0, 180), ev.ts, ev.sessionId, userId);
    } else if (ev.type === 'error') {
      this.db.prepare("UPDATE sessions SET status = 'error', updated_at = ? WHERE id = ? AND user_id = ?").run(ev.ts, ev.sessionId, userId);
      const s = this.getSession(userId, ev.sessionId);
      this.addNotification(userId, `error:${ev.sessionId}:${seq}`, 'error', `Fehler: ${s?.title ?? ev.sessionId}`, ev.message, ev.sessionId);
    } else if (ev.type === 'approval_request') {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO approvals (id, user_id, session_id, node_id, status, payload_json, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
        )
        .run(ev.approval.id, userId, ev.sessionId, ev.approval.nodeId, ev.approval.status, JSON.stringify(ev.approval), ev.approval.createdAt);
      this.db.prepare("UPDATE sessions SET status = 'waiting_approval', updated_at = ? WHERE id = ? AND user_id = ?").run(ev.ts, ev.sessionId, userId);
      this.addNotification(
        userId,
        `approval:${ev.approval.id}`,
        'approval',
        `Freigabe nötig: ${ev.approval.title}`,
        ev.approval.command ?? ev.approval.filePath ?? ev.approval.description ?? 'Agent wartet auf Bestätigung',
        ev.sessionId,
      );
    } else if (ev.type === 'approval_resolved') {
      const existing = plain<{ payload_json: string }>(
        this.db.prepare('SELECT payload_json FROM approvals WHERE id = ? AND user_id = ?').get(ev.approvalId, userId),
      );
      if (existing) {
        const parsed = JSON.parse(existing.payload_json) as ApprovalRequest;
        const updated: ApprovalRequest = {
          ...parsed,
          status: ev.status,
          chosenOptionId: ev.chosenOptionId,
          feedback: ev.feedback,
          resolvedAt: ev.ts,
        };
        this.db
          .prepare('UPDATE approvals SET status = ?, payload_json = ?, resolved_at = ? WHERE id = ? AND user_id = ?')
          .run(ev.status, JSON.stringify(updated), ev.ts, ev.approvalId, userId);
      }
    } else if (ev.type === 'user_question') {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO questions (id, user_id, session_id, node_id, status, payload_json, created_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
        )
        .run(ev.question.id, userId, ev.sessionId, ev.question.nodeId, ev.question.status, JSON.stringify(ev.question), ev.question.createdAt);
      this.db.prepare("UPDATE sessions SET status = 'waiting_input', updated_at = ? WHERE id = ? AND user_id = ?").run(ev.ts, ev.sessionId, userId);
      const qTitle = ev.question.questions[0]?.question ?? 'Rückfrage vom Agenten';
      this.addNotification(userId, `question:${ev.question.id}`, 'question', 'Agent hat eine Rückfrage', qTitle, ev.sessionId);
    } else if (ev.type === 'user_question_answered') {
      const existing = plain<{ payload_json: string }>(
        this.db.prepare('SELECT payload_json FROM questions WHERE id = ? AND user_id = ?').get(ev.questionId, userId),
      );
      if (existing) {
        const parsed = JSON.parse(existing.payload_json) as UserQuestion;
        const updated: UserQuestion = {
          ...parsed,
          status: 'answered',
          answers: ev.answers,
          answeredAt: ev.ts,
        };
        this.db
          .prepare("UPDATE questions SET status = 'answered', payload_json = ?, answered_at = ? WHERE id = ? AND user_id = ?")
          .run(JSON.stringify(updated), ev.ts, ev.questionId, userId);
      }
    }

    // Keep ringbuffer bounded per session (latest 2000 events)
    this.db
      .prepare(
        `DELETE FROM session_events WHERE session_id = ? AND seq <= (
           SELECT seq FROM session_events WHERE session_id = ? ORDER BY seq DESC LIMIT 1 OFFSET 2000
         )`,
      )
      .run(ev.sessionId, ev.sessionId);

    return stored;
  }

  latestSeq(userId: string): number {
    const r = plain<{ m: number | null }>(this.db.prepare('SELECT MAX(seq) AS m FROM session_events WHERE user_id = ?').get(userId));
    return r?.m ?? 0;
  }

  eventsSince(userId: string, sinceSeq: number, limit: number = 150, activeSessionId?: string): { events: TimelineEvent[]; hasMore: boolean; nextCursor: number } {
    const fetchLimit = limit + 1;
    const rows = activeSessionId
      ? plainAll<{ seq: number; payload_json: string }>(
          this.db
            .prepare(
              `SELECT seq, payload_json FROM session_events
               WHERE user_id = ? AND seq > ? AND (session_id = ? OR type IN ('approval_request', 'approval_resolved', 'user_question', 'user_question_answered', 'status_change', 'error'))
               ORDER BY seq ASC LIMIT ?`,
            )
            .all(userId, sinceSeq, activeSessionId, fetchLimit),
        )
      : plainAll<{ seq: number; payload_json: string }>(
          this.db
            .prepare('SELECT seq, payload_json FROM session_events WHERE user_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
            .all(userId, sinceSeq, fetchLimit),
        );
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const events = slice.map((r) => JSON.parse(r.payload_json) as TimelineEvent);
    const nextCursor = slice.length > 0 ? slice[slice.length - 1].seq : Math.max(sinceSeq, this.latestSeq(userId));
    return { events, hasMore, nextCursor };
  }

  sessionHistory(userId: string, sessionId: string, opts: { beforeSeq?: number; limit?: number } = {}): { events: TimelineEvent[]; hasMore: boolean } {
    const limit = Math.min(Math.max(opts.limit ?? 150, 1), 500);
    const rows = opts.beforeSeq
      ? plainAll<{ seq: number; payload_json: string }>(
          this.db
            .prepare('SELECT seq, payload_json FROM session_events WHERE user_id = ? AND session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
            .all(userId, sessionId, opts.beforeSeq, limit + 1),
        )
      : plainAll<{ seq: number; payload_json: string }>(
          this.db
            .prepare('SELECT seq, payload_json FROM session_events WHERE user_id = ? AND session_id = ? ORDER BY seq DESC LIMIT ?')
            .all(userId, sessionId, limit + 1),
        );
    const hasMore = rows.length > limit;
    const slice = (hasMore ? rows.slice(0, limit) : rows).reverse();
    return { events: slice.map((r) => JSON.parse(r.payload_json) as TimelineEvent), hasMore };
  }

  pendingApprovals(userId: string): ApprovalRequest[] {
    const rows = plainAll<{ payload_json: string }>(
      this.db.prepare("SELECT payload_json FROM approvals WHERE user_id = ? AND status = 'pending' ORDER BY created_at ASC").all(userId),
    );
    return rows.map((r) => JSON.parse(r.payload_json) as ApprovalRequest);
  }

  getApproval(userId: string, approvalId: string): ApprovalRequest | null {
    const row = plain<{ payload_json: string }>(
      this.db.prepare('SELECT payload_json FROM approvals WHERE id = ? AND user_id = ?').get(approvalId, userId),
    );
    return row ? (JSON.parse(row.payload_json) as ApprovalRequest) : null;
  }

  resolveApprovalLocal(userId: string, approvalId: string, decision: ApprovalDecision): ApprovalRequest | null {
    const cur = this.getApproval(userId, approvalId);
    if (!cur) return null;
    const chosen = cur.options.find((o) => o.id === decision.optionId);
    const rejected = chosen?.kind === 'reject_once' || chosen?.kind === 'reject_always';
    const status = rejected ? 'rejected' : 'approved';
    const ts = new Date().toISOString();
    const updated: ApprovalRequest = {
      ...cur,
      status,
      chosenOptionId: decision.optionId,
      feedback: decision.feedback,
      resolvedAt: ts,
    };
    this.db
      .prepare('UPDATE approvals SET status = ?, payload_json = ?, resolved_at = ? WHERE id = ? AND user_id = ?')
      .run(status, JSON.stringify(updated), ts, approvalId, userId);
    this.appendEvent(userId, {
      sessionId: cur.sessionId,
      ts,
      type: 'approval_resolved',
      approvalId,
      status,
      chosenOptionId: decision.optionId,
      feedback: decision.feedback,
    });
    return updated;
  }

  pendingQuestions(userId: string): UserQuestion[] {
    const rows = plainAll<{ payload_json: string }>(
      this.db.prepare("SELECT payload_json FROM questions WHERE user_id = ? AND status = 'pending' ORDER BY created_at ASC").all(userId),
    );
    return rows.map((r) => JSON.parse(r.payload_json) as UserQuestion);
  }

  getQuestion(userId: string, questionId: string): UserQuestion | null {
    const row = plain<{ payload_json: string }>(
      this.db.prepare('SELECT payload_json FROM questions WHERE id = ? AND user_id = ?').get(questionId, userId),
    );
    return row ? (JSON.parse(row.payload_json) as UserQuestion) : null;
  }

  answerQuestionLocal(userId: string, questionId: string, answers: Record<string, string | string[]>): UserQuestion | null {
    const cur = this.getQuestion(userId, questionId);
    if (!cur) return null;
    const ts = new Date().toISOString();
    const updated: UserQuestion = { ...cur, status: 'answered', answers, answeredAt: ts };
    this.db
      .prepare("UPDATE questions SET status = 'answered', payload_json = ?, answered_at = ? WHERE id = ? AND user_id = ?")
      .run(JSON.stringify(updated), ts, questionId, userId);
    this.appendEvent(userId, {
      sessionId: cur.sessionId,
      ts,
      type: 'user_question_answered',
      questionId,
      answers,
    });
    return updated;
  }

  addNotification(userId: string, key: string, kind: NotificationCandidate['kind'], title: string, body: string, sessionId?: string) {
    this.db
      .prepare('INSERT INTO notifications (user_id, key, kind, title, body, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(userId, key, kind, title, body, sessionId ?? null, new Date().toISOString());
    this.db
      .prepare(
        `DELETE FROM notifications WHERE user_id = ? AND seq <= (
           SELECT seq FROM notifications WHERE user_id = ? ORDER BY seq DESC LIMIT 1 OFFSET 100
         )`,
      )
      .run(userId, userId);
  }

  recentNotifications(userId: string, limit: number = 10): NotificationCandidate[] {
    const cutoff = new Date(Date.now() - 120_000).toISOString();
    const rows = plainAll<{ key: string; kind: NotificationCandidate['kind']; title: string; body: string; session_id: string | null }>(
      this.db
        .prepare('SELECT key, kind, title, body, session_id FROM notifications WHERE user_id = ? AND created_at >= ? ORDER BY seq DESC LIMIT ?')
        .all(userId, cutoff, limit),
    );
    return rows.map((r) => ({
      key: r.key,
      kind: r.kind,
      title: r.title,
      body: r.body,
      ...(r.session_id ? { sessionId: r.session_id } : {}),
    }));
  }

  /* ---------------- Cloud Git Repos ---------------- */

  listCloudRepos(userId: string): CloudRepo[] {
    const rows = plainAll<{ id: string; name: string; url: string; default_branch: string; token_enc: string | null; created_at: string }>(
      this.db.prepare('SELECT id, name, url, default_branch, token_enc, created_at FROM cloud_repos WHERE user_id = ? ORDER BY created_at DESC').all(userId),
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      defaultBranch: r.default_branch,
      hasToken: !!r.token_enc,
      createdAt: r.created_at,
    }));
  }

  addCloudRepo(userId: string, input: { name: string; url: string; defaultBranch: string; token?: string }): CloudRepo {
    const id = `repo_${crypto.randomBytes(6).toString('hex')}`;
    const ts = new Date().toISOString();
    const tokenEnc = input.token?.trim() ? this.encryptSecret(input.token.trim()) : null;
    this.db
      .prepare('INSERT INTO cloud_repos (id, user_id, name, url, default_branch, token_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, userId, input.name.trim(), input.url.trim(), input.defaultBranch.trim() || 'main', tokenEnc, ts);
    return {
      id,
      name: input.name.trim(),
      url: input.url.trim(),
      defaultBranch: input.defaultBranch.trim() || 'main',
      hasToken: !!tokenEnc,
      createdAt: ts,
    };
  }

  getCloudRepoWithToken(userId: string, repoId: string): (CloudRepo & { token?: string }) | null {
    const row = plain<{ id: string; name: string; url: string; default_branch: string; token_enc: string | null; created_at: string }>(
      this.db.prepare('SELECT * FROM cloud_repos WHERE id = ? AND user_id = ?').get(repoId, userId),
    );
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      defaultBranch: row.default_branch,
      hasToken: !!row.token_enc,
      createdAt: row.created_at,
      token: row.token_enc ? this.decryptSecret(row.token_enc) : undefined,
    };
  }

  deleteCloudRepo(userId: string, repoId: string): boolean {
    return this.db.prepare('DELETE FROM cloud_repos WHERE id = ? AND user_id = ?').run(repoId, userId).changes > 0;
  }

  close() {
    this.db.close();
  }
}
