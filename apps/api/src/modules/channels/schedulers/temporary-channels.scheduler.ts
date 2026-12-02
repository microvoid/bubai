import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { and, channels, eq, sql, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { ChannelUpdatedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { ChannelMapper } from '../mappers/channel.mapper.js';

@Injectable()
export class TemporaryChannelsScheduler implements OnModuleInit {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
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
    const expired = await this.db
      .update(channels)
      .set({ archived: true })
      .where(and(eq(channels.archived, false), sql`${channels.expiresAt} <= now()`))
      .returning();

    for (const channel of expired) {
      await this.events.emitAsync(
        EventNames.ChannelUpdated,
        new ChannelUpdatedEvent(channel, this.channelMapper.toChannelInfo(channel)),
      );
    }
    return expired;
  }
}
