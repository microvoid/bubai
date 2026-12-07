import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentProgressSnapshot } from '../../../core/progress/index.js';
import { DirectSessionPool, executeCli } from '../execute.js';
import type { CliDiagnosticEvent, CliInteractionBridge } from '../types.js';
import { handleCodexElicitation, resolveBrowserCapability, shouldEnableCodexChrome } from './codex-browser.js';

function withTempDir(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-direct-arch-'));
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

describe('Direct CLI architecture improvements (P0/P1/P2/P3)', () => {
  test('P3: runtime.capabilities.browser decouples browser policy from permissionMode', () => {
    const ordinary = {
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        connector_id: 'browser-use',
        tool_name: 'access_browser_origin',
        origin: 'https://example.com',
        risk_level: 'low',
      },
    };
    expect(resolveBrowserCapability('workspace-write')).toBe('ask');
    expect(resolveBrowserCapability('read-only')).toBe('off');
    expect(resolveBrowserCapability('full-access')).toBe('auto-origin');

    // Explicit auto-origin allows Chrome in workspace-write without full-access
    expect(handleCodexElicitation(ordinary, 'workspace-write', { capabilities: { browser: 'auto-origin' } }).action).toBe('accept');
    expect(shouldEnableCodexChrome('workspace-write', { capabilities: { browser: 'auto-origin' } })).toBe(true);

    // Explicit off disables Chrome even in full-access
    expect(handleCodexElicitation(ordinary, 'full-access', { capabilities: { browser: 'off' } }).action).toBe('cancel');
    expect(shouldEnableCodexChrome('full-access', { capabilities: { browser: 'off' } })).toBe(false);
  });

  test(
    'P0: rejected and unsupported server RPC requests emit visible progress steps and structured diagnostics',
    withTempDir(async (dir) => {
      const codexBin = writeFakeBin(
        dir,
        'codex',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let replies = {};
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-diag' } } });
  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turnId: 't-1' } });
    send({
      id: 101,
      method: 'mcpServer/elicitation/request',
      params: {
        _meta: {
          codex_approval_kind: 'mcp_tool_call',
          connector_id: 'browser-use',
          tool_name: 'access_browser_origin',
          origin: 'https://example.com',
        },
      },
    });
    send({ id: 102, method: 'item/tool/call', params: { tool: 'unknown_tool' } });
    return;
  }
  if (msg.id === 101 || msg.id === 102) {
    replies[msg.id] = msg.result;
    if (replies[101] && replies[102]) {
      send({ method: 'item/completed', params: { item: { id: 'm-1', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(replies) } } });
      send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    }
  }
});
`,
      );

      const snapshots: AgentProgressSnapshot[] = [];
      const diagnostics: CliDiagnosticEvent[] = [];
      const res = await executeCli(
        { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'workspace-write' },
        'open chrome',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snapshots.push(s); },
        undefined,
        { onDiagnostic: (ev) => diagnostics.push(ev) },
      );

      const parsed = JSON.parse(res.content);
      expect(parsed['101'].action).toBe('cancel');
      expect(parsed['102'].success).toBe(false);
      expect(diagnostics.some((d) => d.method === 'mcpServer/elicitation/request' && d.message.includes('workspace-write'))).toBe(true);
      expect(diagnostics.some((d) => d.method === 'item/tool/call' && d.code === 'unsupported_rpc_request')).toBe(true);
      const lastSteps = snapshots.at(-1)?.steps ?? [];
      expect(lastSteps.some((s) => s.status === 'failed' && s.label.includes('Chrome 站点授权'))).toBe(true);
      expect(lastSteps.some((s) => s.status === 'failed' && s.label.includes('item/tool/call'))).toBe(true);
    }),
  );

  test(
    'P1: interactive bridge handles codex-app elicitation, user input, and permissions (including across turnWorkerCommand IPC)',
    withTempDir(async (dir) => {
      const codexBin = writeFakeBin(
        dir,
        'codex',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let replies = {};
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-int' } } });
  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turnId: 't-1' } });
    send({
      id: 201,
      method: 'mcpServer/elicitation/request',
      params: {
        _meta: {
          codex_approval_kind: 'browser_auth',
          connector_id: 'browser-use',
          origin: 'https://accounts.example.com',
        },
      },
    });
    send({
      id: 202,
      method: 'item/tool/requestUserInput',
      params: {
        questions: [{ id: 'env', question: 'Deploy to?', options: [{ key: 'staging', label: 'Staging' }, { key: 'prod', label: 'Prod' }] }],
      },
    });
    return;
  }
  if (msg.id === 201 || msg.id === 202) {
    replies[msg.id] = msg.result;
    if (replies[201] && replies[202]) {
      send({ method: 'item/completed', params: { item: { id: 'm-1', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(replies) } } });
      send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    }
  }
});
`,
      );

      const askedPermissions: string[] = [];
      const askedUsers: string[] = [];
      const interaction: CliInteractionBridge = {
        async askPermission({ question }) {
          askedPermissions.push(question);
          return 'allow_once';
        },
        async askUser({ questions }) {
          askedUsers.push(questions[0]!.question);
          return [['staging']];
        },
      };

      const executeModule = path.resolve(import.meta.dir, '../execute.ts');
      const turnEntry = path.join(dir, 'turn-entry.ts');
      fs.writeFileSync(
        turnEntry,
        `import { runDirectTurnWorker } from ${JSON.stringify(executeModule)};\nrunDirectTurnWorker();\n`,
      );

      const res = await executeCli(
        { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'workspace-write' },
        'login and deploy',
        undefined,
        AbortSignal.timeout(5000),
        () => {},
        undefined,
        { turnWorkerCommand: [turnEntry], interaction },
      );

      const parsed = JSON.parse(res.content);
      expect(parsed['201'].action).toBe('accept');
      expect(parsed['201']._meta.approval_channel).toBe('chat-approval');
      expect(parsed['202']).toEqual({ answers: { env: { answers: ['staging'] } } });
      expect(askedPermissions[0]).toContain('accounts.example.com');
      expect(askedUsers).toEqual(['Deploy to?']);
    }),
  );

  test(
    'P2: DirectSessionPool reuses codex-app process across turns, repoints output dir symlink, and cleans up on closeAll',
    withTempDir(async (dir) => {
      const codexBin = writeFakeBin(
        dir,
        'codex',
        `
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let initCount = 0;
let startCount = 0;
let turnCount = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    initCount += 1;
    return send({ id: msg.id, result: { ok: true } });
  }
  if (msg.method === 'thread/start') {
    startCount += 1;
    return send({ id: msg.id, result: { thread: { id: 'thr-pooled' } } });
  }
  if (msg.method === 'turn/start') {
    turnCount += 1;
    const text = msg.params.input[0].text;
    if (process.env.BUBAI_OUTPUT_DIR) {
      fs.writeFileSync(path.join(process.env.BUBAI_OUTPUT_DIR, 'out-' + turnCount + '.txt'), text);
    }
    send({ id: msg.id, result: { turnId: 't-' + turnCount } });
    send({
      method: 'item/completed',
      params: {
        item: {
          id: 'm-' + turnCount,
          type: 'agentMessage',
          phase: 'final_answer',
          text: JSON.stringify({ pid: process.pid, initCount, startCount, turnCount, text }),
        },
      },
    });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
`,
      );

      const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
      try {
        const out1 = path.join(dir, 'out1');
        const out2 = path.join(dir, 'out2');
        fs.mkdirSync(out1);
        fs.mkdirSync(out2);

        const agent = {
          cliId: 'codex-app' as const,
          executable: codexBin,
          workingDir: dir,
          permissionMode: 'full-access' as const,
        };

        const r1 = await executeCli(
          agent,
          'first turn',
          undefined,
          AbortSignal.timeout(5000),
          () => {},
          { output: out1, inputs: [] },
          { sessionPool: pool, sessionPoolKey: 'pool-key-1' },
        );
        const r2 = await executeCli(
          agent,
          'second turn',
          r1.sessionId,
          AbortSignal.timeout(5000),
          () => {},
          { output: out2, inputs: [] },
          { sessionPool: pool, sessionPoolKey: 'pool-key-1' },
        );

        const p1 = JSON.parse(r1.content);
        const p2 = JSON.parse(r2.content);
        expect(p2.pid).toBe(p1.pid);
        expect(p2.initCount).toBe(1);
        expect(p2.startCount).toBe(1);
        expect(p2.turnCount).toBe(2);
        expect(fs.readFileSync(path.join(out1, 'out-1.txt'), 'utf8')).toBe('first turn');
        expect(fs.readFileSync(path.join(out2, 'out-2.txt'), 'utf8')).toBe('second turn');
        expect(pool.size).toBe(1);
      } finally {
        pool.closeAll();
        expect(pool.size).toBe(0);
      }
    }),
  );

  test(
    'semantic progress: codex-app extracts reasoning, commentary, and plan updates into narrative',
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
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-sem' } } });
  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turnId: 't-1' } });
    send({
      method: 'item/reasoning/summaryTextDelta',
      params: { itemId: 'r-1', delta: '**分析登录状态同步问题**\\n检查本地 token 缓存。' },
    });
    send({
      method: 'turn/plan/updated',
      params: {
        plan: [
          { step: '排查网关连接状态', status: 'in_progress' },
          { step: '补充回归单测', status: 'pending' },
        ],
      },
    });
    send({
      method: 'item/completed',
      params: {
        item: {
          id: 'c-1',
          type: 'agentMessage',
          phase: 'commentary',
          text: '已定位到状态同步延迟的原因，准备修复。',
        },
      },
    });
    send({
      method: 'item/completed',
      params: { item: { id: 'm-1', type: 'agentMessage', phase: 'final_answer', text: 'semantic ok' } },
    });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
`,
      );

      const snapshots: AgentProgressSnapshot[] = [];
      const res = await executeCli(
        { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
        'check auth',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snapshots.push(s); },
      );

      expect(res).toEqual({ sessionId: 'thr-sem', content: 'semantic ok' });
      const lastNarrative = snapshots.at(-1)?.narrative ?? [];
      expect(lastNarrative.some((n) => n.kind === 'thought' && n.text === '分析登录状态同步问题')).toBe(true);
      expect(lastNarrative.some((n) => n.kind === 'phase' && n.text === '排查网关连接状态' && n.status === 'running')).toBe(true);
      expect(lastNarrative.some((n) => n.kind === 'thought' && n.text.includes('已定位到状态同步延迟的原因'))).toBe(true);
    }),
  );

  test(
    'semantic progress: minimax ACP extracts agent_thought_chunk and plan updates into narrative',
    withTempDir(async (dir) => {
      const mcodeBin = writeFakeBin(
        dir,
        'mcode',
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'mm-sem', configOptions: [] } });
  if (msg.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: 'mm-sem',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: '**梳理 ACP 协议事件流**\\n先解析思考块。' },
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: 'mm-sem',
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: '核对事件映射规则', status: 'completed' },
            { content: '输出最终结论', status: 'in_progress' },
          ],
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: 'mm-sem',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'minimax semantic ok' } },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      );

      const snapshots: AgentProgressSnapshot[] = [];
      const res = await executeCli(
        { cliId: 'minimax', executable: mcodeBin, workingDir: dir, permissionMode: 'full-access' },
        'check minimax semantic',
        undefined,
        AbortSignal.timeout(5000),
        (s) => { snapshots.push(s); },
      );

      expect(res).toEqual({ sessionId: 'mm-sem', content: 'minimax semantic ok' });
      const lastNarrative = snapshots.at(-1)?.narrative ?? [];
      expect(lastNarrative.some((n) => n.kind === 'thought' && n.text === '梳理 ACP 协议事件流')).toBe(true);
      expect(lastNarrative.some((n) => n.kind === 'phase' && n.text === '核对事件映射规则' && n.status === 'done')).toBe(true);
      expect(lastNarrative.some((n) => n.kind === 'phase' && n.text === '输出最终结论' && n.status === 'running')).toBe(true);
    }),
  );
});
