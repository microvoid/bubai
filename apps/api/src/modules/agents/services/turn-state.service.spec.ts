import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { ChatPrismaClient } from '@bubai/db';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import type { ChatWsData, GatewaySocket } from '../../../realtime/interfaces/gateway-socket.interface.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { BotmuxTurnPollScheduler } from '../schedulers/botmux-turn-poll.scheduler.js';
import type { TurnReactionsService } from './turn-reactions.service.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService, type ActiveWorkingTurnRecord } from './turn-state.service.js';

function createActiveTurn(overrides: Partial<ActiveWorkingTurnRecord> = {}): ActiveWorkingTurnRecord {
  return {
    turnId: '11111111-1111-4111-8111-111111111111',
    channelId: 'ch-1',
    threadId: null,
    triggerMessageId: 'trig-1',
    agentRequestId: null,
    botId: 'bot-1',
    botName: 'Ops Bot',
    startedAt: 1000,
    phase: 'connecting',
    initialAdapterMeta: null,
    nextHop: 0,
    ...overrides,
  };
}

function createPlaceholderRow(overrides: Partial<MessageRow> = {}): MessageRow {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    channelId: 'ch-1',
    threadId: null,
    replyToId: null,
    agentRequestId: null,
    senderUserId: null,
    senderAgentId: 'bot-1',
    content: '',
    card: { title: 'Ops Bot', status: 'running', phase: 'connecting', startedAt: 1000 },
    attachments: null,
    botmuxSessionId: null,
    adapterMeta: null,
    createdAt: new Date(1000),
    updatedAt: null,
    deletedAt: null,
    ...overrides,
  } as MessageRow;
}

function createHarness() {
  const broadcastChannel = vi.fn<(event: unknown, channel: unknown) => Promise<void>>(async () => {});
  const executeRaw = vi.fn(async (_sql: unknown) => 1);
  const updateManyAndReturn = vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => [
    createPlaceholderRow({
      id: where.id,
      card: data.card as MessageRow['card'],
      adapterMeta: lastPlaceholderAdapterMeta,
    }),
  ]);
  let lastPlaceholderAdapterMeta: Record<string, unknown> | null = null;

  const prisma = {
    $executeRaw: executeRaw,
    message: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      updateManyAndReturn,
    },
  };
  const messageMapper = {
    getReactionsForMessages: vi.fn(async () => new Map()),
    formatMessageRow: vi.fn((row: MessageRow) => ({ id: row.id, card: row.card })),
  };
  const turnReactions = {
    settleTurnReaction: vi.fn(async () => {}),
  };

  const service = new TurnStateService(
    prisma as unknown as ChatPrismaClient,
    { broadcastChannel } as unknown as BroadcastService,
    messageMapper as unknown as MessageMapper,
    turnReactions as unknown as TurnReactionsService,
  );

  return {
    service,
    broadcastChannel,
    executeRaw,
    setMockPlaceholderAdapterMeta: (meta: Record<string, unknown> | null) => {
      lastPlaceholderAdapterMeta = meta;
    },
  };
}

describe('TurnStateService silent turn suppression', () => {
  it('skips silent turns in listPublicWorkingTurns', () => {
    const { service } = createHarness();
    const silentFlag = createActiveTurn({ turnId: 'turn-silent-flag', silent: true });
    const silentMeta = createActiveTurn({
      turnId: 'turn-silent-meta',
      initialAdapterMeta: { scheduleId: 'sched-1', silent: true },
    });
    const visibleNormal = createActiveTurn({ turnId: 'turn-visible' });
    const hiddenChannel = createActiveTurn({ turnId: 'turn-other-ch', channelId: 'ch-2' });

    service.setActiveTurn(silentFlag.turnId, silentFlag);
    service.setActiveTurn(silentMeta.turnId, silentMeta);
    service.setActiveTurn(visibleNormal.turnId, visibleNormal);
    service.setActiveTurn(hiddenChannel.turnId, hiddenChannel);

    const list = service.listPublicWorkingTurns(new Set(['ch-1']));
    expect(list.map((item) => item.turnId)).toEqual(['turn-visible']);
  });

  it('suppresses agent.working broadcast on applyActiveTurnProgress for silent turns', async () => {
    const { service, broadcastChannel } = createHarness();
    const progress = {
      activeLabel: 'Checking logs',
      toolCount: 1,
      steps: [{ id: 'step-1', kind: 'tool' as const, label: 'Read logs', status: 'running' as const }],
    };

    const silentTurn = createActiveTurn({ turnId: '33333333-3333-4333-8333-333333333333', silent: true });
    const silentPayload = await service.applyActiveTurnProgress(silentTurn, progress);
    expect(silentPayload).not.toBeNull();
    expect(broadcastChannel).not.toHaveBeenCalled();

    const normalTurn = createActiveTurn({ turnId: '44444444-4444-4444-8444-444444444444' });
    const normalPayload = await service.applyActiveTurnProgress(normalTurn, progress);
    expect(normalPayload).not.toBeNull();
    expect(broadcastChannel).toHaveBeenCalledTimes(1);
    expect(broadcastChannel).toHaveBeenCalledWith(
      { type: 'agent.working', payload: normalPayload },
      normalTurn.channelId,
    );
  });

  it('suppresses message.updated broadcast on applyMessageProgress for silent placeholder messages while emitting schedule.progress only for scheduled runs', async () => {
    const { service, broadcastChannel, setMockPlaceholderAdapterMeta } = createHarness();
    const progress = {
      activeLabel: 'Checking metrics',
      toolCount: 1,
      steps: [{ id: 'step-1', kind: 'tool' as const, label: 'Query metrics', status: 'running' as const }],
    };

    // Silent non-scheduled placeholder -> 0 broadcasts
    const plainSilentMeta = { silent: true };
    setMockPlaceholderAdapterMeta(plainSilentMeta);
    const plainSilentRow = createPlaceholderRow({ adapterMeta: plainSilentMeta });
    const plainSilentUpdated = await service.applyMessageProgress(plainSilentRow, progress);
    expect(plainSilentUpdated).not.toBeNull();
    expect(broadcastChannel).not.toHaveBeenCalled();

    // Silent scheduled placeholder -> NO message.updated, only lightweight schedule.progress
    const silentMeta = { scheduleId: 'sched-1', silent: true };
    setMockPlaceholderAdapterMeta(silentMeta);
    const silentRow = createPlaceholderRow({ adapterMeta: silentMeta });
    const silentUpdated = await service.applyMessageProgress(silentRow, progress);
    expect(silentUpdated).not.toBeNull();
    expect(broadcastChannel).toHaveBeenCalledTimes(1);
    expect((broadcastChannel.mock.calls[0][0] as { type: string }).type).toBe('schedule.progress');

    setMockPlaceholderAdapterMeta(null);
    const normalRow = createPlaceholderRow({ id: '55555555-5555-4555-8555-555555555555', adapterMeta: null });
    const normalUpdated = await service.applyMessageProgress(normalRow, progress);
    expect(normalUpdated).not.toBeNull();
    expect(broadcastChannel).toHaveBeenCalledTimes(2);
    expect((broadcastChannel.mock.calls[1][0] as { type: string }).type).toBe('message.updated');
  });

  it('suppresses agent.idle broadcast on clearWorkingTurnsForAgents for silent turns', async () => {
    const { service, broadcastChannel } = createHarness();
    const silentTurn = createActiveTurn({ turnId: 'turn-silent', botId: 'bot-1', silent: true });
    const normalTurn = createActiveTurn({ turnId: 'turn-normal', botId: 'bot-1' });
    service.setActiveTurn(silentTurn.turnId, silentTurn);
    service.setActiveTurn(normalTurn.turnId, normalTurn);

    await service.clearWorkingTurnsForAgents(['bot-1']);

    expect(service.hasActiveTurn(silentTurn.turnId)).toBe(false);
    expect(service.hasActiveTurn(normalTurn.turnId)).toBe(false);
    expect(broadcastChannel).toHaveBeenCalledTimes(1);
    expect(broadcastChannel.mock.calls[0][0]).toEqual({
      type: 'agent.idle',
      payload: {
        turnId: 'turn-normal',
        channelId: 'ch-1',
        threadId: null,
        botId: 'bot-1',
      },
    });
  });
});

describe('TurnStateService progress merge & DB write throttling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('merges lastActivityAt/phase/progress into 1 UPDATE, immediately writes on phase change, throttles progress DB writes to >=1.5s, and throttles pure activity touches to >=30s while keeping WS broadcasts instant', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const { service, broadcastChannel, executeRaw } = createHarness();
    const turn = createActiveTurn({
      turnId: '66666666-6666-4666-8666-666666666666',
      phase: 'connecting',
    });

    const snap = (label: string, stepId: string) => ({
      activeLabel: label,
      toolCount: 1,
      steps: [{ id: stepId, kind: 'tool' as const, label, status: 'running' as const }],
    });

    // 1. Phase transition connecting -> working: exactly 1 merged DB UPDATE + instant WS broadcast
    await service.applyActiveTurnProgress(turn, snap('Step 1', 's1'));
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(broadcastChannel).toHaveBeenCalledTimes(1);
    const firstSql = String(
      (executeRaw.mock.calls[0]?.[0] as { strings?: readonly string[] } | undefined)?.strings?.join(' ') ?? '',
    );
    expect(firstSql).toContain('lastActivityAt');
    expect(firstSql).toContain('{phase}');
    expect(firstSql).toContain('{progress}');

    // 2. 400ms later, new progress: in-memory + WS broadcast immediately, DB write throttled (<1.5s)
    vi.advanceTimersByTime(400);
    await service.applyActiveTurnProgress(turn, snap('Step 2', 's2'));
    expect(turn.progress?.activeLabel).toBe('Step 2');
    expect(broadcastChannel).toHaveBeenCalledTimes(2);
    expect(executeRaw).toHaveBeenCalledTimes(1);

    // 3. 1200ms later (total 1600ms >= 1500ms): DB write executes once more + WS broadcast
    vi.advanceTimersByTime(1_200);
    await service.applyActiveTurnProgress(turn, snap('Step 3', 's3'));
    expect(broadcastChannel).toHaveBeenCalledTimes(3);
    expect(executeRaw).toHaveBeenCalledTimes(2);

    // 4. Pure touchActiveTurn (or unchanged progress) within 30s does NOT hit DB
    vi.advanceTimersByTime(10_000);
    await service.touchActiveTurn(turn);
    await service.applyActiveTurnProgress(turn, snap('Step 3', 's3'));
    expect(executeRaw).toHaveBeenCalledTimes(2);

    // 5. After >= 30s since last activity write, pure touchActiveTurn writes once
    vi.advanceTimersByTime(21_000);
    await service.touchActiveTurn(turn);
    expect(executeRaw).toHaveBeenCalledTimes(3);
  });
});

describe('TurnSettlementService atomic DELETE, BotmuxTurnPollScheduler 2s/30s split, and Channel/Broadcast TTL caches', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('TurnSettlementService uses atomic DELETE ... RETURNING id and explicit 15s transaction timeout for non-silent completion', async () => {
    const queryRawCalls: string[] = [];
    const deleteManySpy = vi.fn();
    let capturedTxOpts: unknown;

    const turnId = '77777777-7777-4777-8777-777777777777';
    const channelId = '88888888-8888-4888-8888-888888888888';
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => {
        capturedTxOpts = opts;
        return fn({
          $queryRaw: vi.fn(async (sql: { strings?: readonly string[] }) => {
            queryRawCalls.push(sql?.strings?.join(' ') ?? '');
            return [{ id: turnId }];
          }),
          message: {
            createManyAndReturn: vi.fn(async () => [
              {
                id: turnId,
                channelId,
                threadId: null,
                senderAgentId: 'bot-1',
                content: 'Done!',
                card: { title: 'Bot 1', status: 'completed' },
                createdAt: new Date(),
                updatedAt: new Date(),
                deletedAt: null,
              },
            ]),
          },
          asyncAgentTurn: { deleteMany: deleteManySpy },
        });
      }),
      channel: { findUnique: vi.fn(async () => null) },
    };

    const turnState = new TurnStateService(
      prisma as unknown as ChatPrismaClient,
      { broadcastChannel: vi.fn(async () => {}) } as unknown as BroadcastService,
      { getReactionsForMessages: vi.fn(async () => new Map()), formatMessageRow: vi.fn((r) => r) } as unknown as MessageMapper,
      { settleTurnReaction: vi.fn(async () => {}) } as unknown as TurnReactionsService,
    );

    const settlement = new TurnSettlementService(
      prisma as unknown as ChatPrismaClient,
      new EventEmitter2(),
      { broadcastChannel: vi.fn(async () => {}) } as unknown as BroadcastService,
      { isBotChannelMember: vi.fn(async () => true) } as unknown as ChannelAccessPolicy,
      { getReactionsForMessages: vi.fn(async () => new Map()), formatMessageRow: vi.fn((r) => r) } as unknown as MessageMapper,
      { settleTurnReaction: vi.fn(async () => {}) } as unknown as TurnReactionsService,
      turnState,
      { mergeAgentMentionHop: vi.fn(() => null) } as never,
      { removeTurnPermissions: vi.fn(async () => {}) } as never,
      { settleRunInTransaction: vi.fn(async () => null), emitUpdated: vi.fn(async () => {}) } as never,
    );

    const outcome = await settlement.completeActiveWorkingTurn(
      createActiveTurn({ turnId, channelId }),
      { content: 'Done!', status: 'completed' },
    );

    expect(outcome).toMatchObject({ settled: true });
    expect(capturedTxOpts).toEqual({ maxWait: 5_000, timeout: 15_000 });
    expect(queryRawCalls).toHaveLength(1);
    expect(queryRawCalls[0]).toContain('DELETE FROM async_agent_turns');
    expect(queryRawCalls[0]).not.toContain('UPDATE async_agent_turns');
    expect(deleteManySpy).not.toHaveBeenCalled();
  });

  it('BotmuxTurnPollScheduler keeps Botmux poll at 2s and splits expireUntrackedBotTurns to 30s', async () => {
    vi.useFakeTimers();
    const pollBotmuxTurns = vi.fn(async () => {});
    const expireUntrackedBotTurns = vi.fn(async () => {});
    const scheduler = new BotmuxTurnPollScheduler(
      new EventEmitter2(),
      { getSessions: vi.fn(async () => []), getPendingAsks: vi.fn(async () => []) } as never,
      { subscribeEvents: vi.fn() } as never,
      { syncBotmuxAndSeedDefaults: vi.fn(async () => {}) } as never,
      { pollBotmuxTurns, expireUntrackedBotTurns } as never,
    );

    await scheduler.onModuleInit();
    try {
      await vi.advanceTimersByTimeAsync(10_500);
      expect(pollBotmuxTurns.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(expireUntrackedBotTurns).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(20_000);
      expect(expireUntrackedBotTurns).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.onModuleDestroy();
    }
  });

  it('caches ChannelAccessPolicy.isBotChannelMember and BroadcastService private channel members with immediate invalidation', async () => {
    const memberFindFirst = vi.fn(async () => ({ id: 'cm-1' }));
    const memberFindMany = vi.fn(async () => [{ userId: 'u-1' }]);
    const prisma = {
      channelMember: {
        findFirst: memberFindFirst,
        findMany: memberFindMany,
      },
    } as unknown as ChatPrismaClient;

    const policy = new ChannelAccessPolicy(
      prisma,
      { authRequired: true } as never,
      { isOrgMember: vi.fn(async () => true) } as never,
    );
    expect(await policy.isBotChannelMember('ch-1', 'bot-1')).toBe(true);
    expect(await policy.isBotChannelMember('ch-1', 'bot-1')).toBe(true);
    expect(memberFindFirst).toHaveBeenCalledTimes(1);

    memberFindFirst.mockResolvedValueOnce(null as never);
    policy.invalidateBotChannelMember('ch-1', 'bot-1');
    expect(await policy.isBotChannelMember('ch-1', 'bot-1')).toBe(false);
    expect(memberFindFirst).toHaveBeenCalledTimes(2);

    const broadcast = new BroadcastService(prisma, {
      listOrgMemberIds: vi.fn(async () => new Set(['u-1', 'u-2'])),
    } as never);
    const makeWs = (userId: string) =>
      ({
        readyState: WebSocket.OPEN,
        data: { kind: 'chat', userId, organizationId: 'org-1', authenticated: true },
        send: vi.fn(),
        close: vi.fn(),
      }) as unknown as GatewaySocket<ChatWsData>;
    const ws1 = makeWs('u-1');
    const ws2 = makeWs('u-2');
    broadcast.addClient(ws1);
    broadcast.addClient(ws2);

    const privateChannel = {
      id: 'ch-priv',
      kind: 'channel',
      visibility: 'private',
      organizationId: 'org-1',
    } as never;

    expect(await broadcast.channelRecipients(privateChannel)).toEqual([ws1]);
    expect(await broadcast.channelRecipients(privateChannel)).toEqual([ws1]);
    expect(memberFindMany).toHaveBeenCalledTimes(1);

    memberFindMany.mockResolvedValueOnce([{ userId: 'u-1' }, { userId: 'u-2' }]);
    broadcast.invalidateChannelMembers('ch-priv');
    expect(await broadcast.channelRecipients(privateChannel)).toEqual([ws1, ws2]);
    expect(memberFindMany).toHaveBeenCalledTimes(2);
  });

  it('stamps server monotonic clock on progress.updatedAt and ignores future-skewed client clocks', async () => {
    const updateManyAndReturn = vi.fn(async ({ data }: { data: { card: { progress?: { updatedAt?: number } } } }) => [
      {
        id: '11111111-1111-4111-8111-111111111111',
        channelId: 'ch-skew',
        threadId: null,
        senderAgentId: 'bot-1',
        content: '',
        card: data.card,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
    ]);
    const executeRaw = vi.fn(async () => 1);
    const prisma = {
      $executeRaw: executeRaw,
      message: { updateManyAndReturn },
    } as unknown as ChatPrismaClient;

    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const turnState = new TurnStateService(
      prisma,
      {
        broadcastChannel: vi.fn(async (evt: { type: string; payload: Record<string, unknown> }) => {
          broadcasts.push(evt);
        }),
      } as unknown as BroadcastService,
      {
        getReactionsForMessages: vi.fn(async () => new Map()),
        formatMessageRow: vi.fn((r) => r),
      } as unknown as MessageMapper,
      { settleTurnReaction: vi.fn(async () => {}) } as unknown as TurnReactionsService,
    );

    const futureClientTs = Date.now() + 60_000;
    const beforeMs = Date.now();
    const updatedMsg = await turnState.applyMessageProgress(
      {
        id: '11111111-1111-4111-8111-111111111111',
        channelId: 'ch-skew',
        threadId: null,
        senderAgentId: 'bot-1',
        content: '',
        card: { title: 'Bot 1', status: 'running', startedAt: beforeMs - 1_000 },
        createdAt: new Date(beforeMs - 1_000),
        updatedAt: new Date(beforeMs - 1_000),
        deletedAt: null,
      } as never,
      {
        toolCount: 1,
        steps: [{ id: 's1', kind: 'shell', label: 'Run command', status: 'running' }],
        updatedAt: futureClientTs,
      },
    );
    const afterMs = Date.now();
    const msgProgressTs = updatedMsg?.card?.progress?.updatedAt ?? 0;
    expect(msgProgressTs).toBeGreaterThanOrEqual(beforeMs);
    expect(msgProgressTs).toBeLessThanOrEqual(afterMs);
    expect(msgProgressTs).toBeLessThan(futureClientTs);

    const activeTurn = createActiveTurn({ turnId: '22222222-2222-4222-8222-222222222222', channelId: 'ch-skew' });
    const activePayload = await turnState.applyActiveTurnProgress(activeTurn, {
      toolCount: 1,
      steps: [{ id: 's2', kind: 'read', label: 'Read file', status: 'running' }],
      updatedAt: futureClientTs,
    });
    const activeProgressTs = activePayload?.progress?.updatedAt ?? 0;
    expect(activeProgressTs).toBeGreaterThanOrEqual(beforeMs);
    expect(activeProgressTs).toBeLessThanOrEqual(Date.now());
    expect(activeProgressTs).toBeLessThan(futureClientTs);
  });
});
