import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentProgressSnapshot } from '../../../core/progress/index.js';
import {
  antigravity,
  claude,
  cliExecutable,
  codex,
  copilot,
  createAntigravityAdapter,
  createCliAdapter,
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
import { createAntigravityActivityMonitor } from './antigravity.js';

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

  test('createAntigravityAdapter strips intermediate agent_response commentary, emits thought narratives, and isolates instances', () => {
    // 1) Multi-step turn: commentary -> tool -> system_message -> commentary -> tool -> final reply -> concatenated result.response
    const multi = createAntigravityAdapter();
    expect(multi.parse({ event: 'init', conversation_id: 'conv-multi' })).toEqual({ session: 'conv-multi' });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: '正在读取 package.json',
        },
      }),
    ).toEqual({ session: 'conv-multi' });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: '\n',
        },
      }),
    ).toEqual({ session: 'conv-multi' });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'read_file',
        },
      }),
    ).toEqual({
      session: 'conv-multi',
      narrative: [{ id: 'commentary:1', kind: 'thought', text: '正在读取 package.json', status: 'done' }],
      steps: [{ id: '2', kind: 'read', label: 'read_file', status: 'running' }],
    });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'read_file',
        },
      }),
    ).toEqual({
      session: 'conv-multi',
      steps: [{ id: '2', kind: 'read', label: 'read_file', status: 'done' }],
    });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 3,
          state: 'DONE',
          step_type: 'system_message',
        },
      }),
    ).toEqual({ session: 'conv-multi' });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 4,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: '后台任务已返回，继续检查构建状态',
        },
      }),
    ).toEqual({ session: 'conv-multi' });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 4,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: '\n',
        },
      }),
    ).toEqual({ session: 'conv-multi' });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 5,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
        },
      }),
    ).toEqual({
      session: 'conv-multi',
      narrative: [{ id: 'commentary:4', kind: 'thought', text: '后台任务已返回，继续检查构建状态', status: 'done' }],
      steps: [{ id: '5', kind: 'shell', label: 'run_command', status: 'running' }],
    });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 5,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
        },
      }),
    ).toEqual({
      session: 'conv-multi',
      steps: [{ id: '5', kind: 'shell', label: 'run_command', status: 'done' }],
    });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 6,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: '最终结论：已读取并验证通过。',
        },
      }),
    ).toEqual({ session: 'conv-multi' });
    expect(
      multi.parse({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-multi',
          step_index: 6,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: '\n',
        },
      }),
    ).toEqual({ session: 'conv-multi' });
    expect(
      multi.parse({
        event: 'result',
        result: {
          conversation_id: 'conv-multi',
          status: 'SUCCESS',
          response:
            '正在读取 package.json\n后台任务已返回，继续检查构建状态\n最终结论：已读取并验证通过。\n',
        },
      }),
    ).toEqual({ session: 'conv-multi', result: '最终结论：已读取并验证通过。' });

    // 2) Turn ending with a tool call after the last agent_response falls back to the last non-empty agent_response
    const trailingTool = createAntigravityAdapter();
    trailingTool.parse({
      event: 'step_update',
      step_update: { conversation_id: 'conv-tail', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '第一段过程播报\n' },
    });
    trailingTool.parse({
      event: 'step_update',
      step_update: { conversation_id: 'conv-tail', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file' },
    });
    trailingTool.parse({
      event: 'step_update',
      step_update: { conversation_id: 'conv-tail', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '第二段最终结论\n' },
    });
    expect(
      trailingTool.parse({
        event: 'step_update',
        step_update: { conversation_id: 'conv-tail', step_index: 4, state: 'DONE', step_type: 'tool', tool_name: 'update_steps' },
      }),
    ).toEqual({
      session: 'conv-tail',
      narrative: [{ id: 'commentary:3', kind: 'thought', text: '第二段最终结论', status: 'done' }],
    });
    expect(
      trailingTool.parse({
        event: 'result',
        result: {
          conversation_id: 'conv-tail',
          status: 'SUCCESS',
          response: '第一段过程播报\n第二段最终结论\n',
        },
      }),
    ).toEqual({ session: 'conv-tail', result: '第二段最终结论' });

    // 3) No agent_response chunks falls back to res.response
    const fallback = createAntigravityAdapter();
    expect(fallback.parse({ event: 'init', conversation_id: 'conv-fallback' })).toEqual({ session: 'conv-fallback' });
    expect(
      fallback.parse({
        event: 'result',
        result: { conversation_id: 'conv-fallback', status: 'SUCCESS', response: 'legacy response' },
      }),
    ).toEqual({ session: 'conv-fallback', result: 'legacy response' });

    // 4) Single plain-text reply produces no steps and no narrative
    const plain = createAntigravityAdapter();
    expect(plain.parse({ event: 'init', conversation_id: 'conv-plain' })).toEqual({ session: 'conv-plain' });
    expect(
      plain.parse({
        event: 'step_update',
        step_update: { conversation_id: 'conv-plain', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '你好，直接回复。' },
      }),
    ).toEqual({ session: 'conv-plain' });
    expect(
      plain.parse({
        event: 'step_update',
        step_update: { conversation_id: 'conv-plain', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\n' },
      }),
    ).toEqual({ session: 'conv-plain' });
    expect(
      plain.parse({
        event: 'result',
        result: { conversation_id: 'conv-plain', status: 'SUCCESS', response: '你好，直接回复。\n' },
      }),
    ).toEqual({ session: 'conv-plain', result: '你好，直接回复。' });

    // 5) Two createCliAdapter('antigravity') instances keep completely isolated state
    const first = createCliAdapter('antigravity');
    const second = createCliAdapter('antigravity');
    expect(first).not.toBe(second);
    first.parse({
      event: 'step_update',
      step_update: { conversation_id: 'conv-a', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '实例 A 过程播报\n' },
    });
    expect(
      second.parse({
        event: 'step_update',
        step_update: { conversation_id: 'conv-b', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' },
      }),
    ).toEqual({
      session: 'conv-b',
      steps: [{ id: '1', kind: 'read', label: 'read_file', status: 'running' }],
    });
    expect(
      second.parse({
        event: 'result',
        result: { conversation_id: 'conv-b', status: 'SUCCESS', response: '实例 B 最终输出' },
      }),
    ).toEqual({ session: 'conv-b', result: '实例 B 最终输出' });
    expect(
      first.parse({
        event: 'step_update',
        step_update: { conversation_id: 'conv-a', step_index: 2, state: 'DONE', step_type: 'system_message' },
      }),
    ).toEqual({
      session: 'conv-a',
      narrative: [{ id: 'commentary:1', kind: 'thought', text: '实例 A 过程播报', status: 'done' }],
    });
    first.parse({
      event: 'step_update',
      step_update: { conversation_id: 'conv-a', step_index: 3, state: 'DONE', step_type: 'agent_response', text: '实例 A 最终结论' },
    });
    expect(
      first.parse({
        event: 'result',
        result: { conversation_id: 'conv-a', status: 'SUCCESS', response: '实例 A 过程播报\n实例 A 最终结论' },
      }),
    ).toEqual({ session: 'conv-a', result: '实例 A 最终结论' });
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

  test('executeCli("antigravity") separates intermediate commentary into narrative and returns only the final reply', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-antigravity-stream-'));
    try {
      const agyBin = path.join(dir, 'agy');
      fs.writeFileSync(
        agyBin,
        `#!/usr/bin/env node
const promptArg = process.argv.find((a) => a.startsWith('-p=')) || '';
const mode = promptArg.slice(3);
const emit = (obj) => console.log(JSON.stringify(obj));

if (mode === 'multi') {
  emit({ event: 'init', conversation_id: 'agy-multi-1' });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '正在读取 package.json' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 3, state: 'DONE', step_type: 'system_message' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: '后台子任务已完成，准备复核测试' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 5, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 5, state: 'DONE', step_type: 'tool', tool_name: 'run_command' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 6, state: 'ACTIVE', step_type: 'agent_response', text_delta: '最终结论：已读取完毕并完成复核。' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-multi-1', step_index: 6, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } });
  emit({ event: 'result', result: { conversation_id: 'agy-multi-1', status: 'SUCCESS', response: '正在读取 package.json\\n后台子任务已完成，准备复核测试\\n最终结论：已读取完毕并完成复核。\\n' } });
} else if (mode === 'trailing-tool') {
  emit({ event: 'init', conversation_id: 'agy-tail-1' });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-tail-1', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '先检查配置\\n' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-tail-1', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-tail-1', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '最终结论：配置已更新。\\n' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-tail-1', step_index: 4, state: 'DONE', step_type: 'tool', tool_name: 'update_steps' } });
  emit({ event: 'result', result: { conversation_id: 'agy-tail-1', status: 'SUCCESS', response: '先检查配置\\n最终结论：配置已更新。\\n' } });
} else if (mode === 'plain') {
  emit({ event: 'init', conversation_id: 'agy-plain-1' });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-plain-1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '你好，这是一条单步纯文字回复。' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-plain-1', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } });
  emit({ event: 'result', result: { conversation_id: 'agy-plain-1', status: 'SUCCESS', response: '你好，这是一条单步纯文字回复。\\n' } });
} else {
  emit({ event: 'init', conversation_id: 'agy-fallback-1' });
  emit({ event: 'result', result: { conversation_id: 'agy-fallback-1', status: 'SUCCESS', response: '仅 result 回退正文' } });
}
`,
        { mode: 0o700 },
      );

      // 1) Multi-step turn
      const multiSnapshots: AgentProgressSnapshot[] = [];
      const multiRes = await executeCli(
        { cliId: 'antigravity', executable: agyBin, workingDir: dir, permissionMode: 'full-access' },
        'multi',
        undefined,
        AbortSignal.timeout(5000),
        (snapshot) => {
          multiSnapshots.push(snapshot);
        },
      );
      expect(multiRes).toEqual({
        sessionId: 'agy-multi-1',
        content: '最终结论：已读取完毕并完成复核。',
      });
      expect(multiRes.content).not.toContain('正在读取 package.json');
      expect(multiRes.content).not.toContain('后台子任务已完成');
      const finalMultiSnapshot = multiSnapshots[multiSnapshots.length - 1];
      expect(finalMultiSnapshot).toBeDefined();
      expect(finalMultiSnapshot!.steps.map((s) => s.label)).toEqual(['read_file', 'run_command']);
      expect(finalMultiSnapshot!.steps.some((s) => s.label === 'agent_response')).toBe(false);
      expect(finalMultiSnapshot!.narrative).toEqual([
        { id: 'commentary:1', kind: 'thought', text: '正在读取 package.json', status: 'done' },
        { id: 'commentary:4', kind: 'thought', text: '后台子任务已完成，准备复核测试', status: 'done' },
      ]);

      // 2) Turn ending in a tool call after the last agent_response
      const tailSnapshots: AgentProgressSnapshot[] = [];
      const tailRes = await executeCli(
        { cliId: 'antigravity', executable: agyBin, workingDir: dir, permissionMode: 'full-access' },
        'trailing-tool',
        undefined,
        AbortSignal.timeout(5000),
        (snapshot) => {
          tailSnapshots.push(snapshot);
        },
      );
      expect(tailRes).toEqual({
        sessionId: 'agy-tail-1',
        content: '最终结论：配置已更新。',
      });
      expect(tailRes.content).not.toContain('先检查配置');
      expect(tailSnapshots[tailSnapshots.length - 1]?.steps.some((s) => s.label === 'agent_response')).toBe(false);
      expect(tailSnapshots[tailSnapshots.length - 1]?.steps.some((s) => s.label === 'update_steps')).toBe(false);

      // 3) Single plain-text turn produces zero progress snapshots (no redundant steps or narrative)
      const plainSnapshots: AgentProgressSnapshot[] = [];
      const plainRes = await executeCli(
        { cliId: 'antigravity', executable: agyBin, workingDir: dir, permissionMode: 'full-access' },
        'plain',
        undefined,
        AbortSignal.timeout(5000),
        (snapshot) => {
          plainSnapshots.push(snapshot);
        },
      );
      expect(plainRes).toEqual({
        sessionId: 'agy-plain-1',
        content: '你好，这是一条单步纯文字回复。',
      });
      expect(plainSnapshots).toEqual([]);

      // 4) Fallback when no agent_response stream deltas are emitted
      const fallbackRes = await executeCli(
        { cliId: 'antigravity', executable: agyBin, workingDir: dir, permissionMode: 'full-access' },
        'fallback',
        undefined,
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(fallbackRes).toEqual({
        sessionId: 'agy-fallback-1',
        content: '仅 result 回退正文',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('createAntigravityAdapter filters internal meta tools, enriches tool params from transcript.jsonl incrementally, and attaches fullText for long narratives', () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-brain-test-'));
    const prevBrainEnv = process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR;
    process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR = brainDir;
    const convId = '11111111-2222-4333-8444-555555555555';
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript.jsonl');

    try {
      const adapter = createAntigravityAdapter();

      // 1) Multi-sentence commentary attaches fullText when flushed by an internal meta tool (which emits no step)
      adapter.parse({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta:
            '先梳理当前进度协议字段。\n```ts\nconst skip = true;\n```\n接下来读取核心文件并补齐单元测试与构建验证。\n',
        },
      });
      const metaEvt = adapter.parse({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'default_api:update_steps',
        },
      });
      expect(metaEvt.steps).toBeUndefined();
      expect(metaEvt.narrative).toHaveLength(1);
      expect(metaEvt.narrative?.[0]?.text).toBe('先梳理当前进度协议字段');
      expect(metaEvt.narrative?.[0]?.fullText).toContain('接下来读取核心文件并补齐单元测试与构建验证');
      expect(metaEvt.narrative?.[0]?.fullText).not.toContain('const skip');

      // Stateless adapter also ignores internal meta tools
      expect(
        antigravity.parse({
          event: 'step_update',
          step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'manage_task' },
        }),
      ).toEqual({ session: convId });

      // 2) Write first PLANNER_RESPONSE batch (step_index: 10 -> tool_calls[0..4] map to step_index 11..15)
      const batch1 = {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'default_api:read_file',
            args: { Path: '"/repo/packages/bot-adapters/src/core/progress/index.ts"', StartLine: '10', EndLine: '80' },
          },
          {
            name: 'run_command',
            args: { CommandLine: '"pnpm --filter @bubx/cli typecheck"', toolSummary: '"Run CLI typecheck"' },
          },
          {
            name: 'edit_file',
            args: { Path: '"/repo/apps/cli/src/daemon.ts"' },
          },
          {
            name: 'grep_search',
            args: { Query: '"composeDelegatedProgressSnapshot"', SearchPath: '"/repo/packages"' },
          },
          {
            name: 'search_web',
            args: { Query: '"react native memo performance"' },
          },
        ],
      };
      fs.writeFileSync(transcriptFile, JSON.stringify(batch1) + '\n', 'utf8');

      expect(
        adapter.parse({
          event: 'step_update',
          step_update: { conversation_id: convId, step_index: 11, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' },
        }).steps,
      ).toEqual([
        {
          id: '11',
          kind: 'read',
          label: 'index.ts',
          detail: '/repo/packages/bot-adapters/src/core/progress/index.ts:10-80',
          status: 'running',
        },
      ]);

      expect(
        adapter.parse({
          event: 'step_update',
          step_update: { conversation_id: convId, step_index: 12, state: 'DONE', step_type: 'tool', tool_name: 'run_command' },
        }).steps,
      ).toEqual([
        {
          id: '12',
          kind: 'shell',
          label: 'Run CLI typecheck',
          detail: 'pnpm --filter @bubx/cli typecheck',
          status: 'done',
        },
      ]);

      expect(
        adapter.parse({
          event: 'step_update',
          step_update: { conversation_id: convId, step_index: 13, state: 'DONE', step_type: 'tool', tool_name: 'edit_file' },
        }).steps,
      ).toEqual([
        {
          id: '13',
          kind: 'edit',
          label: 'daemon.ts',
          detail: '/repo/apps/cli/src/daemon.ts',
          status: 'done',
        },
      ]);

      expect(
        adapter.parse({
          event: 'step_update',
          step_update: { conversation_id: convId, step_index: 14, state: 'DONE', step_type: 'tool', tool_name: 'grep_search' },
        }).steps,
      ).toEqual([
        {
          id: '14',
          kind: 'search',
          label: 'composeDelegatedProgressSnapshot',
          detail: 'composeDelegatedProgressSnapshot (/repo/packages)',
          status: 'done',
        },
      ]);

      expect(
        adapter.parse({
          event: 'step_update',
          step_update: { conversation_id: convId, step_index: 15, state: 'DONE', step_type: 'tool', tool_name: 'search_web' },
        }).steps,
      ).toEqual([
        {
          id: '15',
          kind: 'web',
          label: 'react native memo performance',
          detail: 'react native memo performance',
          status: 'done',
        },
      ]);

      // 3) Delayed flush: ACTIVE arrives before transcript.jsonl appends step 21; DONE re-reads incrementally and enriches!
      expect(
        adapter.parse({
          event: 'step_update',
          step_update: { conversation_id: convId, step_index: 21, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' },
        }).steps,
      ).toEqual([
        {
          id: '21',
          kind: 'shell',
          label: 'run_command',
          status: 'running',
        },
      ]);

      const batch2 = {
        step_index: 20,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'run_command',
            arguments: JSON.stringify({ CommandLine: '/bin/zsh -lc "bun test packages/bot-adapters"' }),
          },
        ],
      };
      fs.appendFileSync(transcriptFile, JSON.stringify(batch2) + '\n', 'utf8');

      expect(
        adapter.parse({
          event: 'step_update',
          step_update: { conversation_id: convId, step_index: 21, state: 'DONE', step_type: 'tool', tool_name: 'run_command' },
        }).steps,
      ).toEqual([
        {
          id: '21',
          kind: 'shell',
          label: '运行测试',
          detail: '/bin/zsh -lc "bun test packages/bot-adapters"',
          status: 'done',
        },
      ]);

      // 4) parsePlannerResponse attaches fullText on multi-sentence thinking and commentary
      const plannerEvt = adapter.parse({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 30,
          state: 'DONE',
          step_type: 'planner_response',
          thinking: '**验证子委派聚合**\n先检查 gateway.ts，再核对 mobile 渲染逻辑。',
          response: '已完成协议检查。接下来运行单测确认全部通过。',
          has_tool_calls: true,
        },
      });
      expect(plannerEvt.narrative?.[0]).toMatchObject({
        id: 'thought:30',
        text: '验证子委派聚合',
      });
      expect(plannerEvt.narrative?.[0]?.fullText).toContain('先检查 gateway.ts');
      expect(plannerEvt.narrative?.[1]).toMatchObject({
        id: 'commentary:30',
        text: '已完成协议检查',
      });
      expect(plannerEvt.narrative?.[1]?.fullText).toContain('接下来运行单测确认全部通过');
    } finally {
      if (prevBrainEnv === undefined) delete process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR;
      else process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR = prevBrainEnv;
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });

  test('createAntigravityActivityMonitor detects transcript/task growth and ignores stale, 0-byte, unrelated, or invalid sessions', async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-activity-monitor-'));
    const prevBrainEnv = process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR;
    process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR = brainDir;
    const convMain = '11111111-2222-3333-4444-555555555555';
    const convOther = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    const mainLogs = path.join(brainDir, convMain, '.system_generated', 'logs');
    const mainTasks = path.join(brainDir, convMain, '.system_generated', 'tasks');
    const otherLogs = path.join(brainDir, convOther, '.system_generated', 'logs');
    const otherTasks = path.join(brainDir, convOther, '.system_generated', 'tasks');
    fs.mkdirSync(mainLogs, { recursive: true });
    fs.mkdirSync(mainTasks, { recursive: true });
    fs.mkdirSync(otherLogs, { recursive: true });
    fs.mkdirSync(otherTasks, { recursive: true });

    const mainTranscript = path.join(mainLogs, 'transcript.jsonl');
    const staleTaskLog = path.join(mainTasks, 'task-100.log');
    fs.writeFileSync(mainTranscript, '{"step_index":100}\n', 'utf8');
    fs.writeFileSync(staleTaskLog, 'old completed output\n', 'utf8');

    let activityCalls = 0;
    const monitor = createAntigravityActivityMonitor({
      session: convMain,
      pollIntervalMs: 100,
      onActivity: () => {
        activityCalls += 1;
      },
    });

    try {
      // 1) Pre-existing files + new 0-byte timer log + unrelated conversation writes must NOT fire activity
      fs.writeFileSync(path.join(mainTasks, 'task-101.log'), '', 'utf8');
      fs.writeFileSync(path.join(otherLogs, 'transcript.jsonl'), '{"step_index":1}\n', 'utf8');
      fs.writeFileSync(path.join(otherTasks, 'task-999.log'), 'other conv active output\n', 'utf8');
      await new Promise((r) => setTimeout(r, 260));
      expect(activityCalls).toBe(0);

      // 2) Path-traversal / non-UUID session IDs must be rejected without losing current session tracking
      monitor.setSession('../' + convOther);
      fs.appendFileSync(path.join(otherTasks, 'task-999.log'), 'more noise\n', 'utf8');
      await new Promise((r) => setTimeout(r, 220));
      expect(activityCalls).toBe(0);

      // 3) Real growth in active task log triggers activity
      const activeTaskLog = path.join(mainTasks, 'task-314.log');
      fs.writeFileSync(activeTaskLog, 'tick-1\n', 'utf8');
      await new Promise((r) => setTimeout(r, 220));
      expect(activityCalls).toBe(1);

      // Static again -> no additional fires
      await new Promise((r) => setTimeout(r, 220));
      expect(activityCalls).toBe(1);

      // 4) Real growth in transcript.jsonl triggers activity
      fs.appendFileSync(mainTranscript, '{"step_index":315,"type":"PLANNER_RESPONSE"}\n', 'utf8');
      await new Promise((r) => setTimeout(r, 220));
      expect(activityCalls).toBe(2);

      // 5) stop() prevents any further polling callbacks
      monitor.stop();
      fs.appendFileSync(activeTaskLog, 'tick-after-stop\n', 'utf8');
      await new Promise((r) => setTimeout(r, 220));
      expect(activityCalls).toBe(2);
    } finally {
      monitor.stop();
      if (prevBrainEnv === undefined) delete process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR;
      else process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR = prevBrainEnv;
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });
});
