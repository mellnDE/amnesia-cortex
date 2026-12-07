import type { Attachment, FileTreeEntry, SessionInfo } from '@cortex/protocol';
import { ComposerWidget } from './components/composer.js';
import { InspectorPanel } from './components/inspector.js';
import { renderSidebar } from './components/sidebar.js';
import { renderSessionHeader, renderThread, type ThreadActions } from './components/thread.js';
import {
  renderApprovalsView,
  renderCloudView,
  renderHomeView,
  renderNewSessionView,
  renderNodesView,
  renderSettingsView,
  type ViewActions,
} from './components/views.js';
import { TEXT } from './i18n.js';
import { el } from './markdown.js';
import { CortexStore, parseRoute } from './state.js';
import { CortexTransport, type TransportPrefs } from './transport.js';
import type { VaultJson, VaultSummary } from './vault-types.js';
import './vault-types.js';

const STORAGE_KEY_TOKEN = 'cortex_hub_token';
const STORAGE_KEY_PREFS = 'cortex_prefs';

const store = new CortexStore();
let vaultsCache: VaultSummary[] = [];
let prefsCache: TransportPrefs & { defaultVaultId?: string; compactMode?: boolean } = {
  notifyApprovals: true,
  notifyCompleted: true,
};

const appRoot = document.getElementById('app')!;
const shell = el('div', 'cx-shell');
const sidebarSlot = el('div', 'cx-sidebar-slot');
const mainCol = el('main', 'cx-main');
const headerSlot = el('div', 'cx-header-slot');
const scrollPane = el('div', 'cx-scroll');
const composerSlot = el('div', 'cx-composer-slot');
const toastBox = el('div', 'cx-toast');
toastBox.hidden = true;

mainCol.append(headerSlot, scrollPane, composerSlot);

function showToast(msg: string, kind: 'info' | 'err' = 'info') {
  toastBox.textContent = msg;
  toastBox.className = `cx-toast ${kind === 'err' ? 'is-err' : 'is-info'}`;
  toastBox.hidden = false;
  setTimeout(() => {
    toastBox.hidden = true;
  }, 3800);
}

const transport = new CortexTransport(
  (method, payload) => window.vault.backend.call(method, payload),
  (title, body) => window.vault.notify(title, body),
  (syncRes) => {
    store.applySync(syncRes);
  },
  (err) => {
    store.lastError = err.message;
    store.emit();
  },
);

const navigateTo = (subpath: string) => {
  const clean = subpath.replace(/^\/+|\/+$/g, '');
  store.route = parseRoute(clean);
  transport.setActiveSession(store.route.page === 'session' ? store.route.sessionId : undefined);
  store.emit();
  void window.vault.navigate(clean).catch(() => undefined);
};

const T = () => TEXT[store.lang];

const composer = new ComposerWidget(T(), {
  onSend: (text, attachments, mode) => {
    const s = store.getActiveSession();
    if (!s) return;
    if (text.startsWith('/') && attachments.length === 0) {
      void transport
        .call('session.slash', { sessionId: s.id, command: text })
        .then(() => transport.triggerImmediateSync())
        .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
      return;
    }
    void transport
      .call(mode === 'steer' ? 'session.steer' : 'session.prompt', {
        sessionId: s.id,
        text,
        attachments,
        mode,
      })
      .then(() => transport.triggerImmediateSync())
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
  onInterrupt: () => {
    const s = store.getActiveSession();
    if (!s) return;
    void transport
      .call('session.interrupt', { sessionId: s.id })
      .then(() => transport.triggerImmediateSync())
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
  onConfigChange: (config) => {
    const s = store.getActiveSession();
    if (!s) return;
    void transport
      .call('session.config', { sessionId: s.id, config })
      .then(() => transport.triggerImmediateSync())
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
  onLoadFiles: async () => {
    const s = store.getActiveSession();
    if (!s) return [];
    const res = await transport.call<{ entries: FileTreeEntry[] }>('workspace.files', { nodeId: s.nodeId, cwd: s.cwd, depth: 3 });
    return res.entries ?? [];
  },
  onReadFile: async (p) => {
    const s = store.getActiveSession();
    if (!s) return '';
    const res = await transport.call<{ content: string }>('workspace.read', { nodeId: s.nodeId, cwd: s.cwd, path: p });
    return res.content ?? '';
  },
  onListRecentNotes: () => window.vault.notes.recent(15),
  onReadNote: async (vaultId, p) => {
    const res = await window.vault.notes.read(vaultId, p);
    return res.text;
  },
});
composerSlot.append(composer.root);

const inspector = new InspectorPanel(
  store,
  T(),
  transport,
  (filePath, content) => {
    const att: Attachment = { kind: 'file', name: filePath, path: filePath, content: content.slice(0, 16_000) };
    composer.addAttachment(att);
    showToast(`„${filePath}“ an Composer angehängt`);
  },
  showToast,
);

shell.append(sidebarSlot, mainCol, inspector.root, toastBox);
appRoot.replaceChildren(shell);

const threadActions: ThreadActions = {
  onResume: (session) => {
    void transport
      .call<{ session: SessionInfo }>('session.resume', { sessionId: session.id })
      .then((res) => {
        transport.triggerImmediateSync();
        if (res?.session?.id) navigateTo(`session/${encodeURIComponent(res.session.id)}`);
      })
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
  onFork: (session) => {
    void transport
      .call<{ session: SessionInfo }>('session.fork', { sessionId: session.id })
      .then((res) => {
        transport.triggerImmediateSync();
        if (res?.session?.id) navigateTo(`session/${encodeURIComponent(res.session.id)}`);
      })
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
  onPin: (session) => {
    void transport
      .call('session.pin', { sessionId: session.id, pinned: !session.pinned })
      .then(() => transport.triggerImmediateSync())
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
  onSaveToVault: (session, markdownSummary) => {
    void (async () => {
      try {
        if (vaultsCache.length === 0) {
          vaultsCache = await window.vault.vaults.list().catch(() => []);
        }
        const targetVault = vaultsCache.find((v) => v.id === store.defaultVaultId) ?? vaultsCache[0];
        if (!targetVault) {
          showToast('Kein beschreibbarer Amnesia-Vault gefunden', 'err');
          return;
        }
        const slug = session.title.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'session';
        const stamp = new Date().toISOString().slice(0, 10);
        const notePath = `Cortex/${stamp}-${slug}-${session.id.slice(-4)}.md`;
        await window.vault.notes.create(targetVault.id, notePath, markdownSummary);
        showToast(T().savedToVault(`${targetVault.name}/${notePath}`));
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e), 'err');
      }
    })();
  },
  onCloseSession: (session) => {
    void transport
      .call('session.close', { sessionId: session.id })
      .then(() => {
        transport.triggerImmediateSync();
        navigateTo('');
      })
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
  onToggleWide: () => {
    store.wideMode = !store.wideMode;
    store.emit();
  },
  onToggleInspector: () => {
    store.inspectorOpen = !store.inspectorOpen;
    store.emit();
  },
  onDecideApproval: (approvalId, decision) => {
    void transport
      .call('approval.decide', { approvalId, decision })
      .then(() => transport.triggerImmediateSync())
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
  onAnswerQuestion: (questionId, answers) => {
    void transport
      .call('question.answer', { questionId, answers })
      .then(() => transport.triggerImmediateSync())
      .catch((e) => showToast(e instanceof Error ? e.message : String(e), 'err'));
  },
};

const viewActions: ViewActions = {
  onNavigate: navigateTo,
  onSaveSettings: async (opts) => {
    transport.setToken(opts.token);
    transport.setPrefs({ notifyApprovals: opts.notifyApprovals, notifyCompleted: opts.notifyCompleted });
    store.defaultVaultId = opts.defaultVaultId;
    store.compactMode = opts.compactMode;
    prefsCache = {
      notifyApprovals: opts.notifyApprovals,
      notifyCompleted: opts.notifyCompleted,
      defaultVaultId: opts.defaultVaultId,
      compactMode: opts.compactMode,
    };
    await window.vault.storage.set(STORAGE_KEY_TOKEN, opts.token);
    await window.vault.storage.set(STORAGE_KEY_PREFS, prefsCache as unknown as VaultJson);
    document.body.classList.toggle('is-compact', opts.compactMode);

    try {
      await transport.pollOnce(0);
      showToast(T().connectedOk);
      transport.startLoop();
      navigateTo('');
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), 'err');
    }
  },
  onDecideApproval: threadActions.onDecideApproval,
  onAnswerQuestion: threadActions.onAnswerQuestion,
  onToast: showToast,
};

let lastRenderedRoute = '';
let lastScrollSignature = '';

function scrollInputFocused(): boolean {
  const act = document.activeElement;
  return (
    !!act &&
    scrollPane.contains(act) &&
    (act instanceof HTMLInputElement || act instanceof HTMLTextAreaElement || act instanceof HTMLSelectElement)
  );
}

function renderApp() {
  const texts = T();
  shell.classList.toggle('is-wide', store.wideMode);
  document.body.classList.toggle('is-compact', store.compactMode);

  // Preserve search focus across sidebar re-renders
  const activeEl = document.activeElement;
  const searchFocused = activeEl instanceof HTMLInputElement && activeEl.type === 'search' && sidebarSlot.contains(activeEl);
  const selStart = searchFocused ? activeEl.selectionStart : null;

  sidebarSlot.replaceChildren(
    renderSidebar(store, texts, {
      onToggleRail: () => {
        store.sidebarRail = !store.sidebarRail;
        store.emit();
      },
      onNavigate: navigateTo,
      onSelectSession: (id) => navigateTo(`session/${encodeURIComponent(id)}`),
      onSearchChange: (q) => {
        store.searchQuery = q;
        store.emit();
      },
    }),
  );

  if (searchFocused) {
    const nextSearch = sidebarSlot.querySelector('input[type="search"]');
    if (nextSearch instanceof HTMLInputElement) {
      nextSearch.focus();
      if (selStart !== null) nextSearch.setSelectionRange(selStart, selStart);
    }
  }

  composer.setTexts(texts);
  inspector.setTexts(texts);

  const routeKey = JSON.stringify(store.route);
  const routeChanged = routeKey !== lastRenderedRoute;
  lastRenderedRoute = routeKey;

  const session = store.getActiveSession();
  inspector.update(session);

  if (store.route.page === 'session' && session) {
    if (!store.hasLoadedHistory(session.id)) {
      void transport
        .call<{ events: Parameters<typeof store.prependHistory>[1] }>('session.history', { sessionId: session.id, limit: 150 })
        .then((res) => store.prependHistory(session.id, res.events ?? []))
        .catch(() => store.prependHistory(session.id, []));
    }
    const events = store.getEvents(session.id);
    const pendingAppr = store.pendingApprovals.filter((a) => a.sessionId === session.id);
    const pendingQ = store.pendingQuestions.filter((q) => q.sessionId === session.id);
    const node = store.nodes.find((n) => n.id === session.nodeId) ?? null;

    headerSlot.hidden = false;
    headerSlot.replaceChildren(renderSessionHeader(session, events, texts, store.wideMode, store.inspectorOpen, threadActions));
    composerSlot.hidden = false;
    composer.bind(session, node);

    const lastEv = events[events.length - 1];
    const lastEvLen = lastEv && 'text' in lastEv && typeof lastEv.text === 'string' ? lastEv.text.length : 0;
    const sig = `session:${session.id}:${session.status}:${session.title}:${session.origin}:${events.length}:${lastEv?.seq ?? 0}:${lastEvLen}:${pendingAppr.map((a) => `${a.id}:${a.status}`).join(',')}:${pendingQ.map((q) => `${q.id}:${q.status}`).join(',')}:${store.lang}`;

    if (routeChanged || (sig !== lastScrollSignature && !scrollInputFocused())) {
      lastScrollSignature = sig;
      const wasNearBottom = scrollPane.scrollHeight - scrollPane.scrollTop - scrollPane.clientHeight < 90;
      scrollPane.replaceChildren(renderThread(session, events, pendingAppr, pendingQ, texts, threadActions));
      if (routeChanged || wasNearBottom) {
        scrollPane.scrollTop = scrollPane.scrollHeight;
      }
    }
    return;
  }

  headerSlot.hidden = true;
  headerSlot.replaceChildren();
  composerSlot.hidden = true;

  if (store.route.page === 'new') {
    const sig = `new:${store.lang}:${store.nodes.map((n) => `${n.id}:${n.online}`).join(',')}`;
    if (routeChanged || (sig !== lastScrollSignature && !scrollInputFocused())) {
      lastScrollSignature = sig;
      scrollPane.replaceChildren(renderNewSessionView(store, texts, transport, viewActions));
    }
  } else if (store.route.page === 'approvals') {
    const sig = `approvals:${store.lang}:${store.pendingApprovals.map((a) => `${a.id}:${a.status}`).join(',')}:${store.pendingQuestions.map((q) => `${q.id}:${q.status}`).join(',')}`;
    if (routeChanged || (sig !== lastScrollSignature && !scrollInputFocused())) {
      lastScrollSignature = sig;
      scrollPane.replaceChildren(renderApprovalsView(store, texts, viewActions));
    }
  } else if (store.route.page === 'nodes') {
    const sig = `nodes:${store.lang}:${store.nodes.map((n) => `${n.id}:${n.online}`).join(',')}:${store.lastPairResult?.code ?? ''}`;
    if (routeChanged || sig !== lastScrollSignature) {
      lastScrollSignature = sig;
      scrollPane.replaceChildren(renderNodesView(store, texts, transport, viewActions));
    }
  } else if (store.route.page === 'cloud') {
    const sig = `cloud:${store.lang}:${store.cloudRepos.map((r) => r.id).join(',')}`;
    if (routeChanged || (sig !== lastScrollSignature && !scrollInputFocused())) {
      lastScrollSignature = sig;
      scrollPane.replaceChildren(renderCloudView(store, texts, transport, viewActions));
    }
  } else if (store.route.page === 'settings') {
    const sig = `settings:${store.lang}:${store.hubUrl}:${store.compactMode}:${store.defaultVaultId}`;
    if (routeChanged || (sig !== lastScrollSignature && !scrollInputFocused())) {
      lastScrollSignature = sig;
      scrollPane.replaceChildren(renderSettingsView(store, texts, vaultsCache, prefsCache, transport.getToken(), viewActions));
    }
  } else {
    const sig = `home:${store.lang}:${store.connected}:${store.nodes.length}:${store.nodes.filter((n) => n.online).length}:${store.cloudRepos.length}:${store.pendingApprovals.length + store.pendingQuestions.length}`;
    if (routeChanged || sig !== lastScrollSignature) {
      lastScrollSignature = sig;
      scrollPane.replaceChildren(renderHomeView(store, texts, viewActions));
    }
  }
}

store.subscribe(renderApp);

async function boot() {
  const init = await window.vault.ready();
  store.lang = init.lang === 'en' ? 'en' : 'de';
  store.route = parseRoute(init.path);
  transport.setActiveSession(store.route.page === 'session' ? store.route.sessionId : undefined);

  window.vault.onRoute((p) => {
    store.route = parseRoute(p);
    transport.setActiveSession(store.route.page === 'session' ? store.route.sessionId : undefined);
    store.emit();
  });
  window.vault.onTheme((i) => {
    store.lang = i.lang === 'en' ? 'en' : 'de';
    store.emit();
  });

  const [tokRes, prefRes, cfgRes, vaultsRes] = await Promise.allSettled([
    window.vault.storage.get(STORAGE_KEY_TOKEN),
    window.vault.storage.get(STORAGE_KEY_PREFS),
    window.vault.backend.call('config.info', {}),
    window.vault.vaults.list(),
  ]);

  if (cfgRes.status === 'fulfilled' && cfgRes.value && typeof (cfgRes.value as { hubUrl?: string }).hubUrl === 'string') {
    store.hubUrl = (cfgRes.value as { hubUrl: string }).hubUrl;
  }
  if (vaultsRes.status === 'fulfilled' && Array.isArray(vaultsRes.value)) {
    vaultsCache = vaultsRes.value;
  }
  if (prefRes.status === 'fulfilled' && prefRes.value && typeof prefRes.value === 'object') {
    const pr = prefRes.value as unknown as Partial<typeof prefsCache>;
    prefsCache = { ...prefsCache, ...pr };
    transport.setPrefs(prefsCache);
    store.defaultVaultId = prefsCache.defaultVaultId ?? '';
    store.compactMode = !!prefsCache.compactMode;
  }

  if (tokRes.status === 'fulfilled' && typeof tokRes.value === 'string' && tokRes.value.trim()) {
    transport.setToken(tokRes.value.trim());
    transport.startLoop();
    void transport
      .call<{ repos: CortexStore['cloudRepos'] }>('cloud.repos', {})
      .then((r) => {
        store.cloudRepos = r.repos ?? [];
        store.emit();
      })
      .catch(() => undefined);
  }

  renderApp();
  document.body.dataset.ready = '1';
}

void boot();
