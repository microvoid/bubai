import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotMessageReadService } from '../../bot-api/services/bot-message-read.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { AgentScheduleRunnerService } from './agent-schedule-runner.service.js';
import { AgentScheduleSettlementService } from './agent-schedule-settlement.service.js';
import { AgentSchedulesService } from './agent-schedules.service.js';
import { TurnStateService } from './turn-state.service.js';

describe('Schedule running visibility & BotMessageRead replyCount real PGlite integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function openTempDb() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-sched-running-db-'));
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

  it('tracks one-shot silent schedule as running with live progress (memory + DB fallback), emits schedule.progress without agent.working, and clears progress on settlement', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const chA = randomUUID();
    const chB = randomUUID();
    const botId = 'bot-sched-1';

    await prisma.channel.createMany({
      data: [
        { id: chA, name: 'hunt-game', kind: 'channel', visibility: 'public', replyMode: 'channel' },
        { id: chB, name: 'other-room', kind: 'channel', visibility: 'public', replyMode: 'channel' },
      ],
    });
    await prisma.channelMember.createMany({
      data: [
        { id: randomUUID(), channelId: chA, agentId: botId, autoReply: false },
        { id: randomUUID(), channelId: chB, agentId: botId, autoReply: false },
      ],
    });

    const broadcasts: Array<{ event: Record<string, unknown>; target: unknown }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (event: Record<string, unknown>, target: unknown) => {
        broadcasts.push({ event, target });
      }),
    };
    const messageMapper = new MessageMapper(prisma as never);
    const turnState = new TurnStateService(
      prisma as never,
      broadcast as never,
      messageMapper,
      { settleTurnReaction: vi.fn(async () => {}) } as never,
    );
    const settlement = new AgentScheduleSettlementService(prisma as never, broadcast as never);
    const dispatcher = {
      listAgents: vi.fn(async () => [
        { id: botId, name: 'Game Leader', online: true, capabilities: ['async_push'] },
      ]),
      dispatchTurn: vi.fn(async () => ({ ok: true })),
    };
    const config = {
      asyncPushEnabled: true,
      defaultReplyMode: 'channel',
      publicUrl: 'http://127.0.0.1:3000',
      buzzSendCliPath: '/tmp/buzz-send.mjs',
      scheduleMinIntervalSec: 60,
      defaultScheduleTimeZone: 'Asia/Shanghai',
      authRequired: false,
    };
    const channelAccess = new ChannelAccessPolicy(prisma as never);
    const runner = new AgentScheduleRunnerService(
      prisma as never,
      config as never,
      dispatcher as never,
      turnState,
      {} as never,
      broadcast as never,
      messageMapper,
    );
    const schedulesService = new AgentSchedulesService(
      prisma as never,
      config as never,
      channelAccess,
      broadcast as never,
      runner,
      undefined,
      turnState,
    );

    const created = await schedulesService.createSchedule({
      channelId: chA,
      botId,
      title: 'HUNT-3D-MAP-P1 kickoff',
      prompt: 'Launch 3D map generation',
      scheduleKind: 'once',
      delaySec: 60,
      silent: true,
    });

    const triggered = await schedulesService.triggerNow(created.id, chA);
    expect(triggered.status).toBe('dispatched');
    expect(triggered.turnId).toBeTruthy();

    // Counterexample 1: one-shot silent schedule is disabled immediately on claim,
    // yet must report kind='running' (never 'done' or 'paused') and broadcast zero agent.working.
    const activeTurn = turnState.getActiveTurn(triggered.turnId!);
    expect(activeTurn).toBeDefined();
    expect(turnState.listPublicWorkingTurns(new Set([chA]))).toEqual([]);
    expect(broadcasts.some((b) => b.event.type === 'agent.working')).toBe(false);

    // Push live progress snapshot (simulating silent delegation step)
    await turnState.applyActiveTurnProgress(activeTurn!, {
      activeLabel: 'HUNT-3D-MAP-P1 浪浪山真3D地图生成',
      toolCount: 2,
      steps: [
        { id: 'del-1', kind: 'agent', label: 'HUNT-3D-MAP-P1 浪浪山真3D地图生成', status: 'running' },
      ],
    });

    // Zero agent.working, exactly 1 schedule.progress on chA (and zero bleed into chB)
    expect(broadcasts.some((b) => b.event.type === 'agent.working')).toBe(false);
    const progressEvents = broadcasts.filter((b) => b.event.type === 'schedule.progress');
    expect(progressEvents).toHaveLength(1);
    expect(progressEvents[0].event.payload).toMatchObject({
      channelId: chA,
      scheduleId: created.id,
      turnId: triggered.turnId,
    });

    const listedFromMemory = await schedulesService.listSchedules(chA);
    expect(listedFromMemory).toHaveLength(1);
    expect(listedFromMemory[0].enabled).toBe(false);
    expect(listedFromMemory[0].runCount).toBe(1);
    expect(listedFromMemory[0].lastRunStatus).toBe('running');
    expect(listedFromMemory[0].runningProgress).toMatchObject({
      activeLabel: 'HUNT-3D-MAP-P1 浪浪山真3D地图生成',
    });

    // Counterexample 2: cross-channel isolation (chB sees zero schedules)
    expect(await schedulesService.listSchedules(chB)).toEqual([]);

    // Multi-worker / restart fallback: clear in-memory TurnState and verify DB async_agent_turns hydration
    turnState.deleteActiveTurn(triggered.turnId!);
    const listedFromDbFallback = await schedulesService.listSchedules(chA);
    expect(listedFromDbFallback[0].runningProgress).toMatchObject({
      activeLabel: 'HUNT-3D-MAP-P1 浪浪山真3D地图生成',
    });

    // Settlement clears runningProgress and transitions status to 'done'
    await settlement.settleRun({
      turnId: triggered.turnId!,
      status: 'completed',
      messageId: null,
    });
    const afterSettle = await schedulesService.listSchedules(chA);
    expect(afterSettle[0].lastRunStatus).toBe('completed');
    expect(afterSettle[0].runningProgress).toBeNull();
  });

  it('BotMessageReadService returns accurate non-deleted replyCount per top-level message with cross-channel isolation', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const chA = randomUUID();
    const chB = randomUUID();
    const botId = 'bot-reader-1';
    const rootWithReplies = randomUUID();
    const rootWithoutReplies = randomUUID();
    const otherChRoot = randomUUID();

    await prisma.channel.createMany({
      data: [
        { id: chA, name: 'room-a', kind: 'channel', visibility: 'public', replyMode: 'channel' },
        { id: chB, name: 'room-b', kind: 'channel', visibility: 'public', replyMode: 'channel' },
      ],
    });
    await prisma.channelMember.create({
      data: { id: randomUUID(), channelId: chA, agentId: botId, autoReply: false },
    });
    await prisma.message.createMany({
      data: [
        { id: rootWithReplies, channelId: chA, senderAgentId: botId, content: 'Root with thread', createdAt: new Date(1_000) },
        { id: randomUUID(), channelId: chA, threadId: rootWithReplies, senderAgentId: botId, content: 'Reply 1', createdAt: new Date(2_000) },
        { id: randomUUID(), channelId: chA, threadId: rootWithReplies, senderAgentId: botId, content: 'Reply 2', createdAt: new Date(3_000) },
        { id: randomUUID(), channelId: chA, threadId: rootWithReplies, senderAgentId: botId, content: 'Soft-deleted reply', deletedAt: new Date(3_500), createdAt: new Date(3_200) },
        { id: rootWithoutReplies, channelId: chA, senderAgentId: botId, content: 'Standalone root', createdAt: new Date(4_000) },
        // Cross-channel row pointing to a different channel must never affect chA counts
        { id: otherChRoot, channelId: chB, senderAgentId: botId, content: 'Other channel', createdAt: new Date(5_000) },
        { id: randomUUID(), channelId: chB, threadId: otherChRoot, senderAgentId: botId, content: 'Other reply', createdAt: new Date(6_000) },
      ],
    });

    const readService = new BotMessageReadService(
      prisma as never,
      { authRequired: false } as never,
      new ChannelAccessPolicy(prisma as never),
      new MessageMapper(prisma as never),
      { listAgents: vi.fn(async () => [{ id: botId, name: 'Reader Bot' }]) } as never,
    );

    const history = await readService.getChannelMessages(
      { method: 'bot-key', botUserId: botId, scope: 'bot' } as never,
      chA,
      { scope: 'channel', limit: '20' },
    );

    expect(history.messages.map((m) => ({ id: m.id, replyCount: m.replyCount }))).toEqual([
      { id: rootWithReplies, replyCount: 2 },
      { id: rootWithoutReplies, replyCount: 0 },
    ]);
  });
});
