import { describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@bubai/db';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { BroadcastService } from '../../../realtime/broadcast.service.js';
import type { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import type { AgentScheduleRow } from '../mappers/agent-schedule.mapper.js';
import { AgentScheduleRunnerService } from './agent-schedule-runner.service.js';
import type { TurnSettlementService } from './turn-settlement.service.js';
import type { ActiveWorkingTurnRecord, TurnStateService } from './turn-state.service.js';

function createSchedule(overrides: Partial<AgentScheduleRow> = {}): AgentScheduleRow {
  const now = new Date('2026-12-08T00:00:00.000Z');
  return {
    id: 'sched-1',
    organizationId: 'org-1',
    channelId: '11111111-1111-4111-8111-111111111111',
    threadId: null,
    botId: 'bot-1',
    createdByUserId: 'user-1',
    title: 'Silent healthcheck',
    prompt: 'Check system status',
    scheduleKind: 'interval',
    intervalSec: 3600,
    cronExpr: null,
    timezone: 'UTC',
    runAt: null,
    expiresAt: null,
    silent: true,
    enabled: true,
    nextRunAt: new Date(now.getTime() + 3600_000),
    lastRunAt: null,
    lastRunStatus: null,
    lastTurnId: null,
    consecutiveFailures: 0,
    runCount: 0,
    maxRuns: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as AgentScheduleRow;
}

function createHarness(options: { asyncPushEnabled: boolean; agentCapabilities?: string[] }) {
  const channelRow = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'ops',
    kind: 'channel',
    topic: '',
    replyMode: 'channel',
    archived: false,
  };
  const createdAsyncTurns: Array<{ data: Record<string, unknown> }> = [];
  const createdPlaceholders: Array<{ data: Record<string, unknown> }> = [];
  const activeTurns = new Map<string, ActiveWorkingTurnRecord>();
  const broadcastChannel = vi.fn<(event: unknown, channel: unknown) => Promise<void>>(async () => {});
  const dispatchTurn = vi.fn<(params: { promptWithAttachments: string }) => Promise<{ ok: boolean }>>(
    async () => ({ ok: true }),
  );

  const prisma = {
    channel: { findUnique: vi.fn(async () => channelRow) },
    message: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        agentSchedule: {
          updateManyAndReturn: vi.fn(async ({ data }: { data: Record<string, unknown> }) => [
            { ...createSchedule(), ...data },
          ]),
        },
        agentScheduleRun: {
          create: vi.fn(async () => ({ id: 'run-1' })),
        },
        asyncAgentTurn: {
          create: vi.fn(async (args: { data: Record<string, unknown> }) => {
            createdAsyncTurns.push(args);
            return args.data;
          }),
        },
        message: {
          create: vi.fn(async (args: { data: Record<string, unknown> }) => {
            createdPlaceholders.push(args);
            return { ...args.data, createdAt: new Date(), updatedAt: null, deletedAt: null };
          }),
        },
      }),
    ),
  };

  const turnState = {
    setActiveTurn: vi.fn((id: string, record: ActiveWorkingTurnRecord) => {
      activeTurns.set(id, record);
    }),
    toPublicWorkingTurn: vi.fn((turn: ActiveWorkingTurnRecord) => ({
      turnId: turn.turnId,
      channelId: turn.channelId,
      botId: turn.botId,
    })),
  };

  const service = new AgentScheduleRunnerService(
    prisma as unknown as ChatPrismaClient,
    {
      asyncPushEnabled: options.asyncPushEnabled,
      defaultReplyMode: 'channel',
      publicUrl: 'http://127.0.0.1:3000',
      buzzSendCliPath: '/tmp/buzz-send.mjs',
    } as unknown as AppConfigService,
    {
      listAgents: vi.fn(async () => [
        {
          id: 'bot-1',
          name: 'Ops Bot',
          online: true,
          capabilities: options.agentCapabilities ?? (options.asyncPushEnabled ? ['async_push'] : []),
        },
      ]),
      dispatchTurn,
    } as unknown as AgentDispatcherService,
    turnState as unknown as TurnStateService,
    {
      completeActiveWorkingTurn: vi.fn(async () => ({ settled: true, message: null })),
      settleBotTurn: vi.fn(async () => null),
    } as unknown as TurnSettlementService,
    { broadcastChannel } as unknown as BroadcastService,
    { formatMessageRow: vi.fn((row: Record<string, unknown>) => row) } as unknown as MessageMapper,
  );

  return { service, broadcastChannel, dispatchTurn, activeTurns, createdAsyncTurns, createdPlaceholders };
}

describe('AgentScheduleRunnerService silent schedules', () => {
  it('does not broadcast agent.working and marks context/adapterMeta silent for async_push silent schedules', async () => {
    const { service, broadcastChannel, dispatchTurn, activeTurns, createdAsyncTurns } = createHarness({
      asyncPushEnabled: true,
    });

    const result = await service.runSchedule(createSchedule({ silent: true }), false, async () => {});

    expect(result.status).toBe('dispatched');
    expect(broadcastChannel).not.toHaveBeenCalled();

    expect(createdAsyncTurns).toHaveLength(1);
    const persistedContext = createdAsyncTurns[0].data.context as Record<string, unknown>;
    expect(persistedContext.silent).toBe(true);
    expect((persistedContext.initialAdapterMeta as Record<string, unknown>).silent).toBe(true);

    const active = activeTurns.get(result.turnId!);
    expect(active?.silent).toBe(true);
    expect(active?.initialAdapterMeta?.silent).toBe(true);

    expect(dispatchTurn).toHaveBeenCalledTimes(1);
    const dispatchedPrompt = dispatchTurn.mock.calls[0][0].promptWithAttachments;
    expect(dispatchedPrompt).toContain('[静默模式]');
  });

  it('does not broadcast placeholder message.created and marks adapterMeta silent in placeholder mode', async () => {
    const { service, broadcastChannel, createdPlaceholders } = createHarness({
      asyncPushEnabled: false,
    });

    const result = await service.runSchedule(createSchedule({ silent: true }), false, async () => {});

    expect(result.status).toBe('dispatched');
    expect(broadcastChannel).not.toHaveBeenCalled();
    expect(createdPlaceholders).toHaveLength(1);
    expect((createdPlaceholders[0].data.adapterMeta as Record<string, unknown>).silent).toBe(true);
  });

  it('broadcasts agent.working when silent is false', async () => {
    const { service, broadcastChannel } = createHarness({ asyncPushEnabled: true });

    const result = await service.runSchedule(createSchedule({ silent: false }), false, async () => {});

    expect(result.status).toBe('dispatched');
    expect(broadcastChannel).toHaveBeenCalledTimes(1);
    expect((broadcastChannel.mock.calls[0][0] as { type: string }).type).toBe('agent.working');
  });
});
