import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  channels,
  eq,
  isNull,
  messageReactions,
  messages,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { ReactionUpdatedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../mappers/message.mapper.js';

@Injectable()
export class MessageReactionsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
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

    const [found] = await this.db
      .select({ id: messages.id, ch: channels })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
    if (!found) throw new NotFoundException('Message not found');
    const { ch } = found;
    if (
      !(await this.channelAccess.canReadChannel(ch, userId)) ||
      !this.channelAccess.channelBelongsToOrg(ch, orgId)
    ) {
      throw new ForbiddenException('Forbidden');
    }

    await this.db.execute(sql`
      WITH deleted AS (
        DELETE FROM ${messageReactions}
        WHERE ${messageReactions.messageId} = ${messageId}
          AND ${messageReactions.userId} = ${userId}
          AND ${messageReactions.emoji} = ${emoji}
        RETURNING ${messageReactions.emoji}
      )
      INSERT INTO ${messageReactions} (message_id, user_id, emoji)
      SELECT ${messageId}, ${userId}, ${emoji}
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
