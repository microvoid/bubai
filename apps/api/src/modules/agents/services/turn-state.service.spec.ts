import { describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@bubai/db';
import type { MessageRow } from '../../../common/events/domain-events.js';
import type { BroadcastService } from '../../../realtime/broadcast.service.js';
import type { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { TurnReactionsService } from './turn-reactions.service.js';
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
  const executeRaw = vi.fn(async () => 1);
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

  it('suppresses message.updated broadcast on applyMessageProgress for silent placeholder messages', async () => {
    const { service, broadcastChannel, setMockPlaceholderAdapterMeta } = createHarness();
    const progress = {
      activeLabel: 'Checking metrics',
      toolCount: 1,
      steps: [{ id: 'step-1', kind: 'tool' as const, label: 'Query metrics', status: 'running' as const }],
    };

    const silentMeta = { scheduleId: 'sched-1', silent: true };
    setMockPlaceholderAdapterMeta(silentMeta);
    const silentRow = createPlaceholderRow({ adapterMeta: silentMeta });
    const silentUpdated = await service.applyMessageProgress(silentRow, progress);
    expect(silentUpdated).not.toBeNull();
    expect(broadcastChannel).not.toHaveBeenCalled();

    setMockPlaceholderAdapterMeta(null);
    const normalRow = createPlaceholderRow({ id: '55555555-5555-4555-8555-555555555555', adapterMeta: null });
    const normalUpdated = await service.applyMessageProgress(normalRow, progress);
    expect(normalUpdated).not.toBeNull();
    expect(broadcastChannel).toHaveBeenCalledTimes(1);
    expect((broadcastChannel.mock.calls[0][0] as { type: string }).type).toBe('message.updated');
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
