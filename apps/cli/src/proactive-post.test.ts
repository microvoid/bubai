import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

test('bub chat post E2E: mid-turn post with attachment, --top-level, post-turn, daemon restart survival, and security checks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-proactive-cli-e2e-'));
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

  const bubBin = path.join(dir, 'bub');
  fs.writeFileSync(bubBin, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o700 });

  const capturedEnvFile = path.join(dir, 'captured-env.json');
  const reportFile = path.join(dir, 'report.txt');
  fs.writeFileSync(reportFile, 'CI green: desktop-v0.1.0 verified');

  const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
fs.readFileSync(0, 'utf8');
const envSnapshot = {
  BUBAI_BOT_ID: process.env.BUBAI_BOT_ID,
  BUBAI_CHANNEL_ID: process.env.BUBAI_CHANNEL_ID,
  BUBAI_THREAD_ID: process.env.BUBAI_THREAD_ID,
  BUBAI_TURN_ID: process.env.BUBAI_TURN_ID,
  BUBAI_IPC_SOCKET: process.env.BUBAI_IPC_SOCKET,
  BUBAI_POST_TOKEN: process.env.BUBAI_POST_TOKEN,
  BUBAI_TOKEN: process.env.BUBAI_TOKEN,
  BUBAI_BOT_TOKEN: process.env.BUBAI_BOT_TOKEN,
  BUZZ_BOT_TOKEN: process.env.BUZZ_BOT_TOKEN,
};
fs.writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify(envSnapshot));
execFileSync('bub', ['chat', 'post', '--text', 'Mid-turn progress update', '--file', ${JSON.stringify(reportFile)}, '--json'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: process.env,
});
execFileSync('bub', ['chat', 'post', '--top-level', '--text', 'Top-level summary', '--json'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: process.env,
});
console.log(JSON.stringify({ type: 'system', session_id: 'proactive-session-1' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Turn completed cleanly', session_id: 'proactive-session-1' }));
`;
  const claudeBin = path.join(dir, 'claude');
  fs.writeFileSync(claudeBin, claudeFixture, { mode: 0o700 });

  const botKey = 'bot_scoped_test_key_123';
  const uploadedFiles: Array<{ turnId: string | null; auth: string | null; name: string; bytes: string }> = [];
  const postedMessages: Array<{ auth: string | null; body: any }> = [];
  const completedTurns: Array<{ messageId: string; body: any }> = [];
  let gatewayWs: any;
  let gatewayWelcomed = false;
  let provisionedAgentId = '';

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/ws/bot') {
        if (srv.upgrade(req)) return;
        return new Response('upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        return req.json().then((body: any) => {
          provisionedAgentId = body.externalId || body.agentId || 'bot-proactive-1';
          return Response.json({
            agent: { id: provisionedAgentId, name: body.name, externalId: body.externalId },
            apiKey: botKey,
          });
        });
      }
      if (url.pathname === '/api/uploads' && req.method === 'POST') {
        return req.formData().then(async (form) => {
          const file = form.get('file') as File;
          const bytes = await file.text();
          uploadedFiles.push({
            turnId: req.headers.get('X-Bubai-Turn'),
            auth: req.headers.get('Authorization'),
            name: file.name,
            bytes,
          });
          return Response.json({
            attachment: {
              id: 'att-' + uploadedFiles.length,
              name: file.name,
              mimeType: file.type,
              size: file.size,
              url: '/api/uploads/att-' + uploadedFiles.length + '-' + file.name,
            },
          });
        });
      }
      if (url.pathname === '/api/bot/messages' && req.method === 'POST') {
        return req.json().then((body: any) => {
          postedMessages.push({ auth: req.headers.get('Authorization'), body });
          return Response.json({
            ok: true,
            message: {
              id: 'msg-standalone-' + postedMessages.length,
              channelId: body.channelId,
              threadId: body.threadId ?? null,
              content: body.content,
              attachments: body.attachments ?? [],
            },
          });
        });
      }
      const completeMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/complete$/);
      if (completeMatch && req.method === 'POST') {
        return req.json().then((body: any) => {
          completedTurns.push({ messageId: decodeURIComponent(completeMatch[1]!), body });
          return Response.json({ ok: true, settled: true, message: { id: completeMatch[1], content: body.content } });
        });
      }
      if (url.pathname.endsWith('/progress') && req.method === 'POST') {
        return Response.json({ ok: true });
      }
      if (url.pathname === '/healthz') return Response.json({ ok: true });
      return new Response('Not found: ' + url.pathname, { status: 404 });
    },
    websocket: {
      open(ws) {
        gatewayWs = ws;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'bot.hello') {
          ws.send(JSON.stringify({
            type: 'bot.welcome',
            payload: {
              connectionId: 'conn-1',
              agentIds: (msg.payload?.agents ?? []).map((a: any) => a.id),
            },
          }));
          gatewayWelcomed = true;
        } else if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      },
    },
  });

  const serverUrl = `http://127.0.0.1:${server.port}`;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: dir + path.delimiter + (process.env.PATH || ''),
    BUBAI_URL: serverUrl,
    BUBAI_TOKEN: 'human-session-token-secret',
    BUBAI_CONFIG_DIR: dir,
    BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
  };

  async function runBub(args: string[], extraEnv?: Record<string, string>) {
    const invocation = crypto.randomUUID();
    const outFile = path.join(dir, invocation + '.stdout');
    const errFile = path.join(dir, invocation + '.stderr');
    const proc = Bun.spawn([process.execPath, bundle, ...args], {
      env: { ...env, ...extraEnv },
      stdout: Bun.file(outFile),
      stderr: Bun.file(errFile),
    });
    const code = await proc.exited;
    const out = fs.readFileSync(outFile, 'utf8');
    const err = fs.readFileSync(errFile, 'utf8');
    return { code, out, err };
  }

  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverUrl, token: env.BUBAI_TOKEN, userId: 'u-1' }));

    const addRes = await runBub([
      'agent', 'add', '--cli', 'claude',
      '--name', 'Proactive Bot',
      '--cwd', dir,
      '--permission', 'full-access',
    ]);
    if (addRes.code !== 0) throw new Error(addRes.err || addRes.out);

    await until(() => Boolean(gatewayWs && gatewayWelcomed && provisionedAgentId), 'gateway connected', 15_000);
    await Bun.sleep(100);

    // Dispatch a thread turn to the Direct agent
    const channelId = 'ch-proactive-1';
    const threadId = 'thr-root-1';
    const turnId = 'turn-proactive-1';
    gatewayWs.send(JSON.stringify({
      type: 'turn.requested',
      turnId,
      botId: provisionedAgentId,
      externalId: provisionedAgentId,
      channel: { id: channelId, name: 'bubai-bugfix', kind: 'channel' },
      threadId,
      replyTarget: { channelId, threadId, messageId: turnId },
      triggerMessage: { id: 'trig-1', senderId: 'u-1', senderName: 'whistleryz', content: '@Proactive Bot run monitor', attachments: [] },
      history: [],
    }));

    await until(() => completedTurns.length === 1, 'turn completed', 15_000);

    // Verify turn env isolation
    const captured = JSON.parse(fs.readFileSync(capturedEnvFile, 'utf8'));
    expect(captured.BUBAI_BOT_ID).toBe(provisionedAgentId);
    expect(captured.BUBAI_CHANNEL_ID).toBe(channelId);
    expect(captured.BUBAI_THREAD_ID).toBe(threadId);
    expect(captured.BUBAI_TURN_ID).toBe(turnId);
    expect(captured.BUBAI_IPC_SOCKET).toBeTruthy();
    expect(captured.BUBAI_POST_TOKEN).toBeTruthy();
    expect(captured.BUBAI_TOKEN).toBeUndefined();
    expect(captured.BUBAI_BOT_TOKEN).toBeUndefined();
    expect(captured.BUZZ_BOT_TOKEN).toBeUndefined();

    // Verify mid-turn upload + standalone post in thread + --top-level post in channel
    expect(uploadedFiles.length).toBe(1);
    expect(uploadedFiles[0]).toMatchObject({
      turnId,
      auth: 'Bearer ' + botKey,
      name: 'report.txt',
      bytes: 'CI green: desktop-v0.1.0 verified',
    });
    expect(postedMessages.length).toBe(2);
    expect(postedMessages[0]).toMatchObject({
      auth: 'Bearer ' + botKey,
      body: {
        botId: provisionedAgentId,
        channelId,
        threadId,
        content: 'Mid-turn progress update',
        standalone: true,
      },
    });
    expect(postedMessages[0]!.body.attachments).toHaveLength(1);
    expect(postedMessages[1]).toMatchObject({
      auth: 'Bearer ' + botKey,
      body: {
        botId: provisionedAgentId,
        channelId,
        threadId: null,
        content: 'Top-level summary',
        standalone: true,
      },
    });

    // Verify post-turn proactive message works using the same unexpired token
    const postTurnRes = await runBub(
      ['chat', 'post', '--text', 'Background job finished!', '--json'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(postTurnRes.code).toBe(0);
    expect(postedMessages.length).toBe(3);
    expect(postedMessages[2]!.body.content).toBe('Background job finished!');

    // Verify daemon restart survival (persisted ipc-secret keeps valid token working)
    gatewayWs = undefined;
    gatewayWelcomed = false;
    expect((await runBub(['stop'])).code).toBe(0);
    const startRes = await runBub(['start', '--mode', 'direct']);
    if (startRes.code !== 0) throw new Error(startRes.err || startRes.out);
    await until(() => Boolean(gatewayWs && gatewayWelcomed), 'gateway reconnected after restart', 15_000);

    const afterRestartRes = await runBub(
      ['chat', 'post', '--text', 'After daemon restart!', '--json'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(afterRestartRes.code).toBe(0);
    expect(postedMessages.length).toBe(4);
    expect(postedMessages[3]!.body.content).toBe('After daemon restart!');

    // Security: tampered token & stdin alias rejected
    const [tokBody] = String(captured.BUBAI_POST_TOKEN).split('.');
    const tampered = await runBub(
      ['chat', 'post', '--text', 'Forged'],
      { BUBAI_POST_TOKEN: `${tokBody}.bad-sig`, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(tampered.code).not.toBe(0);
    expect(tampered.err).toContain('Invalid BUBAI_POST_TOKEN signature');

    const stdinAlias = await runBub(
      ['chat', 'post', '--text', 'Bad file', '--file', '-'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(stdinAlias.code).not.toBe(0);
    expect(stdinAlias.err).toContain('stdin alias');
  } finally {
    await runBub(['stop']).catch(() => {});
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
