#!/usr/bin/env node
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('2.1.300 (Claude Code)\n');
  process.exit(0);
}
if (argv.includes('--help')) {
  process.stdout.write('Usage: claude [options]\n  --thinking-display <mode>\n  --effort <level>\n  --fork-session\n  --resume <id>\n');
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, email: 'dev@example.com', subscriptionType: 'max' }) + '\n');
  process.exit(0);
}

const sessionId = argv.includes('--resume') ? `${argv[argv.indexOf('--resume') + 1]}${argv.includes('--fork-session') ? '-fork' : ''}` : 'claude_sess_mock_1';
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pendingReqId = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.type === 'control_request') {
    const rid = msg.request_id;
    const sub = msg.request?.subtype;
    if (sub === 'initialize') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: rid, response: {} } });
      out({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        model: 'claude-opus-4-6',
        tools: ['Bash', 'Read', 'Edit'],
        slash_commands: [{ name: '/compact', description: 'Compact conversation' }],
        mcp_servers: [{ name: 'filesystem', status: 'connected' }],
        skills: ['refactor'],
      });
    } else if (sub === 'interrupt') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: rid, response: {} } });
      out({ type: 'result', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } });
    } else {
      out({ type: 'control_response', response: { subtype: 'success', request_id: rid, response: {} } });
    }
    return;
  }

  if (msg.type === 'control_response') {
    const resp = msg.response?.response ?? {};
    if (pendingReqId === 'ask_q') {
      pendingReqId = null;
      const ans = JSON.stringify(resp.updatedInput?.answers ?? {});
      out({
        type: 'assistant',
        message: { id: 'msg_after_q', content: [{ type: 'text', text: `Antwort erhalten: ${ans}` }] },
      });
      out({ type: 'result', is_error: false, usage: { input_tokens: 50, output_tokens: 25 }, total_cost_usd: 0.01 });
      return;
    }
    if (pendingReqId === 'perm_bash') {
      pendingReqId = null;
      if (resp.behavior === 'allow') {
        out({
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'call_bash_1', content: 'Tests passed (4/4)', is_error: false }] },
        });
        out({
          type: 'assistant',
          message: { id: 'msg_2', content: [{ type: 'text', text: 'Alle Tests wurden erfolgreich ausgeführt.' }] },
        });
      } else {
        out({
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'call_bash_1', content: resp.message || 'Denied', is_error: true }] },
        });
        out({
          type: 'assistant',
          message: { id: 'msg_2', content: [{ type: 'text', text: 'Befehl wurde abgelehnt.' }] },
        });
      }
      out({
        type: 'result',
        is_error: false,
        usage: { input_tokens: 120, output_tokens: 60 },
        modelUsage: { 'claude-opus-4-6': { contextWindow: 200000 } },
        total_cost_usd: 0.025,
      });
    }
    return;
  }

  if (msg.type === 'user') {
    const text = String(msg.message?.content ?? '');
    if (text.includes('askme')) {
      pendingReqId = 'ask_q';
      out({
        type: 'control_request',
        request_id: 'cr_q_1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          input: {
            questions: [
              {
                header: 'Framework',
                question: 'Welches Test-Framework?',
                multiSelect: false,
                options: [{ label: 'Vitest' }, { label: 'Jest' }],
              },
            ],
          },
        },
      });
      return;
    }

    out({ type: 'stream_event', event: { type: 'message_start' } });
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Prüfe Projekt...' } } });
    out({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Ich starte jetzt die Tests.' } } });
    out({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } });
    out({
      type: 'assistant',
      message: {
        id: 'msg_1',
        content: [
          { type: 'tool_use', id: 'call_bash_1', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    });
    pendingReqId = 'perm_bash';
    out({
      type: 'control_request',
      request_id: 'cr_perm_1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'npm test' },
        decision_reason: 'Run project unit tests',
      },
    });
  }
});
