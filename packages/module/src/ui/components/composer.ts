import type { Attachment, EffortLevel, FileTreeEntry, NodeInfo, SessionConfig, SessionInfo } from '@cortex/protocol';
import type { Texts } from '../i18n.js';
import { uiIcon } from '../icons.js';
import { el } from '../markdown.js';
import type { RecentNote } from '../vault-types.js';

export interface ComposerActions {
  onSend: (text: string, attachments: Attachment[], mode: 'prompt' | 'steer') => void;
  onInterrupt: () => void;
  onConfigChange: (config: SessionConfig) => void;
  onLoadFiles: () => Promise<FileTreeEntry[]>;
  onReadFile: (path: string) => Promise<string>;
  onListRecentNotes: () => Promise<RecentNote[]>;
  onReadNote: (vaultId: string, path: string) => Promise<string>;
}

/**
 * Elevated Amnesia-styled pill composer with `/` slash-command menu, `@` workspace file picker,
 * Amnesia Vault note context picker, and runtime model / effort / permission controls.
 */
export class ComposerWidget {
  readonly root: HTMLElement;
  private readonly textarea: HTMLTextAreaElement;
  private readonly attRow: HTMLElement;
  private readonly popover: HTMLElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly steerToggle: HTMLButtonElement;
  private readonly modelSel: HTMLSelectElement;
  private readonly effortSel: HTMLSelectElement;
  private readonly modeSel: HTMLSelectElement;

  private attachments: Attachment[] = [];
  private steerMode = false;
  private currentSession: SessionInfo | null = null;
  private currentNode: NodeInfo | null = null;
  private popKind: 'none' | 'slash' | 'file' | 'note' = 'none';

  constructor(
    private T: Texts,
    private readonly actions: ComposerActions,
  ) {
    this.root = el('div', 'cx-composer');

    this.popover = el('div', 'cx-popover');
    this.popover.hidden = true;
    this.root.append(this.popover);

    this.attRow = el('div', 'cx-attachments');
    this.attRow.hidden = true;
    this.root.append(this.attRow);

    this.textarea = el('textarea', 'cx-input');
    this.textarea.rows = 1;
    this.textarea.placeholder = T.composerPlaceholder;
    this.textarea.addEventListener('input', () => {
      this.textarea.rows = Math.min(8, Math.max(1, this.textarea.value.split('\n').length));
      this.updateSendState();
      const val = this.textarea.value;
      if (val.startsWith('/') && !val.includes(' ')) {
        this.openSlashMenu(val);
      } else if (val.endsWith('@')) {
        void this.openFilePicker();
      } else if (this.popKind === 'slash' || this.popKind === 'file') {
        this.closePopover();
      }
    });
    this.textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.popKind !== 'none') {
        this.closePopover();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.submit();
      }
    });
    this.root.append(this.textarea);

    const bar = el('div', 'cx-composer-bar');

    const noteBtn = el('button', 'cx-mini-btn');
    noteBtn.type = 'button';
    noteBtn.append(uiIcon('note', 'cx-ico cx-ico-xs'), el('span', '', T.attachNote));
    noteBtn.addEventListener('click', () => void this.openNotePicker());
    bar.append(noteBtn);

    const fileBtn = el('button', 'cx-mini-btn');
    fileBtn.type = 'button';
    fileBtn.append(uiIcon('paperclip', 'cx-ico cx-ico-xs'), el('span', '', T.attachFile));
    fileBtn.addEventListener('click', () => void this.openFilePicker());
    bar.append(fileBtn);

    this.modelSel = el('select', 'cx-select-sm');
    this.modelSel.title = 'Model';
    this.modelSel.addEventListener('change', () => {
      if (this.modelSel.value) this.actions.onConfigChange({ model: this.modelSel.value });
    });
    bar.append(this.modelSel);

    this.effortSel = el('select', 'cx-select-sm');
    this.effortSel.title = 'Thinking Effort';
    for (const e of ['', 'low', 'medium', 'high', 'xhigh', 'max']) {
      const opt = el('option', '', e || 'Effort: Auto');
      opt.value = e;
      this.effortSel.append(opt);
    }
    this.effortSel.addEventListener('change', () => {
      if (this.effortSel.value) this.actions.onConfigChange({ effort: this.effortSel.value as EffortLevel });
    });
    bar.append(this.effortSel);

    this.modeSel = el('select', 'cx-select-sm');
    this.modeSel.title = 'Permission Mode';
    for (const m of ['', 'default', 'plan', 'acceptEdits', 'on-request', 'never']) {
      const opt = el('option', '', m || 'Mode: Default');
      opt.value = m;
      this.modeSel.append(opt);
    }
    this.modeSel.addEventListener('change', () => {
      if (this.modeSel.value) this.actions.onConfigChange({ permissionMode: this.modeSel.value });
    });
    bar.append(this.modeSel);

    bar.append(el('span', 'cx-spacer'));

    this.steerToggle = el('button', 'cx-mini-btn', T.steer);
    this.steerToggle.type = 'button';
    this.steerToggle.hidden = true;
    this.steerToggle.setAttribute('aria-pressed', 'false');
    this.steerToggle.addEventListener('click', () => {
      this.steerMode = !this.steerMode;
      this.steerToggle.setAttribute('aria-pressed', String(this.steerMode));
      this.updateSendState();
    });
    bar.append(this.steerToggle);

    this.sendBtn = el('button', 'cx-send');
    this.sendBtn.type = 'button';
    this.sendBtn.append(uiIcon('send'));
    this.sendBtn.addEventListener('click', () => {
      if (this.isRunning() && !this.textarea.value.trim() && !this.steerMode) {
        this.actions.onInterrupt();
      } else {
        this.submit();
      }
    });
    bar.append(this.sendBtn);

    this.root.append(bar);
  }

  setTexts(T: Texts) {
    this.T = T;
    this.textarea.placeholder = T.composerPlaceholder;
    this.steerToggle.textContent = T.steer;
  }

  bind(session: SessionInfo, node: NodeInfo | null) {
    this.currentSession = session;
    this.currentNode = node;

    const cliModels = node?.capabilities.clis.find((c) => c.harness === session.harness)?.models ?? session.meta?.models ?? [];
    const curModel = session.config?.model ?? '';
    this.modelSel.replaceChildren(el('option', '', curModel || 'Model: Auto'));
    (this.modelSel.firstChild as HTMLOptionElement).value = '';
    for (const m of cliModels) {
      const o = el('option', '', m.name);
      o.value = m.id;
      if (m.id === curModel) o.selected = true;
      this.modelSel.append(o);
    }
    this.effortSel.value = session.config?.effort ?? '';
    this.modeSel.value = session.config?.permissionMode ?? '';

    const running = this.isRunning();
    this.steerToggle.hidden = !(running && session.harness === 'codex');
    this.updateSendState();
  }

  private isRunning(): boolean {
    return this.currentSession?.status === 'running';
  }

  private updateSendState() {
    const hasText = this.textarea.value.trim().length > 0 || this.attachments.length > 0;
    const stopMode = this.isRunning() && !hasText;
    this.sendBtn.classList.toggle('is-stop', stopMode);
    this.sendBtn.replaceChildren(uiIcon(stopMode ? 'stop' : 'send'));
    this.sendBtn.disabled = !hasText && !stopMode;
    this.sendBtn.title = stopMode ? this.T.stop : this.steerMode ? this.T.steer : this.T.send;
  }

  addAttachment(att: Attachment) {
    this.attachments.push(att);
    this.renderAttachments();
    this.updateSendState();
  }

  private renderAttachments() {
    if (this.attachments.length === 0) {
      this.attRow.hidden = true;
      this.attRow.replaceChildren();
      return;
    }
    this.attRow.hidden = false;
    this.attRow.replaceChildren(
      ...this.attachments.map((a, idx) => {
        const chip = el('span', 'cx-att-chip');
        chip.append(el('span', '', a.name));
        const rm = el('button', 'cx-att-rm', '×');
        rm.type = 'button';
        rm.addEventListener('click', () => {
          this.attachments.splice(idx, 1);
          this.renderAttachments();
          this.updateSendState();
        });
        chip.append(rm);
        return chip;
      }),
    );
  }

  private closePopover() {
    this.popKind = 'none';
    this.popover.hidden = true;
    this.popover.replaceChildren();
  }

  private openSlashMenu(filter: string) {
    const builtIn: { name: string; description?: string; source?: string }[] = [
      { name: '/compact', description: 'Kontext komprimieren' },
      { name: '/clear', description: 'Konversation zurücksetzen' },
      { name: '/review', description: 'Änderungen reviewen' },
      { name: '/status', description: 'Session-Status anzeigen' },
    ];
    const dyn = this.currentSession?.meta?.slashCommands ?? [];
    const merged = [...dyn, ...builtIn.filter((b) => !dyn.some((d) => d.name === b.name))].filter((c) =>
      c.name.toLowerCase().includes(filter.toLowerCase()),
    );
    if (!merged.length) return this.closePopover();
    this.popKind = 'slash';
    this.popover.hidden = false;
    this.popover.replaceChildren(
      el('div', 'cx-pop-head', 'Slash Commands'),
      ...merged.slice(0, 10).map((c) => {
        const item = el('button', 'cx-pop-item');
        item.type = 'button';
        item.append(el('strong', '', c.name), el('span', 'cx-muted', c.description ?? c.source ?? ''));
        item.addEventListener('click', () => {
          this.textarea.value = `${c.name} `;
          this.closePopover();
          this.textarea.focus();
          this.updateSendState();
        });
        return item;
      }),
    );
  }

  private async openFilePicker() {
    this.popKind = 'file';
    this.popover.hidden = false;
    this.popover.replaceChildren(el('div', 'cx-pop-head', 'Workspace-Dateien'));
    try {
      const files = (await this.actions.onLoadFiles()).filter((f) => f.type === 'file').slice(0, 30);
      if (!files.length) {
        this.popover.append(el('div', 'cx-muted cx-pop-empty', 'Keine Dateien gefunden'));
        return;
      }
      for (const f of files) {
        const item = el('button', 'cx-pop-item');
        item.type = 'button';
        item.append(uiIcon('file', 'cx-ico cx-ico-xs'), el('span', '', f.path));
        item.addEventListener('click', async () => {
          this.closePopover();
          const content = await this.actions.onReadFile(f.path).catch(() => '');
          this.addAttachment({ kind: 'file', name: f.path, path: f.path, content: content.slice(0, 16_000) });
        });
        this.popover.append(item);
      }
    } catch {
      this.popover.append(el('div', 'cx-muted cx-pop-empty', 'Dateien konnten nicht geladen werden'));
    }
  }

  private async openNotePicker() {
    this.popKind = 'note';
    this.popover.hidden = false;
    this.popover.replaceChildren(el('div', 'cx-pop-head', 'Amnesia Vault-Notiz anhängen'));
    try {
      const notes = await this.actions.onListRecentNotes();
      if (!notes.length) {
        this.popover.append(el('div', 'cx-muted cx-pop-empty', 'Keine Notizen verfügbar oder Recht fehlt'));
        return;
      }
      for (const n of notes.slice(0, 15)) {
        const item = el('button', 'cx-pop-item');
        item.type = 'button';
        item.append(uiIcon('note', 'cx-ico cx-ico-xs'), el('span', '', `${n.vaultName} / ${n.path}`));
        item.addEventListener('click', async () => {
          this.closePopover();
          const content = await this.actions.onReadNote(n.vaultId, n.path).catch(() => '');
          if (content) {
            this.addAttachment({ kind: 'note', name: n.path, path: n.path, vaultId: n.vaultId, content: content.slice(0, 24_000) });
          }
        });
        this.popover.append(item);
      }
    } catch {
      this.popover.append(el('div', 'cx-muted cx-pop-empty', 'Recht notes:recent / notes:read fehlt'));
    }
  }

  private submit() {
    const text = this.textarea.value.trim();
    if (!text && this.attachments.length === 0) return;
    const atts = [...this.attachments];
    const mode = this.isRunning() && this.steerMode ? 'steer' : 'prompt';
    this.textarea.value = '';
    this.textarea.rows = 1;
    this.attachments = [];
    this.renderAttachments();
    this.closePopover();
    this.updateSendState();
    this.actions.onSend(text || 'Siehe angehängten Kontext.', atts, mode);
  }
}
