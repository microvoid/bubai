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
  delete env.BUBAI_TURN_CONTEXT_FILE;
  delete env.BUBAI_POST_TOKEN;
  delete env.BUBAI_IPC_SOCKET;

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

    // Verify post-turn proactive message works using the same unexpired token,
    // even if an unrelated outer persistent session leaked BUBAI_TURN_CONTEXT_FILE into env
    const leakedCtxFile = path.join(dir, 'leaked-outer-ctx.json');
    fs.writeFileSync(
      leakedCtxFile,
      JSON.stringify({
        postToken: 'outer.forged.token',
        initialPostToken: 'outer.initial.token',
        ipcSocket: '/tmp/unrelated-outer-daemon.sock',
      }),
      'utf8',
    );
    const postTurnRes = await runBub(
      ['chat', 'post', '--text', 'Background job finished!', '--json'],
      {
        BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN,
        BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET,
        BUBAI_TURN_CONTEXT_FILE: leakedCtxFile,
      },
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

test('bub chat post --thread <messageId|self>: opens self-thread in main channel, avoids nested thread inside existing thread, and rejects invalid flag combinations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-post-thread-e2e-'));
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

  const preFinalFile = path.join(dir, 'summary-chart.txt');
  fs.writeFileSync(preFinalFile, 'chart payload');
  const lateFile = path.join(dir, 'late-report.txt');
  fs.writeFileSync(lateFile, 'late report content');
  const resultsFile = path.join(dir, 'thread-results.json');

  const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
const runJson = (args, input) => JSON.parse(
  execFileSync('bub', args, {
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(input !== undefined ? { input } : {}),
    env: process.env,
  }).toString('utf8'),
);
const runErr = (args, input) => {
  try {
    execFileSync('bub', args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(input !== undefined ? { input } : {}),
      env: process.env,
    });
    return '';
  } catch (err) {
    return String(err.stderr || err.message || err);
  }
};
const log = fs.existsSync(${JSON.stringify(resultsFile)})
  ? JSON.parse(fs.readFileSync(${JSON.stringify(resultsFile)}, 'utf8'))
  : { main: null, thread: null };

if (prompt.includes('MAIN-CHANNEL-SELF-THREAD')) {
  const combineErr = runErr(['chat', 'post', '--top-level', '--thread', 'self', '--text', 'bad combo']);
  const progressErr = runErr(['chat', 'post', '--kind', 'progress', '--thread', 'self', '--text', 'bad progress']);
  const finalThreadErr = runErr(['chat', 'post', '--kind', 'final', '--thread', 'self', '--text', 'bad final']);
  const missingValErr = runErr(['chat', 'post', '--thread', '--text', 'missing val']);
  const emptyDashErr = runErr(['chat', 'post', '--kind', 'auxiliary', '--text', '-']);
  const emptyStdinFlagErr = runErr(['chat', 'post', '--kind', 'auxiliary', '--stdin']);
  const bareTextErr = runErr(['chat', 'post', '--kind', 'auxiliary', '--text']);

  const emptyDashWithFileErr = runErr(['chat', 'post', '--kind', 'auxiliary', '--file', ${JSON.stringify(preFinalFile)}, '--text', '-']);

  const finalRes = runJson(
    ['chat', 'post', '--kind', 'final', '--file', ${JSON.stringify(preFinalFile)}, '--text', '-', '--json'],
    'Concise main-channel summary\\n- line 2 with \`backticks\`\\n',
  );
  const selfThreadRes = runJson(
    ['chat', 'post', '--kind', 'auxiliary', '--thread', 'self', '--text', '-', '--json'],
    '### Detailed breakdown in self thread\\n- item A\\n- item B\\n',
  );
  const explicitThreadRes = runJson(['chat', 'post', '--kind', 'auxiliary', '--thread', 'msg-custom-root-99', '--text', '- bullet inline\\n- bullet 2', '--json']);
  const lateFileErr = runErr(['chat', 'post', '--kind', 'auxiliary', '--thread', 'self', '--file', ${JSON.stringify(lateFile)}, '--text', 'Late upload']);

  log.main = { combineErr, progressErr, finalThreadErr, missingValErr, emptyDashErr, emptyDashWithFileErr, emptyStdinFlagErr, bareTextErr, finalRes, selfThreadRes, explicitThreadRes, lateFileErr };
  fs.writeFileSync(${JSON.stringify(resultsFile)}, JSON.stringify(log, null, 2));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-thr-1', result: 'Should be suppressed after explicit final' }));
} else {
  const insideThreadSelfErr = runErr(['chat', 'post', '--kind', 'auxiliary', '--thread', 'self', '--text', 'Should not split inside thread']);
  const insideThreadNormalRes = runJson(['chat', 'post', '--kind', 'auxiliary', '--text', 'Explicit standalone note in thread', '--json']);
  log.thread = { insideThreadSelfErr, insideThreadNormalRes };
  fs.writeFileSync(${JSON.stringify(resultsFile)}, JSON.stringify(log, null, 2));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-thr-2', result: 'Thread turn done' }));
}
`;
  const claudeBin = path.join(dir, 'claude');
  fs.writeFileSync(claudeBin, claudeFixture, { mode: 0o700 });

  const botKey = 'bot_thread_test_key_456';
  const postedMessages: Array<{ body: any }> = [];
  const completedTurns: Array<{ messageId: string; body: any }> = [];
  const settledTurnIds = new Set<string>();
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
          provisionedAgentId = body.externalId || body.agentId || 'bot-thread-1';
          return Response.json({
            agent: { id: provisionedAgentId, name: body.name, externalId: body.externalId },
            apiKey: botKey,
          });
        });
      }
      if (url.pathname === '/api/uploads' && req.method === 'POST') {
        const turnHeader = req.headers.get('X-Bubai-Turn') || '';
        if (settledTurnIds.has(turnHeader)) {
          return Response.json({ message: 'Turn is no longer running' }, { status: 403 });
        }
        return Response.json({
          attachment: {
            id: 'att-ok',
            name: 'ok.txt',
            mimeType: 'text/plain',
            size: 4,
            url: '/api/uploads/att-ok',
          },
        });
      }
      if (url.pathname === '/api/bot/messages' && req.method === 'POST') {
        return req.json().then((body: any) => {
          postedMessages.push({ body });
          return Response.json({
            ok: true,
            message: {
              id: 'msg-aux-' + postedMessages.length,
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
          const turnKey = decodeURIComponent(completeMatch[1]!);
          settledTurnIds.add(turnKey);
          completedTurns.push({ messageId: turnKey, body });
          // Simulate async_push returning a newly created final message ID distinct from turnId
          const finalMsgId = turnKey === 'turn-main-1' ? 'msg-final-settled-1' : turnKey;
          return Response.json({
            ok: true,
            settled: true,
            messageId: finalMsgId,
            message: { id: finalMsgId, channelId: 'ch-thread-1', threadId: null, content: body.content },
          });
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
              connectionId: 'conn-thr-1',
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
    BUBAI_TOKEN: 'human-session-token-thread',
    BUBAI_CONFIG_DIR: dir,
    BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
  };
  delete env.BUBAI_TURN_CONTEXT_FILE;
  delete env.BUBAI_POST_TOKEN;
  delete env.BUBAI_IPC_SOCKET;

  async function runBub(args: string[]) {
    const invocation = crypto.randomUUID();
    const outFile = path.join(dir, invocation + '.stdout');
    const errFile = path.join(dir, invocation + '.stderr');
    const proc = Bun.spawn([process.execPath, bundle, ...args], {
      env,
      stdout: Bun.file(outFile),
      stderr: Bun.file(errFile),
    });
    const code = await proc.exited;
    return {
      code,
      out: fs.readFileSync(outFile, 'utf8'),
      err: fs.readFileSync(errFile, 'utf8'),
    };
  }

  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverUrl, token: env.BUBAI_TOKEN, userId: 'u-1' }));

    const addRes = await runBub([
      'agent', 'add', '--cli', 'claude',
      '--name', 'Thread Bot',
      '--cwd', dir,
      '--permission', 'full-access',
    ]);
    if (addRes.code !== 0) throw new Error(addRes.err || addRes.out);
    await until(() => Boolean(gatewayWs && gatewayWelcomed && provisionedAgentId), 'gateway connected', 15_000);
    await Bun.sleep(100);

    // 1. Main-channel turn (no threadId): --kind final then --kind auxiliary --thread self
    const channelId = 'ch-thread-1';
    gatewayWs.send(JSON.stringify({
      type: 'turn.requested',
      turnId: 'turn-main-1',
      botId: provisionedAgentId,
      externalId: provisionedAgentId,
      channel: { id: channelId, name: 'bubai-adapter', kind: 'channel' },
      replyTarget: { channelId, messageId: 'turn-main-1' },
      triggerMessage: { id: 'trig-main-1', senderId: 'u-1', senderName: 'whistleryz', content: 'MAIN-CHANNEL-SELF-THREAD', attachments: [] },
      history: [],
    }));

    await until(() => fs.existsSync(resultsFile) && JSON.parse(fs.readFileSync(resultsFile, 'utf8')).main, 'main turn finished', 15_000);
    await Bun.sleep(200);

    // 2. Existing-thread turn: --thread self must be rejected (no two-message splitting inside threads),
    // while regular auxiliary posts without --thread self still target the current thread.
    gatewayWs.send(JSON.stringify({
      type: 'turn.requested',
      turnId: 'turn-in-thread-2',
      botId: provisionedAgentId,
      externalId: provisionedAgentId,
      channel: { id: channelId, name: 'bubai-adapter', kind: 'channel' },
      threadId: 'thr-existing-42',
      replyTarget: { channelId, threadId: 'thr-existing-42', messageId: 'turn-in-thread-2' },
      triggerMessage: { id: 'trig-thr-2', senderId: 'u-1', senderName: 'whistleryz', content: 'EXISTING-THREAD-TURN', attachments: [] },
      history: [],
    }));

    await until(() => completedTurns.length === 2, 'thread turn completed', 15_000);

    const log = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
    // Counterexamples rejected cleanly
    expect(log.main.combineErr).toContain('Cannot combine --thread with --top-level');
    expect(log.main.progressErr).toContain('Cannot use --thread with --kind progress');
    expect(log.main.finalThreadErr).toContain('Cannot use --thread with --kind final');
    expect(log.main.missingValErr).toContain('Missing value for --thread');
    expect(log.main.emptyDashErr).toContain('Expected non-empty text on stdin when using --text -.');
    expect(log.main.emptyDashWithFileErr).toContain('Expected non-empty text on stdin when using --text -.');
    expect(log.main.emptyStdinFlagErr).toContain('Expected non-empty text on stdin when using --stdin.');
    expect(log.main.bareTextErr).toContain('Missing value for --text');
    expect(log.main.lateFileErr).toContain('Cannot upload --file after --kind final');

    // Main-channel explicit final + self-thread auxiliary resolved to settled final message ID
    expect(log.main.finalRes.messageId).toBe('msg-final-settled-1');
    expect(log.main.selfThreadRes.message.threadId).toBe('msg-final-settled-1');
    expect(log.main.explicitThreadRes.message.threadId).toBe('msg-custom-root-99');
    // Existing-thread counterexample: --thread self is rejected cleanly so bots cannot double-post inside a thread
    expect(log.thread.insideThreadSelfErr).toContain('Cannot use --thread self inside an existing thread');
    // Regular auxiliary post (without --thread self) still targets the existing thread
    expect(log.thread.insideThreadNormalRes.message.threadId).toBe('thr-existing-42');

    // Verify server payloads (heredoc via `--text -` preserved verbatim alongside --file, never literal "-") and no duplicate auto-settlement
    expect(completedTurns).toHaveLength(2);
    expect(completedTurns[0]!.body.content).toBe('Concise main-channel summary\n- line 2 with `backticks`');
    expect(completedTurns[0]!.body.attachments).toHaveLength(1);
    expect(postedMessages.map((m) => ({ content: m.body.content, threadId: m.body.threadId }))).toEqual([
      { content: '### Detailed breakdown in self thread\n- item A\n- item B', threadId: 'msg-final-settled-1' },
      { content: '- bullet inline\n- bullet 2', threadId: 'msg-custom-root-99' },
      { content: 'Explicit standalone note in thread', threadId: 'thr-existing-42' },
    ]);
  } finally {
    await runBub(['stop']).catch(() => {});
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
