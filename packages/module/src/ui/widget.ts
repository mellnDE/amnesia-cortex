import type { SyncResponse } from '@cortex/protocol';
import { harnessIcon, uiIcon } from './icons.js';
import { el } from './markdown.js';
import './vault-types.js';

const STORAGE_KEY_TOKEN = 'cortex_hub_token';

async function loadWidget() {
  const init = await window.vault.ready();
  const en = init.lang === 'en';
  const root = document.getElementById('widget')!;

  const renderEmpty = (msg: string) => {
    const box = el('div', 'cw-wrap');
    const head = el('div', 'cw-head');
    head.append(uiIcon('brain', 'cw-ico'), el('strong', '', 'Cortex'));
    box.append(head, el('p', 'cw-muted', msg));
    root.replaceChildren(box);
  };

  let token = '';
  try {
    const stored = await window.vault.storage.get(STORAGE_KEY_TOKEN);
    if (typeof stored === 'string') token = stored.trim();
  } catch {
    // ignore
  }
  if (!token) {
    renderEmpty(en ? 'Open Cortex settings to connect your Hub token.' : 'Cortex-Einstellungen öffnen, um Hub-Token zu verbinden.');
    return;
  }

  const refresh = async () => {
    try {
      const sync = (await window.vault.backend.call('sync', { token, data: { cursor: 0, waitMs: 0, limit: 20 } })) as SyncResponse;
      const box = el('div', 'cw-wrap');
      const head = el('div', 'cw-head');
      const onlineNodes = sync.nodes.filter((n) => n.online).length;
      const activeCount = sync.sessions.filter((s) => s.status === 'running' || s.status === 'waiting_approval').length;
      const apprCount = sync.pendingApprovals.length + sync.pendingQuestions.length;

      head.append(
        uiIcon('brain', 'cw-ico'),
        el('strong', '', 'Cortex'),
        el('span', 'cw-pill', `${onlineNodes}/${sync.nodes.length} Nodes`),
        el('span', `cw-pill${apprCount > 0 ? ' is-warn' : ''}`, apprCount > 0 ? `${apprCount} Approvals` : `${activeCount} aktiv`),
      );
      box.append(head);

      const list = el('ul', 'cw-list');
      const items = sync.sessions.slice(0, 4);
      if (items.length === 0) {
        box.append(el('p', 'cw-muted', en ? 'No active sessions.' : 'Keine aktiven Sessions.'));
      } else {
        for (const s of items) {
          const li = el('li', 'cw-row');
          li.append(
            harnessIcon(s.harness, 'cw-ico-sm'),
            el('span', 'cw-title', s.title),
            el('span', 'cw-node', s.nodeName ?? s.nodeId),
            el('span', `cw-pill${s.status === 'waiting_approval' ? ' is-warn' : ''}`, s.status),
          );
          list.append(li);
        }
        box.append(list);
      }
      root.replaceChildren(box);
    } catch {
      renderEmpty(en ? 'Cortex Hub currently unreachable.' : 'Cortex Hub derzeit nicht erreichbar.');
    }
  };

  await refresh();
  setInterval(() => {
    if (document.visibilityState === 'visible') void refresh();
  }, 15_000);
}

void loadWidget();
