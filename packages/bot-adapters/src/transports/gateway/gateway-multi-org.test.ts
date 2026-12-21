import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import { TurnLimiter } from '../../core/process/index.js';
import { startRuntimeBridge } from './gateway.js';
import type { LocalRuntimeProvider, TurnContext } from './provider.js';
import { openTurnJournal } from './turn-journal.js';

describe('startRuntimeBridge multi-org externalId registration & gatewayToken pass-through', () => {
  test('omits explicit agentId when omitExplicitAgentId=true and passes per-bot gatewayToken to executeTurn', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-gw-multiorg-'));
    const provisionBodies: Array<Record<string, unknown>> = [];
    const orgIdByToken: Record<string, string> = {
      'human-token-org-a': 'org_a',
      'human-token-org-b': 'org_b',
    };
    const socketsByAgentId = new Map<string, Bun.ServerWebSocket<undefined>>();
    const completed = Promise.withResolvers<Record<string, unknown>>();

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot' && srv.upgrade(req)) return;
        if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
          const auth = req.headers.get('authorization') || '';
          const token = auth.replace(/^Bearer\s+/i, '');
          const org = orgIdByToken[token] || 'org_default';
          const body = (await req.json()) as Record<string, unknown>;
          provisionBodies.push({ ...body, _org: org });
          const assignedId = body.agentId
            ? String(body.agentId)
            : `ag_${org}_${String(body.externalId)}`;
          return Response.json({
            ok: true,
            created: true,
            agent: { id: assignedId, name: body.name },
            organizationId: org,
            apiKey: `bot_key_${org}`,
          });
        }
        if (url.pathname.endsWith('/complete') && req.method === 'POST') {
          completed.resolve((await req.json()) as Record<string, unknown>);
          return Response.json({ ok: true, settled: true });
        }
        return Response.json({ ok: true });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as {
            type: string;
            payload?: { agents?: Array<{ id: string }> };
          };
          if (msg.type === 'bot.hello') {
            const ids = (msg.payload?.agents ?? []).map((a) => a.id);
            for (const id of ids) socketsByAgentId.set(id, ws);
            ws.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: {
                  connectionId: 'conn-1',
                  agentIds: ids,
                },
              }),
            );
          }
        },
      },
    });

    const seenTokens: Array<string | undefined> = [];
    const readyA = Promise.withResolvers<void>();
    const readyB = Promise.withResolvers<void>();

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [
          {
            id: 'pi-official-deadbeef',
            externalId: 'pi-official-deadbeef',
            name: 'BubAI Assistant',
            cliId: 'pi',
            omitExplicitAgentId: true,
            capabilities: ['progress_steps', 'interactive_ask'],
          },
        ];
      },
      prepareTurn(event) {
        return {
          stage: 'pi',
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: `${event.botId}:${event.channel.id}`,
        };
      },
      async executeTurn(ctx: TurnContext) {
        seenTokens.push(ctx.gatewayToken);
        return { status: 'completed', content: `token=${ctx.gatewayToken ?? 'none'}` };
      },
      stop() {},
    };

    const bridgeA = await startRuntimeBridge(
      {
        stateDir: path.join(stateDir, 'org-a'),
        serverUrl: server.url.origin,
        token: 'human-token-org-a',
        limiter: new TurnLimiter(4),
        onReady: () => readyA.resolve(),
      },
      provider,
      openTurnJournal(server.url.origin, 'pi-a', path.join(stateDir, 'org-a')),
    );
    const bridgeB = await startRuntimeBridge(
      {
        stateDir: path.join(stateDir, 'org-b'),
        serverUrl: server.url.origin,
        token: 'human-token-org-b',
        limiter: new TurnLimiter(4),
        onReady: () => readyB.resolve(),
      },
      provider,
      openTurnJournal(server.url.origin, 'pi-b', path.join(stateDir, 'org-b')),
    );

    try {
      await Promise.all([readyA.promise, readyB.promise]);

      // Both orgs provisioned the SAME machine externalId WITHOUT explicit agentId -> distinct org-scoped agentIds!
      expect(provisionBodies).toHaveLength(2);
      expect(provisionBodies[0]?.agentId).toBeUndefined();
      expect(provisionBodies[0]?.externalId).toBe('pi-official-deadbeef');
      expect(provisionBodies[1]?.agentId).toBeUndefined();
      expect(provisionBodies[1]?.externalId).toBe('pi-official-deadbeef');
      expect(bridgeA.agentIds).toEqual(['ag_org_a_pi-official-deadbeef']);
      expect(bridgeB.agentIds).toEqual(['ag_org_b_pi-official-deadbeef']);

      // Dispatch a turn on bridgeB's active socket and assert executeTurn receives `bot_key_org_b` (NOT human token)
      const turnEvent: BotTurnRequestedEvent = {
        eventId: 'evt-1',
        type: 'turn.requested',
        botId: 'ag_org_b_pi-official-deadbeef',
        externalId: 'pi-official-deadbeef',
        turnId: 'turn-uuid-1',
        channel: { id: 'ch-1', name: 'general', kind: 'channel', topic: '', replyMode: 'follow_source' },
        triggerMessage: {
          id: 'msg-1',
          senderId: 'u-1',
          senderName: 'Alice',
          content: 'hi',
          attachments: [],
        },
        replyTarget: { channelId: 'ch-1', messageId: 'turn-uuid-1' },
        history: [],
        outboundApi: {
          endpoint: `${server.url.origin}/api/bot/messages`,
          progressEndpoint: `${server.url.origin}/api/bot/turns/turn-uuid-1/progress`,
          botId: 'ag_org_b_pi-official-deadbeef',
          channelId: 'ch-1',
          placeholderMessageId: 'turn-uuid-1',
        },
      };
      socketsByAgentId.get('ag_org_b_pi-official-deadbeef')!.send(JSON.stringify(turnEvent));
      const result = await completed.promise;
      expect(seenTokens).toEqual(['bot_key_org_b']);
      expect(result).toMatchObject({ status: 'completed', content: 'token=bot_key_org_b' });
    } finally {
      bridgeA.stop();
      bridgeB.stop();
      server.stop(true);
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
