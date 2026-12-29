import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase, Prisma } from '@bubai/db';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthService, BotAuthResult } from '../../../auth/auth.service.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import type { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { ChannelSharedContextService } from '../../agents/services/channel-shared-context.service.js';
import { TurnContextBuilderService } from '../../agents/services/turn-context-builder.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { BotChannelContextService } from './bot-channel-context.service.js';

function botKeyAuth(botUserId: string): BotAuthResult {
  return { ok: true, method: 'bot-key', botUserId };
}

describe('BotChannelContextService + ChannelSharedContextService + TurnContextBuilderService (real PGlite)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-bot-channel-ctx-'));
    const db = await openChatDatabase({
      dataDir: path.join(tmpDir, 'pgdata'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const config = {
      port: 3000,
      authRequired: true,
      contextHistoryLimit: 20,
      threadAncestorHistoryLimit: 6,
    } as unknown as AppConfigService;
    const authService = {
      resolveDisplayName: (name: string | null | undefined, email: string | null | undefined) =>
        name?.trim() || email?.trim() || 'User',
    } as unknown as AuthService;
    const channelAccess = new ChannelAccessPolicy(db.prisma);
    const messageMapper = new MessageMapper(db.prisma);
    const knownAgents = [
      { id: 'bot-alpha', name: 'Alpha Bot', defaultName: 'Alpha Bot' },
      { id: 'bot-beta', name: 'Beta Bot', defaultName: 'Beta Bot' },
    ];
    const dispatcher = {
      listAgents: async () => knownAgents,
    } as unknown as AgentDispatcherService;

    const sharedContext = new ChannelSharedContextService(db.prisma, authService);
    const contextBuilder = new TurnContextBuilderService(
      db.prisma,
      config,
      authService,
      undefined,
      sharedContext,
    );
    const botChannelContext = new BotChannelContextService(
      db.prisma,
      config,
      channelAccess,
      messageMapper,
      dispatcher,
      sharedContext,
      authService,
    );

    const channelId = '11111111-1111-4111-8111-111111111111';
    const otherChannelId = '22222222-2222-4222-8222-222222222222';
    await db.prisma.user.create({
      data: { id: 'u-alice', name: 'Alice', email: 'alice@example.com' },
    });
    await db.prisma.channel.createMany({
      data: [
        { id: channelId, name: 'dev-ops', kind: 'channel', visibility: 'private', createdByUserId: 'u-alice' },
        { id: otherChannelId, name: 'secret-room', kind: 'channel', visibility: 'private', createdByUserId: 'u-alice' },
      ],
    });
    await db.prisma.channelMember.createMany({
      data: [
        { channelId, userId: 'u-alice' },
        { channelId, agentId: 'bot-alpha' },
        { channelId: otherChannelId, agentId: 'bot-beta' },
      ],
    });

    return {
      db,
      channelId,
      otherChannelId,
      sharedContext,
      contextBuilder,
      botChannelContext,
      knownAgents,
    };
  }

  it('P0: enforces strict channel membership & forged botId rejection across search/threads/pins/canvas', async () => {
    const { botChannelContext, channelId, otherChannelId } = await createHarness();

    // Non-member bot rejected on all 4 endpoints
    await expect(
      botChannelContext.searchChannelMessages(botKeyAuth('bot-beta'), channelId, { q: 'deploy' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      botChannelContext.listChannelThreads(botKeyAuth('bot-beta'), channelId, {}),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      botChannelContext.getChannelPins(botKeyAuth('bot-beta'), channelId, {}),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      botChannelContext.getChannelCanvas(botKeyAuth('bot-beta'), channelId, {}),
    ).rejects.toThrow(ForbiddenException);

    // Forged botId query mismatch with bot-key rejected
    await expect(
      botChannelContext.getChannelCanvas(botKeyAuth('bot-alpha'), otherChannelId, { botId: 'bot-beta' }),
    ).rejects.toThrow(ForbiddenException);

    // Empty search parameters rejected
    await expect(
      botChannelContext.searchChannelMessages(botKeyAuth('bot-alpha'), channelId, {}),
    ).rejects.toThrow(BadRequestException);
  });

  it('P0: searches channel history with ILIKE wildcard escaping, noise/deleted filtering, sender & attachment filters', async () => {
    const { db, botChannelContext, channelId } = await createHarness();
    const baseTime = Date.now() - 60_000;

    await db.prisma.message.createMany({
      data: [
        {
          id: '10000000-0000-4000-8000-000000000001',
          channelId,
          senderUserId: 'u-alice',
          content: 'Release 100%_exact rollout completed',
          attachments: [
            { id: 'att-1', name: 'report.html', mimeType: 'text/html', size: 100, url: '/uploads/report.html' },
          ] as unknown as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 1_000),
        },
        {
          id: '10000000-0000-4000-8000-000000000002',
          channelId,
          senderUserId: 'u-alice',
          content: 'Release 100XXexact should NOT match escaped wildcard',
          createdAt: new Date(baseTime + 2_000),
        },
        {
          id: '10000000-0000-4000-8000-000000000003',
          channelId,
          senderAgentId: 'bot-alpha',
          content: 'Progress ping 100%_exact',
          adapterMeta: { messageKind: 'progress' } as unknown as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 3_000),
        },
        {
          id: '10000000-0000-4000-8000-000000000004',
          channelId,
          senderAgentId: 'bot-alpha',
          content: 'Deleted 100%_exact secret',
          deletedAt: new Date(baseTime + 4_000),
          createdAt: new Date(baseTime + 4_000),
        },
        {
          id: '10000000-0000-4000-8000-000000000005',
          channelId,
          senderAgentId: 'bot-alpha',
          content: 'Running placeholder 100%_exact',
          card: { title: 'Alpha Bot', status: 'running' } as unknown as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 5_000),
        },
      ],
    });

    // Wildcard `%` and `_` must be escaped literally; deleted/progress/running excluded
    const escapedRes = await botChannelContext.searchChannelMessages(botKeyAuth('bot-alpha'), channelId, {
      q: '100%_exact',
    });
    expect(escapedRes.results.map((m) => m.id)).toEqual(['10000000-0000-4000-8000-000000000001']);

    // Attachment-only filter works without text query
    const attRes = await botChannelContext.searchChannelMessages(botKeyAuth('bot-alpha'), channelId, {
      hasAttachments: '1',
      sender: 'alice',
    });
    expect(attRes.results.map((m) => m.id)).toEqual(['10000000-0000-4000-8000-000000000001']);
  });

  it('P0 + P2: injects budgeted Canvas + Pins in channelContext and projects deterministic threadSummary back to main channel', async () => {
    const { db, contextBuilder, botChannelContext, channelId, knownAgents } = await createHarness();
    const baseTime = Date.now() - 120_000;

    // Seed oversized 5,000-char Canvas + 7 Pins (should truncate canvas to <= 2000 & cap pins to 5)
    const longCanvas = 'Project Charter: ' + 'X'.repeat(5_000);
    await db.prisma.channelCanvas.create({
      data: { channelId, content: longCanvas, revision: 4 },
    });

    const pinMsgIds: string[] = [];
    for (let i = 1; i <= 7; i += 1) {
      const id = `20000000-0000-4000-8000-00000000000${i}`;
      pinMsgIds.push(id);
      await db.prisma.message.create({
        data: {
          id,
          channelId,
          senderUserId: 'u-alice',
          content: `Decision #${i}: ` + 'D'.repeat(500),
          createdAt: new Date(baseTime + i * 1_000),
        },
      });
      await db.prisma.messagePin.create({
        data: {
          channelId,
          messageId: id,
          pinnedByUserId: 'u-alice',
          pinnedAt: new Date(baseTime + i * 1_000),
        },
      });
    }

    // Thread A: pinned reply inside thread wins over trailing chatter
    const threadARoot = '30000000-0000-4000-8000-000000000001';
    const threadAPinned = '30000000-0000-4000-8000-000000000002';
    const threadATrailing = '30000000-0000-4000-8000-000000000003';
    // Thread B: only running / progress / deleted / [[NO_REPLY]] -> NO bogus summary
    const threadBRoot = '30000000-0000-4000-8000-000000000010';
    // Thread C: isolated bridge thread -> must NEVER leak into main channel summary or threads list
    const threadCRoot = '30000000-0000-4000-8000-000000000020';
    const triggerMsgId = '30000000-0000-4000-8000-000000000099';

    await db.prisma.message.createMany({
      data: [
        {
          id: threadARoot,
          channelId,
          senderUserId: 'u-alice',
          content: 'Investigate checkout latency spike',
          createdAt: new Date(baseTime + 20_000),
        },
        {
          id: threadAPinned,
          channelId,
          threadId: threadARoot,
          senderAgentId: 'bot-alpha',
          content: '**Root cause confirmed**: missing index on orders.user_id, fixed in PR #42.',
          adapterMeta: { messageKind: 'final' } as unknown as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 21_000),
        },
        {
          id: threadATrailing,
          channelId,
          threadId: threadARoot,
          senderUserId: 'u-alice',
          content: 'thanks!',
          createdAt: new Date(baseTime + 22_000),
        },
        {
          id: threadBRoot,
          channelId,
          senderUserId: 'u-alice',
          content: 'Pending noisy thread',
          createdAt: new Date(baseTime + 25_000),
        },
        {
          id: '30000000-0000-4000-8000-000000000011',
          channelId,
          threadId: threadBRoot,
          senderAgentId: 'bot-alpha',
          content: '[[NO_REPLY]]',
          createdAt: new Date(baseTime + 26_000),
        },
        {
          id: '30000000-0000-4000-8000-000000000012',
          channelId,
          threadId: threadBRoot,
          senderAgentId: 'bot-alpha',
          content: '',
          card: { title: 'Alpha Bot', status: 'running' } as unknown as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 27_000),
        },
        {
          id: '30000000-0000-4000-8000-000000000013',
          channelId,
          threadId: threadBRoot,
          senderUserId: 'u-alice',
          content: 'Deleted secret reply',
          deletedAt: new Date(baseTime + 28_000),
          createdAt: new Date(baseTime + 28_000),
        },
        {
          id: threadCRoot,
          channelId,
          senderUserId: 'u-alice',
          content: 'Isolated Feishu bridge thread',
          adapterMeta: { bridge: { isolatedThread: true } } as unknown as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 30_000),
        },
        {
          id: '30000000-0000-4000-8000-000000000021',
          channelId,
          threadId: threadCRoot,
          senderAgentId: 'bot-alpha',
          content: 'Private bridge conclusion must not leak',
          createdAt: new Date(baseTime + 31_000),
        },
        {
          id: triggerMsgId,
          channelId,
          senderUserId: 'u-alice',
          content: '@Alpha Bot give me status overview',
          createdAt: new Date(baseTime + 40_000),
        },
      ],
    });
    await db.prisma.messagePin.create({
      data: {
        channelId,
        messageId: threadAPinned,
        pinnedByUserId: 'u-alice',
        pinnedAt: new Date(baseTime + 23_000),
      },
    });

    const triggerRow = (await db.prisma.message.findUniqueOrThrow({
      where: { id: triggerMsgId },
    })) as unknown as MessageRow;
    const built = await contextBuilder.buildContext({
      channelId,
      saved: triggerRow,
      trimmed: triggerRow.content,
      attachments: [],
      knownAgents: knownAgents as never,
      targets: [knownAgents[0] as never],
    });

    // P0: Canvas truncated cleanly within 2000 chars + Pins capped at 5
    expect(built.channelContext?.canvas?.revision).toBe(4);
    expect(built.channelContext?.canvas?.truncated).toBe(true);
    expect(built.channelContext?.canvas?.content.length).toBeLessThanOrEqual(2_000);
    expect(built.channelContext?.canvas?.content).toContain('bub chat canvas');
    expect(built.channelContext?.pins?.length).toBe(5);
    expect(built.channelContext?.totalPinsCount).toBe(8);
    expect(built.channelContext?.pins?.every((p) => p.content.length <= 400)).toBe(true);

    // P2: Main channel history carries pinned conclusion for Thread A, omits Thread B noise & Thread C isolated bridge
    const historyA = built.historyMessages.find((m) => m.id === threadARoot);
    const historyB = built.historyMessages.find((m) => m.id === threadBRoot);
    const historyC = built.historyMessages.find((m) => m.id === threadCRoot);
    expect(historyA?.threadReplyCount).toBe(2);
    expect(historyA?.threadSummary).toContain('[置顶结论 · Alpha Bot]');
    expect(historyA?.threadSummary).toContain('missing index on orders.user_id');
    expect(historyB?.threadSummary).toBeUndefined();
    expect(historyC?.threadSummary).toBeUndefined();

    // P0+P2: Bot pull endpoints return full canvas, pins, and non-isolated threads
    const canvasRes = await botChannelContext.getChannelCanvas(botKeyAuth('bot-alpha'), channelId, {});
    expect(canvasRes.revision).toBe(4);
    expect(canvasRes.content).toBe(longCanvas);

    const pinsRes = await botChannelContext.getChannelPins(botKeyAuth('bot-alpha'), channelId, { limit: '10' });
    expect(pinsRes.pins.length).toBe(8);

    const threadsRes = await botChannelContext.listChannelThreads(botKeyAuth('bot-alpha'), channelId, {});
    expect(threadsRes.threads.map((t) => t.threadId)).toEqual([threadARoot]);
    expect(threadsRes.threads[0]?.summary).toContain('missing index on orders.user_id');
  });

  it('P2 regression: a newer high-volume hotspot thread (>40 replies) never starves sibling thread summaries or early pinned conclusions', async () => {
    const { db, contextBuilder, botChannelContext, channelId, knownAgents } = await createHarness();
    const baseTime = Date.now() - 3600_000;

    const olderRoot = '40000000-0000-4000-8000-000000000001';
    const olderConclusion = '40000000-0000-4000-8000-000000000002';
    const hotRoot = '40000000-0000-4000-8000-000000000010';
    const hotEarlyPinned = '40000000-0000-4000-8000-000000000011';
    const triggerId = '40000000-0000-4000-8000-000000000099';

    await db.prisma.message.createMany({
      data: [
        {
          id: olderRoot,
          channelId,
          senderUserId: 'u-alice',
          content: 'Earlier architectural thread',
          createdAt: new Date(baseTime + 1_000),
        },
        {
          id: olderConclusion,
          channelId,
          threadId: olderRoot,
          senderAgentId: 'bot-alpha',
          content: 'Finalized zero-migration storage contract.',
          adapterMeta: { messageKind: 'final' } as unknown as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 2_000),
        },
        {
          id: hotRoot,
          channelId,
          senderUserId: 'u-alice',
          content: 'High-volume 45-reply hotspot thread',
          createdAt: new Date(baseTime + 10_000),
        },
        {
          id: hotEarlyPinned,
          channelId,
          threadId: hotRoot,
          senderAgentId: 'bot-alpha',
          content: 'Pinned early hotspot verdict that must survive 44 newer replies.',
          adapterMeta: { messageKind: 'final' } as unknown as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 11_000),
        },
      ],
    });
    await db.prisma.messagePin.create({
      data: {
        channelId,
        messageId: hotEarlyPinned,
        pinnedByUserId: 'u-alice',
        pinnedAt: new Date(baseTime + 12_000),
      },
    });

    const hotReplies = Array.from({ length: 44 }, (_, idx) => ({
      channelId,
      threadId: hotRoot,
      senderAgentId: 'bot-alpha',
      content: `Hotspot follow-up reply #${idx + 1}`,
      createdAt: new Date(baseTime + (20 + idx) * 1_000),
    }));
    await db.prisma.message.createMany({ data: hotReplies });

    const triggerRow = (await db.prisma.message.create({
      data: {
        id: triggerId,
        channelId,
        senderUserId: 'u-alice',
        content: '@Alpha Bot check both thread summaries',
        createdAt: new Date(baseTime + 100_000),
      },
    })) as unknown as MessageRow;

    const built = await contextBuilder.buildContext({
      channelId,
      saved: triggerRow,
      trimmed: triggerRow.content,
      attachments: [],
      knownAgents: knownAgents as never,
      targets: [knownAgents[0] as never],
    });

    const olderHist = built.historyMessages.find((m) => m.id === olderRoot);
    const hotHist = built.historyMessages.find((m) => m.id === hotRoot);
    expect(olderHist?.threadSummary).toContain('Finalized zero-migration storage contract');
    expect(hotHist?.threadSummary).toContain('[置顶结论 · Alpha Bot]');
    expect(hotHist?.threadSummary).toContain('Pinned early hotspot verdict');

    const threadsRes = await botChannelContext.listChannelThreads(botKeyAuth('bot-alpha'), channelId, {
      limit: '10',
    });
    expect(threadsRes.threads.map((t) => t.threadId)).toEqual(
      expect.arrayContaining([olderRoot, hotRoot]),
    );
  });
});
