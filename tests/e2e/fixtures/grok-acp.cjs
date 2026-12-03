#!/usr/bin/env node
// Disposable ACP executable for the Direct bridge tests. Its only side effect
// representing an approved tool is a marker in the test workspace.
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const sessionId = 'session-1';
const args = process.argv.slice(2);
if (args.includes('-p') && args.includes('streaming-messages-json')) {
  const prompt = fs.readFileSync(0, 'utf8');
  const text = prompt.trim().split('\n').at(-1) || '';
  const emit = (value) => console.log(JSON.stringify(value));
  emit({ type: 'system', session_id: sessionId });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read' }] } });
  setTimeout(() => {
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } });
    emit({ type: 'result', subtype: 'success', result: 'reply ' + text, session_id: sessionId });
  }, 100);
  return;
}
let session;
let rules;
let pending;
const send = (record) => console.log(JSON.stringify({ jsonrpc: '2.0', ...record }));
const respond = (id, result) => send({ id, result });
const update = (data) => send({ method: 'session/update', params: { sessionId, update: data } });

function finish(id, text, allowed = true) {
  update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: allowed ? 'completed' : 'failed' });
  if (allowed) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply ' + text } });
  fs.unlinkSync('busy');
  respond(id, { stopReason: allowed ? 'end_turn' : 'cancelled' });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, params, id, result } = JSON.parse(line);
  if (!method) {
    if (id !== 'permission-1' || !pending) return;
    const allowed = result?.outcome?.outcome === 'selected' && result.outcome.optionId === 'allow-once';
    if (allowed) fs.appendFileSync('approved-executions', pending.text + '\n');
    finish(pending.id, pending.text, allowed);
    pending = undefined;
    return;
  }
  if (method === 'initialize') return respond(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
    session = params.sessionId;
    rules = params._meta?.rules;
    if (session && fs.existsSync('expire-on-load')) {
      fs.unlinkSync('expire-on-load');
      return send({ id, error: { code: -32603, message: 'Path not found.', data: { code: 'FS_NOT_FOUND' } } });
    }
    return respond(id, { sessionId, configOptions: [] });
  }
  if (method !== 'session/prompt') {
    if (id !== undefined) return respond(id, {});
    return;
  }
  const prompt = params.prompt.map(chunk => chunk.text || '').join('');
  const text = prompt.trim().split('\n').at(-1);
  fs.writeFileSync('busy', text, { flag: 'wx' });
  fs.appendFileSync('calls', JSON.stringify({ args, prompt, session, rules }) + '\n');
  update({ sessionUpdate: 'tool_call', kind: 'execute', title: 'fixture', toolCallId: 't1', status: 'in_progress' });
  if (text.includes('hang')) {
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},500)'], { stdio: 'ignore' });
    fs.writeFileSync('descendant', String(child.pid));
    return;
  }
  if (text.includes('needs-approval')) {
    pending = { id, text };
    send({ id: 'permission-1', method: 'session/request_permission', params: {
      sessionId, toolCall: { kind: 'execute', toolCallId: 't1', title: 'Run fixture',
        rawInput: { variant: 'Bash', command: 'printf approval-fixture' } },
      options: [
        { kind: 'allow_always', optionId: 'allow-always', name: 'Always allow' },
        { kind: 'allow_once', optionId: 'allow-once', name: 'Allow once' },
        { kind: 'reject_once', optionId: 'reject-once', name: 'Reject' },
      ],
    } });
    return;
  }
  if (text.includes('fail-me')) {
    fs.unlinkSync('busy');
    return send({ id, error: { code: -32603, message: 'fixture failure' } });
  }
  setTimeout(() => finish(id, text), 350);
});
