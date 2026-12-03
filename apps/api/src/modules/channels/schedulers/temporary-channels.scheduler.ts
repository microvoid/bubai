import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { Prisma, type ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { ChannelUpdatedEvent, type ChannelRow } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { ChannelMapper } from '../mappers/channel.mapper.js';

@Injectable()
export class TemporaryChannelsScheduler implements OnModuleInit {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly channelMapper: ChannelMapper,
    private readonly events: EventEmitter2,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.archiveExpiredChannels().catch((err) =>
      console.error('[Api] Could not archive temporary channels on init:', err),
    );
  }

  @Interval(30_000)
  async handleInterval(): Promise<void> {
    await this.archiveExpiredChannels().catch((err) =>
      console.error('[Api] Could not archive temporary channels:', err),
    );
  }

  async archiveExpiredChannels() {
    const expired = await this.prisma.$queryRaw<ChannelRow[]>(Prisma.sql`
      UPDATE channels
      SET archived = true
      WHERE archived = false AND expires_at <= now()
      RETURNING
        id,
        name,
        topic,
        ttl_seconds AS "ttlSeconds",
        expires_at AS "expiresAt",
        visibility,
        kind,
        reply_mode AS "replyMode",
        archived,
        dm_key AS "dmKey",
        solo_agent_id AS "soloAgentId",
        solo_workspace_id AS "soloWorkspaceId",
        solo_title AS "soloTitle",
        solo_seed_digest AS "soloSeedDigest",
        organization_id AS "organizationId",
        created_by_user_id AS "createdByUserId",
        created_at AS "createdAt"
    `);

    for (const channel of expired) {
      await this.events.emitAsync(
        EventNames.ChannelUpdated,
        new ChannelUpdatedEvent(channel, this.channelMapper.toChannelInfo(channel)),
      );
    }
    return expired;
  }
}
