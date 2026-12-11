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

  it('authorizes GET when attachment belongs to source.replyToId in the same channel and rejects cross-channel or deleted replyToId', async () => {
    const turnId = '11111111-1111-4111-8111-111111111111';
    const sourceId = '22222222-2222-4222-8222-222222222222';
    const replyToId = '77777777-7777-4777-8777-777777777777';
    const channelId = '33333333-3333-4333-8333-333333333333';
    const otherChannelId = '99999999-9999-4999-8999-999999999999';
    const storedName = 'att-reply-mockup.png';

    const makeGuard = (replyRow: Record<string, unknown> | null) => {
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
          findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => {
            if (where.id === sourceId) {
              return {
                channelId,
                threadId: null,
                replyToId,
                deletedAt: null,
                senderAgentId: null,
                agentRequestId: null,
                card: null,
                attachments: null,
                adapterMeta: null,
              };
            }
            if (where.id === replyToId) return replyRow;
            return null;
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
      return new TurnUploadAuthGuard(prisma, authService, channelAccess);
    };

    const req = () => ({
      method: 'GET',
      headers: { 'x-bubai-turn': turnId, 'x-bubai-source': sourceId },
      params: { path: ['organization', 'org-1', 'uploads', storedName] },
    });

    // Same-channel non-deleted replyToId -> allowed
    const allowedGuard = makeGuard({
      channelId,
      threadId: null,
      replyToId: null,
      deletedAt: null,
      senderAgentId: null,
      agentRequestId: null,
      card: null,
      attachments: [{ id: 'att-reply', name: 'mockup.png', mimeType: 'image/png', size: 100, url: `/api/uploads/${storedName}` }],
      adapterMeta: null,
    });
    await expect(allowedGuard.canActivate(createContext(req()))).resolves.toBe(true);

    // Cross-channel replyToId -> 403
    const crossChannelGuard = makeGuard({
      channelId: otherChannelId,
      threadId: null,
      replyToId: null,
      deletedAt: null,
      senderAgentId: null,
      agentRequestId: null,
      card: null,
      attachments: [{ id: 'att-reply', name: 'mockup.png', mimeType: 'image/png', size: 100, url: `/api/uploads/${storedName}` }],
      adapterMeta: null,
    });
    await expect(crossChannelGuard.canActivate(createContext(req()))).rejects.toThrow(ForbiddenException);

    // Deleted replyToId -> 403
    const deletedGuard = makeGuard({
      channelId,
      threadId: null,
      replyToId: null,
      deletedAt: new Date(),
      senderAgentId: null,
      agentRequestId: null,
      card: null,
      attachments: [{ id: 'att-reply', name: 'mockup.png', mimeType: 'image/png', size: 100, url: `/api/uploads/${storedName}` }],
      adapterMeta: null,
    });
    await expect(deletedGuard.canActivate(createContext(req()))).rejects.toThrow(ForbiddenException);
  });

  it('authorizes on-demand bub chat read via X-Bubai-Source for same-channel history message and rejects cross-channel / cross-tenant / unrelated files', async () => {
    const turnId = '11111111-1111-4111-8111-111111111111';
    const triggerId = '22222222-2222-4222-8222-222222222222';
    const historyMsgId = '88888888-8888-4888-8888-888888888888';
    const channelId = '33333333-3333-4333-8333-333333333333';
    const otherChannelId = '99999999-9999-4999-8999-999999999999';
    const storedName = 'att-hist-diagram.png';

    const makeGuard = (opts: { msgChannelId: string; uploadOrgId: string | null; deletedAt?: Date | null }) => {
      const prisma = {
        asyncAgentTurn: {
          findUnique: vi.fn().mockResolvedValue({
            id: turnId,
            channelId,
            settledSilently: false,
            context: { botId: 'bot-1', triggerMessageId: triggerId },
          }),
        },
        message: {
          findUnique: vi.fn().mockResolvedValue({
            channelId: opts.msgChannelId,
            threadId: null,
            replyToId: null,
            deletedAt: opts.deletedAt ?? null,
            senderAgentId: null,
            agentRequestId: null,
            card: null,
            attachments: [{ id: 'att-hist', name: 'diagram.png', mimeType: 'image/png', size: 400, url: `/api/uploads/${storedName}` }],
            adapterMeta: null,
          }),
        },
        upload: {
          findUnique: vi.fn().mockResolvedValue({
            storedName,
            organizationId: opts.uploadOrgId,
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
      return new TurnUploadAuthGuard(prisma, authService, channelAccess);
    };

    const req = (filename = storedName) => ({
      method: 'GET',
      headers: { 'x-bubai-turn': turnId, 'x-bubai-source': historyMsgId },
      params: { path: ['organization', 'org-1', 'uploads', filename] },
    });

    // Same channel & org & exact file -> 200
    await expect(makeGuard({ msgChannelId: channelId, uploadOrgId: 'org-1' }).canActivate(createContext(req()))).resolves.toBe(true);
    // Unrelated file -> 403
    await expect(makeGuard({ msgChannelId: channelId, uploadOrgId: 'org-1' }).canActivate(createContext(req('att-other-secret.png')))).rejects.toThrow(ForbiddenException);
    // Cross-channel history message -> 403
    await expect(makeGuard({ msgChannelId: otherChannelId, uploadOrgId: 'org-1' }).canActivate(createContext(req()))).rejects.toThrow(ForbiddenException);
    // Cross-tenant upload -> 403
    await expect(makeGuard({ msgChannelId: channelId, uploadOrgId: 'org-other' }).canActivate(createContext(req()))).rejects.toThrow(ForbiddenException);
    // Deleted history message -> 403
    await expect(makeGuard({ msgChannelId: channelId, uploadOrgId: 'org-1', deletedAt: new Date() }).canActivate(createContext(req()))).rejects.toThrow(ForbiddenException);
  });

  it('uses card.attachmentSourceId when resolving a placeholder turn', async () => {
    const turnId = '11111111-1111-4111-8111-111111111111';
    const triggerId = '22222222-2222-4222-8222-222222222222';
    const inheritedId = 'aaaa1111-1111-4111-8111-111111111111';
    const channelId = '33333333-3333-4333-8333-333333333333';
    const storedName = 'att-inh-spec.pdf';

    const prisma = {
      asyncAgentTurn: { findUnique: vi.fn().mockResolvedValue(null) },
      message: {
        findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => {
          if (where.id === turnId) {
            return {
              channelId,
              threadId: 'thread-1',
              replyToId: null,
              deletedAt: null,
              senderAgentId: 'bot-1',
              agentRequestId: null,
              card: { title: 'Bot', status: 'running', triggerMessageId: triggerId, attachmentSourceId: inheritedId },
              attachments: null,
              adapterMeta: null,
            };
          }
          if (where.id === triggerId) {
            return { channelId, threadId: 'thread-1', replyToId: null, deletedAt: null, senderAgentId: null, agentRequestId: null, card: null, attachments: null, adapterMeta: null };
          }
          if (where.id === inheritedId) {
            return {
              channelId,
              threadId: 'thread-1',
              replyToId: null,
              deletedAt: null,
              senderAgentId: null,
              agentRequestId: null,
              card: null,
              attachments: [{ id: 'att-inh', name: 'spec.pdf', mimeType: 'application/pdf', size: 200, url: `/api/uploads/${storedName}` }],
              adapterMeta: null,
            };
          }
          return null;
        }),
      },
      upload: { findUnique: vi.fn().mockResolvedValue({ storedName, organizationId: 'org-1' }) },
    } as unknown as ChatPrismaClient;

    const guard = new TurnUploadAuthGuard(
      prisma,
      { verifyBotRequest: vi.fn().mockResolvedValue({ ok: true, method: 'bot-key', botUserId: 'bot-1' }) } as unknown as AuthService,
      { isBotChannelMember: vi.fn().mockResolvedValue(true), getChannelOrgId: vi.fn().mockResolvedValue('org-1') } as unknown as ChannelAccessPolicy,
    );

    const req = {
      method: 'GET',
      headers: { 'x-bubai-turn': turnId, 'x-bubai-source': triggerId },
      params: { path: ['organization', 'org-1', 'uploads', storedName] },
    };
    await expect(guard.canActivate(createContext(req))).resolves.toBe(true);
  });

  it('authorizes GET directly when client sends X-Bubai-Source: <replyTo.id>, rejects cross-channel / soft-deleted / cross-org with 403, and keeps legacy triggerMessage.id fallback', async () => {
    const turnId = '11111111-1111-4111-8111-111111111111';
    const triggerId = '22222222-2222-4222-8222-222222222222';
    const replyToId = '77777777-7777-4777-8777-777777777777';
    const channelId = '33333333-3333-4333-8333-333333333333';
    const otherChannelId = '99999999-9999-4999-8999-999999999999';
    const storedName = 'att-reply-owner-spec.png';

    const makeGuard = (opts: {
      replyChannelId?: string;
      replyDeletedAt?: Date | null;
      uploadOrgId?: string | null;
      turnAttachmentSourceId?: string | null;
    }) => {
      const prisma = {
        asyncAgentTurn: {
          findUnique: vi.fn().mockResolvedValue({
            id: turnId,
            channelId,
            settledSilently: false,
            context: {
              botId: 'bot-1',
              triggerMessageId: triggerId,
              attachmentSourceId: opts.turnAttachmentSourceId ?? null,
            },
          }),
        },
        message: {
          findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => {
            if (where.id === replyToId) {
              return {
                channelId: opts.replyChannelId ?? channelId,
                threadId: null,
                replyToId: null,
                deletedAt: opts.replyDeletedAt ?? null,
                senderAgentId: null,
                agentRequestId: null,
                card: null,
                attachments: [
                  {
                    id: 'att-reply-owner',
                    name: 'spec.png',
                    mimeType: 'image/png',
                    size: 512,
                    url: `/api/uploads/${storedName}`,
                  },
                ],
                adapterMeta: null,
              };
            }
            if (where.id === triggerId) {
              return {
                channelId,
                threadId: null,
                replyToId,
                deletedAt: null,
                senderAgentId: null,
                agentRequestId: null,
                card: null,
                attachments: null,
                adapterMeta: null,
              };
            }
            return null;
          }),
        },
        upload: {
          findUnique: vi.fn().mockResolvedValue({
            storedName,
            organizationId: opts.uploadOrgId === undefined ? 'org-1' : opts.uploadOrgId,
          }),
        },
      } as unknown as ChatPrismaClient;

      return {
        prisma,
        guard: new TurnUploadAuthGuard(
          prisma,
          { verifyBotRequest: vi.fn().mockResolvedValue({ ok: true, method: 'bot-key', botUserId: 'bot-1' }) } as unknown as AuthService,
          { isBotChannelMember: vi.fn().mockResolvedValue(true), getChannelOrgId: vi.fn().mockResolvedValue('org-1') } as unknown as ChannelAccessPolicy,
        ),
      };
    };

    const reqWithSource = (sourceId: string) => ({
      method: 'GET',
      headers: { 'x-bubai-turn': turnId, 'x-bubai-source': sourceId },
      params: { path: ['organization', 'org-1', 'uploads', storedName] },
    });

    // Direct owner source (X-Bubai-Source: <replyTo.id>) in same channel -> allowed in single message lookup
    const direct = makeGuard({});
    await expect(direct.guard.canActivate(createContext(reqWithSource(replyToId)))).resolves.toBe(true);
    expect(direct.prisma.message.findUnique).toHaveBeenCalledTimes(1);

    // Cross-channel replyTo -> 403
    const crossChannel = makeGuard({ replyChannelId: otherChannelId });
    await expect(crossChannel.guard.canActivate(createContext(reqWithSource(replyToId)))).rejects.toThrow(ForbiddenException);

    // Soft-deleted replyTo -> 403
    const softDeleted = makeGuard({ replyDeletedAt: new Date() });
    await expect(softDeleted.guard.canActivate(createContext(reqWithSource(replyToId)))).rejects.toThrow(ForbiddenException);

    // Cross-organization upload -> 403
    const crossOrg = makeGuard({ uploadOrgId: 'org-other' });
    await expect(crossOrg.guard.canActivate(createContext(reqWithSource(replyToId)))).rejects.toThrow(ForbiddenException);

    // Legacy client sending X-Bubai-Source: <triggerMessage.id> still works via replyToId fallback
    const legacy = makeGuard({});
    await expect(legacy.guard.canActivate(createContext(reqWithSource(triggerId)))).resolves.toBe(true);
  });
});
