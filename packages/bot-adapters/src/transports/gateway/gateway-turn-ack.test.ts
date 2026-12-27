import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import { TurnLimiter } from '../../core/process/index.js';
import { startRuntimeBridge } from './gateway.js';
import type { LocalRuntimeProvider } from './provider.js';
import { openTurnJournal } from './turn-journal.js';

function makeTurnEvent(eventId: string, messageId: string): BotTurnRequestedEvent {
  return {
    version: '1',
    type: 'turn.requested',
    eventId,
    turnId: messageId,
    botId: 'bot-ack-dedup',
    botName: 'Ack Dedup Bot',
    channel: { id: 'ch-1', name: 'bubai-adapter', kind: 'channel' },
    threadId: 'thread-1',
    triggerMessage: {
      id: 'user-msg-1',
      senderId: 'user-1',
      senderName: 'whistleryz',
      senderRole: 'human',
      content: '@Ack Dedup Bot ping',
      attachments: [],
    },
    prompt: '@Ack Dedup Bot ping',
    history: [],
    replyTarget: {
      channelId: 'ch-1',
      threadId: 'thread-1',
      messageId,
    },
    outboundApi: {
      completeUrl: 'http://127.0.0.1/complete',
      progressUrl: 'http://127.0.0.1/progress',
    },
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

describe('startRuntimeBridge bot.turn.ack & eventId deduplication (real WS server)', () => {
  it('sends bot.turn.ack on every turn.requested, deduplicates redelivered eventId, and still runs explicit retry with new eventId', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-gw-turn-ack-'));
    const frames: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const httpCompletions: Array<{ turnId: string; body: Record<string, unknown> }> = [];
    let activeWs: { send(data: string): void } | null = null;
    let execCount = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot') {
          if (srv.upgrade(req)) return undefined;
          return new Response('upgrade failed', { status: 400 });
        }
        const completeMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/complete$/);
        if (completeMatch && req.method === 'POST') {
          const turnId = decodeURIComponent(completeMatch[1]!);
          const body = (await req.json()) as Record<string, unknown>;
          httpCompletions.push({ turnId, body });
          return Response.json({ ok: true, settled: true, messageId: turnId, message: null });
        }
        return Response.json({ ok: true });
      },
      websocket: {
        open(ws) {
          activeWs = ws;
        },
        message(ws, raw) {
          const parsed = JSON.parse(String(raw)) as { type: string; payload?: Record<string, unknown> };
          frames.push(parsed);
          if (parsed.type === 'bot.hello') {
            ws.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: { connectionId: 'gw-real-test', agentIds: ['bot-ack-dedup'] },
              }),
            );
          } else if (parsed.type === 'bot.ping') {
            ws.send(JSON.stringify({ type: 'bot.pong', payload: { ts: Date.now() } }));
          }
        },
      },
    });

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-ack-dedup', externalId: 'bot-ack-dedup', name: 'Ack Dedup Bot', cliId: 'antigravity' }];
      },
      prepareTurn(event) {
        return {
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: `${event.botId}:${event.channel.id}:${event.replyTarget.threadId || 'main'}`,
          stage: 'direct',
        };
      },
      async executeTurn() {
        execCount += 1;
        return { content: `reply #${execCount}` };
      },
      stop() {},
    };

    const journal = openTurnJournal(server.url.origin, 'turn-ack-test', tmpDir);
    const bridge = await startRuntimeBridge(
      {
        stateDir: tmpDir,
        serverUrl: server.url.origin,
        botToken: 'bot_test_token',
        limiter: new TurnLimiter(4),
        turnHeartbeatIntervalMs: 0,
      },
      provider,
      journal,
    );

    try {
      await waitFor(() => frames.some((f) => f.type === 'bot.hello') && activeWs !== null);
      const hello = frames.find((f) => f.type === 'bot.hello');
      expect(hello?.payload?.protocolFeatures).toEqual(['turn_ack']);

      // 1. Initial delivery -> ACKed and executed once
      activeWs!.send(JSON.stringify(makeTurnEvent('evt-first-1', 'turn-msg-1')));
      await waitFor(
        () =>
          frames.some((f) => f.type === 'bot.turn.ack' && f.payload?.eventId === 'evt-first-1') &&
          httpCompletions.some((c) => c.turnId === 'turn-msg-1'),
      );
      expect(execCount).toBe(1);

      // 2. Redelivery with SAME eventId after completion -> ACKed again, NEVER re-executed!
      activeWs!.send(JSON.stringify(makeTurnEvent('evt-first-1', 'turn-msg-1')));
      await waitFor(
        () => frames.filter((f) => f.type === 'bot.turn.ack' && f.payload?.eventId === 'evt-first-1').length >= 2,
      );
      await Bun.sleep(60);
      expect(execCount).toBe(1);

      // 3. Explicit user Retry with SAME turn/messageId but NEW eventId -> ACKed AND executed cleanly!
      activeWs!.send(JSON.stringify(makeTurnEvent('evt-retry-2', 'turn-msg-1')));
      await waitFor(
        () =>
          frames.some((f) => f.type === 'bot.turn.ack' && f.payload?.eventId === 'evt-retry-2') &&
          execCount === 2,
      );
      expect(execCount).toBe(2);
    } finally {
      bridge.stop();
      server.stop(true);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
