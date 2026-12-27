import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotTurnAttachment, BotTurnRequestedEvent } from '@bubai/chat-client';
import { TurnLimiter } from '../../core/process/index.js';
import { startRuntimeBridge } from './gateway.js';
import type { CoalescedTurnItem, LocalRuntimeProvider, SteerTurnInput } from './provider.js';
import { ThreadTurnCoordinator } from './thread-coordinator.js';
import { coalescedInboxMessageId, openTurnJournal } from './turn-journal.js';
import { openTurnSendLedger } from './turn-send-ledger.js';

function withTempDir(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-thread-coord-'));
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
  content: string;
  attachments?: BotTurnAttachment[];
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
      senderId: 'u-1',
      senderName: overrides.senderName ?? 'alice',
      senderRole: 'human',
      content: overrides.content,
      createdAt: Date.now(),
      attachments: overrides.attachments ?? [],
    },
    replyTarget: {
      channelId,
      threadId,
      messageId: overrides.turnId,
    },
    history: [],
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

interface MockGatewayServer {
  baseUrl: string;
  completions: Array<{ turnId: string; body: Record<string, unknown> }>;
  progressEvents: Array<{ turnId: string; snapshot: Record<string, unknown> }>;
  followupRequests: Array<Record<string, unknown>>;
  standalonePosts: Array<Record<string, unknown>>;
  attachmentDownloads: Array<{ turnId: string | null; sourceId: string | null; url: string }>;
  sendTurn(event: BotTurnRequestedEvent): void;
  sendCancel(payload: { botId: string; messageId: string; reason?: string; requestedBy?: string }): void;
  waitForReady(): Promise<void>;
  stop(): void;
}

function startMockGatewayServer(opts?: {
  followupStatus?: number;
  followupFailuresBeforeOk?: number;
  followupResponseOverride?: Record<string, unknown>;
  filesByUrl?: Record<string, string>;
}): MockGatewayServer & { forceDisconnect(): void; getWelcomeCount(): number } {
  const completions: Array<{ turnId: string; body: Record<string, unknown> }> = [];
  const progressEvents: Array<{ turnId: string; snapshot: Record<string, unknown> }> = [];
  const followupRequests: Array<Record<string, unknown>> = [];
  const standalonePosts: Array<Record<string, unknown>> = [];
  const attachmentDownloads: Array<{ turnId: string | null; sourceId: string | null; url: string }> = [];
  let wsClient: { send: (data: string) => void; close: () => void } | null = null;
  let readyResolve!: () => void;
  let readyPromise = new Promise<void>((r) => {
    readyResolve = r;
  });
  let followupSeq = 0;
  let welcomeCount = 0;
  let remainingFollowupFails = opts?.followupFailuresBeforeOk ?? 0;

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/ws/bot') {
        if (srv.upgrade(req)) return undefined;
        return new Response('upgrade failed', { status: 400 });
      }
      if (url.pathname.startsWith('/api/uploads/')) {
        const turnId = req.headers.get('x-bubai-turn');
        const sourceId = req.headers.get('x-bubai-source');
        attachmentDownloads.push({ turnId, sourceId, url: url.pathname });
        const payload = opts?.filesByUrl?.[url.pathname] ?? `file-content:${url.pathname}`;
        return new Response(payload, { headers: { 'Content-Type': 'application/octet-stream' } });
      }
      if (url.pathname === '/api/bot/turns/followup' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        followupRequests.push(body);
        if (remainingFollowupFails > 0) {
          remainingFollowupFails -= 1;
          return Response.json({ error: 'Temporary 503' }, { status: 503 });
        }
        if (opts?.followupStatus && opts.followupStatus !== 201) {
          return Response.json({ error: 'Not implemented' }, { status: opts.followupStatus });
        }
        if (opts?.followupResponseOverride) {
          return Response.json(opts.followupResponseOverride, { status: 201 });
        }
        followupSeq += 1;
        return Response.json(
          {
            ok: true,
            turnId: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${followupSeq}`,
            startedAt: Date.now(),
            history: [],
          },
          { status: 201 },
        );
      }
      if (url.pathname === '/api/bot/messages' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        standalonePosts.push(body);
        return Response.json({ ok: true, message: { id: `standalone-${standalonePosts.length}` } }, { status: 201 });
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
        const turnId = decodeURIComponent(progressMatch[1]!);
        const body = (await req.json()) as Record<string, unknown>;
        if (body.progress && typeof body.progress === 'object') {
          progressEvents.push({ turnId, snapshot: body.progress as Record<string, unknown> });
        }
        return Response.json({ ok: true, updated: true });
      }
      const historyMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/history$/);
      if (historyMatch && req.method === 'GET') {
        return Response.json({ ok: true, history: [] });
      }
      return Response.json({ error: `Unhandled ${req.method} ${url.pathname}` }, { status: 404 });
    },
    websocket: {
      open(ws) {
        wsClient = ws;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { type?: string; payload?: Record<string, unknown> };
        if (msg.type === 'bot.hello') {
          welcomeCount += 1;
          const agents = Array.isArray(msg.payload?.agents)
            ? (msg.payload.agents as Array<{ id: string }>).map((a) => a.id)
            : ['bot-1'];
          ws.send(
            JSON.stringify({
              type: 'bot.welcome',
              payload: { connectionId: `conn-${welcomeCount}`, agentIds: agents },
            }),
          );
          readyResolve();
        } else if (msg.type === 'bot.turn.progress') {
          const payload = msg.payload as { messageId?: string; progress?: Record<string, unknown> } | undefined;
          if (payload?.messageId && payload.progress) {
            progressEvents.push({ turnId: payload.messageId, snapshot: payload.progress });
          }
        }
      },
      close() {
        wsClient = null;
        readyPromise = new Promise<void>((r) => {
          readyResolve = r;
        });
      },
    },
  });

  return {
    baseUrl: server.url.origin,
    completions,
    progressEvents,
    followupRequests,
    standalonePosts,
    attachmentDownloads,
    sendTurn(event) {
      if (!wsClient) throw new Error('WS client not connected');
      wsClient.send(JSON.stringify(event));
    },
    sendCancel(payload: { botId: string; messageId: string; reason?: string; requestedBy?: string }) {
      if (!wsClient) throw new Error('WS client not connected');
      wsClient.send(JSON.stringify({ type: 'bot.turn.cancel', payload }));
    },
    forceDisconnect() {
      wsClient?.close();
    },
    getWelcomeCount() {
      return welcomeCount;
    },
    waitForReady: () => readyPromise,
    stop: () => server.stop(true),
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('ThreadTurnCoordinator + startRuntimeBridge end-to-end (Steer, Coalesce, N1..N5)', () => {
  test('Scenario 1: Live Steer downloads attachments before absorbing T2, updates host card, and records steeredTriggerMessageIds (0 queued cards)', withTempDir(async (dir) => {
    const mock = startMockGatewayServer({
      filesByUrl: { '/api/uploads/att-diag-diag.txt': 'stack trace line 42' },
    });
    const t1Gate = Promise.withResolvers<void>();
    const t1Started = Promise.withResolvers<void>();
    const steeredInputs: SteerTurnInput[] = [];
    const settledInfos: Array<{ turnId: string; steeredIds?: string[] }> = [];
    let executeCount = 0;

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Pi Bot', cliId: 'pi' }];
      },
      prepareTurn(event) {
        return {
          stage: 'pi',
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: JSON.stringify(['test', event.botId, event.channel.id, event.threadId ?? '']),
        };
      },
      supportsLiveSteer: () => true,
      async trySteerTurn(_key, input) {
        steeredInputs.push(input);
        return { accepted: true };
      },
      async executeTurn(ctx) {
        executeCount += 1;
        t1Started.resolve();
        await t1Gate.promise;
        return { status: 'completed', content: `done:${ctx.event?.triggerMessage.content}+steered=${steeredInputs.length}` };
      },
      onTurnSettled(info) {
        settledInfos.push({
          turnId: info.turn.messageId,
          steeredIds: info.steeredTriggerMessageIds,
        });
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'pi-steer-test', dir);
    const bridge = await startRuntimeBridge(
      {
        stateDir: dir,
        serverUrl: mock.baseUrl,
        botToken: 'bot_test_token',
        limiter: new TurnLimiter(4),
      },
      provider,
      journal,
    );

    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'start investigation' }));
      await t1Started.promise;

      mock.sendTurn(
        makeEvent({
          turnId: 't-2',
          msgId: 'm-2',
          senderName: 'bob',
          content: 'also check this stack trace',
          attachments: [
            {
              id: 'att-diag',
              name: 'diag.txt',
              mimeType: 'text/plain',
              size: Buffer.byteLength('stack trace line 42'),
              url: '/api/uploads/att-diag-diag.txt',
            },
          ],
        }),
      );

      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));

      // 1. Attachment downloaded BEFORE absorbing T2 while T2 still held server permissions.
      expect(mock.attachmentDownloads).toHaveLength(1);
      expect(mock.attachmentDownloads[0]!.turnId).toBe('t-2');
      expect(steeredInputs).toHaveLength(1);
      expect(steeredInputs[0]!.localInputPaths).toHaveLength(1);
      expect(fs.readFileSync(steeredInputs[0]!.localInputPaths[0]!, 'utf8')).toBe('stack trace line 42');

      // 2. T2 silently absorbed with NO_REPLY_SENTINEL and absorbedByTurnId: 't-1'
      const t2Completion = mock.completions.find((c) => c.turnId === 't-2')!;
      expect(t2Completion.body).toMatchObject({
        status: 'completed',
        content: '[[NO_REPLY]]',
        adapterMeta: { absorbedByTurnId: 't-1', absorbMode: 'steer' },
      });

      // Release T1 and confirm single LLM run, zero follow-ups, and seen tracking.
      t1Gate.resolve();
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-1'));
      await Bun.sleep(40);

      expect(executeCount).toBe(1);
      expect(mock.followupRequests).toHaveLength(0);
      expect(settledInfos).toEqual([{ turnId: 't-1', steeredIds: ['m-2'] }]);
      expect(mock.completions.find((c) => c.turnId === 't-1')?.body.adapterMeta).toMatchObject({
        steeredTriggerMessageIds: ['m-2'],
      });
      expect(mock.progressEvents.some((p) => p.turnId === 't-1' && JSON.stringify(p.snapshot).includes('已实时注入'))).toBe(true);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Scenario 2 + N2: Oneshot CLI Single-Inbox Coalesce absorbs T2/T3/T4 with 0 queued cards, preserves all multi-message attachments, and runs exactly 1 merged follow-up', withTempDir(async (dir) => {
    const mock = startMockGatewayServer({
      filesByUrl: {
        '/api/uploads/att-shot-shot.png': 'PNGDATA-SHOT',
        '/api/uploads/att-log-logs.tar.gz': 'GZIPDATA-LOGS',
      },
    });
    const t1Gate = Promise.withResolvers<void>();
    const t1Started = Promise.withResolvers<void>();
    const executedTurns: Array<{
      turnId: string;
      inputs: string[];
      coalesced?: readonly CoalescedTurnItem[];
    }> = [];
    const settledCoalescedIds: string[][] = [];

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Agy Bot', cliId: 'antigravity' }];
      },
      prepareTurn(event) {
        return {
          stage: 'direct',
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: JSON.stringify(['test', event.botId, event.channel.id, event.threadId ?? '']),
        };
      },
      supportsLiveSteer: () => false,
      async executeTurn(ctx) {
        executedTurns.push({
          turnId: ctx.initial.messageId,
          inputs: [...(ctx.files?.inputs ?? [])],
          coalesced: ctx.coalescedItems,
        });
        if (ctx.initial.messageId === 't-1') {
          t1Started.resolve();
          await t1Gate.promise;
        }
        return { status: 'completed', content: `reply:${ctx.initial.messageId}` };
      },
      onTurnSettled(info) {
        if (info.coalescedTriggerMessageIds?.length) {
          settledCoalescedIds.push(info.coalescedTriggerMessageIds);
        }
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'direct-coalesce-test', dir);
    const bridge = await startRuntimeBridge(
      {
        stateDir: dir,
        serverUrl: mock.baseUrl,
        botToken: 'bot_test_token',
        limiter: new TurnLimiter(4),
      },
      provider,
      journal,
    );

    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'run full build' }));
      await t1Started.promise;

      // 3 colliding messages arrive while T1 is running (T2 has screenshot, T3 has logs, T4 is plain text)
      mock.sendTurn(
        makeEvent({
          turnId: 't-2',
          msgId: 'm-2',
          senderName: 'alice',
          content: 'here is screenshot',
          attachments: [
            {
              id: 'att-shot',
              name: 'shot.png',
              mimeType: 'image/png',
              size: Buffer.byteLength('PNGDATA-SHOT'),
              url: '/api/uploads/att-shot-shot.png',
            },
          ],
        }),
      );
      mock.sendTurn(
        makeEvent({
          turnId: 't-3',
          msgId: 'm-3',
          senderName: 'bob',
          content: 'and server logs',
          attachments: [
            {
              id: 'att-log',
              name: 'logs.tar.gz',
              mimeType: 'application/gzip',
              size: Buffer.byteLength('GZIPDATA-LOGS'),
              url: '/api/uploads/att-log-logs.tar.gz',
            },
          ],
        }),
      );
      mock.sendTurn(makeEvent({ turnId: 't-4', msgId: 'm-4', senderName: 'carol', content: 'prioritize p0' }));

      await waitUntil(
        () =>
          mock.completions.some((c) => c.turnId === 't-2') &&
          mock.completions.some((c) => c.turnId === 't-3') &&
          mock.completions.some((c) => c.turnId === 't-4'),
      );

      // Zero queued cards emitted; all 3 absorbed cleanly with durable journal entry written.
      expect(mock.progressEvents.some((p) => JSON.stringify(p.snapshot).includes('排队中'))).toBe(false);
      for (const absorbedId of ['t-2', 't-3', 't-4']) {
        expect(mock.completions.find((c) => c.turnId === absorbedId)?.body).toMatchObject({
          status: 'completed',
          content: '[[NO_REPLY]]',
          adapterMeta: { absorbedByTurnId: 't-1', absorbMode: 'coalesce' },
        });
      }
      const inboxEntries = journal.list().filter((t) => t.stage === 'coalesced_inbox');
      expect(inboxEntries).toHaveLength(1);
      expect(inboxEntries[0]!.stage === 'coalesced_inbox' && inboxEntries[0]!.items.map((i) => i.triggerMessage.id)).toEqual([
        'm-2',
        'm-3',
        'm-4',
      ]);

      // Finish T1 -> exactly 1 merged follow-up turn runs with BOTH persisted attachments reused from disk!
      const downloadsBeforeFollowup = mock.attachmentDownloads.length;
      t1Gate.resolve();
      await waitUntil(() => executedTurns.length === 2 && mock.completions.some((c) => c.turnId === executedTurns[1]!.turnId));

      expect(mock.followupRequests).toHaveLength(1);
      expect(mock.followupRequests[0]).toMatchObject({
        botId: 'bot-1',
        parentTurnId: 't-1',
        triggerMessageIds: ['m-2', 'm-3', 'm-4'],
        absorbedTurnIds: ['t-2', 't-3', 't-4'],
      });
      // Zero extra HTTP attachment downloads during follow-up (reused directly from persistent store)
      expect(mock.attachmentDownloads.length).toBe(downloadsBeforeFollowup);
      const followupExec = executedTurns[1]!;
      expect(followupExec.coalesced?.map((i) => i.triggerMessage.id)).toEqual(['m-2', 'm-3', 'm-4']);
      expect(followupExec.inputs).toHaveLength(2);
      expect(fs.readFileSync(followupExec.inputs[0]!, 'utf8')).toBe('PNGDATA-SHOT');
      expect(fs.readFileSync(followupExec.inputs[1]!, 'utf8')).toBe('GZIPDATA-LOGS');
      expect(settledCoalescedIds).toEqual([['m-2', 'm-3', 'm-4']]);
      expect(journal.list().filter((t) => t.stage === 'coalesced_inbox')).toHaveLength(0);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Negative N1: Steer closing millisecond race atomically recovers unconsumed steered turn into follow-up (0 lost messages)', withTempDir(async (dir) => {
    const mock = startMockGatewayServer();
    const t1Gate = Promise.withResolvers<void>();
    const t1Started = Promise.withResolvers<void>();
    const executedCoalesced: string[][] = [];
    let unconsumedForT1: string[] = [];

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Pi Race Bot', cliId: 'pi' }];
      },
      prepareTurn(event) {
        return {
          stage: 'pi',
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: JSON.stringify(['test', event.botId, event.channel.id, event.threadId ?? '']),
        };
      },
      supportsLiveSteer: () => true,
      async trySteerTurn(_key, input) {
        // Simulate race: steer accepted into queue, but agent finishes before consuming it!
        unconsumedForT1.push(input.turnId);
        return { accepted: true };
      },
      drainUnconsumedSteers() {
        const out = [...unconsumedForT1];
        unconsumedForT1 = [];
        return out;
      },
      async executeTurn(ctx) {
        if (ctx.initial.messageId === 't-1') {
          t1Started.resolve();
          await t1Gate.promise;
        } else {
          executedCoalesced.push((ctx.coalescedItems ?? []).map((i) => i.triggerMessage.id));
        }
        return { status: 'completed', content: `ok:${ctx.initial.messageId}` };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'n1-race-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'first' }));
      await t1Started.promise;

      mock.sendTurn(makeEvent({ turnId: 't-2', msgId: 'm-2', content: 'arrived during last millisecond' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));

      t1Gate.resolve();
      await waitUntil(() => executedCoalesced.length === 1);
      expect(executedCoalesced).toEqual([['m-2']]);
      expect(mock.followupRequests).toHaveLength(1);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Negative N3: Process crash / bub restart recovers persisted coalesced_inbox from disk TurnJournal on welcome (0 lost messages & attachments)', withTempDir(async (dir) => {
    const mock = startMockGatewayServer();
    const persistedAtt = path.join(dir, 'persisted-crash-log.txt');
    fs.writeFileSync(persistedAtt, 'crash-safe-attachment');

    const bindingKey = JSON.stringify([
      'test',
      'bot-1',
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ]);
    const deadChild = Bun.spawn([process.execPath, '-e', 'process.exit(0)']);
    const deadPid = deadChild.pid;
    await deadChild.exited;

    const journal = openTurnJournal(mock.baseUrl, 'n3-restart-test', dir);
    const baseEv = makeEvent({ turnId: 't-9', msgId: 'm-9', content: 'third' });
    journal.save({
      stage: 'coalesced_inbox',
      messageId: coalescedInboxMessageId(bindingKey),
      agentId: 'bot-1',
      bindingKey,
      ownerPid: deadPid,
      ownerTurnId: 't-dead-1',
      baseEvent: baseEv,
      items: [
        {
          turnId: 't-7',
          triggerMessage: makeEvent({ turnId: 't-7', msgId: 'm-7', content: 'after crash 1' }).triggerMessage,
          localInputPaths: [persistedAtt],
          arrivedAt: Date.now() - 2000,
        },
        {
          turnId: 't-8',
          triggerMessage: makeEvent({ turnId: 't-8', msgId: 'm-8', content: 'after crash 2' }).triggerMessage,
          localInputPaths: [],
          arrivedAt: Date.now() - 1000,
        },
      ],
    });

    const recoveredRuns: Array<{ ids: string[]; inputs: string[] }> = [];
    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Restart Bot', cliId: 'antigravity' }];
      },
      prepareTurn(event) {
        return { stage: 'direct', messageId: event.replyTarget.messageId, agentId: event.botId, bindingKey };
      },
      async executeTurn(ctx) {
        recoveredRuns.push({
          ids: (ctx.coalescedItems ?? []).map((i) => i.triggerMessage.id),
          inputs: [...(ctx.files?.inputs ?? [])],
        });
        return { status: 'completed', content: 'recovered ok' };
      },
      stop() {},
    };

    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      await waitUntil(() => recoveredRuns.length === 1 && mock.completions.length === 1);
      expect(recoveredRuns[0]!.ids).toEqual(['m-7', 'm-8']);
      expect(recoveredRuns[0]!.inputs).toEqual([persistedAtt]);
      expect(fs.readFileSync(recoveredRuns[0]!.inputs[0]!, 'utf8')).toBe('crash-safe-attachment');
      expect(journal.list().filter((t) => t.stage === 'coalesced_inbox')).toHaveLength(0);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Negative N4 & N5: Cross-thread/cross-bot strict isolation runs concurrently and idle thread has 0ms debounce', withTempDir(async (dir) => {
    const mock = startMockGatewayServer();
    const gate = Promise.withResolvers<void>();
    const started: string[] = [];
    let maxConcurrent = 0;
    let activeNow = 0;

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [
          { id: 'bot-1', externalId: 'bot-1', name: 'Bot 1', cliId: 'antigravity' },
          { id: 'bot-2', externalId: 'bot-2', name: 'Bot 2', cliId: 'antigravity' },
        ];
      },
      prepareTurn(event) {
        return {
          stage: 'direct',
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: JSON.stringify(['test', event.botId, event.channel.id, event.threadId ?? '']),
        };
      },
      async executeTurn(ctx) {
        activeNow += 1;
        maxConcurrent = Math.max(maxConcurrent, activeNow);
        started.push(ctx.initial.messageId);
        if (started.length === 3) gate.resolve();
        await gate.promise;
        activeNow -= 1;
        return { status: 'completed', content: `done:${ctx.initial.messageId}` };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'n4-n5-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      const t0 = Date.now();
      // Same bot across 2 distinct threads + second bot in thread A -> ALL 3 must start concurrently with 0 absorption!
      mock.sendTurn(makeEvent({ turnId: 't-b1-thA', msgId: 'm-1', botId: 'bot-1', threadId: 'aaaaaaaa-0000-4000-8000-000000000001', content: 'a1' }));
      mock.sendTurn(makeEvent({ turnId: 't-b1-thB', msgId: 'm-2', botId: 'bot-1', threadId: 'bbbbbbbb-0000-4000-8000-000000000002', content: 'b1' }));
      mock.sendTurn(makeEvent({ turnId: 't-b2-thA', msgId: 'm-3', botId: 'bot-2', threadId: 'aaaaaaaa-0000-4000-8000-000000000001', content: 'a2' }));

      await waitUntil(() => started.length === 3);
      const startLatencyMs = Date.now() - t0;
      expect(maxConcurrent).toBe(3);
      expect(startLatencyMs).toBeLessThan(250);
      await waitUntil(() => mock.completions.length === 3);
      expect(mock.completions.every((c) => c.body.content !== '[[NO_REPLY]]')).toBe(true);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Gracefully falls back to sendBotMessage standalone delivery when older server returns 404 on /api/bot/turns/followup', withTempDir(async (dir) => {
    const mock = startMockGatewayServer({ followupStatus: 404 });
    const t1Gate = Promise.withResolvers<void>();
    const t1Started = Promise.withResolvers<void>();

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Compat Bot', cliId: 'antigravity' }];
      },
      prepareTurn(event) {
        return {
          stage: 'direct',
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: JSON.stringify(['test', event.botId, event.channel.id, event.threadId ?? '']),
        };
      },
      async executeTurn(ctx) {
        if (ctx.initial.messageId === 't-1') {
          t1Started.resolve();
          await t1Gate.promise;
          return { status: 'completed', content: 'first done' };
        }
        return {
          status: 'completed',
          content: `fallback-merged:${(ctx.coalescedItems ?? []).map((i) => i.triggerMessage.id).join(',')}`,
        };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'compat-404-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'first' }));
      await t1Started.promise;
      mock.sendTurn(makeEvent({ turnId: 't-2', msgId: 'm-2', content: 'second' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));

      t1Gate.resolve();
      await waitUntil(() => mock.standalonePosts.length === 1);
      expect(mock.standalonePosts[0]).toMatchObject({
        botId: 'bot-1',
        content: 'fallback-merged:m-2',
        standalone: true,
      });
      expect(journal.list().filter((t) => t.stage === 'coalesced_inbox')).toHaveLength(0);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('ThreadTurnCoordinator unit invariants: transitioning slot blocks races between T1 completion and T_followup activation', () => {
    const coord = new ThreadTurnCoordinator();
    const ev1 = makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'one' });
    const ev2 = makeEvent({ turnId: 't-2', msgId: 'm-2', content: 'two' });
    const ev3 = makeEvent({ turnId: 't-3', msgId: 'm-3', content: 'three' });
    const key = 'bind-1';

    expect(coord.admit({ bindingKey: key, turnId: 't-1', agentId: 'bot-1', event: ev1 })).toEqual({ kind: 'run_now' });
    expect(coord.isSteeringOpen(key, 't-1')).toBe(false);
    coord.markExecutionStarted(key, 't-1');
    expect(coord.isSteeringOpen(key, 't-1')).toBe(true);

    const enq = coord.enqueueInbox(
      key,
      { turnId: 't-2', triggerMessage: ev2.triggerMessage, localInputPaths: [], arrivedAt: 100 },
      ev2,
    );
    expect(enq?.count).toBe(1);

    coord.closeSteeringWindow(key, 't-1');
    const followUp = coord.takeFollowUpOrRelease(key, 't-1');
    expect(followUp?.items.map((i) => i.turnId)).toEqual(['t-2']);

    // While transitioning (before activateFollowUp), a racing ev3 must see BUSY with steeringOpen=false
    const racing = coord.admit({ bindingKey: key, turnId: 't-3', agentId: 'bot-1', event: ev3 });
    expect(racing).toMatchObject({ kind: 'busy', steeringOpen: false, transitioning: true });
    const enq3 = coord.enqueueInbox(
      key,
      { turnId: 't-3', triggerMessage: ev3.triggerMessage, localInputPaths: [], arrivedAt: 200 },
      ev3,
    );
    expect(enq3?.count).toBe(1);

    coord.activateFollowUp(key, 't-followup', ev2, followUp?.items);
    expect(coord.getActiveTurnId(key)).toBe('t-followup');
    expect(coord.getPendingCount(key)).toBe(1);
  });

  test('Regression: async trySteerTurn closing microtask race never drops T2, and steered messages survive host failure/crash via durable TurnJournal', withTempDir(async (dir) => {
    const mock = startMockGatewayServer();
    const t1Started = Promise.withResolvers<void>();
    const t1End = Promise.withResolvers<void>();
    const steerEntered = Promise.withResolvers<void>();
    const steerRelease = Promise.withResolvers<void>();
    let unconsumed: string[] = [];
    const followupItemsSeen: string[][] = [];

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Pi', cliId: 'pi' }];
      },
      prepareTurn(e) {
        return { stage: 'pi', messageId: e.replyTarget.messageId, agentId: e.botId, bindingKey: 'k-race' };
      },
      supportsLiveSteer: () => true,
      async trySteerTurn(_k, input) {
        unconsumed.push(input.turnId);
        steerEntered.resolve();
        await steerRelease.promise;
        return { accepted: true };
      },
      drainUnconsumedSteers() {
        const out = [...unconsumed];
        unconsumed = [];
        return out;
      },
      async executeTurn(ctx) {
        if (ctx.initial.messageId === 't-1') {
          t1Started.resolve();
          await t1End.promise;
          return { status: 'completed', content: 't1 done' };
        }
        followupItemsSeen.push((ctx.coalescedItems ?? []).map((i) => i.turnId));
        return { status: 'completed', content: 'recovered-followup' };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'race-steer-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'first' }));
      await t1Started.promise;
      mock.sendTurn(makeEvent({ turnId: 't-2', msgId: 'm-2', content: 'race steer' }));
      await steerEntered.promise;
      t1End.resolve();
      await Bun.sleep(25);
      steerRelease.resolve();

      await waitUntil(() => followupItemsSeen.length === 1);
      expect(followupItemsSeen[0]).toEqual(['t-2']);
      await waitUntil(() => mock.completions.some((c) => c.body.content === 'recovered-followup'));
      expect(journal.list().filter((t) => t.stage === 'coalesced_inbox')).toHaveLength(0);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Regression: steered message persisted to TurnJournal before absorption survives host crash/restart AND host turn failure', withTempDir(async (dir) => {
    const mock = startMockGatewayServer();
    const t1Started = Promise.withResolvers<void>();
    const t1Fail = Promise.withResolvers<void>();
    const followupHandled: string[][] = [];

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Pi', cliId: 'pi' }];
      },
      prepareTurn(e) {
        return { stage: 'pi', messageId: e.replyTarget.messageId, agentId: e.botId, bindingKey: 'k-steer-fail' };
      },
      supportsLiveSteer: () => true,
      async trySteerTurn() {
        return { accepted: true };
      },
      async executeTurn(ctx) {
        if (ctx.initial.messageId === 't-1') {
          t1Started.resolve();
          await t1Fail.promise;
          return { status: 'failed', content: 'upstream 502 error' };
        }
        followupHandled.push((ctx.coalescedItems ?? []).map((i) => i.triggerMessage.id));
        return { status: 'completed', content: 'steer-recovered-after-host-fail' };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'steer-durable-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'first' }));
      await t1Started.promise;
      mock.sendTurn(makeEvent({ turnId: 't-2', msgId: 'm-2', content: 'important steer' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));

      // Steered item MUST already be persisted in TurnJournal while T1 is running (crash-safe)!
      const persisted = journal.list().filter((t) => t.stage === 'coalesced_inbox');
      expect(persisted).toHaveLength(1);
      expect(persisted[0]!.stage === 'coalesced_inbox' ? persisted[0]!.items.map((i) => i.turnId) : []).toEqual(['t-2']);

      // Now T1 fails -> T2 must be recovered into a follow-up turn instead of vanishing!
      t1Fail.resolve();
      await waitUntil(() => followupHandled.length === 1);
      expect(followupHandled[0]).toEqual(['m-2']);
      await waitUntil(() => mock.completions.some((c) => c.body.content === 'steer-recovered-after-host-fail'));
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Regression: WS reconnect (onWelcome) during active follow-up F1 never duplicates F2, transient 503 retries cleanly, and rapid arrivals update 1 progress slot in-place', withTempDir(async (dir) => {
    const mock = startMockGatewayServer({ followupFailuresBeforeOk: 2 });
    const t1Start = Promise.withResolvers<void>();
    const t1End = Promise.withResolvers<void>();
    const f1Start = Promise.withResolvers<void>();
    const f1End = Promise.withResolvers<void>();
    const executedFollowups: string[][] = [];

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'CLI', cliId: 'antigravity' }];
      },
      prepareTurn(e) {
        return { stage: 'direct', messageId: e.replyTarget.messageId, agentId: e.botId, bindingKey: 'k-reconn' };
      },
      async executeTurn(ctx) {
        if (ctx.initial.messageId === 't-1') {
          t1Start.resolve();
          await t1End.promise;
          return { status: 'completed', content: 't1 done' };
        }
        executedFollowups.push((ctx.coalescedItems ?? []).map((i) => i.triggerMessage.id));
        if (executedFollowups.length === 1) {
          f1Start.resolve();
          await f1End.promise;
        }
        return { status: 'completed', content: `followup-${executedFollowups.length}` };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'reconnect-503-progress-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'first' }));
      await t1Start.promise;

      // Rapidly absorb 4 messages while T1 runs
      for (let i = 2; i <= 5; i += 1) {
        mock.sendTurn(makeEvent({ turnId: `t-${i}`, msgId: `m-${i}`, content: `burst ${i}` }));
      }
      await waitUntil(() => mock.completions.filter((c) => c.body.content === '[[NO_REPLY]]').length === 4);

      // Verify host card updates a SINGLE in-place coordinator progress slot (no 4 stacked rows!)
      await waitUntil(() => mock.progressEvents.some((p) => p.turnId === 't-1'));
      const latestT1Progress = mock.progressEvents.filter((p) => p.turnId === 't-1').at(-1)!.snapshot;
      const steps = (latestT1Progress.steps as Array<{ id?: string; label?: string }> | undefined) ?? [];
      expect(steps.filter((s) => s.id === 'coordinator:inbox').length).toBeLessThanOrEqual(1);
      expect(steps.filter((s) => s.label?.includes('已收到')).length).toBeLessThanOrEqual(1);

      // Release T1 -> /api/bot/turns/followup fails twice with 503 then succeeds on 3rd try!
      t1End.resolve();
      await f1Start.promise;
      expect(mock.followupRequests.length).toBe(3);

      // Force WS reconnect while F1 is actively running -> onWelcome must NOT re-queue m-2..m-5!
      mock.forceDisconnect();
      bridge.reconnectAll();
      await waitUntil(() => mock.getWelcomeCount() >= 2);
      f1End.resolve();
      await waitUntil(() => mock.completions.some((c) => c.body.content === 'followup-1'));
      await Bun.sleep(150);

      expect(executedFollowups).toEqual([['m-2', 'm-3', 'm-4', 'm-5']]);
      expect(journal.list().filter((t) => t.stage === 'coalesced_inbox')).toHaveLength(0);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Regression: post-final host turn (sendLedger.hasFinal) refuses live steer so T2 runs cleanly as follow-up instead of being swallowed', withTempDir(async (dir) => {
    const mock = startMockGatewayServer();
    const ledger = openTurnSendLedger(dir);
    const t1Started = Promise.withResolvers<void>();
    const t1End = Promise.withResolvers<void>();
    let steerAttempts = 0;
    const followupHandled: string[][] = [];

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'Pi', cliId: 'pi' }];
      },
      prepareTurn(e) {
        return { stage: 'pi', messageId: e.replyTarget.messageId, agentId: e.botId, bindingKey: 'k-post-final' };
      },
      supportsLiveSteer: () => true,
      async trySteerTurn() {
        steerAttempts += 1;
        return { accepted: true };
      },
      async executeTurn(ctx) {
        if (ctx.initial.messageId === 't-1') {
          // Simulate T1 publishing its final answer via `bub chat post --kind final` before exiting
          ledger.recordFinal('t-1', {
            fingerprint: 'fp-1',
            messageId: 'final-msg-1',
            content: 't1 final already published',
            deliveredAtMs: Date.now(),
          });
          t1Started.resolve();
          await t1End.promise;
          return { status: 'completed', content: 'suppressed trailing prose' };
        }
        followupHandled.push((ctx.coalescedItems ?? []).map((i) => i.triggerMessage.id));
        return { status: 'completed', content: 't2-answered-in-followup' };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'post-final-steer-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'first' }));
      await t1Started.promise;

      mock.sendTurn(makeEvent({ turnId: 't-2', msgId: 'm-2', content: 'follow-up after final' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));
      // Must NOT live-steer into a host turn that already published `--kind final`!
      expect(steerAttempts).toBe(0);
      expect(mock.completions.find((c) => c.turnId === 't-2')?.body.adapterMeta).toEqual({
        absorbedByTurnId: 't-1',
        absorbMode: 'coalesce',
      });

      t1End.resolve();
      await waitUntil(() => followupHandled.length === 1);
      expect(followupHandled[0]).toEqual(['m-2']);
      await waitUntil(() => mock.completions.some((c) => c.body.content === 't2-answered-in-followup'));
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('Regression: all-deleted coalesced triggers (skipped=true) and terminal 403/400 clear TurnJournal without poison-pill loops', withTempDir(async (dir) => {
    const mock = startMockGatewayServer({
      followupResponseOverride: {
        ok: true,
        skipped: true,
        reason: 'all_triggers_deleted',
        turnId: null,
        startedAt: Date.now(),
        history: [],
        activeTriggerMessageIds: [],
      },
    });
    const t1Start = Promise.withResolvers<void>();
    const t1End = Promise.withResolvers<void>();
    let followupRuns = 0;

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'CLI', cliId: 'antigravity' }];
      },
      prepareTurn(e) {
        return { stage: 'direct', messageId: e.replyTarget.messageId, agentId: e.botId, bindingKey: 'k-deleted' };
      },
      async executeTurn(ctx) {
        if (ctx.initial.messageId === 't-1') {
          t1Start.resolve();
          await t1End.promise;
          return { status: 'completed', content: 't1 done' };
        }
        followupRuns += 1;
        return { status: 'completed', content: 'unexpected' };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'deleted-skip-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'first' }));
      await t1Start.promise;
      mock.sendTurn(makeEvent({ turnId: 't-2', msgId: 'm-2', content: 'deleted later' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));
      t1End.resolve();
      await waitUntil(() => mock.followupRequests.length === 1);
      await waitUntil(() => journal.list().filter((t) => t.stage === 'coalesced_inbox').length === 0);
      expect(followupRuns).toBe(0);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));

  test('WS bot.turn.cancel calls provider.cancelTurn natively, settles active turn as interrupted, and immediately runs queued follow-up on warm session', withTempDir(async (dir) => {
    const mock = startMockGatewayServer();
    const t1Start = Promise.withResolvers<void>();
    const t1Cancelled = Promise.withResolvers<void>();
    const cancelledBindings: Array<{ bindingKey: string; reason?: string }> = [];
    const followupHandled: string[][] = [];

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-1', externalId: 'bot-1', name: 'AGY ACP', cliId: 'antigravity' }];
      },
      prepareTurn(e) {
        return { stage: 'direct', messageId: e.replyTarget.messageId, agentId: e.botId, bindingKey: 'k-cancel' };
      },
      async cancelTurn(bindingKey, reason) {
        cancelledBindings.push({ bindingKey, reason });
        t1Cancelled.resolve();
        return true;
      },
      async executeTurn(ctx) {
        if (ctx.initial.messageId === 't-1') {
          t1Start.resolve();
          await t1Cancelled.promise;
          return { status: 'interrupted', content: 'Cancelled by user', adapterMeta: { cancelled: true } };
        }
        followupHandled.push((ctx.coalescedItems ?? []).map((i) => i.triggerMessage.id));
        return { status: 'completed', content: 'followup-after-cancel-ok' };
      },
      stop() {},
    };

    const journal = openTurnJournal(mock.baseUrl, 'cancel-test', dir);
    const bridge = await startRuntimeBridge(
      { stateDir: dir, serverUrl: mock.baseUrl, botToken: 'bot_test', limiter: new TurnLimiter(4) },
      provider,
      journal,
    );
    try {
      await mock.waitForReady();
      mock.sendTurn(makeEvent({ turnId: 't-1', msgId: 'm-1', content: 'old slow task' }));
      await t1Start.promise;

      // Enqueue a new follow-up instruction, then send WS bot.turn.cancel for T1
      mock.sendTurn(makeEvent({ turnId: 't-2', msgId: 'm-2', content: 'switch to urgent fix' }));
      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-2'));
      mock.sendCancel({ botId: 'bot-1', messageId: 't-1', reason: 'switch task', requestedBy: 'u-1' });

      await waitUntil(() => mock.completions.some((c) => c.turnId === 't-1' && c.body.status === 'interrupted'));
      await waitUntil(() => mock.completions.some((c) => c.body.content === 'followup-after-cancel-ok'));
      expect(cancelledBindings).toEqual([{ bindingKey: 'k-cancel', reason: 'switch task' }]);
      expect(followupHandled).toEqual([['m-2']]);
      expect(journal.list()).toEqual([]);
    } finally {
      bridge.stop();
      mock.stop();
    }
  }));
});
