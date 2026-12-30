import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { BotWsGateway } from '../../../realtime/gateways/bot-ws.gateway.js';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';
import type { ResolvedAgent, TurnDispatchRequest } from './agent-adapter.interface.js';
import { AgentDispatcherService } from './agent-dispatcher.service.js';
import { BotGatewayDelegationTracker } from './bot-gateway-delegation.adapter.js';
import { BotGatewayDisconnectGraceTracker } from './bot-gateway-disconnect-grace.adapter.js';
import { BotGatewayRuntimeTracker } from './bot-gateway-runtime.adapter.js';
import { BotGatewayStaticServeTracker } from './bot-gateway-static-serve.adapter.js';
import { BotGatewayThreadExportTracker } from './bot-gateway-thread-export.adapter.js';
import { BotGatewayTurnDeliveryTracker } from './bot-gateway-turn-delivery.adapter.js';
import { BotGatewayAdapter } from './bot-gateway.adapter.js';
import type { BotmuxAgentAdapter } from './botmux-agent.adapter.js';
import { WebhookAgentAdapter } from './webhook-agent.adapter.js';

interface SentFrame {
  type: string;
  eventId?: string;
  turnId?: string;
  botId?: string;
  payload?: Record<string, unknown>;
}

function createMockSocket(connectionId: string, botUserId: string | null, isServerKey = false) {
  const sent: SentFrame[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    data: {
      connectionId,
      botUserId,
      isServerKey,
      boundAgentIds: new Set<string>(),
    } satisfies BotGatewayWsData,
    sent,
    send(raw: string) {
      sent.push(JSON.parse(raw) as SentFrame);
    },
    close: vi.fn(),
    terminate: vi.fn(() => {
      socket.readyState = WebSocket.CLOSED;
    }),
  };
  return socket as unknown as GatewaySocket<BotGatewayWsData> & {
    readyState: number;
    sent: SentFrame[];
    close: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
  };
}

function createTurnDispatchReq(agent: ResolvedAgent, channelId: string, turnId: string): TurnDispatchRequest {
  return {
    agent,
    turnId,
    channel: { id: channelId, name: 'bubai-adapter', kind: 'channel', topic: '', replyMode: 'follow_source' },
    replyThreadId: 'e4731179-ad67-4c6f-8d83-1a06a40aae9e',
    triggerMessage: {
      id: '0fede7e9-e6ea-4dab-9593-4810752b110a',
      senderId: 'user-1',
      senderName: 'whistleryz',
      senderRole: 'human',
      content: `@${agent.name} check`,
      attachments: [],
    },
    promptWithAttachments: `@${agent.name} check`,
    history: [],
    outboundApi: {
      endpoint: 'http://127.0.0.1:4000/api/bot/turns/complete',
      progressEndpoint: 'http://127.0.0.1:4000/api/bot/turns/progress',
      botId: agent.id,
      channelId,
      placeholderMessageId: turnId,
      asyncPush: false,
    },
    turnStartedAt: Date.now(),
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('BotGateway turn ACK & half-open reconnect redelivery (real PGlite)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness(opts?: { ackTimeoutMs?: number; redeliverWindowMs?: number; graceMs?: number }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-turn-ack-db-'));
    const db = await openChatDatabase({
      dataDir: path.join(tmpDir, 'pgdata'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });

    const events = new EventEmitter2();
    const disconnectGrace = new BotGatewayDisconnectGraceTracker({
      botDisconnectGraceMs: opts?.graceMs ?? 60,
    } as AppConfigService);
    const turnDelivery = new BotGatewayTurnDeliveryTracker({
      ackTimeoutMs: opts?.ackTimeoutMs ?? 60,
      redeliverWindowMs: opts?.redeliverWindowMs ?? 250,
    });
    const webhookAdapter = new WebhookAgentAdapter({ allowLocalWebhooks: false } as AppConfigService);
    const botmuxStub = {
      isEnabled: () => false,
      isAgentOnline: () => false,
      getAgentPresence: () => null,
      checkHealth: async () => ({}),
    } as unknown as BotmuxAgentAdapter;

    const gateway = new BotGatewayAdapter(
      { registerHandler: vi.fn() } as unknown as BotWsGateway,
      webhookAdapter,
      events,
      new BotGatewayRuntimeTracker(),
      new BotGatewayThreadExportTracker(),
      new BotGatewayStaticServeTracker(),
      new BotGatewayDelegationTracker(),
      disconnectGrace,
      turnDelivery,
    );

    const dispatcher = new AgentDispatcherService(
      db.prisma,
      botmuxStub,
      gateway,
      webhookAdapter,
      { authRequired: false } as AppConfigService,
    );
    gateway.registerHooks({
      onAgentsRegistered: async (agents) => {
        await dispatcher.upsertAgents(agents);
      },
      onTurnProgress: async () => {},
      onTurnComplete: async () => {},
    });

    const channel = await db.prisma.channel.create({
      data: { name: 'bubai-adapter', kind: 'channel' },
    });

    cleanups.push(async () => {
      gateway.closeAll();
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { db, gateway, dispatcher, channelId: channel.id };
  }

  it('reaps half-open zombie socket on missing bot.turn.ack and automatically redelivers turn on reconnect', async () => {
    const h = await createHarness({ ackTimeoutMs: 50, redeliverWindowMs: 300 });
    const botId = 'direct-antigravity-leader';

    // 1. Bot connects with protocolFeatures: ['turn_ack'] (new CLI)
    const zombieWs = createMockSocket('gw_zombie_1', botId);
    h.gateway.handleOpen(zombieWs);
    await h.gateway.handleMessage(
      zombieWs,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          protocolFeatures: ['turn_ack'],
          agents: [{ id: botId, name: 'bubai-team-leader', cliId: 'antigravity' }],
        },
      }),
    );
    const resolved = (await h.dispatcher.listAgents()).find((a) => a.id === botId)!;

    // 2. Dispatch turn into half-open zombie socket (simulates silent TCP drop: send succeeds, zero ACK)
    const turnId = '4d5ba296-534e-4ef1-93ec-5e1d4cb9b236';
    const dispatchPromise = h.dispatcher.dispatchTurn(createTurnDispatchReq(resolved, h.channelId, turnId));

    // Wait past ackTimeoutMs -> zombie socket MUST be terminated immediately
    await wait(80);
    expect(zombieWs.terminate).toHaveBeenCalledTimes(1);
    expect(zombieWs.sent.filter((f) => f.type === 'turn.requested')).toHaveLength(1);

    // 3. Bridge reconnects on fresh socket gw_fresh_2 with activeTurnIds: []
    const freshWs = createMockSocket('gw_fresh_2', botId);
    h.gateway.handleOpen(freshWs);
    await h.gateway.handleMessage(
      freshWs,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          protocolFeatures: ['turn_ack'],
          activeTurnIds: [],
          agents: [{ id: botId, name: 'bubai-team-leader', cliId: 'antigravity' }],
        },
      }),
    );

    // bot.welcome MUST precede redelivered turn.requested
    expect(freshWs.sent[0]?.type).toBe('bot.welcome');
    const redelivered = freshWs.sent.find((f) => f.type === 'turn.requested' && f.turnId === turnId);
    expect(redelivered).toBeTruthy();
    expect(redelivered!.eventId).toBe(zombieWs.sent.find((f) => f.type === 'turn.requested')!.eventId);

    // 4. Fresh socket ACKs -> dispatchTurn resolves ok with the NEW connectionId
    await h.gateway.handleMessage(
      freshWs,
      JSON.stringify({
        type: 'bot.turn.ack',
        payload: { eventId: redelivered!.eventId, turnId, botId },
      }),
    );

    const result = await dispatchPromise;
    expect(result.ok).toBe(true);
    expect(result.adapterType).toBe('gateway');
    expect(result.adapterMeta).toMatchObject({
      adapter: 'gateway',
      eventId: redelivered!.eventId,
      connectionId: 'gw_fresh_2',
    });
    expect(h.gateway.isTurnActiveOnConnectedBridge(botId, turnId)).toBe(true);
  });

  it('rejects cross-bot/wrong-connection forged ACK, skips duplicate redelivery when activeTurnIds already has turn, and fails fast if offline or cancelled', async () => {
    const h = await createHarness({ ackTimeoutMs: 50, redeliverWindowMs: 140 });
    const botA = 'bot-ack-a';
    const botB = 'bot-ack-b';

    const wsA = createMockSocket('gw_a_1', botA);
    const wsB = createMockSocket('gw_b_1', botB);
    h.gateway.handleOpen(wsA);
    h.gateway.handleOpen(wsB);
    await h.gateway.handleMessage(
      wsA,
      JSON.stringify({
        type: 'bot.hello',
        payload: { protocolFeatures: ['turn_ack'], agents: [{ id: botA, name: 'Bot A' }] },
      }),
    );
    await h.gateway.handleMessage(
      wsB,
      JSON.stringify({
        type: 'bot.hello',
        payload: { protocolFeatures: ['turn_ack'], agents: [{ id: botB, name: 'Bot B' }] },
      }),
    );
    const resolvedA = (await h.dispatcher.listAgents()).find((a) => a.id === botA)!;

    // Counterexample 1: Forged ACK from Bot B must NOT satisfy Bot A's pending turn
    const turnId1 = '11111111-1111-4111-8111-111111111111';
    const p1 = h.dispatcher.dispatchTurn(createTurnDispatchReq(resolvedA, h.channelId, turnId1));
    const frame1 = wsA.sent.find((f) => f.type === 'turn.requested' && f.turnId === turnId1)!;
    expect(frame1).toBeTruthy();

    await h.gateway.handleMessage(
      wsB,
      JSON.stringify({
        type: 'bot.turn.ack',
        payload: { eventId: frame1.eventId, turnId: turnId1, botId: botA },
      }),
    );
    // Forged ACK was ignored -> wsA times out & gets terminated, and never reconnecting fails cleanly
    const res1 = await p1;
    expect(res1.ok).toBe(false);
    expect(res1.error).toContain('connection lost');
    expect(wsA.terminate).toHaveBeenCalledTimes(1);

    // Counterexample 2: Reconnect with activeTurnIds already containing turnId confirms WITHOUT resending duplicate turn.requested
    const wsA2 = createMockSocket('gw_a_2', botA);
    h.gateway.handleOpen(wsA2);
    await h.gateway.handleMessage(
      wsA2,
      JSON.stringify({
        type: 'bot.hello',
        payload: { protocolFeatures: ['turn_ack'], agents: [{ id: botA, name: 'Bot A' }] },
      }),
    );
    const turnId2 = '22222222-2222-4222-8222-222222222222';
    const p2 = h.dispatcher.dispatchTurn(createTurnDispatchReq(resolvedA, h.channelId, turnId2));
    await h.gateway.handleClose(wsA2);

    const wsA3 = createMockSocket('gw_a_3', botA);
    h.gateway.handleOpen(wsA3);
    await h.gateway.handleMessage(
      wsA3,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          protocolFeatures: ['turn_ack'],
          activeTurnIds: [turnId2],
          agents: [{ id: botA, name: 'Bot A' }],
        },
      }),
    );
    const res2 = await p2;
    expect(res2.ok).toBe(true);
    expect(wsA3.sent.filter((f) => f.type === 'turn.requested')).toHaveLength(0);

    // Counterexample 3: Cancelling a turn while awaiting reconnect resolves immediately and never redelivers later
    const turnId3 = '33333333-3333-4333-8333-333333333333';
    const p3 = h.dispatcher.dispatchTurn(createTurnDispatchReq(resolvedA, h.channelId, turnId3));
    await h.gateway.handleClose(wsA3);
    expect(h.gateway.sendTurnCancel(botA, { messageId: turnId3 })).toBe(true);
    const res3 = await p3;
    expect(res3.ok).toBe(false);

    const wsA4 = createMockSocket('gw_a_4', botA);
    h.gateway.handleOpen(wsA4);
    await h.gateway.handleMessage(
      wsA4,
      JSON.stringify({
        type: 'bot.hello',
        payload: { protocolFeatures: ['turn_ack'], activeTurnIds: [], agents: [{ id: botA, name: 'Bot A' }] },
      }),
    );
    expect(wsA4.sent.filter((f) => f.type === 'turn.requested')).toHaveLength(0);

    // Counterexample 4: Legacy CLI without protocolFeatures dispatches immediately without waiting for bot.turn.ack
    const botLegacy = 'bot-legacy-cli';
    const wsLegacy = createMockSocket('gw_legacy', botLegacy);
    h.gateway.handleOpen(wsLegacy);
    await h.gateway.handleMessage(
      wsLegacy,
      JSON.stringify({
        type: 'bot.hello',
        payload: { agents: [{ id: botLegacy, name: 'Legacy Bot' }] },
      }),
    );
    const resolvedLegacy = (await h.dispatcher.listAgents()).find((a) => a.id === botLegacy)!;
    const t0 = Date.now();
    const legacyRes = await h.dispatcher.dispatchTurn(
      createTurnDispatchReq(resolvedLegacy, h.channelId, '44444444-4444-4444-8444-444444444444'),
    );
    expect(legacyRes.ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(35);
  });

  it('does not pin activeTurnIds on bot.turn.ack/progress for non-reporting bots and clears active turns on HTTP settlement', async () => {
    const h = await createHarness({ ackTimeoutMs: 50, redeliverWindowMs: 140 });

    // Counterexample A: Gateway SDK bot advertises turn_ack WITHOUT reporting activeTurnIds in hello/ping.
    // bot.turn.ack confirms delivery, but MUST NOT mark the turn permanently active on bridge
    // (otherwise server-side idle timeout BUBAI_BOT_TURN_TIMEOUT_MS is permanently defeated).
    const simpleBotId = 'bot-ack-no-liveness';
    const simpleWs = createMockSocket('gw_simple_1', simpleBotId);
    h.gateway.handleOpen(simpleWs);
    await h.gateway.handleMessage(
      simpleWs,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          protocolFeatures: ['turn_ack'],
          agents: [{ id: simpleBotId, name: 'Simple SDK Bot' }],
        },
      }),
    );
    const resolvedSimple = (await h.dispatcher.listAgents()).find((a) => a.id === simpleBotId)!;
    const simpleTurnId = '55555555-5555-4555-8555-555555555555';
    const simpleDispatch = h.dispatcher.dispatchTurn(
      createTurnDispatchReq(resolvedSimple, h.channelId, simpleTurnId),
    );
    const sentSimple = simpleWs.sent.find((f) => f.type === 'turn.requested' && f.turnId === simpleTurnId);
    expect(sentSimple).toBeTruthy();

    await h.gateway.handleMessage(
      simpleWs,
      JSON.stringify({
        type: 'bot.turn.ack',
        payload: { eventId: sentSimple!.eventId, turnId: simpleTurnId, botId: simpleBotId },
      }),
    );
    expect((await simpleDispatch).ok).toBe(true);
    expect(h.gateway.isTurnActiveOnConnectedBridge(simpleBotId, simpleTurnId)).toBe(false);

    // Even after a progress frame, a non-reporting client relies on DB lastActivityAt, not permanent activeTurnIds.
    await h.gateway.handleMessage(
      simpleWs,
      JSON.stringify({
        type: 'bot.turn.progress',
        payload: { botId: simpleBotId, messageId: simpleTurnId, progress: { activeLabel: 'Working' } },
      }),
    );
    expect(h.gateway.isTurnActiveOnConnectedBridge(simpleBotId, simpleTurnId)).toBe(false);

    // Counterexample B: Bridge that DOES report activeTurnIds gets immediate active protection on ACK,
    // and clearActiveTurn (invoked on HTTP settlement) removes it immediately without waiting for next ping.
    const reportingBotId = 'bot-ack-reporting';
    const reportingWs = createMockSocket('gw_reporting_1', reportingBotId);
    h.gateway.handleOpen(reportingWs);
    await h.gateway.handleMessage(
      reportingWs,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          protocolFeatures: ['turn_ack'],
          activeTurnIds: [],
          agents: [{ id: reportingBotId, name: 'Reporting Bridge Bot' }],
        },
      }),
    );
    const resolvedReporting = (await h.dispatcher.listAgents()).find((a) => a.id === reportingBotId)!;
    const reportingTurnId = '66666666-6666-4666-8666-666666666666';
    const reportingDispatch = h.dispatcher.dispatchTurn(
      createTurnDispatchReq(resolvedReporting, h.channelId, reportingTurnId),
    );
    const sentReporting = reportingWs.sent.find(
      (f) => f.type === 'turn.requested' && f.turnId === reportingTurnId,
    );
    await h.gateway.handleMessage(
      reportingWs,
      JSON.stringify({
        type: 'bot.turn.ack',
        payload: { eventId: sentReporting!.eventId, turnId: reportingTurnId, botId: reportingBotId },
      }),
    );
    expect((await reportingDispatch).ok).toBe(true);
    expect(h.gateway.isTurnActiveOnConnectedBridge(reportingBotId, reportingTurnId)).toBe(true);

    h.gateway.clearActiveTurn(reportingBotId, reportingTurnId);
    expect(h.gateway.isTurnActiveOnConnectedBridge(reportingBotId, reportingTurnId)).toBe(false);
  });
});
