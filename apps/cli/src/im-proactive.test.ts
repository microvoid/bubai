import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cliRoot = path.resolve(import.meta.dir, '..');

async function until<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  label: string,
  timeout = 15_000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error('Timed out: ' + label);
}

test('bub im chats/send E2E: real esbuild bundle + real daemon IPC + file upload + counterexamples', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-im-proactive-e2e-'));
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
  const chatsOutputFile = path.join(dir, 'chats-out.json');
  const sendOutputFile = path.join(dir, 'send-out.json');
  const reportFile = path.join(dir, 'daily-report.txt');
  fs.writeFileSync(reportFile, 'Proactive IM push attachment payload');

  const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
fs.readFileSync(0, 'utf8');
const envSnapshot = {
  BUBAI_BOT_ID: process.env.BUBAI_BOT_ID,
  BUBAI_TURN_ID: process.env.BUBAI_TURN_ID,
  BUBAI_IPC_SOCKET: process.env.BUBAI_IPC_SOCKET,
  BUBAI_POST_TOKEN: process.env.BUBAI_POST_TOKEN,
};
fs.writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify(envSnapshot));
const chatsJson = execFileSync('bub', ['im', 'chats', '--platform', 'feishu', '--json'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: process.env,
  encoding: 'utf8',
});
fs.writeFileSync(${JSON.stringify(chatsOutputFile)}, chatsJson);
const sendJson = execFileSync('bub', [
  'im', 'send',
  '--chat', '研发值班群',
  '--platform', 'feishu',
  '--text', '早间巡检全部通过',
  '--file', ${JSON.stringify(reportFile)},
  '--idempotency-key', 'cli-idem-1',
  '--json',
], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: process.env,
  encoding: 'utf8',
});
fs.writeFileSync(${JSON.stringify(sendOutputFile)}, sendJson);
console.log(JSON.stringify({ type: 'system', session_id: 'im-proactive-session-1' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Done pushing to IM', session_id: 'im-proactive-session-1' }));
`;
  const claudeBin = path.join(dir, 'claude');
  fs.writeFileSync(claudeBin, claudeFixture, { mode: 0o700 });

  const botKey = 'bot_im_scoped_key_456';
  const uploadedFiles: Array<{ turnId: string | null; auth: string | null; name: string; bytes: string }> = [];
  const chatsRequests: Array<{ auth: string | null; botId: string | null; platform: string | null }> = [];
  const imSendRequests: Array<{ auth: string | null; body: any }> = [];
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
          provisionedAgentId = body.externalId || body.agentId || 'bot-im-1';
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
              id: 'att-im-' + uploadedFiles.length,
              name: file.name,
              mimeType: file.type,
              size: file.size,
              url: '/api/uploads/att-im-' + uploadedFiles.length + '-' + file.name,
            },
          });
        });
      }
      if (url.pathname === '/api/bot/im/chats' && req.method === 'GET') {
        chatsRequests.push({
          auth: req.headers.get('Authorization'),
          botId: url.searchParams.get('botId'),
          platform: url.searchParams.get('platform'),
        });
        return Response.json({
          ok: true,
          chats: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              installationId: '00000000-0000-4000-8000-000000000010',
              installationName: 'Feishu Bridge',
              platform: 'feishu',
              externalChatId: 'oc_oncall_group',
              name: '研发值班群',
              chatType: 'group',
              syncMode: 'isolated_bridge',
              bubChannelId: '00000000-0000-4000-8000-000000000100',
              lastActivityAt: '2026-12-14T10:00:00.000Z',
            },
          ],
        });
      }
      if (url.pathname === '/api/bot/im/send' && req.method === 'POST') {
        return req.json().then((body: any) => {
          imSendRequests.push({ auth: req.headers.get('Authorization'), body });
          if (body.chat === 'forbidden-chat') {
            return Response.json({ message: 'Forbidden: attachment not authorized' }, { status: 403 });
          }
          if (body.chat === 'unknown-chat') {
            return Response.json({ message: 'Authorized IM chat binding not found' }, { status: 404 });
          }
          return Response.json({
            ok: true,
            replayed: false,
            bindingId: '00000000-0000-4000-8000-000000000001',
            installationId: '00000000-0000-4000-8000-000000000010',
            platform: 'feishu',
            externalChatId: 'oc_oncall_group',
            chatName: '研发值班群',
            deliveryId: body.idempotencyKey || 'proactive:gen-1',
            externalMessageId: 'om_cli_push_1',
            sentAttachments: Array.isArray(body.attachments) ? body.attachments.length : 0,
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
              connectionId: 'conn-im-1',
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

  async function runBub(args: string[], extraEnv?: Record<string, string | undefined>, stdinText?: string) {
    const invocation = crypto.randomUUID();
    const outFile = path.join(dir, invocation + '.stdout');
    const errFile = path.join(dir, invocation + '.stderr');
    const mergedEnv: Record<string, string> = { ...env };
    if (extraEnv) {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete mergedEnv[k];
        else mergedEnv[k] = v;
      }
    }
    const proc = Bun.spawn([process.execPath, bundle, ...args], {
      env: mergedEnv,
      stdin: stdinText === undefined ? 'ignore' : new Response(stdinText),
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
      '--name', 'IM Proactive Bot',
      '--cwd', dir,
      '--permission', 'full-access',
    ]);
    if (addRes.code !== 0) throw new Error(addRes.err || addRes.out);

    await until(() => Boolean(gatewayWs && gatewayWelcomed && provisionedAgentId), 'gateway connected', 15_000);
    await Bun.sleep(100);

    const channelId = 'ch-im-cli-1';
    const turnId = 'turn-im-cli-1';
    gatewayWs.send(JSON.stringify({
      type: 'turn.requested',
      turnId,
      botId: provisionedAgentId,
      externalId: provisionedAgentId,
      channel: { id: channelId, name: 'ops', kind: 'channel' },
      replyTarget: { channelId, messageId: turnId },
      triggerMessage: { id: 'trig-im-1', senderId: 'u-1', senderName: 'alice', content: '推到飞书值班群', attachments: [] },
      history: [],
    }));

    await until(() => completedTurns.length === 1, 'turn completed', 15_000);

    const captured = JSON.parse(fs.readFileSync(capturedEnvFile, 'utf8'));
    const chatsOut = JSON.parse(fs.readFileSync(chatsOutputFile, 'utf8'));
    const sendOut = JSON.parse(fs.readFileSync(sendOutputFile, 'utf8'));

    // Positive assertions: chats + file upload + im send
    expect(chatsRequests).toHaveLength(1);
    expect(chatsRequests[0]).toEqual({
      auth: 'Bearer ' + botKey,
      botId: provisionedAgentId,
      platform: 'feishu',
    });
    expect(chatsOut.ok).toBe(true);
    expect(chatsOut.chats).toHaveLength(1);
    expect(chatsOut.chats[0].externalChatId).toBe('oc_oncall_group');

    expect(uploadedFiles).toHaveLength(1);
    expect(uploadedFiles[0]).toMatchObject({
      turnId,
      auth: 'Bearer ' + botKey,
      name: 'daily-report.txt',
      bytes: 'Proactive IM push attachment payload',
    });

    expect(imSendRequests).toHaveLength(1);
    expect(imSendRequests[0]).toMatchObject({
      auth: 'Bearer ' + botKey,
      body: {
        botId: provisionedAgentId,
        chat: '研发值班群',
        platform: 'feishu',
        content: '早间巡检全部通过',
        idempotencyKey: 'cli-idem-1',
      },
    });
    expect(imSendRequests[0]!.body.attachments).toHaveLength(1);
    expect(sendOut).toMatchObject({
      ok: true,
      externalChatId: 'oc_oncall_group',
      externalMessageId: 'om_cli_push_1',
      deliveryId: 'cli-idem-1',
    });

    // Counterexample 1: missing BUBAI_POST_TOKEN rejected
    const noTokChats = await runBub(['im', 'chats', '--json'], { BUBAI_POST_TOKEN: undefined });
    expect(noTokChats.code).not.toBe(0);
    expect(noTokChats.err).toContain('BUBAI_POST_TOKEN');

    const noTokSend = await runBub(
      ['im', 'send', '--chat', '研发值班群', '--text', 'hi'],
      { BUBAI_POST_TOKEN: undefined },
    );
    expect(noTokSend.code).not.toBe(0);
    expect(noTokSend.err).toContain('BUBAI_POST_TOKEN');

    // Counterexample 2: invalid --file - stdin alias rejected
    const stdinAlias = await runBub(
      ['im', 'send', '--chat', '研发值班群', '--text', 'bad', '--file', '-'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(stdinAlias.code).not.toBe(0);
    expect(stdinAlias.err).toContain('stdin alias');

    // Counterexample 3: empty content and no --file rejected
    const emptyPayload = await runBub(
      ['im', 'send', '--chat', '研发值班群'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(emptyPayload.code).not.toBe(0);
    expect(emptyPayload.err).toContain('--text or --file');

    // Positive stdin dash: `bub im send --text -` reads piped multi-line Markdown instead of sending literal "-"
    const dashRes = await runBub(
      ['im', 'send', '--chat', '研发值班群', '--platform', 'feishu', '--text', '-', '--idempotency-key', 'cli-idem-dash', '--json'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
      '## 飞书播报\n- 指标全绿\n',
    );
    expect(dashRes.code).toBe(0);
    expect(imSendRequests).toHaveLength(2);
    expect(imSendRequests[1]!.body.content).toBe('## 飞书播报\n- 指标全绿');

    // Counterexample 3b: `--text -` with empty stdin fails loud instead of posting literal "-"
    const emptyDash = await runBub(
      ['im', 'send', '--chat', '研发值班群', '--text', '-'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(emptyDash.code).not.toBe(0);
    expect(emptyDash.err).toContain('Expected non-empty text on stdin when using --text -.');

    // Counterexample 4: server 403 & 404 propagated faithfully
    const res403 = await runBub(
      ['im', 'send', '--chat', 'forbidden-chat', '--text', 'probe 403'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(res403.code).not.toBe(0);
    expect(res403.err).toContain('403');
    expect(res403.err).toContain('attachment not authorized');

    const res404 = await runBub(
      ['im', 'send', '--chat', 'unknown-chat', '--text', 'probe 404'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(res404.code).not.toBe(0);
    expect(res404.err).toContain('404');
    expect(res404.err).toContain('Authorized IM chat binding not found');
  } finally {
    await runBub(['stop']).catch(() => {});
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
