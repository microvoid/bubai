import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeCli, isMissingCliSession } from '../execute.js';

function withTempDir(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-botmux-parity-'));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function writeFakeBin(dir: string, name: string, script: string): string {
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${script}`, { mode: 0o700 });
  return bin;
}

describe('Botmux protocol parity tests for BubAI direct adapters', () => {
  test(
    'codex-app: resumes thread, handles approvals by permissionMode, prefers final_answer, and fails cleanly on failed turn without error object',
    withTempDir(async (dir) => {
      const decisions: string[] = [];
      const codexBin = writeFakeBin(
        dir,
        'codex',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let pendingPrompt = '';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/resume') {
    if (msg.params.threadId === 'missing-thread') {
      return send({ id: msg.id, error: { code: -32000, message: 'thread not found' } });
    }
    return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
  }
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-new' } } });
  if (msg.method === 'turn/start') {
    pendingPrompt = msg.params.input[0].text;
    send({ id: msg.id, result: { turnId: 't-1' } });
    if (pendingPrompt === 'fail-no-err') {
      send({ method: 'turn/completed', params: { turn: { status: 'failed' } } });
      return;
    }
    // Ask for command approval before answering
    send({ id: 99, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /tmp/x' } });
    return;
  }
  if (msg.id === 99 && msg.result) {
    send({ method: 'item/agentMessage/delta', params: { itemId: 'm-1', delta: 'intermediate chatter' } });
    send({ method: 'item/completed', params: { item: { id: 'm-2', type: 'agentMessage', phase: 'final_answer', text: 'decision=' + msg.result.decision } } });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
`,
      );

      const full = await executeCli(
        { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
        'approve test',
        'thr-existing',
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(full).toEqual({ sessionId: 'thr-existing', content: 'decision=acceptForSession' });

      const ro = await executeCli(
        { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'read-only' },
        'approve test',
        'thr-existing',
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(ro).toEqual({ sessionId: 'thr-existing', content: 'decision=decline' });
      decisions.push(full.content, ro.content);

      await expect(
        executeCli(
          { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
          'fail-no-err',
          undefined,
          AbortSignal.timeout(5000),
          () => {},
        ),
      ).rejects.toThrow('Codex App turn failed');

      let missingErr: unknown;
      try {
        await executeCli(
          { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
          'hi',
          'missing-thread',
          AbortSignal.timeout(5000),
          () => {},
        );
      } catch (err) {
        missingErr = err;
      }
      expect(
        isMissingCliSession(
          { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
          missingErr,
        ),
      ).toBe(true);
    }),
  );

  test(
    'codex-app: forwards runtime model, reasoningEffort, and serviceTier on thread start/resume and turn start',
    withTempDir(async (dir) => {
      const codexBin = writeFakeBin(
        dir,
        'codex',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let seen = {};
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    seen.thread = {
      method: msg.method,
      model: msg.params.model,
      serviceTier: msg.params.serviceTier,
      effort: msg.params.config?.model_reasoning_effort,
    };
    return send({ id: msg.id, result: { thread: { id: msg.params.threadId || 'thr-rt' } } });
  }
  if (msg.method === 'turn/start') {
    seen.turn = {
      model: msg.params.model,
      effort: msg.params.effort,
      serviceTier: msg.params.serviceTier,
    };
    send({ id: msg.id, result: { turnId: 't-rt' } });
    send({ method: 'item/completed', params: { item: { id: 'm-1', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(seen) } } });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
`,
      );

      const agent = {
        cliId: 'codex-app' as const,
        executable: codexBin,
        workingDir: dir,
        permissionMode: 'full-access' as const,
        runtime: { model: 'gpt-6-astra', reasoningEffort: 'ultra', serviceTier: 'priority' },
      };

      const started = await executeCli(agent, 'hi', undefined, AbortSignal.timeout(5000), () => {});
      expect(JSON.parse(started.content)).toEqual({
        thread: { method: 'thread/start', model: 'gpt-6-astra', serviceTier: 'priority', effort: 'ultra' },
        turn: { model: 'gpt-6-astra', effort: 'ultra', serviceTier: 'priority' },
      });

      const resumed = await executeCli(agent, 'again', 'thr-rt', AbortSignal.timeout(5000), () => {});
      expect(JSON.parse(resumed.content)).toEqual({
        thread: { method: 'thread/resume', model: 'gpt-6-astra', serviceTier: 'priority', effort: 'ultra' },
        turn: { model: 'gpt-6-astra', effort: 'ultra', serviceTier: 'priority' },
      });
    }),
  );

  test(
    'minimax (mcode acp): ignores pre-prompt load replay, drops pre-tool chatter, enforces permissionMode, and fails on non-end_turn stopReason',
    withTempDir(async (dir) => {
      const mcodeBin = writeFakeBin(
        dir,
        'mcode',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let permChoice = '';
let promptId = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (msg.method === 'session/load') {
    // Replay stale history before responding — must be ignored!
    send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE HISTORY' } } } });
    return send({ id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [] } });
  }
  if (msg.method === 'session/new') {
    return send({ id: msg.id, result: { sessionId: 'mm-new', configOptions: [] } });
  }
  if (msg.method === 'session/prompt') {
    promptId = msg.id;
    const text = msg.params.prompt[0].text;
    const sid = msg.params.sessionId;
    if (text === 'bad-stop') {
      return send({ id: msg.id, result: { stopReason: 'max_tokens' } });
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'let me check...' } } } });
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read file', status: 'running' } } });
    send({ id: 77, method: 'session/request_permission', params: { options: [{ kind: 'allow_once', optionId: 'opt-allow' }, { kind: 'reject_once', optionId: 'opt-reject' }] } });
    return;
  }
  if (msg.id === 77 && msg.result) {
    permChoice = msg.result.outcome.optionId;
    send({ method: 'session/update', params: { sessionId: 'mm-resumed', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Read file', status: 'completed' } } });
    send({ method: 'session/update', params: { sessionId: 'mm-resumed', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final:' + permChoice } } } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
});
`,
      );

      const steps: string[] = [];
      const res = await executeCli(
        { cliId: 'minimax', executable: mcodeBin, workingDir: dir, permissionMode: 'full-access' },
        'run',
        'mm-resumed',
        AbortSignal.timeout(5000),
        (s) => { steps.push(`${s.steps[0].label}:${s.steps[0].status}`); },
      );
      expect(res).toEqual({ sessionId: 'mm-resumed', content: 'final:opt-allow' });
      expect(steps).toEqual(['Read file:running', 'Read file:done']);

      const ro = await executeCli(
        { cliId: 'minimax', executable: mcodeBin, workingDir: dir, permissionMode: 'read-only' },
        'run',
        'mm-resumed',
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(ro).toEqual({ sessionId: 'mm-resumed', content: 'final:opt-reject' });

      await expect(
        executeCli(
          { cliId: 'minimax', executable: mcodeBin, workingDir: dir, permissionMode: 'full-access' },
          'bad-stop',
          undefined,
          AbortSignal.timeout(5000),
          () => {},
        ),
      ).rejects.toThrow('max_tokens');
    }),
  );

  test(
    'dsh: takes only the last assistant/message, tracks tool errors, handles notifications before ACK, and surfaces turn/end errors',
    withTempDir(async (dir) => {
      const dshBin = writeFakeBin(
        dir,
        'dsh',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { serverInfo: { name: 'dsh', version: '1' } } });
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = msg.params.contentBlocks[0].text;
    if (text === 'turn-err') {
      send({ id: msg.id, result: { messageId: 'm-err' } });
      send({ method: 'session.event', params: { sessionId: sid, event: { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'rate limit exceeded' } } } } } });
      send({ method: 'session.status', params: { sessionId: sid, status: 'idle' } });
      return;
    }
    // Emit notifications BEFORE the JSON-RPC ACK (race tested in Botmux dsh-runner.test.ts)
    send({ method: 'session.event', params: { sessionId: sid, event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first step chatter' }] } } } } });
    send({ method: 'session.event', params: { sessionId: sid, event: { type: 'tool/call', data: { callId: 'c-1', name: 'bash' } } } });
    send({ method: 'session.event', params: { sessionId: sid, event: { type: 'tool/result', data: { message: { source: { callId: 'c-1' }, content: [{ isError: true }] } } } } });
    send({ method: 'session.event', params: { sessionId: sid, event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final ' }, { type: 'text', text: 'answer' }] } } } } });
    send({ method: 'session.status', params: { sessionId: sid, status: 'idle' } });
    send({ id: msg.id, result: { messageId: 'm-ok' } });
  }
});
`,
      );

      const steps: string[] = [];
      const ok = await executeCli(
        { cliId: 'dsh', executable: dshBin, workingDir: dir, permissionMode: 'full-access' },
        'multi-step',
        'dsh-1',
        AbortSignal.timeout(5000),
        (s) => { steps.push(`${s.steps[0].label}:${s.steps[0].status}`); },
      );
      expect(ok).toEqual({ sessionId: 'dsh-1', content: 'final answer' });
      expect(steps).toEqual(['bash:running', 'bash:failed']);

      await expect(
        executeCli(
          { cliId: 'dsh', executable: dshBin, workingDir: dir, permissionMode: 'full-access' },
          'turn-err',
          'dsh-1',
          AbortSignal.timeout(5000),
          () => {},
        ),
      ).rejects.toThrow('rate limit exceeded');

      // Mid-turn process crash (EOF after ACK) must reject promptly instead of hanging.
      const crashBin = writeFakeBin(
        dir,
        'dsh-crash',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { serverInfo: { name: 'dsh', version: '1' } } });
  if (msg.method === 'session/prompt') {
    send({ id: msg.id, result: { messageId: 'm-crash' } });
    process.stderr.write('dsh crashed mid-turn\\n');
    process.exit(1);
  }
});
`,
      );
      await expect(
        executeCli(
          { cliId: 'dsh', executable: crashBin, workingDir: dir, permissionMode: 'full-access' },
          'crash',
          'dsh-2',
          AbortSignal.timeout(3000),
          () => {},
        ),
      ).rejects.toThrow(/JSON-RPC transport closed|dsh crashed mid-turn/);
    }),
  );
});
