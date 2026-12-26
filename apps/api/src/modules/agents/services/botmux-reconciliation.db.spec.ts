import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase, Prisma, type MessageCardData } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOTMUX_TRIGGER_SUMMARY_PREFIX } from '../../../common/constants/patterns.js';
import { SERVER_TIMEOUT_CONTENT, TurnTimeoutPolicy } from '../../../common/constants/turn-timeout.util.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { TurnUploadAuthGuard } from '../../uploads/guards/turn-upload-auth.guard.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import { BotmuxReconciliationService } from './botmux-reconciliation.service.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

describe('BotmuxReconciliationService real PGlite retry timeout boundary, bridge liveness, and late recovery', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function openTempDb() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-reconcile-db-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return db;
  }

  function createService(
    prisma: Awaited<ReturnType<typeof openTempDb>>['prisma'],
    options?: {
      botmuxEnabled?: boolean;
      isLocalBotmux?: boolean;
      activeBridgeTurns?: Set<string>;
      pollTriggerResult?: () => Promise<unknown>;
      readAntigravityTurnOutcome?: (input: Record<string, unknown>) => Promise<unknown>;
      settleBotTurn?: (row: MessageRow, payload: { content: string; status: string; timedOutBy?: 'server' | 'agent' }) => Promise<unknown>;
    },
  ) {
    const settledRows: Array<{ id: string; content: string; status: string; timedOutBy?: 'server' | 'agent' }> = [];
    const defaultSettle = async (
      row: MessageRow,
      payload: { content: string; status: string; timedOutBy?: 'server' | 'agent' },
    ) => {
      settledRows.push({
        id: row.id,
        content: payload.content,
        status: payload.status,
        timedOutBy: payload.timedOutBy,
      });
      await prisma.message.update({
        where: { id: row.id },
        data: {
          content: payload.content,
          card: {
            ...(row.card ?? { title: 'Bot' }),
            status: payload.status,
            summary: payload.content,
            ...(payload.timedOutBy ? { timedOutBy: payload.timedOutBy } : {}),
            finishedAt: Date.now(),
          } as unknown as Prisma.InputJsonValue,
        },
      });
      return row;
    };
    const broadcast = { broadcastChannel: vi.fn(async () => {}) };
    const turnState = new TurnStateService(prisma as never, broadcast as never, {} as never, {} as never);
    const completeActiveWorkingTurn = vi.fn(async () => ({ settled: true, message: null }));
    const gatewayAdapter = {
      isTurnActiveOnConnectedBridge: vi.fn((agentId: string, turnId: string) =>
        Boolean(options?.activeBridgeTurns?.has(`${agentId}:${turnId}`)),
      ),
      removeTurnPermissions: vi.fn(async () => {}),
    };
    const service = new BotmuxReconciliationService(
      prisma as never,
      {
        botTurnTimeoutMs: 15 * 60_000,
        botTurnMaxDurationMs: 12 * 60 * 60_000,
        isLocalBotmux: options?.isLocalBotmux ?? false,
      } as never,
      new EventEmitter2(),
      broadcast as never,
      {
        getReactionsForMessages: async () => new Map(),
        formatMessageRow: (row: MessageRow) => ({ id: row.id, content: row.content, card: row.card }),
      } as never,
      { settleTurnReaction: vi.fn(async () => {}) } as never,
      turnState,
      {
        completeActiveWorkingTurn,
        settleBotTurn: vi.fn(options?.settleBotTurn ?? defaultSettle),
      } as never,
      {
        isEnabled: () => options?.botmuxEnabled ?? false,
        getSessions: async () => [
          {
            sessionId: 'sess-retry-1',
            botId: 'bot-1',
            cliId: 'antigravity',
            busySinceAt: Date.now(),
            backgroundTaskCount: 1,
          },
        ],
        getCachedBots: () => [{ larkAppId: 'bot-1', cliId: 'antigravity' }],
        pollTriggerResult: vi.fn(options?.pollTriggerResult ?? (async () => ({ state: 'running' }))),
      } as never,
      {
        describeBotmuxTurnFailure: vi.fn(async () => 'failed'),
        isLocalAntigravitySession: vi.fn(() => true),
        isIdleLocalAntigravitySession: vi.fn(() => false),
        readAntigravityTurnOutcome: vi.fn(options?.readAntigravityTurnOutcome ?? (async () => null)),
      } as never,
      {
        settleRunInTransaction: async () => null,
        emitUpdated: async () => {},
      } as never,
      gatewayAdapter as never,
    );
    return { service, settledRows, turnState, completeActiveWorkingTurn, gatewayAdapter };
  }

  it('does not prematurely time out a freshly retried message whose original created_at exceeds maxDurationMs, while still expiring genuinely idle, over-max, or malformed rows', async () => {
    const db = await openTempDb();
    const channel = await db.prisma.channel.create({
      data: { name: 'retry-timeout-repro', kind: 'channel' },
    });

    const now = Date.now();
    const fiftyOneHoursAgo = new Date(now - 51 * 60 * 60_000);
    const thirteenHoursAgo = new Date(now - 13 * 60 * 60_000);
    const twentyMinutesAgo = new Date(now - 20 * 60_000);
    const sevenSecondsAgo = new Date(now - 7_000);

    const freshRetry = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: fiftyOneHoursAgo,
        updatedAt: sevenSecondsAgo,
        card: {
          title: 'lead-bot',
          status: 'running',
          phase: 'thinking',
          startedAt: sevenSecondsAgo.getTime(),
          summary: 'adapter: gateway',
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const idleRetry = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: fiftyOneHoursAgo,
        updatedAt: twentyMinutesAgo,
        card: {
          title: 'lead-bot',
          status: 'running',
          startedAt: twentyMinutesAgo.getTime(),
          summary: 'adapter: gateway',
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const overMaxRetry = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: fiftyOneHoursAgo,
        updatedAt: sevenSecondsAgo,
        card: {
          title: 'lead-bot',
          status: 'running',
          startedAt: thirteenHoursAgo.getTime(),
          summary: 'adapter: gateway',
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const missingStartedAt = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: thirteenHoursAgo,
        updatedAt: sevenSecondsAgo,
        card: { title: 'legacy-bot', status: 'running' } as unknown as Prisma.InputJsonValue,
      },
    });
    const malformedStartedAt = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: thirteenHoursAgo,
        updatedAt: sevenSecondsAgo,
        card: {
          title: 'corrupt-bot',
          status: 'running',
          startedAt: 'not-a-timestamp',
        } as unknown as Prisma.InputJsonValue,
      },
    });
    const overflowStartedAt = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: thirteenHoursAgo,
        updatedAt: sevenSecondsAgo,
        card: {
          title: 'overflow-bot',
          status: 'running',
          startedAt: 9e20,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const { service, settledRows } = createService(db.prisma);
    await service.expireUntrackedBotTurns();

    const settledById = new Map(settledRows.map((row) => [row.id, row]));
    expect(settledById.has(freshRetry.id)).toBe(false);
    expect(settledById.get(idleRetry.id)?.timedOutBy).toBe('server');
    expect(settledById.get(overMaxRetry.id)?.timedOutBy).toBe('server');
    expect(settledById.has(missingStartedAt.id)).toBe(true);
    expect(settledById.has(malformedStartedAt.id)).toBe(true);
    expect(settledById.has(overflowStartedAt.id)).toBe(true);

    const freshAfter = await db.prisma.message.findUniqueOrThrow({ where: { id: freshRetry.id } });
    expect((freshAfter.card as MessageCardData | null)?.status).toBe('running');
    expect(freshAfter.content).toBe('');
  });

  it('keeps idle turns alive when reported in online bridge activeTurnIds, while still expiring offline, unlisted, or over-max turns', async () => {
    const db = await openTempDb();
    const channel = await db.prisma.channel.create({
      data: { name: 'bridge-liveness-repro', kind: 'channel' },
    });

    const now = Date.now();
    const twentyMinutesAgo = new Date(now - 20 * 60_000);
    const thirteenHoursAgo = new Date(now - 13 * 60 * 60_000);

    const activeBridgeMessage = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: new Date(now - 51 * 60 * 60_000),
        updatedAt: twentyMinutesAgo,
        card: {
          title: 'lead-bot',
          status: 'running',
          startedAt: twentyMinutesAgo.getTime(),
          summary: 'adapter: gateway',
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const overMaxBridgeMessage = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: thirteenHoursAgo,
        updatedAt: twentyMinutesAgo,
        card: {
          title: 'lead-bot',
          status: 'running',
          startedAt: thirteenHoursAgo.getTime(),
          summary: 'adapter: gateway',
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const unlistedBridgeMessage = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        createdAt: twentyMinutesAgo,
        updatedAt: twentyMinutesAgo,
        card: {
          title: 'lead-bot',
          status: 'running',
          startedAt: twentyMinutesAgo.getTime(),
          summary: 'adapter: gateway',
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const liveAsyncTurnId = '11111111-1111-4111-8111-111111111111';
    const deadAsyncTurnId = '22222222-2222-4222-8222-222222222222';
    await db.prisma.asyncAgentTurn.createMany({
      data: [
        {
          id: liveAsyncTurnId,
          channelId: channel.id,
          settledSilently: false,
          context: {
            botId: 'bot-1',
            botName: 'lead-bot',
            threadId: null,
            agentRequestId: null,
            startedAt: twentyMinutesAgo.getTime(),
            lastActivityAt: twentyMinutesAgo.getTime(),
            phase: 'working',
            initialAdapterMeta: null,
            nextHop: 0,
          } as unknown as Prisma.InputJsonValue,
        },
        {
          id: deadAsyncTurnId,
          channelId: channel.id,
          settledSilently: false,
          context: {
            botId: 'bot-1',
            botName: 'lead-bot',
            threadId: null,
            agentRequestId: null,
            startedAt: twentyMinutesAgo.getTime(),
            lastActivityAt: twentyMinutesAgo.getTime(),
            phase: 'working',
            initialAdapterMeta: null,
            nextHop: 0,
          } as unknown as Prisma.InputJsonValue,
        },
      ],
    });

    const activeBridgeTurns = new Set<string>([
      `bot-1:${activeBridgeMessage.id}`,
      `bot-1:${overMaxBridgeMessage.id}`,
      `bot-1:${liveAsyncTurnId}`,
    ]);
    const { service, settledRows, completeActiveWorkingTurn } = createService(db.prisma, {
      activeBridgeTurns,
    });

    await service.expireUntrackedBotTurns();

    const settledIds = new Set(settledRows.map((row) => row.id));
    expect(settledIds.has(activeBridgeMessage.id)).toBe(false);
    expect(settledIds.has(overMaxBridgeMessage.id)).toBe(true);
    expect(settledIds.has(unlistedBridgeMessage.id)).toBe(true);

    const touchedMsg = await db.prisma.message.findUniqueOrThrow({ where: { id: activeBridgeMessage.id } });
    expect((touchedMsg.card as MessageCardData | null)?.status).toBe('running');
    expect(touchedMsg.updatedAt!.getTime()).toBeGreaterThan(twentyMinutesAgo.getTime());

    expect(completeActiveWorkingTurn).toHaveBeenCalledTimes(1);
    expect(completeActiveWorkingTurn).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: deadAsyncTurnId }),
      { content: SERVER_TIMEOUT_CONTENT, status: 'timeout', timedOutBy: 'server' },
    );
    const touchedAsync = await db.prisma.asyncAgentTurn.findUniqueOrThrow({ where: { id: liveAsyncTurnId } });
    expect((touchedAsync.context as { lastActivityAt?: number }).lastActivityAt).toBeGreaterThan(
      twentyMinutesAgo.getTime(),
    );
  });

  it('recovers server-reaped timeout messages on late authentic completion and upload, while protecting agent-settled timeouts and completed messages', async () => {
    const db = await openTempDb();
    const channel = await db.prisma.channel.create({
      data: { name: 'late-recovery-repro', kind: 'channel' },
    });
    await db.prisma.channelMember.create({
      data: { channelId: channel.id, agentId: 'bot-1' },
    });

    const serverTimedOut = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: SERVER_TIMEOUT_CONTENT,
        card: {
          title: 'lead-bot',
          status: 'timeout',
          timedOutBy: 'server',
          startedAt: Date.now() - 60_000,
          finishedAt: Date.now() - 50_000,
          summary: SERVER_TIMEOUT_CONTENT,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    const legacyServerTimedOut = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: SERVER_TIMEOUT_CONTENT,
        card: {
          title: 'lead-bot',
          status: 'timeout',
          startedAt: Date.now() - 60_000,
          finishedAt: Date.now() - 50_000,
          summary: SERVER_TIMEOUT_CONTENT,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    const agentTimedOut = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: 'Turn timed out',
        card: {
          title: 'lead-bot',
          status: 'timeout',
          timedOutBy: 'agent',
          startedAt: Date.now() - 60_000,
          finishedAt: Date.now() - 50_000,
          summary: 'Turn timed out',
        } as unknown as Prisma.InputJsonValue,
      },
    });

    // 1. TurnUploadAuthGuard allows owner POST upload on server-reaped timeout, blocks GET, blocks other bots, blocks agent-settled timeout
    const makeGuard = (botUserId: string) =>
      new TurnUploadAuthGuard(
        db.prisma,
        { verifyBotRequest: vi.fn(async () => ({ ok: true, method: 'bot-key', botUserId })) } as never,
        {
          isBotChannelMember: vi.fn(async (_ch: string, agentId: string) => agentId === 'bot-1'),
          getChannelOrgId: vi.fn(async () => null),
        } as never,
      );
    const makeCtx = (method: string, turnId: string) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ method, headers: { 'x-bubai-turn': turnId }, params: {} }),
        }),
      }) as never;

    expect(await makeGuard('bot-1').canActivate(makeCtx('POST', serverTimedOut.id))).toBe(true);
    expect(await makeGuard('bot-1').canActivate(makeCtx('POST', legacyServerTimedOut.id))).toBe(true);
    await expect(makeGuard('bot-2').canActivate(makeCtx('POST', serverTimedOut.id))).rejects.toThrow('Forbidden');
    await expect(makeGuard('bot-1').canActivate(makeCtx('GET', serverTimedOut.id))).rejects.toThrow('Forbidden');
    await expect(makeGuard('bot-1').canActivate(makeCtx('POST', agentTimedOut.id))).rejects.toThrow('Forbidden');

    // 2. TurnSettlementService recovers server-reaped & legacy server-reaped timeouts on status === 'completed'
    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (event: { type: string; payload: Record<string, unknown> }) => {
        broadcasts.push(event);
      }),
    };
    const turnState = new TurnStateService(db.prisma as never, broadcast as never, {} as never, {} as never);
    const settlement = new TurnSettlementService(
      db.prisma,
      new EventEmitter2(),
      broadcast as never,
      { isBotChannelMember: vi.fn(async () => true) } as never,
      {
        getReactionsForMessages: async () => new Map(),
        formatMessageRow: (row: MessageRow) => ({ id: row.id, content: row.content, card: row.card, attachments: row.attachments }),
      } as never,
      { settleTurnReaction: vi.fn(async () => {}) } as never,
      turnState,
      new AgentMentionPolicy({ maxAgentMentionHopsRaw: '3' } as never),
      { removeTurnPermissions: vi.fn(async () => {}) } as never,
      { settleRunInTransaction: async () => null, emitUpdated: async () => {} } as never,
    );

    const attachment = {
      id: 'att-rec-1',
      name: 'demo.mp4',
      mimeType: 'video/mp4',
      size: 4096,
      url: '/api/uploads/att-rec-1-demo.mp4',
    };

    // Counterexample: late failed status must NOT overwrite server-reaped timeout
    const failedAttempt = await settlement.settleBotTurn(
      serverTimedOut as unknown as MessageRow,
      { content: 'Late error', status: 'failed' },
      { requireChannelMembership: true },
    );
    expect(failedAttempt).toBeUndefined();

    // Recovery succeeds for server-reaped timeout with attachments
    const recovered = await settlement.settleBotTurn(
      serverTimedOut as unknown as MessageRow,
      { content: 'Final verified reply', status: 'completed', attachments: [attachment] },
      { requireChannelMembership: true },
    );
    expect(recovered).toBeDefined();
    const recoveredRow = await db.prisma.message.findUniqueOrThrow({ where: { id: serverTimedOut.id } });
    expect(recoveredRow.content).toBe('Final verified reply');
    expect((recoveredRow.card as MessageCardData | null)?.status).toBe('completed');
    expect((recoveredRow.card as MessageCardData | null)?.timedOutBy).toBeUndefined();
    expect(recoveredRow.attachments).toEqual([attachment]);
    expect(broadcasts.some((b) => b.type === 'message.updated' && b.payload.id === serverTimedOut.id && b.payload.justCompleted === true)).toBe(true);

    // Counterexample: duplicate completion cannot overwrite already-completed message
    const dupCompleted = await settlement.settleBotTurn(
      recoveredRow as unknown as MessageRow,
      { content: 'Should not overwrite', status: 'completed' },
      { requireChannelMembership: true },
    );
    expect(dupCompleted).toBeUndefined();

    // Counterexample: agent-settled explicit timeout is NOT overwritten by late completion
    const agentOverwrite = await settlement.settleBotTurn(
      agentTimedOut as unknown as MessageRow,
      { content: 'Late reply', status: 'completed' },
      { requireChannelMembership: true },
    );
    expect(agentOverwrite).toBeUndefined();

    // Legacy server-reaped timeout (no timedOutBy field) also recovers cleanly
    const legacyRecovered = await settlement.settleBotTurn(
      legacyServerTimedOut as unknown as MessageRow,
      { content: 'Recovered legacy timeout', status: 'completed' },
      { requireChannelMembership: true },
    );
    expect(legacyRecovered).toBeDefined();
    const legacyAfter = await db.prisma.message.findUniqueOrThrow({ where: { id: legacyServerTimedOut.id } });
    expect((legacyAfter.card as MessageCardData | null)?.status).toBe('completed');
    expect(legacyAfter.content).toBe('Recovered legacy timeout');
  });

  it('uses card.startedAt instead of row.createdAt when polling retried Botmux turns', async () => {
    const db = await openTempDb();
    const channel = await db.prisma.channel.create({
      data: { name: 'botmux-retry-repro', kind: 'channel' },
    });

    const now = Date.now();
    const fiftyOneHoursAgo = new Date(now - 51 * 60 * 60_000);
    const thirteenHoursAgo = new Date(now - 13 * 60 * 60_000);
    const twoMinutesAgo = new Date(now - 2 * 60_000);

    const freshBotmuxRetry = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        botmuxSessionId: 'sess-retry-1',
        content: '',
        createdAt: fiftyOneHoursAgo,
        updatedAt: twoMinutesAgo,
        card: {
          title: 'bot-1',
          status: 'running',
          startedAt: twoMinutesAgo.getTime(),
          summary: `${BOTMUX_TRIGGER_SUMMARY_PREFIX}trg-fresh`,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const expiredBotmuxRetry = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        botmuxSessionId: 'sess-retry-1',
        content: '',
        createdAt: fiftyOneHoursAgo,
        updatedAt: new Date(now - 5_000),
        card: {
          title: 'bot-1',
          status: 'running',
          startedAt: thirteenHoursAgo.getTime(),
          summary: `${BOTMUX_TRIGGER_SUMMARY_PREFIX}trg-expired`,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const seenCreatedAts: Array<{ id: string; createdAtMs: number }> = [];
    const { service } = createService(db.prisma, {
      botmuxEnabled: true,
      isLocalBotmux: true,
      readAntigravityTurnOutcome: async (input) => {
        seenCreatedAts.push({
          id: String(input.placeholderMessageId),
          createdAtMs: (input.createdAt as Date).getTime(),
        });
        return null;
      },
    });

    await service.pollBotmuxTurns();

    const freshAfter = await db.prisma.message.findUniqueOrThrow({ where: { id: freshBotmuxRetry.id } });
    expect((freshAfter.card as MessageCardData | null)?.status).toBe('running');
    expect(freshAfter.content).toBe('');

    const expiredAfter = await db.prisma.message.findUniqueOrThrow({ where: { id: expiredBotmuxRetry.id } });
    expect((expiredAfter.card as MessageCardData | null)?.status).toBe('timeout');
    expect((expiredAfter.card as MessageCardData | null)?.timedOutBy).toBe('server');
    expect(expiredAfter.content).toBe(SERVER_TIMEOUT_CONTENT);

    const freshLookedUp = seenCreatedAts.find((entry) => entry.id === freshBotmuxRetry.id);
    expect(freshLookedUp?.createdAtMs).toBe(twoMinutesAgo.getTime());
  });

  it('keeps server-timed-out non-schedule turns recoverable while blocking late recovery for terminal schedule turns', () => {
    expect(
      TurnTimeoutPolicy.isRecoverableServerTimeoutMessage({
        content: SERVER_TIMEOUT_CONTENT,
        card: { title: 'bot-1', status: 'timeout', summary: SERVER_TIMEOUT_CONTENT, timedOutBy: 'server' },
        adapterMeta: { adapter: 'gateway' },
      }),
    ).toBe(true);

    expect(
      TurnTimeoutPolicy.isRecoverableServerTimeoutMessage({
        content: SERVER_TIMEOUT_CONTENT,
        card: { title: 'bot-1', status: 'timeout', summary: SERVER_TIMEOUT_CONTENT, timedOutBy: 'server' },
        adapterMeta: { scheduleId: 'sched-1', scheduleRun: 1, scheduleRunId: 'run-1' },
      }),
    ).toBe(false);

    expect(
      TurnTimeoutPolicy.isRecoverableServerTimeoutMessage({
        content: SERVER_TIMEOUT_CONTENT,
        card: { title: 'bot-1', status: 'timeout', summary: SERVER_TIMEOUT_CONTENT, timedOutBy: 'agent' },
        adapterMeta: null,
      }),
    ).toBe(false);
  });
});
