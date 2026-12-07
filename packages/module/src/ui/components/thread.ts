import type { ApprovalDecision, ApprovalRequest, SessionInfo, TimelineEvent, UserQuestion } from '@cortex/protocol';
import { renderDiffPatch } from '../diff.js';
import type { Texts } from '../i18n.js';
import { harnessIcon, uiIcon } from '../icons.js';
import { el, renderMarkdown } from '../markdown.js';

export interface ThreadActions {
  onResume: (session: SessionInfo) => void;
  onFork: (session: SessionInfo) => void;
  onPin: (session: SessionInfo) => void;
  onSaveToVault: (session: SessionInfo, markdownSummary: string) => void;
  onCloseSession: (session: SessionInfo) => void;
  onToggleWide: () => void;
  onToggleInspector: () => void;
  onDecideApproval: (approvalId: string, decision: ApprovalDecision) => void;
  onAnswerQuestion: (questionId: string, answers: Record<string, string | string[]>) => void;
}

type CoalescedItem =
  | { kind: 'user'; id: string; text: string; ts: string; attachments?: { name: string }[] }
  | { kind: 'assistant'; id: string; text: string; ts: string }
  | { kind: 'thinking'; id: string; text: string; ts: string }
  | { kind: 'tool'; callId: string; name: string; title: string; command?: string; filePath?: string; output: string; diff: string; state: string; ts: string }
  | { kind: 'approval'; approval: ApprovalRequest }
  | { kind: 'question'; question: UserQuestion }
  | { kind: 'plan'; items: { title: string; status: string }[]; ts: string }
  | { kind: 'artifact'; name: string; mime?: string; dataBase64?: string; text?: string; ts: string }
  | { kind: 'error'; message: string; ts: string };

function coalesceEvents(events: TimelineEvent[], pendingApprovals: ApprovalRequest[], pendingQuestions: UserQuestion[]): CoalescedItem[] {
  const items: CoalescedItem[] = [];
  const toolsById = new Map<string, Extract<CoalescedItem, { kind: 'tool' }>>();
  let openAssistant: Extract<CoalescedItem, { kind: 'assistant' }> | null = null;
  let openThinking: Extract<CoalescedItem, { kind: 'thinking' }> | null = null;

  for (const ev of events) {
    switch (ev.type) {
      case 'user_message':
        openAssistant = null;
        openThinking = null;
        items.push({ kind: 'user', id: ev.id, text: ev.text, ts: ev.ts, attachments: ev.attachments });
        break;
      case 'thinking_delta':
        if (!openThinking) {
          openThinking = { kind: 'thinking', id: ev.thinkingId ?? `th_${items.length}`, text: ev.text, ts: ev.ts };
          items.push(openThinking);
        } else {
          openThinking.text += ev.text;
        }
        break;
      case 'thinking':
        openThinking = null;
        items.push({ kind: 'thinking', id: ev.id, text: ev.text, ts: ev.ts });
        break;
      case 'text_delta':
        openThinking = null;
        if (!openAssistant) {
          openAssistant = { kind: 'assistant', id: ev.messageId ?? `asst_${items.length}`, text: ev.text, ts: ev.ts };
          items.push(openAssistant);
        } else {
          openAssistant.text += ev.text;
        }
        break;
      case 'assistant_message':
        openThinking = null;
        if (openAssistant) {
          openAssistant.text = ev.text;
          openAssistant = null;
        } else {
          items.push({ kind: 'assistant', id: ev.id, text: ev.text, ts: ev.ts });
        }
        break;
      case 'tool_call': {
        openAssistant = null;
        openThinking = null;
        const t: Extract<CoalescedItem, { kind: 'tool' }> = {
          kind: 'tool',
          callId: ev.callId,
          name: ev.name,
          title: ev.title,
          command: ev.command,
          filePath: ev.filePath,
          output: '',
          diff: '',
          state: ev.state,
          ts: ev.ts,
        };
        toolsById.set(ev.callId, t);
        items.push(t);
        break;
      }
      case 'tool_update': {
        const t = toolsById.get(ev.callId);
        if (t) {
          if (ev.title) t.title = ev.title;
          if (ev.state) t.state = ev.state;
          if (ev.outputDelta) t.output += ev.outputDelta;
          if (ev.diff) t.diff += ev.diff;
        }
        break;
      }
      case 'tool_result': {
        const t = toolsById.get(ev.callId);
        if (t) {
          t.state = ev.state;
          if (ev.output) t.output = ev.output;
          if (ev.diff) t.diff = ev.diff;
        }
        break;
      }
      case 'approval_request': {
        const live = pendingApprovals.find((a) => a.id === ev.approval.id);
        items.push({ kind: 'approval', approval: live ?? ev.approval });
        break;
      }
      case 'approval_resolved': {
        for (const it of items) {
          if (it.kind === 'approval' && it.approval.id === ev.approvalId) {
            it.approval = { ...it.approval, status: ev.status, chosenOptionId: ev.chosenOptionId, feedback: ev.feedback };
          }
        }
        break;
      }
      case 'user_question': {
        const live = pendingQuestions.find((q) => q.id === ev.question.id);
        items.push({ kind: 'question', question: live ?? ev.question });
        break;
      }
      case 'user_question_answered': {
        for (const it of items) {
          if (it.kind === 'question' && it.question.id === ev.questionId) {
            it.question = { ...it.question, status: 'answered', answers: ev.answers };
          }
        }
        break;
      }
      case 'plan_update':
        items.push({ kind: 'plan', items: ev.items, ts: ev.ts });
        break;
      case 'artifact':
        items.push({ kind: 'artifact', name: ev.name, mime: ev.mime, dataBase64: ev.dataBase64, text: ev.text, ts: ev.ts });
        break;
      case 'error':
        items.push({ kind: 'error', message: ev.message, ts: ev.ts });
        break;
    }
  }

  // Ensure any live pending approval/question is always visible even if event history wasn't loaded
  for (const a of pendingApprovals) {
    if (!items.some((i) => i.kind === 'approval' && i.approval.id === a.id)) {
      items.push({ kind: 'approval', approval: a });
    }
  }
  for (const q of pendingQuestions) {
    if (!items.some((i) => i.kind === 'question' && i.question.id === q.id)) {
      items.push({ kind: 'question', question: q });
    }
  }

  return items;
}

export function buildVaultMarkdownExport(session: SessionInfo, events: TimelineEvent[]): string {
  const items = coalesceEvents(events, [], []);
  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **Harness:** ${session.harness}`,
    `- **Node:** ${session.nodeName ?? session.nodeId}`,
    `- **Ordner:** \`${session.cwd}\``,
    ...(session.gitBranch ? [`- **Branch:** \`${session.gitBranch}\``] : []),
    `- **Exportiert:** ${new Date().toISOString()}`,
    '',
    '---',
    '',
  ];
  for (const it of items) {
    if (it.kind === 'user') {
      lines.push(`## Nutzer`, '', it.text, '');
    } else if (it.kind === 'assistant') {
      lines.push(`## Agent`, '', it.text, '');
    } else if (it.kind === 'tool') {
      lines.push(`### Tool: ${it.title} (${it.state})`, '');
      if (it.output) lines.push('```', it.output.slice(0, 4000), '```', '');
      if (it.diff) lines.push('```diff', it.diff.slice(0, 4000), '```', '');
    }
  }
  return lines.join('\n');
}

function renderContextRing(used?: number, windowSize?: number): SVGSVGElement | null {
  if (!used || !windowSize || windowSize <= 0) return null;
  const pct = Math.min(1, Math.max(0, used / windowSize));
  const r = 8;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - pct);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 22 22');
  svg.setAttribute('class', 'cx-ctx-ring');
  const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
  title.textContent = `Context: ${used.toLocaleString()} / ${windowSize.toLocaleString()} (${Math.round(pct * 100)}%)`;
  svg.append(title);

  const bg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  bg.setAttribute('cx', '11');
  bg.setAttribute('cy', '11');
  bg.setAttribute('r', String(r));
  bg.setAttribute('fill', 'none');
  bg.setAttribute('stroke', 'currentColor');
  bg.setAttribute('stroke-opacity', '0.2');
  bg.setAttribute('stroke-width', '2.5');

  const fg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  fg.setAttribute('cx', '11');
  fg.setAttribute('cy', '11');
  fg.setAttribute('r', String(r));
  fg.setAttribute('fill', 'none');
  fg.setAttribute('stroke', 'currentColor');
  fg.setAttribute('stroke-width', '2.5');
  fg.setAttribute('stroke-dasharray', String(circ.toFixed(2)));
  fg.setAttribute('stroke-dashoffset', String(offset.toFixed(2)));
  fg.setAttribute('transform', 'rotate(-90 11 11)');

  svg.append(bg, fg);
  return svg;
}

export function renderApprovalCard(
  a: ApprovalRequest,
  T: Texts,
  onDecide: (approvalId: string, decision: ApprovalDecision) => void,
): HTMLElement {
  const card = el('div', `cx-approval-card is-${a.status}`);
  const head = el('div', 'cx-approval-head');
  head.append(uiIcon('shield', 'cx-ico cx-ico-sm'), el('strong', '', a.title));
  if (a.riskLevel) head.append(el('span', `cx-pill is-risk-${a.riskLevel}`, a.riskLevel));
  head.append(el('span', `cx-pill is-${a.status}`, a.status));
  card.append(head);

  if (a.description) card.append(el('p', 'cx-muted', a.description));
  if (a.command) {
    const pre = el('pre', 'cx-cmd-box');
    pre.append(el('code', '', a.command));
    card.append(pre);
  }
  if (a.filePath) card.append(el('div', 'cx-mono-path', a.filePath));
  if (a.diff) card.append(renderDiffPatch(a.diff));

  if (a.status === 'pending') {
    const fb = el('input', 'cx-input');
    fb.type = 'text';
    fb.placeholder = T.feedbackPlaceholder;
    card.append(fb);

    const btns = el('div', 'cx-approval-actions');
    for (const opt of a.options) {
      const isDeny = opt.kind === 'reject_once' || opt.kind === 'reject_always';
      const isPrimary = opt.kind === 'allow_once';
      const b = el('button', `cx-btn${isPrimary ? ' cx-btn-primary' : isDeny ? ' cx-btn-danger' : ''}`, opt.label);
      b.type = 'button';
      b.addEventListener('click', () => {
        b.disabled = true;
        onDecide(a.id, {
          optionId: opt.id,
          feedback: fb.value.trim() || undefined,
          allowForSession: opt.kind === 'allow_session',
        });
      });
      btns.append(b);
    }
    card.append(btns);
  } else if (a.feedback) {
    card.append(el('p', 'cx-muted', `Feedback: ${a.feedback}`));
  }

  return card;
}

export function renderQuestionCard(
  q: UserQuestion,
  T: Texts,
  onAnswer: (questionId: string, answers: Record<string, string | string[]>) => void,
): HTMLElement {
  const card = el('div', `cx-approval-card is-${q.status}`);
  const head = el('div', 'cx-approval-head');
  head.append(uiIcon('note', 'cx-ico cx-ico-sm'), el('strong', '', 'Rückfrage vom Agenten'));
  head.append(el('span', `cx-pill is-${q.status}`, q.status));
  card.append(head);

  if (q.status === 'pending') {
    const selected: Record<string, string | string[]> = {};
    const form = el('form', 'cx-question-form');

    for (const item of q.questions) {
      const key = item.header || item.id || item.question;
      const box = el('div', 'cx-q-item');
      if (item.header) box.append(el('div', 'cx-q-header', item.header));
      box.append(el('div', 'cx-q-text', item.question));

      if (item.options && item.options.length > 0) {
        const chips = el('div', 'cx-q-chips');
        const set = new Set<string>();
        for (const opt of item.options) {
          const c = el('button', 'cx-chip');
          c.type = 'button';
          c.append(el('span', '', opt.label));
          c.addEventListener('click', () => {
            if (item.multiSelect) {
              if (set.has(opt.label)) set.delete(opt.label);
              else set.add(opt.label);
              c.setAttribute('aria-pressed', String(set.has(opt.label)));
              selected[key] = [...set];
            } else {
              for (const sib of chips.querySelectorAll('button')) sib.setAttribute('aria-pressed', 'false');
              c.setAttribute('aria-pressed', 'true');
              selected[key] = opt.label;
            }
          });
          chips.append(c);
        }
        box.append(chips);
      }

      const custom = el('input', 'cx-input');
      custom.type = 'text';
      custom.placeholder = 'Oder eigene Antwort eingeben…';
      custom.addEventListener('input', () => {
        if (custom.value.trim()) selected[key] = custom.value.trim();
      });
      box.append(custom);
      form.append(box);
    }

    const submit = el('button', 'cx-btn cx-btn-primary', T.submitAnswer);
    submit.type = 'submit';
    form.append(submit);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submit.disabled = true;
      onAnswer(q.id, selected);
    });
    card.append(form);
  } else if (q.answers) {
    card.append(el('pre', 'cx-cmd-box', JSON.stringify(q.answers, null, 2)));
  }

  return card;
}

export function renderSessionHeader(
  session: SessionInfo,
  events: TimelineEvent[],
  T: Texts,
  wideMode: boolean,
  inspectorOpen: boolean,
  actions: ThreadActions,
): HTMLElement {
  const header = el('header', 'cx-session-header');

  const left = el('div', 'cx-sh-left');
  left.append(harnessIcon(session.harness, 'cx-ico'));
  const titleWrap = el('div', 'cx-sh-titles');
  titleWrap.append(el('div', 'cx-sh-title', session.title));
  const subParts = [session.nodeName ?? session.nodeId, session.cwd];
  if (session.gitBranch) subParts.push(`⎇ ${session.gitBranch}`);
  titleWrap.append(el('div', 'cx-sh-sub', subParts.join(' · ')));
  left.append(titleWrap);
  header.append(left);

  const right = el('div', 'cx-sh-actions');
  right.append(el('span', `cx-status-pill is-${session.status}`, session.status));

  const ring = renderContextRing(session.usage?.contextUsed, session.usage?.contextWindow);
  if (ring) right.append(ring);

  if (session.origin === 'discovered' || session.origin === 'tmux') {
    const resBtn = el('button', 'cx-btn cx-btn-primary', T.resumeBtn);
    resBtn.type = 'button';
    resBtn.addEventListener('click', () => actions.onResume(session));
    right.append(resBtn);
  }

  const pinBtn = el('button', `cx-mini-btn${session.pinned ? ' is-on' : ''}`);
  pinBtn.type = 'button';
  pinBtn.title = session.pinned ? T.unpinBtn : T.pinBtn;
  pinBtn.append(uiIcon('pin', 'cx-ico cx-ico-xs'));
  pinBtn.addEventListener('click', () => actions.onPin(session));
  right.append(pinBtn);

  if (session.origin === 'managed' && (session.harness === 'claude' || session.harness === 'codex')) {
    const forkBtn = el('button', 'cx-mini-btn', T.forkBtn);
    forkBtn.type = 'button';
    forkBtn.addEventListener('click', () => actions.onFork(session));
    right.append(forkBtn);
  }

  const vaultBtn = el('button', 'cx-mini-btn', T.saveNoteBtn);
  vaultBtn.type = 'button';
  vaultBtn.addEventListener('click', () => actions.onSaveToVault(session, buildVaultMarkdownExport(session, events)));
  right.append(vaultBtn);

  const wideBtn = el('button', `cx-mini-btn${wideMode ? ' is-on' : ''}`, T.wideToggle);
  wideBtn.type = 'button';
  wideBtn.addEventListener('click', actions.onToggleWide);
  right.append(wideBtn);

  const inspBtn = el('button', `cx-mini-btn${inspectorOpen ? ' is-on' : ''}`, T.inspectorToggle);
  inspBtn.type = 'button';
  inspBtn.addEventListener('click', actions.onToggleInspector);
  right.append(inspBtn);

  const closeBtn = el('button', 'cx-mini-btn cx-btn-danger-ghost');
  closeBtn.type = 'button';
  closeBtn.title = T.closeSessionBtn;
  closeBtn.append(uiIcon('x', 'cx-ico cx-ico-xs'));
  closeBtn.addEventListener('click', () => actions.onCloseSession(session));
  right.append(closeBtn);

  header.append(right);
  return header;
}

export function renderThread(
  session: SessionInfo,
  events: TimelineEvent[],
  pendingApprovals: ApprovalRequest[],
  pendingQuestions: UserQuestion[],
  T: Texts,
  actions: ThreadActions,
): HTMLElement {
  const wrap = el('div', 'cx-thread');
  const items = coalesceEvents(events, pendingApprovals, pendingQuestions);

  if (items.length === 0) {
    const empty = el('div', 'cx-thread-empty');
    empty.append(harnessIcon(session.harness, 'cx-ico cx-ico-lg'));
    empty.append(el('p', 'cx-muted', session.previewText || `${session.harness.toUpperCase()} · ${session.cwd}`));
    if (session.origin === 'discovered') {
      const btn = el('button', 'cx-btn cx-btn-primary', T.resumeBtn);
      btn.type = 'button';
      btn.addEventListener('click', () => actions.onResume(session));
      empty.append(btn);
    }
    wrap.append(empty);
    return wrap;
  }

  for (const it of items) {
    if (it.kind === 'user') {
      const msg = el('div', 'cx-msg is-user');
      const bubble = el('div', 'cx-user-bubble');
      if (it.attachments?.length) {
        const atts = el('div', 'cx-msg-atts');
        for (const a of it.attachments) atts.append(el('span', 'cx-pill', a.name));
        bubble.append(atts);
      }
      bubble.append(el('div', 'cx-user-text', it.text));
      msg.append(bubble);
      wrap.append(msg);
    } else if (it.kind === 'thinking') {
      const det = el('details', 'cx-thinking');
      det.append(el('summary', 'cx-thinking-sum', T.thinkingLabel));
      det.append(el('div', 'cx-thinking-body', it.text));
      wrap.append(det);
    } else if (it.kind === 'assistant') {
      const msg = el('div', 'cx-msg is-assistant');
      msg.append(renderMarkdown(it.text));
      wrap.append(msg);
    } else if (it.kind === 'tool') {
      const det = el('details', `cx-tool-card is-${it.state}`);
      if (it.state === 'running' || it.state === 'error' || it.diff) det.open = true;
      const sum = el('summary', 'cx-tool-sum');
      sum.append(el('span', `cx-dot is-${it.state === 'done' ? 'ok' : it.state === 'error' || it.state === 'denied' ? 'err' : 'running'}`));
      sum.append(el('span', 'cx-tool-title', it.title));
      sum.append(el('span', 'cx-pill', it.state));
      det.append(sum);
      if (it.command) {
        const cmd = el('pre', 'cx-cmd-box');
        cmd.append(el('code', '', it.command));
        det.append(cmd);
      }
      if (it.diff) det.append(renderDiffPatch(it.diff));
      if (it.output) {
        const out = el('pre', 'cx-tool-out');
        out.append(el('code', '', it.output));
        det.append(out);
      }
      wrap.append(det);
    } else if (it.kind === 'approval') {
      wrap.append(renderApprovalCard(it.approval, T, actions.onDecideApproval));
    } else if (it.kind === 'question') {
      wrap.append(renderQuestionCard(it.question, T, actions.onAnswerQuestion));
    } else if (it.kind === 'plan') {
      const card = el('div', 'cx-plan-card');
      card.append(el('div', 'cx-plan-title', 'Plan'));
      for (const step of it.items) {
        const row = el('div', `cx-plan-step is-${step.status}`);
        row.append(el('span', 'cx-plan-mark', step.status === 'completed' ? '✓' : step.status === 'in_progress' ? '●' : '○'));
        row.append(el('span', '', step.title));
        card.append(row);
      }
      wrap.append(card);
    } else if (it.kind === 'artifact') {
      const card = el('div', 'cx-artifact-card');
      card.append(el('strong', '', it.name));
      if (it.dataBase64 && it.mime?.startsWith('image/')) {
        const img = el('img', 'cx-artifact-img');
        img.src = `data:${it.mime};base64,${it.dataBase64}`;
        img.alt = it.name;
        card.append(img);
      } else if (it.text) {
        card.append(el('pre', 'cx-tool-out', it.text));
      }
      wrap.append(card);
    } else if (it.kind === 'error') {
      wrap.append(el('div', 'cx-error-banner', it.message));
    }
  }

  return wrap;
}
