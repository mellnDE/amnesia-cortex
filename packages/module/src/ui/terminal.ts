import { el } from './markdown.js';

const ANSI_COLORS: Record<number, string> = {
  30: 'ansi-black',
  31: 'ansi-red',
  32: 'ansi-green',
  33: 'ansi-yellow',
  34: 'ansi-blue',
  35: 'ansi-magenta',
  36: 'ansi-cyan',
  37: 'ansi-white',
  90: 'ansi-bright-black',
  91: 'ansi-bright-red',
  92: 'ansi-bright-green',
  93: 'ansi-bright-yellow',
  94: 'ansi-bright-blue',
  95: 'ansi-bright-magenta',
  96: 'ansi-bright-cyan',
  97: 'ansi-bright-white',
};

export interface TerminalHandlers {
  onInput: (data: string) => void;
  onSignal: (signal: 'SIGINT' | 'SIGTERM' | 'EOF' | 'SIGTSTP') => void;
  onResize: (cols: number, rows: number) => void;
}

/**
 * CSP-safe ANSI/VT terminal panel (no inline styles, CSS class SGR coloring, scrollback buffer,
 * keyboard capture + quick control keys for remote PTY sessions, wrapped CLIs, and tmux panes).
 */
export class TerminalPanel {
  readonly root: HTMLElement;
  private readonly screen: HTMLElement;
  private readonly inputLine: HTMLInputElement;
  private readonly resizeObs: ResizeObserver | null = null;
  private buffer = '';
  private lastCols = 100;
  private lastRows = 28;
  private activeSessionId: string | null = null;

  constructor(private readonly handlers: TerminalHandlers) {
    this.root = el('div', 'cx-term-wrap');

    const bar = el('div', 'cx-term-bar');
    const keys: { label: string; run: () => void }[] = [
      { label: 'Ctrl+C', run: () => handlers.onSignal('SIGINT') },
      { label: 'Ctrl+D', run: () => handlers.onSignal('EOF') },
      { label: 'Ctrl+Z', run: () => handlers.onSignal('SIGTSTP') },
      { label: 'Tab', run: () => handlers.onInput('\t') },
      { label: 'Esc', run: () => handlers.onInput('\x1b') },
      { label: '↑', run: () => handlers.onInput('\x1b[A') },
      { label: '↓', run: () => handlers.onInput('\x1b[B') },
      { label: 'Clear', run: () => this.clear() },
    ];
    for (const k of keys) {
      const b = el('button', 'cx-mini-btn', k.label);
      b.type = 'button';
      b.addEventListener('click', k.run);
      bar.append(b);
    }

    this.screen = el('div', 'cx-term-screen');
    this.screen.tabIndex = 0;
    this.screen.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'c' && !window.getSelection()?.toString()) {
        e.preventDefault();
        handlers.onSignal('SIGINT');
        return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        handlers.onSignal('EOF');
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        handlers.onInput('\r');
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        handlers.onInput('\x7f');
      } else if (e.key === 'Tab') {
        e.preventDefault();
        handlers.onInput('\t');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handlers.onInput('\x1b');
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        handlers.onInput('\x1b[A');
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        handlers.onInput('\x1b[B');
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handlers.onInput('\x1b[C');
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handlers.onInput('\x1b[D');
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        handlers.onInput(e.key);
      }
    });

    // Mobile/paste-friendly command line input below screen
    const cmdRow = el('form', 'cx-term-cmdrow');
    this.inputLine = el('input', 'cx-term-input');
    this.inputLine.type = 'text';
    this.inputLine.placeholder = 'Befehl eingeben + Enter (oder direkt oben tippen)…';
    const runBtn = el('button', 'cx-btn cx-btn-primary', 'Run');
    runBtn.type = 'submit';
    cmdRow.append(this.inputLine, runBtn);
    cmdRow.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = this.inputLine.value;
      this.inputLine.value = '';
      this.handlers.onInput(`${val}\r`);
    });

    this.root.append(bar, this.screen, cmdRow);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObs = new ResizeObserver(() => {
        const w = this.screen.clientWidth;
        const h = this.screen.clientHeight;
        if (w < 80 || h < 60) return;
        const cols = Math.max(40, Math.min(240, Math.floor((w - 20) / 7.8)));
        const rows = Math.max(10, Math.min(80, Math.floor((h - 16) / 17)));
        if (cols !== this.lastCols || rows !== this.lastRows) {
          this.lastCols = cols;
          this.lastRows = rows;
          this.handlers.onResize(cols, rows);
        }
      });
      this.resizeObs.observe(this.screen);
    }
  }

  bindSession(sessionId: string, scrollback?: string) {
    if (this.activeSessionId !== sessionId) {
      this.activeSessionId = sessionId;
      this.buffer = scrollback ?? '';
      this.render();
    } else if (scrollback && !this.buffer) {
      this.buffer = scrollback;
      this.render();
    }
  }

  append(chunk: string) {
    this.buffer += chunk;
    if (this.buffer.length > 96 * 1024) {
      this.buffer = this.buffer.slice(-64 * 1024);
    }
    this.render();
  }

  clear() {
    this.buffer = '';
    this.render();
  }

  private render() {
    const frag = document.createDocumentFragment();
    // Normalize carriage returns per line cleanly
    const raw = this.buffer.replace(/\x1b\[\?[0-9;]*[hl]/g, '').replace(/\x1b\]0;[^\x07]*\x07/g, '');
    let fgCls = '';
    let bold = false;
    const tokenRe = /(\x1b\[[0-9;]*[A-Za-z])/g;
    let last = 0;

    const pushText = (txt: string) => {
      if (!txt) return;
      // Handle basic \r line overwrite and \b backspace
      const cleaned = txt.replace(/[^\n]\x08/g, '');
      const span = el('span', [fgCls, bold ? 'ansi-bold' : ''].filter(Boolean).join(' '), cleaned);
      frag.append(span);
    };

    for (const m of raw.matchAll(tokenRe)) {
      const idx = m.index ?? 0;
      if (idx > last) pushText(raw.slice(last, idx));
      const seq = m[0];
      if (seq.endsWith('m')) {
        const codes = seq
          .slice(2, -1)
          .split(';')
          .map((n) => (n === '' ? 0 : Number(n)));
        for (const c of codes) {
          if (c === 0) {
            fgCls = '';
            bold = false;
          } else if (c === 1) {
            bold = true;
          } else if (c === 22) {
            bold = false;
          } else if (c === 39) {
            fgCls = '';
          } else if (ANSI_COLORS[c]) {
            fgCls = ANSI_COLORS[c];
          }
        }
      } else if (seq === '\x1b[2J' || seq === '\x1b[H') {
        // Ignore clear-screen control codes inside scrollback replay
      }
      last = idx + seq.length;
    }
    if (last < raw.length) pushText(raw.slice(last));

    this.screen.replaceChildren(frag);
    this.screen.scrollTop = this.screen.scrollHeight;
  }

  destroy() {
    this.resizeObs?.disconnect();
  }
}
