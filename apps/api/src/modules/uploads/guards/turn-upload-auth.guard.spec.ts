import type { ExecutionContext } from '@nestjs/common';
import type { ChatPrismaClient } from '@buzz-botmux/db';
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
});
