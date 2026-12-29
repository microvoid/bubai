import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSessions } from '@bubx/bot-adapters/runtimes/cli';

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

test('bub chat search|threads|pins|canvas|handoff E2E via real daemon IPC & CLI subprocess + negative guards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-chat-context-e2e-'));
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

  const capturedResultsFile = path.join(dir, 'captured-cli-results.json');
  const turn2PromptFile = path.join(dir, 'turn2-prompt.txt');
  const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
if (process.env.BUBAI_TURN_ID === 'turn-ctx-2') {
  fs.writeFileSync(${JSON.stringify(turn2PromptFile)}, prompt);
  console.log(JSON.stringify({ type: 'system', session_id: 'ctx-sess-2' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Turn 2 resumed from handoff', session_id: 'ctx-sess-2' }));
  process.exit(0);
}
const run = (args, input) => JSON.parse(
  execFileSync('bub', [...args, '--json'], {
    encoding: 'utf8',
    ...(input !== undefined ? { input } : {}),
    env: process.env,
  }),
);
const search = run(['chat', 'search', 'deploy', '--limit', '5']);
const threads = run(['chat', 'threads', '--limit', '5']);
const pins = run(['chat', 'pins']);
const canvas = run(['chat', 'canvas']);
const handoff = run(['chat', 'handoff', '--summary', '-'], 'Checkpoint before phase 2\\n');
fs.writeFileSync(${JSON.stringify(capturedResultsFile)}, JSON.stringify({ prompt, search, threads, pins, canvas, handoff }));
console.log(JSON.stringify({ type: 'system', session_id: 'ctx-sess-1' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Context tools verified', session_id: 'ctx-sess-1' }));
`;
  const claudeBin = path.join(dir, 'claude');
  fs.writeFileSync(claudeBin, claudeFixture, { mode: 0o700 });

  const botKey = 'bot_ctx_test_key_456';
  let gatewayWs: any;
  let gatewayWelcomed = false;
  let provisionedAgentId = '';
  let completedTurn: any = null;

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
          provisionedAgentId = body.externalId || body.agentId || 'bot-ctx-1';
          return Response.json({
            agent: { id: provisionedAgentId, name: body.name, externalId: body.externalId },
            apiKey: botKey,
          });
        });
      }
      if (url.pathname === '/api/bot/channels/ch-ctx/search') {
        return Response.json({
          ok: true,
          channelId: 'ch-ctx',
          query: url.searchParams.get('q') ?? '',
          results: [
            {
              id: 'm-search-1',
              channelId: 'ch-ctx',
              senderId: 'u-1',
              senderRole: 'human',
              senderName: 'whistleryz',
              content: 'deploy-v2026.12.26-11 succeeded',
              createdAt: 1_770_000_000_000,
              replyCount: 0,
              reactions: [],
              pinned: false,
            },
          ],
        });
      }
      if (url.pathname === '/api/bot/channels/ch-ctx/threads') {
        return Response.json({
          ok: true,
          channelId: 'ch-ctx',
          threads: [
            {
              threadId: 'm-root-1',
              rootSender: 'whistleryz',
              rootSenderRole: 'human',
              rootPreview: 'Investigate latency',
              replyCount: 3,
              lastActiveAt: 1_770_000_050_000,
              summary: '[Alpha] Fixed missing index',
            },
          ],
        });
      }
      if (url.pathname === '/api/bot/channels/ch-ctx/pins') {
        return Response.json({
          ok: true,
          channelId: 'ch-ctx',
          pins: [
            {
              id: 'm-pin-1',
              sender: 'whistleryz',
              role: 'human',
              content: 'Always keep DB migrations zero',
              createdAt: 1_770_000_010_000,
            },
          ],
        });
      }
      if (url.pathname === '/api/bot/channels/ch-ctx/canvas') {
        return Response.json({
          ok: true,
          channelId: 'ch-ctx',
          content: '# Shared Runbook\nCheck /healthz after deploy.',
          revision: 7,
        });
      }
      if (url.pathname.startsWith('/api/bot/messages/') && url.pathname.endsWith('/complete')) {
        return req.json().then((body: any) => {
          completedTurn = body;
          return Response.json({ ok: true, settled: true, message: { id: 'turn-ctx-1', content: body.content } });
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
          ws.send(
            JSON.stringify({
              type: 'bot.welcome',
              payload: {
                connectionId: 'conn-ctx-1',
                agentIds: (msg.payload?.agents ?? []).map((a: any) => a.id),
              },
            }),
          );
          gatewayWelcomed = true;
        } else if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      },
    },
  });

  const serverUrl = `http://127.0.0.1:${server.port}`;
  const cleanParentEnv = { ...(process.env as Record<string, string>) };
  delete cleanParentEnv.BUBAI_TURN_CONTEXT_FILE;
  delete cleanParentEnv.BUBAI_POST_TOKEN;
  delete cleanParentEnv.BUBAI_IPC_SOCKET;
  delete cleanParentEnv.BUBAI_BOT_ID;
  delete cleanParentEnv.BUBAI_CHANNEL_ID;
  delete cleanParentEnv.BUBAI_THREAD_ID;
  delete cleanParentEnv.BUBAI_TURN_ID;
  const env: Record<string, string> = {
    ...cleanParentEnv,
    PATH: dir + path.delimiter + (process.env.PATH || ''),
    BUBAI_URL: serverUrl,
    BUBAI_TOKEN: 'human-session-token-ctx',
    BUBAI_CONFIG_DIR: dir,
    BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
    BUBAI_CLAUDE_STREAM: '0',
    BUBAI_PERSISTENT_SESSIONS: '0',
  };

  async function runBub(args: string[], extraEnv?: Record<string, string>) {
    const outFile = path.join(dir, crypto.randomUUID() + '.stdout');
    const errFile = path.join(dir, crypto.randomUUID() + '.stderr');
    const proc = Bun.spawn([process.execPath, bundle, ...args], {
      env: { ...env, ...extraEnv },
      stdout: Bun.file(outFile),
      stderr: Bun.file(errFile),
    });
    const code = await proc.exited;
    return { code, out: fs.readFileSync(outFile, 'utf8'), err: fs.readFileSync(errFile, 'utf8') };
  }

  try {
    // Negative test: running bub chat search outside a turn without BUBAI_POST_TOKEN fails cleanly
    const noTokenRes = await runBub(['chat', 'search', 'deploy'], {
      BUBAI_POST_TOKEN: '',
      BUBAI_TURN_CONTEXT_FILE: '',
    });
    expect(noTokenRes.code).not.toBe(0);
    expect(noTokenRes.err + noTokenRes.out).toContain('Missing BUBAI_POST_TOKEN');

    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverUrl, token: env.BUBAI_TOKEN, userId: 'u-1' }));

    const addRes = await runBub([
      'agent',
      'add',
      '--cli',
      'claude',
      '--name',
      'Context Bot',
      '--cwd',
      dir,
      '--permission',
      'full-access',
    ]);
    if (addRes.code !== 0) throw new Error(addRes.err || addRes.out);

    await until(() => Boolean(gatewayWs && gatewayWelcomed && provisionedAgentId), 'gateway connected', 15_000);
    await Bun.sleep(100);

    gatewayWs.send(
      JSON.stringify({
        type: 'turn.requested',
        eventId: 'evt-ctx-1',
        turnId: 'turn-ctx-1',
        botId: provisionedAgentId,
        externalId: provisionedAgentId,
        channel: { id: 'ch-ctx', name: 'ops', kind: 'channel', topic: '', replyMode: 'follow_source' },
        threadId: 'thread-ctx-1',
        replyTarget: { channelId: 'ch-ctx', threadId: 'thread-ctx-1', messageId: 'turn-ctx-1' },
        triggerMessage: {
          id: 'm-trig-1',
          senderId: 'u-1',
          senderName: 'whistleryz',
          senderRole: 'human',
          content: 'Audit context tools',
          createdAt: Date.now(),
          attachments: [],
        },
        history: [],
        channelContext: {
          canvas: { content: '# Shared Runbook', revision: 7 },
          pins: [{ id: 'm-pin-1', sender: 'whistleryz', role: 'human', content: 'Always keep DB migrations zero' }],
        },
        outboundApi: {
          endpoint: `${serverUrl}/api/bot/messages`,
          progressEndpoint: `${serverUrl}/api/bot/messages/turn-ctx-1/progress`,
          botId: provisionedAgentId,
          channelId: 'ch-ctx',
          threadId: 'thread-ctx-1',
          placeholderMessageId: 'turn-ctx-1',
        },
      }),
    );

    await until(() => completedTurn, 'turn completion', 15_000);
    if (completedTurn.status !== 'completed') {
      throw new Error(`Expected completed turn, got ${completedTurn.status}: ${completedTurn.content}`);
    }
    expect(completedTurn.status).toBe('completed');

    const captured = JSON.parse(fs.readFileSync(capturedResultsFile, 'utf8'));
    expect(captured.prompt).toContain('<channel_context>');
    expect(captured.prompt).toContain('# Shared Runbook');
    expect(captured.search.results[0].content).toContain('deploy-v2026.12.26-11');
    expect(captured.threads.threads[0].summary).toBe('[Alpha] Fixed missing index');
    expect(captured.pins.pins[0].content).toBe('Always keep DB migrations zero');
    expect(captured.canvas.revision).toBe(7);
    expect(captured.handoff.scheduledForNextTurn).toBe(true);
    expect(captured.handoff.summary).toBe('Checkpoint before phase 2');

    // Wait for post-settlement `onTurnSettled` to persist the handoff checkpoint on disk
    const persisted = await until(
      () => {
        const entry = openSessions(dir).getRawEntry(captured.handoff.bindingKey);
        return entry?.handoff?.summary ? entry : undefined;
      },
      'settled handoff checkpoint persisted',
      5_000,
    );
    expect(persisted.pendingHandoff?.summary).toBe('Checkpoint before phase 2');
    expect(persisted.handoff?.summary).toContain('Context tools verified');

    // Dispatch Turn 2 on the same thread: MUST start fresh session carrying <session_handoff>, then clear pendingHandoff!
    completedTurn = null;
    gatewayWs.send(
      JSON.stringify({
        type: 'turn.requested',
        eventId: 'evt-ctx-2',
        turnId: 'turn-ctx-2',
        botId: provisionedAgentId,
        externalId: provisionedAgentId,
        channel: { id: 'ch-ctx', name: 'ops', kind: 'channel', topic: '', replyMode: 'follow_source' },
        threadId: 'thread-ctx-1',
        replyTarget: { channelId: 'ch-ctx', threadId: 'thread-ctx-1', messageId: 'turn-ctx-2' },
        triggerMessage: {
          id: 'm-trig-2',
          senderId: 'u-1',
          senderName: 'whistleryz',
          senderRole: 'human',
          content: 'Continue phase 2',
          createdAt: Date.now() + 1_000,
          attachments: [],
        },
        history: [],
        outboundApi: {
          endpoint: `${serverUrl}/api/bot/messages`,
          progressEndpoint: `${serverUrl}/api/bot/messages/turn-ctx-2/progress`,
          botId: provisionedAgentId,
          channelId: 'ch-ctx',
          threadId: 'thread-ctx-1',
          placeholderMessageId: 'turn-ctx-2',
        },
      }),
    );
    await until(() => completedTurn, 'turn 2 completion', 15_000);
    expect(completedTurn.status).toBe('completed');
    const turn2Prompt = fs.readFileSync(turn2PromptFile, 'utf8');
    expect(turn2Prompt).toContain('<session_handoff>');
    expect(turn2Prompt).toContain('Checkpoint before phase 2');
    expect(turn2Prompt).toContain('Context tools verified');
    const persistedAfterTurn2 = await until(
      () => {
        const entry = openSessions(dir).getRawEntry(captured.handoff.bindingKey);
        return entry?.session === 'ctx-sess-2' && !entry.pendingHandoff ? entry : undefined;
      },
      'turn 2 session persisted and pendingHandoff cleared',
      5_000,
    );
    expect(persistedAfterTurn2.pendingHandoff).toBeUndefined();
    expect(persistedAfterTurn2.session).toBe('ctx-sess-2');
  } finally {
    await runBub(['stop']).catch(() => {});
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
