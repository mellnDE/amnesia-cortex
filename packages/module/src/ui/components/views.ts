import type { ApprovalDecision, HarnessKind, NodeInfo, SessionInfo } from '@cortex/protocol';
import type { Texts } from '../i18n.js';
import { harnessIcon, uiIcon } from '../icons.js';
import { el } from '../markdown.js';
import type { CortexStore } from '../state.js';
import type { CortexTransport, TransportPrefs } from '../transport.js';
import type { VaultSummary } from '../vault-types.js';
import { renderApprovalCard, renderQuestionCard } from './thread.js';

export interface ViewActions {
  onNavigate: (path: string) => void;
  onSaveSettings: (opts: { token: string; notifyApprovals: boolean; notifyCompleted: boolean; defaultVaultId: string; compactMode: boolean }) => Promise<void>;
  onDecideApproval: (approvalId: string, decision: ApprovalDecision) => void;
  onAnswerQuestion: (questionId: string, answers: Record<string, string | string[]>) => void;
  onToast: (msg: string, kind?: 'info' | 'err') => void;
}

export function renderHomeView(store: CortexStore, T: Texts, actions: ViewActions): HTMLElement {
  const wrap = el('div', 'cx-center-view');
  const hero = el('div', 'cx-hero');
  hero.append(uiIcon('brain', 'cx-ico cx-hero-ico'));
  hero.append(el('h1', 'cx-hero-title', T.appName));
  hero.append(el('p', 'cx-muted', T.subtitle));

  const quick = el('div', 'cx-quick-grid');
  const cards: { title: string; desc: string; route: string; icon: 'plus' | 'server' | 'cloud' | 'shield' }[] = [
    { title: T.newSession, desc: 'Claude Code, Codex, Antigravity oder Remote-Shell starten', route: 'new', icon: 'plus' },
    {
      title: T.navNodes,
      desc: `${store.nodes.filter((n) => n.online).length} / ${store.nodes.length} Rechner online`,
      route: 'nodes',
      icon: 'server',
    },
    { title: T.navCloud, desc: `${store.cloudRepos.length} Git-Repos für Cloud-Tasks`, route: 'cloud', icon: 'cloud' },
    {
      title: T.approvalsBanner(store.pendingApprovals.length + store.pendingQuestions.length),
      desc: 'Wartende Freigaben und Rückfragen prüfen',
      route: 'approvals',
      icon: 'shield',
    },
  ];

  for (const c of cards) {
    const b = el('button', 'cx-quick-card');
    b.type = 'button';
    b.append(uiIcon(c.icon, 'cx-ico'), el('strong', '', c.title), el('span', 'cx-muted', c.desc));
    b.addEventListener('click', () => actions.onNavigate(c.route));
    quick.append(b);
  }
  hero.append(quick);

  if (!store.connected && !store.lastError) {
    const notice = el('div', 'cx-warn-card');
    notice.append(el('span', '', T.noTokenShort));
    const btn = el('button', 'cx-btn cx-btn-primary', T.navSettings);
    btn.type = 'button';
    btn.addEventListener('click', () => actions.onNavigate('settings'));
    notice.append(btn);
    hero.append(notice);
  }
  wrap.append(hero);
  return wrap;
}

export function renderNewSessionView(
  store: CortexStore,
  T: Texts,
  transport: CortexTransport,
  actions: ViewActions,
): HTMLElement {
  const wrap = el('div', 'cx-center-view');
  const card = el('form', 'cx-panel-card');
  card.append(el('h2', '', T.newSession));

  const onlineNodes = store.nodes.filter((n) => n.online);
  if (onlineNodes.length === 0) {
    card.append(el('p', 'cx-muted', 'Derzeit ist kein Rechner online. Kopple zuerst einen privaten Rechner unter „Rechner & Pairing“.'));
    const b = el('button', 'cx-btn cx-btn-primary', T.pairNewNode);
    b.type = 'button';
    b.addEventListener('click', () => actions.onNavigate('nodes'));
    card.append(b);
    wrap.append(card);
    return wrap;
  }

  const nodeSel = el('select', 'cx-input');
  for (const n of onlineNodes) {
    const o = el('option', '', `${n.name} (${n.kind}, ${n.hostname})`);
    o.value = n.id;
    nodeSel.append(o);
  }

  const cwdSel = el('select', 'cx-input');
  const cwdCustom = el('input', 'cx-input');
  cwdCustom.type = 'text';
  cwdCustom.placeholder = 'Optionaler Unterordner oder exakter Pfad…';

  let selectedHarness: HarnessKind = 'claude';
  const harnessWrap = el('div', 'cx-harness-grid');
  const modelSel = el('select', 'cx-input');

  const updateNodeBindings = () => {
    const node = onlineNodes.find((n) => n.id === nodeSel.value) ?? onlineNodes[0];
    cwdSel.replaceChildren();
    for (const r of node.allowedRoots) {
      const o = el('option', '', r);
      o.value = r;
      cwdSel.append(o);
    }
    cwdCustom.value = node.allowedRoots[0] ?? '';

    harnessWrap.replaceChildren();
    const kinds: { k: HarnessKind; label: string }[] = [
      { k: 'claude', label: 'Claude Code' },
      { k: 'codex', label: 'OpenAI Codex' },
      { k: 'antigravity', label: 'Antigravity' },
      { k: 'shell', label: 'Remote Shell (PTY)' },
    ];
    for (const item of kinds) {
      const cap = node.capabilities.clis.find((c) => c.harness === item.k);
      const installed = item.k === 'shell' ? true : !!cap?.installed;
      const btn = el('button', `cx-harness-btn${selectedHarness === item.k ? ' is-selected' : ''}${!installed ? ' is-missing' : ''}`);
      btn.type = 'button';
      btn.append(harnessIcon(item.k), el('strong', '', item.label));
      btn.append(
        el(
          'span',
          'cx-muted',
          item.k === 'shell' ? 'Interaktives Terminal' : installed ? `${cap?.version ?? 'bereit'}${cap?.loggedIn ? ' · angemeldet' : ''}` : 'nicht erkannt',
        ),
      );
      btn.addEventListener('click', () => {
        selectedHarness = item.k;
        updateNodeBindings();
      });
      harnessWrap.append(btn);
    }

    const cli = node.capabilities.clis.find((c) => c.harness === selectedHarness);
    modelSel.replaceChildren(el('option', '', 'Standard-Modell'));
    (modelSel.firstChild as HTMLOptionElement).value = '';
    for (const m of cli?.models ?? []) {
      const o = el('option', '', m.name);
      o.value = m.id;
      modelSel.append(o);
    }
  };

  nodeSel.addEventListener('change', updateNodeBindings);
  cwdSel.addEventListener('change', () => {
    cwdCustom.value = cwdSel.value;
  });
  updateNodeBindings();

  const titleIn = el('input', 'cx-input');
  titleIn.type = 'text';
  titleIn.placeholder = 'Optionaler Session-Titel…';

  const promptIn = el('textarea', 'cx-input cx-textarea');
  promptIn.rows = 4;
  promptIn.placeholder = 'Erster Auftrag an den Agenten (oder leer lassen für interaktiven Start)…';

  const field = (label: string, control: HTMLElement) => {
    const f = el('label', 'cx-field');
    f.append(el('span', 'cx-field-lbl', label), control);
    return f;
  };

  const submit = el('button', 'cx-btn cx-btn-primary', 'Session starten');
  submit.type = 'submit';

  card.append(
    field('Zielrechner (On-Prem / Cloud)', nodeSel),
    field('Agent Harness', harnessWrap),
    field('Freigegebener Projektordner', cwdSel),
    field('Arbeitsverzeichnis (CWD)', cwdCustom),
    field('Modell', modelSel),
    field('Titel', titleIn),
    field('Start-Prompt', promptIn),
    submit,
  );

  card.addEventListener('submit', async (e) => {
    e.preventDefault();
    submit.disabled = true;
    try {
      const res = (await transport.call<{ session: SessionInfo }>('session.create', {
        nodeId: nodeSel.value,
        harness: selectedHarness,
        cwd: cwdCustom.value.trim() || cwdSel.value,
        title: titleIn.value.trim() || undefined,
        prompt: promptIn.value.trim() || undefined,
        config: modelSel.value ? { model: modelSel.value } : undefined,
      })) as { session: SessionInfo };
      transport.triggerImmediateSync();
      actions.onNavigate(`session/${encodeURIComponent(res.session.id)}`);
    } catch (err) {
      actions.onToast(err instanceof Error ? err.message : String(err), 'err');
      submit.disabled = false;
    }
  });

  wrap.append(card);
  return wrap;
}

export function renderApprovalsView(store: CortexStore, T: Texts, actions: ViewActions): HTMLElement {
  const wrap = el('div', 'cx-center-view');
  const card = el('div', 'cx-panel-card');
  card.append(el('h2', '', T.approvalsBanner(store.pendingApprovals.length + store.pendingQuestions.length)));

  if (store.pendingApprovals.length === 0 && store.pendingQuestions.length === 0) {
    card.append(el('p', 'cx-muted', 'Aktuell stehen keine Tool-Freigaben oder Rückfragen aus.'));
  } else {
    for (const a of store.pendingApprovals) {
      const link = el('button', 'cx-link-btn', `Zur Session ${a.sessionId}`);
      link.type = 'button';
      link.addEventListener('click', () => actions.onNavigate(`session/${encodeURIComponent(a.sessionId)}`));
      card.append(link, renderApprovalCard(a, T, actions.onDecideApproval));
    }
    for (const q of store.pendingQuestions) {
      const link = el('button', 'cx-link-btn', `Zur Session ${q.sessionId}`);
      link.type = 'button';
      link.addEventListener('click', () => actions.onNavigate(`session/${encodeURIComponent(q.sessionId)}`));
      card.append(link, renderQuestionCard(q, T, actions.onAnswerQuestion));
    }
  }
  wrap.append(card);
  return wrap;
}

export function renderNodesView(
  store: CortexStore,
  T: Texts,
  transport: CortexTransport,
  actions: ViewActions,
): HTMLElement {
  const wrap = el('div', 'cx-center-view');
  const card = el('div', 'cx-panel-card');
  const head = el('div', 'cx-row-between');
  head.append(el('h2', '', T.navNodes));

  const pairBtn = el('button', 'cx-btn cx-btn-primary', T.pairNewNode);
  pairBtn.type = 'button';
  head.append(pairBtn);
  card.append(head);

  const pairBox = el('div', 'cx-pair-box');
  const renderPairBox = () => {
    if (!store.lastPairResult) {
      pairBox.hidden = true;
      pairBox.replaceChildren();
      return;
    }
    const { code, cmd } = store.lastPairResult;
    pairBox.hidden = false;
    pairBox.replaceChildren(
      el('strong', '', T.pairStepTitle),
      el('div', 'cx-muted', T.pairExpires),
      el('div', 'cx-pair-code', code),
      el('pre', 'cx-cmd-box', cmd),
    );
    const cp = el('button', 'cx-btn', T.copy);
    cp.type = 'button';
    cp.addEventListener('click', () => {
      navigator.clipboard?.writeText(cmd).then(() => (cp.textContent = T.copied)).catch(() => undefined);
    });
    pairBox.append(cp);
  };
  renderPairBox();
  card.append(pairBox);

  pairBtn.addEventListener('click', async () => {
    pairBtn.disabled = true;
    try {
      const res = (await transport.call<{ code: string; expiresAt: string }>('pair.create', {})) as { code: string; expiresAt: string };
      const hubOrigin = store.hubUrl || 'https://cortex.deinedomain.de';
      const cmd = `npx @cortex/node pair --hub ${hubOrigin} --code ${res.code} --allow ~/projects && npx @cortex/node start`;
      store.lastPairResult = { code: res.code, cmd, expiresAt: res.expiresAt };
      renderPairBox();
    } catch (e) {
      actions.onToast(e instanceof Error ? e.message : String(e), 'err');
    } finally {
      pairBtn.disabled = false;
    }
  });

  if (store.nodes.length === 0) {
    card.append(el('p', 'cx-muted', T.noNodes));
  } else {
    for (const n of store.nodes) {
      card.append(renderNodeCard(n, T, transport, actions));
    }
  }
  wrap.append(card);
  return wrap;
}

function renderNodeCard(n: NodeInfo, T: Texts, transport: CortexTransport, actions: ViewActions): HTMLElement {
  const row = el('div', 'cx-node-card');
  const top = el('div', 'cx-row-between');
  const title = el('div', 'cx-row-gap');
  title.append(
    el('span', `cx-dot ${n.online ? 'is-ok' : 'is-off'}`),
    el('strong', '', n.name),
    el('span', 'cx-pill', n.kind),
    el('span', 'cx-muted', `${n.os} · ${n.hostname}`),
  );
  const del = el('button', 'cx-mini-btn cx-btn-danger-ghost', 'Entfernen');
  del.type = 'button';
  del.addEventListener('click', async () => {
    try {
      await transport.call('node.delete', { nodeId: n.id });
      transport.triggerImmediateSync();
    } catch (e) {
      actions.onToast(e instanceof Error ? e.message : String(e), 'err');
    }
  });
  top.append(title, del);
  row.append(top);

  const clis = el('div', 'cx-chips-wrap');
  for (const c of n.capabilities.clis) {
    if (!c.installed) continue;
    clis.append(el('span', 'cx-pill', `${c.harness} ${c.version ?? ''}${c.loggedIn ? ' ✓' : ''}`));
  }
  if (n.capabilities.tmuxAvailable) clis.append(el('span', 'cx-pill', 'tmux'));
  if (n.capabilities.gitAvailable) clis.append(el('span', 'cx-pill', 'git'));
  if (n.capabilities.ghAvailable) clis.append(el('span', 'cx-pill', 'gh'));
  row.append(clis);

  if (n.allowedRoots.length > 0) {
    row.append(el('div', 'cx-mono-path', `Ordner: ${n.allowedRoots.join(' | ')}`));
  }
  return row;
}

export function renderCloudView(
  store: CortexStore,
  T: Texts,
  transport: CortexTransport,
  actions: ViewActions,
): HTMLElement {
  const wrap = el('div', 'cx-center-view');
  const card = el('div', 'cx-panel-card');
  card.append(el('h2', '', T.navCloud));

  // Add Repo Form
  const addForm = el('form', 'cx-card-col');
  addForm.append(el('h3', '', T.cloudAddRepo));
  const rName = el('input', 'cx-input');
  rName.placeholder = 'Name (z. B. amnesia)';
  const rUrl = el('input', 'cx-input');
  rUrl.placeholder = 'Git URL (https://github.com/owner/repo.git)';
  const rBranch = el('input', 'cx-input');
  rBranch.value = 'main';
  rBranch.placeholder = 'Default-Branch (main)';
  const rToken = el('input', 'cx-input');
  rToken.type = 'password';
  rToken.placeholder = 'Optionaler GitHub PAT / Token (wird verschlüsselt gespeichert)';
  const addBtn = el('button', 'cx-btn', 'Repository speichern');
  addBtn.type = 'submit';
  addForm.append(rName, rUrl, rBranch, rToken, addBtn);
  addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!rName.value.trim() || !rUrl.value.trim()) return;
    try {
      const res = (await transport.call<{ repo: CortexStore['cloudRepos'][number] }>('cloud.repo_add', {
        name: rName.value.trim(),
        url: rUrl.value.trim(),
        defaultBranch: rBranch.value.trim() || 'main',
        repoToken: rToken.value.trim() || undefined,
      })) as { repo: CortexStore['cloudRepos'][number] };
      store.cloudRepos = [res.repo, ...store.cloudRepos];
      rName.value = '';
      rUrl.value = '';
      rToken.value = '';
      store.emit();
    } catch (err) {
      actions.onToast(err instanceof Error ? err.message : String(err), 'err');
    }
  });
  card.append(addForm);

  // Repo list & spawn task
  if (store.cloudRepos.length > 0) {
    card.append(el('h3', '', T.cloudSpawnTitle));
    for (const repo of store.cloudRepos) {
      const box = el('div', 'cx-node-card');
      const top = el('div', 'cx-row-between');
      top.append(el('strong', '', `${repo.name} (${repo.defaultBranch})`), el('span', 'cx-muted', repo.url));
      const del = el('button', 'cx-mini-btn cx-btn-danger-ghost', 'Löschen');
      del.type = 'button';
      del.addEventListener('click', async () => {
        await transport.call('cloud.repo_remove', { repoId: repo.id });
        store.cloudRepos = store.cloudRepos.filter((x) => x.id !== repo.id);
        store.emit();
      });
      top.append(del);
      box.append(top);

      const spawnForm = el('form', 'cx-row-gap');
      const hSel = el('select', 'cx-select-sm');
      for (const h of ['claude', 'codex', 'antigravity', 'shell']) {
        const o = el('option', '', h);
        o.value = h;
        hSel.append(o);
      }
      const brIn = el('input', 'cx-input');
      brIn.placeholder = 'Neuer Branch (auto)';
      const pIn = el('input', 'cx-input');
      pIn.placeholder = 'Aufgabe für Cloud-Agent…';
      const go = el('button', 'cx-btn cx-btn-primary', 'Starten');
      go.type = 'submit';
      spawnForm.append(hSel, brIn, pIn, go);
      spawnForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        go.disabled = true;
        try {
          const res = (await transport.call<{ session: SessionInfo }>('cloud.spawn', {
            repoId: repo.id,
            harness: hSel.value,
            branch: brIn.value.trim() || undefined,
            prompt: pIn.value.trim() || undefined,
          })) as { session: SessionInfo };
          transport.triggerImmediateSync();
          actions.onNavigate(`session/${encodeURIComponent(res.session.id)}`);
        } catch (err) {
          actions.onToast(err instanceof Error ? err.message : String(err), 'err');
          go.disabled = false;
        }
      });
      box.append(spawnForm);
      card.append(box);
    }
  }

  wrap.append(card);
  return wrap;
}

export function renderSettingsView(
  store: CortexStore,
  T: Texts,
  vaults: VaultSummary[],
  prefs: TransportPrefs,
  currentToken: string,
  actions: ViewActions,
): HTMLElement {
  const wrap = el('div', 'cx-center-view');
  const form = el('form', 'cx-panel-card');
  form.append(el('h2', '', T.connectTitle), el('p', 'cx-muted', T.connectDesc));

  if (store.hubUrl) {
    form.append(el('div', 'cx-mono-path', `Hub: ${store.hubUrl}`));
  }

  const tokIn = el('input', 'cx-input');
  tokIn.type = 'password';
  tokIn.value = currentToken;
  tokIn.placeholder = 'ctx_ui_…';

  const notifAppr = el('input');
  notifAppr.type = 'checkbox';
  notifAppr.checked = prefs.notifyApprovals;

  const notifDone = el('input');
  notifDone.type = 'checkbox';
  notifDone.checked = prefs.notifyCompleted;

  const compactChk = el('input');
  compactChk.type = 'checkbox';
  compactChk.checked = store.compactMode;

  const vaultSel = el('select', 'cx-input');
  vaultSel.append(el('option', '', '— Kein Standard-Vault —'));
  (vaultSel.firstChild as HTMLOptionElement).value = '';
  for (const v of vaults) {
    const o = el('option', '', v.name);
    o.value = v.id;
    if (v.id === store.defaultVaultId) o.selected = true;
    vaultSel.append(o);
  }

  const checkRow = (cb: HTMLInputElement, label: string) => {
    const l = el('label', 'cx-check-row');
    l.append(cb, el('span', '', label));
    return l;
  };

  const saveBtn = el('button', 'cx-btn cx-btn-primary', T.saveConnect);
  saveBtn.type = 'submit';

  form.append(
    el('label', 'cx-field', T.hubTokenLabel),
    tokIn,
    el('h3', '', T.notifyHeading),
    checkRow(notifAppr, T.notifyApprovals),
    checkRow(notifDone, T.notifyDone),
    el('label', 'cx-field', T.defaultVaultLabel),
    vaultSel,
    checkRow(compactChk, T.compactMode),
    saveBtn,
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    saveBtn.disabled = true;
    try {
      await actions.onSaveSettings({
        token: tokIn.value.trim(),
        notifyApprovals: notifAppr.checked,
        notifyCompleted: notifDone.checked,
        defaultVaultId: vaultSel.value,
        compactMode: compactChk.checked,
      });
    } finally {
      saveBtn.disabled = false;
    }
  });

  wrap.append(form);
  return wrap;
}
