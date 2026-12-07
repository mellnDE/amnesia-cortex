import type { SessionInfo } from '@cortex/protocol';
import { harnessIcon, uiIcon } from '../icons.js';
import type { Texts } from '../i18n.js';
import { el } from '../markdown.js';
import type { CortexStore } from '../state.js';

export interface SidebarActions {
  onToggleRail: () => void;
  onNavigate: (path: string) => void;
  onSelectSession: (sessionId: string) => void;
  onSearchChange: (q: string) => void;
}

function statusDotClass(status: SessionInfo['status']): string {
  if (status === 'running') return 'cx-dot is-running';
  if (status === 'waiting_approval' || status === 'waiting_input') return 'cx-dot is-warn';
  if (status === 'error') return 'cx-dot is-err';
  if (status === 'idle' || status === 'completed') return 'cx-dot is-ok';
  return 'cx-dot is-off';
}

export function renderSidebar(store: CortexStore, T: Texts, actions: SidebarActions): HTMLElement {
  const aside = el('aside', `cx-sidebar${store.sidebarRail ? ' is-rail' : ''}`);
  aside.setAttribute('aria-label', T.appName);

  // Top controls
  const top = el('div', 'cx-sidebar-top');
  const railBtn = el('button', 'cx-icon-btn');
  railBtn.type = 'button';
  railBtn.title = 'Sidebar';
  railBtn.append(uiIcon('panel'));
  railBtn.addEventListener('click', actions.onToggleRail);

  const brand = el('button', 'cx-brand');
  brand.type = 'button';
  brand.append(uiIcon('brain', 'cx-ico cx-brand-ico'), el('span', 'cx-brand-name', T.appName));
  brand.addEventListener('click', () => actions.onNavigate(''));

  const newBtn = el('button', 'cx-icon-btn cx-new-icon');
  newBtn.type = 'button';
  newBtn.title = T.newSession;
  newBtn.append(uiIcon('plus'));
  newBtn.addEventListener('click', () => actions.onNavigate('new'));

  top.append(railBtn, brand, newBtn);
  aside.append(top);

  // Action rows (New Session, Approvals, Search)
  const nav = el('div', 'cx-sidebar-nav');

  const newRow = el('button', `cx-nav-item${store.route.page === 'new' ? ' is-active' : ''}`);
  newRow.type = 'button';
  newRow.append(uiIcon('plus'), el('span', 'cx-nav-label', T.newSession));
  newRow.addEventListener('click', () => actions.onNavigate('new'));
  nav.append(newRow);

  const pendingTotal = store.pendingApprovals.length + store.pendingQuestions.length;
  const apprRow = el('button', `cx-nav-item${store.route.page === 'approvals' ? ' is-active' : ''}${pendingTotal > 0 ? ' is-alert' : ''}`);
  apprRow.type = 'button';
  apprRow.append(uiIcon('shield'), el('span', 'cx-nav-label', T.approvalsBanner(pendingTotal)));
  if (pendingTotal > 0) {
    apprRow.append(el('span', 'cx-badge is-warn', String(pendingTotal)));
  }
  apprRow.addEventListener('click', () => actions.onNavigate('approvals'));
  nav.append(apprRow);

  const searchWrap = el('label', 'cx-nav-item cx-sidebar-search');
  searchWrap.append(uiIcon('search'));
  const searchInput = el('input');
  searchInput.type = 'search';
  searchInput.placeholder = T.searchSessions;
  searchInput.value = store.searchQuery;
  searchInput.addEventListener('input', () => actions.onSearchChange(searchInput.value));
  searchWrap.append(searchInput);
  nav.append(searchWrap);

  aside.append(nav);

  // Session groups
  const listWrap = el('div', 'cx-chat-list');
  const q = store.searchQuery.trim().toLowerCase();
  const filtered = store.sessions.filter(
    (s) =>
      !q ||
      s.title.toLowerCase().includes(q) ||
      s.cwd.toLowerCase().includes(q) ||
      (s.nodeName ?? '').toLowerCase().includes(q) ||
      s.harness.toLowerCase().includes(q),
  );

  const pinned = filtered.filter((s) => s.pinned);
  const unpinned = filtered.filter((s) => !s.pinned);
  const managedOnPrem = unpinned.filter((s) => (s.origin === 'managed' || s.origin === 'wrapped') && s.nodeKind !== 'cloud');
  const cloud = unpinned.filter((s) => s.origin === 'cloud-git' || s.nodeKind === 'cloud');
  const discovered = unpinned.filter((s) => s.origin === 'discovered' || s.origin === 'tmux');

  const renderGroup = (label: string, items: SessionInfo[]) => {
    if (!items.length) return;
    listWrap.append(el('div', 'cx-group-label', label));
    for (const s of items) {
      const active = store.route.page === 'session' && store.route.sessionId === s.id;
      const item = el('button', `cx-chat-item${active ? ' is-active' : ''}`);
      item.type = 'button';
      item.title = `${s.nodeName ?? s.nodeId} · ${s.cwd}`;
      item.append(harnessIcon(s.harness, 'cx-ico cx-ico-sm'));
      const textCol = el('div', 'cx-chat-text');
      textCol.append(el('span', 'cx-chat-title', s.title));
      textCol.append(el('span', 'cx-chat-sub', `${s.nodeName ?? s.nodeId}${s.gitBranch ? ` · ${s.gitBranch}` : ''}`));
      item.append(textCol);
      if ((s.unreadApprovals ?? 0) > 0) {
        item.append(el('span', 'cx-badge is-warn', String(s.unreadApprovals)));
      }
      item.append(el('span', statusDotClass(s.status)));
      item.addEventListener('click', () => actions.onSelectSession(s.id));
      listWrap.append(item);
    }
  };

  renderGroup(T.groupPinned, pinned);
  renderGroup(T.groupActive, managedOnPrem);
  renderGroup(T.groupCloud, cloud);
  renderGroup(T.groupDiscovered, discovered);

  if (!filtered.length) {
    listWrap.append(el('p', 'cx-empty-side', T.noSessions));
  }
  aside.append(listWrap);

  // Footer
  const foot = el('div', 'cx-sidebar-foot');
  const footLinks: { page: 'nodes' | 'cloud' | 'settings'; icon: 'server' | 'cloud' | 'settings'; label: string; extra?: string }[] = [
    {
      page: 'nodes',
      icon: 'server',
      label: T.navNodes,
      extra: `${store.nodes.filter((n) => n.online).length}/${store.nodes.length}`,
    },
    { page: 'cloud', icon: 'cloud', label: T.navCloud },
    { page: 'settings', icon: 'settings', label: T.navSettings },
  ];
  for (const l of footLinks) {
    const b = el('button', `cx-nav-item${store.route.page === l.page ? ' is-active' : ''}`);
    b.type = 'button';
    b.append(uiIcon(l.icon), el('span', 'cx-nav-label', l.label));
    if (l.extra) b.append(el('span', 'cx-badge', l.extra));
    b.addEventListener('click', () => actions.onNavigate(l.page));
    foot.append(b);
  }
  aside.append(foot);

  return aside;
}
