import { expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DirectSessionPool, executeCli, loadOrCreatePostSecret, signPostToken } from '@bubx/bot-adapters/runtimes/cli';
import {
  buildDelegatedPrompt,
  classifyDelegateFailure,
  delegateOutputDirPath,
  delegateRunRecordPath,
  delegateViaDaemon,
  deriveDelegateMilestoneTitle,
  extractDelegateResultSummary,
  formatDelegatedPlaceholderMarkdown,
  formatDelegatedTerminationMarkdown,
  pruneDelegateArtifacts,
  pruneExpiredDelegateSessionsMap,
} from './daemon';

const cliRoot = path.resolve(import.meta.dir, '..');

async function runCli(
  bin: string,
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr?.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ stdout, stderr, code }));
  });
}

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, label: string, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error('Timed out: ' + label);
}

test('deriveDelegateMilestoneTitle strips stage prefixes, markdown syntax, and truncates to <= 64 chars', () => {
  expect(deriveDelegateMilestoneTitle('\n  STAGE: PREVIEW — 部署预览环境并回归  \n详细说明...')).toBe(
    '部署预览环境并回归',
  );
  expect(deriveDelegateMilestoneTitle('## **STAGE: DEV - 修复 [登录页](https://example.com) 样式**')).toBe(
    '修复 登录页 样式',
  );
  const longPrompt = 'STAGE: QA — ' + '核对端到端回归测试截图与多语言文案完整性'.repeat(5);
  const derived = deriveDelegateMilestoneTitle(longPrompt);
  expect(derived.length).toBeLessThanOrEqual(64);
  expect(derived.endsWith('…')).toBe(true);
});

test('extractDelegateResultSummary strips markdown noise, keeps 1-2 clean lines, and caps at 200 chars', () => {
  const rich = [
    '### **核心结论**',
    '- 已修复 [gateway.ts](file:///repo/gateway.ts) 中的子委派聚合，补齐 `resultSummary`。',
    '```ts',
    'const ignoredCode = true;',
    '```',
    '- 第二行不应超出摘要或保留多余噪声。',
  ].join('\n');
  const summary = extractDelegateResultSummary(rich);
  expect(summary).toBe('核心结论 已修复 gateway.ts 中的子委派聚合，补齐 resultSummary。');
  expect(summary).not.toContain('**');
  expect(summary).not.toContain('file://');
  expect(summary).not.toContain('ignoredCode');

  const longText = '验证通过：'.concat('所有构建、类型检查与集成回归均已绿灯通过。'.repeat(20));
  const truncated = extractDelegateResultSummary(longText);
  expect(truncated).toBeDefined();
  expect(truncated!.length).toBeLessThanOrEqual(200);
  expect(truncated!.endsWith('…')).toBe(true);
  expect(extractDelegateResultSummary('   ')).toBeUndefined();
});

test('classifyDelegateFailure & formatDelegatedTerminationMarkdown distinguish client cancel, generic cancel, timeout, and real failure', () => {
  // 1) Client disconnect / abort must always classify as cancelled even if child process wraps error (e.g. SIGTERM / AbortError)
  const clientSigterm = classifyDelegateFailure({
    err: new Error('codex-app exited with signal SIGTERM'),
    clientAborted: true,
    controllerAborted: true,
    abortReason: new Error('Delegate client disconnected'),
  });
  expect(clientSigterm.turnStatus).toBe('cancelled');
  expect(clientSigterm.clientAborted).toBe(true);

  const clientAbortErr = classifyDelegateFailure({
    err: new DOMException('The operation was aborted', 'AbortError'),
    clientAborted: true,
    controllerAborted: false,
  });
  expect(clientAbortErr.turnStatus).toBe('cancelled');
  expect(clientAbortErr.clientAborted).toBe(true);

  const clientCancelCard = formatDelegatedTerminationMarkdown({
    turnStatus: clientSigterm.turnStatus,
    clientAborted: clientSigterm.clientAborted,
    elapsedSec: 12,
    milestoneLabel: '修复登录页样式',
    reasonText: clientSigterm.reasonText,
    errText: clientSigterm.errText,
  });
  expect(clientCancelCard).toEqual({
    status: 'interrupted',
    summary: '调用方已提前中止本次委托进程',
    content:
      '⏹️ **委托任务已取消** *(12s)*\n> 修复登录页样式\n\n调用方已提前中止本次委托进程（可能已调整参数重派）。',
  });
  expect(clientCancelCard.content).not.toContain('❌');
  expect(clientCancelCard.content).not.toContain('Delegate client disconnected');

  // Client cancel without milestoneLabel omits empty quote line
  const clientCancelNoMilestone = formatDelegatedTerminationMarkdown({
    turnStatus: 'cancelled',
    clientAborted: true,
    elapsedSec: 3,
  });
  expect(clientCancelNoMilestone.status).toBe('interrupted');
  expect(clientCancelNoMilestone.content).toBe(
    '⏹️ **委托任务已取消** *(3s)*\n\n调用方已提前中止本次委托进程（可能已调整参数重派）。',
  );

  // 2) Generic cancel strips raw English Delegate client disconnected / Delegate aborted, preserves meaningful reason
  const genericRawCancel = classifyDelegateFailure({
    err: new Error('Delegate aborted'),
    clientAborted: false,
    controllerAborted: true,
    abortReason: new Error('Delegate aborted'),
  });
  expect(genericRawCancel.turnStatus).toBe('cancelled');
  expect(genericRawCancel.clientAborted).toBe(false);

  const genericRawCard = formatDelegatedTerminationMarkdown({
    turnStatus: 'cancelled',
    clientAborted: false,
    elapsedSec: 5,
    milestoneLabel: '',
    reasonText: 'Delegate client disconnected',
  });
  expect(genericRawCard).toEqual({
    status: 'interrupted',
    summary: '委托任务已取消',
    content: '⏹️ **委托任务已取消** *(5s)*\n> 本次委托任务已被取消',
  });

  const genericCustomCard = formatDelegatedTerminationMarkdown({
    turnStatus: 'cancelled',
    clientAborted: false,
    elapsedSec: 8,
    milestoneLabel: '部署预览环境',
    reasonText: '上游已切换分支，取消旧构建',
  });
  expect(genericCustomCard).toEqual({
    status: 'interrupted',
    summary: '委托任务已取消',
    content: '⏹️ **委托任务已取消** *(8s)*\n> 部署预览环境\n\n上游已切换分支，取消旧构建',
  });

  // 3) Timeout (explicit timeout & max duration)
  const hardTimeout = classifyDelegateFailure({
    err: new DOMException('The operation was aborted', 'AbortError'),
    clientAborted: false,
    controllerAborted: true,
    abortReason: new Error('Delegate timed out after 900ms'),
  });
  expect(hardTimeout.turnStatus).toBe('timeout');
  const timeoutCard = formatDelegatedTerminationMarkdown({
    turnStatus: hardTimeout.turnStatus,
    clientAborted: hardTimeout.clientAborted,
    elapsedSec: 1,
    reasonText: hardTimeout.reasonText,
    errText: hardTimeout.errText,
  });
  expect(timeoutCard).toEqual({
    status: 'timeout',
    summary: 'Delegate timed out after 900ms',
    content: '⏱️ **委托任务已超时**\n\n> Delegate timed out after 900ms',
  });

  const maxDurationTimeout = classifyDelegateFailure({
    err: new Error('Delegate exceeded maximum duration (60m)'),
    clientAborted: false,
    controllerAborted: true,
    abortReason: new Error('Delegate exceeded maximum duration (60m)'),
  });
  expect(maxDurationTimeout.turnStatus).toBe('timeout');

  // 4) Real execution failure
  const realFailure = classifyDelegateFailure({
    err: new Error('Process exited with code 1\nstderr: boom'),
    clientAborted: false,
    controllerAborted: false,
  });
  expect(realFailure.turnStatus).toBe('failed');
  const failedCard = formatDelegatedTerminationMarkdown({
    turnStatus: realFailure.turnStatus,
    clientAborted: realFailure.clientAborted,
    elapsedSec: 4,
    reasonText: realFailure.reasonText,
    errText: realFailure.errText,
  });
  expect(failedCard).toEqual({
    status: 'failed',
    summary: 'Process exited with code 1\nstderr: boom',
    content: '❌ **委托任务执行失败**\n\n> Process exited with code 1\n> stderr: boom',
  });

  // 5) Placeholder markdown renders ⏹️ for cancelled narrative and step items
  const placeholderMd = formatDelegatedPlaceholderMarkdown(
    'check cancelled icon',
    Date.now(),
    {
      toolCount: 1,
      steps: [{ id: 's1', kind: 'task', label: '已取消子任务', status: 'cancelled' }],
      narrative: [{ id: 'n1', kind: 'phase', text: '前序子任务已取消', status: 'cancelled' }],
    },
    '主任务进度',
  );
  expect(placeholderMd).toContain('- ⏹️ 前序子任务已取消');
  expect(placeholderMd).not.toContain('- ❌');

  const placeholderStepOnlyMd = formatDelegatedPlaceholderMarkdown(
    'check cancelled step icon',
    Date.now(),
    {
      toolCount: 1,
      steps: [{ id: 's1', kind: 'task', label: '子步骤已取消', status: 'cancelled' }],
    },
    '主任务进度',
  );
  expect(placeholderStepOnlyMd).toContain('- ⏹️ 子步骤已取消');
  expect(placeholderStepOnlyMd).not.toContain('- ❌');
});

test('pruneDelegateArtifacts removes expired delegate-runs records and delegate-outputs directories while keeping fresh ones', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-delegate-prune-'));
  try {
    const now = Date.now();
    const twentyDaysAgo = now - 20 * 24 * 3600 * 1000;
    const oldRunPath = delegateRunRecordPath(stateDir, 'old-run-1');
    const freshRunPath = delegateRunRecordPath(stateDir, 'fresh-run-1');
    fs.mkdirSync(path.dirname(oldRunPath), { recursive: true });
    fs.writeFileSync(oldRunPath, JSON.stringify({ subId: 'old-run-1', finishedAt: twentyDaysAgo }));
    fs.writeFileSync(freshRunPath, JSON.stringify({ subId: 'fresh-run-1', finishedAt: now - 1000 }));

    const oldOutDir = delegateOutputDirPath(stateDir, 'old-run-1');
    const freshOutDir = delegateOutputDirPath(stateDir, 'fresh-run-1');
    fs.mkdirSync(oldOutDir, { recursive: true });
    fs.mkdirSync(freshOutDir, { recursive: true });
    const oldOutFile = path.join(oldOutDir, 'old.png');
    const freshOutFile = path.join(freshOutDir, 'fresh.png');
    fs.writeFileSync(oldOutFile, 'old');
    fs.writeFileSync(freshOutFile, 'fresh');
    const staleDate = new Date(twentyDaysAgo);
    await fs.promises.utimes(oldOutFile, staleDate, staleDate);
    await fs.promises.utimes(oldOutDir, staleDate, staleDate);

    const res = await pruneDelegateArtifacts(stateDir, 14 * 24 * 3600 * 1000, now);
    expect(res).toEqual({ removedRuns: 1, removedOutputDirs: 1 });
    expect(fs.existsSync(oldRunPath)).toBe(false);
    expect(fs.existsSync(oldOutDir)).toBe(false);
    expect(fs.existsSync(freshRunPath)).toBe(true);
    expect(fs.existsSync(freshOutFile)).toBe(true);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('bub agent delegate: lists agents, delegates with session reuse, and enforces self/depth guards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-delegate-test-'));
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(cliRoot, 'node_modules/.bin/esbuild'), [
    path.join(cliRoot, 'src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  const codexBin = path.join(dir, 'codex');
  fs.writeFileSync(
    codexBin,
    `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let turnCount = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-del-1' } } });
  if (msg.method === 'thread/resume') return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
  if (msg.method === 'turn/start') {
    turnCount += 1;
    const text = msg.params.input[0].text;
    const depth = process.env.BUBAI_DELEGATE_DEPTH || '';
    const effort = msg.params.effort || null;
    const model = msg.params.model || null;
    send({ id: msg.id, result: { turnId: 't-' + turnCount } });
    send({
      method: 'item/started',
      params: { item: { id: 'cmd-' + turnCount, type: 'mcpToolCall', tool: 'chrome_open', status: 'in_progress' } },
    });
    if (text.includes('crash-turn')) {
      setTimeout(() => process.exit(1), 50);
      return;
    }
    if (text.includes('child-direct-post')) {
      const childFile = path.join(${JSON.stringify(dir)}, 'child-direct.png');
      fs.writeFileSync(childFile, 'DIRECT-CHILD-PNG');
      execFileSync(process.execPath, [${JSON.stringify(bundle)}, 'chat', 'post', '--text', 'child proactive report', '--file', childFile], {
        env: process.env,
        stdio: 'pipe',
      });
    }
    let inlineShotPath = '';
    if (text.includes('inline-image-md') && process.env.BUBAI_OUTPUT_DIR) {
      inlineShotPath = path.join(process.env.BUBAI_OUTPUT_DIR, 'shot.png');
      fs.writeFileSync(inlineShotPath, 'INLINE-PNG-' + turnCount);
    } else if (text.includes('screenshot') && process.env.BUBAI_OUTPUT_DIR) {
      fs.writeFileSync(path.join(process.env.BUBAI_OUTPUT_DIR, 'shot.png'), 'PNGDATA-' + turnCount);
    }
    setTimeout(() => {
      send({
        method: 'item/completed',
        params: { item: { id: 'cmd-' + turnCount, type: 'mcpToolCall', tool: 'chrome_open', status: 'completed' } },
      });
      send({
        method: 'item/completed',
        params: {
          item: {
            id: 'm-' + turnCount,
            type: 'agentMessage',
            phase: 'final_answer',
            text: inlineShotPath
              ? '验收截图如下：\\n\\n![截图](' + inlineShotPath + ')'
              : JSON.stringify({ pid: process.pid, turnCount, depth, effort, model, threadId: msg.params.threadId, text }),
          },
        },
      });
      send({ method: 'turn/completed', params: { turn: { id: 't-' + turnCount, status: 'completed' } } });
    }, 60);
  }
});
`,
    { mode: 0o700 },
  );

  const progressPosts: Array<{ messageId: string; progress: any }> = [];
  const createdMessages: Array<{ id: string; auth: string | null; body: any }> = [];
  const patchedMessages: Array<{ id: string; auth: string | null; body: any }> = [];
  const uploadedFiles: Array<{ auth: string | null; turnHeader: string | null; name: string }> = [];
  let nextMsgSeq = 1;

  // Minimal mock BubAI HTTP/WS server enforcing TurnUploadAuthGuard + recording live placeholder lifecycle
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization');
      if (url.pathname === '/api/instance') return Response.json({ name: 'test' });
      if (url.pathname === '/api/agents') return Response.json({ agents: [] });
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        const body = (await req.json()) as { externalId?: string; agentId?: string; name?: string };
        const id = body.externalId || body.agentId || 'ag-1';
        return Response.json({
          agent: { id, name: body.name || 'agent' },
          apiKey: `key:${id}`,
        });
      }
      if (url.pathname === '/api/uploads' && req.method === 'POST') {
        const turnHeader = req.headers.get('x-bubai-turn');
        // Simulate TurnUploadAuthGuard: turn-1 belongs ONLY to direct-antigravity-leader!
        if (turnHeader === 'turn-1' && auth !== 'Bearer key:direct-antigravity-leader') {
          return new Response(JSON.stringify({ message: 'Forbidden: turn belongs to another bot' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          });
        }
        const form = await req.formData();
        const file = form.get('file') as File | null;
        const name = file?.name || 'unknown.bin';
        uploadedFiles.push({ auth, turnHeader, name });
        return Response.json({
          attachment: {
            id: `att-${uploadedFiles.length}`,
            name,
            mimeType: file?.type || 'application/octet-stream',
            size: file?.size ?? 0,
            url: `/api/uploads/att-${uploadedFiles.length}`,
          },
        });
      }
      if (url.pathname === '/api/bot/messages' && req.method === 'POST') {
        const body = (await req.json()) as any;
        const id = `msg-${nextMsgSeq++}`;
        createdMessages.push({ id, auth, body });
        return new Response(
          JSON.stringify({
            message: {
              id,
              channelId: body.channelId || 'ch-1',
              threadId: body.threadId ?? null,
              senderAgentId: body.botId,
              content: body.content || '',
              attachments: body.attachments ?? [],
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      const patchMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)$/);
      if (patchMatch && req.method === 'PATCH') {
        const id = decodeURIComponent(patchMatch[1]!);
        const body = (await req.json()) as any;
        patchedMessages.push({ id, auth, body });
        return Response.json({
          ok: true,
          message: {
            id,
            channelId: 'ch-1',
            content: body.content ?? '',
            attachments: body.attachments ?? [],
          },
        });
      }
      const progMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/progress$/);
      if (progMatch && req.method === 'POST') {
        const body = (await req.json()) as { progress?: any };
        if (body.progress) {
          progressPosts.push({ messageId: decodeURIComponent(progMatch[1]!), progress: body.progress });
        }
        return Response.json({ ok: true, updated: true });
      }
      return Response.json({ ok: true });
    },
  });

  const config = {
    serverUrl: `http://127.0.0.1:${server.port}`,
    token: 'test-token',
    localAgents: [
      {
        externalId: 'direct-antigravity-leader',
        cliId: 'antigravity',
        executable: codexBin,
        workingDir: dir,
        name: 'Leader AGY',
        permissionMode: 'full-access',
        runtime: { responseStyle: 'concise' },
      },
      {
        externalId: 'direct-thread-leader',
        cliId: 'antigravity',
        executable: codexBin,
        workingDir: dir,
        name: 'Thread Leader',
        permissionMode: 'full-access',
        runtime: { delegateVisibility: 'thread' },
      },
      {
        externalId: 'direct-codex-app-worker',
        cliId: 'codex-app',
        executable: codexBin,
        workingDir: dir,
        name: 'CodexApp Worker',
        permissionMode: 'full-access',
      },
    ],
  };
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });

  const baseEnv: Record<string, string | undefined> = { ...process.env, BUBAI_CONFIG_DIR: configDir };
  delete baseEnv.BUBAI_IPC_SOCKET;
  delete baseEnv.BUBAI_POST_TOKEN;
  delete baseEnv.BUBAI_TURN_CONTEXT_FILE;
  delete baseEnv.BUBAI_DELEGATE_DEPTH;

  const nodeBin = 'node';
  const daemon = spawn(
    nodeBin,
    [bundle, '_desktop', 'run'],
    {
      env: baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let daemonStderr = '';
  daemon.stderr?.on('data', chunk => { daemonStderr += String(chunk); });

  try {
    // Wait for daemon IPC socket & bridge provisioning to be ready
    let lastErr = '';
    const listRes = await until(async () => {
      const res = await runCli(nodeBin, [bundle, 'agent', 'delegate', '--list', '--json'], baseEnv);
      if (res.code !== 0) {
        lastErr = res.stderr || `exit ${res.code}`;
        return undefined;
      }
      try {
        const parsed = JSON.parse(res.stdout);
        if (!parsed?.agents?.every((a: any) => Boolean(a.agentId))) return undefined;
        return parsed;
      } catch (e: any) {
        lastErr = String(e?.message || e);
        return undefined;
      }
    }, 'daemon delegate --list (lastErr: ' + lastErr + ', stderr: ' + daemonStderr + ')');

    expect(listRes.ok).toBe(true);
    expect(listRes.agents.map((a: any) => a.name)).toEqual(['Leader AGY', 'Thread Leader', 'CodexApp Worker']);
    expect(listRes.agents[0]).toMatchObject({ responseStyle: 'concise', delegateVisibility: 'progress-only' });
    expect(listRes.agents[1]).toMatchObject({ responseStyle: 'balanced', delegateVisibility: 'thread' });
    expect(listRes.agents[2]).toMatchObject({ responseStyle: 'balanced', delegateVisibility: 'progress-only' });

    const listText = await runCli(nodeBin, [bundle, 'agent', 'delegate', '--list'], baseEnv);
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain('style:concise');
    expect(listText.stdout).toContain('delegate:thread');

    const secret = loadOrCreatePostSecret(configDir);
    const leaderToken = signPostToken(secret, {
      botId: 'direct-antigravity-leader',
      channelId: 'ch-1',
      turnId: 'turn-1',
    });
    const threadLeaderToken = signPostToken(secret, {
      botId: 'direct-thread-leader',
      channelId: 'ch-1',
      turnId: 'turn-thread-1',
    });

    const parentOutputDir = path.join(dir, 'parent-out');
    fs.mkdirSync(parentOutputDir, { recursive: true });

    // Turn 1 (DEFAULT visibility = progress-only): NO thread message bubbles created, progress bubbles to parent card,
    // outputs persisted under <stateDir>/delegate-outputs/<subId>/ (NOT copied into parent $BUBAI_OUTPUT_DIR),
    // and compact execution record written to <stateDir>/delegate-runs/<subId>.json!
    const r1Proc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--title', '打开 Chrome 并截图',
        '--prompt', 'open chrome and screenshot',
        '--session', 'chrome-job',
        '--reasoning-effort', 'low',
        '--model', 'gpt-5.4',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_OUTPUT_DIR: parentOutputDir },
    );
    expect(r1Proc.code, r1Proc.stderr).toBe(0);
    const r1 = JSON.parse(r1Proc.stdout);
    expect(r1.ok).toBe(true);
    expect(r1.visibility).toBe('progress-only');
    expect(r1.messageId).toBeUndefined();
    expect(r1.sessionId).toBe('thr-del-1');
    expect(createdMessages.length).toBe(0);
    const p1 = JSON.parse(r1.content);
    expect(p1).toMatchObject({
      turnCount: 1,
      depth: '1',
      effort: 'low',
      model: 'gpt-5.4',
      threadId: 'thr-del-1',
    });
    expect(p1.text).toContain('[输出目录] ');
    expect(p1.text).toContain('bub-del-out-');
    expect(p1.text).toContain('$BUBAI_OUTPUT_DIR');
    expect(p1.text).toContain('open chrome and screenshot');
    // Default (without --copy-outputs / --output-dir) MUST NOT copy into parent $BUBAI_OUTPUT_DIR!
    expect(fs.readdirSync(parentOutputDir)).toEqual([]);
    const expectedDelegateOutR1 = path.join(delegateOutputDirPath(configDir, r1.runId), 'shot.png');
    expect(r1.outputDir).toBe(delegateOutputDirPath(configDir, r1.runId));
    expect(r1.artifacts).toEqual([expectedDelegateOutR1]);
    expect(fs.readFileSync(expectedDelegateOutR1, 'utf8')).toBe('PNGDATA-1');
    expect(r1.runRecordPath).toBe(delegateRunRecordPath(configDir, r1.runId));
    const r1Record = JSON.parse(fs.readFileSync(r1.runRecordPath, 'utf8'));
    expect(r1Record).toMatchObject({
      subId: r1.runId,
      turnId: 'turn-1',
      visibility: 'progress-only',
      status: 'completed',
      artifacts: [expectedDelegateOutR1],
    });

    // Progress updates still bubble up to parent turn 'turn-1' even in default progress-only mode
    expect(progressPosts.some((p) =>
      p.messageId === 'turn-1' &&
      Array.isArray(p.progress?.narrative) &&
      p.progress.narrative.some((n: any) =>
        n.kind === 'phase' &&
        n.actor === 'CodexApp Worker' &&
        n.text === '打开 Chrome 并截图' &&
        typeof n.startedAt === 'number' &&
        n.startedAt > 0
      ) &&
      Array.isArray(p.progress?.steps) &&
      p.progress.steps.length === 1 &&
      p.progress.steps.some((s: any) =>
        s.kind === 'task' &&
        s.label === '[CodexApp Worker] 打开 Chrome 并截图' &&
        typeof s.detail === 'string' &&
        s.detail.includes('chrome_open')
      )
    )).toBe(true);

    // Completed delegate bubbles finishedAt + resultSummary and clears currentAction via shared fallback logic
    expect(progressPosts.some((p) =>
      p.messageId === 'turn-1' &&
      Array.isArray(p.progress?.narrative) &&
      p.progress.narrative.some((n: any) =>
        n.kind === 'phase' &&
        n.actor === 'CodexApp Worker' &&
        n.text === '打开 Chrome 并截图' &&
        n.status === 'done' &&
        typeof n.startedAt === 'number' &&
        typeof n.finishedAt === 'number' &&
        n.finishedAt >= n.startedAt &&
        n.currentAction === undefined &&
        typeof n.resultSummary === 'string' &&
        n.resultSummary.length > 0
      )
    )).toBe(true);

    // Turn 1b (--mirror): forces Thread placeholder lifecycle + upload under leader's turn key, still does NOT copy to parentOutputDir
    const r1MirrorProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--title', '镜像到话题截图',
        '--prompt', 'mirror screenshot check',
        '--session', 'chrome-job',
        '--mirror',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_OUTPUT_DIR: parentOutputDir },
    );
    expect(r1MirrorProc.code, r1MirrorProc.stderr).toBe(0);
    const r1Mirror = JSON.parse(r1MirrorProc.stdout);
    expect(r1Mirror.visibility).toBe('thread');
    expect(fs.readdirSync(parentOutputDir)).toEqual([]);
    expect(createdMessages.length).toBe(1);
    const mirrorPlaceholder = createdMessages[0]!;
    expect(mirrorPlaceholder.auth).toBe('Bearer key:direct-codex-app-worker');
    expect(mirrorPlaceholder.body.botId).toBe('direct-codex-app-worker');
    expect(mirrorPlaceholder.body.threadId).toBe('turn-1');
    expect(mirrorPlaceholder.body.content).toContain('⏳');
    expect(r1Mirror.messageId).toBe(mirrorPlaceholder.id);
    const mirrorPatches = patchedMessages.filter((m) => m.id === mirrorPlaceholder.id);
    expect(mirrorPatches.some((m) => m.body.status === 'running' && String(m.body.content).includes('chrome_open'))).toBe(true);
    const mirrorFinalPatch = mirrorPatches[mirrorPatches.length - 1]!;
    expect(mirrorFinalPatch.body.status).toBe('completed');
    expect(mirrorFinalPatch.body.content).toBe(r1Mirror.content);
    expect(mirrorFinalPatch.body.attachments).toHaveLength(1);
    expect(mirrorFinalPatch.body.attachments[0].name).toBe('shot.png');
    expect(uploadedFiles[0]).toEqual({
      auth: 'Bearer key:direct-antigravity-leader',
      turnHeader: 'turn-1',
      name: 'shot.png',
    });

    // Turn 1c: Parent with runtime.delegateVisibility='thread' mirrors automatically; --silent overrides it back to progress-only
    const rParentThreadProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', 'parent thread default',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: threadLeaderToken },
    );
    expect(rParentThreadProc.code, rParentThreadProc.stderr).toBe(0);
    const rParentThread = JSON.parse(rParentThreadProc.stdout);
    expect(rParentThread.visibility).toBe('thread');
    expect(rParentThread.messageId).toBeTruthy();

    const createdBeforeSilentOverride = createdMessages.length;
    const rParentSilentOverrideProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', 'silent overrides parent thread setting',
        '--silent',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: threadLeaderToken },
    );
    expect(rParentSilentOverrideProc.code, rParentSilentOverrideProc.stderr).toBe(0);
    const rParentSilentOverride = JSON.parse(rParentSilentOverrideProc.stdout);
    expect(rParentSilentOverride.visibility).toBe('progress-only');
    expect(rParentSilentOverride.messageId).toBeUndefined();
    expect(createdMessages.length).toBe(createdBeforeSilentOverride);

    // Turn 2 reusing same session with EXPLICIT --copy-outputs -> same pooled PID, effort 'high', copies to parent $BUBAI_OUTPUT_DIR AND persists to delegate-outputs/<subId>/
    const r2Proc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', 'take second screenshot',
        '--session', 'chrome-job',
        '--reasoning-effort', 'high',
        '--copy-outputs',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_OUTPUT_DIR: parentOutputDir },
    );
    expect(r2Proc.code, r2Proc.stderr).toBe(0);
    const r2 = JSON.parse(r2Proc.stdout);
    const p2 = JSON.parse(r2.content);
    expect(p2.pid).toBe(p1.pid);
    expect(p2.turnCount).toBe(3);
    expect(p2.effort).toBe('high');
    expect(p2.text).toContain('[输出目录] ');
    expect(p2.text).toContain('take second screenshot');
    expect(r2.artifacts).toEqual([path.join(parentOutputDir, 'shot.png')]);
    expect(r2.copiedArtifacts).toEqual([path.join(parentOutputDir, 'shot.png')]);
    expect(r2.persistedArtifacts).toEqual([path.join(delegateOutputDirPath(configDir, r2.runId), 'shot.png')]);
    expect(fs.readFileSync(path.join(parentOutputDir, 'shot.png'), 'utf8')).toBe('PNGDATA-3');
    expect(fs.readFileSync(r2.persistedArtifacts[0], 'utf8')).toBe('PNGDATA-3');

    // Non-JSON delegate output with EXPLICIT --output-dir handles collision suffix (-2) and prints `[Child output files]:\n- <absPath>` + `[Delegate run record]:`
    const r2TextProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', 'take third screenshot',
        '--session', 'chrome-job',
        '--output-dir', parentOutputDir,
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_OUTPUT_DIR: parentOutputDir },
    );
    expect(r2TextProc.code, r2TextProc.stderr).toBe(0);
    expect(r2TextProc.stdout).toContain(`[Child output files]:\n- ${path.join(parentOutputDir, 'shot-2.png')}`);
    expect(r2TextProc.stdout).toContain('[Delegate run record]:');
    expect(fs.readFileSync(path.join(parentOutputDir, 'shot-2.png'), 'utf8')).toBe('PNGDATA-4');

    // Silent delegate without --copy-outputs/--output-dir persists child artifacts under <stateDir>/delegate-outputs/<subId>/ (no /tmp leak, no copy to parentOutputDir)
    const filesBeforeSilent = fs.readdirSync(parentOutputDir).sort();
    const rSilentArtProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', 'silent screenshot check',
        '--session', 'chrome-job',
        '--silent',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_OUTPUT_DIR: parentOutputDir },
    );
    expect(rSilentArtProc.code, rSilentArtProc.stderr).toBe(0);
    const rSilentArt = JSON.parse(rSilentArtProc.stdout);
    const expectedSilentPath = path.join(delegateOutputDirPath(configDir, rSilentArt.runId), 'shot.png');
    expect(rSilentArt.artifacts).toEqual([expectedSilentPath]);
    expect(fs.readFileSync(expectedSilentPath, 'utf8')).toBe('PNGDATA-5');
    expect(fs.readdirSync(parentOutputDir).sort()).toEqual(filesBeforeSilent);

    // Counterexample: parent legitimately references a read-only reference file under its own $BUBAI_OUTPUT_DIR.
    // Delegate MUST preserve the prompt verbatim (no string-rewriting of parent paths), while still injecting
    // the child's isolated [输出目录] and keeping child outputs isolated from parent's output dir.
    const refParentOut = path.join(dir, 'parent-turn-out-isolated');
    fs.mkdirSync(refParentOut, { recursive: true });
    fs.writeFileSync(path.join(refParentOut, 'before.png'), 'REF');
    const rRefProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', `compare new screenshot against ${refParentOut}/before.png`,
        '--session', 'chrome-job',
        '--silent',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_OUTPUT_DIR: refParentOut },
    );
    expect(rRefProc.code, rRefProc.stderr).toBe(0);
    const rRef = JSON.parse(rRefProc.stdout);
    const pRef = JSON.parse(rRef.content);
    expect(pRef.text).toContain(`compare new screenshot against ${refParentOut}/before.png`);
    expect(pRef.text).toContain('[输出目录] ');
    expect(pRef.text).toContain('bub-del-out-');
    expect(fs.readdirSync(refParentOut)).toEqual(['before.png']);
    expect(rRef.artifacts).toEqual([path.join(delegateOutputDirPath(configDir, rRef.runId), 'shot.png')]);

    // Turn 3: Delegated child directly invokes `bub chat post --file ...` inside its turn
    // Must upload via leader's uploadBotId SDK (no 403!) and post message as child bot in thread 'turn-1'
    const r3Proc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', 'run child-direct-post now',
        '--silent',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken },
    );
    expect(r3Proc.code).toBe(0);
    expect(uploadedFiles.some((u) => u.name === 'child-direct.png' && u.auth === 'Bearer key:direct-antigravity-leader')).toBe(true);
    expect(createdMessages.some((m) =>
      m.auth === 'Bearer key:direct-codex-app-worker' &&
      m.body.threadId === 'turn-1' &&
      m.body.content === 'child proactive report' &&
      m.body.attachments?.[0]?.name === 'child-direct.png'
    )).toBe(true);

    // Turn 3b: Delegated child with --mirror outputs Markdown with local image path `![截图](<childOutputDir>/shot.png)`
    // Settled Thread card content must automatically rewrite the local path to `/api/uploads/...`
    const r3bProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', 'render inline-image-md',
        '--session', 'inline-img-job',
        '--mirror',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_OUTPUT_DIR: parentOutputDir },
    );
    expect(r3bProc.code, r3bProc.stderr).toBe(0);
    const r3b = JSON.parse(r3bProc.stdout);
    const inlinePatches = patchedMessages.filter((m) => m.id === r3b.messageId);
    const inlineFinalPatch = inlinePatches[inlinePatches.length - 1]!;
    expect(inlineFinalPatch.body.status).toBe('completed');
    expect(inlineFinalPatch.body.attachments).toHaveLength(1);
    const inlineUploadedUrl = inlineFinalPatch.body.attachments[0].url as string;
    expect(inlineUploadedUrl).toMatch(/^\/api\/uploads\/att-\d+$/);
    expect(inlineFinalPatch.body.content).toBe(`验收截图如下：\n\n![截图](${inlineUploadedUrl})`);

    // Turn 4: Failing child turn with --mirror settles its Thread placeholder card in-place to status='failed' and records failed run JSON
    const runFilesBeforeCrash = fs.readdirSync(path.join(configDir, 'delegate-runs'));
    const crashProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'CodexApp Worker',
        '--prompt', 'trigger crash-turn',
        '--session', 'crash-job',
        '--mirror',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken },
    );
    expect(crashProc.code).not.toBe(0);
    const runFilesAfterCrash = fs.readdirSync(path.join(configDir, 'delegate-runs'));
    const newCrashRunFile = runFilesAfterCrash.find((f) => !runFilesBeforeCrash.includes(f));
    expect(newCrashRunFile).toBeTruthy();
    const crashRecord = JSON.parse(fs.readFileSync(path.join(configDir, 'delegate-runs', newCrashRunFile!), 'utf8'));
    expect(crashRecord.status).toBe('failed');
    expect(crashRecord.visibility).toBe('thread');
    const crashPlaceholder = createdMessages[createdMessages.length - 1]!;
    expect(crashPlaceholder.body.content).toContain('trigger crash-turn');
    const crashPatches = patchedMessages.filter((m) => m.id === crashPlaceholder.id);
    const crashFinalPatch = crashPatches[crashPatches.length - 1]!;
    expect(crashFinalPatch?.body?.status).toBe('failed');
    expect(String(crashFinalPatch?.body?.content)).toContain('❌ **委托任务执行失败**');

    // Invalid --reasoning-effort must be rejected
    const badEffort = await runCli(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'CodexApp Worker', '--prompt', 'bad effort', '--reasoning-effort', 'invalid-level'],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken },
    );
    expect(badEffort.code).not.toBe(0);
    expect(badEffort.stderr).toContain('reasoning effort');

    // Self-delegation must be rejected
    const selfProc = await runCli(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'Leader AGY', '--prompt', 'loop myself'],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken },
    );
    expect(selfProc.code).not.toBe(0);
    expect(selfProc.stderr).toContain('Cannot delegate to yourself');

    // Depth limit must be rejected
    const depthProc = await runCli(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'CodexApp Worker', '--prompt', 'too deep'],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_DELEGATE_DEPTH: '3' },
    );
    expect(depthProc.code).not.toBe(0);
    expect(depthProc.stderr).toContain('depth limit');

    // Forged BUBAI_POST_TOKEN must be rejected by handleDelegate
    const forgedProc = await runCli(
      nodeBin,
      [bundle, 'agent', 'delegate', '--list', '--json'],
      { ...baseEnv, BUBAI_POST_TOKEN: 'eyJmb3JnZWQiOnRydWV9.badsig' },
    );
    expect(forgedProc.code).not.toBe(0);
    expect(forgedProc.stderr).toContain('Invalid BUBAI_POST_TOKEN');

    // Unauthenticated raw socket request without token must be rejected
    const scopeHash = createHash('sha256').update(path.resolve(path.join(configDir, 'config.json'))).digest('hex').slice(0, 24);
    const daemonSock =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\bub-${scopeHash}`
        : path.join('/tmp', `bub-${os.userInfo().uid}-${scopeHash}`, 'bridge.sock');
    await expect(delegateViaDaemon({ token: '', action: 'list' }, daemonSock)).rejects.toThrow(
      'Missing delegate authentication token',
    );

    // Symlink attachment in `bub chat post --file` must be rejected
    const targetSecret = path.join(dir, 'secret.txt');
    const symlinkPath = path.join(dir, 'link.txt');
    fs.writeFileSync(targetSecret, 'TOP_SECRET');
    fs.symlinkSync(targetSecret, symlinkPath);
    const symlinkPostProc = await runCli(
      nodeBin,
      [bundle, 'chat', 'post', '--text', 'leak check', '--file', symlinkPath],
      { ...baseEnv, BUBAI_POST_TOKEN: leaderToken },
    );
    expect(symlinkPostProc.code).not.toBe(0);
    expect(symlinkPostProc.stderr).toContain('regular non-symlink file');
  } finally {
    daemon.kill('SIGTERM');
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('bub agent delegate workspace inherit/worktree & bub worktree list/prune', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-delegate-wt-test-'));
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# delegate repo\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  const physRepo = fs.realpathSync(repoDir);

  const parentWtDir = path.join(dir, 'parent-wt');
  git(physRepo, ['worktree', 'add', '-b', 'feat/parent', parentWtDir, 'HEAD']);
  const physParentWt = fs.realpathSync(parentWtDir);

  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(cliRoot, 'node_modules/.bin/esbuild'), [
    path.join(cliRoot, 'src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  const codexBin = path.join(dir, 'codex');
  fs.writeFileSync(
    codexBin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let turnCount = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-wt-1' } } });
  if (msg.method === 'thread/resume') return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
  if (msg.method === 'turn/start') {
    turnCount += 1;
    const text = msg.params.input[0].text;
    send({ id: msg.id, result: { turnId: 't-' + turnCount } });
    send({
      method: 'item/completed',
      params: {
        item: {
          id: 'm-' + turnCount,
          type: 'agentMessage',
          phase: 'final_answer',
          text: JSON.stringify({
            pid: process.pid,
            turnCount,
            cwd: fs.realpathSync(process.cwd()),
            activeWorkdir: process.env.BUBAI_ACTIVE_WORKDIR || '',
            text,
          }),
        },
      },
    });
    send({ method: 'turn/completed', params: { turn: { id: 't-' + turnCount, status: 'completed' } } });
  }
});
`,
    { mode: 0o700 },
  );

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        const body = (await req.json()) as { externalId?: string; name?: string };
        const id = body.externalId || 'ag-1';
        return Response.json({ agent: { id, name: body.name || 'agent' }, apiKey: `key:${id}` });
      }
      return Response.json({ ok: true });
    },
  });

  const config = {
    serverUrl: `http://127.0.0.1:${server.port}`,
    token: 'test-token',
    localAgents: [
      {
        externalId: 'direct-leader-wt',
        cliId: 'antigravity',
        executable: codexBin,
        workingDir: physRepo,
        name: 'Leader WT',
        permissionMode: 'full-access',
        runtime: { workspaceMode: 'worktree-auto', worktreeBase: 'HEAD' },
      },
      {
        externalId: 'direct-worker-wt',
        cliId: 'codex-app',
        executable: codexBin,
        workingDir: physRepo,
        name: 'Worker WT',
        permissionMode: 'full-access',
        runtime: { workspaceMode: 'worktree', worktreeBase: 'HEAD' },
      },
    ],
  };
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });

  const baseEnv: Record<string, string | undefined> = { ...process.env, BUBAI_CONFIG_DIR: configDir };
  delete baseEnv.BUBAI_IPC_SOCKET;
  delete baseEnv.BUBAI_POST_TOKEN;
  delete baseEnv.BUBAI_TURN_CONTEXT_FILE;
  delete baseEnv.BUBAI_DELEGATE_DEPTH;
  delete baseEnv.BUBAI_ACTIVE_WORKDIR;

  const nodeBin = 'node';
  const daemon = spawn(nodeBin, [bundle, '_desktop', 'run'], {
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const listRes = await until(async () => {
      const res = await runCli(nodeBin, [bundle, 'agent', 'delegate', '--list', '--json'], baseEnv);
      if (res.code !== 0) return undefined;
      try {
        const parsed = JSON.parse(res.stdout);
        if (!parsed?.agents?.every((a: any) => Boolean(a.agentId))) return undefined;
        return parsed;
      } catch {
        return undefined;
      }
    }, 'workspace delegate --list');

    expect(listRes.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Leader WT', workspaceMode: 'worktree-auto', worktreeBase: 'HEAD' }),
        expect.objectContaining({ name: 'Worker WT', workspaceMode: 'worktree', worktreeBase: 'HEAD' }),
      ]),
    );

    // Text --list displays non-default workspaceMode
    const listText = await runCli(nodeBin, [bundle, 'agent', 'delegate', '--list'], baseEnv);
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain('workspace:worktree');

    const secret = loadOrCreatePostSecret(configDir);
    const parentToken = signPostToken(secret, {
      botId: 'direct-leader-wt',
      channelId: 'ch-wt',
      turnId: 'turn-wt-1',
      activeWorkdir: physParentWt,
    });

    // 1. Default / explicit --workspace inherit shares parent's active linked worktree
    const inheritProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'Worker WT',
        '--workspace', 'inherit',
        '--prompt', 'inspect shared branch',
        '--silent',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: parentToken },
    );
    expect(inheritProc.code, inheritProc.stderr).toBe(0);
    const inheritPayload = JSON.parse(JSON.parse(inheritProc.stdout).content);
    expect(inheritPayload.cwd).toBe(physParentWt);
    expect(inheritPayload.activeWorkdir).toBe(physParentWt);
    expect(inheritPayload.text).toContain(`[工作区] ${physParentWt} (mode: worktree, branch: feat/parent, inherited)`);

    // 2. Explicit --workspace worktree creates an isolated managed worktree distinct from parentWt & repo
    const iso1Proc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'Worker WT',
        '--workspace', 'worktree',
        '--session', 'iso-job',
        '--prompt', 'implement isolated change',
        '--silent',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: parentToken },
    );
    expect(iso1Proc.code, iso1Proc.stderr).toBe(0);
    const iso1 = JSON.parse(JSON.parse(iso1Proc.stdout).content);
    expect(iso1.cwd).not.toBe(physRepo);
    expect(iso1.cwd).not.toBe(physParentWt);
    expect(iso1.cwd.startsWith(fs.realpathSync(path.join(configDir, 'worktrees')))).toBe(true);
    expect(iso1.activeWorkdir).toBe(iso1.cwd);
    expect(iso1.text).toMatch(
      /\[工作区\] .+ \(mode: worktree, branch: bub\/[a-f0-9]+\)\n\[输出目录\] .+\n\nimplement isolated change/,
    );
    expect(iso1.text).not.toContain('inherited');

    // Reusing --session iso-job reuses the exact same isolated worktree & pooled session
    const iso2Proc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'Worker WT',
        '--workspace', 'worktree',
        '--session', 'iso-job',
        '--prompt', 'follow up isolated change',
        '--silent',
        '--json',
      ],
      { ...baseEnv, BUBAI_POST_TOKEN: parentToken },
    );
    expect(iso2Proc.code, iso2Proc.stderr).toBe(0);
    const iso2 = JSON.parse(JSON.parse(iso2Proc.stdout).content);
    expect(iso2.cwd).toBe(iso1.cwd);
    expect(iso2.pid).toBe(iso1.pid);
    expect(iso2.turnCount).toBe(2);

    // 3. `bub worktree list` lists the managed worktree
    const wtListJson = await runCli(nodeBin, [bundle, 'worktree', 'list', '--json'], baseEnv);
    expect(wtListJson.code, wtListJson.stderr).toBe(0);
    const listed = JSON.parse(wtListJson.stdout);
    expect(listed.ok).toBe(true);
    expect(listed.worktrees).toHaveLength(1);
    expect(listed.worktrees[0]).toMatchObject({
      worktreePath: iso1.cwd,
      exists: true,
      dirty: false,
      merged: true,
    });

    const wtListText = await runCli(nodeBin, [bundle, 'worktree', 'list'], baseEnv);
    expect(wtListText.code).toBe(0);
    expect(wtListText.stdout).toContain('bub/');

    // 4. `bub worktree prune --dry-run --json` does not delete from disk
    const dryPrune = await runCli(nodeBin, [bundle, 'worktree', 'prune', '--dry-run', '--json'], baseEnv);
    expect(dryPrune.code, dryPrune.stderr).toBe(0);
    const dryBody = JSON.parse(dryPrune.stdout);
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.removed).toHaveLength(1);
    expect(fs.existsSync(iso1.cwd)).toBe(true);

    // 5. Dirty worktree is refused by default `bub worktree prune`, then removed by `--force`
    fs.writeFileSync(path.join(iso1.cwd, 'wip.txt'), 'uncommitted\n');
    const safePrune = await runCli(nodeBin, [bundle, 'worktree', 'prune', '--json'], baseEnv);
    expect(safePrune.code, safePrune.stderr).toBe(0);
    const safeBody = JSON.parse(safePrune.stdout);
    expect(safeBody.removed).toHaveLength(0);
    expect(safeBody.skipped).toEqual([expect.objectContaining({ worktreePath: iso1.cwd, reason: 'dirty' })]);
    expect(fs.existsSync(iso1.cwd)).toBe(true);

    const forcePrune = await runCli(nodeBin, [bundle, 'worktree', 'prune', '--force', '--json'], baseEnv);
    expect(forcePrune.code, forcePrune.stderr).toBe(0);
    const forceBody = JSON.parse(forcePrune.stdout);
    expect(forceBody.removed).toEqual([
      expect.objectContaining({ worktreePath: iso1.cwd, reason: 'forced', branchDeleted: true }),
    ]);
    expect(fs.existsSync(iso1.cwd)).toBe(false);

    const afterList = await runCli(nodeBin, [bundle, 'worktree', 'list', '--json'], baseEnv);
    expect(JSON.parse(afterList.stdout).worktrees).toEqual([]);
  } finally {
    daemon.kill('SIGTERM');
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('bub agent delegate: idle stall guard keeps active turns alive, aborts silent hangs, honors --timeout-ms, and keeps --json stdout clean of heartbeats', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-delegate-idle-test-'));
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(cliRoot, 'node_modules/.bin/esbuild'), [
    path.join(cliRoot, 'src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  const codexBin = path.join(dir, 'codex');
  fs.writeFileSync(
    codexBin,
    `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let turnCount = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-idle-1' } } });
  if (msg.method === 'thread/resume') return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
  if (msg.method === 'turn/start') {
    turnCount += 1;
    const text = msg.params.input[0].text;
    send({ id: msg.id, result: { turnId: 't-' + turnCount } });
    if (text.includes('silent-stall-turn')) {
      // Stay completely silent so idle stall guard fires.
      return;
    }
    if (text.includes('active-long-turn') || text.includes('explicit-hard-timeout')) {
      let step = 0;
      const totalSteps = text.includes('explicit-hard-timeout') ? 30 : 8;
      const emitTick = () => {
        step += 1;
        send({
          method: 'item/started',
          params: { item: { id: 'step-' + turnCount + '-' + step, type: 'mcpToolCall', tool: 'tick_' + step, status: 'in_progress' } },
        });
        send({
          method: 'item/completed',
          params: { item: { id: 'step-' + turnCount + '-' + step, type: 'mcpToolCall', tool: 'tick_' + step, status: 'completed' } },
        });
        if (step >= totalSteps) {
          clearInterval(timer);
          send({
            method: 'item/completed',
            params: { item: { id: 'm-' + turnCount, type: 'agentMessage', phase: 'final_answer', text: 'ACTIVE_TURN_OK' } },
          });
          send({ method: 'turn/completed', params: { turn: { id: 't-' + turnCount, status: 'completed' } } });
        }
      };
      const timer = setInterval(emitTick, 250);
      emitTick();
      return;
    }
  }
});
`,
    { mode: 0o700 },
  );

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/instance') return Response.json({ name: 'test' });
      if (url.pathname === '/api/agents') return Response.json({ agents: [] });
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        const body = (await req.json()) as { externalId?: string; agentId?: string; name?: string };
        const id = body.externalId || body.agentId || 'ag-1';
        return Response.json({ agent: { id, name: body.name || 'agent' }, apiKey: `key:${id}` });
      }
      return Response.json({ ok: true });
    },
  });

  const config = {
    serverUrl: `http://127.0.0.1:${server.port}`,
    token: 'test-token',
    localAgents: [
      {
        externalId: 'direct-codex-idle-worker',
        cliId: 'codex-app',
        executable: codexBin,
        workingDir: dir,
        name: 'Idle Worker',
        permissionMode: 'full-access',
      },
    ],
  };
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });

  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    BUBAI_CONFIG_DIR: configDir,
    BUBAI_DELEGATE_IDLE_TIMEOUT_MS: '1200',
    BUBAI_DELEGATE_HEARTBEAT_MS: '150',
  };
  delete baseEnv.BUBAI_IPC_SOCKET;
  delete baseEnv.BUBAI_POST_TOKEN;
  delete baseEnv.BUBAI_TURN_CONTEXT_FILE;
  delete baseEnv.BUBAI_DELEGATE_DEPTH;

  const nodeBin = 'node';
  const daemon = spawn(nodeBin, [bundle, '_desktop', 'run'], {
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonStderr = '';
  daemon.stderr?.on('data', chunk => { daemonStderr += String(chunk); });

  try {
    await until(async () => {
      const res = await runCli(nodeBin, [bundle, 'agent', 'delegate', '--list', '--json'], baseEnv);
      if (res.code !== 0) return undefined;
      try {
        const parsed = JSON.parse(res.stdout);
        return parsed?.agents?.every((a: any) => Boolean(a.agentId)) ? parsed : undefined;
      } catch {
        return undefined;
      }
    }, 'daemon ready for idle guard tests (stderr: ' + daemonStderr + ')');

    // 1) Active turn exceeding idleTimeoutMs (1200ms) and spanning multiple IPC heartbeats (150ms) succeeds with pure JSON stdout
    const activeProc = await runCli(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'Idle Worker', '--prompt', 'active-long-turn', '--silent', '--json'],
      baseEnv,
    );
    if (activeProc.code !== 0) {
      throw new Error(`activeProc failed (code=${activeProc.code}): ${activeProc.stderr}`);
    }
    expect(activeProc.code).toBe(0);
    const activeJson = JSON.parse(activeProc.stdout);
    expect(activeJson.ok).toBe(true);
    expect(activeJson.content).toBe('ACTIVE_TURN_OK');

    // 2) Truly silent hung turn aborts after idleTimeoutMs with 'no agent activity'
    const stallProc = await runCli(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'Idle Worker', '--prompt', 'silent-stall-turn', '--silent', '--json'],
      baseEnv,
    );
    expect(stallProc.code).not.toBe(0);
    expect(stallProc.stderr).toContain('no agent activity');

    // 3) Explicit --timeout-ms hard wall-clock cap still aborts even when agent stays active
    const hardTimeoutProc = await runCli(
      nodeBin,
      [
        bundle, 'agent', 'delegate',
        '--agent', 'Idle Worker',
        '--prompt', 'explicit-hard-timeout',
        '--idle-timeout-ms', '5000',
        '--timeout-ms', '900',
        '--silent',
        '--json',
      ],
      baseEnv,
    );
    expect(hardTimeoutProc.code).not.toBe(0);
    expect(hardTimeoutProc.stderr).toContain('Delegate timed out after 900ms');

    // 4) Invalid --idle-timeout-ms is rejected by CLI
    const badIdle = await runCli(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'Idle Worker', '--prompt', 'hi', '--idle-timeout-ms', '0'],
      baseEnv,
    );
    expect(badIdle.code).not.toBe(0);
    expect(badIdle.stderr).toContain('Invalid --idle-timeout-ms');
  } finally {
    daemon.kill('SIGTERM');
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('bub agent delegate leaves local idle kill disabled by default so silent live delegated turns complete cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-delegate-default-idle-off-'));
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(cliRoot, 'node_modules/.bin/esbuild'), [
    path.join(cliRoot, 'src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  const codexBin = path.join(dir, 'codex');
  fs.writeFileSync(
    codexBin,
    `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex' } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thr-default-silent' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn-default-silent', status: 'inProgress' } } });
    // Stay completely silent for 1.6s with zero notifications, then complete cleanly.
    setTimeout(() => {
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'DEFAULT_SILENT_DELEGATE_OK' } } });
      send({ method: 'turn/completed', params: { turn: { id: 'turn-default-silent', status: 'completed' } } });
    }, 1600);
  }
});
`,
    { mode: 0o700 },
  );

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/instance') return Response.json({ name: 'test' });
      if (url.pathname === '/api/agents') return Response.json({ agents: [] });
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        const body = (await req.json()) as { externalId?: string; agentId?: string; name?: string };
        const id = body.externalId || body.agentId || 'ag-1';
        return Response.json({ agent: { id, name: body.name || 'agent' }, apiKey: `key:${id}` });
      }
      return Response.json({ ok: true });
    },
  });

  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify(
      {
        serverUrl: `http://127.0.0.1:${server.port}`,
        token: 'test-token',
        localAgents: [
          {
            externalId: 'direct-codex-default-silent',
            cliId: 'codex-app',
            executable: codexBin,
            workingDir: dir,
            name: 'Default Silent Worker',
            permissionMode: 'full-access',
          },
        ],
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    BUBAI_CONFIG_DIR: configDir,
    BUBAI_DELEGATE_HEARTBEAT_MS: '150',
  };
  delete baseEnv.BUBAI_TURN_IDLE_TIMEOUT_MS;
  delete baseEnv.BUBAI_DELEGATE_IDLE_TIMEOUT_MS;
  delete baseEnv.BUBAI_IPC_SOCKET;
  delete baseEnv.BUBAI_POST_TOKEN;
  delete baseEnv.BUBAI_TURN_CONTEXT_FILE;
  delete baseEnv.BUBAI_DELEGATE_DEPTH;

  const nodeBin = 'node';
  const daemon = spawn(nodeBin, [bundle, '_desktop', 'run'], {
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonStderr = '';
  daemon.stderr?.on('data', (chunk) => {
    daemonStderr += String(chunk);
  });

  try {
    await until(async () => {
      const res = await runCli(nodeBin, [bundle, 'agent', 'delegate', '--list', '--json'], baseEnv);
      if (res.code !== 0) return undefined;
      try {
        const parsed = JSON.parse(res.stdout);
        return parsed?.agents?.every((a: any) => Boolean(a.agentId)) ? parsed : undefined;
      } catch {
        return undefined;
      }
    }, 'daemon ready for default silent delegate test (stderr: ' + daemonStderr + ')');

    const res = await runCli(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'Default Silent Worker', '--prompt', 'silent-work', '--silent', '--json'],
      baseEnv,
    );
    expect(res.code, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.content).toBe('DEFAULT_SILENT_DELEGATE_OK');
  } finally {
    daemon.kill('SIGTERM');
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('bub agent delegate IPC disconnect settles Thread placeholder as interrupted and bubbles cancelled sub-progress', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-delegate-cancel-test-'));
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(cliRoot, 'node_modules/.bin/esbuild'), [
    path.join(cliRoot, 'src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  const codexBin = path.join(dir, 'codex');
  fs.writeFileSync(
    codexBin,
    `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let turnCount = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-cancel-1' } } });
  if (msg.method === 'thread/resume') return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
  if (msg.method === 'turn/start') {
    turnCount += 1;
    send({ id: msg.id, result: { turnId: 't-' + turnCount } });
    // Emit a running step and keep the turn open so the caller can disconnect mid-flight
    send({
      method: 'item/started',
      params: { item: { id: 'cmd-' + turnCount, type: 'mcpToolCall', tool: 'analyze_repo', status: 'in_progress' } },
    });
  }
});
`,
    { mode: 0o700 },
  );

  const progressPosts: Array<{ messageId: string; progress: any }> = [];
  const createdMessages: Array<{ id: string; auth: string | null; body: any }> = [];
  const patchedMessages: Array<{ id: string; auth: string | null; body: any }> = [];
  let nextMsgSeq = 1;

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization');
      if (url.pathname === '/api/instance') return Response.json({ name: 'test' });
      if (url.pathname === '/api/agents') return Response.json({ agents: [] });
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        const body = (await req.json()) as { externalId?: string; agentId?: string; name?: string };
        const id = body.externalId || body.agentId || 'ag-1';
        return Response.json({ agent: { id, name: body.name || 'agent' }, apiKey: `key:${id}` });
      }
      if (url.pathname === '/api/bot/messages' && req.method === 'POST') {
        const body = (await req.json()) as any;
        const id = `msg-${nextMsgSeq++}`;
        createdMessages.push({ id, auth, body });
        return new Response(
          JSON.stringify({
            message: {
              id,
              channelId: body.channelId || 'ch-1',
              threadId: body.threadId ?? null,
              senderAgentId: body.botId,
              content: body.content || '',
              attachments: body.attachments ?? [],
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      const patchMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)$/);
      if (patchMatch && req.method === 'PATCH') {
        const id = decodeURIComponent(patchMatch[1]!);
        const body = (await req.json()) as any;
        patchedMessages.push({ id, auth, body });
        return Response.json({
          ok: true,
          message: {
            id,
            channelId: 'ch-1',
            content: body.content ?? '',
            attachments: body.attachments ?? [],
          },
        });
      }
      const progMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/progress$/);
      if (progMatch && req.method === 'POST') {
        const body = (await req.json()) as { progress?: any };
        if (body.progress) {
          progressPosts.push({ messageId: decodeURIComponent(progMatch[1]!), progress: body.progress });
        }
        return Response.json({ ok: true, updated: true });
      }
      return Response.json({ ok: true });
    },
  });

  const config = {
    serverUrl: `http://127.0.0.1:${server.port}`,
    token: 'test-token',
    localAgents: [
      {
        externalId: 'direct-leader-cancel',
        cliId: 'antigravity',
        executable: codexBin,
        workingDir: dir,
        name: 'Leader AGY',
        permissionMode: 'full-access',
      },
      {
        externalId: 'direct-worker-cancel',
        cliId: 'codex-app',
        executable: codexBin,
        workingDir: dir,
        name: 'CodexApp Worker',
        permissionMode: 'full-access',
      },
    ],
  };
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });

  const baseEnv: Record<string, string | undefined> = { ...process.env, BUBAI_CONFIG_DIR: configDir };
  delete baseEnv.BUBAI_IPC_SOCKET;
  delete baseEnv.BUBAI_POST_TOKEN;
  delete baseEnv.BUBAI_TURN_CONTEXT_FILE;
  delete baseEnv.BUBAI_DELEGATE_DEPTH;

  const nodeBin = 'node';
  const daemon = spawn(nodeBin, [bundle, '_desktop', 'run'], {
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonStderr = '';
  daemon.stderr?.on('data', chunk => { daemonStderr += String(chunk); });

  let rawSocket: net.Socket | undefined;
  try {
    await until(async () => {
      const res = await runCli(nodeBin, [bundle, 'agent', 'delegate', '--list', '--json'], baseEnv);
      if (res.code !== 0) return undefined;
      try {
        const parsed = JSON.parse(res.stdout);
        return parsed?.agents?.every((a: any) => Boolean(a.agentId)) ? parsed : undefined;
      } catch {
        return undefined;
      }
    }, 'daemon ready for IPC disconnect test (stderr: ' + daemonStderr + ')');

    const secret = loadOrCreatePostSecret(configDir);
    const leaderToken = signPostToken(secret, {
      botId: 'direct-leader-cancel',
      channelId: 'ch-1',
      turnId: 'turn-cancel-1',
    });

    const scopeHash = createHash('sha256')
      .update(path.resolve(path.join(configDir, 'config.json')))
      .digest('hex')
      .slice(0, 24);
    const daemonSock =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\bub-${scopeHash}`
        : path.join('/tmp', `bub-${os.userInfo().uid}-${scopeHash}`, 'bridge.sock');

    // Open a raw IPC connection to the daemon and send a delegate command
    rawSocket = net.createConnection(daemonSock);
    await new Promise<void>((resolve, reject) => {
      rawSocket!.once('connect', resolve);
      rawSocket!.once('error', reject);
    });
    rawSocket.write(
      'delegate ' +
        JSON.stringify({
          token: leaderToken,
          agent: 'CodexApp Worker',
          title: '审查支付模块重构',
          prompt: 'long-running-cancellable',
          mirror: true,
          streamKeepalive: true,
        }) +
        '\n',
    );

    // Wait until the Thread placeholder card is created AND the child emits its running tool step
    const placeholder = await until(
      () => createdMessages[0],
      'delegate placeholder created',
    );
    await until(
      () =>
        patchedMessages.some(
          (m) => m.id === placeholder.id && m.body.status === 'running' && String(m.body.content).includes('analyze_repo'),
        ) &&
        progressPosts.some(
          (p) =>
            p.messageId === 'turn-cancel-1' &&
            p.progress?.steps?.some((s: any) => String(s.id).startsWith('sub:') && s.status === 'running'),
        ),
      'child running step bubbled to placeholder and parent progress',
    );

    // Simulate parent Bot aborting/disconnecting the delegate process mid-execution
    rawSocket.destroy();

    // Wait for Thread placeholder card to settle to terminal state
    const settledPatch = await until(
      () => patchedMessages.find((m) => m.id === placeholder.id && m.body.status !== 'running'),
      'placeholder settled after client disconnect',
    );

    expect(settledPatch.body.status).toBe('interrupted');
    expect(settledPatch.body.summary).toBe('调用方已提前中止本次委托进程');
    expect(String(settledPatch.body.content)).toContain('⏹️ **委托任务已取消**');
    expect(String(settledPatch.body.content)).toContain('> 审查支付模块重构');
    expect(String(settledPatch.body.content)).toContain('调用方已提前中止本次委托进程');
    expect(String(settledPatch.body.content)).not.toContain('❌ **委托任务执行失败**');
    expect(String(settledPatch.body.content)).not.toContain('Delegate client disconnected');
    expect(settledPatch.body.progress?.activeLabel).toBeUndefined();
    expect(settledPatch.body.progress?.steps?.length).toBeGreaterThan(0);
    expect(settledPatch.body.progress.steps.every((s: any) => s.status === 'cancelled')).toBe(true);

    // Wait for parent progress to receive the cancelled sub:<id> snapshot
    const cancelledParentProgress = await until(
      () =>
        [...progressPosts]
          .reverse()
          .find(
            (p) =>
              p.messageId === 'turn-cancel-1' &&
              p.progress?.steps?.some((s: any) => String(s.id).startsWith('sub:') && s.status !== 'running'),
          ),
      'parent progress settled after client disconnect',
    );

    const subSteps = cancelledParentProgress.progress.steps.filter((s: any) => String(s.id).startsWith('sub:'));
    const subNarrative = cancelledParentProgress.progress.narrative.filter((n: any) => String(n.id).startsWith('sub:'));
    expect(subSteps.length).toBeGreaterThan(0);
    expect(subNarrative.length).toBeGreaterThan(0);
    expect(subSteps.every((s: any) => s.status === 'cancelled')).toBe(true);
    expect(subNarrative.every((n: any) => n.status === 'cancelled')).toBe(true);
    expect(cancelledParentProgress.progress.activeLabel).toBeUndefined();
  } finally {
    rawSocket?.destroy();
    daemon.kill('SIGTERM');
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('buildDelegatedPrompt injects [工作区] and [输出目录] without duplicating existing headers', () => {
  const childOut = '/tmp/bub-del-out-123';
  const built = buildDelegatedPrompt('run QA checks', {
    workspace: { isWorktree: true, workingDir: '/repo/wt', mode: 'worktree', branch: 'feat/x', inherited: true },
    childOutputDir: childOut,
  });
  expect(built).toContain('[工作区] /repo/wt (mode: worktree, branch: feat/x, inherited)');
  expect(built).toContain(`[输出目录] ${childOut}`);
  expect(built).toContain('$BUBAI_OUTPUT_DIR');
  expect(built.endsWith('\n\nrun QA checks')).toBe(true);

  const noDup = buildDelegatedPrompt('[输出目录] /custom\n\nrun QA', { childOutputDir: childOut });
  expect(noDup).toBe('[输出目录] /custom\n\nrun QA');
});

test('pruneExpiredDelegateSessionsMap never evicts an in-flight pooled delegate session past TTL, and evicts once idle past TTL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-delegate-ttl-'));
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const fakeBin = path.join(dir, 'fake-agy-slow');
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv[2] !== 'acp') process.exit(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = 'delegate-ttl-sess-1';
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    send({ id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text || '';
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long', title: 'ue5_build', status: 'in_progress' } } });
    setTimeout(() => {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-long', status: 'completed' } } });
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DONE:' + text } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    }, 300);
  }
});
`,
    { mode: 0o700 },
  );

  const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
  const key = 'delegate:shuihu-game-dev:turn-49c841c7';
  const sessions = new Map<string, { sessionId: string; updatedAt: number }>([
    [key, { sessionId: 'delegate-ttl-sess-1', updatedAt: 1_000 }],
    ['non-pooled-active', { sessionId: 's-active', updatedAt: 1_000 }],
    ['idle-stale', { sessionId: 's-stale', updatedAt: 1_000 }],
  ]);

  try {
    let toolStarted!: () => void;
    const started = new Promise<void>((r) => { toolStarted = r; });
    const turnPromise = executeCli(
      {
        cliId: 'antigravity',
        executable: fakeBin,
        workingDir: workDir,
        permissionMode: 'full-access',
      },
      'LONG_DELEGATE_STEP',
      'delegate-ttl-sess-1',
      AbortSignal.timeout(10_000),
      (snap) => {
        if (snap.steps.some((s) => s.id === 'tc-long' && s.status === 'running')) {
          toolStarted();
        }
      },
      undefined,
      { sessionPool: pool, sessionPoolKey: key },
    );

    await started;
    expect(pool.isInFlight(key)).toBe(true);

    // Simulate periodic keepalive sweep running 20 minutes (> 15m TTL) into an active delegated turn.
    const sweepNow = 1_000 + 20 * 60_000;
    const evictedWhileActive = pruneExpiredDelegateSessionsMap({
      sessions,
      pool,
      isKeyActive: (k) => k === 'non-pooled-active',
      ttlMs: 15 * 60_000,
      now: sweepNow,
    });

    // Neither the in-flight pooled session nor the active non-pooled session may be evicted; stale idle IS evicted.
    expect(evictedWhileActive).toEqual(['idle-stale']);
    expect(pool.has(key)).toBe(true);
    expect(pool.isInFlight(key)).toBe(true);
    expect(sessions.get(key)?.updatedAt).toBe(sweepNow);
    expect(sessions.get('non-pooled-active')?.updatedAt).toBe(sweepNow);

    // The active pooled child process completes cleanly without JSON-RPC transport closed!
    const out = await turnPromise;
    expect(out.content).toBe('DONE:LONG_DELEGATE_STEP');
    expect(pool.isInFlight(key)).toBe(false);
    expect(pool.has(key)).toBe(true);

    // Counter-example: once idle past TTL, the sweep cleanly deletes and evicts the pooled process.
    const evictedAfterIdle = pruneExpiredDelegateSessionsMap({
      sessions,
      pool,
      isKeyActive: () => false,
      ttlMs: 15 * 60_000,
      now: sweepNow + 16 * 60_000,
    });
    expect(evictedAfterIdle.sort()).toEqual([key, 'non-pooled-active'].sort());
    expect(pool.has(key)).toBe(false);
    expect(sessions.size).toBe(0);
  } finally {
    pool.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
