import { el } from './markdown.js';

export function renderDiffPatch(patch: string): HTMLElement {
  const wrap = el('div', 'cx-diff');
  if (!patch.trim()) {
    wrap.append(el('div', 'cx-muted cx-diff-empty', 'Keine Änderungen'));
    return wrap;
  }
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    let cls = 'cx-diff-line';
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
      cls += ' is-meta';
    } else if (line.startsWith('@@')) {
      cls += ' is-hunk';
    } else if (line.startsWith('+')) {
      cls += ' is-add';
    } else if (line.startsWith('-')) {
      cls += ' is-del';
    }
    wrap.append(el('div', cls, line || ' '));
  }
  return wrap;
}
