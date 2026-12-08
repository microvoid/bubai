import { describe, expect, test } from 'bun:test';
import { TurnSettlementService } from '../../apps/api/src/modules/agents/services/turn-settlement.service.js';
import type { ActiveWorkingTurnRecord } from '../../apps/api/src/modules/agents/services/turn-state.service.js';
import type { MessageRow } from '../../apps/api/src/common/events/domain-events.js';

function createHarness() {
  const activeTurns = new Map<string, ActiveWorkingTurnRecord>();
  const broadcasts: Array<{ event: any; channel: any }> = [];
  const deletedPermissions: string[] = [];
  const settledReactions: any[] = [];
  const createdMessages: any[] = [];
  const scheduleSettlementCalls: any[] = [];
  const runningPlaceholders = new Map<string, MessageRow>();

  const prisma = {
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      const tx = {
        $queryRaw: async () => [{ id: 'claimed' }],
        asyncAgentTurn: {
          deleteMany: async () => ({ count: 1 }),
        },
        message: {
          createManyAndReturn: async ({ data }: any) =>
            data.map((row: any) => {
              const created = {
                id: row.id ?? 'msg-created',
                channelId: row.channelId,
                threadId: row.threadId ?? null,
                senderAgentId: row.senderAgentId,
                content: row.content,
                card: row.card,
                adapterMeta: row.adapterMeta,
                createdAt: new Date(),
                updatedAt: new Date(),
                deletedAt: null,
              };
              createdMessages.push(created);
              return created;
            }),
          updateManyAndReturn: async ({ where, data }: any) => {
            const row = runningPlaceholders.get(where.id);
            if (!row || row.deletedAt || row.card?.status !== 'running') return [];
            const updated: MessageRow = {
              ...row,
              content: data.content ?? row.content,
              card: data.card ?? row.card,
              adapterMeta: data.adapterMeta ?? row.adapterMeta,
              deletedAt: data.deletedAt ?? row.deletedAt,
              updatedAt: data.updatedAt ?? new Date(),
            };
            runningPlaceholders.set(row.id, updated);
            return [updated];
          },
        },
      };
      return fn(tx);
    },
    agentScheduleRun: {
      findMany: async () => [],
    },
    message: {
      findMany: async ({ where }: any) => {
        const excluded = new Set<string>(where.id?.notIn ?? []);
        return [...runningPlaceholders.values()].filter(
          (row) =>
            !excluded.has(row.id) &&
            row.channelId === where.channelId &&
            (row.threadId ?? null) === (where.threadId ?? null) &&
            row.senderAgentId === where.senderAgentId &&
            row.deletedAt === null &&
            row.card?.status === 'running' &&
            row.createdAt.getTime() <= where.createdAt.lte.getTime(),
        );
      },
      updateManyAndReturn: async ({ where, data }: any) => {
        const ids: string[] = where.id?.in ?? [];
        const out: MessageRow[] = [];
        for (const id of ids) {
          const row = runningPlaceholders.get(id);
          if (!row || row.deletedAt || row.card?.status !== 'running') continue;
          const updated: MessageRow = {
            ...row,
            deletedAt: data.deletedAt ?? new Date(),
            updatedAt: data.updatedAt ?? new Date(),
          };
          runningPlaceholders.set(id, updated);
          out.push(updated);
        }
        return out;
      },
    },
    channel: {
      findUnique: async () => null,
    },
  };

  const turnState = {
    deleteActiveTurn: (id: string) => activeTurns.delete(id),
    entries: () => activeTurns.entries(),
    findBotTurnMessage: async () => null,
  };

  const service = new TurnSettlementService(
    prisma as any,
    { emit: () => {} } as any,
    { broadcastChannel: async (event: any, channel: any) => broadcasts.push({ event, channel }) } as any,
    { isBotChannelMember: async () => true } as any,
    { formatMessageRow: (row: any) => row, getReactionsForMessages: async () => new Map() } as any,
    { settleTurnReaction: async (params: any) => settledReactions.push(params) } as any,
    turnState as any,
    { mergeAgentMentionHop: (a: any, b: any) => a ?? b } as any,
    { removeTurnPermissions: async (id: string) => deletedPermissions.push(id) } as any,
    {
      settleRunInTransaction: async (_tx: any, params: any) => {
        scheduleSettlementCalls.push(params);
        return null;
      },
      emitUpdated: async () => {},
    } as any,
  );

  return {
    service,
    activeTurns,
    runningPlaceholders,
    broadcasts,
    deletedPermissions,
    createdMessages,
    scheduleSettlementCalls,
  };
}

function makePlaceholder(overrides: Partial<MessageRow> & { id: string; createdAt: Date }): MessageRow {
  return {
    id: overrides.id,
    channelId: 'ch-1',
    threadId: null,
    senderUserId: null,
    senderAgentId: 'bot-1',
    content: '',
    attachments: null,
    adapterMeta: overrides.adapterMeta ?? { adapter: 'gateway' },
    botmuxSessionId: overrides.botmuxSessionId ?? null,
    card: overrides.card ?? { title: 'Bot', status: 'running', triggerMessageId: `trig-${overrides.id}` },
    createdAt: overrides.createdAt,
    updatedAt: overrides.createdAt,
    deletedAt: null,
    ...overrides,
  } as MessageRow;
}

describe('TurnSettlementService concurrent turn isolation', () => {
  test('settleBotTurn does not delete an earlier running gateway turn when a later gateway turn completes first', async () => {
    const { service, runningPlaceholders, broadcasts } = createHarness();
    const older = makePlaceholder({ id: 'turn-older', createdAt: new Date(1000), adapterMeta: { adapter: 'gateway' } });
    const newer = makePlaceholder({ id: 'turn-newer', createdAt: new Date(2000), adapterMeta: { adapter: 'gateway' } });
    runningPlaceholders.set(older.id, older);
    runningPlaceholders.set(newer.id, newer);

    await service.settleBotTurn(newer, { content: 'done newer', status: 'completed' });

    expect(runningPlaceholders.get(newer.id)?.card?.status).toBe('completed');
    expect(runningPlaceholders.get(older.id)?.deletedAt).toBeNull();
    expect(runningPlaceholders.get(older.id)?.card?.status).toBe('running');
    expect(broadcasts.some((b) => b.event.type === 'message.deleted')).toBe(false);
  });

  test('settleBotTurn still cleans up earlier serial botmux placeholders, while preserving parallel botmux turns', async () => {
    const { service, runningPlaceholders } = createHarness();
    const olderSerial = makePlaceholder({
      id: 'bm-serial-old',
      createdAt: new Date(1000),
      adapterMeta: { adapter: 'botmux' },
      card: { title: 'Bot', status: 'running', triggerMessageId: 't1' },
    });
    const olderParallel = makePlaceholder({
      id: 'bm-parallel-old',
      createdAt: new Date(1500),
      adapterMeta: { adapter: 'botmux' },
      card: { title: 'Bot', status: 'running', parallel: true, triggerMessageId: 't2' },
    });
    const newerSerial = makePlaceholder({
      id: 'bm-serial-new',
      createdAt: new Date(2000),
      adapterMeta: { adapter: 'botmux' },
      card: { title: 'Bot', status: 'running', triggerMessageId: 't3' },
    });
    runningPlaceholders.set(olderSerial.id, olderSerial);
    runningPlaceholders.set(olderParallel.id, olderParallel);
    runningPlaceholders.set(newerSerial.id, newerSerial);

    await service.settleBotTurn(newerSerial, { content: 'coalesced reply', status: 'completed' });

    expect(runningPlaceholders.get(olderSerial.id)?.deletedAt).not.toBeNull();
    expect(runningPlaceholders.get(olderParallel.id)?.deletedAt).toBeNull();
  });

  test('completeActiveWorkingTurn preserves earlier parallel async turns while still clearing merged serial turns', async () => {
    const { service, activeTurns, broadcasts } = createHarness();
    const olderParallel: ActiveWorkingTurnRecord = {
      turnId: 'async-parallel-older',
      channelId: 'ch-1',
      threadId: null,
      triggerMessageId: 'm1',
      agentRequestId: null,
      attachmentSourceId: 'm1',
      botId: 'bot-1',
      botName: 'Bot',
      startedAt: 1000,
      phase: 'thinking',
      parallel: true,
      initialAdapterMeta: null,
      nextHop: 0,
    };
    const newerSerial: ActiveWorkingTurnRecord = {
      ...olderParallel,
      turnId: 'async-serial-newer',
      triggerMessageId: 'm2',
      attachmentSourceId: 'm2',
      startedAt: 2000,
      parallel: false,
    };
    activeTurns.set(olderParallel.turnId, olderParallel);
    activeTurns.set(newerSerial.turnId, newerSerial);

    await service.completeActiveWorkingTurn(newerSerial, { content: 'newer done', status: 'completed' });

    expect(activeTurns.has(newerSerial.turnId)).toBe(false);
    expect(activeTurns.has(olderParallel.turnId)).toBe(true);
    const idleIds = broadcasts
      .filter((b) => b.event.type === 'agent.idle')
      .map((b) => b.event.payload.turnId);
    expect(idleIds).toEqual(['async-serial-newer']);
  });
});

describe('TurnSettlementService silent schedule settlement', () => {
  test('completeActiveWorkingTurn silently settles non-empty plain text when turn.silent is true', async () => {
    const { service, activeTurns, broadcasts, createdMessages, scheduleSettlementCalls } = createHarness();
    const silentTurn: ActiveWorkingTurnRecord = {
      turnId: 'async-silent-1',
      channelId: 'ch-1',
      threadId: null,
      triggerMessageId: 'trig-silent-1',
      agentRequestId: null,
      botId: 'bot-1',
      botName: 'Bot',
      startedAt: 1000,
      phase: 'working',
      initialAdapterMeta: { scheduleId: 'sched-1', silent: true },
      nextHop: 0,
      silent: true,
    };
    activeTurns.set(silentTurn.turnId, silentTurn);

    const outcome = await service.completeActiveWorkingTurn(silentTurn, {
      content: 'All systems nominal; routine silent check completed.',
      status: 'completed',
    });

    expect(outcome).toEqual({ settled: true, message: null });
    expect(activeTurns.has(silentTurn.turnId)).toBe(false);
    expect(createdMessages).toHaveLength(0);
    expect(broadcasts).toHaveLength(0);
    expect(scheduleSettlementCalls).toHaveLength(1);
    expect(scheduleSettlementCalls[0]).toMatchObject({
      turnId: silentTurn.turnId,
      status: 'completed',
      messageId: null,
    });
  });

  test('completeActiveWorkingTurn also honors initialAdapterMeta.silent even when top-level silent is absent', async () => {
    const { service, activeTurns, broadcasts, createdMessages, scheduleSettlementCalls } = createHarness();
    const silentMetaTurn: ActiveWorkingTurnRecord = {
      turnId: 'async-silent-meta-1',
      channelId: 'ch-1',
      threadId: null,
      triggerMessageId: 'trig-silent-meta-1',
      agentRequestId: null,
      botId: 'bot-1',
      botName: 'Bot',
      startedAt: 1000,
      phase: 'working',
      initialAdapterMeta: { scheduleId: 'sched-2', silent: true },
      nextHop: 0,
    };
    activeTurns.set(silentMetaTurn.turnId, silentMetaTurn);

    const outcome = await service.completeActiveWorkingTurn(silentMetaTurn, {
      content: 'Completed with summary text',
      status: 'completed',
    });

    expect(outcome).toEqual({ settled: true, message: null });
    expect(createdMessages).toHaveLength(0);
    expect(broadcasts).toHaveLength(0);
    expect(scheduleSettlementCalls[0]).toMatchObject({
      turnId: silentMetaTurn.turnId,
      status: 'completed',
      messageId: null,
    });
  });

  test('settleBotTurn silently soft-deletes placeholder and suppresses broadcasts for non-empty text when adapterMeta.silent is true', async () => {
    const { service, runningPlaceholders, broadcasts, scheduleSettlementCalls } = createHarness();
    const silentPlaceholder = makePlaceholder({
      id: 'placeholder-silent-1',
      createdAt: new Date(1000),
      adapterMeta: { scheduleId: 'sched-3', silent: true },
      card: { title: 'Bot', status: 'running', triggerMessageId: 'trig-ph-1' },
    });
    runningPlaceholders.set(silentPlaceholder.id, silentPlaceholder);

    const settled = await service.settleBotTurn(silentPlaceholder, {
      content: 'Everything looks healthy',
      status: 'completed',
    });

    expect(settled).toBeNull();
    expect(runningPlaceholders.get(silentPlaceholder.id)?.deletedAt).not.toBeNull();
    expect(runningPlaceholders.get(silentPlaceholder.id)?.content).toBe('');
    expect(broadcasts).toHaveLength(0);
    expect(scheduleSettlementCalls).toHaveLength(1);
    expect(scheduleSettlementCalls[0]).toMatchObject({
      turnId: silentPlaceholder.id,
      status: 'completed',
      messageId: null,
    });
  });
});
