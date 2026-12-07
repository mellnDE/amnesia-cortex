declare const __CORTEX_HUB_URL__: string;

export interface ModuleBackendContext {
  userId: string;
  moduleId: string;
  fetch: typeof globalThis.fetch;
}

class BackendError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function getHubBaseUrl(payload: Record<string, unknown>): string {
  const injected = typeof __CORTEX_HUB_URL__ === 'string' ? __CORTEX_HUB_URL__.trim() : '';
  const override = typeof payload.hubUrl === 'string' ? payload.hubUrl.trim() : '';
  const url = (override || injected).replace(/\/+$/, '');
  if (!url) {
    throw new BackendError(400, 'missing_hub_url', 'Keine Hub-URL konfiguriert. Bitte Modul mit „--hub <domain>“ packen.');
  }
  return url;
}

function getToken(payload: Record<string, unknown>): string {
  const token = typeof payload.token === 'string' ? payload.token.trim() : '';
  if (!token) {
    throw new BackendError(401, 'missing_token', 'Bitte in Cortex unter Einstellungen dein Hub-Zugangstoken hinterlegen.');
  }
  return token;
}

async function callHub(
  ctx: ModuleBackendContext,
  baseUrl: string,
  token: string | null,
  httpMethod: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs = 12_000,
): Promise<unknown> {
  if (typeof ctx?.fetch !== 'function') {
    throw new BackendError(500, 'no_proxy_fetch', 'Amnesia ModuleProxy ctx.fetch nicht verfügbar');
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Cortex-Amnesia-User': String(ctx.userId || ''),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await ctx.fetch(`${baseUrl}${path}`, {
    method: httpMethod,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { error: text.slice(0, 300) };
    }
  }
  if (!res.ok) {
    throw new BackendError(
      res.status,
      typeof json.code === 'string' ? json.code : `http_${res.status}`,
      typeof json.error === 'string' ? json.error : `Hub-Fehler (${res.status})`,
    );
  }
  return json;
}

const enc = (v: unknown) => encodeURIComponent(String(v ?? ''));

export async function handle(method: string, rawPayload: unknown, ctx: ModuleBackendContext): Promise<unknown> {
  const p = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as Record<string, unknown>;
  const baseUrl = getHubBaseUrl(p);

  if (method === 'health') {
    return await callHub(ctx, baseUrl, typeof p.token === 'string' ? p.token : null, 'GET', '/api/v1/health', undefined, 8_000);
  }

  if (method === 'config.info') {
    return { hubUrl: baseUrl };
  }

  // Command palette action `summary`: can be called without payload when token isn't stored on server side
  if (method === 'summary') {
    if (typeof p.token !== 'string' || !p.token.trim()) {
      return {
        message: 'Cortex öffnen, um Agent-Status zu prüfen',
        navigate: '',
      };
    }
    return await callHub(ctx, baseUrl, getToken(p), 'GET', '/api/v1/summary', undefined, 8_000);
  }

  const token = getToken(p);
  const data = (p.data && typeof p.data === 'object' ? p.data : p) as Record<string, unknown>;

  switch (method) {
    case 'sync': {
      const waitMs = Math.min(Math.max(Number(data.waitMs ?? 0), 0), 9500);
      return await callHub(
        ctx,
        baseUrl,
        token,
        'POST',
        '/api/v1/sync',
        {
          cursor: Number(data.cursor ?? 0),
          waitMs,
          ...(typeof data.activeSessionId === 'string' ? { activeSessionId: data.activeSessionId } : {}),
          limit: Number(data.limit ?? 150),
        },
        waitMs + 3_500,
      );
    }

    case 'pair.create':
      return await callHub(ctx, baseUrl, token, 'POST', '/api/v1/pair/create', data);

    case 'node.delete':
      return await callHub(ctx, baseUrl, token, 'DELETE', `/api/v1/nodes/${enc(data.nodeId)}`);

    case 'session.create':
      return await callHub(ctx, baseUrl, token, 'POST', '/api/v1/sessions', data);

    case 'session.history': {
      const qs = new URLSearchParams();
      if (data.beforeSeq) qs.set('beforeSeq', String(data.beforeSeq));
      if (data.limit) qs.set('limit', String(data.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return await callHub(ctx, baseUrl, token, 'GET', `/api/v1/sessions/${enc(data.sessionId)}/history${suffix}`);
    }

    case 'session.resume':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/resume`, data.body ?? {});

    case 'session.fork':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/fork`, { title: data.title });

    case 'session.prompt':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/prompt`, {
        text: data.text,
        attachments: data.attachments,
        mode: data.mode,
      });

    case 'session.steer':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/steer`, {
        text: data.text,
        attachments: data.attachments,
      });

    case 'session.interrupt':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/interrupt`, {});

    case 'session.config':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/config`, data.config ?? {});

    case 'session.slash':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/slash`, { command: data.command });

    case 'session.pin':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/pin`, { pinned: !!data.pinned });

    case 'session.close':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/close`, {});

    case 'approval.decide':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/approvals/${enc(data.approvalId)}/decide`, data.decision ?? {});

    case 'question.answer':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/questions/${enc(data.questionId)}/answer`, { answers: data.answers ?? {} });

    case 'terminal.open':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/terminal/open`, {
        cwd: data.cwd,
        cols: data.cols,
        rows: data.rows,
      });

    case 'terminal.input':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/terminal/input`, { data: data.input });

    case 'terminal.resize':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/terminal/resize`, {
        cols: data.cols,
        rows: data.rows,
      });

    case 'terminal.signal':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/terminal/signal`, {
        signal: data.signal,
      });

    case 'terminal.close':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/sessions/${enc(data.sessionId)}/terminal/close`, {});

    case 'workspace.roots':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/workspace/roots`, {});

    case 'workspace.files':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/workspace/files`, {
        cwd: data.cwd,
        subpath: data.subpath,
        depth: data.depth,
      });

    case 'workspace.read':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/workspace/read`, {
        cwd: data.cwd,
        path: data.path,
      });

    case 'git.status':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/status`, { cwd: data.cwd });

    case 'git.diff':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/diff`, {
        cwd: data.cwd,
        path: data.path,
        staged: data.staged,
      });

    case 'git.stage':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/stage`, {
        cwd: data.cwd,
        paths: data.paths,
      });

    case 'git.unstage':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/unstage`, {
        cwd: data.cwd,
        paths: data.paths,
      });

    case 'git.revert':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/revert`, {
        cwd: data.cwd,
        paths: data.paths,
      });

    case 'git.commit':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/commit`, {
        cwd: data.cwd,
        message: data.message,
        stageAll: data.stageAll,
      });

    case 'git.push':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/push`, {
        cwd: data.cwd,
        remote: data.remote,
        branch: data.branch,
        setUpstream: data.setUpstream,
      });

    case 'git.branches':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/branches`, { cwd: data.cwd });

    case 'git.checkout':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/checkout`, {
        cwd: data.cwd,
        branch: data.branch,
        create: data.create,
      });

    case 'git.pr':
      return await callHub(ctx, baseUrl, token, 'POST', `/api/v1/nodes/${enc(data.nodeId)}/git/pr`, {
        cwd: data.cwd,
        title: data.title,
        body: data.body,
        base: data.base,
        draft: data.draft,
      });

    case 'cloud.repos':
      return await callHub(ctx, baseUrl, token, 'GET', '/api/v1/cloud/repos');

    case 'cloud.repo_add':
      return await callHub(ctx, baseUrl, token, 'POST', '/api/v1/cloud/repos', {
        name: data.name,
        url: data.url,
        defaultBranch: data.defaultBranch,
        token: data.repoToken,
      });

    case 'cloud.repo_remove':
      return await callHub(ctx, baseUrl, token, 'DELETE', `/api/v1/cloud/repos/${enc(data.repoId)}`);

    case 'cloud.spawn':
      return await callHub(ctx, baseUrl, token, 'POST', '/api/v1/cloud/workspaces', {
        repoId: data.repoId,
        branch: data.branch,
        baseBranch: data.baseBranch,
        harness: data.harness,
        prompt: data.prompt,
        title: data.title,
        config: data.config,
      });

    default:
      throw new BackendError(400, 'unknown_method', `Unbekannte Backend-Methode: ${method}`);
  }
}
