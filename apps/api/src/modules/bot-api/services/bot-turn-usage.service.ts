import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient, type MessageCardData } from '@bubai/db';
import { sanitizeTurnUsage } from '@bubx/bot-adapters/workshop';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { BotPatchTurnUsageDto } from '../dto/bot-api.dto.js';

@Injectable()
export class BotTurnUsageService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly broadcast: BroadcastService,
  ) {}

  async patchTurnUsage(
    botAuth: BotAuthResult,
    messageId: string,
    body: BotPatchTurnUsageDto,
  ): Promise<{ ok: true; updated: boolean; messageId: string }> {
    const trimmedId = messageId?.trim();
    if (!trimmedId || !UUID_REGEX.test(trimmedId)) {
      throw new BadRequestException('Invalid message ID');
    }
    const cleanUsage = sanitizeTurnUsage(body?.usage);
    if (!cleanUsage) {
      throw new BadRequestException('Invalid or empty turn usage payload');
    }

    const row = (await this.prisma.message.findFirst({
      where: { id: trimmedId, deletedAt: null },
    })) as unknown as MessageRow | null;
    if (!row) {
      throw new NotFoundException('Message not found');
    }
    if (!row.senderAgentId) {
      throw new ForbiddenException('Forbidden: bots cannot attach usage to human messages');
    }
    if (
      botAuth.method === 'bot-key' &&
      (row.senderAgentId !== botAuth.botUserId ||
        !(await this.channelAccess.isBotChannelMember(row.channelId, row.senderAgentId)))
    ) {
      throw new ForbiddenException('Forbidden: message belongs to another agent');
    }

    const nextCard: MessageCardData = row.card
      ? { ...row.card, usage: cleanUsage }
      : {
          title: row.senderAgentId,
          status: 'completed',
          startedAt: row.createdAt.getTime(),
          finishedAt: row.updatedAt?.getTime() ?? row.createdAt.getTime(),
          usage: cleanUsage,
        };

    const updated = (await this.prisma.message.update({
      where: { id: row.id },
      data: {
        card: nextCard as unknown as Prisma.InputJsonValue,
      },
    })) as unknown as MessageRow;

    const reactions =
      (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
    const formatted = this.messageMapper.formatMessageRow(updated, 0, reactions);
    await this.broadcast.broadcastChannel(
      { type: 'message.updated', payload: formatted },
      updated.channelId,
    );

    return { ok: true, updated: true, messageId: updated.id };
  }
}
