import type { FileTreeEntry, GitDiffFile, GitStatus, SessionInfo } from '@cortex/protocol';
import { renderDiffPatch } from '../diff.js';
import type { Texts } from '../i18n.js';
import { uiIcon } from '../icons.js';
import { el } from '../markdown.js';
import type { CortexStore } from '../state.js';
import { TerminalPanel } from '../terminal.js';
import type { CortexTransport } from '../transport.js';

export class InspectorPanel {
  readonly root: HTMLElement;
  private readonly headTabs: HTMLElement;
  private readonly body: HTMLElement;
  private readonly terminalPanel: TerminalPanel;
  private readonly termContainer: HTMLElement;
  private readonly gitContainer: HTMLElement;
  private readonly filesContainer: HTMLElement;
  private readonly agentContainer: HTMLElement;

  private activeSession: SessionInfo | null = null;
  private gitStatus: GitStatus | null = null;
  private gitDiffs: GitDiffFile[] = [];
  private branches: { current: string | null; branches: string[] } | null = null;
  private fileEntries: FileTreeEntry[] = [];
  private previewFile: { path: string; content: string } | null = null;
  private lastTerminalSeq = 0;

  constructor(
    private readonly store: CortexStore,
    private T: Texts,
    private readonly transport: CortexTransport,
    private readonly onAttachFile: (path: string, content: string) => void,
    private readonly onToast: (msg: string, kind?: 'info' | 'err') => void,
  ) {
    this.root = el('aside', 'cx-inspector');
    this.headTabs = el('div', 'cx-insp-head');
    this.body = el('div', 'cx-insp-body');
    this.root.append(this.headTabs, this.body);

    this.terminalPanel = new TerminalPanel({
      onInput: (data) => {
        if (!this.activeSession) return;
        void this.transport.call('terminal.input', { sessionId: this.activeSession.id, input: data }).catch(() => undefined);
      },
      onSignal: (signal) => {
        if (!this.activeSession) return;
        void this.transport.call('terminal.signal', { sessionId: this.activeSession.id, signal }).catch(() => undefined);
      },
      onResize: (cols, rows) => {
        if (!this.activeSession) return;
        void this.transport.call('terminal.resize', { sessionId: this.activeSession.id, cols, rows }).catch(() => undefined);
      },
    });

    this.termContainer = el('div', 'cx-insp-pane');
    const termActions = el('div', 'cx-pane-bar');
    const openPtyBtn = el('button', 'cx-mini-btn', 'Shell öffnen / verbinden');
    openPtyBtn.type = 'button';
    openPtyBtn.addEventListener('click', () => void this.openTerminal());
    const expandBtn = el('button', 'cx-mini-btn');
    expandBtn.type = 'button';
    expandBtn.title = 'Vollbild';
    expandBtn.append(uiIcon('expand', 'cx-ico cx-ico-xs'));
    expandBtn.addEventListener('click', () => {
      this.store.terminalFullscreen = !this.store.terminalFullscreen;
      this.store.emit();
    });
    termActions.append(openPtyBtn, expandBtn);
    this.termContainer.append(termActions, this.terminalPanel.root);

    this.gitContainer = el('div', 'cx-insp-pane cx-scroll-pane');
    this.filesContainer = el('div', 'cx-insp-pane cx-scroll-pane');
    this.agentContainer = el('div', 'cx-insp-pane cx-scroll-pane');

    this.body.append(this.termContainer, this.gitContainer, this.filesContainer, this.agentContainer);
  }

  setTexts(T: Texts) {
    this.T = T;
    this.renderTabs();
  }

  private async openTerminal() {
    if (!this.activeSession) return;
    try {
      const res = (await this.transport.call<{ scrollback?: string }>('terminal.open', {
        sessionId: this.activeSession.id,
        cwd: this.activeSession.cwd,
        cols: 120,
        rows: 32,
      })) as { scrollback?: string };
      this.terminalPanel.bindSession(this.activeSession.id, res?.scrollback);
    } catch (e) {
      this.onToast(e instanceof Error ? e.message : String(e), 'err');
    }
  }

  update(session: SessionInfo | null) {
    const changedSession = session?.id !== this.activeSession?.id;
    this.activeSession = session;
    this.root.hidden = !session || !this.store.inspectorOpen;
    this.root.classList.toggle('is-fullscreen', this.store.terminalFullscreen && this.store.inspectorTab === 'terminal');

    if (!session) return;

    if (changedSession) {
      this.lastTerminalSeq = 0;
      this.gitStatus = null;
      this.gitDiffs = [];
      this.fileEntries = [];
      this.previewFile = null;
      this.terminalPanel.bindSession(session.id);
      if (this.store.inspectorTab === 'git') void this.refreshGit();
      if (this.store.inspectorTab === 'files') void this.refreshFiles();
    }

    // Stream terminal events cleanly by seq
    const events = this.store.getEvents(session.id);
    for (const ev of events) {
      const seq = ev.seq ?? 0;
      if (seq > 0 && seq <= this.lastTerminalSeq) continue;
      if (seq > this.lastTerminalSeq) this.lastTerminalSeq = seq;
      if (ev.type === 'terminal_data') {
        this.terminalPanel.append(ev.data);
      } else if (ev.type === 'terminal_exit') {
        this.terminalPanel.append(`\r\n[Prozess beendet: ${ev.code ?? 0}]\r\n`);
      }
    }

    this.renderTabs();
    this.termContainer.hidden = this.store.inspectorTab !== 'terminal';
    this.gitContainer.hidden = this.store.inspectorTab !== 'git';
    this.filesContainer.hidden = this.store.inspectorTab !== 'files';
    this.agentContainer.hidden = this.store.inspectorTab !== 'agent';

    if (this.store.inspectorTab === 'agent') {
      this.renderAgent(session);
    }
  }

  private renderTabs() {
    const tabs: { id: CortexStore['inspectorTab']; label: string; icon: 'terminal' | 'git' | 'folder' | 'brain' }[] = [
      { id: 'terminal', label: this.T.tabTerminal, icon: 'terminal' },
      { id: 'git', label: this.T.tabGit, icon: 'git' },
      { id: 'files', label: this.T.tabFiles, icon: 'folder' },
      { id: 'agent', label: this.T.tabAgent, icon: 'brain' },
    ];
    this.headTabs.replaceChildren(
      ...tabs.map((t) => {
        const b = el('button', `cx-tab${this.store.inspectorTab === t.id ? ' is-active' : ''}`);
        b.type = 'button';
        b.append(uiIcon(t.icon, 'cx-ico cx-ico-xs'), el('span', '', t.label));
        b.addEventListener('click', () => {
          this.store.inspectorTab = t.id;
          if (t.id === 'git' && !this.gitStatus) void this.refreshGit();
          if (t.id === 'files' && this.fileEntries.length === 0) void this.refreshFiles();
          this.store.emit();
        });
        return b;
      }),
    );
  }

  private async refreshGit() {
    if (!this.activeSession) return;
    try {
      const [status, diffs, branches] = await Promise.all([
        this.transport.call<GitStatus>('git.status', { nodeId: this.activeSession.nodeId, cwd: this.activeSession.cwd }),
        this.transport.call<GitDiffFile[]>('git.diff', { nodeId: this.activeSession.nodeId, cwd: this.activeSession.cwd }),
        this.transport.call<{ current: string | null; branches: string[] }>('git.branches', {
          nodeId: this.activeSession.nodeId,
          cwd: this.activeSession.cwd,
        }),
      ]);
      this.gitStatus = status;
      this.gitDiffs = diffs;
      this.branches = branches;
      this.renderGit();
    } catch (e) {
      this.gitContainer.replaceChildren(el('p', 'cx-error-banner', e instanceof Error ? e.message : String(e)));
    }
  }

  private renderGit() {
    const s = this.activeSession;
    const st = this.gitStatus;
    if (!s || !st) return;

    const out: HTMLElement[] = [];
    const bar = el('div', 'cx-pane-bar');
    bar.append(el('span', 'cx-pill', st.isRepo ? `⎇ ${st.branch ?? 'detached'}` : 'Kein Git-Repo'));
    if (st.ahead > 0 || st.behind > 0) bar.append(el('span', 'cx-pill', `↑${st.ahead} ↓${st.behind}`));
    const refBtn = el('button', 'cx-mini-btn', 'Aktualisieren');
    refBtn.type = 'button';
    refBtn.addEventListener('click', () => void this.refreshGit());
    bar.append(refBtn);
    out.push(bar);

    if (st.isRepo) {
      if (this.branches && this.branches.branches.length > 0) {
        const brRow = el('div', 'cx-row-gap');
        const sel = el('select', 'cx-select-sm');
        for (const b of this.branches.branches) {
          const o = el('option', '', b);
          o.value = b;
          if (b === this.branches.current) o.selected = true;
          sel.append(o);
        }
        sel.addEventListener('change', async () => {
          try {
            await this.transport.call('git.checkout', { nodeId: s.nodeId, cwd: s.cwd, branch: sel.value });
            await this.refreshGit();
          } catch (e) {
            this.onToast(e instanceof Error ? e.message : String(e), 'err');
          }
        });
        brRow.append(el('span', 'cx-muted', 'Branch:'), sel);
        out.push(brRow);
      }

      if (st.files.length > 0) {
        const list = el('div', 'cx-git-files');
        for (const f of st.files) {
          const row = el('div', 'cx-git-file');
          row.append(el('span', 'cx-pill', `${f.indexStatus}${f.worktreeStatus}`));
          const pathBtn = el('button', 'cx-link-btn', f.path);
          pathBtn.type = 'button';
          pathBtn.addEventListener('click', async () => {
            this.gitDiffs = await this.transport.call<GitDiffFile[]>('git.diff', {
              nodeId: s.nodeId,
              cwd: s.cwd,
              path: f.path,
            });
            this.renderGit();
          });
          row.append(pathBtn);

          const stg = el('button', 'cx-mini-btn', f.indexStatus !== '.' && f.indexStatus !== '?' ? 'Unstage' : 'Stage');
          stg.type = 'button';
          stg.addEventListener('click', async () => {
            const unstage = f.indexStatus !== '.' && f.indexStatus !== '?';
            await this.transport.call(unstage ? 'git.unstage' : 'git.stage', { nodeId: s.nodeId, cwd: s.cwd, paths: [f.path] });
            await this.refreshGit();
          });
          row.append(stg);
          list.append(row);
        }
        out.push(list);
      }

      for (const d of this.gitDiffs) {
        out.push(el('div', 'cx-subhead', `${d.path}${d.staged ? ' (staged)' : ''}`));
        out.push(renderDiffPatch(d.patch));
      }

      // Commit / Push / PR actions
      const commitForm = el('form', 'cx-card-col');
      const msgIn = el('input', 'cx-input');
      msgIn.type = 'text';
      msgIn.placeholder = 'Commit-Nachricht…';
      const btns = el('div', 'cx-row-gap');
      const commitBtn = el('button', 'cx-btn cx-btn-primary', this.T.commitBtn);
      commitBtn.type = 'submit';
      const pushBtn = el('button', 'cx-btn', this.T.pushBtn);
      pushBtn.type = 'button';
      pushBtn.addEventListener('click', async () => {
        try {
          await this.transport.call('git.push', { nodeId: s.nodeId, cwd: s.cwd, setUpstream: true, branch: st.branch ?? undefined });
          this.onToast('Push erfolgreich');
          await this.refreshGit();
        } catch (e) {
          this.onToast(e instanceof Error ? e.message : String(e), 'err');
        }
      });
      const prBtn = el('button', 'cx-btn', this.T.prBtn);
      prBtn.type = 'button';
      prBtn.addEventListener('click', async () => {
        try {
          const r = (await this.transport.call<{ url?: string }>('git.pr', {
            nodeId: s.nodeId,
            cwd: s.cwd,
            title: msgIn.value.trim() || s.title,
          })) as { url?: string };
          this.onToast(r.url ? `PR erstellt: ${r.url}` : 'PR erstellt');
        } catch (e) {
          this.onToast(e instanceof Error ? e.message : String(e), 'err');
        }
      });
      btns.append(commitBtn, pushBtn, prBtn);
      commitForm.append(msgIn, btns);
      commitForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!msgIn.value.trim()) return;
        try {
          await this.transport.call('git.commit', { nodeId: s.nodeId, cwd: s.cwd, message: msgIn.value.trim(), stageAll: true });
          msgIn.value = '';
          this.onToast('Commit erstellt');
          await this.refreshGit();
        } catch (err) {
          this.onToast(err instanceof Error ? err.message : String(err), 'err');
        }
      });
      out.push(commitForm);
    }

    this.gitContainer.replaceChildren(...out);
  }

  private async refreshFiles() {
    if (!this.activeSession) return;
    try {
      const res = await this.transport.call<{ entries: FileTreeEntry[] }>('workspace.files', {
        nodeId: this.activeSession.nodeId,
        cwd: this.activeSession.cwd,
        depth: 3,
      });
      this.fileEntries = res.entries ?? [];
      this.renderFiles();
    } catch (e) {
      this.filesContainer.replaceChildren(el('p', 'cx-error-banner', e instanceof Error ? e.message : String(e)));
    }
  }

  private renderFiles() {
    const s = this.activeSession;
    if (!s) return;
    const out: HTMLElement[] = [];

    const bar = el('div', 'cx-pane-bar');
    bar.append(el('span', 'cx-mono-path', s.cwd));
    const refBtn = el('button', 'cx-mini-btn', 'Aktualisieren');
    refBtn.type = 'button';
    refBtn.addEventListener('click', () => void this.refreshFiles());
    bar.append(refBtn);
    out.push(bar);

    if (this.previewFile) {
      const card = el('div', 'cx-code-block');
      const head = el('div', 'cx-code-head');
      head.append(el('span', 'cx-code-lang', this.previewFile.path));
      const attBtn = el('button', 'cx-mini-btn', 'An Composer');
      attBtn.type = 'button';
      attBtn.addEventListener('click', () => {
        if (this.previewFile) this.onAttachFile(this.previewFile.path, this.previewFile.content);
      });
      const closeBtn = el('button', 'cx-mini-btn', '×');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', () => {
        this.previewFile = null;
        this.renderFiles();
      });
      head.append(attBtn, closeBtn);
      const pre = el('pre', 'cx-code-pre');
      pre.append(el('code', '', this.previewFile.content));
      card.append(head, pre);
      out.push(card);
    }

    const list = el('div', 'cx-file-tree');
    for (const f of this.fileEntries) {
      const row = el('button', `cx-tree-row is-${f.type}`);
      row.type = 'button';
      row.append(uiIcon(f.type === 'dir' ? 'folder' : 'file', 'cx-ico cx-ico-xs'), el('span', '', f.path));
      if (f.type === 'file') {
        row.addEventListener('click', async () => {
          try {
            const res = await this.transport.call<{ path: string; content: string }>('workspace.read', {
              nodeId: s.nodeId,
              cwd: s.cwd,
              path: f.path,
            });
            this.previewFile = { path: res.path, content: res.content };
            this.renderFiles();
          } catch (e) {
            this.onToast(e instanceof Error ? e.message : String(e), 'err');
          }
        });
      }
      list.append(row);
    }
    out.push(list);
    this.filesContainer.replaceChildren(...out);
  }

  private renderAgent(session: SessionInfo) {
    const out: HTMLElement[] = [];
    const u = session.usage;
    const stats = el('div', 'cx-stat-grid');
    stats.append(
      this.statBox(String(u?.tokensIn ?? 0), 'Tokens In'),
      this.statBox(String(u?.tokensOut ?? 0), 'Tokens Out'),
      this.statBox(u?.costUsd !== undefined ? `$${u.costUsd.toFixed(4)}` : '—', 'Kosten'),
    );
    out.push(stats);

    const meta = session.meta;
    if (meta?.mcpServers?.length) {
      out.push(el('div', 'cx-subhead', 'MCP Server'));
      for (const m of meta.mcpServers) {
        const r = el('div', 'cx-meta-row');
        r.append(el('span', '', m.name), el('span', 'cx-pill', m.status ?? 'connected'));
        out.push(r);
      }
    }
    if (meta?.skills?.length) {
      out.push(el('div', 'cx-subhead', 'Skills'));
      const chips = el('div', 'cx-chips-wrap');
      for (const sk of meta.skills) chips.append(el('span', 'cx-pill', sk));
      out.push(chips);
    }
    if (meta?.tools?.length) {
      out.push(el('div', 'cx-subhead', 'Verfügbare Tools'));
      const chips = el('div', 'cx-chips-wrap');
      for (const tl of meta.tools) chips.append(el('span', 'cx-pill', tl));
      out.push(chips);
    }
    this.agentContainer.replaceChildren(...out);
  }

  private statBox(val: string, lbl: string): HTMLElement {
    const b = el('div', 'cx-stat-box');
    b.append(el('strong', '', val), el('span', 'cx-muted', lbl));
    return b;
  }
}
