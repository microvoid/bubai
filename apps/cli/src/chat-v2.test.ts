import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachmentStoreFilePath, openTurnSendLedger } from '@bubx/bot-adapters/transports/gateway';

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

test('Pillar A & B E2E: bub chat history, bub chat read, bub chat post --kind progress|auxiliary|final, TurnSendLedger fence, and context trace NDJSON', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-chat-v2-e2e-'));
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

  const traceFile = path.join(dir, 'context-trace.ndjson');
  const resultsFile = path.join(dir, 'cli-results.json');
  const finalAsset = path.join(dir, 'delivery.txt');
  fs.writeFileSync(finalAsset, 'FINAL-ASSET-PAYLOAD');

  const claudeBin = path.join(dir, 'claude');
  fs.writeFileSync(
    claudeBin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
const run = (args) => JSON.parse(execFileSync('bub', args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env }).toString('utf8'));
const log = fs.existsSync(${JSON.stringify(resultsFile)})
  ? JSON.parse(fs.readFileSync(${JSON.stringify(resultsFile)}, 'utf8'))
  : { turns: [] };

if (prompt.includes('ROUND-1-EXPLICIT-FINAL')) {
  const historyRes = run(['chat', 'history', '--scope', 'ambient', '--limit', '5', '--before', 'msg-cursor-1', '--json']);
  const threadHistoryRes = run(['chat', 'history', '--thread', '99999999-9999-4999-8999-999999999999', '--limit', '3', '--json']);
  const readRes = run(['chat', 'read', '11111111-1111-4111-8111-111111111111', '--json']);
  let crossChannelReadError = '';
  try {
    execFileSync('bub', ['chat', 'read', '77777777-7777-4777-8777-777777777777', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
  } catch (err) {
    crossChannelReadError = String(err.stderr || err.message || err);
  }
  const progRes = run(['chat', 'post', '--kind', 'progress', '--text', '正在分析历史附件...', '--json']);
  let progFileError = '';
  try {
    execFileSync('bub', ['chat', 'post', '--kind', 'progress', '--text', '不应该带文件', '--file', ${JSON.stringify(finalAsset)}, '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
  } catch (err) {
    progFileError = String(err.stderr || err.message || err);
  }
  let progTopLevelError = '';
  try {
    execFileSync('bub', ['chat', 'post', '--kind', 'progress', '--text', '不应该发到主频道', '--top-level', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
  } catch (err) {
    progTopLevelError = String(err.stderr || err.message || err);
  }
  const auxRes = run(['chat', 'post', '--kind', 'auxiliary', '--reply-to', '11111111-1111-4111-8111-111111111111', '--text', '补充参考说明', '--json']);
  const final1 = run(['chat', 'post', '--kind', 'final', '--text', '这是显式最终答复', '--file', ${JSON.stringify(finalAsset)}, '--json']);
  const final2 = run(['chat', 'post', '--kind', 'final', '--text', '重复发送应被幂等拦截', '--json']);
  let progAfterFinalError = '';
  try {
    execFileSync('bub', ['chat', 'post', '--kind', 'progress', '--text', 'final 后不应允许 progress', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
  } catch (err) {
    progAfterFinalError = String(err.stderr || err.message || err);
  }
  log.turns.push({
    round: 1,
    prompt,
    postToken: process.env.BUBAI_POST_TOKEN,
    ipcSocket: process.env.BUBAI_IPC_SOCKET,
    historyRes,
    threadHistoryRes,
    readRes,
    crossChannelReadError,
    progRes,
    progFileError,
    progTopLevelError,
    auxRes,
    final1,
    final2,
    progAfterFinalError,
  });
  fs.writeFileSync(${JSON.stringify(resultsFile)}, JSON.stringify(log, null, 2));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-v2-1', result: '不应再次自动发送的尾部文本' }));
} else {
  log.turns.push({
    round: 2,
    prompt,
    postToken: process.env.BUBAI_POST_TOKEN,
    ipcSocket: process.env.BUBAI_IPC_SOCKET,
  });
  fs.writeFileSync(${JSON.stringify(resultsFile)}, JSON.stringify(log, null, 2));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-v2-1', result: '第二轮自动结算回复' }));
}
`,
    { mode: 0o700 },
  );

  const botKey = 'bot_chat_v2_key_999';
  const channelId = '22222222-2222-4222-8222-222222222222';
  const otherChannelId = '88888888-8888-4888-8888-888888888888';
  const threadId = '33333333-3333-4333-8333-333333333333';
  const explicitThreadId = '99999999-9999-4999-8999-999999999999';
  const historyMsgId = '11111111-1111-4111-8111-111111111111';
  const crossChannelMsgId = '77777777-7777-4777-8777-777777777777';
  const turn1Id = '44444444-4444-4444-8444-444444444444';
  const turn2Id = '55555555-5555-4555-8555-555555555555';
  const turn3RaceId = '66666666-6666-4666-8666-666666666666';
  const turn4SettledFalseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  const historyQueries: Array<{ pathname: string; search: string }> = [];
  const postedMessages: Array<{ body: any }> = [];
  const progressPosts: Array<{ messageId: string; body: any }> = [];
  let progressStatusOverride: number | null = null;
  const completedTurns: Array<{ messageId: string; body: any }> = [];
  let crossChannelUploadDownloaded = false;
  let completeDelayMsForRace = 0;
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
          provisionedAgentId = body.externalId || 'bot-v2-1';
          return Response.json({
            agent: { id: provisionedAgentId, name: body.name, externalId: body.externalId },
            apiKey: botKey,
          });
        });
      }
      if (url.pathname === `/api/bot/channels/${channelId}/messages` && req.method === 'GET') {
        historyQueries.push({ pathname: url.pathname, search: url.search });
        return Response.json({
          channelId,
          threadId,
          scope: url.searchParams.get('scope') || 'current',
          messages: [
            {
              id: historyMsgId,
              channelId,
              senderId: 'u-alice',
              senderName: 'Alice',
              senderRole: 'human',
              content: '频道背景消息',
              createdAt: 1_700_000_000_000,
            },
          ],
        });
      }
      if (url.pathname === `/api/bot/messages/${historyMsgId}` && req.method === 'GET') {
        return Response.json({
          ok: true,
          message: {
            id: historyMsgId,
            channelId,
            threadId: null,
            replyToId: null,
            senderId: 'u-alice',
            sender: 'Alice',
            role: 'human',
            content: '历史截图说明',
            attachments: [
              {
                id: 'att-hist-1',
                name: 'mockup.txt',
                mimeType: 'text/plain',
                size: 13,
                url: '/api/uploads/att-hist-1-mockup.txt',
              },
            ],
            createdAt: 1_700_000_000_000,
          },
        });
      }
      if (url.pathname === `/api/bot/messages/${crossChannelMsgId}` && req.method === 'GET') {
        return Response.json({
          ok: true,
          message: {
            id: crossChannelMsgId,
            channelId: otherChannelId,
            threadId: null,
            replyToId: null,
            senderId: 'u-bob',
            sender: 'Bob',
            role: 'human',
            content: '其他频道的敏感消息',
            attachments: [
              {
                id: 'att-other-ch',
                name: 'secret.txt',
                mimeType: 'text/plain',
                size: 6,
                url: '/api/uploads/att-other-secret.txt',
              },
            ],
            createdAt: 1_700_000_000_000,
          },
        });
      }
      if (url.pathname === '/api/uploads/att-other-secret.txt' && req.method === 'GET') {
        crossChannelUploadDownloaded = true;
        return new Response('SECRET', { status: 200 });
      }
      if (url.pathname === '/api/uploads/att-hist-1-mockup.txt' && req.method === 'GET') {
        if (req.headers.get('X-Bubai-Turn') !== turn1Id || req.headers.get('X-Bubai-Source') !== historyMsgId) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response('MOCKUP-BINARY', { status: 200 });
      }
      if (url.pathname === '/api/uploads' && req.method === 'POST') {
        return req.formData().then(async (form) => {
          const file = form.get('file') as File;
          return Response.json({
            attachment: {
              id: 'att-out-1',
              name: file.name,
              mimeType: file.type,
              size: file.size,
              url: `/api/uploads/att-out-1-${file.name}`,
            },
          });
        });
      }
      if (url.pathname === '/api/bot/messages' && req.method === 'POST') {
        return req.json().then((body: any) => {
          postedMessages.push({ body });
          return Response.json({
            ok: true,
            message: {
              id: `msg-posted-${postedMessages.length}`,
              channelId: body.channelId,
              threadId: body.threadId ?? null,
              replyToId: body.replyToId ?? null,
              content: body.content,
              attachments: body.attachments ?? [],
              adapterMeta: body.adapterMeta,
            },
          });
        });
      }
      const completeMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/complete$/);
      if (completeMatch && req.method === 'POST') {
        return req.json().then(async (body: any) => {
          const id = decodeURIComponent(completeMatch[1]!);
          if (id === turn3RaceId && completeDelayMsForRace > 0) {
            await Bun.sleep(completeDelayMsForRace);
          }
          completedTurns.push({ messageId: id, body });
          if (id === turn4SettledFalseId) {
            return Response.json({
              ok: true,
              settled: false,
              messageId: id,
              message: {
                id,
                channelId,
                threadId,
                content: '服务端已结算的原消息',
                attachments: [],
              },
            });
          }
          return Response.json({
            ok: true,
            settled: true,
            messageId: id,
            message: {
              id,
              channelId,
              threadId,
              content: body.content,
              attachments: body.attachments ?? [],
              adapterMeta: body.adapterMeta,
            },
          });
        });
      }
      const progressMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/progress$/);
      if (progressMatch && req.method === 'POST') {
        return req.json().then((body: any) => {
          progressPosts.push({ messageId: decodeURIComponent(progressMatch[1]!), body });
          if (progressStatusOverride !== null) {
            return new Response(JSON.stringify({ message: `HTTP ${progressStatusOverride}` }), {
              status: progressStatusOverride,
              headers: { 'content-type': 'application/json' },
            });
          }
          return Response.json({ ok: true, updated: true });
        });
      }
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
              connectionId: 'conn-v2',
              agentIds: (msg.payload?.agents ?? []).map((a: any) => a.id),
            },
          }));
          gatewayWelcomed = true;
        }
      },
    },
  });

  const serverUrl = `http://127.0.0.1:${server.port}`;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: dir + path.delimiter + (process.env.PATH || ''),
    BUBAI_URL: serverUrl,
    BUBAI_TOKEN: 'human-token-v2',
    BUBAI_CONFIG_DIR: dir,
    BUBAI_CONTEXT_TRACE_FILE: traceFile,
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
      '--name', 'V2 Bot',
      '--cwd', dir,
      '--permission', 'full-access',
    ]);
    if (addRes.code !== 0) throw new Error(addRes.err || addRes.out);

    await until(() => Boolean(gatewayWs && gatewayWelcomed && provisionedAgentId), 'gateway connected');
    await Bun.sleep(100);

    // Round 1: Bot invokes history, read, post --kind progress/auxiliary/final (twice)
    gatewayWs.send(JSON.stringify({
      type: 'turn.requested',
      turnId: turn1Id,
      botId: provisionedAgentId,
      externalId: provisionedAgentId,
      channel: { id: channelId, name: 'dev', kind: 'channel', topic: '', replyMode: 'always_thread' },
      threadId,
      replyTarget: { channelId, threadId, messageId: turn1Id },
      triggerMessage: {
        id: 'trig-v2-1',
        senderId: 'u-alice',
        senderName: 'Alice',
        content: 'ROUND-1-EXPLICIT-FINAL',
        attachments: [],
      },
      history: [
        { id: historyMsgId, sender: 'Alice', role: 'human', content: '历史截图说明' },
      ],
    }));

    // Wait for trace line 1 (which runs after gateway onTurnSettled)
    await until(() => {
      if (!fs.existsSync(traceFile)) return false;
      const lines = fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean);
      return lines.length >= 1;
    }, 'round 1 trace written');

    const round1Log = JSON.parse(fs.readFileSync(resultsFile, 'utf8')).turns[0];
    // 1. bub chat history forwarded scope/limit/before AND --thread <id> (default scope=current)
    expect(historyQueries).toHaveLength(2);
    expect(historyQueries[0]!.search).toContain('scope=ambient');
    expect(historyQueries[0]!.search).toContain('limit=5');
    expect(historyQueries[0]!.search).toContain('before=msg-cursor-1');
    expect(historyQueries[1]!.search).toContain(`threadId=${explicitThreadId}`);
    expect(historyQueries[1]!.search).toContain('scope=current');
    expect(historyQueries[1]!.search).toContain('limit=3');
    expect(round1Log.historyRes.messages).toHaveLength(1);

    // 2. bub chat read downloaded attachment to persistent bucket (<index>/<safeName>) AND blocked cross-channel read
    const expectedReadPath = attachmentStoreFilePath(dir, channelId, historyMsgId, 0, 'mockup.txt');
    expect(round1Log.readRes.localAttachments).toEqual([
      { id: 'att-hist-1', name: 'mockup.txt', mimeType: 'text/plain', localPath: expectedReadPath },
    ]);
    expect(path.basename(expectedReadPath)).toBe('mockup.txt');
    expect(fs.readFileSync(expectedReadPath, 'utf8')).toBe('MOCKUP-BINARY');
    expect(round1Log.crossChannelReadError).toContain('Forbidden: message belongs to a different channel');
    expect(crossChannelUploadDownloaded).toBe(false);

    // 3. bub chat post --kind progress routes to /progress track in-place (0 standalone chat bubbles!), rejects --file & --top-level, and rejects progress AFTER final
    expect(round1Log.progRes).toMatchObject({
      ok: true,
      kind: 'progress',
      inPlace: true,
      deliveredVia: 'progress_track',
      messageId: turn1Id,
      message: { id: turn1Id, channelId, threadId, content: '正在分析历史附件...' },
    });
    expect(round1Log.progFileError).toContain(
      'Cannot attach --file with --kind progress; use --kind auxiliary or --kind final to send files.',
    );
    expect(round1Log.progTopLevelError).toContain(
      'Cannot use --top-level with --kind progress; use --kind auxiliary to post a standalone top-level message.',
    );
    expect(round1Log.progAfterFinalError).toContain(
      'Cannot send --kind progress after --kind final has already been published for this turn',
    );
    const ledgerAfterRound1 = openTurnSendLedger(dir).get(turn1Id);
    expect(
      ledgerAfterRound1?.posts.some(
        (p) => p.kind === 'progress' && p.messageId === turn1Id && p.inPlace === true,
      ),
    ).toBe(true);
    expect(
      progressPosts.some(
        (p) =>
          p.messageId === turn1Id &&
          p.body?.progress?.activeLabel === '正在分析历史附件...' &&
          p.body?.progress?.narrative?.some((n: any) => n.kind === 'phase' && n.text === '正在分析历史附件...') &&
          p.body?.progress?.steps?.some((s: any) => s.kind === 'phase' && s.label === '正在分析历史附件...'),
      ),
    ).toBe(true);
    // Only --kind auxiliary posted a standalone chat bubble (zero bubbles for --kind progress!)
    expect(postedMessages).toHaveLength(1);
    expect(postedMessages[0]!.body).toMatchObject({
      standalone: true,
      replyToId: historyMsgId,
      content: '补充参考说明',
      adapterMeta: { messageKind: 'auxiliary' },
    });

    // 4. bub chat post --kind final settled active turn once with adapter+cliId metadata, persisted output file, replayed 2nd call, AND gateway suppressed duplicate completeBotTurn!
    expect(round1Log.final1.replayed).toBe(false);
    expect(round1Log.final1.messageId).toBe(turn1Id);
    expect(round1Log.final2.replayed).toBe(true);
    expect(round1Log.final2.messageId).toBe(turn1Id);
    expect(completedTurns).toHaveLength(1);
    expect(completedTurns[0]!.body).toMatchObject({
      status: 'completed',
      content: '这是显式最终答复',
      adapterMeta: { adapter: 'bubai-cli-direct', cliId: 'claude', messageKind: 'final', explicitFinal: true },
    });
    const expectedOutputPath = attachmentStoreFilePath(dir, channelId, turn1Id, 0, 'delivery.txt');
    expect(fs.readFileSync(expectedOutputPath, 'utf8')).toBe('FINAL-ASSET-PAYLOAD');

    // Round 2: Resume turn in same thread with history containing Round 1 trigger + Round 1 bot reply + new human follow-up
    gatewayWs.send(JSON.stringify({
      type: 'turn.requested',
      turnId: turn2Id,
      botId: provisionedAgentId,
      externalId: provisionedAgentId,
      channel: { id: channelId, name: 'dev', kind: 'channel', topic: '', replyMode: 'always_thread' },
      threadId,
      replyTarget: { channelId, threadId, messageId: turn2Id },
      triggerMessage: {
        id: 'trig-v2-2',
        senderId: 'u-alice',
        senderName: 'Alice',
        content: 'ROUND-2-FOLLOWUP',
        attachments: [],
      },
      history: [
        { id: historyMsgId, sender: 'Alice', role: 'human', content: '历史截图说明' },
        { id: 'trig-v2-1', sender: 'Alice', role: 'human', content: 'ROUND-1-EXPLICIT-FINAL' },
        { id: turn1Id, sender: 'V2 Bot', role: 'agent', content: '这是显式最终答复' },
        { id: 'msg-bob-1', sender: 'Bob', role: 'human', content: 'Bob 的新补充意见' },
      ],
    }));

    await until(() => {
      const lines = fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean);
      return lines.length >= 2;
    }, 'round 2 trace written');

    const allLogs = JSON.parse(fs.readFileSync(resultsFile, 'utf8')).turns;
    const round2Log = allLogs[1];
    const round2Prompt: string = round2Log.prompt;
    // Bot's own Round 1 reply MUST NOT be re-injected on resume, while Bob's new message IS injected!
    expect(round2Prompt).not.toContain('这是显式最终答复');
    expect(round2Prompt).not.toContain('ROUND-1-EXPLICIT-FINAL');
    expect(round2Prompt).toContain('Bob 的新补充意见');
    expect(completedTurns).toHaveLength(2);
    expect(completedTurns[1]!.body.content).toBe('第二轮自动结算回复');

    // 4b. Inactive-turn fallback for --kind progress on auto-settled Round 2 (no ledger final):
    //     calls sdk.sendBotProgress directly, softly tolerates 409, and propagates 500 without ever calling sendBotMessage!
    progressStatusOverride = 409;
    const postTurn409 = await runBub(
      ['chat', 'post', '--kind', 'progress', '--text', '回合已结算后的进度', '--json'],
      { BUBAI_POST_TOKEN: round2Log.postToken, BUBAI_IPC_SOCKET: round2Log.ipcSocket },
    );
    expect(postTurn409.code, postTurn409.err).toBe(0);
    expect(JSON.parse(postTurn409.out)).toMatchObject({
      ok: true,
      kind: 'progress',
      inPlace: true,
      deliveredVia: 'progress_track',
      messageId: turn2Id,
    });
    expect(
      progressPosts.some(
        (p) => p.messageId === turn2Id && p.body?.merge === true && p.body?.progress?.activeLabel === '回合已结算后的进度',
      ),
    ).toBe(true);

    progressStatusOverride = 500;
    const postTurn500 = await runBub(
      ['chat', 'post', '--kind', 'progress', '--text', '服务端错误进度', '--json'],
      { BUBAI_POST_TOKEN: round2Log.postToken, BUBAI_IPC_SOCKET: round2Log.ipcSocket },
    );
    expect(postTurn500.code).not.toBe(0);
    progressStatusOverride = null;
    expect(postedMessages).toHaveLength(1);

    // 4c. Concurrent --kind final calls on the same turnId serialize via per-turnId mutex lock -> only 1 completeBotTurn, 0 sendBotMessage!
    const { loadOrCreatePostSecret, signPostToken } = await import('@bubx/bot-adapters/runtimes/cli');
    const postSecret = loadOrCreatePostSecret(dir);
    const raceToken = signPostToken(postSecret, {
      botId: provisionedAgentId,
      channelId,
      threadId,
      turnId: turn3RaceId,
    });
    completeDelayMsForRace = 250;
    const [raceA, raceB] = await Promise.all([
      runBub(['chat', 'post', '--kind', 'final', '--text', '并发最终回复 A', '--json'], {
        BUBAI_POST_TOKEN: raceToken,
        BUBAI_IPC_SOCKET: round1Log.ipcSocket,
      }),
      runBub(['chat', 'post', '--kind', 'final', '--text', '并发最终回复 B', '--json'], {
        BUBAI_POST_TOKEN: raceToken,
        BUBAI_IPC_SOCKET: round1Log.ipcSocket,
      }),
    ]);
    completeDelayMsForRace = 0;
    expect(raceA.code, raceA.err).toBe(0);
    expect(raceB.code, raceB.err).toBe(0);
    const raceParsed = [JSON.parse(raceA.out), JSON.parse(raceB.out)];
    expect(raceParsed.filter((r) => r.replayed === false)).toHaveLength(1);
    expect(raceParsed.filter((r) => r.replayed === true)).toHaveLength(1);
    expect(completedTurns.filter((c) => c.messageId === turn3RaceId)).toHaveLength(1);
    expect(postedMessages).toHaveLength(1);

    // 4d. completeBotTurn HTTP 200 with settled: false + message reuses server message, returns replayed: true, NEVER falls back to sendBotMessage!
    const settledFalseToken = signPostToken(postSecret, {
      botId: provisionedAgentId,
      channelId,
      threadId,
      turnId: turn4SettledFalseId,
    });
    const settledFalseRes = await runBub(
      ['chat', 'post', '--kind', 'final', '--text', '试图二次结算', '--json'],
      { BUBAI_POST_TOKEN: settledFalseToken, BUBAI_IPC_SOCKET: round1Log.ipcSocket },
    );
    expect(settledFalseRes.code, settledFalseRes.err).toBe(0);
    expect(JSON.parse(settledFalseRes.out)).toMatchObject({
      ok: true,
      kind: 'final',
      replayed: true,
      messageId: turn4SettledFalseId,
      message: { id: turn4SettledFalseId, content: '服务端已结算的原消息' },
    });
    expect(postedMessages).toHaveLength(1);

    // Verify context trace NDJSON audit records (including persistedOutputPaths on ledger-suppressed final!)
    const traceLines = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(traceLines).toHaveLength(2);
    expect(traceLines[0]).toMatchObject({
      botId: provisionedAgentId,
      turnId: turn1Id,
      resume: false,
      outboundMode: 'suppressed_by_ledger',
      suppressedByLedger: true,
      ledgerKind: 'final',
      historyTruncatedCount: 0,
      replyToInHistory: false,
      finalContent: '这是显式最终答复',
      persistedOutputPaths: [expectedOutputPath],
    });
    expect(traceLines[0].historyChars).toBeGreaterThan(0);
    expect(traceLines[1]).toMatchObject({
      botId: provisionedAgentId,
      turnId: turn2Id,
      resume: true,
      outboundMode: 'auto',
      suppressedByLedger: false,
      rawHistoryCount: 4,
      injectedHistoryCount: 1,
      historyTruncatedCount: 0,
      replyToInHistory: false,
      finalContent: '第二轮自动结算回复',
    });
    expect(traceLines[1].historyChars).toBeGreaterThan(0);
  } finally {
    await runBub(['stop']).catch(() => {});
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
