import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentProgressSnapshot } from '../../core/progress/index.js';
import { executeCli } from './execute.js';

function withTempDir(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-commentary-sep-'));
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

describe('Pillar B1: Commentary vs Final Prose separation across CLI adapters', () => {
  test(
    'codex-app moves pre-tool untyped agentMessage to narrative and returns only post-tool final prose (with fallback when no post-tool prose exists)',
    withTempDir(async (dir) => {
      const codexBin = writeFakeBin(
        dir,
        'codex',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-sep' } } });
  if (msg.method === 'turn/start') {
    const text = msg.params.input[0].text;
    send({ id: msg.id, result: { turnId: 't-1' } });
    // Pre-tool commentary WITHOUT phase field
    send({ method: 'item/agentMessage/delta', params: { itemId: 'm-pre', delta: '让我先查一下代码库结构。' } });
    send({ method: 'item/completed', params: { item: { id: 'm-pre', type: 'agentMessage', text: '让我先查一下代码库结构。' } } });
    // Tool step resets final prose buffer
    send({ method: 'item/started', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'ls -la' } } });
    send({ method: 'item/completed', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'ls -la', exitCode: 0 } } });
    if (text !== 'fallback-only') {
      send({ method: 'item/agentMessage/delta', params: { itemId: 'm-post', delta: '已检查完毕，共有 5 个模块。' } });
      send({ method: 'item/completed', params: { item: { id: 'm-post', type: 'agentMessage', text: '已检查完毕，共有 5 个模块。' } } });
    }
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
`,
      );

      const snapshots: AgentProgressSnapshot[] = [];
      const res = await executeCli(
        { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
        'inspect repo',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snapshots.push(s); },
      );

      expect(res.content).toBe('已检查完毕，共有 5 个模块。');
      expect(res.content).not.toContain('让我先查一下代码库结构');
      const lastNarrative = snapshots.at(-1)?.narrative ?? [];
      expect(lastNarrative.some((n) => n.text.includes('让我先查一下代码库结构'))).toBe(true);

      // Fallback when no prose follows the final tool call
      const fallbackRes = await executeCli(
        { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
        'fallback-only',
        undefined,
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(fallbackRes.content).toBe('让我先查一下代码库结构。');
    }),
  );

  test(
    'codex exec --json separates pre-tool commentary from post-tool final reply and falls back if silent after tools',
    withTempDir(async (dir) => {
      const codexBin = writeFakeBin(
        dir,
        'codex',
        `
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-sep-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '先运行测试看看情况。' } }));
console.log(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'pnpm test' } }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'pnpm test', exit_code: 0 } }));
if (prompt !== 'no-post-prose') {
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: '全部 12 项测试均已通过。' } }));
}
`,
      );

      const snapshots: AgentProgressSnapshot[] = [];
      const res = await executeCli(
        { cliId: 'codex', executable: codexBin, workingDir: dir, permissionMode: 'read-only' },
        'run tests',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snapshots.push(s); },
      );

      expect(res.content).toBe('全部 12 项测试均已通过。');
      expect(res.content).not.toContain('先运行测试看看情况');
      expect(snapshots.at(-1)?.narrative?.some((n) => n.text.includes('先运行测试看看情况'))).toBe(true);

      const fallback = await executeCli(
        { cliId: 'codex', executable: codexBin, workingDir: dir, permissionMode: 'read-only' },
        'no-post-prose',
        undefined,
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(fallback.content).toBe('先运行测试看看情况。');
    }),
  );

  test(
    'antigravity separates pre-tool planner_response from post-tool final prose even when event=result concatenates segments',
    withTempDir(async (dir) => {
      const agyBin = writeFakeBin(
        dir,
        'agy',
        `
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-sep-1' }));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: { conversation_id: 'agy-sep-1', step_index: 1, state: 'DONE', step_type: 'planner_response', response: '我先读取配置文件确认端口。' }
}));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: { conversation_id: 'agy-sep-1', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'view_file', title: '读取 config.ts' }
}));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: { conversation_id: 'agy-sep-1', step_index: 3, state: 'DONE', step_type: 'planner_response', response: '配置端口为 3000，无需修改。' }
}));
console.log(JSON.stringify({
  event: 'result',
  result: { conversation_id: 'agy-sep-1', status: 'OK', response: '我先读取配置文件确认端口。\\n\\n配置端口为 3000，无需修改。' }
}));
`,
      );

      const snapshots: AgentProgressSnapshot[] = [];
      const res = await executeCli(
        { cliId: 'antigravity', executable: agyBin, workingDir: dir, permissionMode: 'full-access' },
        'check port',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snapshots.push(s); },
      );

      expect(res.sessionId).toBe('agy-sep-1');
      expect(res.content).toBe('配置端口为 3000，无需修改。');
      expect(res.content).not.toContain('我先读取配置文件确认端口');
      expect(snapshots.at(-1)?.narrative?.some((n) => n.text.includes('我先读取配置文件确认端口'))).toBe(true);
    }),
  );

  test(
    'antigravity stream-json preserves post-tool prose across background system_message and late tool completion (agent_response & planner_response)',
    withTempDir(async (dir) => {
      const agyBin = writeFakeBin(
        dir,
        'agy',
        `
const promptArg = process.argv.find((a) => a.startsWith('-p=')) || '';
const mode = promptArg.slice(3);
const emit = (obj) => console.log(JSON.stringify(obj));

if (mode === 'agent_response_bg') {
  emit({ event: 'init', conversation_id: 'agy-bg-ar' });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-ar', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '先同步远端分支再排查。\\n' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-ar', step_index: 10, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', title: 'git fetch' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-ar', step_index: 11, state: 'DONE', step_type: 'tool', tool_name: 'read_file', title: 'api-client.ts' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-ar', step_index: 96, state: 'DONE', step_type: 'agent_response', text_delta: '**结论：确实没带。** 主工作区确认卡片缺失 entrance_from。\\n' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-ar', step_index: 97, state: 'DONE', step_type: 'system_message' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-ar', step_index: 10, state: 'FAILED', step_type: 'tool', tool_name: 'run_command', title: 'git fetch' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-ar', step_index: 98, state: 'DONE', step_type: 'agent_response', text_delta: '补充说明：后台 git fetch 超时，结论不受影响。\\n' } });
  emit({ event: 'result', result: { conversation_id: 'agy-bg-ar', status: 'OK', response: '补充说明：后台 git fetch 超时，结论不受影响。' } });
} else if (mode === 'planner_response_bg') {
  emit({ event: 'init', conversation_id: 'agy-bg-pr' });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-pr', step_index: 1, state: 'DONE', step_type: 'planner_response', response: '先同步远端分支。' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-pr', step_index: 10, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', title: 'git fetch' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-pr', step_index: 96, state: 'ACTIVE', step_type: 'planner_response', response: '**结论：确实没带。**' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-pr', step_index: 96, state: 'DONE', step_type: 'planner_response', response: '**结论：确实没带。** 完整链路已确认。' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-pr', step_index: 97, state: 'DONE', step_type: 'system_message' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-pr', step_index: 10, state: 'FAILED', step_type: 'tool', tool_name: 'run_command', title: 'git fetch' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-bg-pr', step_index: 98, state: 'DONE', step_type: 'planner_response', response: '补充说明：后台 git fetch 超时。' } });
  emit({ event: 'result', result: { conversation_id: 'agy-bg-pr', status: 'OK', response: '补充说明：后台 git fetch 超时。' } });
}
`,
      );

      const snaps1: AgentProgressSnapshot[] = [];
      const res1 = await executeCli(
        { cliId: 'antigravity', executable: agyBin, workingDir: dir, permissionMode: 'full-access' },
        'agent_response_bg',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snaps1.push(s); },
      );
      expect(res1.content).toBe(
        '**结论：确实没带。** 主工作区确认卡片缺失 entrance_from。\n\n补充说明：后台 git fetch 超时，结论不受影响。',
      );
      expect(res1.content).not.toContain('先同步远端分支再排查');
      expect(snaps1.at(-1)?.steps.find((s) => s.id === '10')?.status).toBe('failed');

      const snaps2: AgentProgressSnapshot[] = [];
      const res2 = await executeCli(
        { cliId: 'antigravity', executable: agyBin, workingDir: dir, permissionMode: 'full-access' },
        'planner_response_bg',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snaps2.push(s); },
      );
      expect(res2.content).toBe(
        '**结论：确实没带。** 完整链路已确认。\n\n补充说明：后台 git fetch 超时。',
      );
      expect(res2.content).not.toContain('先同步远端分支');
      expect(snaps2.at(-1)?.steps.find((s) => s.id === '10')?.status).toBe('failed');
    }),
  );

  test(
    'claude stream-json demotes assistant text followed by tool_use into narrative and keeps final post-tool answer clean',
    withTempDir(async (dir) => {
      const claudeBin = writeFakeBin(
        dir,
        'claude',
        `
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({
  type: 'assistant',
  session_id: 'cl-sep-1',
  message: {
    id: 'a1',
    content: [
      { type: 'text', text: '先查看依赖版本。' },
      { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'package.json' } }
    ]
  }
}));
console.log(JSON.stringify({
  type: 'user',
  session_id: 'cl-sep-1',
  message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: false }] }
}));
console.log(JSON.stringify({
  type: 'assistant',
  session_id: 'cl-sep-1',
  message: { id: 'a2', content: [{ type: 'text', text: '依赖版本为 TypeScript 5.8。' }] }
}));
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  session_id: 'cl-sep-1',
  result: '依赖版本为 TypeScript 5.8。'
}));
`,
      );

      const snapshots: AgentProgressSnapshot[] = [];
      const res = await executeCli(
        { cliId: 'claude', executable: claudeBin, workingDir: dir, permissionMode: 'read-only' },
        'check ts version',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snapshots.push(s); },
      );

      expect(res.content).toBe('依赖版本为 TypeScript 5.8。');
      expect(res.content).not.toContain('先查看依赖版本');
      expect(snapshots.at(-1)?.narrative?.some((n) => n.text.includes('先查看依赖版本'))).toBe(true);
    }),
  );

  test(
    'delta stream adapter (opencode) discards pre-tool delta text into narrative and returns only post-tool delta prose',
    withTempDir(async (dir) => {
      const ocBin = writeFakeBin(
        dir,
        'opencode',
        `
console.log(JSON.stringify({ type: 'text', sessionID: 'oc-sep-1', part: { type: 'text', text: '先搜索错误日志...' } }));
console.log(JSON.stringify({ type: 'tool_use', sessionID: 'oc-sep-1', part: { callID: 't1', tool: 'bash', state: { status: 'completed', title: 'grep error' } } }));
console.log(JSON.stringify({ type: 'text', sessionID: 'oc-sep-1', part: { type: 'text', text: '已定位到 2 处空指针异常。' } }));
`,
      );

      const snapshots: AgentProgressSnapshot[] = [];
      const res = await executeCli(
        { cliId: 'opencode', executable: ocBin, workingDir: dir, permissionMode: 'workspace-write' },
        'find errors',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snapshots.push(s); },
      );

      expect(res.content).toBe('已定位到 2 处空指针异常。');
      expect(res.content).not.toContain('先搜索错误日志');
      expect(snapshots.at(-1)?.narrative?.some((n) => n.text.includes('先搜索错误日志'))).toBe(true);
    }),
  );
});
