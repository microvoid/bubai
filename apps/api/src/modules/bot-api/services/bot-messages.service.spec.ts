import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { BotMessagesService } from './bot-messages.service.js';
import { BotTurnUpdatesService } from './bot-turn-updates.service.js';

function createService(overrides: {
  prisma?: Record<string, unknown>;
  isBotChannelMember?: boolean;
  knownAgents?: Array<{ id: string; name: string; defaultName: string }>;
} = {}) {
  const prisma = (overrides.prisma ?? {}) as any;
  const config = { authRequired: false, port: 3000 } as any;
  const events = { emit: vi.fn() } as any;
  const broadcast = { broadcastChannel: vi.fn().mockResolvedValue(undefined) } as any;
  const channelAccess = {
    isBotChannelMember: vi.fn().mockResolvedValue(overrides.isBotChannelMember ?? true),
  } as any;
  const messageMapper = {
    formatMessageRow: vi.fn((r: any) => ({
      id: r.id,
      channelId: r.channelId,
      threadId: r.threadId || undefined,
      replyToId: r.replyToId || undefined,
      senderId: r.senderAgentId || r.senderUserId || 'u-owner',
      senderRole: r.senderAgentId ? 'agent' : 'human',
      content: r.content,
      attachments: r.attachments || undefined,
      adapterMeta: r.adapterMeta || undefined,
      createdAt: r.createdAt.getTime(),
    })),
    getReactionsForMessages: vi.fn().mockResolvedValue(new Map()),
  } as any;
  const dispatcher = {
    listAgents: vi.fn().mockResolvedValue(overrides.knownAgents ?? [{ id: 'bot-1', name: 'DevBot', defaultName: 'DevBot' }]),
    gateway: { removeTurnPermissions: vi.fn().mockResolvedValue(undefined) },
  } as any;
  const botmuxAdapter = { isEnabled: vi.fn().mockReturnValue(false) } as any;
  const mentionPolicy = {
    getAgentMentionHop: vi.fn().mockReturnValue(0),
    mergeAgentMentionHop: vi.fn((a: unknown, b: unknown) => a ?? b ?? null),
  } as any;
  const turnReactions = { settleTurnReaction: vi.fn().mockResolvedValue(undefined) } as any;
  const scheduleSettlement = {
    settleRunInTransaction: vi.fn().mockResolvedValue(null),
    emitUpdated: vi.fn().mockResolvedValue(undefined),
  } as any;
  const authService = {
    resolveDisplayName: (name?: string | null, email?: string | null) => name || email || 'User',
  } as any;

  return new BotMessagesService(
    prisma,
    config,
    events,
    broadcast,
    channelAccess,
    messageMapper,
    dispatcher,
    botmuxAdapter,
    mentionPolicy,
    turnReactions,
    scheduleSettlement,
    undefined,
    undefined,
    authService,
  );
}

describe('BotMessagesService (Pillar A read APIs & scope filtering)', () => {
  const botKeyAuth: BotAuthResult = { ok: true, method: 'bot-key', botUserId: 'bot-1' };
  const msgUuid = '11111111-1111-4111-8111-111111111111';
  const chUuid = '22222222-2222-4222-8222-222222222222';
  const threadRootUuid = '33333333-3333-4333-8333-333333333333';

  it('getMessage returns full message details with sender name and enforces channel membership', async () => {
    const createdAt = new Date('2026-01-01T10:00:00Z');
    const att = { id: 'att-1', name: 'spec.png', mimeType: 'image/png', size: 256, url: '/api/uploads/att-1-spec.png' };
    const prisma = {
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: msgUuid,
          channelId: chUuid,
          threadId: threadRootUuid,
          replyToId: null,
          senderUserId: 'u-1',
          senderAgentId: null,
          content: '请参考这个设计稿',
          attachments: [att],
          card: null,
          adapterMeta: null,
          createdAt,
          updatedAt: null,
          channel: { id: chUuid, organizationId: 'org-1', visibility: 'private' },
        }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({ id: 'u-1', name: 'Alice', email: 'alice@example.com' }),
      },
    };

    const service = createService({ prisma, isBotChannelMember: true });
    const res = await service.getMessage(botKeyAuth, msgUuid, {});
    expect(res).toEqual({
      ok: true,
      message: {
        id: msgUuid,
        channelId: chUuid,
        threadId: threadRootUuid,
        replyToId: null,
        senderId: 'u-1',
        sender: 'Alice',
        role: 'human',
        content: '请参考这个设计稿',
        attachments: [att],
        createdAt: createdAt.getTime(),
      },
    });

    // Non-member -> 403
    const forbiddenService = createService({ prisma, isBotChannelMember: false });
    await expect(forbiddenService.getMessage(botKeyAuth, msgUuid, {})).rejects.toThrow(ForbiddenException);

    // Mismatched botId with bot-key -> 403
    await expect(service.getMessage(botKeyAuth, msgUuid, { botId: 'bot-other' })).rejects.toThrow(ForbiddenException);

    // Invalid UUID -> 400
    await expect(service.getMessage(botKeyAuth, 'not-a-uuid', {})).rejects.toThrow(BadRequestException);

    // Missing/deleted message -> 404
    const missingService = createService({
      prisma: { message: { findFirst: vi.fn().mockResolvedValue(null) } },
    });
    await expect(missingService.getMessage(botKeyAuth, msgUuid, {})).rejects.toThrow(NotFoundException);
  });

  it('getChannelMessages supports scope=current|ambient|channel, before cursor, and filters progress/runtime noise', async () => {
    const t = (sec: number) => new Date(1_700_000_000_000 + sec * 1000);
    const ambientRow = {
      id: 'aaaa1111-1111-4111-8111-111111111111',
      channelId: chUuid,
      threadId: null,
      replyToId: null,
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '频道背景讨论',
      attachments: null,
      card: null,
      adapterMeta: null,
      createdAt: t(1),
    };
    const rootRow = {
      id: threadRootUuid,
      channelId: chUuid,
      threadId: null,
      replyToId: null,
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '发起话题：登录页优化',
      attachments: null,
      card: null,
      adapterMeta: null,
      createdAt: t(5),
    };
    const progressRow = {
      id: 'bbbb1111-1111-4111-8111-111111111111',
      channelId: chUuid,
      threadId: threadRootUuid,
      replyToId: null,
      senderUserId: null,
      senderAgentId: 'bot-1',
      content: '正在编译...',
      attachments: null,
      card: null,
      adapterMeta: { messageKind: 'progress' },
      createdAt: t(6),
    };
    const timeoutRow = {
      id: 'cccc1111-1111-4111-8111-111111111111',
      channelId: chUuid,
      threadId: threadRootUuid,
      replyToId: null,
      senderUserId: null,
      senderAgentId: 'bot-1',
      content: '等待回复超时',
      attachments: null,
      card: { title: 'DevBot', status: 'timeout' },
      adapterMeta: null,
      createdAt: t(7),
    };
    const replyRow = {
      id: 'dddd1111-1111-4111-8111-111111111111',
      channelId: chUuid,
      threadId: threadRootUuid,
      replyToId: null,
      senderUserId: null,
      senderAgentId: 'bot-1',
      content: '已完成样式调整',
      attachments: null,
      card: { title: 'DevBot', status: 'completed' },
      adapterMeta: { messageKind: 'final' },
      createdAt: t(8),
    };

    const findManyMock = vi.fn().mockImplementation(async (args: { where: any }) => {
      if (args.where.OR) {
        return [replyRow, timeoutRow, progressRow, rootRow];
      }
      if (args.where.createdAt?.lt && args.where.createdAt.lt.getTime() === t(5).getTime()) {
        return [ambientRow];
      }
      return [rootRow, ambientRow];
    });
    const findFirstMock = vi.fn().mockImplementation(async (args: { where: { id: string } }) => {
      if (args.where.id === threadRootUuid) return rootRow;
      return null;
    });

    const prisma = {
      channel: { findUnique: vi.fn().mockResolvedValue({ id: chUuid, organizationId: 'org-1', visibility: 'public' }) },
      message: { findMany: findManyMock, findFirst: findFirstMock },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]) },
    };

    const service = createService({ prisma, isBotChannelMember: true });

    // scope=current in thread filters out progress & timeout noise and keeps root + final reply with senderName
    const current = await service.getChannelMessages(botKeyAuth, chUuid, {
      threadId: threadRootUuid,
      scope: 'current',
      limit: '10',
    });
    expect(current.scope).toBe('current');
    expect(current.messages.map((m) => ({ id: m.id, senderName: m.senderName }))).toEqual([
      { id: threadRootUuid, senderName: 'Alice' },
      { id: replyRow.id, senderName: 'DevBot' },
    ]);

    // scope=ambient loads top-level messages strictly before threadRoot createdAt
    const ambient = await service.getChannelMessages(botKeyAuth, chUuid, {
      threadId: threadRootUuid,
      scope: 'ambient',
      limit: '10',
    });
    expect(ambient.scope).toBe('ambient');
    expect(ambient.messages.map((m) => m.id)).toEqual([ambientRow.id]);

    // scope=channel with before cursor returns top-level messages before cursor
    const channelBefore = await service.getChannelMessages(botKeyAuth, chUuid, {
      scope: 'channel',
      before: threadRootUuid,
      limit: '10',
    });
    expect(channelBefore.scope).toBe('channel');
    expect(channelBefore.messages.map((m) => m.id)).toEqual([ambientRow.id]);
  });

  it('postMessage validates replyToId exists in the same channel and is not soft-deleted', async () => {
    const validReplyId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const otherChannelReplyId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const createdAt = new Date('2026-01-01T12:00:00Z');

    const findFirstMock = vi.fn().mockImplementation(async (args: { where?: any }) => {
      if (args.where?.id === validReplyId && args.where?.channelId === chUuid && args.where?.deletedAt === null) {
        return { id: validReplyId };
      }
      return null;
    });
    const createMock = vi.fn().mockResolvedValue({
      id: '99999999-9999-4999-8999-999999999999',
      channelId: chUuid,
      threadId: null,
      replyToId: validReplyId,
      senderUserId: null,
      senderAgentId: 'bot-1',
      content: 'reply ok',
      attachments: null,
      card: null,
      adapterMeta: null,
      createdAt,
    });
    const prisma = {
      channel: {
        findUnique: vi.fn().mockResolvedValue({
          id: chUuid,
          organizationId: 'org-1',
          visibility: 'public',
          archived: false,
          expiresAt: null,
        }),
      },
      message: {
        findFirst: findFirstMock,
        create: createMock,
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };

    const service = createService({ prisma, isBotChannelMember: true });

    // Valid same-channel replyToId succeeds
    const okRes = await service.postMessage(botKeyAuth, {
      channelId: chUuid,
      content: 'reply ok',
      replyToId: validReplyId,
      standalone: true,
    } as any);
    expect(okRes.status).toBe(201);
    expect(createMock).toHaveBeenCalledTimes(1);

    // Cross-channel or soft-deleted replyToId is rejected with 400
    await expect(
      service.postMessage(botKeyAuth, {
        channelId: chUuid,
        content: 'bad reply',
        replyToId: otherChannelReplyId,
        standalone: true,
      } as any),
    ).rejects.toThrow(BadRequestException);

    // Non-UUID replyToId is rejected with 400
    await expect(
      service.postMessage(botKeyAuth, {
        channelId: chUuid,
        content: 'bad uuid',
        replyToId: 'not-a-uuid',
        standalone: true,
      } as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('BotTurnUpdatesService.getTurnHistory uses card.triggerMessageId before agentRequestId for excludeMessageId (fixes thread & bareMention queued refresh)', async () => {
    const turnId = '44444444-4444-4444-8444-444444444444';
    const triggerId = '55555555-5555-4555-8555-555555555555';
    const bareRequestId = '66666666-6666-4666-8666-666666666666';

    const buildHistoryForTurn = vi.fn().mockResolvedValue([]);
    const prisma = {
      message: {
        findFirst: vi
          .fn()
          // Case 1: Thread turn where agentRequestId is null and card.triggerMessageId is set
          .mockResolvedValueOnce({
            id: turnId,
            channelId: chUuid,
            threadId: threadRootUuid,
            senderAgentId: 'bot-1',
            agentRequestId: null,
            card: { title: 'DevBot', status: 'running', triggerMessageId: triggerId },
          })
          // Case 2: Bare @mention turn where agentRequestId points to preceding message while card.triggerMessageId is the bare @ message
          .mockResolvedValueOnce({
            id: turnId,
            channelId: chUuid,
            threadId: null,
            senderAgentId: 'bot-1',
            agentRequestId: bareRequestId,
            card: { title: 'DevBot', status: 'running', triggerMessageId: triggerId },
          }),
      },
    } as any;

    const updatesService = new BotTurnUpdatesService(
      prisma,
      new EventEmitter2(),
      { broadcastChannel: vi.fn() } as any,
      {
        isBotChannelMember: vi.fn().mockResolvedValue(true),
        getChannelOrgId: vi.fn().mockResolvedValue('org-1'),
      } as any,
      { formatMessageRow: vi.fn(), getReactionsForMessages: vi.fn().mockResolvedValue(new Map()) } as any,
      {} as any,
      {} as any,
      { findAsyncTurn: vi.fn().mockResolvedValue(null) } as any,
      {} as any,
      {} as any,
      { buildHistoryForTurn } as any,
      { listAgents: vi.fn().mockResolvedValue([]) } as any,
    );

    await updatesService.getTurnHistory(botKeyAuth, turnId);
    expect(buildHistoryForTurn).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        channelId: chUuid,
        threadId: threadRootUuid,
        excludeMessageId: triggerId,
        excludeTurnId: turnId,
      }),
    );

    await updatesService.getTurnHistory(botKeyAuth, turnId);
    expect(buildHistoryForTurn).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        channelId: chUuid,
        threadId: null,
        excludeMessageId: triggerId,
        excludeTurnId: turnId,
      }),
    );
  });
});
