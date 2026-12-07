const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(viewBox: string, cls: string, children: (SVGElement | null)[]): SVGSVGElement {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', viewBox);
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  if (cls) s.setAttribute('class', cls);
  for (const c of children) if (c) s.appendChild(c);
  return s;
}

function path(d: string, fill?: string): SVGPathElement {
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', d);
  if (fill) p.setAttribute('fill', fill);
  return p;
}

function circle(cx: number, cy: number, r: number): SVGCircleElement {
  const c = document.createElementNS(SVG_NS, 'circle');
  c.setAttribute('cx', String(cx));
  c.setAttribute('cy', String(cy));
  c.setAttribute('r', String(r));
  return c;
}

function rect(x: number, y: number, w: number, h: number, rx = 2): SVGRectElement {
  const r = document.createElementNS(SVG_NS, 'rect');
  r.setAttribute('x', String(x));
  r.setAttribute('y', String(y));
  r.setAttribute('width', String(w));
  r.setAttribute('height', String(h));
  r.setAttribute('rx', String(rx));
  return r;
}

export function harnessIcon(harness: string, cls = 'cx-ico'): SVGSVGElement {
  if (harness === 'claude') {
    // Crisp starburst mark inspired by Claude
    return svgEl('0 0 24 24', `${cls} is-claude`, [
      path('M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9'),
      circle(12, 12, 2.2),
    ]);
  }
  if (harness === 'codex') {
    // Hexagonal code core
    return svgEl('0 0 24 24', `${cls} is-codex`, [
      path('M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5L12 2.5z'),
      path('M9.5 9.5L7 12l2.5 2.5M14.5 9.5L17 12l-2.5 2.5M12.7 8.5l-1.4 7'),
    ]);
  }
  if (harness === 'antigravity') {
    // Twin orbital / delta mark
    return svgEl('0 0 24 24', `${cls} is-agy`, [
      path('M12 3l7.5 16.5-4.5-2.5-3 2-3-2-4.5 2.5L12 3z'),
      path('M12 9v5'),
    ]);
  }
  // Shell / Terminal
  return svgEl('0 0 24 24', `${cls} is-shell`, [
    rect(3, 4, 18, 16, 3),
    path('M7.5 9.5l3 2.5-3 2.5M12.5 14.5h4'),
  ]);
}

export function uiIcon(
  name:
    | 'plus'
    | 'search'
    | 'panel'
    | 'server'
    | 'cloud'
    | 'settings'
    | 'shield'
    | 'terminal'
    | 'git'
    | 'folder'
    | 'file'
    | 'send'
    | 'stop'
    | 'paperclip'
    | 'note'
    | 'pin'
    | 'fork'
    | 'check'
    | 'x'
    | 'copy'
    | 'chevron'
    | 'refresh'
    | 'expand'
    | 'brain',
  cls = 'cx-ico',
): SVGSVGElement {
  switch (name) {
    case 'plus':
      return svgEl('0 0 24 24', cls, [path('M12 5v14M5 12h14')]);
    case 'search':
      return svgEl('0 0 24 24', cls, [circle(11, 11, 7), path('M20 20l-3.8-3.8')]);
    case 'panel':
      return svgEl('0 0 24 24', cls, [rect(3, 4, 18, 16, 2), path('M9 4v16')]);
    case 'server':
      return svgEl('0 0 24 24', cls, [rect(3, 4, 18, 6, 2), rect(3, 14, 18, 6, 2), path('M7 7h.01M7 17h.01')]);
    case 'cloud':
      return svgEl('0 0 24 24', cls, [path('M7 18h10a4 4 0 0 0 .8-7.92A5.5 5.5 0 0 0 7.2 8.7 4 4 0 0 0 7 18z')]);
    case 'settings':
      return svgEl('0 0 24 24', cls, [
        circle(12, 12, 3),
        path('M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4'),
      ]);
    case 'shield':
      return svgEl('0 0 24 24', cls, [path('M12 3l7 3v5c0 4.8-3 8.8-7 10-4-1.2-7-5.2-7-10V6l7-3z')]);
    case 'terminal':
      return svgEl('0 0 24 24', cls, [path('M5 7l5 5-5 5M12 17h7')]);
    case 'git':
      return svgEl('0 0 24 24', cls, [circle(6, 6, 2.5), circle(18, 6, 2.5), circle(6, 18, 2.5), path('M6 8.5v7M18 8.5c0 4.5-6 3.5-12 7')]);
    case 'folder':
      return svgEl('0 0 24 24', cls, [path('M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z')]);
    case 'file':
      return svgEl('0 0 24 24', cls, [path('M6 3h8l4 4v14H6V3z'), path('M14 3v4h4')]);
    case 'send':
      return svgEl('0 0 24 24', cls, [path('M12 19V5M6 11l6-6 6 6')]);
    case 'stop':
      return svgEl('0 0 24 24', cls, [rect(6, 6, 12, 12, 2)]);
    case 'paperclip':
      return svgEl('0 0 24 24', cls, [path('M21 11.5l-8.4 8.4a5 5 0 0 1-7.1-7.1l9.2-9.2a3.3 3.3 0 0 1 4.7 4.7L10 17.7a1.6 1.6 0 0 1-2.3-2.3l8.1-8.1')]);
    case 'note':
      return svgEl('0 0 24 24', cls, [rect(4, 3, 16, 18, 2), path('M8 8h8M8 12h8M8 16h5')]);
    case 'pin':
      return svgEl('0 0 24 24', cls, [path('M15 4l5 5-3 3v4l-5-5-4 4-1-1 4-4-5-5h4l3-3z')]);
    case 'fork':
      return svgEl('0 0 24 24', cls, [circle(6, 6, 2), circle(18, 6, 2), circle(12, 18, 2), path('M6 8v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V8M12 13v3')]);
    case 'check':
      return svgEl('0 0 24 24', cls, [path('M5 13l4 4L19 7')]);
    case 'x':
      return svgEl('0 0 24 24', cls, [path('M6 6l12 12M18 6l-12 12')]);
    case 'copy':
      return svgEl('0 0 24 24', cls, [rect(9, 9, 11, 11, 2), path('M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1')]);
    case 'chevron':
      return svgEl('0 0 24 24', cls, [path('M9 6l6 6-6 6')]);
    case 'refresh':
      return svgEl('0 0 24 24', cls, [path('M20 11a8 8 0 1 0 2 5M20 4v7h-7')]);
    case 'expand':
      return svgEl('0 0 24 24', cls, [path('M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7')]);
    case 'brain':
      return svgEl('0 0 24 24', cls, [
        path('M9.5 4a3.5 3.5 0 0 0-3.5 3.5c0 .4.1.8.2 1.2A3.5 3.5 0 0 0 4 12a3.5 3.5 0 0 0 2.2 3.2A3.5 3.5 0 0 0 9.5 20h2V4h-2z'),
        path('M14.5 4a3.5 3.5 0 0 1 3.5 3.5c0 .4-.1.8-.2 1.2A3.5 3.5 0 0 1 20 12a3.5 3.5 0 0 1-2.2 3.2A3.5 3.5 0 0 1 14.5 20h-2V4h2z'),
      ]);
  }
}
