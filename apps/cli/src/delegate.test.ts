import { expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreatePostSecret, signPostToken } from '@bubx/bot-adapters/runtimes/cli';
import { delegateViaDaemon } from './daemon';

const cliRoot = path.resolve(import.meta.dir, '..');

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, label: string, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error('Timed out: ' + label);
}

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
    send({ id: msg.id, result: { turnId: 't-' + turnCount } });
    send({
      method: 'item/completed',
      params: {
        item: {
          id: 'm-' + turnCount,
          type: 'agentMessage',
          phase: 'final_answer',
          text: JSON.stringify({ pid: process.pid, turnCount, depth, threadId: msg.params.threadId, text }),
        },
      },
    });
    send({ method: 'turn/completed', params: { turn: { id: 't-' + turnCount, status: 'completed' } } });
  }
});
`,
    { mode: 0o700 },
  );

  // Minimal mock BubAI HTTP/WS server so daemon boots cleanly
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/instance') return Response.json({ name: 'test' });
      if (url.pathname === '/api/agents') return Response.json({ agents: [] });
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
    // Wait for daemon IPC socket to be ready
    let lastErr = '';
    const listRes = await until(async () => {
      try {
        const out = execFileSync(nodeBin, [bundle, 'agent', 'delegate', '--list', '--json'], {
          env: baseEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return JSON.parse(out);
      } catch (e: any) {
        lastErr = String(e?.stderr || e?.message || e);
        return undefined;
      }
    }, 'daemon delegate --list (lastErr: ' + lastErr + ', stderr: ' + daemonStderr + ')');

    expect(listRes.ok).toBe(true);
    expect(listRes.agents.map((a: any) => a.name)).toEqual(['Leader AGY', 'CodexApp Worker']);

    const secret = loadOrCreatePostSecret(configDir);
    const leaderToken = signPostToken(secret, {
      botId: 'direct-antigravity-leader',
      channelId: 'ch-1',
      turnId: 'turn-1',
    });

    // Turn 1 via CLI with explicit session
    const r1Raw = execFileSync(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'CodexApp Worker', '--prompt', 'open chrome', '--session', 'chrome-job', '--json'],
      {
        env: { ...baseEnv, BUBAI_POST_TOKEN: leaderToken },
        encoding: 'utf8',
      },
    );
    const r1 = JSON.parse(r1Raw);
    expect(r1.ok).toBe(true);
    expect(r1.sessionId).toBe('thr-del-1');
    const p1 = JSON.parse(r1.content);
    expect(p1).toMatchObject({ turnCount: 1, depth: '1', threadId: 'thr-del-1', text: 'open chrome' });

    // Turn 2 reusing same session -> same pooled codex-app PID & turnCount === 2!
    const r2Raw = execFileSync(
      nodeBin,
      [bundle, 'agent', 'delegate', '--agent', 'CodexApp Worker', '--prompt', 'close tab', '--session', 'chrome-job', '--json'],
      {
        env: { ...baseEnv, BUBAI_POST_TOKEN: leaderToken },
        encoding: 'utf8',
      },
    );
    const r2 = JSON.parse(r2Raw);
    const p2 = JSON.parse(r2.content);
    expect(p2.pid).toBe(p1.pid);
    expect(p2.turnCount).toBe(2);
    expect(p2.text).toBe('close tab');

    // Self-delegation must be rejected
    let selfErr = '';
    try {
      execFileSync(
        nodeBin,
        [bundle, 'agent', 'delegate', '--agent', 'Leader AGY', '--prompt', 'loop myself'],
        {
          env: { ...baseEnv, BUBAI_POST_TOKEN: leaderToken },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (err: any) {
      selfErr = String(err.stderr || err.message);
    }
    expect(selfErr).toContain('Cannot delegate to yourself');

    // Depth limit must be rejected
    let depthErr = '';
    try {
      execFileSync(
        nodeBin,
        [bundle, 'agent', 'delegate', '--agent', 'CodexApp Worker', '--prompt', 'too deep'],
        {
          env: { ...baseEnv, BUBAI_POST_TOKEN: leaderToken, BUBAI_DELEGATE_DEPTH: '3' },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (err: any) {
      depthErr = String(err.stderr || err.message);
    }
    expect(depthErr).toContain('depth limit');
  } finally {
    daemon.kill('SIGTERM');
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
