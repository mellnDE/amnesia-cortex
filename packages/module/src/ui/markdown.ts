export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function appendInline(parent: HTMLElement, text: string) {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\(([^\s)]+)\))/g;
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    const idx = m.index ?? 0;
    if (idx > last) parent.append(document.createTextNode(text.slice(last, idx)));
    const tok = m[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parent.append(el('code', 'cx-inline-code', tok.slice(1, -1)));
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parent.append(el('strong', '', tok.slice(2, -2)));
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      parent.append(el('em', '', tok.slice(1, -1)));
    } else if (m[2] && m[3]) {
      const label = m[2];
      const href = m[3].trim();
      const setLabel = (node: HTMLElement) => {
        if (label.startsWith('`') && label.endsWith('`') && label.length > 2) {
          node.append(el('code', 'cx-inline-code', label.slice(1, -1)));
        } else {
          node.textContent = label;
        }
      };
      if (/^https?:\/\//i.test(href)) {
        const a = el('a', 'cx-link');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        setLabel(a);
        parent.append(a);
      } else if (/^(?:javascript|data|vbscript):/i.test(href)) {
        parent.append(document.createTextNode(label));
      } else {
        const span = el('span', 'cx-link');
        span.title = href;
        setLabel(span);
        parent.append(span);
      }
    }
    last = idx + tok.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

export function renderMarkdown(markdown: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = /^```([a-zA-Z0-9._+-]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] || 'text';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const wrap = el('div', 'cx-code-block');
      const head = el('div', 'cx-code-head');
      head.append(el('span', 'cx-code-lang', lang));
      const copyBtn = el('button', 'cx-mini-btn', 'Copy');
      copyBtn.type = 'button';
      const codeText = codeLines.join('\n');
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(codeText).then(() => {
          copyBtn.textContent = '✓';
          setTimeout(() => (copyBtn.textContent = 'Copy'), 1200);
        }).catch(() => undefined);
      });
      head.append(copyBtn);
      const pre = el('pre', 'cx-code-pre');
      pre.append(el('code', '', codeText));
      wrap.append(head, pre);
      frag.append(wrap);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Headings
    const h = /^(#{1,4})\s+(.+)$/.exec(line);
    if (h) {
      const level = Math.min(4, h[1].length) as 1 | 2 | 3 | 4;
      const tag = (`h${level}` as 'h1' | 'h2' | 'h3' | 'h4');
      const node = el(tag, `cx-md-h cx-md-h${level}`);
      appendInline(node, h[2]);
      frag.append(node);
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const bq = el('blockquote', 'cx-md-quote');
      appendInline(bq, quoteLines.join(' '));
      frag.append(bq);
      continue;
    }

    // Bullet / ordered list
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const list = el(ordered ? 'ol' : 'ul', 'cx-md-list');
      while (i < lines.length && (/^\s*[-*+]\s+/.test(lines[i]) || /^\s*\d+\.\s+/.test(lines[i]))) {
        const itemText = lines[i].replace(/^\s*(?:[-*+]|\d+\.)\s+/, '');
        const li = el('li');
        appendInline(li, itemText);
        list.append(li);
        i++;
      }
      frag.append(list);
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^```/.test(lines[i]) &&
      !/^#{1,4}\s/.test(lines[i]) &&
      !lines[i].startsWith('>') &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = el('p', 'cx-md-p');
    appendInline(p, paraLines.join(' '));
    frag.append(p);
  }

  return frag;
}
