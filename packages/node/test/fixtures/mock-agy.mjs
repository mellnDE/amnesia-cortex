#!/usr/bin/env node
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('antigravity 1.6.2\n');
  process.exit(0);
}
if (argv[0] === 'models') {
  process.stdout.write('gemini-3-pro-high\tGemini 3 Pro (High)\ngemini-3-pro-low\tGemini 3 Pro (Low)\ngemini-3-flash\tGemini 3 Flash\n');
  process.exit(0);
}
if (argv[0] !== 'acp') {
  process.exit(1);
}

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptRpcId = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;

  if (method === 'initialize') {
    out({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
    return;
  }
  if (method === 'session/new' || method === 'session/load') {
    out({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId ?? 'agy_sess_1' } });
    return;
  }
  if (method === 'session/set_model' || method === 'session/set_config_option') {
    out({ jsonrpc: '2.0', id, result: { ok: true } });
    return;
  }
  if (method === 'session/cancel') {
    if (promptRpcId !== null) {
      out({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'cancelled' } });
      promptRpcId = null;
    }
    return;
  }
  if (method === 'session/prompt') {
    promptRpcId = id;
    out({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Untersuche Workspace...' } } },
    });
    out({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call', toolCallId: 'agy_tc_1', name: 'write_file', title: 'Write README', status: 'running' } },
    });
    out({
      jsonrpc: '2.0',
      id: 'agy_perm_1',
      method: 'session/request_permission',
      params: {
        toolCall: { name: 'write_file', title: 'Datei README.md schreiben', filePath: 'README.md' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Einmal erlauben' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Ablehnen' },
        ],
      },
    });
    return;
  }

  if (id === 'agy_perm_1' && msg.result) {
    const selected = msg.result.outcome?.optionId;
    out({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'agy_tc_1',
          name: 'write_file',
          status: selected === 'allow_once' ? 'completed' : 'failed',
          output: selected === 'allow_once' ? 'Written 120 bytes' : 'Rejected',
        },
      },
    });
    out({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: selected === 'allow_once' ? 'Antigravity fertig.' : 'Antigravity abgebrochen.' },
        },
      },
    });
    out({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'usage_update', used: 1400, size: 1000000 } },
    });
    if (promptRpcId !== null) {
      out({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 45 } } });
      promptRpcId = null;
    }
  }
});
