import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { ReactionUpdatedEvent, type ChannelRow } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../mappers/message.mapper.js';

@Injectable()
export class MessageReactionsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly events: EventEmitter2,
  ) {}

  async toggleReaction(
    messageId: string,
    userId: string,
    orgId: string | null,
    rawEmoji?: string,
  ) {
    const emoji = rawEmoji?.trim();
    if (!emoji) throw new BadRequestException('Emoji required');

    const found = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
      select: { id: true, channel: true },
    });
    if (!found) throw new NotFoundException('Message not found');
    const ch = found.channel as unknown as ChannelRow;
    if (
      !(await this.channelAccess.canReadChannel(ch, userId)) ||
      !this.channelAccess.channelBelongsToOrg(ch, orgId)
    ) {
      throw new ForbiddenException('Forbidden');
    }

    await this.prisma.$executeRaw(Prisma.sql`
      WITH deleted AS (
        DELETE FROM message_reactions
        WHERE message_id = ${messageId}::uuid
          AND user_id = ${userId}
          AND emoji = ${emoji}
        RETURNING emoji
      )
      INSERT INTO message_reactions (message_id, user_id, emoji)
      SELECT ${messageId}::uuid, ${userId}, ${emoji}
      WHERE NOT EXISTS (SELECT 1 FROM deleted)
      ON CONFLICT DO NOTHING
    `);

    const reactions = (await this.messageMapper.getReactionsForMessages([messageId])).get(messageId) || [];
    void this.events
      .emitAsync(EventNames.ReactionUpdated, new ReactionUpdatedEvent(ch, { messageId, reactions }))
      .catch((err) => console.error('[Api] Broadcast reaction update failed:', err));
    return { messageId, reactions };
  }
}
