import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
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
    verifiedOrgId?: string | null,
  ) {
    const emoji = rawEmoji?.trim();
    if (!emoji) throw new BadRequestException('Emoji required');
    if (!UUID_REGEX.test(messageId)) throw new NotFoundException('Message not found');

    const rows = await this.prisma.$queryRaw<
      Array<{
        messageId: string;
        id: string;
        name: string;
        topic: string;
        ttlSeconds: number | null;
        expiresAt: Date | null;
        visibility: string;
        kind: string;
        replyMode: string;
        maxAgentMentionHops: number | null;
        archived: boolean;
        autoTitleStatus: string;
        dmKey: string | null;
        organizationId: string | null;
        createdByUserId: string | null;
        createdAt: Date;
      }>
    >(Prisma.sql`
      SELECT
        m.id AS "messageId",
        c.id,
        c.name,
        c.topic,
        c.ttl_seconds AS "ttlSeconds",
        c.expires_at AS "expiresAt",
        c.visibility,
        c.kind,
        c.reply_mode AS "replyMode",
        c.max_agent_mention_hops AS "maxAgentMentionHops",
        c.archived,
        c.auto_title_status AS "autoTitleStatus",
        c.dm_key AS "dmKey",
        c.organization_id AS "organizationId",
        c.created_by_user_id AS "createdByUserId",
        c.created_at AS "createdAt"
      FROM messages m
      INNER JOIN channels c ON c.id = m.channel_id
      WHERE m.id = ${messageId}::uuid
        AND m.deleted_at IS NULL
      LIMIT 1
    `);
    const found = rows[0];
    if (!found) throw new NotFoundException('Message not found');
    const ch: ChannelRow = {
      id: found.id,
      name: found.name,
      topic: found.topic,
      ttlSeconds: found.ttlSeconds,
      expiresAt: found.expiresAt,
      visibility: found.visibility,
      kind: found.kind,
      replyMode: found.replyMode,
      maxAgentMentionHops: found.maxAgentMentionHops,
      archived: found.archived,
      autoTitleStatus: found.autoTitleStatus,
      dmKey: found.dmKey,
      organizationId: found.organizationId,
      createdByUserId: found.createdByUserId,
      createdAt: found.createdAt,
    };
    const canRead = verifiedOrgId
      ? await this.channelAccess.canReadChannel(ch, userId, { verifiedOrgId })
      : await this.channelAccess.canReadChannel(ch, userId);
    if (!canRead || !this.channelAccess.channelBelongsToOrg(ch, orgId)) {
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
