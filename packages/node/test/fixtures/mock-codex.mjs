#!/usr/bin/env node
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('codex-cli 0.171.0\n');
  process.exit(0);
}
if (argv[0] !== 'app-server') {
  process.exit(1);
}

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let threadCounter = 1;
let turnCounter = 1;
let currentThread = 'thr_codex_1';

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;

  if (method === 'initialize') {
    out({ jsonrpc: '2.0', id, result: { userAgent: 'codex-mock/0.171.0' } });
    return;
  }
  if (method === 'initialized') return;

  if (method === 'thread/start') {
    currentThread = `thr_codex_${threadCounter++}`;
    out({ jsonrpc: '2.0', id, result: { thread: { id: currentThread } } });
    return;
  }
  if (method === 'thread/resume') {
    currentThread = params.threadId;
    out({ jsonrpc: '2.0', id, result: { thread: { id: currentThread } } });
    return;
  }
  if (method === 'thread/fork') {
    const forked = `thr_codex_fork_${threadCounter++}`;
    out({ jsonrpc: '2.0', id, result: { thread: { id: forked } } });
    return;
  }
  if (method === 'turn/steer') {
    const txt = params.input?.[0]?.text ?? '';
    out({ jsonrpc: '2.0', id, result: { ok: true } });
    out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'item_msg_1', delta: ` [Steered: ${txt}]` } });
    return;
  }
  if (method === 'turn/interrupt') {
    out({ jsonrpc: '2.0', id, result: { ok: true } });
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: params.turnId, status: 'interrupted' } } });
    return;
  }
  if (method === 'turn/start') {
    const turnId = `turn_${turnCounter++}`;
    out({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } });
    out({ jsonrpc: '2.0', method: 'turn/started', params: { turn: { id: turnId } } });
    out({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r_1', delta: 'Analysiere Patch...' } });
    out({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'cmd_1', type: 'commandExecution', command: 'git status' } } });
    out({
      jsonrpc: '2.0',
      id: 'srv_appr_1',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'git status', reason: 'Inspect working tree' },
    });
    return;
  }

  // Response to server approval request
  if (id === 'srv_appr_1' && msg.result) {
    const dec = msg.result.decision;
    if (dec === 'accept' || dec === 'acceptForSession') {
      out({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { item: { id: 'cmd_1', type: 'commandExecution', status: 'completed', aggregatedOutput: 'nothing to commit', exitCode: 0 } },
      });
      out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_1', delta: 'Codex fertig.' } });
      out({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { item: { id: 'msg_1', type: 'agentMessage', text: 'Codex fertig.' } },
      });
    } else {
      out({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { item: { id: 'cmd_1', type: 'commandExecution', status: 'declined', aggregatedOutput: 'Declined', exitCode: 1 } },
      });
    }
    out({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { total: { inputTokens: 88, outputTokens: 21 }, modelContextWindow: 256000 } });
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn_1', status: 'completed' } } });
  }
});
