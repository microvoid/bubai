import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { describe, expect, it, vi } from 'vitest';
import type { AuthService } from '../../../auth/auth.service.js';
import type { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { TurnUploadAuthGuard } from './turn-upload-auth.guard.js';

function createContext(req: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('TurnUploadAuthGuard', () => {
  it('authorizes GET /api/uploads/*path with Express 5 multi-segment params array', async () => {
    const turnId = '11111111-1111-4111-8111-111111111111';
    const sourceId = '22222222-2222-4222-8222-222222222222';
    const channelId = '33333333-3333-4333-8333-333333333333';
    const storedName = 'att-1-report.pdf';

    const prisma = {
      asyncAgentTurn: {
        findUnique: vi.fn().mockResolvedValue({
          id: turnId,
          channelId,
          settledSilently: false,
          context: { botId: 'bot-1', triggerMessageId: sourceId },
        }),
      },
      message: {
        findUnique: vi.fn().mockResolvedValue({
          channelId,
          senderAgentId: null,
          agentRequestId: null,
          card: null,
          attachments: [
            {
              id: 'att-1',
              name: 'report.pdf',
              mimeType: 'application/pdf',
              size: 123,
              url: `/api/uploads/organization/org-1/uploads/channel/${channelId}/2026/12/${storedName}`,
            },
          ],
        }),
      },
      upload: {
        findUnique: vi.fn().mockResolvedValue({
          storedName,
          organizationId: 'org-1',
        }),
      },
    } as unknown as ChatPrismaClient;

    const authService = {
      verifyBotRequest: vi.fn().mockResolvedValue({ ok: true, method: 'bot-key', botUserId: 'bot-1' }),
    } as unknown as AuthService;

    const channelAccess = {
      isBotChannelMember: vi.fn().mockResolvedValue(true),
      getChannelOrgId: vi.fn().mockResolvedValue('org-1'),
    } as unknown as ChannelAccessPolicy;

    const guard = new TurnUploadAuthGuard(prisma, authService, channelAccess);
    const req: Record<string, unknown> = {
      method: 'GET',
      headers: {
        'x-bubai-turn': turnId,
        'x-bubai-source': sourceId,
      },
      params: {
        path: ['organization', 'org-1', 'uploads', 'channel', channelId, '2026', '12', storedName],
      },
    };

    await expect(guard.canActivate(createContext(req))).resolves.toBe(true);
    expect(prisma.upload.findUnique).toHaveBeenCalledWith({
      where: { storedName },
    });
  });

  it('authorizes GET when attachment belongs to contextAttachmentMessageIds in same channel and thread', async () => {
    const turnId = '11111111-1111-4111-8111-111111111111';
    const sourceId = '22222222-2222-4222-8222-222222222222';
    const ctxMsgId = '44444444-4444-4444-8444-444444444444';
    const channelId = '33333333-3333-4333-8333-333333333333';
    const threadId = '55555555-5555-4555-8555-555555555555';
    const storedName = 'att-ctx-history.png';

    const prisma = {
      asyncAgentTurn: {
        findUnique: vi.fn().mockResolvedValue({
          id: turnId,
          channelId,
          settledSilently: false,
          context: { botId: 'bot-1', triggerMessageId: sourceId },
        }),
      },
      message: {
        findUnique: vi.fn().mockResolvedValue({
          channelId,
          threadId,
          senderAgentId: null,
          agentRequestId: null,
          card: null,
          attachments: null,
          adapterMeta: {
            bridge: {
              contextAttachmentMessageIds: [ctxMsgId],
            },
          },
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            channelId,
            attachments: [
              {
                id: 'att-ctx',
                name: 'history.png',
                mimeType: 'image/png',
                size: 256,
                url: `/api/uploads/organization/org-1/uploads/channel/${channelId}/2026/12/${storedName}`,
              },
            ],
          },
        ]),
      },
      upload: {
        findUnique: vi.fn().mockResolvedValue({
          storedName,
          organizationId: 'org-1',
        }),
      },
    } as unknown as ChatPrismaClient;

    const authService = {
      verifyBotRequest: vi.fn().mockResolvedValue({ ok: true, method: 'bot-key', botUserId: 'bot-1' }),
    } as unknown as AuthService;

    const channelAccess = {
      isBotChannelMember: vi.fn().mockResolvedValue(true),
      getChannelOrgId: vi.fn().mockResolvedValue('org-1'),
    } as unknown as ChannelAccessPolicy;

    const guard = new TurnUploadAuthGuard(prisma, authService, channelAccess);
    const req: Record<string, unknown> = {
      method: 'GET',
      headers: {
        'x-bubai-turn': turnId,
        'x-bubai-source': sourceId,
      },
      params: {
        path: ['organization', 'org-1', 'uploads', 'channel', channelId, '2026', '12', storedName],
      },
    };

    await expect(guard.canActivate(createContext(req))).resolves.toBe(true);
    expect(prisma.message.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: [ctxMsgId] },
        channelId,
        threadId,
        deletedAt: null,
      },
      select: { channelId: true, attachments: true },
    });
  });

  it('rejects GET with 403 when contextAttachmentMessageIds points to cross-channel or cross-thread message', async () => {
    const turnId = '11111111-1111-4111-8111-111111111111';
    const sourceId = '22222222-2222-4222-8222-222222222222';
    const crossCtxMsgId = '66666666-6666-4666-8666-666666666666';
    const channelId = '33333333-3333-4333-8333-333333333333';
    const threadId = '55555555-5555-4555-8555-555555555555';
    const storedName = 'att-other-secret.png';

    const prisma = {
      asyncAgentTurn: {
        findUnique: vi.fn().mockResolvedValue({
          id: turnId,
          channelId,
          settledSilently: false,
          context: { botId: 'bot-1', triggerMessageId: sourceId },
        }),
      },
      message: {
        findUnique: vi.fn().mockResolvedValue({
          channelId,
          threadId,
          senderAgentId: null,
          agentRequestId: null,
          card: null,
          attachments: null,
          adapterMeta: {
            bridge: {
              contextAttachmentMessageIds: [crossCtxMsgId],
            },
          },
        }),
        // Scoped query (channelId + threadId) returns empty because the target message lives in another channel/thread
        findMany: vi.fn().mockResolvedValue([]),
      },
      upload: {
        findUnique: vi.fn().mockResolvedValue({
          storedName,
          organizationId: 'org-1',
        }),
      },
    } as unknown as ChatPrismaClient;

    const authService = {
      verifyBotRequest: vi.fn().mockResolvedValue({ ok: true, method: 'bot-key', botUserId: 'bot-1' }),
    } as unknown as AuthService;

    const channelAccess = {
      isBotChannelMember: vi.fn().mockResolvedValue(true),
      getChannelOrgId: vi.fn().mockResolvedValue('org-1'),
    } as unknown as ChannelAccessPolicy;

    const guard = new TurnUploadAuthGuard(prisma, authService, channelAccess);
    const req: Record<string, unknown> = {
      method: 'GET',
      headers: {
        'x-bubai-turn': turnId,
        'x-bubai-source': sourceId,
      },
      params: {
        path: ['organization', 'org-1', 'uploads', 'channel', channelId, '2026', '12', storedName],
      },
    };

    await expect(guard.canActivate(createContext(req))).rejects.toThrow(ForbiddenException);
    expect(prisma.message.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: [crossCtxMsgId] },
        channelId,
        threadId,
        deletedAt: null,
      },
      select: { channelId: true, attachments: true },
    });
  });

  it('authorizes inherited attachment and rejects unrelated attachment for thread placeholder card with card.attachmentSourceId', async () => {
    const turnId = '11111111-1111-4111-8111-111111111111';
    const triggerMsgId = '22222222-2222-4222-8222-222222222222';
    const inheritedMsgId = '77777777-7777-4777-8777-777777777777';
    const channelId = '33333333-3333-4333-8333-333333333333';
    const inheritedStoredName = 'att-img-screenshot.png';
    const unrelatedStoredName = 'att-other-secret.png';

    const messagesById: Record<string, unknown> = {
      [turnId]: {
        channelId,
        threadId: triggerMsgId,
        senderAgentId: 'bot-1',
        agentRequestId: null,
        card: {
          title: 'Bot 1',
          status: 'running',
          phase: 'thinking',
          triggerMessageId: triggerMsgId,
          attachmentSourceId: inheritedMsgId,
        },
        attachments: null,
        adapterMeta: null,
      },
      [triggerMsgId]: {
        channelId,
        threadId: null,
        senderAgentId: null,
        agentRequestId: null,
        card: null,
        attachments: null,
        adapterMeta: null,
      },
      [inheritedMsgId]: {
        channelId,
        threadId: null,
        senderAgentId: null,
        agentRequestId: null,
        card: null,
        attachments: [
          {
            id: 'att-img',
            name: 'screenshot.png',
            mimeType: 'image/png',
            size: 512,
            url: `/api/uploads/organization/org-1/uploads/channel/${channelId}/2026/12/${inheritedStoredName}`,
          },
        ],
        adapterMeta: null,
      },
    };

    const prisma = {
      asyncAgentTurn: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      message: {
        findUnique: vi.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(messagesById[where.id] ?? null),
        ),
      },
      upload: {
        findUnique: vi.fn(({ where }: { where: { storedName: string } }) =>
          Promise.resolve({
            storedName: where.storedName,
            organizationId: 'org-1',
          }),
        ),
      },
    } as unknown as ChatPrismaClient;

    const authService = {
      verifyBotRequest: vi.fn().mockResolvedValue({ ok: true, method: 'bot-key', botUserId: 'bot-1' }),
    } as unknown as AuthService;

    const channelAccess = {
      isBotChannelMember: vi.fn().mockResolvedValue(true),
      getChannelOrgId: vi.fn().mockResolvedValue('org-1'),
    } as unknown as ChannelAccessPolicy;

    const guard = new TurnUploadAuthGuard(prisma, authService, channelAccess);

    const inheritedReq: Record<string, unknown> = {
      method: 'GET',
      headers: {
        'x-bubai-turn': turnId,
        'x-bubai-source': triggerMsgId,
      },
      params: {
        path: ['organization', 'org-1', 'uploads', 'channel', channelId, '2026', '12', inheritedStoredName],
      },
    };
    await expect(guard.canActivate(createContext(inheritedReq))).resolves.toBe(true);

    const unrelatedReq: Record<string, unknown> = {
      method: 'GET',
      headers: {
        'x-bubai-turn': turnId,
        'x-bubai-source': triggerMsgId,
      },
      params: {
        path: ['organization', 'org-1', 'uploads', 'channel', channelId, '2026', '12', unrelatedStoredName],
      },
    };
    await expect(guard.canActivate(createContext(unrelatedReq))).rejects.toThrow(ForbiddenException);
  });
});
