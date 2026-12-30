import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import { TurnLimiter } from '../../core/process/index.js';
import { startDirectBridge } from '../../runtimes/cli/provider.js';
import { isSafeReadOnlyAcpPermissionRequest } from '../../runtimes/cli/adapters/antigravity-acp.js';
import { supportsCliReadOnlySidecar } from '../../runtimes/cli/session-contract.js';
import { openSessions } from '../../runtimes/cli/sessions.js';
import type { CliId } from '../../runtimes/cli/types.js';
import { startRuntimeBridge } from './gateway.js';
import type { LocalRuntimeProvider } from './provider.js';
import {
  buildReadOnlySidecarBindingKey,
  classifyReadOnlySidecarIntent,
  isReadOnlySidecarBindingKey,
  stripReadOnlySidecarPrefix,
} from './read-only-sidecar.js';
import { ThreadTurnCoordinator } from './thread-coordinator.js';
import { openTurnJournal } from './turn-journal.js';

function withTempDir(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-ro-sidecar-'));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeEvent(overrides: {
  turnId: string;
  msgId: string;
  botId?: string;
  channelId?: string;
  threadId?: string;
  senderName?: string;
  senderRole?: 'human' | 'agent';
  content: string;
  history?: BotTurnRequestedEvent['history'];
}): BotTurnRequestedEvent {
  const botId = overrides.botId ?? 'bot-1';
  const channelId = overrides.channelId ?? '11111111-1111-4111-8111-111111111111';
  const threadId = overrides.threadId ?? '22222222-2222-4222-8222-222222222222';
  return {
    eventId: `evt-${overrides.turnId}`,
    type: 'turn.requested',
    botId,
    externalId: botId,
    turnId: overrides.turnId,
    channel: { id: channelId, name: 'eng', kind: 'channel', topic: '', replyMode: 'follow_source' },
    threadId,
    triggerMessage: {
      id: overrides.msgId,
      senderId: overrides.senderRole === 'agent' ? 'bot-other' : 'u-1',
      senderName: overrides.senderName ?? 'alice',
      senderRole: overrides.senderRole ?? 'human',
      content: overrides.content,
      createdAt: Date.now(),
      attachments: [],
    },
    replyTarget: {
      channelId,
      threadId,
      messageId: overrides.turnId,
    },
    history: overrides.history ?? [],
    outboundApi: {
      endpoint: 'http://127.0.0.1/api/bot/messages',
      progressEndpoint: `http://127.0.0.1/api/bot/messages/${overrides.turnId}/progress`,
      botId,
      channelId,
      threadId,
      placeholderMessageId: overrides.turnId,
      asyncPush: true,
    },
  };
}

function startMockGatewayServer() {
  const completions: Array<{ turnId: string; body: Record<string, unknown> }> = [];
  let wsClient: { send: (data: string) => void; close: () => void } | null = null;
  let readyResolve!: () => void;
  const readyPromise = new Promise<void>((r) => {
    readyResolve = r;
  });

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/ws/bot') {
        if (srv.upgrade(req)) return undefined;
        return new Response('upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/bot/turns/followup' && req.method === 'POST') {
        return Response.json(
          {
            ok: true,
            turnId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(Date.now()).slice(-12).padStart(12, '0')}`,
            startedAt: Date.now(),
            history: [],
          },
          { status: 201 },
        );
      }
      const completeMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/complete$/);
      if (completeMatch && req.method === 'POST') {
        const turnId = decodeURIComponent(completeMatch[1]!);
        const body = (await req.json()) as Record<string, unknown>;
        completions.push({ turnId, body });
        return Response.json({ ok: true, settled: true, messageId: turnId, message: null });
      }
      const progressMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/progress$/);
      if (progressMatch && req.method === 'POST') {
        return Response.json({ ok: true });
      }
      const hbMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/heartbeat$/);
      if (hbMatch && req.method === 'POST') {
        return Response.json({ ok: true });
      }
      return new Response('not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        wsClient = ws;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { type: string };
        if (msg.type === 'bot.hello') {
          ws.send(JSON.stringify({ type: 'bot.welcome', payload: { connectionId: 'conn-ro-1', agentIds: ['bot-1'] } }));
          readyResolve();
        } else if (msg.type === 'bot.ping') {
          ws.send(JSON.stringify({ type: 'bot.pong', payload: { ts: Date.now() } }));
        }
      },
      close() {
        wsClient = null;
      },
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    completions,
    sendTurn(event: BotTurnRequestedEvent) {
      if (!wsClient) throw new Error('WS not connected');
      wsClient.send(JSON.stringify(event));
    },
    sendCancel(payload: { botId: string; messageId: string; reason?: string }) {
      if (!wsClient) throw new Error('WS not connected');
      wsClient.send(JSON.stringify({ type: 'bot.turn.cancel', payload }));
    },
    waitForReady: () => readyPromise,
    stop: () => server.stop(true),
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await Bun.sleep(15);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe('Phase 3: Read-Only Sidecar intent classifier & capability matrix (R1, R2)', () => {
  test('R1: accepts pure read-only queries & explicit /ro prefix while strictly rejecting write, steer, control, confirmation, and agent handoffs', () => {
    const allowedQueries = [
      '@bubai-team-leader 现在进度到哪了？',
      '刚才部署到哪一步了？',
      '为什么刚才测试挂了？',
      '刚才改了哪些文件？',
      '解释一下 TurnSettlementService 的工作原理',
      '帮我查一下 git status 和当前分支',
      '帮我看一下这个报错日志是什么意思',
      '再判断一下现在可以了吗？',
      '把报错日志解释一下',
      'what files were changed in Phase 2?',
      'can you explain how liveSteer works?',
      'status of the current build',
      '@bubai-team-leader /ro 查一下线上版本和发布记录',
      '/ask summarize the error above',
      '[只读] 看看 package.json 的版本',
    ];
    for (const text of allowedQueries) {
      const res = classifyReadOnlySidecarIntent(makeEvent({ turnId: 't', msgId: 'm', content: text }));
      expect(res.eligible, `Expected read-only query to be eligible: "${text}" (got ${res.reason})`).toBe(true);
    }

    const rejectedSteerOrWrite = [
      '@bubai-team-leader 改成方案 B',
      '停一下',
      '先别推了，等等',
      '取消刚才的任务',
      '帮我改一下这个 bug',
      '帮我部署一下',
      '直接部署到线上',
      '帮我跑一下单测看看过不过？',
      '顺便把 A 文件也修了',
      '顺便查一下 X 吗？',
      '确认',
      '好的',
      'p3 推进',
      '方案 2',
      'ok',
      '?',
      '这里有个 500 报错',
      '把 PR 合了吧',
      '帮我把代码推上去',
      'https://apps.example.test/app/app_demo01\n\n@bubai-team-leader 参考这里面的对标大客的客户，都可以加进来；\n\n你先查一下，要加哪些，以及怎么加',
      'https://docs.example.test/docx/DemoSpec 帮我看一下这个文档内容',
      '这些大客账号都可以加进来吗，先查一下要加哪些',
      '把新发现的项目纳入监控看板',
      'can you fix that bug too?',
      'please deploy now',
      'stop',
      'actually switch to Redis instead',
      '@bubai-team-leader /ro stop',
      '/ro 取消当前任务',
    ];
    for (const text of rejectedSteerOrWrite) {
      const res = classifyReadOnlySidecarIntent(makeEvent({ turnId: 't', msgId: 'm', content: text }));
      expect(res.eligible, `Expected write/steer message to be REJECTED: "${text}" (got ${res.reason})`).toBe(false);
    }

    // Negative: Agent-to-agent handoffs MUST NEVER route to read-only sidecar
    const agentMsg = makeEvent({
      turnId: 't-ag',
      msgId: 'm-ag',
      senderRole: 'agent',
      senderName: 'bubai-team-test',
      content: '现在测试进度到哪了？',
    });
    expect(classifyReadOnlySidecarIntent(agentMsg)).toMatchObject({
      eligible: false,
      reason: 'agent_sender',
    });

    // Prefix stripping cleans explicit marker (including multi-word & bracketed bot names)
    expect(stripReadOnlySidecarPrefix('@bot /ro 查一下版本')).toMatchObject({
      explicit: true,
      strippedWithoutMentions: '查一下版本',
    });
    expect(stripReadOnlySidecarPrefix('@[LOCAL_XX] Novel Leader /ro 查一下频道历史')).toMatchObject({
      explicit: true,
      strippedWithoutMentions: '查一下频道历史',
    });
    expect(stripReadOnlySidecarPrefix('@Lead Ops Bot /ask summarize status')).toMatchObject({
      explicit: true,
      strippedWithoutMentions: 'summarize status',
    });

    // Kill switch disables classifier cleanly
    const prev = process.env.BUBAI_THREAD_READONLY_SIDECAR;
    process.env.BUBAI_THREAD_READONLY_SIDECAR = '0';
    try {
      expect(
        classifyReadOnlySidecarIntent(makeEvent({ turnId: 't', msgId: 'm', content: '现在进度到哪了？' })),
      ).toMatchObject({ eligible: false, reason: 'disabled' });
    } finally {
      if (prev === undefined) delete process.env.BUBAI_THREAD_READONLY_SIDECAR;
      else process.env.BUBAI_THREAD_READONLY_SIDECAR = prev;
    }
  });

  test('R2: CLI read-only sidecar allowlist only enables CLIs with verified native read-only sandboxing', () => {
    const supported: CliId[] = ['antigravity', 'codex-app', 'codex', 'claude', 'grok'];
    const unsupported: CliId[] = ['pi', 'dsh', 'minimax', 'cursor', 'kimi', 'hermes', 'opencode', 'copilot'];
    for (const id of supported) {
      expect(supportsCliReadOnlySidecar(id), `Expected ${id} to support read-only sidecar`).toBe(true);
    }
    for (const id of unsupported) {
      expect(supportsCliReadOnlySidecar(id), `Expected ${id} NOT to advertise read-only sidecar`).toBe(false);
    }
    const key = buildReadOnlySidecarBindingKey('["https://s","bot-1","ch-1","thr-1"]', 't-2');
    expect(isReadOnlySidecarBindingKey(key)).toBe(true);
    expect(isReadOnlySidecarBindingKey('["https://s","bot-1","ch-1","thr-1"]')).toBe(false);
  });
});

describe('Phase 3: Gateway & Direct CLI real subprocess end-to-end invariants (R2, R3, R5)', () => {
  test('R2 + R3: real Direct CLI subprocess runs read-only sidecar in parallel without touching host session, IPC token, or seenMessageIds, then auto-confluences on T3', withTempDir(async (dir) => {
    const workDir = path.join(dir, 'repo');
    fs.mkdirSync(workDir, { recursive: true });
    const gateFile = path.join(dir, 't1-release.gate');
    const startedFile = path.join(dir, 't1-started.flag');
    const logFile = path.join(dir, 'invocations.jsonl');
    const fakeCodexBin = path.join(dir, 'fake-codex');

    fs.writeFileSync(
      fakeCodexBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const isSidecar = prompt.includes('[只读旁路并行模式]');
const isResume = argv.includes('resume');
const resumeIdx = argv.indexOf('resume');
const resumedSession = resumeIdx >= 0 ? argv[resumeIdx + 1] : null;
const entry = {
  argv,
  isSidecar,
  isResume,
  resumedSession,
  hasPostToken: Boolean(process.env.BUBAI_POST_TOKEN),
  hasIpcSocket: Boolean(process.env.BUBAI_IPC_SOCKET),
  turnId: process.env.BUBAI_TURN_ID || null,
  prompt,
};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
const sessionId = isSidecar ? 'sidecar-ephemeral-sess' : (resumedSession || 'host-main-sess-1');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: sessionId }) + '\\n');

if (!isSidecar && !isResume) {
  fs.writeFileSync(${JSON.stringify(startedFile)}, 'started');
  const wait = () => {
    if (fs.existsSync(${JSON.stringify(gateFile)})) {
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'HOST_WRITE_DONE' } }) + '\\n');
      process.exit(0);
    }
    setTimeout(wait, 15);
  };
  wait();
} else if (isSidecar) {
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'SIDECAR_RO_ANSWER' } }) + '\\n');
  process.exit(0);
} else {
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'HOST_T3_CONFLUENCE_OK' } }) + '\\n');
  process.exit(0);
}
`,
      { mode: 0o700 },
    );

    const mock = startMockGatewayServer();
    const bridge = await startDirectBridge(
      {
        stateDir: dir,
        serverUrl: mock.baseUrl,
        botToken: 'bot_test',
        postSocketPath: path.join(dir, 'post.sock'),
        limiter: new TurnLimiter(4),
      },
      [
        {
          externalId: 'bot-1',
          name: 'Dev Bot',
          cliId: 'codex',
          executable: fakeCodexBin,
          workingDir: workDir,
          permissionMode: 'full-access',
          turnMode: 'parallel',
          concurrency: 4,
        },
      ],
    );

    try {
      await mock.waitForReady();

      // T1: Long-running host write task in thread thr-1
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: '重构鉴权模块并补单测' }));
      await waitUntil(() => fs.existsSync(startedFile));

      // T2: Pure read-only question on the SAME (bot, channel, thr-1) while T1 is blocked!
      mock.sendTurn(
        makeEvent({
          turnId: 't-2',
          msgId: 'm-2',
          content: '现在进度到哪了？刚才改的是哪个模块？',
          history: [
            { id: 'm-1', sender: 'alice', role: 'human', content: '重构鉴权模块并补单测' },
          ],
        }),
      );

      // T2 MUST complete IN PARALLEL BEFORE T1 is even released!
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));
      expect(mock.completions.some((c) => c.turnId === 't-1')).toBe(false);
      const t2Comp = mock.completions.find((c) => c.turnId === 't-2')!;
      expect(t2Comp.body.content).toBe('SIDECAR_RO_ANSWER');
      expect(t2Comp.body.adapterMeta).toMatchObject({
        readOnlySidecar: true,
        sidecarHostTurnId: 't-1',
      });

      // Now release T1 and let host complete
      fs.writeFileSync(gateFile, 'go');
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-1'));
      expect(mock.completions.find((c) => c.turnId === 't-1')?.body.content).toBe('HOST_WRITE_DONE');

      // Verify sessions store was NOT corrupted by T2's ephemeral session or seen IDs
      const sessions = openSessions(dir);
      const mainKey = JSON.stringify([mock.baseUrl, 'bot-1', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']);
      const mainEntry = sessions.getEntry(mainKey);
      expect(mainEntry?.session).toBe('host-main-sess-1');
      expect(mainEntry?.seenMessageIds).toContain('m-1');
      expect(mainEntry?.seenMessageIds).toContain('t-1');
      expect(mainEntry?.seenMessageIds).not.toContain('m-2');
      expect(mainEntry?.seenMessageIds).not.toContain('t-2');

      // T3: Next turn on main thread resumes T1's session AND automatically receives T2's Q&A via seenMessageIds diff!
      mock.sendTurn(
        makeEvent({
          turnId: 't-3',
          msgId: 'm-3',
          content: '基于刚才的进度继续收尾',
          history: [
            { id: 'm-1', sender: 'alice', role: 'human', content: '重构鉴权模块并补单测' },
            { id: 't-1', sender: 'Dev Bot', role: 'agent', content: 'HOST_WRITE_DONE' },
            { id: 'm-2', sender: 'alice', role: 'human', content: '现在进度到哪了？刚才改的是哪个模块？' },
            { id: 't-2', sender: 'Dev Bot', role: 'agent', content: 'SIDECAR_RO_ANSWER' },
          ],
        }),
      );
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-3'));

      const invocations = fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as {
          argv: string[];
          isSidecar: boolean;
          isResume: boolean;
          resumedSession: string | null;
          hasPostToken: boolean;
          hasIpcSocket: boolean;
          turnId: string | null;
          prompt: string;
        });
      expect(invocations).toHaveLength(3);

      const t1Inv = invocations.find((i) => i.turnId === 't-1')!;
      const t2Inv = invocations.find((i) => i.turnId === 't-2')!;
      const t3Inv = invocations.find((i) => i.turnId === 't-3')!;

      // R2: T1 ran full-access with IPC token; T2 ran strictly --sandbox read-only WITHOUT bypass or IPC token!
      expect(t1Inv.argv).toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(t1Inv.hasPostToken).toBe(true);
      expect(t1Inv.hasIpcSocket).toBe(true);

      expect(t2Inv.isSidecar).toBe(true);
      expect(t2Inv.argv).toContain('--sandbox');
      expect(t2Inv.argv).toContain('read-only');
      expect(t2Inv.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(t2Inv.isResume).toBe(false);
      expect(t2Inv.hasPostToken).toBe(false);
      expect(t2Inv.hasIpcSocket).toBe(false);
      expect(t2Inv.prompt).toContain('[只读旁路并行模式]');

      // R3: T3 resumed T1's session (not T2's!) and auto-ingested [m-2, t-2] while omitting already-seen [m-1, t-1]
      expect(t3Inv.isResume).toBe(true);
      expect(t3Inv.resumedSession).toBe('host-main-sess-1');
      expect(t3Inv.prompt).toContain('SIDECAR_RO_ANSWER');
      expect(t3Inv.prompt).toContain('现在进度到哪了？刚才改的是哪个模块？');
      expect(t3Inv.prompt).not.toContain('HOST_WRITE_DONE');
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('R5: enforces per-binding sidecar cap (fallback to steer/coalesce on overflow) and isolates cancelTurn(sidecar) from host', withTempDir(async (dir) => {
    const mock = startMockGatewayServer();
    const t1Started = Promise.withResolvers<void>();
    const t1Gate = Promise.withResolvers<void>();
    const t2Started = Promise.withResolvers<void>();
    const t2Gate = Promise.withResolvers<void>();
    const t3Started = Promise.withResolvers<void>();
    const t3Gate = Promise.withResolvers<void>();
    const steeredTexts: string[] = [];
    const cancelledKeys: string[] = [];

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Pi', cliId: 'pi' }];
      },
      prepareTurn(e) {
        return { stage: 'pi', messageId: e.replyTarget.messageId, agentId: e.botId, bindingKey: 'bind-r5' };
      },
      supportsLiveSteer: () => true,
      supportsReadOnlySidecar: () => true,
      async trySteerTurn(_key, input) {
        steeredTexts.push(input.triggerMessage.content);
        return { accepted: true };
      },
      cancelTurn(key) {
        cancelledKeys.push(key);
        return false; // let gateway abort signal handle cancellation cleanly
      },
      async executeTurn(ctx) {
        const id = ctx.initial.messageId;
        if (id === 't-1') {
          t1Started.resolve();
          await t1Gate.promise;
          return { status: 'completed', content: 'HOST_INTACT' };
        }
        if (id === 't-2') {
          expect(ctx.readOnlySidecar).toBe(true);
          t2Started.resolve();
          await new Promise<void>((resolve, reject) => {
            ctx.signal?.addEventListener('abort', () => reject(ctx.signal?.reason ?? new Error('aborted')), { once: true });
            void t2Gate.promise.then(resolve);
          });
          return { status: 'completed', content: 't2-unreached' };
        }
        if (id === 't-3') {
          expect(ctx.readOnlySidecar).toBe(true);
          t3Started.resolve();
          await t3Gate.promise;
          return { status: 'completed', content: 'SIDECAR_3_OK' };
        }
        return { status: 'completed', content: 'other' };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'ro-sidecar-r5', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(6) },
      provider,
      journal,
    );

    try {
      await mock.waitForReady();
      // Start host T1
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: '重构支付系统' }));
      await t1Started.promise;

      // Start sidecar #1 (T2) and sidecar #2 (T3) up to default cap = 2
      mock.sendTurn(makeEvent({ turnId: 't-2', msgId: 'm-2', content: '现在进度到哪了？' }));
      mock.sendTurn(makeEvent({ turnId: 't-3', msgId: 'm-3', content: '为什么之前超时了？' }));
      await Promise.all([t2Started.promise, t3Started.promise]);

      // 3rd concurrent read-only question (T4) hits cap=2 -> safely falls back to Live Steer!
      mock.sendTurn(makeEvent({ turnId: 't-4', msgId: 'm-4', content: '第三个只读问题到哪了？' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-4'));
      expect(steeredTexts).toEqual(['第三个只读问题到哪了？']);
      expect(mock.completions.find((c) => c.turnId === 't-4')?.body).toMatchObject({
        content: '[[NO_REPLY]]',
        adapterMeta: { absorbedByTurnId: 't-1', absorbMode: 'steer' },
      });

      // Write/steer message (T5) while busy -> NEVER sidecar, goes straight to Live Steer even after cap frees
      mock.sendCancel({ botId: 'bot-1', messageId: 't-2', reason: 'stop sidecar 2' });
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));
      expect(mock.completions.find((c) => c.turnId === 't-2')?.body).toMatchObject({
        status: 'interrupted',
        adapterMeta: { readOnlySidecar: true, sidecarHostTurnId: 't-1' },
      });
      // Only T2's sidecar bindingKey was cancelled; host T1 is untouched!
      expect(cancelledKeys.every((k) => isReadOnlySidecarBindingKey(k))).toBe(true);

      t3Gate.resolve();
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-3'));
      expect(mock.completions.find((c) => c.turnId === 't-3')?.body.content).toBe('SIDECAR_3_OK');

      // Send write-intent message now that sidecar slots are free (0/2) -> still MUST go to Live Steer!
      mock.sendTurn(makeEvent({ turnId: 't-5', msgId: 'm-5', content: '改成方案 B 吧' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-5'));
      expect(steeredTexts).toEqual(['第三个只读问题到哪了？', '改成方案 B 吧']);

      // Release host T1 -> completes cleanly!
      t1Gate.resolve();
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-1'));
      expect(mock.completions.find((c) => c.turnId === 't-1')?.body.content).toBe('HOST_INTACT');
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('ThreadTurnCoordinator sidecar release stays safe when host completes before sidecar finishes', () => {
    const coord = new ThreadTurnCoordinator();
    const key = 'bind-order';
    coord.admit({ bindingKey: key, turnId: 't-1', agentId: 'bot-1', event: makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'work' }) });
    expect(coord.admitReadOnlySidecar({ bindingKey: key, turnId: 't-2', maxSidecars: 1 })).toEqual({
      admitted: true,
      hostTurnId: 't-1',
      activeSidecarCount: 1,
    });
    expect(coord.admitReadOnlySidecar({ bindingKey: key, turnId: 't-3', maxSidecars: 1 })).toEqual({
      admitted: false,
      reason: 'cap_reached',
    });
    // Host completes before T2 finishes
    expect(coord.takeFollowUpOrRelease(key, 't-1')).toBeUndefined();
    expect(coord.isActive(key)).toBe(false);
    // Releasing T2 afterwards does not throw or corrupt state
    coord.releaseReadOnlySidecar('t-2');
    expect(coord.getActiveSidecarCount(key)).toBe(0);
  });

  test('R2 + R5: antigravity ACP read-only sidecar uses --sandbox + plan mode, declines tool auth, and immediately evicts ephemeral child process on completion', withTempDir(async (dir) => {
    const workDir = path.join(dir, 'repo-acp');
    fs.mkdirSync(workDir, { recursive: true });
    const gateFile = path.join(dir, 'acp-host.gate');
    const hostReadyFile = path.join(dir, 'acp-host.ready');
    const acpLogFile = path.join(dir, 'acp-events.jsonl');
    const fakeAgyBin = path.join(dir, 'fake-agy');

    fs.writeFileSync(
      fakeAgyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const argv = process.argv.slice(2);
const log = (obj) => fs.appendFileSync(${JSON.stringify(acpLogFile)}, JSON.stringify({ pid: process.pid, argv, ...obj }) + '\\n');
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let appliedMode = null;
let sidSeq = 0;

process.on('SIGTERM', () => { log({ event: 'sigterm' }); process.exit(0); });
process.stdin.on('end', () => { log({ event: 'stdin_end' }); process.exit(0); });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { protocolVersion: 1, serverInfo: { name: 'fake-agy' } } });
  }
  if (msg.method === 'session/new') {
    sidSeq += 1;
    const sessionId = 'acp-s-' + process.pid + '-' + sidSeq;
    return send({
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          { id: 'mode', options: [{ value: 'plan' }, { value: 'accept-edits' }, { value: 'auto' }] },
        ],
      },
    });
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'mode') appliedMode = msg.params.value;
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt || []).map((p) => p.text || '').join('');
    const isSidecar = text.includes('[只读旁路并行模式]');
    log({
      event: 'prompt',
      isSidecar,
      appliedMode,
      hasPostToken: Boolean(process.env.BUBAI_POST_TOKEN),
      hasIpcSocket: Boolean(process.env.BUBAI_IPC_SOCKET),
    });
    if (!isSidecar) {
      fs.writeFileSync(${JSON.stringify(hostReadyFile)}, String(process.pid));
      const poll = () => {
        if (fs.existsSync(${JSON.stringify(gateFile)})) {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_HOST_DONE' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        setTimeout(poll, 15);
      };
      poll();
    } else {
      // Request a tool permission — in read-only mode antigravity-acp MUST decline it!
      send({
        id: 'perm-ro-1',
        method: 'session/request_permission',
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'tc-write', title: 'Write file' },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      rl.once('line', (permLine) => {
        const permResp = JSON.parse(permLine);
        log({ event: 'perm_response', result: permResp.result });
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_SIDECAR_RO_DONE' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      });
    }
  }
});
`,
      { mode: 0o700 },
    );

    const mock = startMockGatewayServer();
    const bridge = await startDirectBridge(
      {
        stateDir: dir,
        serverUrl: mock.baseUrl,
        botToken: 'bot_test',
        postSocketPath: path.join(dir, 'post.sock'),
        limiter: new TurnLimiter(4),
      },
      [
        {
          externalId: 'bot-1',
          name: 'AGY Bot',
          cliId: 'antigravity',
          executable: fakeAgyBin,
          workingDir: workDir,
          permissionMode: 'full-access',
          turnMode: 'parallel',
          concurrency: 4,
        },
      ],
    );

    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-acp-1', msgId: 'm-acp-1', content: '开发新功能并运行测试' }));
      await waitUntil(() => fs.existsSync(hostReadyFile));

      mock.sendTurn(makeEvent({ turnId: 't-acp-2', msgId: 'm-acp-2', content: '现在进度到哪了？' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-acp-2'));
      expect(mock.completions.find((c) => c.turnId === 't-acp-2')?.body.content).toBe('ACP_SIDECAR_RO_DONE');

      // Wait briefly for immediate pool eviction to close the ephemeral sidecar process
      await waitUntil(() => {
        const lines = fs.existsSync(acpLogFile) ? fs.readFileSync(acpLogFile, 'utf8').trim().split('\n') : [];
        const events = lines.filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
        const sidecarPrompt = events.find((e) => e.event === 'prompt' && e.isSidecar);
        if (!sidecarPrompt) return false;
        return events.some((e) => e.pid === sidecarPrompt.pid && (e.event === 'sigterm' || e.event === 'stdin_end'));
      });

      const events = fs
        .readFileSync(acpLogFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, any>);
      const hostPrompt = events.find((e) => e.event === 'prompt' && !e.isSidecar)!;
      const sidecarPrompt = events.find((e) => e.event === 'prompt' && e.isSidecar)!;
      const permResp = events.find((e) => e.event === 'perm_response')!;

      expect(hostPrompt.argv).toContain('--dangerously-skip-permissions');
      expect(hostPrompt.appliedMode).toBe('auto');
      expect(hostPrompt.hasPostToken).toBe(true);

      expect(sidecarPrompt.argv).toContain('--sandbox');
      expect(sidecarPrompt.argv).not.toContain('--dangerously-skip-permissions');
      expect(sidecarPrompt.appliedMode).toBe('plan');
      expect(sidecarPrompt.hasPostToken).toBe(false);
      expect(sidecarPrompt.hasIpcSocket).toBe(false);
      expect(permResp.result?.outcome?.optionId).toBe('reject_once');

      // Release host turn -> completes cleanly on its warm ACP process!
      fs.writeFileSync(gateFile, 'go');
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-acp-1'));
      expect(mock.completions.find((c) => c.turnId === 't-acp-1')?.body.content).toBe('ACP_HOST_DONE');
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('R6: isSafeReadOnlyAcpPermissionRequest allows safe skill/git reads while strictly blocking secrets, outside files, writes, and shell commands', withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const workDir = path.join(fakeHome, 'projects', 'demo-repo');
    const skillDir = path.join(fakeHome, '.agents', 'skills', 'lark-apps');
    const externalSkillTarget = path.join(fakeHome, '.local', 'share', 'cadk', 'skills', 'demo-skill');
    const sshDir = path.join(fakeHome, '.ssh');
    const bubaiDir = path.join(fakeHome, '.bubai-dev');
    const docsDir = path.join(fakeHome, 'Documents');
    fs.mkdirSync(path.join(workDir, '.git'), { recursive: true });
    fs.mkdirSync(skillDir, { recursive: true });
    fs.mkdirSync(externalSkillTarget, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(bubaiDir, { recursive: true });
    fs.mkdirSync(docsDir, { recursive: true });

    const skillFile = path.join(skillDir, 'SKILL.md');
    const gitPackedRefs = path.join(workDir, '.git', 'packed-refs');
    const symlinkSkillTarget = path.join(externalSkillTarget, 'SKILL.md');
    const symlinkSkill = path.join(fakeHome, '.agents', 'skills', 'cadk-demo');
    const sshKey = path.join(sshDir, 'id_rsa');
    const evilSymlink = path.join(skillDir, 'evil-link.md');
    const bubaiCfg = path.join(bubaiDir, 'config.json');
    const dotEnv = path.join(workDir, '.env');
    const dotEnvDevbox = path.join(workDir, '.env.devbox');
    const dotEnvExample = path.join(workDir, '.env.example');
    const outsideDoc = path.join(docsDir, 'private.txt');

    fs.writeFileSync(skillFile, '# lark-apps skill');
    fs.writeFileSync(gitPackedRefs, '# pack-refs');
    fs.writeFileSync(symlinkSkillTarget, '# symlinked skill');
    fs.symlinkSync(externalSkillTarget, symlinkSkill);
    fs.writeFileSync(sshKey, 'PRIVATE KEY');
    fs.symlinkSync(sshKey, evilSymlink);
    fs.writeFileSync(bubaiCfg, '{"token":"secret"}');
    fs.writeFileSync(dotEnv, 'SECRET=1');
    fs.writeFileSync(dotEnvDevbox, 'SECRET=2');
    fs.writeFileSync(dotEnvExample, 'EXAMPLE=1');
    fs.writeFileSync(outsideDoc, 'private');

    // Allowed safe reads
    expect(
      isSafeReadOnlyAcpPermissionRequest(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            title: 'File ../../../.agents/skills/lark-apps/SKILL.md',
            args: { Path: skillFile },
            locations: [{ path: skillFile }],
          },
        },
        workDir,
        fakeHome,
      ),
    ).toBe(true);

    expect(
      isSafeReadOnlyAcpPermissionRequest(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            title: 'File .git/packed-refs',
            args: { Path: gitPackedRefs },
          },
        },
        workDir,
        fakeHome,
      ),
    ).toBe(true);

    expect(
      isSafeReadOnlyAcpPermissionRequest(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            title: 'File cadk-demo/SKILL.md',
            args: { Path: path.join(symlinkSkill, 'SKILL.md') },
          },
        },
        workDir,
        fakeHome,
      ),
    ).toBe(true);

    expect(
      isSafeReadOnlyAcpPermissionRequest(
        {
          toolCall: {
            name: 'read_file',
            kind: 'read',
            args: { Path: dotEnvExample },
          },
        },
        workDir,
        fakeHome,
      ),
    ).toBe(true);

    // Denied: secrets, credentials, symlink escape, outside docs, shell commands, writes
    const deniedCases = [
      { toolCall: { name: 'read_file', kind: 'read', args: { Path: sshKey } } },
      { toolCall: { name: 'read_file', kind: 'read', args: { Path: evilSymlink } } },
      { toolCall: { name: 'read_file', kind: 'read', args: { Path: bubaiCfg } } },
      { toolCall: { name: 'read_file', kind: 'read', args: { Path: dotEnv } } },
      { toolCall: { name: 'read_file', kind: 'read', args: { Path: dotEnvDevbox } } },
      { toolCall: { name: 'read_file', kind: 'read', args: { Path: outsideDoc } } },
      { toolCall: { name: 'run_command', kind: 'execute', title: 'bub chat history --scope channel --limit 10', args: { CommandLine: 'bub chat history --scope channel --limit 10' } } },
      { toolCall: { name: 'write_file', kind: 'edit', args: { Path: path.join(workDir, 'a.ts') } } },
      { toolCall: { toolCallId: 'tc-write', title: 'Write file' } },
    ];
    for (const req of deniedCases) {
      expect(
        isSafeReadOnlyAcpPermissionRequest(req, workDir, fakeHome),
        `Expected permission request to be DENIED: ${JSON.stringify(req)}`,
      ).toBe(false);
    }
  }));

  test('R7: Antigravity ACP read-only sidecar allows safe skill read, denies shell command, and auto-falls back to host session without failing when ACP returns empty reply', withTempDir(async (dir) => {
    const workDir = path.join(dir, 'repo');
    fs.mkdirSync(path.join(workDir, '.git'), { recursive: true });
    const packedRefs = path.join(workDir, '.git', 'packed-refs');
    fs.writeFileSync(packedRefs, '# pack-refs');
    const gateFile = path.join(dir, 'host.gate');
    const hostReadyFile = path.join(dir, 'host.ready');
    const acpLogFile = path.join(dir, 'acp-fallback.jsonl');
    const fakeAgyBin = path.join(dir, 'fake-agy-fallback');

    fs.writeFileSync(
      fakeAgyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const argv = process.argv.slice(2);
const log = (obj) => fs.appendFileSync(${JSON.stringify(acpLogFile)}, JSON.stringify({ pid: process.pid, argv, ...obj }) + '\\n');
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sidSeq = 0;
let pendingPerm = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (pendingPerm && msg.id === pendingPerm.id) {
    const cb = pendingPerm.cb;
    pendingPerm = null;
    return cb(msg.result);
  }
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { protocolVersion: 1, serverInfo: { name: 'fake-agy-fallback' } } });
  }
  if (msg.method === 'session/new') {
    sidSeq += 1;
    return send({
      id: msg.id,
      result: {
        sessionId: 'acp-fb-' + process.pid + '-' + sidSeq,
        configOptions: [{ id: 'mode', options: [{ value: 'plan' }, { value: 'auto' }] }],
      },
    });
  }
  if (msg.method === 'session/set_config_option') {
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt || []).map((p) => p.text || '').join('');
    const isSidecar = text.includes('[只读旁路并行模式]');
    log({ event: 'prompt', isSidecar, text: text.slice(0, 200) });
    if (!isSidecar && text.includes('HOST_SLOW_TASK')) {
      fs.writeFileSync(${JSON.stringify(hostReadyFile)}, String(process.pid));
      const poll = () => {
        if (fs.existsSync(${JSON.stringify(gateFile)})) {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOST_MAIN_DONE' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        setTimeout(poll, 15);
      };
      poll();
    } else if (isSidecar && text.includes('SAFE_READ_ONLY')) {
      pendingPerm = {
        id: 'perm-safe-read',
        cb: (res) => {
          log({ event: 'safe_read_perm', res });
          const allowed = res?.outcome?.optionId === 'allow';
          if (allowed) {
            send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SIDECAR_SAFE_READ_OK' } } } });
          }
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        },
      };
      send({
        id: 'perm-safe-read',
        method: 'session/request_permission',
        params: {
          sessionId: msg.params.sessionId,
          toolCall: {
            toolCallId: 'tc-safe-read',
            name: 'read_file',
            kind: 'read',
            title: 'File .git/packed-refs',
            args: { Path: ${JSON.stringify(packedRefs)} },
            locations: [{ path: ${JSON.stringify(packedRefs)} }],
          },
          options: [
            { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
          ],
        },
      });
    } else if (isSidecar && text.includes('NEEDS_SHELL_CMD')) {
      pendingPerm = {
        id: 'perm-shell-denied',
        cb: (res) => {
          log({ event: 'shell_perm', res });
          // Reproduce real agy acp behavior: return end_turn with NO text chunks after denial!
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        },
      };
      send({
        id: 'perm-shell-denied',
        method: 'session/request_permission',
        params: {
          sessionId: msg.params.sessionId,
          toolCall: {
            toolCallId: 'tc-shell',
            name: 'run_command',
            kind: 'execute',
            title: 'bub chat history --scope channel --limit 10',
            args: { CommandLine: 'bub chat history --scope channel --limit 10' },
          },
          options: [
            { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
          ],
        },
      });
    } else {
      // Host fallback / steered / coalesced turn succeeds with full-access!
      send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOST_FALLBACK_COMPLETED' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    }
  }
});
`,
      { mode: 0o700 },
    );

    const mock = startMockGatewayServer();
    const bridge = await startDirectBridge(
      {
        stateDir: dir,
        serverUrl: mock.baseUrl,
        botToken: 'bot_test',
        postSocketPath: path.join(dir, 'post.sock'),
        limiter: new TurnLimiter(4),
      },
      [
        {
          externalId: 'bot-1',
          name: 'AGY Bot',
          cliId: 'antigravity',
          executable: fakeAgyBin,
          workingDir: workDir,
          permissionMode: 'full-access',
          turnMode: 'parallel',
          concurrency: 4,
        },
      ],
    );

    try {
      await mock.waitForReady();
      // Start host turn
      mock.sendTurn(makeEvent({ turnId: 't-host', msgId: 'm-host', content: 'HOST_SLOW_TASK 执行后台分析' }));
      await waitUntil(() => fs.existsSync(hostReadyFile));

      // 1) Sidecar safe read succeeds immediately in parallel
      mock.sendTurn(makeEvent({ turnId: 't-safe-ro', msgId: 'm-safe-ro', content: 'SAFE_READ_ONLY 查一下分支状态？' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-safe-ro'));
      expect(mock.completions.find((c) => c.turnId === 't-safe-ro')?.body.content).toBe('SIDECAR_SAFE_READ_OK');

      // 2) Sidecar hits shell command denial -> does NOT settle failed! Falls back to host turn (live-steer / coalesce)
      mock.sendTurn(makeEvent({ turnId: 't-shell-ro', msgId: 'm-shell-ro', content: '/ro NEEDS_SHELL_CMD 查一下频道历史' }));
      await waitUntil(() => {
        if (!fs.existsSync(acpLogFile)) return false;
        const lines = fs.readFileSync(acpLogFile, 'utf8').trim().split('\n').filter(Boolean);
        return lines.some((l) => l.includes('"shell_perm"'));
      });

      // Release host turn -> both host & fallback turn settle cleanly with ZERO failed status!
      fs.writeFileSync(gateFile, 'go');
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-host'));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-shell-ro'));

      const shellTurnCompletion = mock.completions.find((c) => c.turnId === 't-shell-ro')!;
      expect(shellTurnCompletion.body.status).toBe('completed');
      expect(String(shellTurnCompletion.body.content)).not.toContain('Antigravity ACP returned no final reply');

      const events = fs
        .readFileSync(acpLogFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, any>);
      expect(events.find((e) => e.event === 'safe_read_perm')?.res?.outcome?.optionId).toBe('allow');
      expect(events.find((e) => e.event === 'shell_perm')?.res?.outcome?.optionId).toBe('deny');
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));
});
