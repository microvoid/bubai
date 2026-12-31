import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DirectSessionPool,
  executeCli,
  executeWithQuotaFailover,
  getCliPersistentCapabilities,
  type DirectCliAgentConfig,
} from '../index.js';
import type { CliAgent } from '../types.js';

function createWorkerEntry(dir: string): string {
  const workerEntry = path.join(dir, 'worker-entry.ts');
  fs.writeFileSync(
    workerEntry,
    `import { superviseDirectCli } from ${JSON.stringify(fileURLToPath(new URL('../worker.ts', import.meta.url)))};\nsuperviseDirectCli(process.argv.slice(2));\n`,
  );
  return workerEntry;
}

describe('Unified PersistentRuntimeSession across agy-acp, pi-rpc, claude-stream, codex-app', () => {
  it('antigravity ACP supports double baton-handoff mid-turn live steer, session/cancel warm recovery, and fresh per-turn BUBAI_TURN_CONTEXT_FILE', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-agy-acp-session-'));
    const workDir = path.join(dir, 'work');
    const out1 = path.join(dir, 'out1');
    const out2 = path.join(dir, 'out2');
    const out3 = path.join(dir, 'out3');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(out1, { recursive: true });
    fs.mkdirSync(out2, { recursive: true });
    fs.mkdirSync(out3, { recursive: true });
    const workerEntry = createWorkerEntry(dir);
    const seenTokensFile = path.join(dir, 'tokens.jsonl');

    // Real stdio child process speaking exact Antigravity ACP Server 1.6.4 wire semantics
    const acpBin = path.join(dir, 'fake-agy-acp');
    fs.writeFileSync(
      acpBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] !== 'acp') {
  console.error('Expected acp subcommand, got:', process.argv.slice(2));
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = 'acp-session-1111';
let activePromptId = null;
let activeTimer = null;
let steered = [];
let turnSeq = 0;

function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n'); }
function recordTurnCtx(tag) {
  const ctxFile = process.env.BUBAI_TURN_CONTEXT_FILE;
  const parsed = ctxFile && fs.existsSync(ctxFile) ? JSON.parse(fs.readFileSync(ctxFile, 'utf8')) : {};
  fs.appendFileSync(${JSON.stringify(seenTokensFile)}, JSON.stringify({ tag, postToken: parsed.postToken, initialPostToken: parsed.initialPostToken, ipcSocket: parsed.ipcSocket, turnId: parsed.turnId, pid: process.pid }) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'Fake AGY ACP', version: '1.6.4' } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      id: msg.id,
      result: {
        sessionId: sid,
        models: { availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }], currentModelId: 'gemini-4-neon-high' },
        configOptions: [
          { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
          { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'plan' }, { value: 'accept-edits' }, { value: 'auto' }] },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/cancel') {
    if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-cancel', status: 'failed' } } });
      send({ id, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt?.[0]?.text || '');
    if (activePromptId !== null) {
      // Exact ACP 1.6.4 baton handoff: previous prompt resolves immediately while running tool continues!
      const prevId = activePromptId;
      activePromptId = msg.id;
      steered.push(text);
      send({ id: prevId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } });
      return;
    }
    turnSeq += 1;
    recordTurnCtx('turn-' + turnSeq);
    activePromptId = msg.id;
    steered = [];
    if (text.includes('WAIT_FOR_STEER')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', status: 'in_progress' } } });
      activeTimer = setTimeout(() => {
        const finalId = activePromptId;
        activePromptId = null;
        activeTimer = null;
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } } });
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MERGED:' + steered.join('|') } } } });
        send({ id: finalId, result: { stopReason: 'end_turn', usage: { inputTokens: 50, cachedReadTokens: 80, outputTokens: 30, totalTokens: 160 } } });
      }, 300);
    } else if (text.includes('LONG_CANCELABLE')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-cancel', title: 'sleep_tool', status: 'in_progress' } } });
      activeTimer = setTimeout(() => {
        const finalId = activePromptId;
        activePromptId = null;
        send({ id: finalId, result: { stopReason: 'end_turn' } });
      }, 15000);
    } else {
      const finalId = activePromptId;
      activePromptId = null;
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WARM_AFTER_CANCEL_OK' } } } });
      send({ id: finalId, result: { stopReason: 'end_turn', usage: { inputTokens: 25, cachedReadTokens: 150, outputTokens: 10, totalTokens: 185 } } });
    }
  }
});
`,
      { mode: 0o700 },
    );

    const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
    const agent: CliAgent = {
      cliId: 'antigravity',
      executable: acpBin,
      workingDir: workDir,
      permissionMode: 'full-access',
      runtime: { model: 'Gemini Helium (Low)', reasoningEffort: 'low' },
    };
    const poolKey = 'agy-acp-pool-test-key';

    try {
      expect(getCliPersistentCapabilities('antigravity')).toEqual({
        poolable: true,
        liveSteer: true,
        cancel: true,
      });

      // Turn 1: double mid-turn baton-handoff live steer!
      let toolRunningResolve!: () => void;
      const toolRunning = new Promise<void>((r) => { toolRunningResolve = r; });
      const turn1Promise = executeCli(
        agent,
        'WAIT_FOR_STEER',
        undefined,
        new AbortController().signal,
        (snap) => {
          if (snap.steps.some((s) => s.id === 'tc-1' && s.status === 'running')) {
            toolRunningResolve();
          }
        },
        { inputs: [], output: out1 },
        {
          workerCommand: [workerEntry],
          sessionPool: pool,
          sessionPoolKey: poolKey,
          turnEnv: { BUBAI_POST_TOKEN: 'tok-turn-1', BUBAI_TURN_ID: 'turn-1', BUBAI_IPC_SOCKET: '/tmp/pool-test.sock' },
        },
      );

      await toolRunning;
      const s1 = await pool.steerDetailed(poolKey, 'STEER_ONE');
      const s2 = await pool.steerDetailed(poolKey, 'STEER_TWO');
      expect(s1).toEqual({ accepted: true });
      expect(s2).toEqual({ accepted: true });

      const r1 = await turn1Promise;
      expect(r1.content).toBe('MERGED:STEER_ONE|STEER_TWO');
      expect(r1.sessionId).toBe('acp-session-1111');
      expect(r1.usage?.totalTokens).toBe(400); // accumulated across double baton handoff (120 + 120 + 160)!
      expect(r1.usage?.cacheReadTokens).toBe(80);

      // Steer after completion must be rejected cleanly (window_closed)
      const afterClose = await pool.steerDetailed(poolKey, 'LATE');
      expect(afterClose.accepted).toBe(false);

      // Turn 2: explicit cancel via pool.cancel() keeps warm process alive!
      let cancelToolResolve!: () => void;
      const cancelTool = new Promise<void>((r) => { cancelToolResolve = r; });
      const turn2Promise = executeCli(
        agent,
        'LONG_CANCELABLE',
        r1.sessionId,
        new AbortController().signal,
        (snap) => {
          if (snap.steps.some((s) => s.id === 'tc-cancel' && s.status === 'running')) {
            cancelToolResolve();
          }
        },
        { inputs: [], output: out2 },
        {
          workerCommand: [workerEntry],
          sessionPool: pool,
          sessionPoolKey: poolKey,
          turnEnv: { BUBAI_POST_TOKEN: 'tok-turn-2', BUBAI_TURN_ID: 'turn-2', BUBAI_IPC_SOCKET: '/tmp/pool-test.sock' },
        },
      );
      await cancelTool;
      expect(await pool.cancel(poolKey, 'user clicked stop')).toBe(true);
      const r2 = await turn2Promise;
      expect(r2.cancelled).toBe(true);
      expect(r2.content).toBe('user clicked stop');
      expect(pool.has(poolKey)).toBe(true);

      // Turn 3: reuses the SAME warm PID & receives fresh BUBAI_TURN_CONTEXT_FILE token!
      const r3 = await executeCli(
        agent,
        'FOLLOW_UP',
        r1.sessionId,
        new AbortController().signal,
        () => {},
        { inputs: [], output: out3 },
        {
          workerCommand: [workerEntry],
          sessionPool: pool,
          sessionPoolKey: poolKey,
          turnEnv: { BUBAI_POST_TOKEN: 'tok-turn-3', BUBAI_TURN_ID: 'turn-3', BUBAI_IPC_SOCKET: '/tmp/pool-test.sock' },
        },
      );
      expect(r3.content).toBe('WARM_AFTER_CANCEL_OK');
      expect(r3.cancelled).toBeUndefined();

      const records = fs
        .readFileSync(seenTokensFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { tag: string; postToken: string; initialPostToken?: string; ipcSocket?: string; turnId: string; pid: number });
      expect(records.map((r) => r.postToken)).toEqual(['tok-turn-1', 'tok-turn-2', 'tok-turn-3']);
      expect(records.map((r) => r.initialPostToken)).toEqual(['tok-turn-1', 'tok-turn-1', 'tok-turn-1']);
      expect(records.map((r) => r.ipcSocket)).toEqual(['/tmp/pool-test.sock', '/tmp/pool-test.sock', '/tmp/pool-test.sock']);
      expect(new Set(records.map((r) => r.pid)).size).toBe(1); // single warm persistent PID!
    } finally {
      pool.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pi --mode rpc supports native mid-turn steer, abort warm recovery, and auto-fallback when --mode rpc is unsupported', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-pi-rpc-session-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const workerEntry = createWorkerEntry(dir);

    const piRpcBin = path.join(dir, 'fake-pi-rpc');
    fs.writeFileSync(
      piRpcBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
if (!process.argv.includes('rpc')) process.exit(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let steered = [];
let timer = null;
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === 'prompt') {
    steered = [];
    emit({ type: 'response', id: cmd.id, command: 'prompt', success: true });
    emit({ type: 'agent_start', sessionId: 'pi-sess-42' });
    if (cmd.message.includes('STEER_ME')) {
      emit({ type: 'tool_execution_start', toolCallId: 'pi-tool-1', toolName: 'shell_exec' });
      timer = setTimeout(() => {
        timer = null;
        emit({ type: 'tool_execution_end', toolCallId: 'pi-tool-1', toolName: 'shell_exec', isError: false });
        emit({ type: 'message_end', sessionId: 'pi-sess-42', message: { role: 'assistant', content: [{ type: 'text', text: 'PI_RPC:' + steered.join('+') }] } });
        emit({ type: 'agent_end' });
      }, 250);
    } else if (cmd.message.includes('ABORT_ME')) {
      emit({ type: 'tool_execution_start', toolCallId: 'pi-tool-abort', toolName: 'shell_exec' });
      timer = setTimeout(() => { emit({ type: 'agent_end' }); }, 15000);
    } else {
      emit({ type: 'message_end', sessionId: 'pi-sess-42', message: { role: 'assistant', content: [{ type: 'text', text: 'PI_WARM_OK' }] } });
      emit({ type: 'agent_end' });
    }
  } else if (cmd.type === 'steer') {
    steered.push(cmd.message);
    emit({ type: 'response', id: cmd.id, command: 'steer', success: true, data: { disposition: 'queued' } });
  } else if (cmd.type === 'abort') {
    if (timer) { clearTimeout(timer); timer = null; }
    emit({ type: 'response', id: cmd.id, command: 'abort', success: true });
    emit({ type: 'agent_end' });
  }
});
`,
      { mode: 0o700 },
    );

    // Legacy pi binary that only understands `-p --mode json` (rejects `--mode rpc`)
    const legacyPiBin = path.join(dir, 'fake-pi-legacy');
    fs.writeFileSync(
      legacyPiBin,
      `#!/usr/bin/env node
if (process.argv.includes('rpc')) {
  console.error('unknown mode: rpc');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'message_end', sessionId: 'legacy-pi-1', message: { role: 'assistant', content: 'LEGACY_PI_FALLBACK_OK' } }));
`,
      { mode: 0o700 },
    );

    const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
    try {
      const rpcAgent: CliAgent = { cliId: 'pi', executable: piRpcBin, workingDir: workDir, permissionMode: 'full-access' };
      const key = 'pi-rpc-key';
      let enteredResolve!: () => void;
      const entered = new Promise<void>((r) => { enteredResolve = r; });
      const t1 = executeCli(
        rpcAgent,
        'STEER_ME',
        undefined,
        new AbortController().signal,
        (s) => { if (s.steps.some((x) => x.id === 'pi-tool-1')) enteredResolve(); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      await entered;
      expect(await pool.steerDetailed(key, 'EXTRA_PI_STEER')).toEqual({ accepted: true });
      const res1 = await t1;
      expect(res1.content).toBe('PI_RPC:EXTRA_PI_STEER');
      expect(res1.sessionId).toBe('pi-sess-42');

      // Abort + warm reuse
      let abortEnteredResolve!: () => void;
      const abortEntered = new Promise<void>((r) => { abortEnteredResolve = r; });
      const t2 = executeCli(
        rpcAgent,
        'ABORT_ME',
        res1.sessionId,
        new AbortController().signal,
        (s) => { if (s.steps.some((x) => x.id === 'pi-tool-abort')) abortEnteredResolve(); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      await abortEntered;
      expect(await pool.cancel(key, 'stop pi')).toBe(true);
      const res2 = await t2;
      expect(res2.cancelled).toBe(true);
      const res3 = await executeCli(
        rpcAgent,
        'NEXT',
        res1.sessionId,
        new AbortController().signal,
        () => {},
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      expect(res3.content).toBe('PI_WARM_OK');

      // Legacy fallback when --mode rpc fails
      const legacyAgent: CliAgent = { cliId: 'pi', executable: legacyPiBin, workingDir: workDir, permissionMode: 'full-access' };
      const legacyRes = await executeCli(
        legacyAgent,
        'hello',
        undefined,
        new AbortController().signal,
        () => {},
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: 'pi-legacy-key' },
      );
      expect(legacyRes.content).toBe('LEGACY_PI_FALLBACK_OK');
      expect(pool.isExecutableUnsupported('pi', legacyPiBin)).toBe(true);
    } finally {
      pool.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('claude persistent stream-json supports control_request interrupt and warm multi-turn reuse when BUBAI_CLAUDE_STREAM=1', async () => {
    const prev = process.env.BUBAI_CLAUDE_STREAM;
    process.env.BUBAI_CLAUDE_STREAM = '1';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-claude-stream-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const workerEntry = createWorkerEntry(dir);
    const claudeBin = path.join(dir, 'fake-claude');
    fs.writeFileSync(
      claudeBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
if (!process.argv.includes('--input-format')) process.exit(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let timer = null;
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    if (timer) { clearTimeout(timer); timer = null; }
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Interrupted', session_id: 'claude-sess-7' });
    return;
  }
  if (msg.type === 'user') {
    const text = msg.message?.content || '';
    if (text.includes('SLOW')) {
      emit({ type: 'assistant', session_id: 'claude-sess-7', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'sleep 10' } }] } });
      timer = setTimeout(() => { emit({ type: 'result', subtype: 'success', is_error: false, result: 'NEVER', session_id: 'claude-sess-7' }); }, 15000);
    } else {
      emit({ type: 'result', subtype: 'success', is_error: false, result: 'CLAUDE_WARM:' + text, session_id: 'claude-sess-7' });
    }
  }
});
`,
      { mode: 0o700 },
    );

    const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
    try {
      const agent: CliAgent = { cliId: 'claude', executable: claudeBin, workingDir: workDir, permissionMode: 'full-access' };
      const key = 'claude-stream-key';
      let startedResolve!: () => void;
      const started = new Promise<void>((r) => { startedResolve = r; });
      const t1 = executeCli(
        agent,
        'SLOW',
        undefined,
        new AbortController().signal,
        (s) => { if (s.steps.some((x) => x.id === 'tu-1')) startedResolve(); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      await started;
      expect(await pool.cancel(key, 'stop claude')).toBe(true);
      const r1 = await t1;
      expect(r1.cancelled).toBe(true);
      expect(pool.has(key)).toBe(true);

      const r2 = await executeCli(
        agent,
        'SECOND_PROMPT',
        r1.sessionId,
        new AbortController().signal,
        () => {},
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      expect(r2.content).toBe('CLAUDE_WARM:SECOND_PROMPT');
    } finally {
      pool.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
      if (prev === undefined) delete process.env.BUBAI_CLAUDE_STREAM;
      else process.env.BUBAI_CLAUDE_STREAM = prev;
    }
  });

  it('antigravity ACP converts inline ⚠ executor error banners into real errors (evicting pool & enabling failover) without false-positiving on normal ⚠ prose', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-agy-acp-err-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const workerEntry = createWorkerEntry(dir);

    const acpBin = path.join(dir, 'fake-agy-acp-err');
    fs.writeFileSync(
      acpBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv[2] !== 'acp') process.exit(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = 'acp-err-session';
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'Fake AGY ACP', version: '1.6.4' } } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    send({ id: msg.id, result: { sessionId: sid, models: { availableModels: [], currentModelId: 'gemini-4-neon-xhigh' }, configOptions: [] } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text.includes('TRIGGER_VERIFY_AFTER_TOOL')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-1', content: { type: 'text', text: '正在检查构建产物...' } } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', status: 'completed' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Verification Required\\n' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('TRIGGER_VERIFY_WITH_LINK')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Verification Required\\nVerify account: https://accounts.google.com/verify-test\\n' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('TRIGGER_QUOTA_AFTER_PARTIAL')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-2', content: { type: 'text', text: '已完成前半段分析，' } } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Model quota exhausted\\n' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('NORMAL_WARNING_PROSE')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-3', content: { type: 'text', text: '⚠ 注意：跳过 2 个未配置目录，其余全部通过。' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('DISCUSS_ERROR_PROSE')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-4', content: { type: 'text', text: '排查结论：刚才出现 ⚠ Verification Required 是 Google 403，现已修复。' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-ok', content: { type: 'text', text: 'OK' } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      { mode: 0o700 },
    );

    const fallbackBin = path.join(dir, 'fake-fallback-codex');
    fs.writeFileSync(
      fallbackBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fb-sess-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'FALLBACK_RECOVERED_OK' } }));
`,
      { mode: 0o700 },
    );

    const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
    const primaryAgent: DirectCliAgentConfig = {
      externalId: 'direct-agy-err-test',
      name: 'shuihu-game-leader',
      cliId: 'antigravity',
      executable: acpBin,
      workingDir: workDir,
      permissionMode: 'full-access',
      runtime: {
        fallbackRuntime: {
          cliId: 'codex',
          executable: fallbackBin,
        },
      },
    };
    const key = 'agy-acp-err-key';

    try {
      // 1. Real agy acp `\n⚠ Verification Required\n` + end_turn must reject and evict the pooled process.
      await expect(
        executeCli(primaryAgent, 'TRIGGER_VERIFY_AFTER_TOOL', undefined, AbortSignal.timeout(8_000), () => {}, undefined, {
          workerCommand: [workerEntry],
          sessionPool: pool,
          sessionPoolKey: key,
        }),
      ).rejects.toThrow(/Antigravity ACP error: Verification Required/);
      expect(pool.has(key)).toBe(false);

      // 2. Verification Required with link preserves the verify URL in the thrown error.
      await expect(
        executeCli(primaryAgent, 'TRIGGER_VERIFY_WITH_LINK', undefined, AbortSignal.timeout(8_000), () => {}, undefined, {
          workerCommand: [workerEntry],
          sessionPool: pool,
          sessionPoolKey: key,
        }),
      ).rejects.toThrow(/https:\/\/accounts\.google\.com\/verify-test/);

      // 3. Partial text followed by `\n⚠ Model quota exhausted\n` rejects and triggers quota failover!
      const failoverOut = await executeWithQuotaFailover({
        primaryAgent,
        signal: AbortSignal.timeout(8_000),
        runPrimary: () =>
          executeCli(primaryAgent, 'TRIGGER_QUOTA_AFTER_PARTIAL', undefined, AbortSignal.timeout(8_000), () => {}, undefined, {
            workerCommand: [workerEntry],
            sessionPool: pool,
            sessionPoolKey: key,
          }),
        runFallback: (fb) =>
          executeCli(fb, 'TRIGGER_QUOTA_AFTER_PARTIAL', undefined, AbortSignal.timeout(8_000), () => {}, undefined, {
            workerCommand: [workerEntry],
          }),
      });
      expect(failoverOut.usedFallback).toBe(true);
      expect(failoverOut.reply.content).toBe('FALLBACK_RECOVERED_OK');

      // 4. Counter-examples: normal replies starting with `⚠ 注意：` or discussing `⚠ Verification Required` MUST succeed.
      const normalWarn = await executeCli(primaryAgent, 'NORMAL_WARNING_PROSE', undefined, AbortSignal.timeout(8_000), () => {}, undefined, {
        workerCommand: [workerEntry],
        sessionPool: pool,
        sessionPoolKey: key,
      });
      expect(normalWarn.content).toBe('⚠ 注意：跳过 2 个未配置目录，其余全部通过。');
      expect(pool.has(key)).toBe(true);

      const discussErr = await executeCli(primaryAgent, 'DISCUSS_ERROR_PROSE', normalWarn.sessionId, AbortSignal.timeout(8_000), () => {}, undefined, {
        workerCommand: [workerEntry],
        sessionPool: pool,
        sessionPoolKey: key,
      });
      expect(discussErr.content).toContain('刚才出现 ⚠ Verification Required');
    } finally {
      pool.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('antigravity ACP preserves main answer when an earlier background task finishes later and triggers a postscript, while still demoting prose before new tool calls', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-agy-acp-bg-prose-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const workerEntry = createWorkerEntry(dir);

    const acpBin = path.join(dir, 'fake-agy-acp-bg');
    fs.writeFileSync(
      acpBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv[2] !== 'acp') process.exit(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = 'acp-bg-session';
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'Fake AGY ACP', version: '1.6.4' } } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    send({ id: msg.id, result: { sessionId: sid, models: { availableModels: [], currentModelId: 'gemini-4-neon-xhigh' }, configOptions: [] } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text.includes('BG_POSTSCRIPT_WITH_MSG_ID')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-10', title: 'git fetch', status: 'in_progress' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-11', title: 'read_file', status: 'completed' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-96', content: { type: 'text', text: '**结论：确实没带。** ' } } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-96', content: { type: 'text', text: '主工作区确认卡片缺失 entrance_from。' } } } });
      // Earlier background task finishes after main answer — NO new tool call!
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-10', status: 'failed' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Background git fetch timed out; main answer already written.' } } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-98', content: { type: 'text', text: '补充说明：后台 git fetch 超时，结论不受影响。' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('BG_POSTSCRIPT_NO_MSG_ID')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-20', title: 'git fetch', status: 'in_progress' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正文第一段结论。' } } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-20', status: 'completed' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Background task finished.' } } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '补充说明：后台任务已完成。' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('WAITING_NOTE_THEN_NEW_TOOL')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-30', title: 'git fetch', status: 'in_progress' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'wait-1', content: { type: 'text', text: '正在等待后台任务完成，稍候汇总结果。' } } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-30', status: 'completed' } } });
      // A brand-new tool call runs after wakeup -> waiting note MUST be demoted to commentary!
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-31', title: 'run_command', status: 'completed' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'final-1', content: { type: 'text', text: '最终核验结论：全部通过。' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('CUMULATIVE_RESEND_NO_DUP')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: '结论：已完成' } } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-2', content: { type: 'text', text: '结论：已完成全部核对。' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      { mode: 0o700 },
    );

    const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
    const agent: CliAgent = {
      cliId: 'antigravity',
      executable: acpBin,
      workingDir: workDir,
      permissionMode: 'full-access',
    };
    const key = 'agy-acp-bg-prose-key';

    try {
      const snaps1: Array<{ steps: Array<{ id: string; status: string }>; narrative?: Array<{ text: string }> }> = [];
      const res1 = await executeCli(
        agent,
        'BG_POSTSCRIPT_WITH_MSG_ID',
        undefined,
        AbortSignal.timeout(8_000),
        (s) => { snaps1.push(s as any); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      expect(res1.content).toBe(
        '**结论：确实没带。** 主工作区确认卡片缺失 entrance_from。\n\n补充说明：后台 git fetch 超时，结论不受影响。',
      );
      expect(snaps1.at(-1)?.steps.find((s) => s.id === 'tc-10')?.status).toBe('failed');

      const res2 = await executeCli(
        agent,
        'BG_POSTSCRIPT_NO_MSG_ID',
        res1.sessionId,
        AbortSignal.timeout(8_000),
        () => {},
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      expect(res2.content).toBe('正文第一段结论。\n\n补充说明：后台任务已完成。');

      const snaps3: Array<{ narrative?: Array<{ text: string }> }> = [];
      const res3 = await executeCli(
        agent,
        'WAITING_NOTE_THEN_NEW_TOOL',
        res2.sessionId,
        AbortSignal.timeout(8_000),
        (s) => { snaps3.push(s as any); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      expect(res3.content).toBe('最终核验结论：全部通过。');
      expect(res3.content).not.toContain('正在等待后台任务完成');
      expect(snaps3.at(-1)?.narrative?.some((n) => n.text.includes('正在等待后台任务完成'))).toBe(true);

      const res4 = await executeCli(
        agent,
        'CUMULATIVE_RESEND_NO_DUP',
        res3.sessionId,
        AbortSignal.timeout(8_000),
        () => {},
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      expect(res4.content).toBe('结论：已完成全部核对。');
    } finally {
      pool.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('antigravity ACP preserves >96-char thought headlines, streaming fullText updates, long plans, and >64-char tool commands without premature ellipsis truncation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-agy-acp-no-trunc-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const workerEntry = createWorkerEntry(dir);

    const longSentence =
      'Initial evaluation suggested standard auxiliary chat posts succeeded, but further inspection of the turn send ledger revealed a CLI stdin flag mismatch';
    const secondSentence =
      'Next I will inspect execute.ts and verify how multi-line heredoc text is forwarded.';
    const longPlanStep =
      'Remove hardcoded 64-char and 96-char adapter truncation across Antigravity ACP, Codex, Claude, and Pi so Web and Mobile UI clamp cleanly by real pixel width';
    const longCmd1 =
      'git log -n 10 --oneline -- packages/bot-adapters/src/runtimes/cli/adapters/antigravity-acp.ts packages/bot-adapters/src/core/progress/narrative.ts';
    const longCmd2 =
      'node -e \'const fs = require("fs"); const lines = fs.readFileSync("/tmp/turn-send-ledger.jsonl", "utf8").trim().split("\\n"); console.log(lines.length)\'';

    const acpBin = path.join(dir, 'fake-agy-acp-long-progress');
    fs.writeFileSync(
      acpBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = 'acp-session-long-progress';
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ${JSON.stringify(longSentence + '. ')} } } } });
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ${JSON.stringify(secondSentence)} } } } });
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: ${JSON.stringify(longPlanStep)}, status: 'in_progress' }] } } });
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long-1', kind: 'shell', title: ${JSON.stringify(longCmd1)}, status: 'completed' } } });
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long-2', kind: 'shell', title: ${JSON.stringify(longCmd2)}, status: 'completed' } } });
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DONE_LONG_PROGRESS' } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      { mode: 0o700 },
    );

    const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
    const agent: CliAgent = {
      cliId: 'antigravity',
      executable: acpBin,
      workingDir: workDir,
      permissionMode: 'full-access',
    };
    const key = 'agy-acp-no-trunc-key';

    try {
      const snaps: Array<{
        steps: Array<{ id: string; label: string; detail?: string }>;
        narrative?: Array<{ id: string; kind: string; text: string; fullText?: string }>;
      }> = [];
      const res = await executeCli(
        agent,
        'RUN_LONG_PROGRESS',
        undefined,
        AbortSignal.timeout(8_000),
        (s) => { snaps.push(s as any); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      expect(res.content).toBe('DONE_LONG_PROGRESS');
      const finalSnap = snaps.at(-1);
      expect(finalSnap).toBeDefined();

      const thought = finalSnap!.narrative?.find((n) => n.kind === 'thought');
      expect(thought?.text).toBe(longSentence);
      expect(thought?.text.endsWith('…')).toBe(false);
      expect(thought?.fullText).toBe(`${longSentence}. ${secondSentence}`);

      const plan = finalSnap!.narrative?.find((n) => n.id === 'plan:0');
      expect(plan?.text).toBe(longPlanStep);
      expect(plan?.text.endsWith('…')).toBe(false);

      const step1 = finalSnap!.steps.find((s) => s.id === 'tc-long-1');
      const step2 = finalSnap!.steps.find((s) => s.id === 'tc-long-2');
      expect(step1?.label).toBe(longCmd1);
      expect(step2?.label).toBe(longCmd2);
      expect(step1?.label.endsWith('…')).toBe(false);
      expect(step2?.label.endsWith('…')).toBe(false);
    } finally {
      pool.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('antigravity ACP survives inverted concurrent session/prompt baton handoff (gen 2 superseded by gen 1), 3-way out-of-order settle, and rejected-steer earlyCheck race', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-agy-acp-baton-race-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const workerEntry = createWorkerEntry(dir);

    // Real stdio child process reproducing exact agy acp Go goroutine lock inversion:
    // when two session/prompt RPCs arrive back-to-back, gen 2 can acquire the lock first and be
    // superseded by gen 1 -> gen 2 resolves immediately with empty end_turn while gen 1 holds the baton!
    const acpBin = path.join(dir, 'fake-agy-acp-race');
    fs.writeFileSync(
      acpBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv[2] !== 'acp') process.exit(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = 'acp-race-session';
let pendingInvertedGen1 = null;
let pendingThreeWay = [];
let pendingRejectHost = null;
let pendingHostDoneDuringEarlyCheck = null;

function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'Fake AGY ACP', version: '1.6.4' } } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    send({ id: msg.id, result: { sessionId: sid, models: { availableModels: [], currentModelId: 'gemini-4-neon-xhigh' }, configOptions: [] } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text === 'INVERTED_HOST') {
      pendingInvertedGen1 = msg.id;
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-inv', title: 'wait_inverted', status: 'in_progress' } } });
      return;
    }
    if (text === 'INVERTED_STEER' && pendingInvertedGen1 !== null) {
      const gen1Id = pendingInvertedGen1;
      pendingInvertedGen1 = null;
      // Inverted baton: gen 2 entered lock first, gen 1 superseded gen 2 -> gen 2 resolves IMMEDIATELY with empty prose!
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      // Gen 1 holds the real baton and finishes after LLM work on BOTH messages!
      setTimeout(() => {
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-inv', status: 'completed' } } });
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'INVERTED_BATON_RECOVERED_OK' } } } });
        send({ id: gen1Id, result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 } } });
      }, 180);
      return;
    }
    if (text === 'THREE_WAY_HOST') {
      pendingThreeWay = [msg.id];
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-3w', title: 'wait_3way', status: 'in_progress' } } });
      return;
    }
    if (text.startsWith('THREE_WAY_STEER_')) {
      pendingThreeWay.push(msg.id);
      if (pendingThreeWay.length === 3) {
        const [g1, g2, g3] = pendingThreeWay;
        pendingThreeWay = [];
        // Resolve gen 3 and gen 1 early; gen 2 finishes last as the real baton holder!
        send({ id: g3, result: { stopReason: 'end_turn' } });
        setTimeout(() => send({ id: g1, result: { stopReason: 'end_turn' } }), 30);
        setTimeout(() => {
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-3w', status: 'completed' } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'THREE_WAY_MIDDLE_HOLDER_OK' } } } });
          send({ id: g2, result: { stopReason: 'end_turn' } });
        }, 160);
      }
      return;
    }
    if (text === 'REJECT_STEER_HOST') {
      pendingRejectHost = msg.id;
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-rej', title: 'wait_reject', status: 'in_progress' } } });
      return;
    }
    if (text === 'REJECT_ME' && pendingRejectHost !== null) {
      const hostId = pendingRejectHost;
      pendingRejectHost = null;
      send({ id: msg.id, error: { code: -32000, message: 'busy_reject' } });
      setTimeout(() => {
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-rej', status: 'completed' } } });
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOST_SURVIVED_REJECTED_STEER' } } } });
        send({ id: hostId, result: { stopReason: 'end_turn' } });
      }, 100);
      return;
    }
    if (text === 'RACE_HOST_FINISH_BEFORE_REJECT') {
      pendingHostDoneDuringEarlyCheck = msg.id;
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-done', title: 'wait_done', status: 'in_progress' } } });
      return;
    }
    if (text === 'STEER_REJECT_AFTER_HOST_DONE' && pendingHostDoneDuringEarlyCheck !== null) {
      const hostId = pendingHostDoneDuringEarlyCheck;
      pendingHostDoneDuringEarlyCheck = null;
      // Host completes 5ms into earlyCheck, then steer rejects at 15ms -> must settle host cleanly without hanging!
      setTimeout(() => {
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOST_SETTLED_DURING_EARLY_CHECK' } } } });
        send({ id: hostId, result: { stopReason: 'end_turn' } });
      }, 5);
      setTimeout(() => {
        send({ id: msg.id, error: { code: -32000, message: 'turn_already_finished' } });
      }, 15);
      return;
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DEFAULT_OK' } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      { mode: 0o700 },
    );

    const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
    const agent: CliAgent = {
      cliId: 'antigravity',
      executable: acpBin,
      workingDir: workDir,
      permissionMode: 'full-access',
    };
    const key = 'agy-acp-baton-race-key';

    try {
      // 1. Exact production bug replay: gen 2 superseded by gen 1 (resolves first with empty end_turn)
      let invReady!: () => void;
      const invWait = new Promise<void>((r) => { invReady = r; });
      const t1 = executeCli(
        agent,
        'INVERTED_HOST',
        undefined,
        AbortSignal.timeout(8_000),
        (s) => { if (s.steps.some((x) => x.id === 'tc-inv' && x.status === 'running')) invReady(); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      await invWait;
      expect(await pool.steerDetailed(key, 'INVERTED_STEER')).toEqual({ accepted: true });
      const r1 = await t1;
      expect(r1.content).toBe('INVERTED_BATON_RECOVERED_OK');
      expect(pool.has(key)).toBe(true); // Warm session preserved, NOT evicted with session/close!

      // 2. 3-way concurrent out-of-order settle (gen 3 -> gen 1 -> gen 2 last)
      let w3Ready!: () => void;
      const w3Wait = new Promise<void>((r) => { w3Ready = r; });
      const t2 = executeCli(
        agent,
        'THREE_WAY_HOST',
        r1.sessionId,
        AbortSignal.timeout(8_000),
        (s) => { if (s.steps.some((x) => x.id === 'tc-3w' && x.status === 'running')) w3Ready(); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      await w3Wait;
      const [s2a, s2b] = await Promise.all([
        pool.steerDetailed(key, 'THREE_WAY_STEER_1'),
        pool.steerDetailed(key, 'THREE_WAY_STEER_2'),
      ]);
      expect(s2a).toEqual({ accepted: true });
      expect(s2b).toEqual({ accepted: true });
      const r2 = await t2;
      expect(r2.content).toBe('THREE_WAY_MIDDLE_HOLDER_OK');
      expect(pool.has(key)).toBe(true);

      // 3. Counterexample: steer rejected during earlyCheck while host keeps running -> host completes cleanly
      let rejReady!: () => void;
      const rejWait = new Promise<void>((r) => { rejReady = r; });
      const t3 = executeCli(
        agent,
        'REJECT_STEER_HOST',
        r2.sessionId,
        AbortSignal.timeout(8_000),
        (s) => { if (s.steps.some((x) => x.id === 'tc-rej' && x.status === 'running')) rejReady(); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      await rejWait;
      const rejSteer = await pool.steerDetailed(key, 'REJECT_ME');
      expect(rejSteer.accepted).toBe(false);
      const r3 = await t3;
      expect(r3.content).toBe('HOST_SURVIVED_REJECTED_STEER');

      // 4. Counterexample: host completes inside earlyCheck before steer rejects -> must resolve without hanging!
      let doneReady!: () => void;
      const doneWait = new Promise<void>((r) => { doneReady = r; });
      const t4 = executeCli(
        agent,
        'RACE_HOST_FINISH_BEFORE_REJECT',
        r3.sessionId,
        AbortSignal.timeout(8_000),
        (s) => { if (s.steps.some((x) => x.id === 'tc-done' && x.status === 'running')) doneReady(); },
        undefined,
        { workerCommand: [workerEntry], sessionPool: pool, sessionPoolKey: key },
      );
      await doneWait;
      const lateSteer = await pool.steerDetailed(key, 'STEER_REJECT_AFTER_HOST_DONE');
      expect(lateSteer.accepted).toBe(false);
      const r4 = await t4;
      expect(r4.content).toBe('HOST_SETTLED_DURING_EARLY_CHECK');
    } finally {
      pool.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
