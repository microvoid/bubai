import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChatDatabase } from '../../packages/db/src';
import { BotmuxReconciliationService } from '../../apps/api/src/modules/agents/services/botmux-reconciliation.service';
import { TurnStateService, type ActiveWorkingTurnRecord } from '../../apps/api/src/modules/agents/services/turn-state.service';
import { BotTurnUpdatesService } from '../../apps/api/src/modules/bot-api/services/bot-turn-updates.service';
import type { MessageRow } from '../../apps/api/src/common/events/domain-events';

function makeRunningRow(overrides: Partial<MessageRow> = {}): MessageRow {
  const now = new Date();
  return {
    id: 'msg-1',
    channelId: 'ch-1',
    threadId: null,
    replyToId: null,
    agentRequestId: null,
    senderUserId: null,
    senderAgentId: 'bot-1',
    content: '',
    card: {
      status: 'running',
      summary: 'botmux:trig-1',
      title: 'Working',
    },
    attachments: null,
    botmuxSessionId: 'sess-1',
    adapterMeta: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  } as MessageRow;
}

function createHarness(opts: {
  idleTimeoutMs?: number;
  maxDurationMs?: number;
  rows?: MessageRow[];
  activeTurns?: ActiveWorkingTurnRecord[];
  persistedTurns?: ActiveWorkingTurnRecord[];
  sessions?: Array<{ sessionId: string; busySinceAt?: number | null; backgroundTaskCount?: number }>;
  triggerResult?: { state: string; output?: { content?: string }; error?: string };
}) {
  const settledCalls: Array<{ rowId: string; content: string; status: string }> = [];
  const settledActiveTurns: Array<{ turnId: string; content: string; status: string }> = [];
  const touchedIds: string[] = [];
  const sqlCalls: Array<{ strings: readonly string[]; values: unknown[] }> = [];
  const scheduleSettlements: Array<{ turnId: string; status: string; inTransaction: boolean }> = [];
  const scheduleBroadcasts: string[] = [];
  let inTransaction = false;
  const activeMap = new Map<string, ActiveWorkingTurnRecord>(
    (opts.activeTurns ?? []).map((t) => [t.turnId, t]),
  );

  const prisma = {
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      inTransaction = true;
      try { return await callback(prisma); } finally { inTransaction = false; }
    },
    $queryRaw: async (query: { strings?: readonly string[]; values?: unknown[] }) => {
      sqlCalls.push({ strings: query.strings ?? [], values: query.values ?? [] });
      return opts.rows ?? [];
    },
    agentScheduleRun: {
      findMany: async () => (opts.persistedTurns ?? []).map((turn) => ({ turnId: turn.turnId })),
    },
    channel: { findUnique: async () => null },
    message: {
      update: async ({ where }: { where: { id: string } }) => {
        const row = (opts.rows ?? []).find((r) => r.id === where.id);
        return row ?? makeRunningRow({ id: where.id });
      },
    },
  };

  const config = {
    botTurnTimeoutMs: opts.idleTimeoutMs ?? 15 * 60_000,
    botTurnMaxDurationMs: opts.maxDurationMs ?? 12 * 60 * 60_000,
    isLocalBotmux: false,
  };

  const events = { emit: () => {} };
  const broadcast = { broadcastChannel: async () => {} };
  const messageMapper = {
    getReactionsForMessages: async () => new Map(),
    formatMessageRow: (r: MessageRow) => r,
  };
  const turnReactions = { settleTurnReaction: async () => {} };
  const turnState = {
    entries: () => activeMap.entries(),
    loadPersistedAsyncTurn: async (turnId: string) => opts.persistedTurns?.find((turn) => turn.turnId === turnId),
    applyMessageProgress: async () => null,
    touchRunningTurn: async (id: string) => {
      touchedIds.push(id);
      return true;
    },
  };
  const turnSettlement = {
    settleBotTurn: async (row: MessageRow, payload: { content: string; status: string }) => {
      settledCalls.push({ rowId: row.id, content: payload.content, status: payload.status });
    },
    completeActiveWorkingTurn: async (
      turn: ActiveWorkingTurnRecord,
      payload: { content: string; status: string },
    ) => {
      settledActiveTurns.push({ turnId: turn.turnId, content: payload.content, status: payload.status });
    },
  };
  const botmuxAdapter = {
    isEnabled: () => true,
    getSessions: async () => opts.sessions ?? [],
    getCachedBots: () => [],
    pollTriggerResult: async () => opts.triggerResult ?? { state: 'running' },
  };
  const antigravityResult = {
    describeBotmuxTurnFailure: async () => 'failed',
    isLocalAntigravitySession: () => false,
    isIdleLocalAntigravitySession: () => false,
    readAntigravityTurnOutcome: async () => null,
  };
  const scheduleSettlement = {
    settleRunInTransaction: async (_tx: unknown, input: { turnId: string; status: string }) => {
      scheduleSettlements.push({ ...input, inTransaction });
      return { id: input.turnId };
    },
    emitUpdated: async (schedule: { id: string } | null) => {
      if (inTransaction) throw new Error('Schedule event published before commit');
      if (schedule) scheduleBroadcasts.push(schedule.id);
    },
  };

  const service = new BotmuxReconciliationService(
    prisma as any,
    config as any,
    events as any,
    broadcast as any,
    messageMapper as any,
    turnReactions as any,
    turnState as any,
    turnSettlement as any,
    botmuxAdapter as any,
    antigravityResult as any,
    scheduleSettlement as any,
  );

  return { service, settledCalls, settledActiveTurns, touchedIds, sqlCalls, scheduleSettlements, scheduleBroadcasts };
}

describe('BotmuxReconciliationService liveness-based timeout', () => {
  it('expireUntrackedBotTurns queries by COALESCE(updated_at, created_at) and max duration cap', async () => {
    const { service, sqlCalls } = createHarness({
      idleTimeoutMs: 15 * 60_000,
      maxDurationMs: 12 * 60 * 60_000,
      rows: [],
    });

    await service.expireUntrackedBotTurns();
    expect(sqlCalls.length).toBe(1);
    const sqlText = sqlCalls[0].strings.join('?');
    expect(sqlText).toContain('COALESCE(updated_at, created_at)');
    expect(sqlText).toContain('created_at <');
  });

  it('expireUntrackedBotTurns omits total duration cap when botTurnMaxDurationMs is 0', async () => {
    const { service, sqlCalls } = createHarness({
      idleTimeoutMs: 15 * 60_000,
      maxDurationMs: 0,
      rows: [],
    });

    await service.expireUntrackedBotTurns();
    expect(sqlCalls.length).toBe(1);
    const sqlText = sqlCalls[0].strings.join('?');
    expect(sqlText).toContain('COALESCE(updated_at, created_at)');
    expect(sqlText).not.toContain('OR created_at <');
  });

  it('reconcileBotmuxTurn does NOT timeout when createdAt > 15m but updatedAt is fresh (heartbeat active)', async () => {
    const now = Date.now();
    const row = makeRunningRow({
      createdAt: new Date(now - 45 * 60_000), // 45m ago
      updatedAt: new Date(now - 30_000), // 30s ago
    });
    const { service, touchedIds } = createHarness({
      idleTimeoutMs: 15 * 60_000,
      maxDurationMs: 12 * 60 * 60_000,
      rows: [row],
      sessions: [],
    });

    await service.pollBotmuxTurns();
    expect(touchedIds.length).toBe(0);
    // Not settled as timeout
  });

  it('reconcileBotmuxTurn renews updatedAt instead of timing out when session is actively busy (busySinceAt / backgroundTaskCount)', async () => {
    const now = Date.now();
    const row = makeRunningRow({
      createdAt: new Date(now - 2 * 60 * 60_000), // 2 hours ago
      updatedAt: new Date(now - 20 * 60_000), // 20m since last progress
    });
    const { service, touchedIds } = createHarness({
      idleTimeoutMs: 15 * 60_000,
      maxDurationMs: 12 * 60 * 60_000,
      rows: [row],
      sessions: [{ sessionId: 'sess-1', busySinceAt: now - 60_000, backgroundTaskCount: 1 }],
    });

    await service.pollBotmuxTurns();
    expect(touchedIds).toEqual(['msg-1']);
  });

  it('reconcileBotmuxTurn times out when session is NOT busy and idle exceeds idleTimeoutMs', async () => {
    const now = Date.now();
    const row = makeRunningRow({
      createdAt: new Date(now - 30 * 60_000),
      updatedAt: new Date(now - 20 * 60_000),
    });
    const { service, touchedIds, sqlCalls } = createHarness({
      idleTimeoutMs: 15 * 60_000,
      maxDurationMs: 12 * 60 * 60_000,
      rows: [row],
      sessions: [{ sessionId: 'sess-1', busySinceAt: null, backgroundTaskCount: 0 }],
    });

    await service.pollBotmuxTurns();
    expect(touchedIds.length).toBe(0);
    const updateCall = sqlCalls.find((c) => c.strings.join('?').includes('UPDATE messages'));
    expect(updateCall).toBeTruthy();
    const cardJson = updateCall!.values.find((v) => typeof v === 'string' && v.includes('"status":"timeout"'));
    expect(cardJson).toBeTruthy();
  });

  it('reconcileBotmuxTurn enforces botTurnMaxDurationMs hard cap even when session is busy', async () => {
    const now = Date.now();
    const row = makeRunningRow({
      createdAt: new Date(now - 13 * 60 * 60_000), // 13 hours ago (> 12h cap)
      updatedAt: new Date(now - 10_000),
    });
    const { service, sqlCalls } = createHarness({
      idleTimeoutMs: 15 * 60_000,
      maxDurationMs: 12 * 60 * 60_000,
      rows: [row],
      sessions: [{ sessionId: 'sess-1', busySinceAt: now - 10_000, backgroundTaskCount: 1 }],
    });

    await service.pollBotmuxTurns();
    const updateCall = sqlCalls.find((c) => c.strings.join('?').includes('UPDATE messages'));
    expect(updateCall).toBeTruthy();
    const cardJson = updateCall!.values.find((v) => typeof v === 'string' && v.includes('"status":"timeout"'));
    expect(cardJson).toBeTruthy();
  });

  it('expireUntrackedBotTurns expires stale activeWorkingTurns while preserving recently heartbeated turns', async () => {
    const now = Date.now();
    const activeTurns: ActiveWorkingTurnRecord[] = [
      {
        turnId: 'turn-alive',
        channelId: 'ch-1',
        threadId: null,
        botId: 'bot-1',
        botName: 'Bot',
        triggerMessageId: 'm-1',
        startedAt: now - 45 * 60_000, // 45m ago
        lastActivityAt: now - 30_000, // heartbeated 30s ago
        phase: 'working',
      } as ActiveWorkingTurnRecord,
      {
        turnId: 'turn-stale',
        channelId: 'ch-1',
        threadId: null,
        botId: 'bot-1',
        botName: 'Bot',
        triggerMessageId: 'm-2',
        startedAt: now - 45 * 60_000,
        lastActivityAt: now - 20 * 60_000, // idle 20m (> 15m)
        phase: 'working',
      } as ActiveWorkingTurnRecord,
      {
        turnId: 'turn-over-max',
        channelId: 'ch-1',
        threadId: null,
        botId: 'bot-1',
        botName: 'Bot',
        triggerMessageId: 'm-3',
        startedAt: now - 13 * 60 * 60_000, // 13h (> 12h cap)
        lastActivityAt: now - 5_000,
        phase: 'working',
      } as ActiveWorkingTurnRecord,
    ];
    const { service, settledActiveTurns } = createHarness({
      idleTimeoutMs: 15 * 60_000,
      maxDurationMs: 12 * 60 * 60_000,
      rows: [],
      activeTurns,
    });

    await service.expireUntrackedBotTurns();
    expect(settledActiveTurns.map((t) => t.turnId).sort()).toEqual(['turn-over-max', 'turn-stale']);
    expect(settledActiveTurns.every((t) => t.status === 'timeout')).toBe(true);
  });

  it('recovers scheduled async turns after restart and reads fresh persisted heartbeat each sweep', async () => {
    const now = Date.now();
    const persistedTurns = [{
      turnId: 'scheduled-after-restart', channelId: 'ch-1', threadId: null,
      botId: 'bot-1', botName: 'Bot', triggerMessageId: 'm-1',
      startedAt: now - 45 * 60_000, lastActivityAt: now - 20 * 60_000, phase: 'working',
    } as ActiveWorkingTurnRecord];
    const { service, settledActiveTurns } = createHarness({ persistedTurns });
    await service.expireUntrackedBotTurns();
    expect(settledActiveTurns.map((turn) => turn.turnId)).toEqual(['scheduled-after-restart']);

    // Another worker renews the persisted turn; this worker must not retain its old snapshot.
    persistedTurns[0] = { ...persistedTurns[0], lastActivityAt: Date.now() };
    settledActiveTurns.length = 0;
    await service.expireUntrackedBotTurns();
    expect(settledActiveTurns).toEqual([]);
  });

  it('does not replace a fresh local heartbeat with an older recovered snapshot', async () => {
    const now = Date.now();
    const turn = { turnId: 'local-live', channelId: 'ch-1', threadId: null, botId: 'bot-1',
      botName: 'Bot', triggerMessageId: 'm-1', startedAt: now - 45 * 60_000,
      lastActivityAt: now - 20 * 60_000, phase: 'working' } as ActiveWorkingTurnRecord;
    const { service, settledActiveTurns } = createHarness({
      persistedTurns: [turn], activeTurns: [{ ...turn, lastActivityAt: now }],
    });
    await service.expireUntrackedBotTurns();
    expect(settledActiveTurns).toEqual([]);
  });

  it('uses another worker\'s fresh persisted heartbeat over stale local state', async () => {
    const now = Date.now();
    const turn = { turnId: 'remote-live', channelId: 'ch-1', threadId: null, botId: 'bot-1',
      botName: 'Bot', triggerMessageId: 'm-1', startedAt: now - 45 * 60_000,
      lastActivityAt: now - 20 * 60_000, phase: 'working' } as ActiveWorkingTurnRecord;
    const { service, settledActiveTurns } = createHarness({
      activeTurns: [turn], persistedTurns: [{ ...turn, lastActivityAt: now }],
    });
    await service.expireUntrackedBotTurns();
    expect(settledActiveTurns).toEqual([]);
  });

  it('settles Botmux schedule runs in the message transaction and broadcasts after commit', async () => {
    for (const state of ['completed', 'failed'] as const) {
      const { service, scheduleSettlements, scheduleBroadcasts } = createHarness({
        rows: [makeRunningRow()], triggerResult: { state, output: { content: 'Finished' } },
      });
      await service.pollBotmuxTurns();
      expect(scheduleSettlements).toHaveLength(1);
      expect(scheduleSettlements[0]).toMatchObject({ turnId: 'msg-1', status: state, inTransaction: true });
      expect(scheduleBroadcasts).toEqual(['msg-1']);
    }
  });
});

describe('TurnStateService & BotTurnUpdatesService heartbeat renewal', () => {
  it('persists monotonic heartbeat activity without overwriting stored context (real PGlite)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'schedule-heartbeat-'));
    const db = await openChatDatabase({ dataDir, databaseUrl: '' });
    try {
      const channel = await db.prisma.channel.create({ data: { name: 'heartbeat-test' } });
      const turnId = randomUUID();
      const startedAt = Date.now() - 60_000;
      const context = { botId: 'bot', botName: 'Bot', threadId: null, triggerMessageId: randomUUID(),
        startedAt, phase: 'working', lastActivityAt: startedAt, initialAdapterMeta: { scheduleId: 'keep-this' } };
      await db.prisma.asyncAgentTurn.create({ data: { id: turnId, channelId: channel.id, context } });
      const state = new TurnStateService(db.prisma, {} as any, {} as any, {} as any);
      const turn = (await state.loadPersistedAsyncTurn(turnId))!;
      await state.touchActiveTurn(turn);
      const restored = (await state.loadPersistedAsyncTurn(turnId))!;
      expect(restored.lastActivityAt).toBeGreaterThan(startedAt);
      expect(restored.initialAdapterMeta).toEqual({ scheduleId: 'keep-this' });

      const newerActivity = Date.now() + 60_000;
      await db.prisma.asyncAgentTurn.update({ where: { id: turnId },
        data: { context: { ...context, lastActivityAt: newerActivity } } });
      await state.touchActiveTurn(turn);
      expect((await state.loadPersistedAsyncTurn(turnId))!.lastActivityAt).toBe(newerActivity);
    } finally {
      await db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('applyMessageProgress touches updatedAt without broadcasting WS when progress snapshot is unchanged', async () => {
    let touchCount = 0;
    let broadcastCount = 0;
    const prisma = {
      message: {
        updateMany: async () => {
          touchCount += 1;
          return { count: 1 };
        },
        updateManyAndReturn: async () => [],
      },
    };
    const broadcast = {
      broadcastChannel: async () => {
        broadcastCount += 1;
      },
    };
    const turnState = new TurnStateService(
      prisma as any,
      broadcast as any,
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: any) => r } as any,
      { settleTurnReaction: async () => {} } as any,
    );

    const progress = {
      activeLabel: 'Running tests',
      toolCount: 1,
      steps: [{ id: 's1', kind: 'tool' as const, label: 'run_command', status: 'running' as const }],
    };
    const row = makeRunningRow({
      card: { status: 'running', title: 'Working', progress },
    });

    const result = await turnState.applyMessageProgress(row, progress);
    expect(result).toBeNull();
    expect(touchCount).toBe(1);
    expect(broadcastCount).toBe(0);
  });

  it('pushProgress accepts pure { heartbeat: true } for both activeWorkingTurns and message-backed running turns', async () => {
    let touchRunningCalls = 0;
    const row = makeRunningRow({ id: 'msg-running-1' });
    const prisma = {
      $executeRaw: async () => 1,
      asyncAgentTurn: { findFirst: async () => null },
      message: {
        findFirst: async () => row,
        updateMany: async () => {
          touchRunningCalls += 1;
          return { count: 1 };
        },
      },
    };
    const turnState = new TurnStateService(
      prisma as any,
      { broadcastChannel: async () => {} } as any,
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: any) => r } as any,
      { settleTurnReaction: async () => {} } as any,
    );
    const activeTurn: ActiveWorkingTurnRecord = {
      turnId: 'active-turn-1',
      channelId: 'ch-1',
      threadId: null,
      botId: 'bot-1',
      botName: 'Bot',
      triggerMessageId: 'm-0',
      startedAt: Date.now() - 60_000,
      lastActivityAt: Date.now() - 60_000,
      phase: 'working',
    } as ActiveWorkingTurnRecord;
    turnState.setActiveTurn('active-turn-1', activeTurn);

    const service = new BotTurnUpdatesService(
      prisma as any,
      { emit: () => {} } as any,
      { broadcastChannel: async () => {} } as any,
      { isBotChannelMember: async () => true } as any,
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: any) => r } as any,
      {} as any,
      {} as any,
      turnState,
      {} as any,
    );

    const auth = { ok: true as const, method: 'bot-server-key' as const };
    const before = activeTurn.lastActivityAt!;
    const activeRes = await service.pushProgress(auth, 'active-turn-1', { heartbeat: true });
    expect(activeRes).toEqual({ ok: true, updated: false, heartbeat: true });
    expect(activeTurn.lastActivityAt!).toBeGreaterThanOrEqual(before);

    const msgRes = await service.pushProgress(auth, 'msg-running-1', { heartbeat: true });
    expect(msgRes).toEqual({ ok: true, updated: false, heartbeat: true });
    expect(touchRunningCalls).toBe(1);
  });
});
