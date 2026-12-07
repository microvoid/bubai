import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  antigravity,
  claude,
  cliExecutable,
  codex,
  copilot,
  createGrokAdapter,
  cursor,
  executeCli,
  kimi,
  kiroCli,
  opencode,
  pi,
  resolveCliId,
  supportedCliIds,
} from '../execute.js';

describe('direct CLI adapter registry', () => {
  test('resolves canonical CLI IDs, aliases, and executables', () => {
    for (const id of supportedCliIds) {
      expect(resolveCliId(id)).toBe(id);
      expect(cliExecutable(id).length).toBeGreaterThan(0);
    }
    expect(resolveCliId('agy')).toBe('antigravity');
    expect(resolveCliId('claude-code')).toBe('claude');
    expect(resolveCliId('cursor-agent')).toBe('cursor');
    expect(resolveCliId('kiro')).toBe('kiro-cli');
    expect(resolveCliId('omp')).toBe('oh-my-pi');
    expect(resolveCliId('mimo')).toBe('mimocode');
    expect(resolveCliId('mcode')).toBe('minimax');
    expect(cliExecutable('antigravity')).toBe('agy');
    expect(cliExecutable('cursor')).toBe('cursor-agent');
    expect(cliExecutable('codex-app')).toBe('codex');
    expect(cliExecutable('minimax')).toBe('mcode');
    expect(cliExecutable('oh-my-pi')).toBe('omp');
    expect(cliExecutable('mimocode')).toBe('mimo');
    expect(cliExecutable('dsh')).toBe('dsh');
    expect(resolveCliId('unknown-cli')).toBeUndefined();
  });

  test('antigravity builds headless args and parses init, step_update, result, and error', () => {
    expect(antigravity.args('read-only', undefined, 'hello')).toEqual([
      '--output-format', 'stream-json', '--mode', 'plan', '--sandbox', '-p=hello',
    ]);
    expect(antigravity.args('full-access', 'conv-1', 'go')).toEqual([
      '--output-format', 'stream-json', '--dangerously-skip-permissions', '--resume', 'conv-1', '-p=go',
    ]);
    expect(
      antigravity.args('workspace-write', undefined, 'plan', {
        model: 'gemini-4-neon-high',
        reasoningEffort: 'high',
      }),
    ).toEqual([
      '--output-format', 'stream-json', '--mode', 'accept-edits', '--sandbox',
      '--model', 'gemini-4-neon-high', '--effort', 'high', '-p=plan',
    ]);
    expect(antigravity.parse({ event: 'init', conversation_id: 'conv-1' })).toEqual({ session: 'conv-1' });
    expect(
      antigravity.parse({
        event: 'step_update',
        step_update: { conversation_id: 'conv-1', step_index: 2, state: 'RUNNING', step_type: 'tool', tool_name: 'run_command' },
      }),
    ).toEqual({
      session: 'conv-1',
      steps: [{ id: '2', kind: 'shell', label: 'run_command', status: 'running' }],
    });
    expect(
      antigravity.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 3,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          title: '运行单元测试',
        },
      }),
    ).toEqual({
      session: 'conv-1',
      steps: [{ id: '3', kind: 'shell', label: '运行单元测试', detail: 'run_command', status: 'done' }],
    });
    expect(
      antigravity.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 4,
          state: 'RUNNING',
          step_type: 'tool',
          tool_name: 'view_file',
          summary: '读取进度模块契约',
        },
      }),
    ).toEqual({
      session: 'conv-1',
      steps: [{ id: '4', kind: 'read', label: '读取进度模块契约', detail: 'view_file', status: 'running' }],
    });
    expect(
      antigravity.parse({
        event: 'result',
        result: { conversation_id: 'conv-1', status: 'OK', response: 'done' },
      }),
    ).toEqual({ session: 'conv-1', result: 'done' });
    expect(
      antigravity.parse({
        event: 'result',
        result: { conversation_id: 'conv-1', status: 'ERROR', error: 'Individual quota reached.' },
      }),
    ).toEqual({ session: 'conv-1', error: 'Individual quota reached.' });
  });

  test('codex extracts reasoning narrative and summarizes shell commands', () => {
    expect(
      codex.parse({
        type: 'item.updated',
        item: {
          id: 'r-1',
          type: 'reasoning',
          summary: ['**排查网关心跳超时问题**\n检查 idle guard 逻辑。'],
        },
      }),
    ).toEqual({
      narrative: [
        {
          id: 'thought:r-1',
          kind: 'thought',
          text: '排查网关心跳超时问题',
          status: 'running',
        },
      ],
    });
    expect(
      codex.parse({
        type: 'item.completed',
        item: {
          id: 'cmd-1',
          type: 'command_execution',
          command: 'pnpm --filter @bubx/cli typecheck',
          exit_code: 0,
        },
      }),
    ).toEqual({
      steps: [
        {
          id: 'cmd-1',
          kind: 'shell',
          label: '类型检查 (@bubx/cli)',
          detail: 'pnpm --filter @bubx/cli typecheck',
          status: 'done',
        },
      ],
    });
  });

  test('claude extracts thinking narrative and tool_use input.description', () => {
    expect(
      claude.parse({
        type: 'assistant',
        session_id: 'cl-1',
        message: {
          id: 'msg-1',
          content: [
            { type: 'thinking', thinking: '**梳理组件依赖关系**\n准备先运行构建。' },
            {
              type: 'tool_use',
              id: 'tu-1',
              name: 'Bash',
              input: {
                description: '执行 CLI 类型检查',
                command: 'pnpm --filter @bubx/cli typecheck',
              },
            },
          ],
        },
      }),
    ).toEqual({
      session: 'cl-1',
      narrative: [
        {
          id: 'thinking:msg-1:0',
          kind: 'thought',
          text: '梳理组件依赖关系',
          status: 'done',
        },
      ],
      steps: [
        {
          id: 'tu-1',
          kind: 'shell',
          label: '执行 CLI 类型检查',
          detail: 'pnpm --filter @bubx/cli typecheck',
          status: 'running',
        },
      ],
    });
  });

  test('opencode builds args and parses text deltas, tool_use, and errors', () => {
    expect(opencode.args('full-access', 'ses_1', 'hi')).toEqual([
      'run', '--format', 'json', '--auto', '--session', 'ses_1', '--', 'hi',
    ]);
    expect(
      opencode.parse({ type: 'text', sessionID: 'ses_1', part: { type: 'text', text: 'hello' } }),
    ).toEqual({ session: 'ses_1', delta: 'hello' });
    expect(
      opencode.parse({
        type: 'tool_use',
        sessionID: 'ses_1',
        part: { callID: 'c1', tool: 'bash', state: { status: 'completed', title: 'Run tests' } },
      }),
    ).toEqual({
      session: 'ses_1',
      steps: [{ id: 'c1', kind: 'shell', label: 'Run tests', status: 'done' }],
    });
    expect(
      opencode.parse({ type: 'error', sessionID: 'ses_1', error: { message: 'boom' } }),
    ).toEqual({ session: 'ses_1', error: 'boom' });
  });

  test('grok keeps its read-only plan mode enabled', () => {
    const args = createGrokAdapter().args('read-only');
    expect(args).toEqual(expect.arrayContaining(['--sandbox', 'read-only', '--permission-mode', 'plan']));
    expect(args).not.toContain('--no-plan');
  });

  test('grok uses headless streaming args with --no-plan in writable modes and formats cancelled tool errors', () => {
    const grok = createGrokAdapter();
    expect(grok.args('workspace-write', 's-1')).toContain('--no-plan');
    expect(grok.args('full-access')).toContain('--no-plan');
    expect(grok.args('workspace-write', 's-1')).toContain('--resume');
    grok.parse({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', is_error: true, content: 'User cancelled the execution for tool `run_terminal_command`.' }],
      },
    });
    expect(grok.parse({ type: 'result', subtype: 'error', result: 'cancelled', errors: ['cancelled'] }).error)
      .toBe('Grok 工具 run_terminal_command 的执行已取消。');
  });

  test('cursor, kimi, copilot, pi, and kiro-cli build expected headless args', () => {
    expect(cursor.args('full-access', 'c-1', 'hi')).toEqual([
      '-p', '--output-format', 'stream-json', '--force', '--resume', 'c-1', 'hi',
    ]);
    expect(kimi.args('full-access', 'k-1', 'hi')).toEqual([
      '--print', '--output-format', 'stream-json', '--yolo', '--session', 'k-1', '-p', 'hi',
    ]);
    expect(copilot.args('full-access', 'cp-1', 'hi')).toEqual([
      '--allow-all-tools', '--resume', 'cp-1', '-p', 'hi',
    ]);
    expect(pi.args('workspace-write', 'p-1', 'hi')).toEqual([
      '-p', '--mode', 'json', '--session-id', 'p-1', 'hi',
    ]);
    expect(kiroCli.args('full-access', 'kr-1', 'hi')).toEqual([
      'chat', '--no-interactive', '--trust-all-tools', '--resume-id', 'kr-1', 'hi',
    ]);
  });

  test('executeCli runs arg-prompt JSON stream (antigravity), delta stream (opencode), and text mode (copilot)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-adapters-test-'));
    try {
      const agyBin = path.join(dir, 'agy');
      fs.writeFileSync(
        agyBin,
        `#!/usr/bin/env node
const promptArg = process.argv.find((a) => a.startsWith('-p=')) || '';
console.log('non-json banner line');
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-conv-1' }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-conv-1', status: 'OK', response: 'echo:' + promptArg.slice(3) } }));
`,
        { mode: 0o700 },
      );
      const agyRes = await executeCli(
        { cliId: 'antigravity', executable: agyBin, workingDir: dir, permissionMode: 'full-access' },
        'hello agy',
        undefined,
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(agyRes).toEqual({ sessionId: 'agy-conv-1', content: 'echo:hello agy' });

      const opencodeBin = path.join(dir, 'opencode');
      fs.writeFileSync(
        opencodeBin,
        `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'text', sessionID: 'ses-1', part: { type: 'text', text: 'part1 ' } }));
console.log(JSON.stringify({ type: 'text', sessionID: 'ses-1', part: { type: 'text', text: 'part2' } }));
`,
        { mode: 0o700 },
      );
      const ocRes = await executeCli(
        { cliId: 'opencode', executable: opencodeBin, workingDir: dir, permissionMode: 'workspace-write' },
        'hello opencode',
        undefined,
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(ocRes).toEqual({ sessionId: 'ses-1', content: 'part1 part2' });

      const copilotBin = path.join(dir, 'copilot');
      fs.writeFileSync(
        copilotBin,
        `#!/usr/bin/env node
process.stdout.write('plain reply\\n');
`,
        { mode: 0o700 },
      );
      const cpRes = await executeCli(
        { cliId: 'copilot', executable: copilotBin, workingDir: dir, permissionMode: 'full-access' },
        'hello copilot',
        undefined,
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(cpRes).toEqual({ sessionId: undefined, content: 'plain reply' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('executeCli runs JSON-RPC stdio adapters (codex-app, minimax, dsh)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-rpc-test-'));
    try {
      const codexBin = path.join(dir, 'codex');
      fs.writeFileSync(
        codexBin,
        `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-1' } } });
  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turnId: 't-1' } });
    send({ method: 'item/started', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'ls' } } });
    send({ method: 'item/completed', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'ls', exitCode: 0 } } });
    send({ method: 'item/agentMessage/delta', params: { itemId: 'm-1', delta: 'codex-app ok' } });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
`,
        { mode: 0o700 },
      );
      const codexSteps: string[] = [];
      const codexRes = await executeCli(
        { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
        'hi codex-app',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { codexSteps.push(s.steps[0].label); },
      );
      expect(codexRes).toEqual({ sessionId: 'thr-1', content: 'codex-app ok' });
      expect(codexSteps).toContain('查看目录');

      const mcodeBin = path.join(dir, 'mcode');
      fs.writeFileSync(
        mcodeBin,
        `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'mm-1', configOptions: [] } });
  if (msg.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'mm-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'minimax ok' } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
        { mode: 0o700 },
      );
      const mmRes = await executeCli(
        { cliId: 'minimax', executable: mcodeBin, workingDir: dir, permissionMode: 'full-access' },
        'hi minimax',
        undefined,
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(mmRes).toEqual({ sessionId: 'mm-1', content: 'minimax ok' });

      const dshBin = path.join(dir, 'dsh');
      fs.writeFileSync(
        dshBin,
        `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { serverInfo: { name: 'dsh', version: '1' } } });
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    send({ id: msg.id, result: { messageId: 'dm-1' } });
    send({ method: 'session.event', params: { sessionId: sid, event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'dsh ok' }] } } } } });
    send({ method: 'session.status', params: { sessionId: sid, status: 'idle' } });
  }
});
`,
        { mode: 0o700 },
      );
      const dshRes = await executeCli(
        { cliId: 'dsh', executable: dshBin, workingDir: dir, permissionMode: 'full-access' },
        'hi dsh',
        'dsh-sess-1',
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(dshRes).toEqual({ sessionId: 'dsh-sess-1', content: 'dsh ok' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
