import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  AgentsDisconnectedEvent,
  BotGatewayAgentsConnectedEvent,
  PresenceChangedEvent,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { BotWsGateway } from '../../../realtime/gateways/bot-ws.gateway.js';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';
import { AgentDispatchListener } from '../listeners/agent-dispatch.listener.js';
import { TurnStateService } from '../services/turn-state.service.js';
import type { ResolvedAgent, TurnDispatchRequest } from './agent-adapter.interface.js';
import { AgentDispatcherService } from './agent-dispatcher.service.js';
import { BotGatewayDelegationTracker } from './bot-gateway-delegation.adapter.js';
import { BotGatewayDisconnectGraceTracker } from './bot-gateway-disconnect-grace.adapter.js';
import { BotGatewayRuntimeTracker } from './bot-gateway-runtime.adapter.js';
import { BotGatewayStaticServeTracker } from './bot-gateway-static-serve.adapter.js';
import { BotGatewayThreadExportTracker } from './bot-gateway-thread-export.adapter.js';
import { BotGatewayAdapter } from './bot-gateway.adapter.js';
import type { BotmuxAgentAdapter } from './botmux-agent.adapter.js';
import { WebhookAgentAdapter } from './webhook-agent.adapter.js';

function createMockSocket(connectionId: string, botUserId: string | null, isServerKey = false) {
  const sent: Array<{ type: string; payload?: Record<string, unknown>; turnId?: string; botId?: string }> = [];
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
      sent.push(JSON.parse(raw) as { type: string; payload?: Record<string, unknown>; turnId?: string; botId?: string });
    },
    close: vi.fn(),
  };
  return socket as unknown as GatewaySocket<BotGatewayWsData> & {
    readyState: number;
    sent: Array<{ type: string; payload?: Record<string, unknown>; turnId?: string; botId?: string }>;
  };
}

function createTurnDispatchReq(agent: ResolvedAgent, channelId: string, turnId: string): TurnDispatchRequest {
  return {
    agent,
    turnId,
    channel: { id: channelId, name: 'ops-test', kind: 'channel', topic: '', replyMode: 'follow_source' },
    replyThreadId: null,
    triggerMessage: {
      id: '77777777-7777-4777-8777-777777777777',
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
      asyncPush: true,
    },
    turnStartedAt: Date.now(),
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('BotGateway disconnect grace period & activeTurnIds reconnect recovery (real PGlite)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness(graceMs = 80) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-ws-grace-db-'));
    const db = await openChatDatabase({
      dataDir: path.join(tmpDir, 'pgdata'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });

    const events = new EventEmitter2();
    const disconnectGrace = new BotGatewayDisconnectGraceTracker({
      botDisconnectGraceMs: graceMs,
    } as AppConfigService);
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
    );

    const dispatcher = new AgentDispatcherService(
      db.prisma,
      botmuxStub,
      gateway,
      webhookAdapter,
      { authRequired: false } as AppConfigService,
    );

    const broadcasts: Array<{ event: { type: string; payload: Record<string, unknown> }; channel: unknown }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (event: { type: string; payload: Record<string, unknown> }, channel: unknown) => {
        broadcasts.push({ event, channel });
      }),
    };
    const reactionCalls: Array<{ op: 'working' | 'settled'; args: Record<string, unknown> }> = [];
    const turnReactions = {
      markTurnWorking: vi.fn(async (args: Record<string, unknown>) => {
        reactionCalls.push({ op: 'working', args });
      }),
      settleTurnReaction: vi.fn(async (args: Record<string, unknown>) => {
        reactionCalls.push({ op: 'settled', args });
      }),
    };

    const turnState = new TurnStateService(
      db.prisma,
      broadcast as never,
      {} as never,
      turnReactions as never,
    );

    const listener = new AgentDispatchListener(
      db.prisma,
      {
        requiresAgentMembership: () => false,
        isBotChannelMember: async () => true,
      } as never,
      { registerRuntimeProvider: vi.fn() } as never,
      dispatcher,
      gateway,
      botmuxStub,
      turnState,
      { completeActiveWorkingTurn: vi.fn(), settleBotTurn: vi.fn() } as never,
      {} as never,
    );
    listener.onModuleInit();

    const disconnectedEvents: AgentsDisconnectedEvent[] = [];
    const presenceEvents: PresenceChangedEvent[] = [];
    events.on(EventNames.AgentsDisconnected, (evt: AgentsDisconnectedEvent) => {
      disconnectedEvents.push(evt);
      void listener.handleAgentsDisconnected(evt);
    });
    events.on(EventNames.BotGatewayAgentsConnected, (evt: BotGatewayAgentsConnectedEvent) => {
      void listener.handleBotGatewayAgentsConnected(evt);
    });
    events.on(EventNames.PresenceChanged, (evt: PresenceChangedEvent) => {
      presenceEvents.push(evt);
    });

    const channelId = '11111111-1111-4111-8111-111111111111';
    await db.prisma.channel.create({
      data: { id: channelId, name: 'ops-test', kind: 'channel', visibility: 'public' },
    });

    cleanups.push(async () => {
      disconnectGrace.onModuleDestroy();
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return {
      db,
      gateway,
      disconnectGrace,
      dispatcher,
      turnState,
      broadcasts,
      reactionCalls,
      disconnectedEvents,
      presenceEvents,
      channelId,
    };
  }

  it('keeps UI presence & working turns steady across a brief reconnect within grace, recovers DB turns after long disconnect, and enforces ownership/silent/explicit-offline counterexamples', async () => {
    const h = await createHarness(80);
    const botA = 'bot-grace-a';
    const botB = 'bot-grace-b';
    const turnA = '22222222-2222-4222-8222-222222222222';
    const turnSilent = '33333333-3333-4333-8333-333333333333';
    const turnOtherBot = '44444444-4444-4444-8444-444444444444';
    const turnSettled = '55555555-5555-4555-8555-555555555555';
    const triggerA = '66666666-6666-4666-8666-666666666666';

    const now = Date.now();
    await h.db.prisma.asyncAgentTurn.createMany({
      data: [
        {
          id: turnA,
          channelId: h.channelId,
          settledSilently: false,
          context: {
            threadId: null,
            triggerMessageId: triggerA,
            agentRequestId: null,
            botId: botA,
            botName: 'Bot A',
            startedAt: now - 5_000,
            lastActivityAt: now - 2_000,
            phase: 'working',
            initialAdapterMeta: null,
            nextHop: 0,
          },
        },
        {
          id: turnSilent,
          channelId: h.channelId,
          settledSilently: false,
          context: {
            threadId: null,
            triggerMessageId: null,
            agentRequestId: null,
            botId: botA,
            botName: 'Bot A',
            startedAt: now - 4_000,
            phase: 'working',
            silent: true,
            initialAdapterMeta: { silent: true },
            nextHop: 0,
          },
        },
        {
          id: turnOtherBot,
          channelId: h.channelId,
          settledSilently: false,
          context: {
            threadId: null,
            triggerMessageId: null,
            agentRequestId: null,
            botId: botB,
            botName: 'Bot B',
            startedAt: now - 4_000,
            phase: 'working',
            initialAdapterMeta: null,
            nextHop: 0,
          },
        },
        {
          id: turnSettled,
          channelId: h.channelId,
          settledSilently: true,
          context: {
            threadId: null,
            triggerMessageId: null,
            agentRequestId: null,
            botId: botA,
            botName: 'Bot A',
            startedAt: now - 6_000,
            phase: 'working',
            initialAdapterMeta: null,
            nextHop: 0,
          },
        },
      ],
    });

    // Seed active in-memory working turn for botA
    h.turnState.setActiveTurn(turnA, {
      turnId: turnA,
      channelId: h.channelId,
      threadId: null,
      triggerMessageId: triggerA,
      agentRequestId: null,
      botId: botA,
      botName: 'Bot A',
      startedAt: now - 5_000,
      phase: 'working',
      initialAdapterMeta: null,
      nextHop: 0,
    });

    // 1. Connect botA with activeTurnIds
    const ws1 = createMockSocket('conn-1', botA);
    h.gateway.handleOpen(ws1);
    await h.gateway.handleMessage(
      ws1,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          agents: [{ id: botA, name: 'Bot A', cliId: 'antigravity', capabilities: ['progress_steps'] }],
          activeTurnIds: [turnA],
        },
      }),
    );
    expect(h.gateway.isAgentOnline(botA)).toBe(true);

    // 2. Brief WS blip (code 1006): handleClose must NOT drop UI presence or clear activeTurn within grace
    await h.gateway.handleClose(ws1);
    // Live socket is closed immediately (dispatch fails fast), while grace preserves UI presence & active turn
    expect(h.gateway.isAgentOnline(botA)).toBe(false);
    expect(h.gateway.getAgentPresence(botA)?.online).toBe(true);
    expect(h.gateway.isTurnActiveOnConnectedBridge(botA, turnA)).toBe(true);
    expect((await h.dispatcher.listAgents()).find((a) => a.id === botA)?.online).toBe(true);
    expect(h.disconnectedEvents).toHaveLength(0);
    expect(h.turnState.hasActiveTurn(turnA)).toBe(true);
    expect(h.broadcasts.filter((b) => b.event.type === 'agent.idle')).toHaveLength(0);

    // 3. Reconnect within grace (30ms < 80ms) -> cancels grace timer, zero offline flicker & no duplicate agent.working
    await wait(25);
    const ws2 = createMockSocket('conn-2', botA);
    h.gateway.handleOpen(ws2);
    await h.gateway.handleMessage(
      ws2,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          agents: [{ id: botA, name: 'Bot A', cliId: 'antigravity', capabilities: ['progress_steps'] }],
          activeTurnIds: [turnA],
        },
      }),
    );
    await wait(110); // Past original 80ms grace window
    expect(h.disconnectedEvents).toHaveLength(0);
    expect(h.turnState.hasActiveTurn(turnA)).toBe(true);
    expect(h.broadcasts.filter((b) => b.event.type === 'agent.idle')).toHaveLength(0);
    expect(h.broadcasts.filter((b) => b.event.type === 'agent.working')).toHaveLength(0);

    // 4. Genuine outage > grace window (80ms) -> disconnects cleanly, clears active turn, broadcasts agent.idle
    await h.gateway.handleClose(ws2);
    await wait(120);
    expect(h.disconnectedEvents).toHaveLength(1);
    expect(h.disconnectedEvents[0]?.agentIds).toEqual([botA]);
    expect(h.gateway.getAgentPresence(botA)).toBeNull();
    expect((await h.dispatcher.listAgents()).find((a) => a.id === botA)?.online).toBe(false);
    expect(h.turnState.hasActiveTurn(turnA)).toBe(false);
    expect(h.broadcasts.some((b) => b.event.type === 'agent.idle' && b.event.payload.turnId === turnA)).toBe(true);
    expect(h.reactionCalls.some((r) => r.op === 'settled' && r.args.status === 'disconnected')).toBe(true);

    // 5. Reconnect AFTER outage with activeTurnIds (incl. counterexamples: silent, other-bot spoof, settled, invalid UUID)
    h.broadcasts.length = 0;
    h.reactionCalls.length = 0;
    const ws3 = createMockSocket('conn-3', botA);
    h.gateway.handleOpen(ws3);
    await h.gateway.handleMessage(
      ws3,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          agents: [{ id: botA, name: 'Bot A', cliId: 'antigravity', capabilities: ['progress_steps'] }],
          activeTurnIds: [turnA, turnSilent, turnOtherBot, turnSettled, 'not-a-valid-uuid'],
        },
      }),
    );
    await wait(40); // Let async event listener complete PGlite restore

    // Restored own non-silent turnA: back in memory, broadcast agent.working, reaction working, DB lastActivityAt refreshed
    expect(h.turnState.hasActiveTurn(turnA)).toBe(true);
    expect((await h.dispatcher.listAgents()).find((a) => a.id === botA)?.online).toBe(true);
    const workingBroadcasts = h.broadcasts.filter((b) => b.event.type === 'agent.working');
    expect(workingBroadcasts).toHaveLength(1);
    expect(workingBroadcasts[0]?.event.payload).toMatchObject({ turnId: turnA, botId: botA });
    expect(h.reactionCalls.some((r) => r.op === 'working' && r.args.messageId === triggerA)).toBe(true);

    const dbRowA = await h.db.prisma.asyncAgentTurn.findUnique({ where: { id: turnA } });
    const refreshedActivity = Number((dbRowA?.context as Record<string, unknown>)?.lastActivityAt ?? 0);
    expect(refreshedActivity).toBeGreaterThan(now - 1_500);

    // Counterexample: silent turn restored quietly in memory without public agent.working broadcast
    expect(h.turnState.hasActiveTurn(turnSilent)).toBe(true);
    // Counterexample: cross-bot spoof turnOtherBot MUST NOT be restored
    expect(h.turnState.hasActiveTurn(turnOtherBot)).toBe(false);
    // Counterexample: already settled_silently turn MUST NOT be restored
    expect(h.turnState.hasActiveTurn(turnSettled)).toBe(false);

    // 6. Counterexample: explicit bot.presence offline bypasses grace period and disconnects immediately on close
    await h.gateway.handleMessage(
      ws3,
      JSON.stringify({ type: 'bot.presence', payload: { agentId: botA, status: 'offline' } }),
    );
    await h.gateway.handleClose(ws3);
    expect(h.disconnectedEvents).toHaveLength(2);
    expect(h.gateway.getAgentPresence(botA)).toBeNull();
    expect(h.turnState.hasActiveTurn(turnA)).toBe(false);
  });

  it('holds new turn dispatches during disconnect grace and delivers seamlessly on reconnect, while failing fast or cleanly on counterexamples', async () => {
    const h = await createHarness(120);
    const botA = 'bot-dispatch-grace-a';
    const botSrv = 'bot-dispatch-grace-srv';
    const botOffline = 'bot-dispatch-never-online';

    // 1. Per-bot key reconnect during grace delivers pending dispatchTurn without 当前离线
    const ws1 = createMockSocket('conn-d1', botA);
    h.gateway.handleOpen(ws1);
    await h.gateway.handleMessage(
      ws1,
      JSON.stringify({
        type: 'bot.hello',
        payload: { agents: [{ id: botA, name: 'shuihu-qa-bot', cliId: 'codex-app' }] },
      }),
    );
    const resolvedA = (await h.dispatcher.listAgents()).find((a) => a.id === botA)!;
    expect(resolvedA).toBeTruthy();

    await h.gateway.handleClose(ws1);
    expect(h.gateway.isAgentOnline(botA)).toBe(false);

    const turnId1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pendingDispatch = h.dispatcher.dispatchTurn(createTurnDispatchReq(resolvedA, h.channelId, turnId1));

    await wait(30);
    const ws2 = createMockSocket('conn-d2', botA);
    h.gateway.handleOpen(ws2);

    const res1 = await pendingDispatch;
    expect(res1.ok).toBe(true);
    expect(res1.adapterType).toBe('gateway');
    expect(ws2.sent.some((f) => f.type === 'turn.requested' && f.turnId === turnId1)).toBe(true);

    // 2. Server-key reconnect via bot.hello delivers multiple concurrent pending turns AFTER bot.welcome
    const srvWs1 = createMockSocket('conn-srv-1', null, true);
    h.gateway.handleOpen(srvWs1);
    await h.gateway.handleMessage(
      srvWs1,
      JSON.stringify({
        type: 'bot.hello',
        payload: { agents: [{ id: botSrv, name: 'Srv Bot', cliId: 'antigravity' }] },
      }),
    );
    const resolvedSrv = (await h.dispatcher.listAgents()).find((a) => a.id === botSrv)!;
    await h.gateway.handleClose(srvWs1);

    const turnId2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const turnId3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const p2 = h.dispatcher.dispatchTurn(createTurnDispatchReq(resolvedSrv, h.channelId, turnId2));
    const p3 = h.dispatcher.dispatchTurn(createTurnDispatchReq(resolvedSrv, h.channelId, turnId3));

    await wait(25);
    const srvWs2 = createMockSocket('conn-srv-2', null, true);
    h.gateway.handleOpen(srvWs2);
    await h.gateway.handleMessage(
      srvWs2,
      JSON.stringify({
        type: 'bot.hello',
        payload: { agents: [{ id: botSrv, name: 'Srv Bot', cliId: 'antigravity' }] },
      }),
    );

    const [res2, res3] = await Promise.all([p2, p3]);
    expect(res2.ok).toBe(true);
    expect(res3.ok).toBe(true);
    expect(srvWs2.sent[0]?.type).toBe('bot.welcome');
    expect(srvWs2.sent.filter((f) => f.type === 'turn.requested').map((f) => f.turnId)).toEqual([
      turnId2,
      turnId3,
    ]);

    // 3. Counterexample: truly offline agent (not in grace) fails fast without waiting graceMs
    await h.dispatcher.upsertAgents([
      { agentId: botOffline, defaultName: 'Offline Bot', adapterType: 'gateway' },
    ]);
    const resolvedOffline = (await h.dispatcher.listAgents()).find((a) => a.id === botOffline)!;
    const tFast0 = Date.now();
    const fastRes = await h.dispatcher.dispatchTurn(
      createTurnDispatchReq(resolvedOffline, h.channelId, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
    );
    expect(fastRes.ok).toBe(false);
    expect(fastRes.error).toContain('当前离线');
    expect(Date.now() - tFast0).toBeLessThan(60);

    // 4. Counterexample: agent does not reconnect before grace expiry -> resolves offline cleanly
    await h.gateway.handleClose(ws2);
    const expiredRes = await h.dispatcher.dispatchTurn(
      createTurnDispatchReq(resolvedA, h.channelId, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'),
    );
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.error).toContain('当前离线');

    // 5. Counterexample: closeAll() cancels grace and wakes waiting dispatches immediately with ok=false
    await h.gateway.handleClose(srvWs2);
    const tCancel0 = Date.now();
    const cancelPending = h.dispatcher.dispatchTurn(
      createTurnDispatchReq(resolvedSrv, h.channelId, 'ffffffff-ffff-4fff-8fff-ffffffffffff'),
    );
    await wait(15);
    h.gateway.closeAll();
    const cancelRes = await cancelPending;
    expect(cancelRes.ok).toBe(false);
    expect(cancelRes.error).toContain('当前离线');
    expect(Date.now() - tCancel0).toBeLessThan(80);

    // 6. Counterexample: socket already closed on reconnect does not throw and fails cleanly
    const wsDead1 = createMockSocket('conn-dead-1', botA);
    h.gateway.handleOpen(wsDead1);
    await h.gateway.handleClose(wsDead1);
    const deadPending = h.dispatcher.dispatchTurn(
      createTurnDispatchReq(resolvedA, h.channelId, '99999999-9999-4999-8999-999999999999'),
    );
    await wait(15);
    const wsDead2 = createMockSocket('conn-dead-2', botA);
    wsDead2.readyState = WebSocket.CLOSED;
    h.gateway.handleOpen(wsDead2);
    const deadRes = await deadPending;
    expect(deadRes.ok).toBe(false);
    expect(deadRes.error).toContain('当前离线');
  });

  it('prefers genuinely connected duplicate-name bots over grace-period reconnecting bots in plain-text mentions, while still keeping a lone reconnecting bot selectable', async () => {
    const h = await createHarness(180);

    const botConnected = 'bot-dup-connected';
    const botReconnecting = 'bot-dup-reconnecting';
    const botOffline = 'bot-dup-offline';
    const botLone = 'bot-lone-reconnecting';

    await h.dispatcher.upsertAgents([
      { agentId: botConnected, defaultName: 'Shared Bot', adapterType: 'gateway' },
      { agentId: botReconnecting, defaultName: 'Shared Bot', adapterType: 'gateway' },
      { agentId: botOffline, defaultName: 'Shared Bot', adapterType: 'gateway', touchLastSeen: false },
      { agentId: botLone, defaultName: 'Solo Grace Bot', adapterType: 'gateway' },
    ]);

    const wsConnected = createMockSocket('conn-dup-a', botConnected);
    const wsReconnecting = createMockSocket('conn-dup-b', botReconnecting);
    const wsLone = createMockSocket('conn-lone', botLone);
    h.gateway.handleOpen(wsConnected);
    h.gateway.handleOpen(wsReconnecting);
    h.gateway.handleOpen(wsLone);

    // Disconnect botReconnecting and botLone -> both enter grace window (online=true, reconnecting=true)
    await h.gateway.handleClose(wsReconnecting);
    await h.gateway.handleClose(wsLone);

    const agents = await h.dispatcher.listAgents();
    const resolvedConnected = agents.find((a) => a.id === botConnected)!;
    const resolvedReconnecting = agents.find((a) => a.id === botReconnecting)!;
    const resolvedLone = agents.find((a) => a.id === botLone)!;

    expect(resolvedConnected.online).toBe(true);
    expect(resolvedConnected.reconnecting).toBeUndefined();
    expect(resolvedReconnecting.online).toBe(true);
    expect(resolvedReconnecting.reconnecting).toBe(true);
    expect(resolvedLone.online).toBe(true);
    expect(resolvedLone.reconnecting).toBe(true);

    // 1. Duplicate-name plain-text @ mention prefers the genuinely connected instance only
    const dupMatches = h.dispatcher.findMentionedAgents('@Shared Bot please check', agents);
    expect(dupMatches.map((a) => a.id)).toEqual([botConnected]);

    // 2. Counterexample: a lone reconnecting bot (no connected duplicate) is still selected
    const loneMatches = h.dispatcher.findMentionedAgents('@Solo Grace Bot please check', agents);
    expect(loneMatches.map((a) => a.id)).toEqual([botLone]);

    // 3. Counterexample: if all same-name bots are in grace (none connected), grace bots remain selectable
    await h.gateway.handleClose(wsConnected);
    const bothInGrace = await h.dispatcher.listAgents();
    const fallbackMatches = h.dispatcher.findMentionedAgents('@Shared Bot please check', bothInGrace);
    expect(fallbackMatches.map((a) => a.id).sort()).toEqual([botConnected, botReconnecting].sort());
  });
});
